import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';
import { getMovies } from '../src/lib/db.js';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const USER_DATA_DIR = 'C:/Users/dy776/.gemini/antigravity/scratch/xhs_chrome_profile';
const AUTHOR_PROFILE_ID = '67a0997c000000000a03d69e';
const PROCESSED_USERS_FILE = path.resolve('xhs_replied_users.json');

// 触发回复的意图关键词库（精准覆盖扣1、怎么看、在哪看、求资源等互动表达）
const TRIGGER_KEYWORDS = [
  '1', '111', '扣1', '+1',
  '怎么看', '在哪里看', '在哪看', '去哪看', '哪里看', '在哪能看', '哪里能看', '如何看',
  '怎么搜', '怎么找', '怎么看全片',
  '想看', '求片', '求看', '求资源', '有资源吗', '求链接', '求分享', '求发', '发我',
  '看全片', '看全集', '指引', '指南', '蹲', '蹲个', '私我', '求', '666'
];

// 回复评论区的话术库（3A 轻度自然谐音替换 + 高随机度，避免敏感词和千篇一律）
const COMMENT_REPLIES = [
  '收到啦宝子～高清版和看片指路都放主y置顶啦，也可以小窗口滴滴我呀',
  '看到啦！画质超清晰的，点我头像进主y就能看到，或者小窗发我个1哦✨',
  '来啦来啦，完整版都理好放主y了，小窗口回你也很快的👇',
  '好嘞友友，大屏看细节超绝！可以戳我主y看看，也可以小窗发我消息哈',
  '已收到！指路已经备好啦，点我头像进主y或者直接sx我都能秒拿🍿',
  '宝子久等了～直接看我主y介绍或者小窗口滴滴我，第一时间发你指路哦',
  '收到收到！这部真的值得刷，高清指路在主y，或者小窗我发个【想看】也行～',
  '来咯！已经给你理好啦，戳我主y就能找到，也可以小窗口直接问我呀✨'
];

function loadProcessedUsers() {
  if (fs.existsSync(PROCESSED_USERS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PROCESSED_USERS_FILE, 'utf-8'));
    } catch {
      return [];
    }
  }
  return [];
}

function saveProcessedUsers(list) {
  fs.writeFileSync(PROCESSED_USERS_FILE, JSON.stringify(list, null, 2), 'utf-8');
}

/**
 * 严格、精准判定评论是否表达了“求片/求指引/扣1/询问怎么看”意图
 */
export function isTriggerComment(rawContent) {
  if (!rawContent || typeof rawContent !== 'string') return false;
  const content = rawContent.trim();
  
  if (/^1+$/.test(content) || /扣\s*1/.test(content) || /\+1/.test(content)) {
    return true;
  }

  return TRIGGER_KEYWORDS.some(kw => {
    if (kw === '1') return false;
    return content.includes(kw);
  });
}

/**
 * 核心巡检与自动回复服务：
 * 扫描前台主页最新笔记评论区，识别“想看 / 怎么看 / 扣1”，直接针对该评论执行 @回复 并引导下一步
 */
export async function runAutoReplyBot({ silent = true, maxNotesToCheck = 10 } = {}) {
  console.log(`\n===============================================================`);
  console.log(`🤖 启动小红书【评论互动自动回复机器人】...`);
  console.log(`===============================================================`);

  const processedUsers = new Set(loadProcessedUsers());
  console.log(`📋 历史已处理互动用户数: ${processedUsers.size} 人`);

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
    // 方案 2B：优先访问通知页获取有新评论的笔记链接，不再逐篇遍历主页旧帖
    console.log('🔔 正在访问小红书通知页 (/notification) 检索最新评论...');
    await page.goto('https://www.xiaohongshu.com/notification', {
      waitUntil: 'networkidle2',
      timeout: 30000
    });
    await new Promise(r => setTimeout(r, 3500));

    // 尝试点击切换到“评论和@”标签页
    await page.evaluate(() => {
      const tabs = Array.from(document.querySelectorAll('div, span, button, li'));
      const commentTab = tabs.find(el => {
        const t = el.innerText ? el.innerText.trim() : '';
        return t === '评论和@' || t === '评论';
      });
      if (commentTab) commentTab.click();
    });
    await new Promise(r => setTimeout(r, 2500));

    // 从通知列表中提取有新评论的笔记跳转链接与标题
    const notifNotes = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"]'));
      const seen = new Set();
      const result = [];
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const container = a.closest('[class*="item"], [class*="notification"], li, div') || a.parentElement;
        const rawText = (container?.innerText || a.innerText || '').trim();
        const titleLine = rawText.split('\n').find(l => l.trim().length > 2) || '通知笔记';
        result.push({
          title: titleLine.trim().slice(0, 40),
          noteUrl: href.startsWith('http') ? href : `https://www.xiaohongshu.com${href}`
        });
      }
      return result;
    });

    let targetNotes = notifNotes.slice(0, maxNotesToCheck);

    // 若通知页未能解析出链接，则仅回退检查主页前 3 篇最新笔记保底
    if (targetNotes.length === 0) {
      console.log('ℹ️ 通知页暂未检测到待处理新评论链接，轻量巡检主页最新 3 篇...');
      await page.goto(`https://www.xiaohongshu.com/user/profile/${AUTHOR_PROFILE_ID}`, {
        waitUntil: 'networkidle2',
        timeout: 30000
      });
      await new Promise(r => setTimeout(r, 3500));

      targetNotes = await page.evaluate(() => {
        const cards = Array.from(document.querySelectorAll('.note-item, section'));
        return cards.slice(0, 3).map(c => {
          const title = (c.innerText || '').split('\n')[0].trim();
          const a = c.querySelector('a[href*="/explore/"], a[href*="/discovery/item/"], a.cover');
          const href = a ? a.getAttribute('href') : '';
          return {
            title,
            noteUrl: href ? (href.startsWith('http') ? href : `https://www.xiaohongshu.com${href}`) : ''
          };
        }).filter(n => n.title && n.noteUrl);
      });
    }

    console.log(`📌 本轮锁定需核验评论的笔记数: ${targetNotes.length} 篇`);
    let repliedTotal = 0;

    for (let i = 0; i < targetNotes.length; i++) {
      const targetTitle = targetNotes[i].title;
      const targetUrl = targetNotes[i].noteUrl;

      try {
        await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 25000 });
        await new Promise(r => setTimeout(r, 3000));
      } catch {
        continue;
      }

      // 提取弹窗内所有评论
      const commentsToReply = await page.evaluate((keywords) => {
        const items = Array.from(document.querySelectorAll('.comment-item, .parent-comment, [class*="comment-item"]'));
        const list = [];

        items.forEach((el, index) => {
          const text = (el.innerText || '').trim();
          // 如果该节点本身是作者发的，跳过
          const authorEl = el.querySelector('.name, .author, [class*="name"]');

          if (text.includes('作者') && !text.includes('回复 作者')) {
            return;
          }

          const contentEl = el.querySelector('.content, .note-text, .comment-content, .text') || el;
          const content = (contentEl.innerText || '').trim();

          // 意图匹配
          let isMatch = false;
          if (/^1+$/.test(content) || /扣\s*1/.test(content) || /\+1/.test(content)) {
            isMatch = true;
          } else {
            isMatch = keywords.some(kw => kw !== '1' && (content.includes(kw) || text.includes(kw)));
          }

          // 检查该条评论下方是否已经有作者回复过了
          const hasAuthorReplied = text.includes('作者') && (text.includes('宝子') || text.includes('收到') || text.includes('主y') || text.includes('小窗') || text.includes('滴滴') || text.includes('指路'));

          const userProfileLink = el.querySelector('a[href*="/user/profile/"]');
          const userProfileHref = userProfileLink ? userProfileLink.getAttribute('href') : '';
          const authorName = userProfileLink ? userProfileLink.innerText.trim().replace(/\n.*$/, '').trim() : (authorEl ? authorEl.innerText.trim() : '');

          if (isMatch && !hasAuthorReplied && authorName) {
            list.push({
              index,
              userName: authorName,
              userProfileHref,
              content: content.slice(0, 50)
            });
          }
        });

        return list;
      }, TRIGGER_KEYWORDS);

      if (commentsToReply.length > 0) {
        console.log(`\n🎯 在《${targetTitle}》中发现 ${commentsToReply.length} 条待回复留言:`);
      }

      for (const item of commentsToReply) {
        if (processedUsers.has(item.userName)) {
          continue;
        }

        console.log(`  💬 正在回复用户 [${item.userName}]: "${item.content}"`);

        // 点击该条评论下的【回复】按钮
        const clicked = await page.evaluate((userName) => {
          const items = Array.from(document.querySelectorAll('.comment-item, .parent-comment, [class*="comment-item"]'));
          const target = items.find(el => {
            const author = el.querySelector('.name, .author, [class*="name"]')?.innerText?.trim();
            return author === userName;
          });
          if (target) {
            const replyBtn = Array.from(target.querySelectorAll('span, button, a')).find(el => el.innerText && el.innerText.trim() === '回复');
            if (replyBtn) {
              replyBtn.click();
              return true;
            }
          }
          return false;
        }, item.userName);

        if (!clicked) {
          console.warn(`    ⚠️ 未能点击到 [${item.userName}] 的回复按钮`);
          continue;
        }

        await new Promise(r => setTimeout(r, 800));

        // 输入回复内容
        const replyText = COMMENT_REPLIES[Math.floor(Math.random() * COMMENT_REPLIES.length)];
        await page.focus('#content-textarea, .content-input');
        await new Promise(r => setTimeout(r, 300));
        await page.keyboard.type(replyText, { delay: 35 });
        await new Promise(r => setTimeout(r, 800));

        // 点击发送
        const sent = await page.evaluate(() => {
          const btn = document.querySelector('button.submit, .btn.submit');
          if (btn) {
            btn.click();
            return true;
          }
          return false;
        });

        if (sent) {
          console.log(`    🎉 成功公开回复用户 [${item.userName}]: "${replyText}"`);
          processedUsers.add(item.userName);
          saveProcessedUsers(Array.from(processedUsers));
          repliedTotal++;

          // 触发主动私信直达
          if (item.userProfileHref) {
            try {
              console.log(`    ✉️ 正在打开用户 [${item.userName}] 个人主页，触发主动私信...`);
              const dmPage = await browser.newPage();
              const userIdMatch = item.userProfileHref.match(/\/user\/profile\/([a-zA-Z0-9]+)/);
              const userId = userIdMatch ? userIdMatch[1] : null;

              let chatReady = false;

              // 优先使用 openUid 直达私信对话框
              if (userId) {
                try {
                  await dmPage.goto(`https://www.xiaohongshu.com/chat?openUid=${userId}`, { waitUntil: 'networkidle2', timeout: 20000 });
                  await dmPage.waitForSelector('.xhs-im-input-bar-editor', { timeout: 8000 });
                  chatReady = true;
                } catch (e) {
                  console.log(`    ℹ️ openUid 直达超时，切换为主页图标点击模式...`);
                }
              }

              // 备选方案：访问个人主页点击【发消息】图标按钮
              if (!chatReady) {
                const fullProfileUrl = item.userProfileHref.startsWith('http')
                  ? item.userProfileHref
                  : `https://www.xiaohongshu.com${item.userProfileHref}`;
                await dmPage.goto(fullProfileUrl, { waitUntil: 'networkidle2', timeout: 20000 });
                await new Promise(r => setTimeout(r, 1500));

                const clickedIm = await dmPage.evaluate(() => {
                  const imBtn = document.querySelector('.xhs-user-im-btn, button[title="发消息"]');
                  if (imBtn) {
                    imBtn.click();
                    return true;
                  }
                  return false;
                });

                if (clickedIm) {
                  await new Promise(r => setTimeout(r, 2500));
                  const allPages = await browser.pages();
                  const chatPage = allPages.find(p => p.url().includes('/chat')) || dmPage;
                  await chatPage.waitForSelector('.xhs-im-input-bar-editor', { timeout: 10000 });
                  chatReady = true;
                }
              }

              if (chatReady) {
                const allPages = await browser.pages();
                const activeChatPage = allPages.find(p => p.url().includes('/chat')) || dmPage;

                await activeChatPage.focus('.xhs-im-input-bar-editor');
                await new Promise(r => setTimeout(r, 300));

                let matchedMovie = null;
                try {
                  const cleanTitle = targetTitle.match(/《([^》]+)》/)?.[1] || targetTitle;
                  const movies = await getMovies({ search: cleanTitle, limit: 1 });
                  if (movies && movies.length > 0) matchedMovie = movies[0];
                } catch (e) {}

                // 方案 4A：主动首条私信绝对不带任何 https:// 链接或网盘链接，只发纯文字引导；等对方回复后再由 chat-replier 响应
                const cleanMovieName = matchedMovie ? matchedMovie.title : (targetTitle.match(/《([^》]+)》/)?.[1] || '这部影视');
                const dmMessage = `宝子看到你在评论区问《${cleanMovieName}》啦～手机浏览器直接搜【星光影库】就能找到高清版在线看；如果没找到，直接在这里回我个数字【1】，我再把详细指路发给你🍿`;

                const lines = dmMessage.split('\n');
                for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
                  await activeChatPage.keyboard.type(lines[lineIdx], { delay: 15 });
                  if (lineIdx < lines.length - 1) {
                    await activeChatPage.keyboard.down('Shift');
                    await activeChatPage.keyboard.press('Enter');
                    await activeChatPage.keyboard.up('Shift');
                    await new Promise(r => setTimeout(r, 100));
                  }
                }
                await new Promise(r => setTimeout(r, 400));
                await activeChatPage.keyboard.press('Enter');
                await new Promise(r => setTimeout(r, 1500));
                console.log(`    🎉 主动私信资源已成功送达用户 [${item.userName}]！`);
                if (activeChatPage !== page) await activeChatPage.close().catch(() => {});
              } else {
                console.warn(`    ⚠️ 未能成功唤起用户 [${item.userName}] 的私信会话`);
              }
              if (!dmPage.isClosed() && dmPage !== page) await dmPage.close().catch(() => {});
            } catch (dmErr) {
              console.warn(`    ⚠️ 主动私信执行异常:`, dmErr.message);
            }
          }
        }

        // 频控保护
        const waitSec = Math.floor(Math.random() * 4) + 4;
        await new Promise(r => setTimeout(r, waitSec * 1000));
      }

      // 关闭详情弹窗
      await page.keyboard.press('Escape');
      await new Promise(r => setTimeout(r, 1500));
    }

    saveProcessedUsers(Array.from(processedUsers));
    console.log(`\n===============================================================`);
    console.log(`🎉 互动回复巡检完成，本轮成功响应新用户: ${repliedTotal} 位！`);
    console.log(`===============================================================\n`);

  } catch (err) {
    console.error('❌ 互动回复机器人巡检异常:', err.message);
  } finally {
    await browser.close().catch(() => {});
  }
}

if (process.argv[1]?.endsWith('xhs-auto-replier.js')) {
  runAutoReplyBot({ silent: true }).catch(console.error);
}
