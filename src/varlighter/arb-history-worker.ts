// 自适应套利每配对参数演化只读工作线程（docs/dexspread.md 第 39 节）：
// 隔离最多 168h（+ 预热窗口）的样本读取、分时段统计与因果步进重算，避免堵塞主进程行情与实盘回路。
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { ArbConfig, ArbTelemetryPosition } from './arb-adaptive.ts';
import {
  replayArbHistory,
  type ArbHistoryPoint, type ArbHistorySummary, type ArbReplayPair,
} from './arb-history.ts';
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

if (parentPort && workerData) {
  const job = workerData as ArbHistoryJob;
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const loadWindowMs = Math.max(job.baselineWindowMs, job.autoWindowMs);
    const samples = prepareSampleRange(db)(job.pair.key, job.from - loadWindowMs, job.to);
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
    const nextAt = prepareSampleAfterAt(db)(job.pair.key, job.to);
    db.exec('COMMIT');
    const result: ArbHistoryWorkerResult = {
      ...replayed,
      nextAt,
    };
    parentPort.postMessage(result);
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK'); } catch { /* 保留原始错误 */ }
    }
    throw error;
  } finally {
    db.close();
  }
}
