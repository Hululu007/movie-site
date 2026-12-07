// Cloudflare Pages Function: /api/track
// 纯标准 Web Fetch 实现，零 Node 依赖，毫秒级边缘入库至 Supabase
//
// v2 改动：
//  1. 转存/播放门禁只看 resource_id，不再因为片名为空整条丢弃（否则 Saves 被系统性低估）；
//  2. 接收 event_id / session_id / binding / ua / screen / lang / is_bot / ts_client；
//  3. 先按完整字段写，若数据库还没加列（PGRST204/400）自动降级成旧字段写，
//     这样源码可以先上线，analytics-schema.sql 执行后新字段自动生效。

const SUPABASE_URL = 'https://oncktqesgpjsilngtcok.supabase.co';
const SUPABASE_KEY = 'sb_publishable_pQLb1OOxod2ibn_i1QqoJg_lt9FZPTH';

const CORS = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS });
}

export async function onRequestPost(context) {
  try {
    let body = {};
    try {
      body = JSON.parse((await context.request.text()) || '{}');
    } catch (_) {
      body = {};
    }

    const {
      event_type = 'click_unknown',
      resource_id = null,
      resource_title = '',
      device = 'mobile',
      visitor_id = '',
      session_id = '',
      event_id = '',
      binding = '',
      ua = '',
      screen = '',
      lang = '',
      is_bot = false,
      ts_client = null,
      duration_sec = null,
      page_url = '',
      referrer = ''
    } = body;

    // 拦截外部扫描器/爬虫直接打接口的空请求或无页面畸形请求
    if (!event_type || event_type === 'click_unknown' || (!visitor_id && !page_url)) {
      return json({ success: false, reason: 'invalid payload' }, 200);
    }

    // 门禁：转存与播放事件必须绑定具体影片（resource_id 必填）；
    // 片名缺失不再拦截，只标记 binding，避免把真实转化算丢。
    if (event_type === 'click_quark' || event_type === 'click_uc' || event_type === 'click_play') {
      if (!resource_id) {
        return json({ success: false, reason: 'convert event without resource_id' }, 200);
      }
    }

    // 从 Cloudflare 请求头和 CF 上下文中毫秒级提取访问者真实 IP 与城市地区
    const clientIp = context.request.headers.get('cf-connecting-ip') ||
                     context.request.headers.get('x-real-ip') ||
                     (context.request.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
                     '';

    const cf = context.request.cf || {};
    const location = [cf.city || '', cf.region || '', cf.country || ''].filter(Boolean).join(', ') || '';

    const safeVisitorId = visitor_id
      ? String(visitor_id).trim().slice(0, 64)
      : (clientIp ? `ip_${clientIp}` : '');

    const base = {
      event_type,
      resource_id: resource_id ? String(resource_id).trim() : null,
      resource_title: resource_title || '',
      device,
      visitor_id: safeVisitorId || null,
      page_url,
      referrer,
      ip: clientIp,
      location
    };

    const safeDuration = (duration_sec !== null && duration_sec !== undefined && Number.isFinite(Number(duration_sec)))
      ? Math.max(0, Math.min(86400, Math.round(Number(duration_sec))))
      : null;

    const extended = {
      ...base,
      event_id: event_id ? String(event_id).slice(0, 128) : null,
      session_id: session_id ? String(session_id).slice(0, 64) : null,
      binding: binding || (resource_id ? 'detail' : 'none'),
      ua: ua ? String(ua).slice(0, 300) : null,
      screen: screen || null,
      lang: lang || null,
      is_bot: !!is_bot,
      ts_client: ts_client || null,
      duration_sec: safeDuration
    };

    const key = context.env.SUPABASE_ANON_KEY || SUPABASE_KEY;
    const write = (payload) => fetch(`${SUPABASE_URL}/rest/v1/analytics_events`, {
      method: 'POST',
      headers: {
        'apikey': key,
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal,resolution=ignore-duplicates'
      },
      body: JSON.stringify(payload)
    });

    let res = await write(extended);
    // 数据库尚未执行 analytics-schema.sql 时，新列不存在会报 400/404，自动降级
    if (!res.ok && (res.status === 400 || res.status === 404)) {
      res = await write(base);
    }

    return json({ success: res.ok }, res.ok ? 200 : 500);
  } catch (err) {
    return json({ success: false, error: err.message }, 500);
  }
}

export async function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    }
  });
}
