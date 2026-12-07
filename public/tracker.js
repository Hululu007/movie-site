/**
 * 星光影库 · 全站埋点 v2
 *
 * 相比 v1 修掉的问题：
 *  1. 双通道重复上报 —— 删除「直连 Supabase REST 兜底」，只走 /api/track，
 *     失败改为本地队列重发，同一条事件靠 event_id 幂等，永不重复入库。
 *  2. 转化事件被门禁吞掉 —— 缺 resourceTitle 不再直接 return，降级为列表页兜底并标记 binding。
 *  3. 无会话概念 —— 新增 session_id（30 分钟滑动窗口），可算真正的会话数/跳出率。
 *  4. 无 bot 初判 —— 前端先打 is_bot 标记（UA/webdriver/无存储能力），服务端再补 IDC 判定。
 *  5. 后台/预览环境自访问 —— /hub-、/admin、localhost、预览域名直接不上报。
 *  6. 同一页重复加载刷 PV —— 10 秒内相同 (page_url) 只报一次。
 */
(function () {
  'use strict';

  var ENDPOINT = '/api/track';
  var VID_KEY = 'xkyk_vid';
  var SID_KEY = 'xkyk_sid';
  var Q_KEY = 'xkyk_q';
  var DEDUP_KEY = 'xkyk_dedup';
  var SESSION_TTL = 30 * 60 * 1000;
  var DEDUP_TTL = 10 * 1000;

  /* ---------- 环境拦截：后台 / 预览 / 本地不埋点 ---------- */
  function isExcludedEnv() {
    var h = location.hostname;
    var p = location.pathname;
    if (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(h)) return true;
    if (/(^|\.)pages\.dev$/.test(h) || /(^|\.)vercel\.app$/.test(h)) return true;
    if (/^\/(hub-|admin|api|preview)/.test(p)) return true;
    if (location.search.indexOf('no_track=1') !== -1) return true;
    return false;
  }

  function getDeviceType() {
    var ua = navigator.userAgent || '';
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua) ? 'mobile' : 'desktop';
  }

  function detectBot() {
    var ua = navigator.userAgent || '';
    if (navigator.webdriver) return true;
    if (/bot|crawler|spider|slurp|curl|wget|python-requests|headless|scrapy|facebookexternalhit|monitor|preview/i.test(ua)) return true;
    try {
      document.cookie = '__t=1';
      if (document.cookie.indexOf('__t=1') === -1) return true;
    } catch (e) { return true; }
    return false;
  }

  function randId(n) {
    var s = '';
    try {
      var buf = new Uint8Array(n);
      (window.crypto || window.msCrypto).getRandomValues(buf);
      for (var i = 0; i < n; i++) s += (buf[i] % 36).toString(36);
    } catch (_) {
      while (s.length < n) s += Math.random().toString(36).slice(2);
      s = s.slice(0, n);
    }
    return s;
  }

  /* ---------- 访客 ID（沿用旧格式，保证和 v1 数据可比） ---------- */
  function getOrCreateVisitorId() {
    var vid = '';
    try { vid = localStorage.getItem(VID_KEY) || ''; } catch (_) {}
    if (!vid) {
      try {
        var m = document.cookie.match(new RegExp('(?:^|;\\s*)' + VID_KEY + '=([^;]+)'));
        if (m && m[1]) vid = decodeURIComponent(m[1]);
      } catch (_) {}
    }
    if (!vid) {
      var fp = '';
      try {
        var raw = [screen.width + 'x' + screen.height, navigator.language || '', new Date().getTimezoneOffset()].join('|');
        var hash = 0;
        for (var i = 0; i < raw.length; i++) { hash = ((hash << 5) - hash) + raw.charCodeAt(i); hash |= 0; }
        fp = Math.abs(hash).toString(36).slice(0, 4);
      } catch (_) {}
      vid = 'u_' + (fp || 'x') + '_' + randId(12);
    }
    try { localStorage.setItem(VID_KEY, vid); } catch (_) {}
    try { document.cookie = VID_KEY + '=' + encodeURIComponent(vid) + '; path=/; max-age=31536000; SameSite=Lax'; } catch (_) {}
    return vid;
  }

  /* ---------- 会话 ID：30 分钟滑动 ---------- */
  function getSessionId() {
    var now = Date.now(), sid = '', ts = 0;
    try {
      var raw = sessionStorage.getItem(SID_KEY);
      if (raw) { var o = JSON.parse(raw); sid = o.sid || ''; ts = o.ts || 0; }
    } catch (_) {}
    if (!sid || now - ts > SESSION_TTL) sid = 's_' + now.toString(36) + '_' + randId(6);
    try { sessionStorage.setItem(SID_KEY, JSON.stringify({ sid: sid, ts: now })); } catch (_) {}
    return sid;
  }

  function isDuplicate(key) {
    var now = Date.now(), rec = {};
    try { rec = JSON.parse(sessionStorage.getItem(DEDUP_KEY) || '{}'); } catch (_) {}
    var hit = rec[key] && now - rec[key] < DEDUP_TTL;
    if (!hit) {
      rec[key] = now;
      for (var k in rec) { if (now - rec[k] > DEDUP_TTL) delete rec[k]; }
      try { sessionStorage.setItem(DEDUP_KEY, JSON.stringify(rec)); } catch (_) {}
    }
    return hit;
  }

  /* ---------- 上报队列（幂等补偿，替代原来的 Supabase 直插） ---------- */
  function enqueue(payload) {
    try {
      var q = JSON.parse(localStorage.getItem(Q_KEY) || '[]');
      if (q.length > 50) q = q.slice(-50);
      q.push(payload);
      localStorage.setItem(Q_KEY, JSON.stringify(q));
    } catch (_) {}
  }

  function flushQueue() {
    var q = [];
    try { q = JSON.parse(localStorage.getItem(Q_KEY) || '[]'); } catch (_) {}
    if (!q.length) return;
    q.forEach(function (p) { post(p, true); });
    try { localStorage.setItem(Q_KEY, '[]'); } catch (_) {}
  }

  function post(payload, noQueue) {
    var body = JSON.stringify(payload);
    var ok = false;
    if (navigator.sendBeacon) {
      try { ok = navigator.sendBeacon(ENDPOINT, new Blob([body], { type: 'application/json' })); } catch (_) {}
    }
    if (!ok) {
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body,
        keepalive: true
      }).catch(function () { if (!noQueue) enqueue(payload); });
    }
  }

  function sendTrack(eventType, extra) {
    try {
      extra = extra || {};
      var metaId = document.querySelector('meta[name="resource-id"]');
      var metaTitle = document.querySelector('meta[name="resource-title"]');
      var resourceId = extra.resourceId || (metaId ? metaId.getAttribute('content') : null);
      var resourceTitle = extra.resourceTitle || (metaTitle ? metaTitle.getAttribute('content') : '');

      var siteTitle = !resourceTitle || resourceTitle === '星光影库' || resourceTitle.indexOf('星光影库 -') === 0;
      var binding = resourceId ? 'detail' : 'none';
      if (!resourceId && resourceTitle && !siteTitle) binding = 'list';

      var ts = Date.now();
      var vid = getOrCreateVisitorId();
      var payload = {
        event_id: vid + '.' + ts.toString(36) + '.' + randId(6),
        event_type: eventType,
        resource_id: resourceId ? String(resourceId).trim() : null,
        resource_title: siteTitle ? '' : resourceTitle,
        binding: binding,
        device: getDeviceType(),
        visitor_id: vid,
        session_id: getSessionId(),
        page_url: location.href,
        referrer: document.referrer || '',
        ua: (navigator.userAgent || '').slice(0, 300),
        screen: (screen.width || 0) + 'x' + (screen.height || 0),
        lang: navigator.language || '',
        is_bot: detectBot(),
        ts_client: new Date(ts).toISOString(),
        duration_sec: extra.durationSec != null ? Math.max(0, Math.min(86400, Math.round(Number(extra.durationSec) || 0))) : null
      };

      if (eventType === 'page_view' && isDuplicate('pv:' + location.pathname + location.search)) return;
      post(payload, false);
    } catch (e) { /* 埋点异常绝不阻断业务 */ }
  }

  window.starlightTrack = sendTrack;

  if (isExcludedEnv()) return;

  if (document.readyState === 'complete' || document.readyState === 'interactive') sendTrack('page_view');
  else document.addEventListener('DOMContentLoaded', function () { sendTrack('page_view'); }, { once: true });

  window.addEventListener('load', function () { setTimeout(flushQueue, 1200); }, { once: true });

  /* ---------- 站内活跃停留时长（仅累计前台可见秒数，离开时补发 page_leave） ---------- */
  var activeMs = 0;
  var visibleSince = (document.visibilityState === 'visible') ? Date.now() : 0;
  var leaveSent = false;

  document.addEventListener('visibilitychange', function () {
    var now = Date.now();
    if (document.visibilityState === 'hidden') {
      if (visibleSince) { activeMs += now - visibleSince; visibleSince = 0; }
    } else {
      if (!visibleSince) visibleSince = now;
    }
  });

  function sendPageLeave() {
    if (leaveSent) return;
    leaveSent = true;
    var now = Date.now();
    if (visibleSince) { activeMs += now - visibleSince; visibleSince = 0; }
    var sec = Math.round(activeMs / 1000);
    if (sec >= 1) {
      sendTrack('page_leave', { durationSec: sec });
    }
  }
  window.addEventListener('pagehide', sendPageLeave);

  document.addEventListener('click', function (ev) {
    try {
      var t = ev.target ? ev.target.closest('a, button, [data-track]') : null;
      if (!t) return;

      var resId = t.getAttribute('data-resource-id');
      var resTitle = t.getAttribute('data-resource-title');
      var href = t.getAttribute('href') || '';
      if (!resId || !resTitle) {
        var card = t.closest('[data-resource-id]');
        if (card) {
          resId = resId || card.getAttribute('data-resource-id');
          resTitle = resTitle || card.getAttribute('data-resource-title');
        }
      }

      var extra = { resourceId: resId, resourceTitle: resTitle };
      var explicit = t.getAttribute('data-track');
      if (explicit) return sendTrack('click_' + explicit, extra);
      if (href.indexOf('pan.quark.cn') !== -1) return sendTrack('click_quark', extra);
      if (href.indexOf('drive.uc.cn') !== -1) return sendTrack('click_uc', extra);
      if (href.indexOf('player.html') !== -1 || href.indexOf('.m3u8') !== -1 ||
          (t.className && String(t.className).indexOf('play-btn') !== -1) ||
          (t.innerText && (t.innerText.indexOf('免广告播放') !== -1 || t.innerText.indexOf('在线播放') !== -1))) {
        return sendTrack('click_play', extra);
      }
    } catch (e) {}
  }, { passive: true });
})();
