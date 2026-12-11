import puppeteer from 'puppeteer-core';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { getDbPool } from '../src/lib/db.js';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUTPUT_DIR = path.resolve('public/xhs-covers');

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

/**
 * 1. 从 Supabase 获取影视详情
 */
export async function getMovieData(keyword) {
  const pool = getDbPool();
  let query = 'SELECT * FROM resources_with_drives ';
  const params = [];
  if (keyword) {
    query += 'WHERE title ILIKE $1 LIMIT 1';
    params.push(`%${keyword}%`);
  } else {
    query += 'ORDER BY created_at DESC LIMIT 1';
  }
  const res = await pool.query(query, params);
  return res.rows[0] || null;
}

/**
 * 健壮下载海报为 Buffer（自动尝试环境变量代理、本地 Clash 端口 7897/7890、CDN 镜像 wsrv.nl 及直连）
 */
export function fetchPosterBuffer(rawPoster) {
  if (!rawPoster) return null;
  const isWin = process.platform === 'win32';
  const curlBin = isWin ? 'curl.exe' : 'curl';
  const proxies = [
    process.env.HTTP_PROXY || process.env.HTTPS_PROXY,
    'http://127.0.0.1:7897',
    'http://127.0.0.1:7890',
    null
  ].filter((v, i, a) => a.indexOf(v) === i);

  // 1. 尝试直接拉取原图
  for (const proxy of proxies) {
    try {
      const args = ['-s', '-L', '--max-time', '15'];
      if (proxy) args.push('-x', proxy);
      args.push(rawPoster);
      const buf = execFileSync(curlBin, args, { maxBuffer: 15 * 1024 * 1024, timeout: 18000 });
      if (buf && buf.length > 2000) {
        return buf;
      }
    } catch (e) {}
  }

  // 2. 尝试国内可访问的 CDN 镜像
  const mirrorUrl = `https://wsrv.nl/?url=${encodeURIComponent(rawPoster)}`;
  for (const proxy of proxies) {
    try {
      const args = ['-s', '-L', '--max-time', '15'];
      if (proxy) args.push('-x', proxy);
      args.push(mirrorUrl);
      const buf = execFileSync(curlBin, args, { maxBuffer: 15 * 1024 * 1024, timeout: 18000 });
      if (buf && buf.length > 2000) {
        return buf;
      }
    } catch (e) {}
  }

  return null;
}

function parseStills(rawStills) {
  if (Array.isArray(rawStills)) return rawStills.filter(Boolean);
  if (typeof rawStills === 'string') {
    try {
      const parsed = JSON.parse(rawStills);
      if (Array.isArray(parsed)) return parsed.filter(Boolean);
    } catch {}
  }
  return [];
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildCoverHtml(templateName, { title, year, category, score, genres, actors, introQuote, posterDataUrl, stillDataUrls }) {
  const safeTitle = escapeHtml(title);
  const safeQuote = escapeHtml(introQuote);
  const safeActors = escapeHtml(actors);
  const safeCategory = escapeHtml(category);
  const heroImg = stillDataUrls[0] || posterDataUrl;
  const subImg1 = stillDataUrls[1] || posterDataUrl;
  const subImg2 = stillDataUrls[2] || stillDataUrls[0] || posterDataUrl;

  if (templateName === 'cinematic-stills') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#111318;color:#f8fafc;display:flex;flex-direction:column;overflow:hidden;}
      .collage{display:grid;grid-template-rows:620px 330px;gap:12px;padding:24px 24px 0 24px;}
      .hero{width:100%;height:100%;border-radius:20px;overflow:hidden;position:relative;}
      .hero img,.sub img{width:100%;height:100%;object-fit:cover;display:block;}
      .sub-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;}
      .sub{border-radius:16px;overflow:hidden;}
      .pill{position:absolute;top:24px;left:24px;background:rgba(17,19,24,0.78);backdrop-filter:blur(8px);padding:10px 22px;border-radius:999px;font-size:24px;font-weight:700;color:#fbbf24;border:1px solid rgba(251,191,36,0.35);}
      .bottom{flex:1;padding:34px 42px 42px;display:flex;flex-direction:column;justify-content:space-between;}
      .meta{display:flex;align-items:center;gap:14px;font-size:24px;color:#94a3b8;font-weight:600;}
      .score{color:#fbbf24;font-weight:800;}
      .title{font-size:66px;font-weight:900;line-height:1.12;color:#ffffff;letter-spacing:-1px;}
      .quote{font-size:28px;line-height:1.48;color:#cbd5e1;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
      .tags{display:flex;gap:10px;}
      .tag{background:rgba(255,255,255,0.08);padding:8px 18px;border-radius:8px;font-size:21px;color:#e2e8f0;}
    </style></head><body>
      <div class="collage">
        <div class="hero"><img src="${heroImg}"/><div class="pill">${year ? `${year} · ` : ''}${safeCategory}</div></div>
        <div class="sub-row">
          <div class="sub"><img src="${subImg1}"/></div>
          <div class="sub"><img src="${subImg2}"/></div>
        </div>
      </div>
      <div class="bottom">
        <div class="meta"><span class="score">★ ${score}</span><span>·</span><span>${genres.map(escapeHtml).join(' / ')}</span></div>
        <div class="title">${safeTitle}</div>
        <div class="quote">${safeQuote}</div>
        <div class="tags">${genres.map(g => `<span class="tag">#${escapeHtml(g)}</span>`).join('')}</div>
      </div>
    </body></html>`;
  }

  if (templateName === 'minimal-poster') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#0a0a0c;color:#fff;position:relative;overflow:hidden;}
      .bg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;}
      .scrim{position:absolute;inset:0;background:linear-gradient(180deg,rgba(10,10,12,0.08) 0%,rgba(10,10,12,0.18) 45%,rgba(10,10,12,0.88) 78%,rgba(10,10,12,0.98) 100%);}
      .top-tag{position:absolute;top:48px;right:48px;background:rgba(0,0,0,0.62);backdrop-filter:blur(8px);padding:12px 24px;border-radius:12px;font-size:24px;font-weight:700;color:#fde68a;border:1px solid rgba(253,230,138,0.3);}
      .footer{position:absolute;left:56px;right:56px;bottom:58px;display:flex;flex-direction:column;gap:20px;}
      .chips{display:flex;gap:12px;align-items:center;}
      .chip{background:rgba(255,255,255,0.16);backdrop-filter:blur(6px);padding:8px 18px;border-radius:999px;font-size:22px;font-weight:600;}
      .title{font-size:74px;font-weight:900;line-height:1.1;text-shadow:0 6px 24px rgba(0,0,0,0.75);}
      .quote{font-size:28px;line-height:1.5;color:#e2e8f0;border-left:5px solid #f59e0b;padding-left:20px;}
    </style></head><body>
      <img class="bg" src="${posterDataUrl}"/>
      <div class="scrim"></div>
      <div class="top-tag">豆瓣 ${score} 分</div>
      <div class="footer">
        <div class="chips"><span class="chip">${year || '热映'}</span><span class="chip">${safeCategory}</span>${genres.slice(0, 2).map(g => `<span class="chip">${escapeHtml(g)}</span>`).join('')}</div>
        <div class="title">${safeTitle}</div>
        <div class="quote">${safeQuote}</div>
      </div>
    </body></html>`;
  }

  if (templateName === 'editorial-light') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#f5f2eb;color:#18181b;padding:54px 60px;display:flex;flex-direction:column;justify-content:space-between;}
      .top{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid #18181b;padding-bottom:18px;font-size:22px;font-weight:700;letter-spacing:1.5px;color:#52525b;}
      .frame{width:100%;height:780px;border-radius:16px;overflow:hidden;box-shadow:0 24px 48px rgba(24,24,27,0.14);}
      .frame img{width:100%;height:100%;object-fit:cover;display:block;}
      .info{display:flex;flex-direction:column;gap:18px;}
      .row{display:flex;align-items:baseline;justify-content:space-between;gap:20px;}
      .title{font-size:62px;font-weight:900;line-height:1.12;color:#09090b;}
      .score-box{background:#18181b;color:#f5f2eb;padding:10px 22px;border-radius:12px;font-size:28px;font-weight:800;flex-shrink:0;}
      .quote{font-size:27px;line-height:1.5;color:#3f3f46;}
      .meta{font-size:22px;color:#71717a;font-weight:600;}
    </style></head><body>
      <div class="top"><span>WEEKLY FILM JOURNAL</span><span>${year || ''} · ${safeCategory}</span></div>
      <div class="frame"><img src="${heroImg}"/></div>
      <div class="info">
        <div class="row"><div class="title">${safeTitle}</div><div class="score-box">★ ${score}</div></div>
        <div class="quote">${safeQuote}</div>
        <div class="meta">${genres.map(escapeHtml).join(' · ')} ｜ ${safeActors}</div>
      </div>
    </body></html>`;
  }

  if (templateName === 'vertical-axis') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#121316;color:#f4f4f5;display:grid;grid-template-columns:270px 1fr;overflow:hidden;}
      .axis{padding:64px 36px;display:flex;flex-direction:column;justify-content:space-between;align-items:center;border-right:1px solid rgba(255,255,255,0.1);background:#16181d;}
      .v-title{writing-mode:vertical-rl;text-orientation:upright;font-size:64px;font-weight:900;letter-spacing:8px;line-height:1.2;max-height:920px;overflow:hidden;color:#fff;}
      .v-meta{display:flex;flex-direction:column;align-items:center;gap:14px;text-align:center;}
      .v-score{background:#f59e0b;color:#111;font-size:24px;font-weight:900;padding:8px 16px;border-radius:10px;}
      .v-year{font-size:22px;color:#a1a1aa;font-weight:700;letter-spacing:2px;}
      .visual{position:relative;overflow:hidden;display:flex;flex-direction:column;}
      .visual img{width:100%;height:100%;object-fit:cover;display:block;}
      .v-scrim{position:absolute;inset:0;background:linear-gradient(180deg,transparent 58%,rgba(18,19,22,0.92) 100%);}
      .v-foot{position:absolute;left:44px;right:44px;bottom:48px;display:flex;flex-direction:column;gap:14px;}
      .v-quote{font-size:27px;line-height:1.5;color:#e4e4e7;border-left:4px solid #f59e0b;padding-left:18px;}
      .v-tags{font-size:21px;color:#a1a1aa;}
    </style></head><body>
      <div class="axis">
        <div class="v-year">${year || '精选'} · ${safeCategory}</div>
        <div class="v-title">${safeTitle}</div>
        <div class="v-meta"><div class="v-score">★ ${score}</div></div>
      </div>
      <div class="visual">
        <img src="${heroImg}"/>
        <div class="v-scrim"></div>
        <div class="v-foot">
          <div class="v-quote">${safeQuote}</div>
          <div class="v-tags">${genres.map(escapeHtml).join(' · ')} ｜ ${safeActors}</div>
        </div>
      </div>
    </body></html>`;
  }

  if (templateName === 'top-title-scene') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#18181b;color:#fafafa;padding:56px 56px 48px;display:flex;flex-direction:column;gap:32px;overflow:hidden;}
      .head{display:flex;flex-direction:column;gap:18px;}
      .eyebrow{display:flex;justify-content:space-between;align-items:center;font-size:22px;font-weight:700;color:#fbbf24;letter-spacing:1px;}
      .title{font-size:70px;font-weight:900;line-height:1.1;color:#fff;}
      .quote{font-size:27px;line-height:1.45;color:#d4d4d8;}
      .scene{flex:1;border-radius:22px;overflow:hidden;position:relative;box-shadow:0 24px 54px rgba(0,0,0,0.65);}
      .scene img{width:100%;height:100%;object-fit:cover;display:block;}
      .foot{display:flex;justify-content:space-between;align-items:center;font-size:22px;color:#a1a1aa;padding-top:4px;}
      .chips{display:flex;gap:10px;}
      .chip{background:#27272a;padding:6px 16px;border-radius:8px;color:#e4e4e7;}
    </style></head><body>
      <div class="head">
        <div class="eyebrow"><span>${year ? `${year} · ` : ''}${safeCategory}</span><span>豆瓣 ★ ${score}</span></div>
        <div class="title">${safeTitle}</div>
        <div class="quote">${safeQuote}</div>
      </div>
      <div class="scene"><img src="${heroImg}"/></div>
      <div class="foot">
        <div class="chips">${genres.map(g => `<span class="chip">${escapeHtml(g)}</span>`).join('')}</div>
        <div>${safeActors}</div>
      </div>
    </body></html>`;
  }

  if (templateName === 'arch-frame') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#1a1715;color:#f5efe6;padding:56px 76px;display:flex;flex-direction:column;align-items:center;justify-content:space-between;text-align:center;overflow:hidden;}
      .kicker{font-size:22px;letter-spacing:4px;color:#d6b88d;font-weight:700;}
      .arch{width:760px;height:860px;border-radius:380px 380px 24px 24px;overflow:hidden;border:2px solid rgba(214,184,141,0.35);box-shadow:0 30px 60px rgba(0,0,0,0.65);}
      .arch img{width:100%;height:100%;object-fit:cover;display:block;}
      .title{font-size:62px;font-weight:900;line-height:1.15;color:#fff;}
      .sub{font-size:25px;line-height:1.5;color:#d6d3cd;max-width:860px;}
      .meta{display:flex;gap:18px;align-items:center;font-size:23px;color:#d6b88d;font-weight:700;}
    </style></head><body>
      <div class="kicker">CINEMA ARCHIVE · ${year || 'CLASSIC'}</div>
      <div class="arch"><img src="${posterDataUrl}"/></div>
      <div class="title">${safeTitle}</div>
      <div class="sub">${safeQuote}</div>
      <div class="meta"><span>★ ${score}</span><span>·</span><span>${safeCategory}</span><span>·</span><span>${genres.map(escapeHtml).join(' / ')}</span></div>
    </body></html>`;
  }

  if (templateName === 'color-block-pop') {
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
      *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
      body{width:1080px;height:1440px;background:#fef3c7;color:#111827;position:relative;overflow:hidden;padding:54px;display:flex;flex-direction:column;justify-content:space-between;}
      .accent{position:absolute;top:0;right:0;width:460px;height:520px;background:#f97316;border-bottom-left-radius:80px;z-index:0;}
      .top{position:relative;z-index:2;display:flex;justify-content:space-between;align-items:center;}
      .pill{background:#111827;color:#fef3c7;padding:10px 22px;border-radius:999px;font-size:22px;font-weight:800;}
      .score{background:#fff;color:#ea580c;padding:10px 24px;border-radius:14px;font-size:28px;font-weight:900;box-shadow:0 8px 20px rgba(0,0,0,0.12);}
      .card{position:relative;z-index:2;width:100%;height:760px;border-radius:26px;overflow:hidden;border:6px solid #111827;box-shadow:14px 14px 0 #111827;}
      .card img{width:100%;height:100%;object-fit:cover;display:block;}
      .foot{position:relative;z-index:2;display:flex;flex-direction:column;gap:14px;}
      .title{font-size:66px;font-weight:900;line-height:1.1;color:#111827;}
      .quote{font-size:27px;line-height:1.45;color:#374151;font-weight:600;}
      .tags{display:flex;gap:10px;}
      .tag{background:#111827;color:#fff;padding:7px 16px;border-radius:8px;font-size:20px;font-weight:700;}
    </style></head><body>
      <div class="accent"></div>
      <div class="top"><span class="pill">${year || '热映'} · ${safeCategory}</span><span class="score">★ ${score}</span></div>
      <div class="card"><img src="${heroImg}"/></div>
      <div class="foot">
        <div class="title">${safeTitle}</div>
        <div class="quote">${safeQuote}</div>
        <div class="tags">${genres.map(g => `<span class="tag">${escapeHtml(g)}</span>`).join('')}</div>
      </div>
    </body></html>`;
  }

  // split-classic (优化版双栏)
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    *{margin:0;padding:0;box-sizing:border-box;font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;}
    body{width:1080px;height:1440px;background:#090d16;color:#fff;overflow:hidden;position:relative;}
    .backdrop{position:absolute;inset:0;background-image:url('${posterDataUrl}');background-size:cover;background-position:center top;filter:blur(34px) brightness(0.28);transform:scale(1.1);}
    .overlay{position:absolute;inset:0;background:linear-gradient(180deg,rgba(9,13,22,0.35) 0%,rgba(9,13,22,0.88) 70%,rgba(9,13,22,0.98) 100%);}
    .content{position:relative;z-index:10;width:100%;height:100%;padding:64px;display:flex;flex-direction:column;justify-content:space-between;}
    .top-pill{align-self:flex-start;background:rgba(251,191,36,0.14);border:1px solid rgba(251,191,36,0.35);padding:10px 22px;border-radius:999px;font-size:23px;font-weight:700;color:#fbbf24;}
    .center{display:flex;gap:46px;align-items:center;}
    .poster{width:440px;height:630px;border-radius:24px;overflow:hidden;box-shadow:0 28px 60px rgba(0,0,0,0.8);flex-shrink:0;}
    .poster img{width:100%;height:100%;object-fit:cover;}
    .side{display:flex;flex-direction:column;gap:22px;}
    .title{font-size:62px;font-weight:900;line-height:1.15;}
    .score{font-size:32px;font-weight:800;color:#fbbf24;}
    .tags{display:flex;flex-wrap:wrap;gap:10px;}
    .tag{background:rgba(255,255,255,0.12);padding:7px 16px;border-radius:8px;font-size:21px;color:#e2e8f0;}
    .cast{font-size:22px;color:#94a3b8;line-height:1.5;}
    .quote-box{background:rgba(255,255,255,0.06);border-left:4px solid #f59e0b;padding:24px 30px;border-radius:14px;font-size:26px;line-height:1.5;color:#e2e8f0;}
  </style></head><body>
    <div class="backdrop"></div><div class="overlay"></div>
    <div class="content">
      <div class="top-pill">${year ? `${year} · ` : ''}${safeCategory}口碑推荐</div>
      <div class="center">
        <div class="poster"><img src="${posterDataUrl}"/></div>
        <div class="side">
          <div class="title">${safeTitle}</div>
          <div class="score">⭐ ${score} 分</div>
          <div class="tags">${genres.map(g => `<span class="tag">${escapeHtml(g)}</span>`).join('')}</div>
          <div class="cast">主演：${safeActors}</div>
        </div>
      </div>
      <div class="quote-box">${safeQuote}</div>
    </div>
  </body></html>`;
}

/**
 * 2. 使用 Chrome 无头渲染生成 3:4 多风格视觉封面图 (1080 x 1440)
 */
export async function renderXhsCover(movie, forceRegenerate = false, { template = null } = {}) {
  const fileName = `${movie.title.replace(/[\/\\?%*:|"<>]/g, '_')}_xhs_3x4.jpg`;
  const outputPath = path.join(OUTPUT_DIR, fileName);

  // 视觉完整封面文件必须 > 200KB；小于 200KB 说明缺少封面海报需重新生成
  if (!forceRegenerate && fs.existsSync(outputPath) && fs.statSync(outputPath).size > 200000) {
    console.log(`  ✓ 复用已缓存的高清视觉海报: ${outputPath}`);
    return outputPath;
  }

  const rawPoster = movie.poster_url || 'https://image.tmdb.org/t/p/w500/dXjYk7fnA6HNqhJHTnmeD6rV4Aw.jpg';
  const posterBuf = fetchPosterBuffer(rawPoster);
  if (!posterBuf) {
    throw new Error(`无法获取影视《${movie.title}》的海报图片，取消生成以防产出空白封面`);
  }
  const posterDataUrl = `data:image/jpeg;base64,${posterBuf.toString('base64')}`;
  console.log(`  ✓ 成功下载海报并转为本地 Base64 内存直嵌 (大小: ${(posterBuf.length / 1024).toFixed(1)} KB)`);

  // 按需拉取最多 3 张高清剧照用于拼图/杂志风模板
  const rawStills = parseStills(movie.stills).slice(0, 3);
  const stillDataUrls = [];
  for (const sUrl of rawStills) {
    const sBuf = fetchPosterBuffer(sUrl);
    if (sBuf) stillDataUrls.push(`data:image/jpeg;base64,${sBuf.toString('base64')}`);
  }

  const baseTemplates = ['minimal-poster', 'editorial-light', 'split-classic', 'vertical-axis', 'top-title-scene', 'arch-frame', 'color-block-pop'];
  const poolTemplates = stillDataUrls.length >= 2
    ? ['cinematic-stills', ...baseTemplates]
    : baseTemplates;
  const chosenTemplate = template || poolTemplates[Math.floor(Math.random() * poolTemplates.length)];
  console.log(`  🎨 本次封面采用视觉模板: ${chosenTemplate} (剧照: ${stillDataUrls.length} 张)`);

  const browser = await puppeteer.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1080, height: 1440, deviceScaleFactor: 1 });
  const genres = Array.isArray(movie.tags) ? movie.tags.slice(0, 3) : ['剧情', '热门'];
  const actors = movie.actors || '群星领衔主演';
  const score = movie.score || 8.0;
  const cleanIntro = (movie.intro || '').replace(/\s+/g, ' ').trim();
  const introQuote = cleanIntro
    ? (cleanIntro.length > 52 ? cleanIntro.slice(0, 52) + '...' : cleanIntro)
    : '光影与情绪拉满的一部口碑佳作，后劲大到走不出来。';

  const html = buildCoverHtml(chosenTemplate, {
    title: movie.title,
    year: movie.year || '',
    category: movie.category || '电影',
    score,
    genres,
    actors,
    introQuote,
    posterDataUrl,
    stillDataUrls
  });

  try {
    await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
    // 等待海报图片真实加载完毕
    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img'));
      await Promise.all(imgs.map(img => {
        if (img.complete) return Promise.resolve();
        return new Promise(resolve => {
          img.onload = resolve;
          img.onerror = resolve;
          setTimeout(resolve, 3000);
        });
      }));
    });
    await new Promise(r => setTimeout(r, 800));
    await page.screenshot({ path: outputPath, type: 'jpeg', quality: 95 });
    return outputPath;
  } finally {
    await browser.close().catch(() => {});
  }
}

/**
 * 3. 生成小红书高点击文案矩阵
 */
export function generateXhsCopy(movie) {
  const title = movie.title || '未知片名';
  const year = movie.year || '';
  const actors = Array.isArray(movie.actors) ? movie.actors.join(' / ') : (movie.actors || '群星领衔主演');
  const score = movie.score || 8.0;

  // 兼容 tags, genres (数组、JSON字符串或逗号分隔)
  let genres = ['剧情', '热门'];
  if (Array.isArray(movie.tags) && movie.tags.length > 0) {
    genres = movie.tags;
  } else if (movie.genres) {
    try {
      const parsed = Array.isArray(movie.genres) ? movie.genres : JSON.parse(movie.genres);
      if (Array.isArray(parsed) && parsed.length > 0) genres = parsed;
    } catch (e) {
      if (typeof movie.genres === 'string') {
        genres = movie.genres.split(/[\/,，\s]+/).filter(Boolean);
      }
    }
  }

  // 小红书标题上限严格为 20 个字。构建多风格爆款标题库，非片名文字严格控制在 9~12 字以内
  const formatSafeTitle = (template, movieTitle) => {
    const overhead = template.replace('%s', '').length;
    const maxTitleLen = Math.max(2, 20 - overhead);
    const cleanName = movieTitle.length > maxTitleLen ? movieTitle.slice(0, maxTitleLen) : movieTitle;
    return template.replace('%s', cleanName).slice(0, 20);
  };

  const category = movie.category || '电影';
  const isSeriesLike = category === '电视剧' || category === '动漫' || category === '综艺';
  const isOngoing = isSeriesLike && movie.is_finished === false;
  const curEp = movie.current_episode || 1;
  const totalEp = movie.total_episodes || null;

  // 1. 兜底模板池（区分连载中与已完结，去掉生硬重复的❗️《片名》）
  let baseTemplates = [];
  if (isOngoing) {
    baseTemplates = [
      `追到第${curEp}集太上头，根本等不及更新`,
      `熬夜追更中！最新第${curEp}集直接高能`,
      `谁懂啊，正在追的这部${category}后劲太大`,
      `每天都在等它更新，第${curEp}集看哭了`,
      `近期最上头的一部在播新剧，别错过`,
      `才更到第${curEp}集就口碑炸裂，太敢拍`
    ];
  } else {
    baseTemplates = [
      '后劲大到走不出来，熬夜刷完直接失眠',
      '为什么没人早点推给我，看完彻底沦陷',
      '评分这么高不是没道理，每帧都舍不得快进',
      '最近挖到的宝藏片，情绪直接拉满',
      '第一秒就被抓住了，太敢拍了吧',
      '周末片荒必刷，看完心里堵堵的又很爽'
    ];
    if (category === '动漫') {
      baseTemplates.push(
        '画风治愈到每一帧都能当壁纸，太绝了',
        '讨论度不高却封神的一部番，对味',
        '一口气刷完太解压了，二次元浓度拉满'
      );
    } else if (category === '电视剧') {
      baseTemplates.push(
        '第一集就高能不断，一口气刷完全集真香',
        '全员智商在线，这剧简直停不下来',
        '已完结放心冲！一口气连刷完太爽了'
      );
    } else {
      baseTemplates.push(
        '反转再反转完全猜不到结局，太震撼',
        '光影氛围感拉满，院线级视听体验',
        '年度黑马之作，看完久久回不过神'
      );
    }
  }

  const titles = baseTemplates.map(t => t.slice(0, 20));
  const selectedTitle = titles[Math.floor(Math.random() * titles.length)];

  // 智能匹配分类专属官方热门话题（严禁使用“4K原盘”、“私信”等受限风控词）
  let defaultTopics = ['电影推荐', title];
  if (category === '动漫') {
    defaultTopics = ['动漫推荐', '神作动漫', '治愈系动漫', '豆瓣高分动漫', '追番日常', title];
  } else if (category === '电视剧') {
    defaultTopics = ['电视剧推荐', '宝藏好剧', '追剧日常', '高分好剧', '一起追剧', title];
  } else {
    defaultTopics = ['电影推荐', '豆瓣高分电影', '周末看电影', '宝藏电影', '电影美学', title];
  }
  const topics = Array.from(new Set(defaultTopics)).filter(Boolean);
  const formattedTopics = topics.map(t => `#${t}`).join(' ');

  // 深度观后感引语与氛围描述
  const cleanIntro = (movie.intro || '').replace(/\s+/g, ' ').trim();
  const highlightQuote = cleanIntro
    ? (cleanIntro.length > 120 ? cleanIntro.slice(0, 120) + '...' : cleanIntro)
    : '剧情层层递进，细节耐人寻味，后劲实在太大了！';

  let vibeReview = '';
  let viewGuide = '';
  if (category === '动漫') {
    vibeReview = isOngoing
      ? `🌸 画风每一帧都能直接截图当壁纸！目前刚更新到第 ${curEp} 集，剧情既有治愈温柔又有高燃反转，每周蹲更新都心痒痒的！`
      : '🌸 画风每一帧都能直接截图当壁纸！剧情既有直击心灵的治愈温柔，又有令人拍案叫绝的高燃反转。看完内心久久不能平静，真的是后劲极大的一部神仙番！';
    viewGuide = isOngoing
      ? `目前连载追更中（已更至第 ${curEp} 集${totalEp ? `/共 ${totalEp} 集` : ''}），拉上窗帘戴上耳机追更，沉浸感直接拉满～`
      : '拉上窗帘、佩戴耳机，在安静的夜晚静静感受属于次元世界的纯粹与浪漫～';
  } else if (category === '电视剧' || category === '综艺') {
    vibeReview = isOngoing
      ? `🔥 正在追更的宝藏作品！目前更新到第 ${curEp} 集，节奏紧凑完全无尿点，剧情高能反转不断，看一集就想催更下一集！`
      : '🔥 节奏紧凑完全无尿点，全员演技与智商双在线！从第一集就直接杀疯，剧情高能反转不断，不知不觉一口气就刷完了！';
    viewGuide = isOngoing
      ? `正在热播追更中（更新至第 ${curEp} 集${totalEp ? `/全 ${totalEp} 集` : ''}），晚上窝在被窝里追最新一集太惬意了～`
      : '全集已完结可以放心开冲！周末备好快乐水与零食，一口气连刷完最过瘾～';
  } else {
    vibeReview = '🎞️ 视听质感与镜头语言登峰造极，光影美学直接拉满！全程让人屏住呼吸，后劲大到看完几天都走不出来，是真正值得反复咀嚼的影史佳作。';
    viewGuide = '强烈建议关掉房间灯光，调高音量沉浸式观看，感受细节与情绪交织的视听震撼！';
  }

  const statusLine = isSeriesLike
    ? (isOngoing ? ` · 连载追更中（更新至第 ${curEp} 集${totalEp ? `/全 ${totalEp} 集` : ''}）` : ` · 已完结（全 ${totalEp || curEp} 集）`)
    : '';

  // 正文文案：排版呼吸感强，Emoji 丰富，纯净影视探讨与互动设问（严禁违规词，高转化留评设计）
  const body = `
🎬【片名】《${title}》${year ? ` (${year})` : ''}${statusLine}
⭐【评分】豆瓣 ${score} 分 · 高口碑神作
🏷️【类型】${genres.slice(0, 3).join(' / ')}
👥【主演】${actors}

━━━━━━━━━━━━━━━

💡【精选台词 & 核心看点】：
“${highlightQuote}”

💫【深度微评 · 观后心境】：
${vibeReview}

━━━━━━━━━━━━━━━

🍿【沉浸观影 TIPS】：
${viewGuide}

💬【影迷唠嗑区 · 灵魂发问】：
看过的宝子们快在评论区集合👇
① 满分 10 分，你愿意给这部作品打几分？
② 哪一幕或哪句台词让你瞬间破防、起鸡皮疙瘩？
③ 还有哪些同类型的私藏冷门神作？求在评论区互相安利一波～✨

${formattedTopics}
`.trim();

  return { titles, selectedTitle, body, topics };
}

/**
 * 3.5 调用本地 agy 按影视内容（剧情/连载状态/看点）动态生成自然真人感标题
 * 失败或超时自动安全降级为 generateXhsCopy 的兜底标题
 */
export async function generateXhsCopySmart(movie) {
  const base = generateXhsCopy(movie);
  const category = movie.category || '电影';
  const isSeriesLike = category === '电视剧' || category === '动漫' || category === '综艺';
  const isOngoing = isSeriesLike && movie.is_finished === false;
  const curEp = movie.current_episode || 1;
  const statusText = isSeriesLike
    ? (isOngoing ? `连载中（目前更新至第${curEp}集，切勿写“全集/完结/刷完”）` : '已完结')
    : '电影（已上映）';
  const introText = (movie.intro || '').replace(/\s+/g, ' ').trim().slice(0, 260) || '暂无简介';

  const prompt = [
    '你是一个真实的小红书影视博主，请根据下面这部作品的真实内容，用纯真人分享口吻写1条笔记（包含标题和正文）。',
    `片名：${movie.title}`,
    `年份：${movie.year || ''} | 分类：${category} | 状态：${statusText} | 评分：${movie.score || '8.0'}`,
    `剧情简介：${introText}`,
    '硬性要求：',
    '1. 标题严格控制在 10~19 个汉字以内（绝对不能超过 20 字），结合剧情看点或追剧情绪起标题，不要生硬套用《片名》模板。',
    '2. 正文写 120~240 字左右的自然口语影评/追剧碎碎念（像普通影迷聊天，可适当分段和少量自然 emoji），严禁出现“【片名】【评分】【精选台词】━━━ ①②③”等任何机器模板排版。',
    '3. 如果是“连载中”，绝对不能出现“全集、刷完、已完结”等字眼。',
    '4. 严禁出现“私信、链接、资源、网盘、4K原盘、主y、滴滴、扣1、sx”等任何引流或谐音敏感词，也不要留“留言领资源”引导。',
    '5. 严格按以下格式输出，第一行为标题，第二行写 ===，第三行起为正文（不要加任何多余解释）：',
    '标题文本',
    '===',
    '正文文本'
  ].join('\n');

  try {
    const res = spawnSync('agy.exe', ['-p', prompt], {
      encoding: 'utf-8',
      timeout: 45000,
      shell: false
    });
    if (res.status === 0 && res.stdout) {
      const rawOut = res.stdout.trim();
      const parts = rawOut.split(/\r?\n===\r?\n/);
      const candidateTitle = (parts[0] || '')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .pop()
        ?.replace(/^["'《「]|["'》」]$/g, '')
        .replace(/^(标题[:：]\s*)/i, '')
        .trim();
      const candidateBody = (parts.slice(1).join('\n') || '').trim();

      const bannedRe = /(私信|网盘|资源|链接|4K原盘|主y|滴滴|扣\s*1|sx)/i;
      const ongoingBad = isOngoing && /(全集|刷完|已完结)/;
      const titleOk = candidateTitle && candidateTitle.length >= 6 && candidateTitle.length <= 20 && !bannedRe.test(candidateTitle) && !ongoingBad;
      const bodyOk = candidateBody && candidateBody.length >= 60 && !bannedRe.test(candidateBody) && !(isOngoing && /(全集|刷完|已完结)/.test(candidateBody));

      if (titleOk && bodyOk) {
        const finalBody = `${candidateBody}\n\n${base.topics.map(t => `#${t}`).join(' ')}`;
        console.log(`  ✨ agy 内容生成自然标题与正文: "${candidateTitle}" (${candidateTitle.length}字)`);
        return { ...base, selectedTitle: candidateTitle, body: finalBody };
      }
      if (titleOk) {
        console.log(`  ✨ agy 内容生成标题: "${candidateTitle}" (${candidateTitle.length}字)`);
        return { ...base, selectedTitle: candidateTitle };
      }
    }
  } catch (err) {
    console.warn('  ⚠️ agy 文案生成降级使用本地模板:', err.message);
  }

  return base;
}

/**
 * 主执行入口
 */
async function main() {
  const keyword = process.argv[2] || '';
  console.log(`\n===============================================================`);
  console.log(`🎨 启动小红书引流素材全自动生成引擎...`);
  console.log(`===============================================================`);

  const movie = await getMovieData(keyword);
  if (!movie) {
    console.error('❌ 未在数据库中检索到对应影视数据');
    process.exit(1);
  }

  console.log(`🎬 锁定目标影视: 《${movie.title}》 (${movie.year})`);

  console.log('🖼️ 正在调用 Chrome 引擎渲染 3:4 (1080x1440) 黄金比例封面图...');
  const imagePath = await renderXhsCover(movie, true);
  console.log(`✓ 封面图生成完成: ${imagePath}`);

  console.log('✍️ 正在生成爆款文案与安全导流闭环...');
  const { titles, selectedTitle, body } = generateXhsCopy(movie);

  console.log(`\n===============================================================`);
  console.log(`🎲【本次随机命中的优选标题】: "${selectedTitle}"`);
  console.log(`📌【备选爆款标题库 (共 ${titles.length} 款不同风格)】:`);
  titles.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
  console.log(`---------------------------------------------------------------`);
  console.log(`📝【小红书正文排版与安全导流文案】:\n`);
  console.log(body);
  console.log(`===============================================================`);
  console.log(`🖼️ 封面图片绝对路径: file:///${imagePath.replace(/\\/g, '/')}`);
  console.log(`===============================================================\n`);

  process.exit(0);
}

if (process.argv[1]?.endsWith('xhs-generator.js')) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
