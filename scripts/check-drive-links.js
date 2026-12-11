import { getDbPool, closeDbPool, markResourceDriveStatus } from '../src/lib/db.js';
import { DRIVE_CONFIGS, probeDriveShareLinksBatch } from './drive-client.js';
import { sendDingTalkDriveDeadLinksAlert } from './dingtalk-service.js';

function parseCliArgs() {
  const args = process.argv.slice(2);
  const providerArg = args.find(a => a.startsWith('--provider='));
  const rawProvider = providerArg ? providerArg.split('=')[1].trim().toLowerCase() : 'all';
  const providers = rawProvider === 'all' ? ['quark', 'uc'] : [rawProvider];

  const concArg = args.find(a => a.startsWith('--concurrency='));
  const concVal = concArg ? parseInt(concArg.split('=')[1], 10) : 4;

  return {
    providers,
    fix: args.includes('--fix'),
    notify: args.includes('--notify'),
    concurrency: Number.isFinite(concVal) && concVal > 0 ? concVal : 4
  };
}

/**
 * 统一巡检并按需清理网盘（夸克 / UC）已确认失效的分享链接
 * 只对 probeDriveShareLinksBatch 返回 invalid 的链接执行下架，绝不误删网络抖动 error 项
 */
export async function checkDriveLinks({
  providers = ['quark', 'uc'],
  fix = false,
  concurrency = 4,
  notify = false,
  closePool = true
} = {}) {
  for (const p of providers) {
    if (!DRIVE_CONFIGS[p]) {
      throw new Error(`不支持的网盘巡检类型: ${p}`);
    }
  }

  const pool = getDbPool();
  const resultsByProvider = {};
  const invalidItems = [];
  const errorItems = [];
  let totalChecked = 0;
  let totalValid = 0;
  let totalInvalid = 0;
  let totalError = 0;
  let totalFixed = 0;

  try {
    console.log('\n===============================================================');
    console.log(`🔍 [Drive_Link_Inspector] 开始巡检网盘分享链接: ${providers.join(', ')} | 自动下架: ${fix ? '开启' : '仅检查'}`);
    console.log('===============================================================');

    for (const provider of providers) {
      const cfg = DRIVE_CONFIGS[provider];
      const { rows } = await pool.query(`
        SELECT rd.id AS drive_id, rd.resource_id, rd.provider, rd.share_url, rd.pwd_id, rd.fid,
               r.title, r.year, r.category
        FROM public.resource_drives rd
        JOIN public.resources r ON r.id = rd.resource_id
        WHERE rd.provider = $1 AND rd.status = 'active'
        ORDER BY rd.resource_id
      `, [provider]);

      console.log(`\n📦 [${cfg.label}] 待巡检活跃分享链接: ${rows.length} 条 (并发度 ${concurrency})`);

      const batch = await probeDriveShareLinksBatch(provider, rows, {
        concurrency,
        delayMs: 120,
        onProgress: ({ completed, total, validCount, invalidCount, errorCount, item, probe }) => {
          if (probe.status === 'invalid') {
            console.warn(`  ❌ [${cfg.label}确认失效] 《${item.title}》 (${probe.code ?? '-'}): ${probe.reason} -> ${item.share_url}`);
          } else if (probe.status === 'error') {
            console.warn(`  ⚠️ [${cfg.label}请求异常] 《${item.title}》 (${probe.code ?? '-'}): ${probe.reason}`);
          }
          if (completed % 25 === 0 || completed === total) {
            const pct = ((completed / total) * 100).toFixed(1);
            console.log(`  ⏳ [${cfg.label}] 进度 ${completed}/${total} (${pct}%) | 有效 ${validCount} | 失效 ${invalidCount} | 异常 ${errorCount}`);
          }
        }
      });

      let fixedForProvider = 0;
      if (fix && batch.invalidList.length > 0) {
        console.log(`  🧹 [${cfg.label}] 正在下架 ${batch.invalidList.length} 条确认失效链接（跳过 ${batch.errorList.length} 条网络异常项）...`);
        for (const inv of batch.invalidList) {
          await markResourceDriveStatus(pool, { id: inv.drive_id, status: 'deleted' });
          fixedForProvider++;
        }
        console.log(`  ✨ [${cfg.label}] 已标记 ${fixedForProvider} 条死链为 deleted`);
      }

      resultsByProvider[provider] = {
        ...batch,
        fixedCount: fixedForProvider
      };

      totalChecked += batch.total;
      totalValid += batch.validList.length;
      totalInvalid += batch.invalidList.length;
      totalError += batch.errorList.length;
      totalFixed += fixedForProvider;

      for (const inv of batch.invalidList) {
        invalidItems.push({ ...inv, label: cfg.label });
      }
      for (const err of batch.errorList) {
        errorItems.push({ ...err, label: cfg.label });
      }

      console.log(`🏁 [${cfg.label}] 巡检完成 (${batch.durationSec}s): 总 ${batch.total} | 有效 ${batch.validList.length} | 失效 ${batch.invalidList.length} | 异常 ${batch.errorList.length}`);
    }

    console.log('\n===============================================================');
    console.log(`✅ 网盘分享探活汇总: 总 ${totalChecked} | 有效 ${totalValid} | 确认失效 ${totalInvalid} | 请求异常 ${totalError} | 已下架 ${totalFixed}`);
    console.log('===============================================================\n');

    if (notify && totalInvalid > 0) {
      await sendDingTalkDriveDeadLinksAlert({
        totalChecked,
        totalInvalid,
        totalError,
        totalFixed,
        fix,
        invalidItems
      }).catch(err => console.warn('⚠️ 死链钉钉通知发送失败:', err.message));
    }

    return {
      totalChecked,
      totalValid,
      totalInvalid,
      totalError,
      totalFixed,
      invalidItems,
      errorItems,
      resultsByProvider
    };
  } finally {
    if (closePool) {
      await closeDbPool().catch(() => {});
    }
  }
}

if (process.argv[1]?.endsWith('check-drive-links.js')) {
  const opts = parseCliArgs();
  checkDriveLinks({ ...opts, closePool: true })
    .then(() => process.exit(0))
    .catch(err => {
      console.error('❌ 网盘链接巡检异常终止:', err);
      closeDbPool().finally(() => process.exit(1));
    });
}
