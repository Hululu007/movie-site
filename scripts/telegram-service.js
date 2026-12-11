/**
 * Telegram 官方频道 / 影迷交流群 每日自动推片机器人服务
 */
import { execFileSync } from 'child_process';

const DEFAULT_BOT_TOKEN = '9105332535:AAEyAFqc0TFyWQysqF_TfVQpMMDkPT8tT58';

export function getBotToken() {
  return process.env.TELEGRAM_BOT_TOKEN || DEFAULT_BOT_TOKEN;
}

export function getPublicChannelId() {
  return process.env.TELEGRAM_CHANNEL_ID || '@xkykMoviePan';
}

export function getTelegramProxyUrl() {
  if (process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true') {
    return '';
  }
  return (
    process.env.TELEGRAM_PROXY ||
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    (process.platform === 'win32' ? 'http://127.0.0.1:7897' : '')
  ).trim();
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildMovieHashtags(movie) {
  const title = movie.title || '最新热播佳作';
  const cleanTitleTag = title.replace(/[\s·:：\-—_—\(\)（）\+]/g, '');
  const tagList = [`#${cleanTitleTag}`, `#${movie.category || '电影'}`];
  if (movie.year) tagList.push(`#${movie.year}年`);

  if (Array.isArray(movie.tags)) {
    movie.tags.slice(0, 3).forEach(t => {
      const cleanT = String(t).replace(/[\s·:：\-]/g, '');
      if (cleanT && !tagList.includes(`#${cleanT}`)) tagList.push(`#${cleanT}`);
    });
  }

  if (movie.share_link_uc) tagList.push('#UC网盘');
  if (movie.share_link) tagList.push('#夸克网盘');
  if (movie.online_play_url) tagList.push('#在线播放');
  tagList.push('#4K原盘', '#影视资源');
  return tagList.join(' ');
}

/**
 * 统一调用 Telegram Bot API：
 * - GitHub Actions / CI 环境：严格直连 fetch（无代理）
 * - 本地环境：自动使用 TELEGRAM_PROXY / HTTPS_PROXY / HTTP_PROXY（Windows 默认 127.0.0.1:7897）通过 curl 访问
 */
async function telegramRequest(token, method, payload = null) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const isPost = payload !== null;
  const body = isPost ? JSON.stringify(payload) : undefined;
  const proxyUrl = getTelegramProxyUrl();
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'curl.exe' : 'curl';

  for (let attempt = 0; attempt <= 2; attempt++) {
    let data = null;

    if (!proxyUrl) {
      try {
        const res = await fetch(url, {
          method: isPost ? 'POST' : 'GET',
          headers: isPost ? { 'Content-Type': 'application/json' } : undefined,
          body,
          signal: AbortSignal.timeout(8000)
        });
        data = await res.json();
      } catch {
        // fall through to direct curl
      }
    }

    if (!data) {
      const args = ['-s', '-m', '12'];
      if (isWin) args.push('--ssl-no-revoke');
      if (proxyUrl) args.push('-x', proxyUrl);
      if (isPost) {
        args.push('-X', 'POST', '-H', 'Content-Type: application/json; charset=utf-8', '--data-binary', '@-');
      }
      args.push(url);

      const out = execFileSync(cmd, args, { input: body, encoding: 'utf8', timeout: 15000 });
      data = JSON.parse(out);
    }

    if (!data.ok && data.error_code === 429 && data.parameters?.retry_after && attempt < 2) {
      const waitMs = (Number(data.parameters.retry_after) + 1) * 1000;
      console.warn(`⏳ Telegram 触发限流 (429)，等待 ${Math.ceil(waitMs / 1000)} 秒后重试...`);
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }

    return data;
  }
}

/**
 * 自动从机器人近期 Updates 中侦测目标群组的 chat_id
 */
export async function detectChatId(botToken = getBotToken()) {
  try {
    const data = await telegramRequest(botToken, 'getUpdates');
    if (!data.ok || !data.result || data.result.length === 0) {
      return null;
    }
    // 优先寻找 group 或 supergroup 或 channel 类型的 chat
    for (let i = data.result.length - 1; i >= 0; i--) {
      const update = data.result[i];
      const chat = update.message?.chat || update.channel_post?.chat || update.my_chat_member?.chat;
      if (chat && (chat.type === 'group' || chat.type === 'supergroup' || chat.type === 'channel')) {
        return {
          id: chat.id,
          title: chat.title,
          username: chat.username || null,
          type: chat.type
        };
      }
    }
    return null;
  } catch (err) {
    console.warn('⚠️ 获取 TG ChatId 异常:', err.message);
    return null;
  }
}

/**
 * 向 Telegram 群组发送单条文本消息 (支持 Markdown / HTML)
 */
export async function sendTelegramMessage(text, { chatId = null, parseMode = 'HTML' } = {}) {
  const token = getBotToken();
  const targetChatId = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!targetChatId) {
    console.warn('⚠️ 未配置 TELEGRAM_CHAT_ID，跳过 TG 发送');
    return false;
  }

  try {
    const data = await telegramRequest(token, 'sendMessage', {
      chat_id: targetChatId,
      text: text,
      parse_mode: parseMode,
      disable_web_page_preview: false
    });
    return Boolean(data.ok);
  } catch (err) {
    console.error('❌ 发送 TG 消息失败:', err.message);
    return false;
  }
}

/**
 * 每日新片自动推片图文海报卡片 (带在线播放与专属转存按钮)
 */
export async function sendMovieCardToTelegram(movie, { chatId = null } = {}) {
  const token = getBotToken();
  const targetChatId = chatId || process.env.TELEGRAM_CHAT_ID;
  if (!targetChatId) return false;

  const title = movie.title || '最新热播佳作';

  // 严格资源质检门禁：只有包含有效可用网盘（UC/夸克）或在线播放流的影视，才允许推送至 TG 交流群
  const hasUc = Boolean(movie.share_link_uc && movie.share_link_uc.trim().length > 10);
  const hasQuark = Boolean(movie.share_link && movie.share_link.trim().length > 10);
  const hasStream = Boolean(movie.online_play_url && movie.online_play_url.trim().length > 10);
  const hasValidResource = hasUc || hasQuark || hasStream;

  if (!hasValidResource) {
    console.warn(`  ⚠️ 影视《${title}》暂无任何可用资源（无网盘、无在线流），严格拦截不予推送到 TG 群！`);
    return false;
  }
  const year = movie.year || '2024';
  const score = movie.score ? `★ ${Number(movie.score).toFixed(1)} 分` : '★ 8.5+ 推荐';
  const intro = movie.intro ? movie.intro.slice(0, 100) + '...' : '高清原盘无损转存，免广告在线极速秒播。';
  const siteUrl = `https://xkykmovie.com/movie/${movie.id}`;

  const hashtagsText = `${buildMovieHashtags(movie)} #星光影库`;

  const caption = `🎬 <b>【每日热映·4K高清推荐】</b>\n` +
    `━━━━━━━━━━━━━━━\n` +
    `🍿 <b>片名</b>：<b>${title}</b> (${year})\n` +
    `⭐ <b>评分</b>：${score} | <b>类别</b>：${movie.category || '电影'}\n` +
    `👥 <b>主演</b>：${movie.actors || '精选全明星阵容'}\n\n` +
    `📖 <b>简介</b>：${intro}\n` +
    `━━━━━━━━━━━━━━━\n` +
    `⚡ <b>获取与观看通道</b>：\n` +
    (movie.online_play_url ? `▶️ <a href="${siteUrl}#onlinePlayerSection">在线极速播放</a>\n` : '') +
    (movie.share_link_uc ? `📥 <a href="${movie.share_link_uc}">UC网盘专属转存</a>\n` : '') +
    (movie.share_link ? `💾 <a href="${movie.share_link}">夸克网盘无损秒传</a>\n` : '') +
    `🌐 <a href="${siteUrl}">进入网站详情页完整浏览</a>\n\n` +
    `🏷️ <b>检索标签</b>：\n${hashtagsText}`;

  // 快捷内联按钮 (Inline Keyboard)
  const inlineButtons = [];
  const row1 = [];
  if (movie.online_play_url) {
    row1.push({ text: '▶️ 立即在线看', url: `${siteUrl}#onlinePlayerSection` });
  }
  if (movie.share_link_uc) {
    row1.push({ text: '⚡ UC秒存', url: movie.share_link_uc });
  } else if (movie.share_link) {
    row1.push({ text: '💾 夸克转存', url: movie.share_link });
  }
  if (row1.length > 0) inlineButtons.push(row1);
  inlineButtons.push([{ text: '🌐 打开星光影库官网', url: 'https://xkykmovie.com/' }]);

  try {
    const posterUrl = movie.poster_url || 'https://images.unsplash.com/photo-1489599849927-2ee91cede3ba?q=80&w=600';
    const data = await telegramRequest(token, 'sendPhoto', {
      chat_id: targetChatId,
      photo: posterUrl,
      caption: caption,
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: inlineButtons
      }
    });
    return Boolean(data.ok);
  } catch (err) {
    console.warn(`⚠️ 发送电影《${title}》海报至 TG 异常:`, err.message);
    // 降级为纯文本
    return sendTelegramMessage(caption, { chatId: targetChatId });
  }
}

/**
 * 面向公开频道（如 @xkykMoviePan）的爬虫友好推片格式：
 * 正文直接明文露出网盘分享链接，确保 PanSou / PanHub / 下游爬虫可直接从 t.me/s/ 解析收录
 */
export async function sendCrawlerPostToChannel(movie, { chatId = getPublicChannelId() } = {}) {
  const token = getBotToken();
  const quarkUrl = (movie.share_link || '').trim();
  const ucUrl = (movie.share_link_uc || '').trim();
  if (quarkUrl.length <= 10 && ucUrl.length <= 10) {
    return { ok: false, reason: 'no_drive_link' };
  }

  const title = movie.title || '精选热播影视';
  const year = movie.year || '';
  const category = movie.category || '电影';
  const score = movie.score ? `★ ${Number(movie.score).toFixed(1)}` : '★ 8.0+';
  const seriesPart = (category === '电视剧' || category === '综艺' || category === '动漫')
    ? (movie.is_finished
      ? (movie.total_episodes ? ` | 全${movie.total_episodes}集` : ' | 已完结')
      : (movie.current_episode ? ` | 更新至第${movie.current_episode}集` : ' | 连载中'))
    : '';
  const actors = movie.actors ? escapeHtml(movie.actors.slice(0, 60)) : '';
  const introRaw = movie.intro ? movie.intro.replace(/\s+/g, ' ').trim() : '';
  const intro = introRaw ? escapeHtml(introRaw.slice(0, 90)) + (introRaw.length > 90 ? '...' : '') : '';
  const siteUrl = `https://xkykmovie.com/movie/${movie.id}`;

  const lines = [
    `🎬 <b>《${escapeHtml(title)}》${year ? ` (${year})` : ''} 4K超清原盘</b>`,
    `⭐ ${score} | 📂 ${escapeHtml(category)}${seriesPart}`
  ];
  if (actors) lines.push(`👥 主演：${actors}`);
  if (intro) lines.push(`📖 简介：${intro}`);
  lines.push('');
  if (quarkUrl.length > 10) lines.push(`夸克网盘：${quarkUrl}`);
  if (ucUrl.length > 10) lines.push(`UC网盘：${ucUrl}`);
  lines.push(`在线观看：${siteUrl}`);
  lines.push('');
  lines.push(buildMovieHashtags(movie));

  const caption = lines.join('\n');

  const trySendMessageFallback = async () => {
    const data = await telegramRequest(token, 'sendMessage', {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    });
    return {
      ok: Boolean(data.ok),
      messageId: data.result?.message_id || null,
      error: data.description || null
    };
  };

  try {
    if (movie.poster_url) {
      const data = await telegramRequest(token, 'sendPhoto', {
        chat_id: chatId,
        photo: movie.poster_url,
        caption,
        parse_mode: 'HTML'
      });
      if (data.ok) {
        return {
          ok: true,
          messageId: data.result?.message_id || null,
          error: null
        };
      }
      console.warn(`⚠️ [${chatId}] sendPhoto 未通过 (${data.description || 'unknown'})，降级为纯文本推送《${title}》`);
    }
    return await trySendMessageFallback();
  } catch (err) {
    console.warn(`⚠️ [${chatId}] 发送《${title}》异常，尝试纯文本降级:`, err.message);
    return await trySendMessageFallback().catch(e => ({ ok: false, messageId: null, error: e.message }));
  }
}
