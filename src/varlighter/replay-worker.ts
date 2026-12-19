import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { chartEquity, runBacktest, type AdaptiveBacktestMeta } from './backtest.ts';
import type { ArbConfig } from './arb-adaptive.ts';
import { L2_BASELINE_WINDOW_HOURS } from './stats.ts';
import { prepareSampleRange } from './store.ts';
import type { AssetKind, Sample } from './model.ts';
import type { SymbolParams, GlobalParams, LegFees } from './strategy.ts';

export interface ReplayJob { file: string; symbol: string; kind: AssetKind; from: number; to: number; params: SymbolParams; global: GlobalParams; fees: LegFees | null; adaptive?: ArbConfig; pairMeta?: AdaptiveBacktestMeta }

function readReplaySamples(job: ReplayJob): Sample[] {
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const warmupHours = job.adaptive?.profile === 'l2_band'
      ? Math.max(job.global.windowHours, L2_BASELINE_WINDOW_HOURS)
      : job.global.windowHours;
    // 在进入纯 JS 回测计算前完整读出并结束只读事务，避免长时间持有 SQLite 读快照阻塞 WAL 检查点。
    const samples = [...prepareSampleRange(db)(job.symbol, job.from - warmupHours * 3_600_000, job.to)];
    db.exec('COMMIT');
    return samples;
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    throw error;
  } finally { db.close(); }
}

export function runReplayJob(job: ReplayJob) {
  const samples = readReplaySamples(job);
  const result = runBacktest(job.symbol, job.kind, samples, job.from, job.to, job.params, job.global, job.fees, job.adaptive, job.pairMeta);
  return { ...result, trades: result.trades.slice(-1000), equity: chartEquity(result.equity), truncated: result.trades.length > 1000 };
}

if (!isMainThread && parentPort && workerData && typeof (workerData as ReplayJob).file === 'string') {
  parentPort.postMessage(runReplayJob(workerData as ReplayJob));
}
