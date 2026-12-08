import crypto from 'crypto';
import { getDbPool, markResourceDriveStatus } from '../src/lib/db.js';
import {
  checkDriveCapacity,
  extractPwdIdFromUrl,
  listDriveMovieSiteFiles,
  driveFetch,
  deleteDriveFiles,
  deleteDriveShares
} from './drive-client.js';

const CN_COUNTRIES = new Set(['CN', '中国', '中国大陆', '华语', 'HK', 'TW', '中国香港', '中国台湾']);

export async function sendEvictionReport({ beforeFreeGb, afterFreeGb, totalTb, evictedList, addedQuarkItems = [] }) {
  const webhookUrl = process.env.DINGTALK_WEBHOOK || 'https://oapi.dingtalk.com/robot/send?access_token=b4b05e7b29bfcd9d649c48a3669a201817e5069255bfd2d30cf14b28747ebe4d';
  const secret = process.env.DINGTALK_SECRET || 'SECc1a492c159ef4fcd7a81cb81e505f8534fe0ed817a90467be300c6808cef4b10';
  if (!webhookUrl || !secret) return;

  try {
    const timestamp = Date.now();
    const stringToSign = `${timestamp}\n${secret}`;
    const hmac = crypto.createHmac('sha256', secret);
    hmac.update(stringToSign);
    const sign = encodeURIComponent(hmac.digest('base64'));
    const finalUrl = `${webhookUrl}&timestamp=${timestamp}&sign=${sign}`;

    const lines = evictedList.map((e, idx) =>
      `${idx + 1}. 《${e.title}》 (${e.country || '未知'}, ${e.sizeGb} GB) - ${e.fallbackDesc}`
    ).join('\n');

    const addedSection = addedQuarkItems.length > 0
      ? `\n\n**腾挪后本轮新增夸克资源 (${addedQuarkItems.length} 部)**：\n` + addedQuarkItems.map((item, idx) =>
          `${idx + 1}. 《${item.title}》 (${item.year || '-'}) - ${item.desc}`
        ).join('\n')
      : `\n\n**腾挪后本轮新增夸克资源**：暂无新增`;

    const text = `### 🧹 夸克网盘空间自动腾挪报告\n---\n- ⚠️ **触发原因**：剩余空间不足 (${beforeFreeGb} GB < 30 GB)\n- 🗑️ **本轮淘汰**：${evictedList.length} 部零点击冷门/海外大体积资源\n- 📦 **清理后剩余**：<font color="#008000">**${afterFreeGb} GB**</font> / ${totalTb} TB\n\n**清理明细**：\n${lines}${addedSection}`;

    await fetch(finalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title: `🧹 夸克自动释放空间 (${afterFreeGb} GB)`, text }
      })
    });
  } catch (err) {
    console.warn('⚠️ 发送夸克淘汰钉钉通知失败:', err.message);
  }
}

/**
 * 夸克网盘满盘自动冷门淘汰（只看 movie-site 目录）
 * - 当 freeGb < triggerBelowGb (默认 30GB) 时触发
 * - 按“有替代播放源 > 非中国剧集 > 零点击 > 体积大”淘汰，直到 freeGb >= targetFreeGb (默认 150GB)
 */
export async function evictColdQuarkResources({
  triggerBelowGb = 30,
  targetFreeGb = 150,
  maxEvictPerRun = 10,
  sendNotify = true
} = {}) {
  console.log('===============================================================');
  console.log('🧹【夸克网盘冷门空间巡检】检查是否需要自动腾挪空间...');
  console.log('===============================================================');

  const initialCap = await checkDriveCapacity('quark');
  if (!initialCap.ok) {
    console.warn('⚠️ 获取夸克容量失败，跳过自动淘汰:', initialCap.error);
    return { triggered: false, evicted: 0 };
  }

  console.log(`📦 当前夸克剩余空间: ${initialCap.freeGb} GB / ${initialCap.totalTb} TB`);
  if (initialCap.freeGb >= triggerBelowGb) {
    console.log(`🟢 剩余空间充足 (>= ${triggerBelowGb} GB)，无需淘汰。`);
    return { triggered: false, evicted: 0, freeGb: initialCap.freeGb };
  }

  console.log(`🚨 剩余空间 ${initialCap.freeGb} GB < ${triggerBelowGb} GB，启动冷门资源自动淘汰（目标恢复至 >= ${targetFreeGb} GB）...`);

  const pool = getDbPool();

  // 1. 从 resource_drives + resources_with_drives 拉取活跃夸克资产
  const dbRes = await pool.query(`
    SELECT rd.id AS drive_id, rd.resource_id AS id, rd.share_url AS share_link,
           rd.pwd_id, rd.fid, rd.share_id,
           rw.title, rw.category, rw.country, rw.year, rw.score, rw.views,
           rw.clicks_quark, rw.clicks_uc, rw.is_finished,
           rw.share_link_uc, rw.online_play_url, rw.created_at, rw.last_episode_updated_at
    FROM public.resource_drives rd
    JOIN public.resources_with_drives rw ON rw.id = rd.resource_id
    WHERE rd.provider = 'quark' AND rd.status = 'active'
  `);
  const dbByFid = new Map();
  const dbByPwdId = new Map();
  for (const r of dbRes.rows) {
    if (r.fid) dbByFid.set(r.fid, r);
    const pwdId = r.pwd_id || extractPwdIdFromUrl(r.share_link);
    if (pwdId) dbByPwdId.set(pwdId, r);
  }

  // 2. 补充拉取夸克个人有效分享（用于少数历史缺失 fid/share_id 的记录兜底匹配）
  const shareByFid = new Map();
  let page = 1;
  while (true) {
    const res = await driveFetch('quark', `/share/mypage/detail?_page=${page}&_size=100`);
    const data = await res.json();
    const list = data.data?.list || [];
    if (list.length === 0) break;
    for (const s of list) {
      const fid = s.first_file?.fid || s.first_fid;
      if (fid) {
        if (!shareByFid.has(fid)) shareByFid.set(fid, []);
        shareByFid.get(fid).push(s);
      }
    }
    if (list.length < 100) break;
    page++;
  }

  // 3. 只扫描夸克 movie-site 目录
  const files = await listDriveMovieSiteFiles('quark');
  const now = Date.now();
  const candidates = [];

  for (const f of files) {
    const shares = shareByFid.get(f.fid) || [];
    let matchedDb = dbByFid.get(f.fid) || null;
    let matchedShare = shares[0] || null;
    if (!matchedDb) {
      for (const s of shares) {
        const pwdId = s.pwd_id || extractPwdIdFromUrl(s.share_url) || s.share_id;
        if (dbByPwdId.has(pwdId)) {
          matchedDb = dbByPwdId.get(pwdId);
          matchedShare = s;
          break;
        }
      }
    }

    // 保护规则：未匹配到 DB 的先不动；近 3 天刚入库或更新的保护；在播连载剧(2026+)保护；有夸克点击转化的保护
    if (!matchedDb) continue;
    const createdAgeDays = (now - new Date(matchedDb.created_at || 0).getTime()) / 86400000;
    const updatedAgeDays = matchedDb.last_episode_updated_at
      ? (now - new Date(matchedDb.last_episode_updated_at).getTime()) / 86400000
      : createdAgeDays;
    if (createdAgeDays < 3 || updatedAgeDays < 3) continue;
    if ((matchedDb.clicks_quark || 0) > 0) continue;
    if (matchedDb.is_finished === false && (matchedDb.year || 0) >= 2026) continue;

    const hasFallback = Boolean(matchedDb.online_play_url || matchedDb.share_link_uc);
    const isCn = CN_COUNTRIES.has(matchedDb.country);
    const estItems = Math.max(1, f.include_items || 1);

    // 冷门淘汰优先级分值（越高越优先淘汰）
    const evictScore =
      (hasFallback ? 10000 : 0) +
      (!isCn ? 2000 : 0) +
      ((matchedDb.views || 0) === 0 ? 500 : Math.max(0, 100 - (matchedDb.views || 0))) +
      estItems * 20;

    candidates.push({
      fid: f.fid,
      fileName: f.file_name,
      isDir: !!f.dir,
      baseSizeBytes: f.size || 0,
      sizeGb: 0,
      shareId: matchedDb.share_id || matchedShare?.share_id,
      db: matchedDb,
      hasFallback,
      isCn,
      evictScore
    });
  }

  // 对最冷门的前 30 个候选快速测算真实占用体积（避免夸克目录 size=0 导致估算失真）
  candidates.sort((a, b) => b.evictScore - a.evictScore);
  const topCandidates = candidates.slice(0, 30);

  async function measureDirBytes(fid, depth = 0) {
    if (depth > 2) return 0;
    const res = await driveFetch('quark', `/file/sort?pdir_fid=${fid}&_page=1&_size=100`);
    const data = await res.json().catch(() => null);
    let bytes = 0;
    for (const sub of data?.data?.list || []) {
      if (sub.dir) {
        bytes += await measureDirBytes(sub.fid, depth + 1);
      } else {
        bytes += Number(sub.size || 0);
      }
    }
    return bytes;
  }

  for (const item of topCandidates) {
    const bytes = item.isDir ? await measureDirBytes(item.fid, 0) : item.baseSizeBytes;
    item.sizeGb = parseFloat((bytes / (1024 * 1024 * 1024)).toFixed(2));
    item.evictScore += item.sizeGb * 15;
  }

  topCandidates.sort((a, b) => b.evictScore - a.evictScore);
  console.log(`🎯 筛选出可淘汰冷门候选 ${candidates.length} 部（已测算前 ${topCandidates.length} 部真实体积）`);

  const evictedList = [];
  let currentFreeGb = initialCap.freeGb;

  for (const item of topCandidates) {
    if (evictedList.length >= maxEvictPerRun) break;
    if (currentFreeGb >= targetFreeGb) break;
    if (item.sizeGb < 0.5) continue;

    const fallbackDesc = item.db.online_play_url && item.db.share_link_uc
      ? '保留UC+M3U8'
      : (item.db.online_play_url ? '保留M3U8' : (item.db.share_link_uc ? '保留UC' : '冷门无点击释放'));

    console.log(`  🗑️ 淘汰《${item.db.title}》 (${item.db.country || '-'}, ${item.sizeGb} GB, ${fallbackDesc})...`);

    const delRes = await deleteDriveFiles('quark', [item.fid]);
    if (!delRes.ok) {
      console.warn(`    ⚠️ 删除网盘文件失败，跳过:`, delRes.error || delRes.data?.message);
      continue;
    }

    if (item.shareId) {
      await deleteDriveShares('quark', [item.shareId]).catch(() => {});
    }

    await markResourceDriveStatus(pool, {
      id: item.db.drive_id,
      status: 'evicted',
      evictedAt: new Date()
    });

    evictedList.push({
      title: item.db.title,
      country: item.db.country,
      sizeGb: item.sizeGb,
      fallbackDesc
    });

    currentFreeGb = parseFloat((currentFreeGb + item.sizeGb).toFixed(2));
    await new Promise(r => setTimeout(r, 400));
  }

  const finalCap = await checkDriveCapacity('quark');
  const afterFreeGb = finalCap.ok ? finalCap.freeGb : currentFreeGb;

  console.log(`✅ 夸克自动腾挪结束：共淘汰 ${evictedList.length} 部，当前剩余空间: ${afterFreeGb} GB`);

  if (sendNotify && evictedList.length > 0) {
    await sendEvictionReport({
      beforeFreeGb: initialCap.freeGb,
      afterFreeGb,
      totalTb: initialCap.totalTb,
      evictedList
    });
  }

  return {
    triggered: true,
    evicted: evictedList.length,
    beforeFreeGb: initialCap.freeGb,
    freeGb: afterFreeGb,
    totalTb: initialCap.totalTb,
    evictedList
  };
}

if (process.argv[1]?.endsWith('drive-evictor.js')) {
  evictColdQuarkResources().then(async () => {
    const p = getDbPool();
    await p.end();
    process.exit(0);
  }).catch(err => {
    console.error(err);
    process.exit(1);
  });
}
