// 详情页历史走势只读工作线程：隔离 14 天大窗口样本查询、基线回放与统计计算，避免堵塞实盘下单主循环。
import { DatabaseSync } from 'node:sqlite';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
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

function readHistoryInputs(job: HistoryJob): { samples: Sample[]; nextAt: number | null } {
  const db = new DatabaseSync(job.file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA query_only=ON; BEGIN');
    const samples = [...prepareSampleRange(db)(job.symbol, job.from - job.windowMs, job.to)];
    const nextAt = prepareSampleAfterAt(db)(job.symbol, job.to);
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

export function runHistoryJob(job: HistoryJob): HistoryWorkerResult {
  // 先读完并关闭 SQLite 只读事务，再执行基线回放与统计计算，避免长读事务卡住 WAL 检查点。
  const { samples, nextAt } = readHistoryInputs(job);
  const local = new BaselineTracker(job.kind, job.windowMs, job.minSamples, job.gapMs);
  const points: SymbolPoint[] = [], inRange: Sample[] = [];
  let firstSampleAt: number | null = null;
  for (const sample of samples) {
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
  return {
    points: downsample(points, 1500),
    samples: inRange.length,
    stats: stats.map(item => ({ ...item, suggestedEntryBps: suggestedEntryBps(item) })),
    firstSampleAt,
    firstInRangeAt: inRange[0]?.t ?? null,
    nextAt,
  };
}

if (!isMainThread && parentPort && workerData) {
  parentPort.postMessage(runHistoryJob(workerData as HistoryJob));
}
