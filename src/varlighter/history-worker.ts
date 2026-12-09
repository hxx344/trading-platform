// 详情页历史走势只读工作线程：隔离 14 天大窗口样本查询、基线回放与统计计算，避免堵塞实盘下单主循环。
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { midBasis, spreadOf, type AssetKind, type Sample, type SizeBucket } from './model.ts';
import { BaselineTracker, downsample, suggestedEntryBps, symbolStats, type RegimeStats } from './stats.ts';
import { prepareSampleAfterAt, prepareSampleRange } from './store.ts';
import type { SymbolPoint } from './views.ts';

export interface HistoryJob {
  file: string;
  symbol: string;
  kind: AssetKind;
  from: number;
  to: number;
  windowMs: number;
  minSamples: number;
  gapMs: number;
  livePair: boolean;
  bucket: SizeBucket;
  entryBps: number;
  gapBeforeMs: number;
  l2Baseline?: boolean;
}

export interface HistoryWorkerResult {
  points: SymbolPoint[];
  samples: number;
  stats: (RegimeStats & { suggestedEntryBps: number | null })[];
  firstSampleAt: number | null;
  firstInRangeAt: number | null;
  nextAt: number | null;
}

if (parentPort && workerData) {
  const job = workerData as HistoryJob;
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const local = new BaselineTracker(job.kind, job.windowMs, job.minSamples, job.gapMs);
    const points: SymbolPoint[] = [], inRange: Sample[] = [];
    let firstSampleAt: number | null = null;
    for (const sample of prepareSampleRange(db)(job.symbol, job.from - job.windowMs, job.to)) {
      if (firstSampleAt === null) firstSampleAt = sample.t;
      if (sample.t >= job.from) {
        const baseline = job.l2Baseline ? local.valueForL2(sample.t) : local.value(sample.regime, sample.t);
        const spread = spreadOf(sample, job.bucket);
        const previous = points.at(-1);
        points.push({
          t: sample.t,
          mid: midBasis(sample),
          sellA: spread?.sellA ?? null,
          buyA: spread?.buyA ?? null,
          median: baseline?.median ?? null,
          sigma: baseline?.sigma ?? null,
          regime: sample.regime,
          estimated: spread?.estimated ?? false,
          ...(previous && sample.t - previous.t > job.gapBeforeMs ? { gapBefore: true } : {}),
        });
        inRange.push(sample);
      }
      local.push(sample);
    }
    const stats = symbolStats(job.kind, inRange, job.entryBps, job.bucket);
    const nextAt = prepareSampleAfterAt(db)(job.symbol, job.to);
    db.exec('COMMIT');
    const result: HistoryWorkerResult = {
      points: downsample(points, 1500),
      samples: inRange.length,
      stats: stats.map(item => ({ ...item, suggestedEntryBps: suggestedEntryBps(item) })),
      firstSampleAt,
      firstInRangeAt: inRange[0]?.t ?? null,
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
