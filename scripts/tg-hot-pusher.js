import { getDbPool } from '../src/lib/db.js';
import { sendMovieCardToTelegram, detectChatId } from './telegram-service.js';

/**
 * 独立 Telegram 热门未推送影视广播任务
 * 与每日数据更新流水线解耦，仅选取尚未推送过 (tg_pushed_at IS NULL) 的热门有效资源发送
 */
export async function runTgHotPusher({ limit = 1 } = {}) {
  console.log('===============================================================');
  console.log(`📢【Telegram 独立推片任务启动】目标篇数: ${limit} (仅发未推送过的热门资源)`);
  console.log('===============================================================');

  const pool = getDbPool();
  let chatId = process.env.TELEGRAM_CHAT_ID || '@xkykMovie';
  if (!process.env.TELEGRAM_CHAT_ID) {
    const detected = await detectChatId().catch(() => null);
    if (detected?.id) chatId = detected.id;
  }

  try {
    const query = `
      SELECT id, title, year, score, intro, poster_url, share_link, share_link_uc, online_play_url, category, actors
      FROM resources
      WHERE has_metadata = TRUE
        AND (is_released IS NULL OR is_released = TRUE)
        AND tg_pushed_at IS NULL
        AND (
          (share_link_uc IS NOT NULL AND LENGTH(TRIM(share_link_uc)) > 10) OR
          (share_link IS NOT NULL AND LENGTH(TRIM(share_link)) > 10) OR
          (online_play_url IS NOT NULL AND LENGTH(TRIM(online_play_url)) > 10)
        )
      ORDER BY
        CASE WHEN ((share_link_uc IS NOT NULL AND LENGTH(TRIM(share_link_uc)) > 10) OR (share_link IS NOT NULL AND LENGTH(TRIM(share_link)) > 10)) THEN 0 ELSE 1 END ASC,
        year DESC NULLS LAST,
        score DESC NULLS LAST,
        views DESC NULLS LAST,
        created_at DESC
      LIMIT $1
    `;

    const res = await pool.query(query, [limit]);
    const list = res.rows;

    if (list.length === 0) {
      console.log('ℹ️ 当前库内所有符合条件的热门影视均已推送过 (tg_pushed_at IS NULL 为 0 条)，本轮跳过。');
      return { pushed: 0 };
    }

    let pushed = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      console.log(`📤 [${i + 1}/${list.length}] 正在推送未发过的热门影视: 《${m.title}》 (${m.year || '-'} · ★${m.score || '-'})`);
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

    console.log(`\n🎉 本轮独立 TG 推送完成：成功推送 ${pushed}/${list.length} 部未发热门资源。`);
    return { pushed };
  } finally {
    await pool.end().catch(() => {});
  }
}

if (process.argv[1]?.endsWith('tg-hot-pusher.js')) {
  const limitArg = parseInt(process.argv[2] || process.env.TG_PUSH_LIMIT || '1', 10) || 1;
  runTgHotPusher({ limit: limitArg }).then(() => process.exit(0)).catch(err => {
    console.error('❌ TG 推片异常:', err);
    process.exit(1);
  });
}
