import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = 'C:/Users/dy776/.gemini/antigravity/scratch/xhs_chrome_profile';
const SEED_HISTORY_FILE = path.resolve('xhs_comment_seeded.json');

const HISTORY_FILE = path.resolve('xhs_history.json');

const FALLBACK_DISCUSSION_COMMENTS = [
  '你们看到哪一段最上头？我个人觉得节奏和配乐都太抓人了，评论区聊聊～',
  '刚刷完还在回味，有看过的朋友来说说你们给这部打几分呀？',
  '细节真的埋得好多，二刷才看懂前面的伏笔，有人注意到吗？',
  '个人觉得这部最绝的是人物塑造，全员都不降智，你们最喜欢哪个角色？'
];

function generateFirstCommentSmart(movieTitle, postTitle) {
  const withBrandHint = Math.random() < 0.3;
  const prompt = [
    '你是一个真实的小红书影视博主，刚发完一条笔记，10分钟后想在自己笔记评论区发1条自然口语的首评，用来带动大家讨论剧情。',
    `片名：${movieTitle || '未知'}`,
    `笔记标题：${postTitle || ''}`,
    '硬性要求：',
    '1. 控制在 18~55 个汉字，像真人在评论区补充碎碎念或向网友提问（每篇句式要有变化）。',
    withBrandHint
      ? '2. 可以极自然地顺带提一句“我平时是在星光影库看的，画质挺稳”之类的话（必须自然融入，不能像广告）。'
      : '2. 纯粹聊剧情、演技、结局或向网友提问，不要提任何网站或平台名字。',
    '3. 严禁出现“扣1、想看、主页、主y、私信、小窗、滴滴、sx、置顶、链接、网盘、资源、4K原盘、留言领”等任何营销引流或谐音词。',
    '4. 只输出这一条评论纯文本，不要加引号或解释。'
  ].join('\n');

  try {
    const res = spawnSync('agy.exe', ['-p', prompt], {
      encoding: 'utf-8',
      timeout: 30000,
      shell: false
    });
    if (res.status === 0 && res.stdout) {
      const candidate = res.stdout
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .pop()
        ?.replace(/^["'「]|["'」]$/g, '')
        .trim();
      const bannedRe = /(私信|网盘|资源|链接|4K原盘|主y|滴滴|扣\s*1|sx|小窗|置顶|想看|留言领)/i;
      if (candidate && candidate.length >= 10 && candidate.length <= 80 && !bannedRe.test(candidate)) {
        return candidate;
      }
    }
  } catch {}

  return FALLBACK_DISCUSSION_COMMENTS[Math.floor(Math.random() * FALLBACK_DISCUSSION_COMMENTS.length)];
}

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

function loadSeeded() {
  if (fs.existsSync(SEED_HISTORY_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(SEED_HISTORY_FILE, 'utf-8'));
    } catch {
      return [];
    }
  }
  return [];
}

function saveSeeded(list) {
  fs.writeFileSync(SEED_HISTORY_FILE, JSON.stringify(list, null, 2), 'utf-8');
}

/**
 * 获取后台已发布且发布满 10 分钟的笔记清单（从创作者平台后台读取发布时间）
 */
async function getMatureNoteTitles(page) {
  try {
    console.log('🌐 正在访问创作者平台笔记管理页获取发布时间...');
    await page.goto('https://creator.xiaohongshu.com/new/note-manager', {
      waitUntil: 'networkidle2',
      timeout: 30000
    });
    await new Promise(r => setTimeout(r, 3000));

    const noteTimes = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.note-card'));
      return cards.map(c => {
        const titleEl = c.querySelector('.note-card__title');
        const timeEl = c.querySelector('.note-card__time');
        const title = titleEl ? titleEl.innerText.trim() : '';
        const timeStr = timeEl ? timeEl.innerText.trim() : '';
        return { title, timeStr };
      }).filter(n => n.title && n.timeStr);
    });

    const now = Date.now();
    const matureTitles = new Set();

    for (const note of noteTimes) {
      const noteDate = new Date(note.timeStr.replace(/-/g, '/'));
      const diffMinutes = (now - noteDate.getTime()) / (1000 * 60);
      if (diffMinutes >= 10) {
        matureTitles.add(note.title);
      }
    }

    console.log(`🔍 扫描到后台已发布满 10 分钟笔记: ${matureTitles.size} 篇`);
    return matureTitles;
  } catch (err) {
    console.warn('⚠️ 读取创作者平台时间异常，降级为前台全量巡检:', err.message);
    return null;
  }
}

/**
 * 扫描已发布满 10 分钟且尚未留过首评的笔记，在前台自动发一条带暗号的首评
 */
export async function seedMatureNotes({ silent = true, maxPerRun = 5 } = {}) {
  console.log(`\n===============================================================`);
  console.log(`⏳ 启动【发布满 10 分钟自动留言首评机器人】...`);
  console.log(`===============================================================`);

  const seeded = new Set(loadSeeded());
  console.log(`📋 已记录挂载过首评的笔记数: ${seeded.size} 篇`);

  const chromeArgs = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-blink-features=AutomationControlled',
    '--window-size=1440,900'
  ];

  if (silent) {
    chromeArgs.push('--window-position=-2500,-2500');
  } else {
    chromeArgs.push('--start-maximized');
  }

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: false,
    userDataDir: USER_DATA_DIR,
    defaultViewport: null,
    args: chromeArgs
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  try {
    // 1. 优先从本地发布记录 xhs_history.json 筛选发布满 10 分钟且未留首评的帖子
    const history = loadHistory();
    const now = Date.now();
    const recentEligible = history.filter(h => {
      const diffMin = (now - new Date(h.publishedAt).getTime()) / (1000 * 60);
      if (diffMin < 10 || diffMin > 48 * 60) return false;
      const keyId = h.noteId || h.postTitle || h.title;
      return !seeded.has(keyId) && !seeded.has(h.postTitle) && !seeded.has(h.title);
    });

    // 若有历史记录缺少带 xsec_token 的直达链接，从当前登录账号主页反查补齐
    if (recentEligible.some(h => !h.noteUrl || !h.noteUrl.includes('xsec_token='))) {
      try {
        await page.goto('https://www.xiaohongshu.com/explore', { waitUntil: 'networkidle2', timeout: 25000 });
        await new Promise(r => setTimeout(r, 2500));
        const myProfileHref = await page.evaluate(() => {
          const links = Array.from(document.querySelectorAll('.side-bar a[href*="/user/profile/"], a[href*="/user/profile/"]'));
          const me = links.find(a => (a.innerText || '').trim() === '我');
          return me ? me.getAttribute('href') : null;
        });
        if (myProfileHref) {
          const profileUrl = myProfileHref.startsWith('http') ? myProfileHref : `https://www.xiaohongshu.com${myProfileHref}`;
          await page.goto(profileUrl, { waitUntil: 'networkidle2', timeout: 25000 });
          await new Promise(r => setTimeout(r, 3000));
          const profileCards = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('.note-item, section')).map(c => {
              const title = (c.innerText || '').split('\n')[0].trim();
              const a = c.querySelector('a.cover[href*="xsec_token="], a.title[href*="xsec_token="], a[href*="xsec_token="], a.cover');
              const href = a ? a.getAttribute('href') : '';
              return { title, href };
            }).filter(x => x.title && x.href);
          });
          let dirty = false;
          for (const h of recentEligible) {
            if (h.noteUrl && h.noteUrl.includes('xsec_token=')) continue;
            const targetTitle = h.postTitle || h.title || '';
            const matched = profileCards.find(c => c.title === targetTitle || (targetTitle.length >= 6 && c.title.includes(targetTitle.slice(0, 8))));
            if (matched) {
              h.noteUrl = matched.href.startsWith('http') ? matched.href : `https://www.xiaohongshu.com${matched.href}`;
              h.noteId = h.noteUrl.match(/\/([a-f0-9]{24})(?:\?|$)/i)?.[1] || h.noteUrl.match(/\/(?:explore|item)\/([a-zA-Z0-9]+)/)?.[1] || h.noteId;
              dirty = true;
            }
          }
          if (dirty) {
            fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2), 'utf-8');
          }
        }
      } catch (backfillErr) {
        console.warn('⚠️ 反查主页笔记链接失败:', backfillErr.message);
      }
    }

    const pendingFromHistory = recentEligible.filter(h => Boolean(h.noteUrl));

    console.log(`📌 从本地发布库匹配到发布满 10 分钟且待留首评笔记: ${pendingFromHistory.length} 篇`);
    let seededCount = 0;

    for (const h of pendingFromHistory) {
      if (seededCount >= maxPerRun) {
        console.log(`🛑 达到单轮最大首评挂载上限 (${maxPerRun} 篇)，留待下轮继续巡检...`);
        break;
      }

      const displayTitle = h.postTitle || h.title;
      const seedKey = h.noteId || displayTitle;
      console.log(`\n🎯 正在定向打开笔记: 《${displayTitle}》 (${h.noteId || 'no-id'})`);

      try {
        await page.goto(h.noteUrl, { waitUntil: 'networkidle2', timeout: 25000 });
        await new Promise(r => setTimeout(r, 3500));
      } catch (navErr) {
        console.warn(`  ⚠️ 打开笔记链接失败: ${navErr.message}`);
        continue;
      }

      // 检查评论区是否已经留过首评
      const alreadyCommented = await page.evaluate(() => {
        const comments = Array.from(document.querySelectorAll('.comment-item, .parent-comment, [class*="comment-item"]'));
        return comments.some(el => (el.innerText || '').includes('作者'));
      });

      if (alreadyCommented) {
        console.log(`  ✓ 评论区检测到已有作者首评，标记记录并跳过`);
        seeded.add(seedKey);
        saveSeeded(Array.from(seeded));
        continue;
      }

      // 定位评论输入框
      try {
        await page.waitForSelector('#content-textarea, .content-input', { timeout: 8000 });
        await page.focus('#content-textarea, .content-input');
        await new Promise(r => setTimeout(r, 600));

        const firstComment = generateFirstCommentSmart(h.title, h.postTitle);
        console.log(`  ✍️ 输入自然讨论首评: "${firstComment}"`);
        await page.keyboard.type(firstComment, { delay: 35 });
        await new Promise(r => setTimeout(r, 1000));

        const submitted = await page.evaluate(() => {
          const btn = document.querySelector('button.submit, .btn.submit');
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        });

        if (submitted) {
          console.log(`  🎉 评论已提交成功！`);
          seeded.add(seedKey);
          saveSeeded(Array.from(seeded));
          seededCount++;
        } else {
          console.warn(`  ⚠️ 未找到发送按钮`);
        }

        await new Promise(r => setTimeout(r, 3000));
      } catch (inputErr) {
        console.warn(`  ⚠️ 输入或发送首评失败: ${inputErr.message}`);
      }

      // 频率保护：每次首评间隔 8-15 秒
      const waitSec = Math.floor(Math.random() * 8) + 8;
      console.log(`  ⏳ 频控安全停顿 ${waitSec} 秒...`);
      await new Promise(r => setTimeout(r, waitSec * 1000));
    }

    saveSeeded(Array.from(seeded));
    console.log(`\n===============================================================`);
    console.log(`🎉 自动首评巡检完毕，本轮新增挂载首评: ${seededCount} 篇！`);
    console.log(`===============================================================\n`);

  } catch (err) {
    console.error('❌ 自动首评巡检异常:', err.message);
  } finally {
    await browser.close().catch(() => {});
  }
}

if (process.argv[1]?.endsWith('xhs-comment-seeder.js')) {
  seedMatureNotes({ silent: true, maxPerRun: 5 }).catch(console.error);
}
