import fs from 'fs';
import { execFileSync } from 'child_process';
import { getDbPool, recordDriveSubmission } from '../src/lib/db.js';
import { sendDingTalkYunpan1ExpiredAlert } from './dingtalk-service.js';

const BASE_URL = 'https://yunpan1.cc';
const DEFAULT_FID = '2';
const TARGET_NAME = 'yunpan1.cc';
const LOCAL_COOKIE_FILE = 'C:/Users/dy776/.gemini/antigravity/scratch/yunpan1_cookie.txt';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const POST_INTERVAL_MS = 5 * 60 * 1000; // 每篇固定间隔 5 分钟防风控

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export function getYunpan1Cookie() {
  if (process.env.YUNPAN1_COOKIE && process.env.YUNPAN1_COOKIE.trim()) {
    return process.env.YUNPAN1_COOKIE.trim();
  }
  if (fs.existsSync(LOCAL_COOKIE_FILE)) {
    return fs.readFileSync(LOCAL_COOKIE_FILE, 'utf8').trim();
  }
  return '';
}

async function discuzRequest(pathWithQuery, { method = 'GET', cookie = '', formParams = null } = {}) {
  const url = pathWithQuery.startsWith('http') ? pathWithQuery : `${BASE_URL}${pathWithQuery}`;
  const bodyStr = formParams ? new URLSearchParams(formParams).toString() : '';

  if (!process.env.HTTPS_PROXY && !process.env.HTTP_PROXY) {
    try {
      const headers = {
        'user-agent': BROWSER_UA,
        'referer': `${BASE_URL}/forum.php?mod=forumdisplay&fid=${DEFAULT_FID}`
      };
      if (cookie) headers['cookie'] = cookie;
      if (formParams) headers['content-type'] = 'application/x-www-form-urlencoded; charset=UTF-8';

      const res = await fetch(url, {
        method,
        headers,
        body: formParams ? bodyStr : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(10000)
      });
      const text = await res.text();
      return {
        status: res.status,
        location: res.headers.get('location') || '',
        body: text
      };
    } catch {
      // fall through to curl
    }
  }

  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'curl.exe' : 'curl';
  const args = [
    '-s', '-i', '-m', '15',
    ...(isWin ? ['--ssl-no-revoke'] : []),
    '-X', method,
    '-A', BROWSER_UA,
    '-H', `Referer: ${BASE_URL}/forum.php?mod=forumdisplay&fid=${DEFAULT_FID}`
  ];
  if (cookie) args.push('-H', `Cookie: ${cookie}`);
  if (formParams) {
    args.push('-H', 'Content-Type: application/x-www-form-urlencoded; charset=UTF-8', '--data-binary', '@-');
  }
  args.push(url);

  const raw = execFileSync(cmd, args, {
    input: formParams ? bodyStr : undefined,
    encoding: 'utf8',
    maxBuffer: 5 * 1024 * 1024,
    timeout: 20000
  });

  // Skip proxy CONNECT response block if present, then split final headers from body
  let cleanRaw = raw.replace(/^HTTP\/\d+(?:\.\d+)?\s+200\s+Connection established[\s\S]*?\r?\n\r?\n/i, '');
  const sepIdx = cleanRaw.search(/\r?\n\r?\n/);
  const headerPart = sepIdx >= 0 ? cleanRaw.slice(0, sepIdx) : '';
  const bodyPart = sepIdx >= 0 ? cleanRaw.slice(sepIdx).replace(/^\r?\n\r?\n/, '') : cleanRaw;

  const statusMatch = headerPart.match(/^HTTP\/\S+\s+(\d+)/m);
  const locMatch = headerPart.match(/^location:\s*(.+)$/im);

  return {
    status: statusMatch ? parseInt(statusMatch[1], 10) : 200,
    location: locMatch ? locMatch[1].trim() : '',
    body: bodyPart
  };
}

export async function fetchPostFormState(cookie, fid = DEFAULT_FID) {
  const res = await discuzRequest(`/forum.php?mod=post&action=newthread&fid=${fid}`, { method: 'GET', cookie });
  const html = res.body || '';

  if (/name=["'](?:seccodeverify|secanswer)["']/i.test(html)) {
    return { ok: false, reason: 'captcha_detected' };
  }
  const discuzUid = html.match(/discuz_uid\s*=\s*['"](\d+)['"]/)?.[1] || '0';
  if (discuzUid === '0' || /抱歉，您尚未登录|您还未登录/i.test(html)) {
    return { ok: false, reason: 'not_logged_in' };
  }

  const formhash = html.match(/name=["']formhash["'][^>]*value=["']([a-zA-Z0-9]+)["']/i)?.[1]
    || html.match(/value=["']([a-zA-Z0-9]+)["'][^>]*name=["']formhash["']/i)?.[1]
    || '';
  if (!formhash) {
    return { ok: false, reason: 'missing_formhash' };
  }

  const posttime = html.match(/name=["']posttime["'][^>]*value=["'](\d+)["']/i)?.[1]
    || String(Math.floor(Date.now() / 1000));

  return { ok: true, formhash, posttime };
}

/**
 * 校验 yunpan1.cc Cookie 有效性与可发帖权限；可选在失效时推送钉钉告警
 */
export async function checkYunpan1CookieHealth(cookie = getYunpan1Cookie(), { notifyOnFailure = false } = {}) {
  if (!cookie) {
    return { configured: false, ok: false, reason: 'not_configured' };
  }
  try {
    const state = await fetchPostFormState(cookie);
    if (!state.ok && notifyOnFailure) {
      await sendDingTalkYunpan1ExpiredAlert({
        reason: state.reason,
        detail: '定时健康巡检检测到 yunpan1.cc 发帖会话不可用'
      }).catch(() => {});
    }
    return { configured: true, ...state };
  } catch (err) {
    if (notifyOnFailure) {
      await sendDingTalkYunpan1ExpiredAlert({
        reason: 'request_error',
        detail: err.message
      }).catch(() => {});
    }
    return { configured: true, ok: false, reason: 'request_error', error: err.message };
  }
}

export function buildDiscuzPost(movie) {
  const title = (movie.title || '精选影视').trim();
  const yearTag = movie.year ? ` (${movie.year})` : '';
  const providers = [
    movie.share_link ? '夸克' : null,
    movie.share_link_uc ? 'UC' : null
  ].filter(Boolean).join('/') || '网盘';

  let subject = `${title}${yearTag} 4K超清原盘 ${providers}网盘分享`;
  if (subject.length > 80) {
    subject = `${title}${yearTag} ${providers}网盘`.slice(0, 80);
  }

  const lines = [];
  if (movie.poster_url) {
    lines.push(`[img]${movie.poster_url}[/img]`, '');
  }
  const orig = movie.original_title && movie.original_title !== title ? ` (${movie.original_title})` : '';
  lines.push(`[b]片名[/b]：${title}${orig}`);
  lines.push(`[b]年份/地区[/b]：${movie.year || '-'} / ${movie.country || '-'}`);
  lines.push(`[b]类型[/b]：${movie.category || '电影'}${movie.score ? ` · 评分 ${movie.score}` : ''}`);
  if (movie.actors) lines.push(`[b]主演[/b]：${String(movie.actors).slice(0, 120)}`);

  const intro = (movie.intro || '4K超清原盘无损转存资源。').replace(/\s+/g, ' ').trim().slice(0, 260);
  lines.push('', `[b]剧情简介[/b]：${intro}`, '');

  if (movie.share_link) lines.push(`[b]夸克网盘[/b]：${movie.share_link}`);
  if (movie.share_link_uc) lines.push(`[b]UC 网盘[/b]：${movie.share_link_uc}`);
  lines.push(`[b]在线观看[/b]：https://xkykmovie.com/movie/${movie.id}`);

  return { subject, message: lines.join('\n') };
}

async function submitDiscuzThread(cookie, { fid = DEFAULT_FID, formhash, posttime, subject, message }) {
  const res = await discuzRequest(`/forum.php?mod=post&action=newthread&fid=${fid}&extra=&topicsubmit=yes`, {
    method: 'POST',
    cookie,
    formParams: {
      formhash,
      posttime,
      wysiwyg: '1',
      subject,
      message,
      usesig: '1',
      allownoticeauthor: '1',
      save: ''
    }
  });

  const combined = `${res.location || ''}\n${res.body || ''}`;
  const tidMatch = combined.match(/mod=viewthread&(?:amp;)?tid=(\d+)/i)
    || combined.match(/thread-(\d+)-/i);
  if (tidMatch) {
    return {
      ok: true,
      tid: tidMatch[1],
      threadUrl: `${BASE_URL}/forum.php?mod=viewthread&tid=${tidMatch[1]}`
    };
  }

  const msgMatch = (res.body || '').match(/<div id="messagetext"[^>]*>\s*<p>([\s\S]*?)<\/p>/i);
  const errText = msgMatch ? msgMatch[1].replace(/<[^>]+>/g, '').trim() : `HTTP ${res.status}`;
  return { ok: false, error: errText };
}

/**
 * 自动向 yunpan1.cc 影视版块 (fid=2) 发布带明文网盘链接的主题帖
 */
export async function publishToYunpan1({
  limit = 5,
  fid = DEFAULT_FID,
  dryRun = false,
  closePool = true
} = {}) {
  console.log('===============================================================');
  console.log(`📝【yunpan1.cc 社区发帖器启动】板块: fid=${fid} | 模式: ${dryRun ? '预览试跑' : '真实发帖'} | 上限: ${limit}`);
  console.log('===============================================================');

  const cookie = getYunpan1Cookie();
  if (!dryRun && !cookie) {
    console.log('ℹ️ 未配置 YUNPAN1_COOKIE 或本地 yunpan1_cookie.txt，跳过 yunpan1.cc 自动发帖。');
    return { skipped: true, published: 0, failed: 0 };
  }

  const pool = getDbPool();

  try {
    const { rows: candidates } = await pool.query(`
      SELECT
        rw.id, rw.title, rw.original_title, rw.year, rw.category,
        rw.country, rw.score, rw.actors, rw.intro, rw.poster_url,
        rw.share_link, rw.share_link_uc, rw.drives
      FROM public.resources_with_drives rw
      WHERE rw.has_metadata = TRUE
        AND (rw.is_released IS NULL OR rw.is_released = TRUE)
        AND (
          (rw.share_link IS NOT NULL AND LENGTH(TRIM(rw.share_link)) > 10)
          OR (rw.share_link_uc IS NOT NULL AND LENGTH(TRIM(rw.share_link_uc)) > 10)
        )
        AND NOT EXISTS (
          SELECT 1 FROM public.drive_submissions ds
          WHERE ds.resource_id = rw.id
            AND ds.platform = 'forum'
            AND ds.target_name = $2
            AND ds.status IN ('submitted', 'indexed')
        )
      ORDER BY
        CASE WHEN rw.share_link IS NOT NULL THEN 0 ELSE 1 END ASC,
        rw.year DESC NULLS LAST,
        rw.score DESC NULLS LAST,
        rw.created_at DESC
      LIMIT $1
    `, [limit, TARGET_NAME]);

    if (candidates.length === 0) {
      console.log('🟢 yunpan1.cc 已同步全部活跃资源，暂无新帖待发。');
      return { skipped: false, published: 0, failed: 0 };
    }

    if (dryRun) {
      candidates.forEach((m, idx) => {
        const { subject, message } = buildDiscuzPost(m);
        console.log(`\n--- [${idx + 1}/${candidates.length}] ${subject} (len=${subject.length}) ---\n${message}`);
      });
      return { skipped: false, dryRun: true, count: candidates.length };
    }

    let published = 0;
    let failed = 0;

    for (let i = 0; i < candidates.length; i++) {
      const m = candidates[i];
      const { subject, message } = buildDiscuzPost(m);
      const primaryDrive = Array.isArray(m.drives)
        ? (m.drives.find(d => d.provider === 'quark') || m.drives[0] || null)
        : null;

      console.log(`  📤 [${i + 1}/${candidates.length}] 准备发帖: ${subject}`);
      const formState = await fetchPostFormState(cookie, fid);
      if (!formState.ok) {
        console.warn(`  🛑 终止发帖 (${formState.reason})：请检查 Cookie 是否失效或是否触发了论坛验证码`);
        await sendDingTalkYunpan1ExpiredAlert({
          reason: formState.reason,
          detail: `在尝试发布第 ${i + 1} 篇帖子《${m.title}》时拦截中止`
        }).catch(() => {});
        break;
      }

      const postRes = await submitDiscuzThread(cookie, {
        fid,
        formhash: formState.formhash,
        posttime: formState.posttime,
        subject,
        message
      });

      if (postRes.ok) {
        await recordDriveSubmission(pool, {
          resourceId: m.id,
          driveId: primaryDrive?.id || null,
          platform: 'forum',
          targetName: TARGET_NAME,
          submittedUrl: m.share_link || m.share_link_uc,
          externalRef: postRes.threadUrl,
          status: 'submitted'
        });
        published++;
        console.log(`    ✓ 发帖成功并登记台账: ${postRes.threadUrl}`);
      } else {
        failed++;
        console.warn(`    ⚠️ 发帖失败: ${postRes.error}`);
      }

      if (i < candidates.length - 1) {
        console.log('    ⏳ 等待 5 分钟后发布下一篇...');
        await sleep(POST_INTERVAL_MS);
      }
    }

    console.log(`\n✅ yunpan1.cc 本轮发帖完成：成功 ${published} / 失败 ${failed}`);
    return { skipped: false, published, failed };
  } finally {
    if (closePool) {
      await pool.end().catch(() => {});
    }
  }
}

if (process.argv[1]?.endsWith('yunpan1-publisher.js')) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const checkCookie = args.includes('--check-cookie');
  const limitArg = args.find(a => a.startsWith('--limit='));
  const limit = limitArg ? (parseInt(limitArg.split('=')[1], 10) || 5) : 5;

  if (checkCookie) {
    const notify = args.includes('--notify');
    const c = getYunpan1Cookie();
    if (!c) {
      console.error('❌ 未找到 YUNPAN1_COOKIE 或本地 yunpan1_cookie.txt');
      process.exit(1);
    }
    checkYunpan1CookieHealth(c, { notifyOnFailure: notify }).then(r => {
      console.log('COOKIE_CHECK:', r);
      process.exit(r.ok ? 0 : 1);
    });
  } else {
    publishToYunpan1({ limit, dryRun, closePool: true })
      .then(() => process.exit(0))
      .catch(err => {
        console.error('❌ yunpan1.cc 执行异常:', err);
        process.exit(1);
      });
  }
}
