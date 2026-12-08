import { getDbPool } from '../src/lib/db.js';
import { sendMovieCardToTelegram, detectChatId } from './telegram-service.js';

/**
 * Telegram 热门与最新更新影视广播任务
 * 优先推送最近更新（含本轮新挂载资源、电视剧连载追更）及尚未推送的热门有效资源
 */
export async function runTgHotPusher({ limit = null, priorityTitles = [], closePool = true } = {}) {
  const targetLimit = limit || (Math.floor(Math.random() * 2) + 2); // 默认每次随机发送 2~3 条
  console.log('===============================================================');
  console.log(`📢【Telegram 推片任务启动】目标篇数: ${targetLimit} (优先最近更新/连载追更/新挂载资源)`);
  console.log('===============================================================');

  const pool = getDbPool();
  let chatId = process.env.TELEGRAM_CHAT_ID || '@xkykMovie';
  if (!process.env.TELEGRAM_CHAT_ID) {
    const detected = await detectChatId().catch(() => null);
    if (detected?.id) chatId = detected.id;
  }

  try {
    const query = `
      SELECT id, title, year, score, intro, poster_url, share_link, share_link_uc, online_play_url, category, actors, last_episode_updated_at
      FROM resources_with_drives
      WHERE has_metadata = TRUE
        AND (is_released IS NULL OR is_released = TRUE)
        AND (
          tg_pushed_at IS NULL
          OR (last_episode_updated_at IS NOT NULL AND last_episode_updated_at > tg_pushed_at)
          OR title = ANY($2::text[])
        )
        AND (
          (share_link_uc IS NOT NULL AND LENGTH(TRIM(share_link_uc)) > 10) OR
          (share_link IS NOT NULL AND LENGTH(TRIM(share_link)) > 10) OR
          (online_play_url IS NOT NULL AND LENGTH(TRIM(online_play_url)) > 10)
        )
      ORDER BY
        CASE WHEN title = ANY($2::text[]) THEN 0 ELSE 1 END ASC,
        CASE WHEN last_episode_updated_at IS NOT NULL AND (tg_pushed_at IS NULL OR last_episode_updated_at > tg_pushed_at) THEN 0 ELSE 1 END ASC,
        GREATEST(COALESCE(last_episode_updated_at, '1970-01-01'::timestamptz), COALESCE(last_harvest_at, '1970-01-01'::timestamptz), created_at) DESC NULLS LAST,
        CASE WHEN ((share_link_uc IS NOT NULL AND LENGTH(TRIM(share_link_uc)) > 10) OR (share_link IS NOT NULL AND LENGTH(TRIM(share_link)) > 10)) THEN 0 ELSE 1 END ASC,
        year DESC NULLS LAST,
        score DESC NULLS LAST,
        views DESC NULLS LAST
      LIMIT $1
    `;

    const res = await pool.query(query, [targetLimit, priorityTitles]);
    const list = res.rows;

    if (list.length === 0) {
      console.log('ℹ️ 当前库内暂无待推送的新更新或未发热门影视，本轮跳过。');
      return { pushed: 0 };
    }

    let pushed = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      console.log(`📤 [${i + 1}/${list.length}] 正在推送影视: 《${m.title}》 (${m.year || '-'} · ★${m.score || '-'})`);
      const ok = await sendMovieCardToTelegram(m, { chatId });
      if (ok) {
        await pool.query('UPDATE resources SET tg_pushed_at = NOW() WHERE id = $1', [m.id]);
        pushed++;
        console.log(`  ✓ 推送成功并已标记 tg_pushed_at`);
      } else {
        console.warn(`  ⚠️ 推送未成功，暂不标记: 《${m.title}》`);
      }
      if (i < list.length - 1) {
        await new Promise(r => setTimeout(r, 3200));
      }
    }

    console.log(`\n🎉 本轮 TG 推送完成：成功推送 ${pushed}/${list.length} 部资源。`);
    return { pushed };
  } finally {
    if (closePool) {
      await pool.end().catch(() => {});
    }
  }
}

if (process.argv[1]?.endsWith('tg-hot-pusher.js')) {
  const rawLimit = process.argv[2] || process.env.TG_PUSH_LIMIT;
  const limitArg = rawLimit ? (parseInt(rawLimit, 10) || null) : null;
  runTgHotPusher({ limit: limitArg }).then(() => process.exit(0)).catch(err => {
    console.error('❌ TG 推片异常:', err);
    process.exit(1);
  });
}
