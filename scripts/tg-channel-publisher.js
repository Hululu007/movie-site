import { getDbPool, recordDriveSubmission } from '../src/lib/db.js';
import { getPublicChannelId, sendCrawlerPostToChannel } from './telegram-service.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function parseLimitArg() {
  const arg = process.argv.find(a => a.startsWith('--limit='));
  if (arg) {
    const val = parseInt(arg.split('=')[1], 10);
    if (Number.isFinite(val) && val > 0) return val;
  }
  const envVal = parseInt(process.env.TG_CHANNEL_LIMIT || '', 10);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : 20;
}

/**
 * 向公开 TG 网盘频道（默认 @xkykMoviePan）批量/增量推送爬虫友好图文卡片
 * 通过 drive_submissions 台账严格去重，避免重复发片
 */
export async function publishToPublicChannel({
  limit = 20,
  chatId = getPublicChannelId(),
  closePool = true
} = {}) {
  console.log('===============================================================');
  console.log(`📡【TG 公开网盘频道铺片器启动】目标频道: ${chatId} | 本轮上限: ${limit} 部`);
  console.log('===============================================================');

  const pool = getDbPool();

  try {
    const { rows: candidates } = await pool.query(`
      SELECT
        rw.id, rw.title, rw.year, rw.score, rw.intro, rw.poster_url,
        rw.share_link, rw.share_link_uc, rw.online_play_url,
        rw.category, rw.actors, rw.tags, rw.is_finished,
        rw.current_episode, rw.total_episodes, rw.drives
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
            AND ds.platform = 'tg_channel'
            AND ds.target_name = $2
            AND ds.status IN ('submitted', 'indexed')
        )
      ORDER BY
        rw.year DESC NULLS LAST,
        rw.score DESC NULLS LAST,
        rw.created_at DESC
      LIMIT $1
    `, [limit, chatId]);

    if (candidates.length === 0) {
      console.log(`🟢 频道 ${chatId} 已同步全部可转存活跃资源，暂无新增待发条目。`);
      return { total: 0, published: 0, failed: 0 };
    }

    console.log(`🎯 筛选出未发布至 ${chatId} 的活跃资源共 ${candidates.length} 部：`);
    let published = 0;
    let failed = 0;

    for (let i = 0; i < candidates.length; i++) {
      const m = candidates[i];
      const primaryDrive = Array.isArray(m.drives)
        ? (m.drives.find(d => d.provider === 'quark') || m.drives[0] || null)
        : null;
      const primaryUrl = m.share_link || m.share_link_uc;

      console.log(`  📤 [${i + 1}/${candidates.length}] 《${m.title}》 (${m.year || '-'})`);
      const res = await sendCrawlerPostToChannel(m, { chatId });
      if (res.ok) {
        await recordDriveSubmission(pool, {
          resourceId: m.id,
          driveId: primaryDrive?.id || null,
          platform: 'tg_channel',
          targetName: chatId,
          submittedUrl: primaryUrl,
          externalRef: res.messageId ? String(res.messageId) : null,
          status: 'submitted'
        });
        published++;
        console.log(`    ✓ 已发送并写入台账 (msg_id=${res.messageId || '-'})`);
      } else {
        failed++;
        console.warn(`    ⚠️ 发送失败: ${res.error || res.reason || 'unknown'}`);
      }

      if (i < candidates.length - 1) {
        await sleep(3500);
      }
    }

    console.log(`\n✅ 频道 ${chatId} 本轮推片完成：成功 ${published} / 失败 ${failed}`);
    return { total: candidates.length, published, failed };
  } finally {
    if (closePool) {
      await pool.end().catch(() => {});
    }
  }
}

if (process.argv[1]?.endsWith('tg-channel-publisher.js')) {
  const limit = parseLimitArg();
  publishToPublicChannel({ limit, closePool: true })
    .then(() => process.exit(0))
    .catch(err => {
      console.error('❌ TG 公开频道发布失败:', err);
      process.exit(1);
    });
}
