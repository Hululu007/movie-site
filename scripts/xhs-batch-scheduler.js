import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getDbPool } from '../src/lib/db.js';
import { renderXhsCover, generateXhsCopySmart } from './xhs-generator.js';
import { publishToXiaohongshu } from './xhs-auto-publisher.js';

const HISTORY_FILE = path.resolve('xhs_history.json');
const DEFAULT_WEBHOOK = 'https://oapi.dingtalk.com/robot/send?access_token=b4b05e7b29bfcd9d649c48a3669a201817e5069255bfd2d30cf14b28747ebe4d';
const DEFAULT_SECRET = 'SECc1a492c159ef4fcd7a81cb81e505f8534fe0ed817a90467be300c6808cef4b10';
const DEFAULT_PHONE = '15210865171';

function loadHistory() {
  if (fs.existsSync(HISTORY_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8'));
    } catch {
      return [];
    }
  }
  return [];
}

function saveHistory(history) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8');
}

/**
 * 发送钉钉聚合汇报通知
 */
async function sendDingTalkBatchReport({ successList, failedList, totalCount }) {
  const webhookUrl = process.env.DINGTALK_WEBHOOK || DEFAULT_WEBHOOK;
  const secret = process.env.DINGTALK_SECRET || DEFAULT_SECRET;
  const timestamp = Date.now();
  const stringToSign = `${timestamp}\n${secret}`;
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(stringToSign);
  const sign = encodeURIComponent(hmac.digest('base64'));
  const finalUrl = `${webhookUrl}&timestamp=${timestamp}&sign=${sign}`;

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  const itemsMarkdown = successList.map((item, idx) => {
    const cycleTag = item.isRecycled ? '<font color="#FF8C00">【轮循复发】</font>' : '<font color="#008000">【新片首发】</font>';
    return `${idx + 1}. ${cycleTag} **《${item.title}》** (${item.year || '2024'})\n   - 📌 标题: "${item.postTitle}"\n   - 🔗 网盘: ${item.driveType}\n   - 🖼️ 封面: 3:4 视觉图已同步注入`;
  }).join('\n\n');

  const failedMarkdown = failedList.length > 0 
    ? `\n\n⚠️ **异常项目 (${failedList.length} 个)**:\n` + failedList.map(f => `- 《${f.title}》: ${f.error}`).join('\n')
    : '';

  const text = `### ⏰ 小红书自动发帖任务报告
---
- ⏱️ **执行时间**：${now}
- 📊 **本轮计划**：${totalCount} 篇笔记 | **实际成功**：<font color="#008000">**${successList.length}** 篇</font>
- 🔄 **智能选片**：优先未发优质大片，无剩余时自动轮循最早历史

${itemsMarkdown}${failedMarkdown}

---
> 💡 下次发布将在 **约 2 小时后（含随机时间块抖动）** 静默触发。`;

  try {
    await fetch(finalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: {
          title: `⏰ 小红书定时任务完成 (${successList.length}/${totalCount} 篇)`,
          text
        }
      })
    });
    console.log('✓ 钉钉运营群已同步推送本轮发布大盘报告');
  } catch (err) {
    console.warn('⚠️ 钉钉通知发送失败:', err.message);
  }
}

/**
 * 发送小红书发帖全局异常告警
 */
export async function sendGlobalErrorAlert(error, context = '自动发帖异常') {
  const webhookUrl = process.env.DINGTALK_WEBHOOK || DEFAULT_WEBHOOK;
  const secret = process.env.DINGTALK_SECRET || DEFAULT_SECRET;
  const timestamp = Date.now();
  const stringToSign = `${timestamp}\n${secret}`;
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(stringToSign);
  const sign = encodeURIComponent(hmac.digest('base64'));
  const finalUrl = `${webhookUrl}&timestamp=${timestamp}&sign=${sign}`;

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const errorMsg = error?.stack || error?.message || String(error);

  const text = `### 🚨【小红书自动发帖】全局异常告警
---
- ⏱️ **发生时间**：${now}
- 💥 **异常环节**：${context}
- ❌ **错误原因**：\`${error?.message || errorMsg.slice(0, 200)}\`
- 👤 **责任人**：@${DEFAULT_PHONE}

**📋 错误日志参考**：
\`\`\`text
${errorMsg.slice(0, 400)}
\`\`\`

---
> ⚠️ 系统已捕获该故障并自动止损，请根据日志及时排查网络、数据库或小红书环境。`;

  try {
    await fetch(finalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: {
          title: `🚨【小红书自动发帖】异常告警 (${context})`,
          text
        },
        at: {
          atMobiles: [DEFAULT_PHONE],
          isAtAll: false
        }
      })
    });
    console.log('✓ 已发送钉钉全局异常告警通知');
  } catch (e) {
    console.error('发送钉钉异常告警失败:', e.message);
  }
}

/**
 * 发送登录失效紧急告警
 */
async function sendLoginAlert(errorMsg) {
  const webhookUrl = process.env.DINGTALK_WEBHOOK || DEFAULT_WEBHOOK;
  const secret = process.env.DINGTALK_SECRET || DEFAULT_SECRET;
  const timestamp = Date.now();
  const stringToSign = `${timestamp}\n${secret}`;
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(stringToSign);
  const sign = encodeURIComponent(hmac.digest('base64'));
  const finalUrl = `${webhookUrl}&timestamp=${timestamp}&sign=${sign}`;

  const text = `### 🔴【P0 紧急告警】小红书创作者登录态失效！
---
- ⚠️ **异常原因**：${errorMsg}
- 🚨 **受影响流程**：每小时自动定时发帖任务已挂起
- 👤 **责任人**：@${DEFAULT_PHONE}

> **一键修复指南**：
> 请在电脑终端执行：\`npm run xhs:publish\`，在弹出的浏览器中扫码登录一次即可永久恢复！`;

  try {
    await fetch(finalUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: {
          title: '🚨 小红书登录态失效告警',
          text
        },
        at: {
          atMobiles: [DEFAULT_PHONE],
          isAtAll: false
        }
      })
    });
  } catch {}
}

/**
 * 挑选 2~3 部候选电影（支持新片优先 + 轮循已发）
 */
async function selectBatchMovies(count) {
  const pool = getDbPool();
  const history = loadHistory();

  // 查询所有带网盘资源的影视（内置 3 次瞬断重试，防止 Supabase pooler 偶发断开）
  let res;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      res = await pool.query(`
        SELECT * FROM resources_with_drives 
        WHERE (share_link IS NOT NULL OR share_link_uc IS NOT NULL)
          AND has_metadata = true
          AND poster_url IS NOT NULL
        ORDER BY created_at DESC, score DESC
      `);
      break;
    } catch (dbErr) {
      if (attempt === 3) throw dbErr;
      console.warn(`⚠️ 第 ${attempt} 次查询数据库瞬断 (${dbErr.message})，${attempt * 2}秒后重试...`);
      await new Promise(r => setTimeout(r, attempt * 2000));
    }
  }

  const allMovies = res.rows;
  if (allMovies.length === 0) {
    return [];
  }

  // 统计每部电影的历史发布次数与最新发布时间
  const historyMap = new Map();
  for (const h of history) {
    const prev = historyMap.get(h.id) || { count: 0, lastTime: 0 };
    historyMap.set(h.id, {
      count: prev.count + 1,
      lastTime: Math.max(prev.lastTime, new Date(h.publishedAt).getTime() || 0)
    });
  }

  const unposted = [];
  const posted = [];

  for (const movie of allMovies) {
    const hist = historyMap.get(movie.id);
    if (!hist || hist.count === 0) {
      unposted.push({ ...movie, isRecycled: false, postCount: 0 });
    } else {
      posted.push({ ...movie, isRecycled: true, postCount: hist.count, lastTime: hist.lastTime });
    }
  }

  // posted 按照最后发布时间升序排列（最久未发的排前面 - LRU）
  posted.sort((a, b) => a.lastTime - b.lastTime);

  const selected = [];

  // 1. 优先拿未发布的
  while (selected.length < count && unposted.length > 0) {
    selected.push(unposted.shift());
  }

  // 2. 如果未发布的不够，从已发布的最老历史中轮循补充
  while (selected.length < count && posted.length > 0) {
    selected.push(posted.shift());
  }

  return selected;
}

/**
 * 核心批量调度引擎
 */
export async function runBatchHourlyTask({
  count = null,
  silent = true,
  force = false
} = {}) {
  // 凌晨 0 点到 9 点处于免打扰静默期，不自动发帖
  const currentHour = new Date().getHours();
  if (!force && currentHour >= 0 && currentHour < 9) {
    console.log(`\n===============================================================`);
    console.log(`🌙 当前时间 ${currentHour} 点属于凌晨免打扰时段 (00:00 ~ 09:00 不发帖)`);
    console.log(`💤 跳过本轮自动发帖以保护账号防封并符合真人作息。`);
    console.log(`===============================================================\n`);
    return;
  }

  // 每日最多发布 5 篇（Asia/Shanghai 自然日），随每 2 小时定时任务分散发布
  const MAX_DAILY_POSTS = 5;
  if (!force) {
    const todayStr = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const historyCheck = loadHistory();
    const todayCount = historyCheck.filter(h => h.publishedAt && new Date(h.publishedAt).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' }) === todayStr).length;
    if (todayCount >= MAX_DAILY_POSTS) {
      console.log(`🛡️ [每日限额保护] 今日 (${todayStr}) 已发布 ${todayCount}/${MAX_DAILY_POSTS} 篇笔记，跳过本轮发帖。`);
      return;
    }
  }

  // 非强制模式下，加入 3~38 分钟 + 随机秒数的随机时间块，彻底打散固定整点发布特征
  if (!force) {
    const randomWaitMs = (Math.floor(Math.random() * 36) + 3) * 60 * 1000 + Math.floor(Math.random() * 60) * 1000;
    const waitMin = (randomWaitMs / 60000).toFixed(1);
    console.log(`🎲 [防封随机时间块] 本轮将在随机延迟 ${waitMin} 分钟后发布，模拟真人不定时操作...`);
    await new Promise(r => setTimeout(r, randomWaitMs));

    // 延迟结束后再次检查是否已跨入凌晨免打扰时段
    const afterWaitHour = new Date().getHours();
    if (afterWaitHour >= 0 && afterWaitHour < 9) {
      console.log(`🌙 随机延迟后已进入凌晨免打扰时段 (${afterWaitHour} 点)，本轮安全跳过。`);
      return;
    }
  }

  try {
    // 每 2 小时轮次默认发布 1 篇笔记（避免单轮连发多篇触发高频风控）
    const targetCount = count || 1;

    console.log(`\n===============================================================`);
    console.log(`⏰ 启动小红书每小时定时发帖任务（目标篇数: ${targetCount} 篇，静默模式: ${silent}）`);
    console.log(`===============================================================`);

    const candidates = await selectBatchMovies(targetCount);
    if (candidates.length === 0) {
      console.log('⚠️ 片库中暂无可用网盘影视资源');
      await sendGlobalErrorAlert(new Error('片库中无可用网盘影视资源，无法选出发布候选影片'), '影视选片过滤');
      return;
    }

    console.log(`🎯 命中本轮待发布影片列表 (${candidates.length} 部):`);
    candidates.forEach((c, idx) => {
      console.log(`  ${idx + 1}. 《${c.title}》 (${c.year}) - ${c.isRecycled ? `【轮循复发 第${c.postCount + 1}次】` : '【新片首发】'}`);
    });

    const successList = [];
    const failedList = [];
    const history = loadHistory();

    for (let i = 0; i < candidates.length; i++) {
      const movie = candidates[i];
      console.log(`\n---------------------------------------------------------------`);
      console.log(`🎬 [${i + 1}/${candidates.length}] 正在处理: 《${movie.title}》...`);

      try {
        // 1. 生成 3:4 封面图
        console.log('  🖼️ 生成 3:4 (1080x1440) 高清视觉海报...');
        const imagePath = await renderXhsCover(movie, true);

        // 2. 生成标题和正文（优先调用 agy 按剧情内容与连载状态动态起标题）
        console.log('  ✍️ 按内容生成自然标题与安全文案...');
        const { titles, selectedTitle, body, topics } = await generateXhsCopySmart(movie);
        const postTitle = selectedTitle || titles[Math.floor(Math.random() * titles.length)];

        // 3. 调起自动化发布
        console.log('  🚀 提交至创作者服务平台...');
        const pubResult = await publishToXiaohongshu({
          imagePath,
          title: postTitle,
          content: body,
          topics,
          autoSubmit: true, // 定时任务全自动点击发布
          silent
        });

        // 记录成功历史（含小红书 noteId / noteUrl，供 10 分钟后定向首评）
        history.push({
          id: movie.id,
          title: movie.title,
          publishedAt: new Date().toISOString(),
          postTitle,
          imagePath,
          noteId: pubResult?.noteId || null,
          noteUrl: pubResult?.noteUrl || null
        });
        saveHistory(history);

        const driveType = (movie.share_link && movie.share_link_uc) 
          ? '夸克 + UC 双线路' 
          : (movie.share_link_uc ? 'UC 网盘独家' : '夸克网盘独家');

        successList.push({
          title: movie.title,
          year: movie.year,
          postTitle,
          driveType,
          isRecycled: movie.isRecycled
        });

        console.log(`  ✓ 《${movie.title}》发布成功！`);

        // 若后面还有笔记，等待 45~60 秒安全防刷限流间隔
        if (i < candidates.length - 1) {
          const jitterWait = Math.floor(Math.random() * 15) + 45; // 45~60秒
          console.log(`  ⏳ 为规避小红书高频发帖风控，安全休眠 ${jitterWait} 秒后发布下一篇...`);
          await new Promise(r => setTimeout(r, jitterWait * 1000));
        }
      } catch (err) {
        console.error(`  ❌ 《${movie.title}》发布失败:`, err.message);
        failedList.push({ title: movie.title, error: err.message });

        if (err.message.includes('未登录') || err.message.includes('登录已失效')) {
          await sendLoginAlert(err.message);
          break; // 登录失效则停止本轮后续任务，等待用户扫码
        }
      }
    }

    // 若全部候选均发布失败，立即触发紧急告警
    if (failedList.length > 0 && successList.length === 0) {
      const summaryMsg = failedList.map(f => `《${f.title}》: ${f.error}`).join(' | ');
      await sendGlobalErrorAlert(new Error(summaryMsg), '本轮笔记全量发布失败');
    }

    // 发送钉钉大盘总结
    await sendDingTalkBatchReport({
      successList,
      failedList,
      totalCount: candidates.length
    });

    console.log(`\n===============================================================`);
    console.log(`🎉 本轮定时任务完成！成功: ${successList.length} 篇，失败: ${failedList.length} 篇`);
    console.log(`===============================================================\n`);
  } catch (fatalErr) {
    console.error('💥 [严重错误] 定时发帖流程发生未捕获异常:', fatalErr);
    await sendGlobalErrorAlert(fatalErr, '每小时定时发帖主流程');
    throw fatalErr;
  }
}

// 全局未捕获异常拦截与兜底通知
process.on('uncaughtException', async (err) => {
  console.error('💥 全局 uncaughtException:', err);
  await sendGlobalErrorAlert(err, '进程崩溃未捕获异常 (uncaughtException)');
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('💥 全局 unhandledRejection:', reason);
  const err = reason instanceof Error ? reason : new Error(String(reason));
  await sendGlobalErrorAlert(err, 'Promise未捕获异常 (unhandledRejection)');
  process.exit(1);
});

// CLI 执行入口
if (process.argv[1]?.endsWith('xhs-batch-scheduler.js')) {
  const args = process.argv.slice(2);
  const isSilent = !args.includes('--visible');
  const isForce = args.includes('--force');
  const countArg = args.find(a => /^\d+$/.test(a));
  const count = countArg ? parseInt(countArg, 10) : null;

  runBatchHourlyTask({
    count,
    silent: isSilent,
    force: isForce
  }).then(() => {
    process.exit(0);
  }).catch(async err => {
    await sendGlobalErrorAlert(err, 'CLI入口致命异常');
    process.exit(1);
  });
}
