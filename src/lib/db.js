import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
const { Pool } = pg;

let localEnvLoaded = false;

function loadLocalEnv() {
  if (localEnvLoaded) return;
  localEnvLoaded = true;
  try {
    const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env');
    if (!fs.existsSync(envPath)) return;
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      let val = trimmed.slice(eqIdx + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.warn('⚠️ 加载本地 .env 失败:', err.message);
  }
}

// 数据库连接池（直连 Supabase 事务/会话池）
let pool;

export function getDbPool() {
  loadLocalEnv();
  if (!pool || pool.ended) {
    const password = process.env.SUPABASE_DB_PASSWORD;
    if (!password) {
      throw new Error('缺少环境变量 SUPABASE_DB_PASSWORD，请在本地 .env 或部署平台环境变量中配置');
    }
    pool = new Pool({
      host: process.env.SUPABASE_DB_HOST || 'aws-0-ap-south-1.pooler.supabase.com',
      port: parseInt(process.env.SUPABASE_DB_PORT || '5432'),
      database: process.env.SUPABASE_DB_NAME || 'postgres',
      user: process.env.SUPABASE_DB_USER || 'postgres.oncktqesgpjsilngtcok',
      password,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000,
    });
    pool.on('error', err => console.warn('⚠️ DB连接池空闲异常:', err.message));
  }
  return pool;
}

export async function closeDbPool() {
  if (pool && !pool.ended) {
    await pool.end();
    pool = null;
  }
}

// 获取影视列表（默认只输出元数据已补全、可发布的合格条目）
export async function getMovies({ category = null, search = null, limit = 50, requireMetadata = true } = {}) {
  const p = getDbPool();
  let query = 'SELECT * FROM resources_with_drives WHERE 1=1';
  const params = [];

  if (requireMetadata) {
    query += ' AND has_metadata = TRUE';
  }

  if (category && category !== '全部') {
    params.push(category);
    query += ` AND category = $${params.length}`;
  }

  if (search) {
    params.push(`%${search}%`);
    query += ` AND (title ILIKE $${params.length} OR actors ILIKE $${params.length} OR intro ILIKE $${params.length})`;
  }

  query += ` ORDER BY 
    CASE WHEN is_released IS FALSE THEN 2 ELSE 1 END ASC,
    year DESC NULLS LAST, 
    score DESC NULLS LAST, 
    created_at DESC 
    LIMIT $${params.length + 1}`;
  params.push(limit);

  const res = await p.query(query, params);
  return res.rows;
}

// 根据 ID 获取详情
export async function getMovieById(id) {
  const p = getDbPool();
  const res = await p.query('SELECT * FROM resources_with_drives WHERE id = $1', [id]);
  return res.rows[0] || null;
}

// 获取后台管理全量影视资产（包含待补种子、连载状态与各网盘切片信息）
export async function getAllMoviesForAdmin() {
  const p = getDbPool();
  const res = await p.query(`
    SELECT * FROM resources_with_drives 
    ORDER BY 
      CASE WHEN is_released IS FALSE THEN 2 ELSE 1 END ASC,
      year DESC NULLS LAST, 
      score DESC NULLS LAST, 
      created_at DESC
  `);
  return res.rows;
}

// 获取全站真实访问量与网盘转存转化率大盘指标
export async function getAnalyticsMetrics() {
  const p = getDbPool();
  
  // 1. 资产表累计转存与累计基础指标
  const resourceAggsRes = await p.query(`
    SELECT 
      COALESCE(SUM(views), 0)::int AS total_views,
      COALESCE(SUM(clicks_quark), 0)::int AS total_quark,
      COALESCE(SUM(clicks_uc), 0)::int AS total_uc,
      COALESCE(SUM(clicks_play), 0)::int AS total_play
    FROM resources_with_drives
  `);
  const rAgg = resourceAggsRes.rows[0] || { total_views: 0, total_quark: 0, total_uc: 0, total_play: 0 };

  // 2. 流水事件表指标 (真实埋点事件明细统计)
  let eventStats = { total_pv: 0, total_events: 0, mobile_count: 0, desktop_count: 0 };
  let recentEvents = [];
  try {
    const evCountRes = await p.query(`
      SELECT 
        COUNT(*)::int AS total_events,
        COUNT(CASE WHEN event_type = 'page_view' THEN 1 END)::int AS total_pv,
        COUNT(CASE WHEN device = 'mobile' THEN 1 END)::int AS mobile_count,
        COUNT(CASE WHEN device = 'desktop' THEN 1 END)::int AS desktop_count
      FROM analytics_events
    `);
    if (evCountRes.rows[0]) {
      eventStats = evCountRes.rows[0];
    }

    const recentRes = await p.query(`
      SELECT * FROM analytics_events 
      ORDER BY created_at DESC 
      LIMIT 15
    `);
    recentEvents = recentRes.rows;
  } catch (e) {
    console.error('Failed to query analytics_events:', e);
  }

  // 3. 转化率排名 TOP 10 (按转存总数降序，次按浏览量降序)
  const topConvertingRes = await p.query(`
    SELECT 
      id, title, category, year, views, 
      clicks_quark, clicks_uc, clicks_play,
      (COALESCE(clicks_quark, 0) + COALESCE(clicks_uc, 0)) AS total_saves,
      ROUND(
        CASE WHEN COALESCE(views, 0) > 0 
          THEN ((COALESCE(clicks_quark, 0) + COALESCE(clicks_uc, 0))::numeric / views * 100) 
          ELSE 0 
        END, 2
      ) AS save_rate_pct
    FROM resources_with_drives
    WHERE has_metadata = TRUE
    ORDER BY total_saves DESC, views DESC
    LIMIT 10
  `);

  const totalPv = Math.max(rAgg.total_views, eventStats.total_pv);
  const totalSaves = rAgg.total_quark + rAgg.total_uc;
  const overallSaveRate = totalPv > 0 ? ((totalSaves / totalPv) * 100).toFixed(2) : '0.00';
  const overallPlayRate = totalPv > 0 ? ((rAgg.total_play / totalPv) * 100).toFixed(2) : '0.00';

  return {
    totalPv,
    totalQuark: rAgg.total_quark,
    totalUc: rAgg.total_uc,
    totalPlay: rAgg.total_play,
    totalSaves,
    overallSaveRate,
    overallPlayRate,
    deviceBreakdown: {
      mobile: eventStats.mobile_count,
      desktop: eventStats.desktop_count
    },
    topConverting: topConvertingRes.rows,
    recentEvents
  };
}

// 获取网盘自动转存控制开关设置 (UC 与 夸克 分离独立控制)
export async function getTransferSettings() {
  try {
    const p = getDbPool();
    const res = await p.query("SELECT value, updated_at FROM system_settings WHERE key = 'transfer_settings'");
    if (res.rows.length > 0 && res.rows[0].value) {
      const val = res.rows[0].value;
      return {
        uc: val.uc !== false,
        quark: val.quark !== false,
        updated_at: res.rows[0].updated_at || val.updated_at || null
      };
    }
  } catch (err) {
    console.warn('⚠️ 读取网盘转存配置异常, 默认开启:', err.message);
  }
  return { uc: true, quark: true, updated_at: null };
}

// 更新网盘自动转存控制开关设置
export async function updateTransferSettings({ uc, quark }) {
  const p = getDbPool();
  const value = {
    uc: uc !== false,
    quark: quark !== false,
    updated_at: new Date().toISOString()
  };
  await p.query(
    `INSERT INTO system_settings (key, value, updated_at)
     VALUES ('transfer_settings', $1, NOW())
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = NOW()`,
    [JSON.stringify(value)]
  );
  return value;
}

/**
 * 写入或更新某部影视在指定网盘中的活跃转存记录 (1 对多子表 resource_drives)
 */
export async function upsertResourceDrive(pool, {
  resourceId,
  provider,
  shareUrl,
  pwdId = null,
  fid = null,
  shareId = null,
  sourcePwdId = null,
  qualityLabel = null,
  sizeGb = null,
  videoCount = null
}) {
  const existingRes = await pool.query(
    `SELECT id FROM public.resource_drives
     WHERE resource_id = $1 AND provider = $2 AND status = 'active'
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [resourceId, provider]
  );

  if (existingRes.rows.length > 0) {
    const res = await pool.query(
      `UPDATE public.resource_drives
       SET share_url = $2,
           pwd_id = $3,
           fid = COALESCE($4, fid),
           share_id = COALESCE($5, share_id),
           source_pwd_id = COALESCE($6, source_pwd_id),
           quality_label = COALESCE($7, quality_label),
           size_gb = COALESCE($8, size_gb),
           video_count = COALESCE($9, video_count),
           status = 'active',
           evicted_at = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existingRes.rows[0].id, shareUrl, pwdId, fid, shareId, sourcePwdId, qualityLabel, sizeGb, videoCount]
    );
    return res.rows[0];
  }

  const res = await pool.query(
    `INSERT INTO public.resource_drives (
       resource_id, provider, share_url, pwd_id, fid, share_id,
       source_pwd_id, quality_label, size_gb, video_count, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active')
     RETURNING *`,
    [resourceId, provider, shareUrl, pwdId, fid, shareId, sourcePwdId, qualityLabel, sizeGb, videoCount]
  );
  return res.rows[0];
}

/**
 * 变更网盘记录状态（如 'evicted' 淘汰 / 'deleted' 清理下架）
 */
export async function markResourceDriveStatus(pool, {
  id = null,
  resourceId = null,
  provider = null,
  status,
  evictedAt = null
}) {
  if (id) {
    const res = await pool.query(
      `UPDATE public.resource_drives
       SET status = $2,
           evicted_at = $3,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, status, evictedAt]
    );
    return res.rows[0] || null;
  }

  const res = await pool.query(
    `UPDATE public.resource_drives
     SET status = $3,
         evicted_at = $4,
         updated_at = NOW()
     WHERE resource_id = $1 AND provider = $2 AND status = 'active'
     RETURNING *`,
    [resourceId, provider, status, evictedAt]
  );
  return res.rows[0] || null;
}

/**
 * 记录外站/公开频道链接提交台账，用于去重与收录追踪
 */
export async function recordDriveSubmission(pool, {
  resourceId,
  driveId = null,
  platform,
  targetName,
  submittedUrl = null,
  externalRef = null,
  status = 'submitted'
}) {
  const res = await pool.query(
    `INSERT INTO public.drive_submissions (
       resource_id, drive_id, platform, target_name, submitted_url, external_ref, status
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (resource_id, platform, target_name) DO UPDATE SET
       drive_id = EXCLUDED.drive_id,
       submitted_url = EXCLUDED.submitted_url,
       external_ref = EXCLUDED.external_ref,
       status = EXCLUDED.status,
       submitted_at = NOW()
     RETURNING *`,
    [resourceId, driveId, platform, targetName, submittedUrl, externalRef, status]
  );
  return res.rows[0];
}

