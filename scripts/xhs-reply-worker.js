import { seedMatureNotes } from './xhs-comment-seeder.js';
import { runAutoReplyBot } from './xhs-auto-replier.js';
import { closeDbPool } from '../src/lib/db.js';

async function main() {
  const isForce = process.argv.includes('--force');
  const currentHour = new Date().getHours();

  // 1. 凌晨 00:00 ~ 09:00 静默保护，模拟真人作息
  if (!isForce && currentHour >= 0 && currentHour < 9) {
    console.log(`\n🌙 当前时间 ${currentHour} 点处于凌晨免打扰时段 (00:00 ~ 09:00)，跳过本轮评论/私信巡检。`);
    process.exit(0);
  }

  // 2. 叠加随机时间块 (2~28 分钟 + 随机秒数)，避免固定整点机械轮询
  if (!isForce) {
    const randomWaitMs = (Math.floor(Math.random() * 27) + 2) * 60 * 1000 + Math.floor(Math.random() * 60) * 1000;
    console.log(`🎲 [防封随机时间块] 回复巡检将在 ${(randomWaitMs / 60000).toFixed(1)} 分钟后启动...`);
    await new Promise(r => setTimeout(r, randomWaitMs));

    const afterWaitHour = new Date().getHours();
    if (afterWaitHour >= 0 && afterWaitHour < 9) {
      console.log(`🌙 随机延迟后已进入凌晨免打扰时段 (${afterWaitHour} 点)，安全跳过。`);
      process.exit(0);
    }
  }

  console.log(`\n===============================================================`);
  console.log(`🚀 [XHS_Comment_Replier_Bot] 启动本轮巡检 (10分钟自然剧情首评 + 通知页自然评论回复 · 已关闭私信)`);
  console.log(`===============================================================`);

  // 1. 扫描发布满 10 分钟的笔记，挂载每篇不重样的自然剧情讨论首评
  try {
    await seedMatureNotes({ silent: true });
  } catch (err) {
    console.error('⚠️ 首评挂载步骤异常 (继续执行下一阶段):', err.message);
  }

  // 2. 停顿 5 秒缓冲
  await new Promise(r => setTimeout(r, 5000));

  // 3. 扫描评论区，自然回复互动（不再自动发送私信）
  try {
    await runAutoReplyBot({ silent: true });
  } catch (err) {
    console.error('⚠️ 自动回复评论步骤异常:', err.message);
  }

  await closeDbPool().catch(() => {});

  console.log(`\n===============================================================`);
  console.log(`🎉 [XHS_Comment_Replier_Bot] 本轮完整巡检执行完毕！`);
  console.log(`===============================================================\n`);
  process.exit(0);
}

main().catch(err => {
  console.error('Fatal Runner Error:', err);
  process.exit(1);
});
