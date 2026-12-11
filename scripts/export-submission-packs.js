import fs from 'fs';
import { getDbPool } from '../src/lib/db.js';

function getArg(name, fallback) {
  const found = process.argv.find(a => a.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3) : fallback;
}

function csvEscape(val) {
  const s = String(val ?? '').replace(/\r?\n/g, ' ').trim();
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function formatTgBotBlock(m) {
  const yearStr = m.year ? ` (${m.year})` : '';
  const intro = (m.intro || '4K超清原盘资源分享').replace(/\s+/g, ' ').trim().slice(0, 100);
  const lines = [
    `名称：${m.title}${yearStr}`,
    `分类：${m.category || '电影'} | 评分：${m.score || '-'}`,
    `简介：${intro}`
  ];
  if (m.share_link) lines.push(`夸克网盘：${m.share_link}`);
  if (m.share_link_uc) lines.push(`UC网盘：${m.share_link_uc}`);
  lines.push(`#${String(m.title).replace(/[\s·:：\-()（）]/g, '')} #${m.category || '电影'} #夸克网盘 #4K原盘`);
  return lines.join('\n');
}

function formatForumPost(m) {
  const yearStr = m.year ? `(${m.year})` : '';
  const intro = (m.intro || '4K超清原盘无损转存资源。').replace(/\s+/g, ' ').trim();
  return [
    `## 标题：${m.title} ${yearStr} 4K超清原盘 夸克/UC网盘分享`,
    '',
    `- **片名**：${m.title}${m.original_title && m.original_title !== m.title ? ` (${m.original_title})` : ''}`,
    `- **年份/地区**：${m.year || '-'} / ${m.country || '-'}`,
    `- **类型**：${m.category || '电影'}${m.score ? ` · 评分 ${m.score}` : ''}`,
    m.actors ? `- **主演**：${m.actors}` : null,
    '',
    `**剧情简介**：${intro}`,
    '',
    m.share_link ? `- **夸克网盘**：${m.share_link}` : null,
    m.share_link_uc ? `- **UC 网盘**：${m.share_link_uc}` : null,
    `- **在线预览/备用源**：https://xkykmovie.com/movie/${m.id}`
  ].filter(v => v !== null).join('\n');
}

async function main() {
  const mode = getArg('mode', 'tg-bot');
  const limit = parseInt(getArg('limit', '50'), 10) || 50;
  const outPath = getArg('out', '');

  if (!['tg-bot', 'yiso', 'forum'].includes(mode)) {
    throw new Error(`不支持的 mode: ${mode}（可选：tg-bot / yiso / forum）`);
  }

  const pool = getDbPool();
  try {
    const { rows } = await pool.query(`
      SELECT id, title, original_title, year, category, country, score, actors, intro,
             share_link, share_link_uc
      FROM public.resources_with_drives
      WHERE has_metadata = TRUE
        AND (is_released IS NULL OR is_released = TRUE)
        AND (
          (share_link IS NOT NULL AND LENGTH(TRIM(share_link)) > 10)
          OR (share_link_uc IS NOT NULL AND LENGTH(TRIM(share_link_uc)) > 10)
        )
      ORDER BY
        CASE WHEN share_link IS NOT NULL THEN 0 ELSE 1 END ASC,
        year DESC NULLS LAST,
        score DESC NULLS LAST,
        created_at DESC
      LIMIT $1
    `, [limit]);

    let output = '';
    if (mode === 'yiso') {
      const header = 'title,year,category,quark_url,uc_url,detail_url';
      const lines = rows.map(m => [
        csvEscape(m.title),
        csvEscape(m.year || ''),
        csvEscape(m.category || '电影'),
        csvEscape(m.share_link || ''),
        csvEscape(m.share_link_uc || ''),
        csvEscape(`https://xkykmovie.com/movie/${m.id}`)
      ].join(','));
      output = '\uFEFF' + [header, ...lines].join('\n');
    } else if (mode === 'forum') {
      output = rows.map(formatForumPost).join('\n\n---\n\n');
    } else {
      output = rows.map(formatTgBotBlock).join('\n\n====================\n\n');
    }

    if (outPath) {
      fs.writeFileSync(outPath, output, 'utf8');
      console.log(`✅ 已导出 ${rows.length} 条 [${mode}] 投稿素材至: ${outPath}`);
    } else {
      console.log(output);
    }
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('❌ 导出失败:', err.message);
  process.exit(1);
});
