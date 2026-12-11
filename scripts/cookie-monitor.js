import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { getDbPool, closeDbPool, getTransferSettings } from '../src/lib/db.js';
import { sendDingTalkExpiredAlert, sendDingTalkCapacityAlert } from './dingtalk-service.js';
import { checkYunpan1CookieHealth } from './yunpan1-publisher.js';

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function requestDriveApi(url, headers) {
  // 1. 优先使用原生 fetch (带 10s 超时与标准浏览器头)
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      const res = await fetch(url, {
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept': 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Cache-Control': 'no-cache',
          ...headers
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      const data = await res.json().catch(() => null);
      return { status: res.status, data, error: null };
    } catch (err) {
      if (attempt === 2) {
        // fetch 失败后，在 Linux/Windows 宿主降级尝试 curl -4 (强制 IPv4 避开海外机房 IPv6 路由空洞)
        try {
          const isWin = process.platform === 'win32';
          const headerArgs = Object.entries(headers)
            .map(([k, v]) => `-H "${k}: ${v.replace(/"/g, '\\"')}"`)
            .join(' ');
          const cmd = isWin 
            ? `curl.exe -s -4 -m 10 -H "User-Agent: ${BROWSER_UA}" ${headerArgs} "${url}"`
            : `curl -s -4 -m 10 -H "User-Agent: ${BROWSER_UA}" ${headerArgs} "${url}"`;
          const stdout = execSync(cmd, { encoding: 'utf-8', timeout: 12000 });
          const parsed = JSON.parse(stdout);
          return { status: 200, data: parsed, error: null };
        } catch (curlErr) {
          return { status: 0, data: null, error: err.message || 'fetch failed' };
        }
      }
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  return { status: 0, data: null, error: 'Network timeout' };
}

export async function checkDriveCookies() {
  const transferSettings = await getTransferSettings().catch(() => ({ uc: true, quark: true }));
  let quarkCookie = process.env.QUARK_COOKIE || '';
  let ucCookie = process.env.UC_COOKIE || '';

  // 兼容本地调试回退
  const localQuarkFile = 'C:/Users/dy776/.gemini/antigravity/brain/fe3e2fd5-ed4e-452e-b677-b0a95e97eddc/scratch/quark_cookie.txt';
  const localUcFile = 'C:/Users/dy776/.gemini/antigravity/brain/fe3e2fd5-ed4e-452e-b677-b0a95e97eddc/scratch/uc_cookie.txt';

  if (!quarkCookie && fs.existsSync(localQuarkFile)) {
    quarkCookie = fs.readFileSync(localQuarkFile, 'utf-8').trim();
  }
  if (!ucCookie && fs.existsSync(localUcFile)) {
    ucCookie = fs.readFileSync(localUcFile, 'utf-8').trim();
  }

  const report = {
    timestamp: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
    quark: { ok: false, message: '', totalGB: 0, freeGB: 0, isAuthExpired: false },
    uc: { ok: false, message: '', totalGB: 0, freeGB: 0, isAuthExpired: false },
    hasAlert: false,
    isAuthExpired: false,
    expiredDrives: []
  };

  // 1. 巡检夸克网盘
  if (!quarkCookie) {
    report.quark.message = '未配置 Quark Cookie 凭证';
    report.quark.isAuthExpired = true;
    report.hasAlert = true;
    report.isAuthExpired = true;
    report.expiredDrives.push('夸克网盘');
  } else {
    const res = await requestDriveApi(
      'https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc&fetch_subscribe=true&_ch=home',
      {
        'Cookie': quarkCookie,
        'Origin': 'https://pan.quark.cn',
        'Referer': 'https://pan.quark.cn/'
      }
    );

    if (res.status === 200 && res.data && res.data.code === 0 && res.data.data) {
      report.quark.ok = true;
      report.quark.totalGB = (res.data.data.total_capacity / 1024 / 1024 / 1024).toFixed(1);
      report.quark.freeGB = ((res.data.data.total_capacity - res.data.data.use_capacity) / 1024 / 1024 / 1024).toFixed(1);
      report.quark.message = `正常运行中（可用容量: ${report.quark.freeGB} GB / ${report.quark.totalGB} GB）`;
    } else if (res.status === 401 || res.status === 403 || (res.data && (res.data.code === 401 || res.data.code === 40101 || res.data.code === 403 || /未登录|登录失效|重新登录|凭证失效|token失效/i.test(res.data.message || '')))) {
      // 只有明确的 401/403 或 明确提示登录失效，才判定为真实鉴权失效
      report.quark.ok = false;
      report.quark.isAuthExpired = true;
      report.quark.message = res.data?.message || `登录凭证失效 (HTTP ${res.status})`;
      report.hasAlert = true;
      report.isAuthExpired = true;
      report.expiredDrives.push('夸克网盘');
    } else {
      // inner error / 区域限制 / 网络超时 / 海外机房阻断，属于风控或网络抖动，绝不误判为 Cookie 真实失效！
      report.quark.ok = false;
      report.quark.isAuthExpired = false;
      report.quark.message = `网络/区域限制抖动 (${res.data?.message || res.error || '连接超时'})，Cookie 依然保留`;
      console.warn(`ℹ️ 夸克网盘遇到网络/海外风控拦截: ${res.data?.message || res.error}，跳过失效误报`);
    }
  }

  // 2. 巡检 UC 网盘
  if (!ucCookie) {
    report.uc.message = '未配置 UC Cookie 凭证';
    if (transferSettings.uc) {
      report.uc.isAuthExpired = true;
      report.hasAlert = true;
      report.isAuthExpired = true;
      report.expiredDrives.push('UC 网盘');
    }
  } else {
    const res = await requestDriveApi(
      'https://pc-api.uc.cn/1/clouddrive/member?pr=UCBrowser&fr=pc&fetch_subscribe=true&_ch=home',
      {
        'Cookie': ucCookie,
        'Origin': 'https://drive.uc.cn',
        'Referer': 'https://drive.uc.cn/'
      }
    );

    if (res.status === 200 && res.data && res.data.code === 0 && res.data.data) {
      report.uc.ok = true;
      report.uc.totalGB = (res.data.data.total_capacity / 1024 / 1024 / 1024).toFixed(1);
      report.uc.freeGB = ((res.data.data.total_capacity - res.data.data.use_capacity) / 1024 / 1024 / 1024).toFixed(1);
      if (!transferSettings.uc) {
        // 管理员已在后台关闭 UC 转存，静默记录状态，绝不触发容量告警与熔断
        report.uc.message = `已在后台暂停转存（剩余: ${report.uc.freeGB} GB / ${report.uc.totalGB} GB，静默跳过告警）`;
      } else if (parseFloat(report.uc.freeGB) < 15) {
        report.uc.message = `⚠️ 空间耗尽熔断（仅剩 ${report.uc.freeGB} GB / ${report.uc.totalGB} GB）`;
        report.hasAlert = true;
        report.isCapacityFull = true;
        try {
          await sendDingTalkCapacityAlert({
            usedTb: ((parseFloat(report.uc.totalGB) - parseFloat(report.uc.freeGB)) / 1024).toFixed(2),
            totalTb: (parseFloat(report.uc.totalGB) / 1024).toFixed(2),
            freeGb: report.uc.freeGB,
            provider: 'UC'
          });
        } catch (e) {}
      } else {
        report.uc.message = `正常运行中（可用容量: ${report.uc.freeGB} GB / ${report.uc.totalGB} GB）`;
      }
    } else if (res.status === 401 || res.status === 403 || (res.data && (res.data.code === 401 || res.data.code === 40101 || res.data.code === 403 || /未登录|登录失效|重新登录|凭证失效|token失效/i.test(res.data.message || '')))) {
      // 真实鉴权失效
      report.uc.ok = false;
      report.uc.isAuthExpired = true;
      report.uc.message = res.data?.message || `登录凭证失效 (HTTP ${res.status})`;
      if (transferSettings.uc) {
        report.hasAlert = true;
        report.isAuthExpired = true;
        report.expiredDrives.push('UC 网盘');
      }
    } else {
      // 偶发网络异常，不当作凭证失效处理，避免误告警
      report.uc.ok = false;
      report.uc.isAuthExpired = false;
      report.uc.message = `网络轻度抖动 (${res.data?.message || res.error || '连接超时'})，Cookie 依然保留`;
      console.warn(`ℹ️ UC 网盘心跳遇到网络抖动: ${res.data?.message || res.error}，跳过失效误报`);
    }
  }

  // 仅当开启转存的网盘确实有凭证过期时，才触发钉钉红色强告警
  const activeExpiredDrives = report.expiredDrives.filter(d => {
    if (d === 'UC 网盘' && !transferSettings.uc) return false;
    if (d === '夸克网盘' && !transferSettings.quark) return false;
    return true;
  });

  if (activeExpiredDrives.length > 0) {
    console.error(`🚨 检测到网盘凭证真实失效: ${activeExpiredDrives.join(', ')}`);
    console.error(`   Quark 原因: ${report.quark.message}`);
    console.error(`   UC 原因: ${report.uc.message}`);
    try {
      await sendDingTalkExpiredAlert({
        expiredDrives: activeExpiredDrives,
        report
      });
      console.log('📢 已向钉钉群精准发送 @丁一 红色告警');
    } catch (err) {
      console.error('钉钉告警发送失败:', err.message);
    }
  }

  // 3. 巡检 yunpan1.cc 社区发帖凭证（失效仅告警，不阻断网盘主流程）
  const yunpan1Health = await checkYunpan1CookieHealth(undefined, { notifyOnFailure: true }).catch(err => ({
    configured: true,
    ok: false,
    reason: err.message
  }));
  report.yunpan1 = yunpan1Health;
  if (yunpan1Health.configured) {
    if (yunpan1Health.ok) {
      console.log(`🟢 yunpan1.cc 发帖 Cookie 正常 (formhash=${yunpan1Health.formhash})`);
    } else {
      console.warn(`🚨 yunpan1.cc 发帖 Cookie 失效 (${yunpan1Health.reason})，已发送钉钉告警！`);
    }
  }

  // 4. 持久化最新凭证健康快照（脱敏摘要，供看板实时展示）
  try {
    const pool = getDbPool();
    const healthSnapshot = {
      checked_at: new Date().toISOString(),
      quark: {
        ok: report.quark.ok,
        isAuthExpired: report.quark.isAuthExpired,
        freeGB: report.quark.freeGB,
        totalGB: report.quark.totalGB,
        message: report.quark.message
      },
      uc: {
        ok: report.uc.ok,
        isAuthExpired: report.uc.isAuthExpired,
        freeGB: report.uc.freeGB,
        totalGB: report.uc.totalGB,
        message: report.uc.message
      },
      yunpan1: {
        configured: Boolean(report.yunpan1?.configured),
        ok: Boolean(report.yunpan1?.ok),
        reason: report.yunpan1?.reason || ''
      }
    };
    await pool.query(
      `INSERT INTO public.system_settings (key, value, updated_at)
       VALUES ('cookie_health_status', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify(healthSnapshot)]
    );
  } catch (snapErr) {
    console.warn('⚠️ 写入 Cookie 健康快照失败:', snapErr.message);
  }

  return report;
}

if (process.argv[1]?.endsWith('cookie-monitor.js')) {
  checkDriveCookies().then(async rep => {
    console.log('\n--- 📋 网盘 Cookie 健康巡检报告 ---');
    console.log(`巡检时间: ${rep.timestamp}`);
    console.log(`夸克网盘: ${rep.quark.ok ? '🟢' : '❌'} ${rep.quark.message}`);
    console.log(`UC 网盘:  ${rep.uc.ok ? '🟢' : '❌'} ${rep.uc.message}`);
    console.log(`真实失效: ${rep.isAuthExpired ? '🚨 是' : '🟢 否'}`);
    console.log('------------------------------------\n');
    await closeDbPool().catch(() => {});
    process.exit(0);
  }).catch(async e => {
    console.error(e);
    await closeDbPool().catch(() => {});
    process.exit(1);
  });
}
