// 自适应套利每配对参数演化只读工作线程（docs/dexspread.md 第 39 节）：
// 隔离最多 168h（+ 预热窗口）的样本读取、分时段统计与因果步进重算，避免堵塞主进程行情与实盘回路。
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { ArbConfig, ArbTelemetryPosition } from './arb-adaptive.ts';
import {
  replayArbHistory,
  type ArbHistoryPoint, type ArbHistorySummary, type ArbReplayPair,
} from './arb-history.ts';
import type { Sample } from './model.ts';
import { prepareSampleAfterAt, prepareSampleRange } from './store.ts';
import type { GlobalParams, LegFees } from './strategy.ts';

export interface ArbHistoryJob {
  file: string;
  pair: ArbReplayPair;
  from: number;
  to: number;
  baselineWindowMs: number;
  autoWindowMs: number;
  minSamples: number;
  gapMs: number;
  gapBeforeMs: number;
  maxPoints: number;
  config: ArbConfig;
  globalCosts: Pick<GlobalParams, 'slippageBps' | 'minNetBps'>;
  liveLimitsSlippageBps: number;
  livePerTradeUsd: number;
  fees: LegFees | null;
  refEntryBps: number;
  closedPositions: ArbTelemetryPosition[];
}

export interface ArbHistoryWorkerResult {
  points: ArbHistoryPoint[];
  summary: ArbHistorySummary;
  sampleCount: number;
  firstSampleAt: number | null;
  firstInRangeAt: number | null;
  nextAt: number | null;
  evalStepMs: number;
}

function readArbHistoryInputs(job: ArbHistoryJob): { samples: Sample[]; nextAt: number | null } {
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const loadWindowMs = Math.max(job.baselineWindowMs, job.autoWindowMs);
    const samples = [...prepareSampleRange(db)(job.pair.key, job.from - loadWindowMs, job.to)];
    const nextAt = prepareSampleAfterAt(db)(job.pair.key, job.to);
    db.exec('COMMIT');
    return { samples, nextAt };
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    throw error;
  } finally {
    db.close();
  }
}

export function runArbHistoryJob(job: ArbHistoryJob): ArbHistoryWorkerResult {
  // 事务与连接已在 SQL 读完后立即关闭，纯 JS 重放不占用 SQLite 读锁。
  const { samples, nextAt } = readArbHistoryInputs(job);
  const replayed = replayArbHistory({
    pair: job.pair,
    samples,
    from: job.from,
    to: job.to,
    baselineWindowMs: job.baselineWindowMs,
    autoWindowMs: job.autoWindowMs,
    minSamples: job.minSamples,
    gapMs: job.gapMs,
    gapBeforeMs: job.gapBeforeMs,
    maxPoints: job.maxPoints,
    config: job.config,
    globalCosts: job.globalCosts,
    liveLimitsSlippageBps: job.liveLimitsSlippageBps,
    livePerTradeUsd: job.livePerTradeUsd,
    fees: job.fees,
    refEntryBps: job.refEntryBps,
    closedPositions: job.closedPositions,
  });
  return { ...replayed, nextAt };
}

if (!isMainThread && parentPort && workerData) {
  parentPort.postMessage(runArbHistoryJob(workerData as ArbHistoryJob));
}
