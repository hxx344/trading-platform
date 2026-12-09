import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { chartEquity, runBacktest, type AdaptiveBacktestMeta } from './backtest.ts';
import type { ArbConfig } from './arb-adaptive.ts';
import { L2_BASELINE_WINDOW_HOURS } from './stats.ts';
import { prepareSampleRange } from './store.ts';
import type { AssetKind } from './model.ts';
import type { SymbolParams, GlobalParams, LegFees } from './strategy.ts';

export interface ReplayJob { file: string; symbol: string; kind: AssetKind; from: number; to: number; params: SymbolParams; global: GlobalParams; fees: LegFees | null; adaptive?: ArbConfig; pairMeta?: AdaptiveBacktestMeta }

const job: ReplayJob = workerData;
const db = new DatabaseSync(job.file, { readOnly: true });
try {
  db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
  const warmupHours = job.adaptive?.profile === 'l2_band'
    ? Math.max(job.global.windowHours, L2_BASELINE_WINDOW_HOURS)
    : job.global.windowHours;
  const samples = prepareSampleRange(db)(job.symbol, job.from - warmupHours * 3_600_000, job.to);
  const result = runBacktest(job.symbol, job.kind, samples, job.from, job.to, job.params, job.global, job.fees, job.adaptive, job.pairMeta);
  db.exec('COMMIT');
  parentPort!.postMessage({ ...result, trades: result.trades.slice(-1000), equity: chartEquity(result.equity), truncated: result.trades.length > 1000 });
} catch (error) {
  if (db.isTransaction) {
    try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
  }
  throw error;
} finally { db.close(); }
