// Var 与他所历史资金费持久化与稳定性统计（docs/var-screener.md）：
// 1) 按 15 分钟桶将同轮有效的 (Var, 外所) 年化费率及点差/费率落盘至 var-screener.sqlite，保留 8 天；
// 2) 启动时若库已存在则立即加载最近 7 天到内存滚动缓存并记录 bootMaxBucketAt（L214 单调续录，不覆写旧桶）；
//    若库尚不存在，延迟到首条有效样本写入时再建库，避免无数据时留空库；
// 3) 建库/读写失败全部降级为内存记录并保留可读中文错误，不阻塞主筛选。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { FundingSeries } from '../core/compact-history.ts';
import type {
  FundingDominantDirection,
  FundingHistoryHours,
  FundingHistoryMeta,
  FundingHistoryPoint,
  FundingHistoryWindow,
  FundingStabilityGrade,
  PairFundingDetailStats,
  PairFundingStability,
  VarScreenerFundingStatsView,
  VarScreenerHistoryView,
} from './model.ts';

export const FUNDING_HISTORY_FILE = 'var-screener.sqlite';
export const FUNDING_HISTORY_STEP_MINUTES = 15;
export const FUNDING_HISTORY_STEP_MS = FUNDING_HISTORY_STEP_MINUTES * 60_000;
export const FUNDING_HISTORY_RETENTION_DAYS = 8;
export const FUNDING_HISTORY_RETENTION_MS = FUNDING_HISTORY_RETENTION_DAYS * 24 * 3_600_000;
export const FUNDING_PRUNE_INTERVAL_MS = 60 * 60_000;

export const DOMINANT_DIR_MIN_ABS = 0.01;
export const FLIP_DEADBAND_ABS = 0.005;

export interface WindowRule {
  window: FundingHistoryWindow;
  hours: FundingHistoryHours;
  ms: number;
  minSamples: number;
  minSpanHours: number;
  maxHighFlips: number;
  maxMediumFlips: number;
}

export const FUNDING_WINDOW_RULES: Record<FundingHistoryWindow, WindowRule> = {
  '24h': { window: '24h', hours: 24, ms: 24 * 3_600_000, minSamples: 16, minSpanHours: 4, maxHighFlips: 1, maxMediumFlips: 4 },
  '3d': { window: '3d', hours: 72, ms: 72 * 3_600_000, minSamples: 48, minSpanHours: 12, maxHighFlips: 1, maxMediumFlips: 4 },
  '7d': { window: '7d', hours: 168, ms: 168 * 3_600_000, minSamples: 96, minSpanHours: 24, maxHighFlips: 2, maxMediumFlips: 6 },
};

export function windowForHours(hours: FundingHistoryHours): FundingHistoryWindow {
  if (hours === 24) return '24h';
  if (hours === 72) return '3d';
  return '7d';
}

export interface FundingBucketSample {
  symbol: string;
  venue: string;
  varAnn: number;
  extAnn: number;
  varSpreadBaseBps: number | null;
  varSpread1kBps: number | null;
  varSpread100kBps: number | null;
  extSpreadBps: number | null;
  extTakerFeeBps: number | null;
}

interface CompactPoint {
  at: number;
  varAnn: number;
  extAnn: number;
  diffAnn: number;
}

export interface VarFundingStoreOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
  /** 为 true 时打开已有库后分批异步恢复最近 7 天内存索引并在完成后预热 24h 缓存，避免重启卡住事件循环。 */
  asyncHydrate?: boolean;
  /** 每批最多扫描的行数，含窗口外和无效的旧记录。 */
  hydrateChunkRows?: number;
}

const DEFAULT_HYDRATE_CHUNK_ROWS = 4096;
const PRUNE_CHUNK_ROWS = 2048;

export interface VarFundingStatsFilter {
  venue?: string;
  sufficientOnly?: boolean;
}

export type VarFundingStatsResult = VarScreenerFundingStatsView | Promise<VarScreenerFundingStatsView>;

export interface VarFundingStore<Stats = VarScreenerFundingStatsView> {
  record(samples: readonly FundingBucketSample[], at: number): number;
  meta(): FundingHistoryMeta;
  /** 异步恢复期间等待完整索引。未固定查询时间时，按恢复完成时的桶统计。 */
  stats(window: FundingHistoryWindow, now?: number, filter?: VarFundingStatsFilter): Stats;
  history(symbol: string, venue: string, hours: FundingHistoryHours, now: number): VarScreenerHistoryView;
  close(): void;
}

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=2000;
PRAGMA cache_size=-1024;
PRAGMA journal_size_limit=8388608;
PRAGMA temp_store=FILE;
CREATE TABLE IF NOT EXISTS pair_funding_samples (
  symbol TEXT NOT NULL,
  venue TEXT NOT NULL,
  bucket_at INTEGER NOT NULL,
  var_ann REAL NOT NULL,
  ext_ann REAL NOT NULL,
  diff_ann REAL NOT NULL,
  var_spread_base_bps REAL,
  var_spread_1k_bps REAL,
  var_spread_100k_bps REAL,
  ext_spread_bps REAL,
  ext_taker_bps REAL,
  PRIMARY KEY (symbol, venue, bucket_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pair_funding_bucket ON pair_funding_samples(bucket_at);
`;

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
const round1 = (v: number): number => Math.round(v * 10) / 10;
const optFinite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// 与下方两个恢复语句共用相同列序，直接复用当前行的前三列作分页游标。
const HYDRATE_COLUMNS = 'symbol, venue, bucket_at, var_ann, ext_ann, diff_ann';
type HydrateRow = [symbol: string, venue: string, at: number, varAnn: number, extAnn: number, diffAnn: number];

function validSample(at: number, varAnn: number, extAnn: number, diffAnn: number): boolean {
  return Number.isFinite(at) && Number.isFinite(varAnn) && Number.isFinite(extAnn) && Number.isFinite(diffAnn);
}

export function bucketFloor(at: number): number {
  return Math.floor(at / FUNDING_HISTORY_STEP_MS) * FUNDING_HISTORY_STEP_MS;
}

function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length;
  if (n === 1) return sorted[0]!;
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

class CompactSeries extends FundingSeries {
  constructor() {
    super(4, FUNDING_HISTORY_STEP_MS, FUNDING_HISTORY_RETENTION_MS, FUNDING_PRUNE_INTERVAL_MS);
  }

  push(at: number, varAnn: number, extAnn: number, diffAnn: number): void {
    this.append(at, varAnn, extAnn, diffAnn);
  }
}

function finalizeFundingStability(
  n: number,
  sumVar: number,
  sumExt: number,
  sumDiff: number,
  minDiff: number,
  maxDiff: number,
  diffs: Float64Array,
  flips: number,
  firstAt: number,
  lastAt: number,
  window: FundingHistoryWindow,
  symbol: string,
  venue: string,
): PairFundingDetailStats {
  const rule = FUNDING_WINDOW_RULES[window];
  const meanVar = round6(sumVar / n);
  const meanExt = round6(sumExt / n);
  const meanDiffRaw = sumDiff / n;
  const meanDiff = round6(meanDiffRaw);

  let stdDiff: number | null = null;
  if (n >= 2) {
    let sq = 0;
    for (let i = 0; i < n; i++) {
      const delta = diffs[i]! - meanDiffRaw;
      sq += delta * delta;
    }
    stdDiff = round6(Math.sqrt(sq / (n - 1)));
  }

  diffs.sort();
  const medianDiff = round6(quantile(diffs, 0.5));
  const iqrDiff = n >= 4 ? round6(quantile(diffs, 0.75) - quantile(diffs, 0.25)) : null;

  const spanHours = round1(Math.max(0, lastAt - firstAt) / 3_600_000);

  let dominantDir: FundingDominantDirection = 'flat';
  if (meanDiff >= DOMINANT_DIR_MIN_ABS) dominantDir = 'long_var_short_ext';
  else if (meanDiff <= -DOMINANT_DIR_MIN_ABS) dominantDir = 'short_var_long_ext';

  let sameDirPct: number | null = null;
  if (dominantDir !== 'flat') {
    let same = 0;
    const positiveDir = dominantDir === 'long_var_short_ext';
    for (let i = 0; i < n; i++) {
      const d = diffs[i]!;
      if (positiveDir ? d > 0 : d < 0) same++;
    }
    sameDirPct = round1((same / n) * 100);
  }

  const sufficient = n >= rule.minSamples && spanHours >= rule.minSpanHours;
  let grade: FundingStabilityGrade = 'insufficient';
  if (sufficient) {
    const absMean = Math.abs(meanDiff);
    if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 90
      && flips <= rule.maxHighFlips
      && absMean >= 0.05
      && stdDiff !== null
      && stdDiff <= absMean * 0.6
    ) {
      grade = 'high';
    } else if (
      dominantDir !== 'flat'
      && sameDirPct !== null
      && sameDirPct >= 75
      && flips <= rule.maxMediumFlips
      && absMean >= 0.03
    ) {
      grade = 'medium';
    } else {
      grade = 'low';
    }
  }

  return {
    symbol,
    venue,
    samples: n,
    spanHours,
    meanVar,
    meanExt,
    meanDiff,
    medianDiff,
    stdDiff,
    iqrDiff,
    minDiff: round6(minDiff),
    maxDiff: round6(maxDiff),
    dominantDir,
    sameDirPct,
    flips,
    sufficient,
    grade,
    latestAt: lastAt,
  };
}

function computeFundingStabilitySeries(
  series: CompactSeries,
  start: number,
  end: number,
  window: FundingHistoryWindow,
  symbol: string,
  venue: string,
): PairFundingDetailStats | null {
  const n = end - start;
  if (n <= 0) return null;
  let sumVar = 0;
  let sumExt = 0;
  let sumDiff = 0;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  const diffs = new Float64Array(n);
  let lastSign: 1 | -1 | 0 = 0;
  let flips = 0;

  for (let i = 0; i < n; i++) {
    const varAnn = series.rate(start + i, 1);
    const extAnn = series.rate(start + i, 2);
    const diffAnn = series.rate(start + i, 3);
    sumVar += varAnn;
    sumExt += extAnn;
    sumDiff += diffAnn;
    diffs[i] = diffAnn;
    if (diffAnn < minDiff) minDiff = diffAnn;
    if (diffAnn > maxDiff) maxDiff = diffAnn;
    if (diffAnn >= FLIP_DEADBAND_ABS) {
      if (lastSign === -1) flips++;
      lastSign = 1;
    } else if (diffAnn <= -FLIP_DEADBAND_ABS) {
      if (lastSign === 1) flips++;
      lastSign = -1;
    }
  }

  return finalizeFundingStability(
    n, sumVar, sumExt, sumDiff, minDiff, maxDiff, diffs, flips,
    series.at(start), series.at(end - 1), window, symbol, venue,
  );
}

/** 计算单对在指定窗口内的资费稳定性（所有均值、中位数、标准差均基于带符号费差 extAnn - varAnn）。 */
export function computeFundingStability(
  points: readonly CompactPoint[],
  window: FundingHistoryWindow,
  symbol: string,
  venue: string,
): PairFundingDetailStats | null {
  const n = points.length;
  if (n === 0) return null;

  let sumVar = 0;
  let sumExt = 0;
  let sumDiff = 0;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  const diffs = new Float64Array(n);
  let lastSign: 1 | -1 | 0 = 0;
  let flips = 0;

  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    sumVar += p.varAnn;
    sumExt += p.extAnn;
    sumDiff += p.diffAnn;
    diffs[i] = p.diffAnn;
    if (p.diffAnn < minDiff) minDiff = p.diffAnn;
    if (p.diffAnn > maxDiff) maxDiff = p.diffAnn;
    if (p.diffAnn >= FLIP_DEADBAND_ABS) {
      if (lastSign === -1) flips++;
      lastSign = 1;
    } else if (p.diffAnn <= -FLIP_DEADBAND_ABS) {
      if (lastSign === 1) flips++;
      lastSign = -1;
    }
  }

  return finalizeFundingStability(
    n, sumVar, sumExt, sumDiff, minDiff, maxDiff, diffs, flips,
    points[0]!.at, points[n - 1]!.at, window, symbol, venue,
  );
}

function toSummary(detail: PairFundingDetailStats): PairFundingStability {
  return {
    symbol: detail.symbol,
    venue: detail.venue,
    samples: detail.samples,
    spanHours: detail.spanHours,
    meanVar: detail.meanVar,
    meanExt: detail.meanExt,
    meanDiff: detail.meanDiff,
    medianDiff: detail.medianDiff,
    stdDiff: detail.stdDiff,
    dominantDir: detail.dominantDir,
    sameDirPct: detail.sameDirPct,
    flips: detail.flips,
    sufficient: detail.sufficient,
    grade: detail.grade,
    latestAt: detail.latestAt,
  };
}

function pairId(symbol: string, venue: string): string {
  return `${symbol}\0${venue}`;
}

function splitPairId(id: string): [string, string] {
  const sep = id.indexOf('\0');
  return [id.slice(0, sep), id.slice(sep + 1)];
}

export function openVarFundingStore(options?: VarFundingStoreOptions & { asyncHydrate?: false }): VarFundingStore;
export function openVarFundingStore(options: VarFundingStoreOptions): VarFundingStore<VarFundingStatsResult>;
export function openVarFundingStore({
  dir,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
  asyncHydrate = false,
  hydrateChunkRows,
}: VarFundingStoreOptions = {}): VarFundingStore<VarFundingStatsResult> {
  const dbPath = dir ? join(dir, FUNDING_HISTORY_FILE) : null;
  const chunkRows = Math.max(1, Math.floor(hydrateChunkRows ?? DEFAULT_HYDRATE_CHUNK_ROWS));
  let db: DatabaseSync | null = null;
  let insertStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let readPairStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let pruneStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let hydrateFirstStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let hydrateNextStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let persisted = false;
  let openFailed = false;
  let dbError: string | null = null;
  let closed = false;

  // 异步分批恢复状态：通过联合主键 (symbol, venue, bucket_at) 键集分页，每次扫描有限行并释放事件循环。
  let hydrating = false;
  let hydrateCutoff = 0;
  let hydrateCursor: HydrateRow | null = null;
  let hydrateLastSym = '';
  let hydrateLastVen = '';
  let hydrateLastCompact: CompactSeries | null = null;
  let hydration: Promise<void> | undefined;
  const maintenanceAbort = new AbortController();
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;

  // 恢复期间 compactByPair 只接收启动前历史，fullByPair 暂存已落盘的新桶，防止它们挡住尚未扫描的旧桶。
  // 恢复成功后仅保留精简字段。降级时保留新桶完整字段供 /history 使用。
  const compactByPair = new Map<string, CompactSeries>();
  const fullByPair = new Map<string, FundingHistoryPoint[]>();
  const bucketCounts = new Map<number, number>();

  let bootMaxBucketAt: number | null = null;
  let runMaxBucketAt: number | null = null;
  let oldestBucketAt: number | null = null;
  let latestBucketAt: number | null = null;
  let lastPruneAt = 0;
  let pruning = false;
  let pruneBefore = 0;
  let cacheVersion = 0;

  const statsCache = new Map<FundingHistoryWindow, { version: number; refBucketAt: number; view: VarScreenerFundingStatsView }>();

  function recomputeBounds(): void {
    let min: number | null = null;
    let max: number | null = null;
    for (const bucket of bucketCounts.keys()) {
      if (min === null || bucket < min) min = bucket;
      if (max === null || bucket > max) max = bucket;
    }
    oldestBucketAt = min;
    latestBucketAt = max;
  }

  function rememberFullPoint(key: string, point: FundingHistoryPoint): void {
    const points = fullByPair.get(key);
    if (points) points.push(point);
    else fullByPair.set(key, [point]);
  }

  function addMemoryPoint(
    key: string,
    point: FundingHistoryPoint,
    keepFull: boolean,
  ): boolean {
    let compact = compactByPair.get(key);
    if (!compact) {
      compact = new CompactSeries();
      compactByPair.set(key, compact);
    }
    if (point.at <= compact.lastAt()) return false;
    compact.push(point.at, point.varAnn, point.extAnn, point.diffAnn);
    if (keepFull) rememberFullPoint(key, point);
    bucketCounts.set(point.at, (bucketCounts.get(point.at) ?? 0) + 1);
    if (oldestBucketAt === null || point.at < oldestBucketAt) oldestBucketAt = point.at;
    if (latestBucketAt === null || point.at > latestBucketAt) latestBucketAt = point.at;
    return true;
  }

  function pruneMemory(cutoff: number): boolean {
    let changed = false;
    for (const [key, series] of compactByPair) {
      let drop = 0;
      while (drop < series.length && series.at(drop) < cutoff) drop++;
      if (drop === 0) continue;
      changed = true;
      for (let i = 0; i < drop; i++) {
        const b = series.at(i);
        const left = (bucketCounts.get(b) ?? 1) - 1;
        if (left <= 0) bucketCounts.delete(b);
        else bucketCounts.set(b, left);
      }
      series.dropPrefix(drop);
      if (series.length === 0) compactByPair.delete(key);
      const full = fullByPair.get(key);
      if (full) {
        let fullDrop = 0;
        while (fullDrop < full.length && full[fullDrop]!.at < cutoff) fullDrop++;
        if (fullDrop > 0) full.splice(0, fullDrop);
        if (full.length === 0) fullByPair.delete(key);
      }
    }
    if (changed) recomputeBounds();
    return changed;
  }

  function stopMaintenance(): void {
    maintenanceAbort.abort();
    if (prewarmTimer !== undefined) {
      clearTimeout(prewarmTimer);
      prewarmTimer = undefined;
    }
    resetHydration();
  }

  function resetHydration(): void {
    hydrating = false;
    hydrateCursor = null;
    hydrateLastSym = '';
    hydrateLastVen = '';
    hydrateLastCompact = null;
  }

  function mergeNewBuckets(): void {
    for (const [key, points] of fullByPair) {
      for (const point of points) addMemoryPoint(key, point, false);
    }
    if (runMaxBucketAt !== null) pruneMemory(runMaxBucketAt - FUNDING_HISTORY_RETENTION_MS);
  }

  function dropDb(reason: string, error?: unknown): void {
    const droppedMidHydrate = hydrating;
    stopMaintenance();
    if (droppedMidHydrate) {
      // 丢弃半截旧历史，但保留启动后已接受的完整样本。
      compactByPair.clear();
      bucketCounts.clear();
      mergeNewBuckets();
    }
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    insertStmt = null;
    readPairStmt = null;
    pruneStmt = null;
    hydrateFirstStmt = null;
    hydrateNextStmt = null;
    persisted = false;
    openFailed = true;
    dbError = reason;
    recomputeBounds();
    cacheVersion++;
    statsCache.clear();
    log(`Var 历史资金费库降级为内存记录：${error instanceof Error ? error.message : reason}`);
  }

  function computeWindowStats(window: FundingHistoryWindow, currentNow: number): VarScreenerFundingStatsView {
    const rule = FUNDING_WINDOW_RULES[window];
    const refBucketAt = bucketFloor(currentNow);
    const cached = statsCache.get(window);
    if (cached && cached.version === cacheVersion && cached.refBucketAt === refBucketAt) {
      return cached.view;
    }
    const cutoff = refBucketAt - rule.ms;
    const pairs: PairFundingStability[] = [];
    let generatedAt = latestBucketAt !== null && latestBucketAt <= refBucketAt ? latestBucketAt : null;
    for (const [key, series] of compactByPair) {
      if (series.length === 0) continue;
      if (series.lastAt() < cutoff) continue;
      const start = series.lowerBound(cutoff);
      const end = series.upperBound(refBucketAt);
      if (start >= end) continue;
      const [symbol, venue] = splitPairId(key);
      const detail = computeFundingStabilitySeries(series, start, end, window, symbol, venue);
      if (detail) {
        pairs.push(toSummary(detail));
        if (generatedAt === null || generatedAt < detail.latestAt) generatedAt = detail.latestAt;
      }
    }
    pairs.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.venue < b.venue ? -1 : a.venue > b.venue ? 1 : 0));

    const baseView: VarScreenerFundingStatsView = {
      window,
      windowHours: rule.hours,
      generatedAt,
      persisted,
      stepMinutes: FUNDING_HISTORY_STEP_MINUTES,
      minSamples: rule.minSamples,
      minSpanHours: rule.minSpanHours,
      error: dbError,
      pairs,
    };
    statsCache.set(window, { version: cacheVersion, refBucketAt, view: baseView });
    return baseView;
  }

  function hydrateOneChunk(): boolean {
    if (!hydrating || closed || !db || !hydrateFirstStmt || !hydrateNextStmt) {
      hydrating = false;
      return false;
    }
    try {
      const iter: Iterable<unknown> = hydrateCursor
        ? hydrateNextStmt.iterate(hydrateCursor[0], hydrateCursor[1], hydrateCursor[2], chunkRows)
        : hydrateFirstStmt.iterate(chunkRows);
      let count = 0;
      for (const raw of iter) {
        count++;
        hydrateCursor = raw as HydrateRow;
        const [symbol, venue, at, varAnn, extAnn, diffAnn] = hydrateCursor;
        // LIMIT 必须约束实际扫描的行数。按主键分页时在 SQL 过滤时间会让过期大段越过批次上限。
        if (at < hydrateCutoff || at > bootMaxBucketAt! || !validSample(at, varAnn, extAnn, diffAnn)) continue;
        if (symbol !== hydrateLastSym || venue !== hydrateLastVen || !hydrateLastCompact) {
          hydrateLastSym = symbol;
          hydrateLastVen = venue;
          const key = pairId(hydrateLastSym, hydrateLastVen);
          let existing = compactByPair.get(key);
          if (!existing) {
            existing = new CompactSeries();
            compactByPair.set(key, existing);
          }
          hydrateLastCompact = existing;
        }
        if (at <= hydrateLastCompact.lastAt()) continue;
        hydrateLastCompact.push(at, varAnn, extAnn, diffAnn);
        bucketCounts.set(at, (bucketCounts.get(at) ?? 0) + 1);
        if (oldestBucketAt === null || at < oldestBucketAt) oldestBucketAt = at;
        if (latestBucketAt === null || at > latestBucketAt) latestBucketAt = at;
      }
      if (count < chunkRows) {
        // 过期清理前恢复自动检查点，避免积压删除的 WAL 留到下一桶提交时集中回写。
        if (asyncHydrate) db.exec('PRAGMA wal_autocheckpoint=1000');
        mergeNewBuckets();
        resetHydration();
        fullByPair.clear();
        recomputeBounds();
        cacheVersion++;
        statsCache.clear();
        return false;
      }
      return true;
    } catch (error) {
      dropDb('Var 历史资金费恢复失败，已降级为内存记录', error);
      return false;
    }
  }

  function schedulePrewarm(): void {
    if (closed || prewarmTimer !== undefined || compactByPair.size === 0) return;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = undefined;
      if (closed || hydrating || compactByPair.size === 0) return;
      computeWindowStats('24h', now());
    }, 0);
    prewarmTimer.unref?.();
  }

  async function hydrateInBatches(): Promise<void> {
    while (hydrating) {
      try {
        await delay(0, undefined, { signal: maintenanceAbort.signal });
      } catch (error) {
        if (!maintenanceAbort.signal.aborted) dropDb('Var 历史资金费恢复失败，已降级为内存记录', error);
        return;
      }
      if (!hydrateOneChunk()) break;
    }
    if (!closed && persisted) schedulePrewarm();
  }

  function runPassiveCheckpoint(conn: DatabaseSync): void {
    try {
      const row = conn.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
        try { conn.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
        finally { conn.exec('PRAGMA busy_timeout = 2000;'); }
      }
    } catch { /* best effort */ }
  }

  let checkpointTimer: ReturnType<typeof setInterval> | undefined;
  const stopCheckpointTimer = () => {
    if (checkpointTimer !== undefined) {
      clearInterval(checkpointTimer);
      checkpointTimer = undefined;
    }
  };

  async function pruneInBatches(checkpoint: boolean): Promise<void> {
    pruning = true;
    const limit = Math.min(chunkRows, PRUNE_CHUNK_ROWS);
    let deletedAny = false;
    try {
      // 先让等待统计的请求拿到完整索引。积压数据的删除不占用预热的 IPC 时间预算。
      if (hydrating) await hydration;
      for (;;) {
        await delay(0, undefined, { signal: maintenanceAbort.signal });
        if (closed || !db || !pruneStmt) return;
        // 每批按最新截止时间取最早的过期桶，允许同一桶跨批次，无 OFFSET 跳行。
        const changes = Number(pruneStmt.run(pruneBefore, limit).changes);
        if (changes > 0) deletedAny = true;
        if (changes < limit) break;
      }
      // 多批过期清理结束后通过非阻塞 PASSIVE（及无并发占锁时的 0ms TRUNCATE）回写 WAL，避免数 MB WAL 滞留磁盘。
      if ((checkpoint || deletedAny) && !closed && db) {
        await delay(0, undefined, { signal: maintenanceAbort.signal });
        if (!closed && db) runPassiveCheckpoint(db);
      }
    } catch (error) {
      if (!maintenanceAbort.signal.aborted) {
        log(`Var 历史资金费过期清理失败：${error instanceof Error ? error.message : String(error)}`);
      }
    } finally {
      pruning = false;
    }
  }

  function ensureDb(loadExisting: boolean): boolean {
    if (closed || !dbPath || openFailed) return false;
    if (db) return true;
    let opened: DatabaseSync | null = null;
    try {
      opened = new DatabaseSync(dbPath);
      opened.exec(SCHEMA_SQL);
      stopCheckpointTimer();
      checkpointTimer = setInterval(() => {
        if (!closed && db && !hydrating && !pruning) runPassiveCheckpoint(db);
      }, 10 * 60_000);
      checkpointTimer.unref?.();
      const maxRow = opened.prepare('SELECT MAX(bucket_at) AS max_bucket FROM pair_funding_samples').get() as { max_bucket: number | null } | undefined;
      const existingMax = optFinite(maxRow?.max_bucket);
      if (existingMax !== null) {
        bootMaxBucketAt = bootMaxBucketAt === null ? existingMax : Math.max(bootMaxBucketAt, existingMax);
      }

      insertStmt = opened.prepare(`
        INSERT OR IGNORE INTO pair_funding_samples (
          symbol, venue, bucket_at, var_ann, ext_ann, diff_ann,
          var_spread_base_bps, var_spread_1k_bps, var_spread_100k_bps,
          ext_spread_bps, ext_taker_bps
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      readPairStmt = opened.prepare(`
        SELECT bucket_at, var_ann, ext_ann, diff_ann,
               var_spread_base_bps, var_spread_1k_bps, var_spread_100k_bps,
               ext_spread_bps, ext_taker_bps
        FROM pair_funding_samples
        WHERE symbol = ? AND venue = ? AND bucket_at >= ? AND bucket_at <= ?
        ORDER BY bucket_at ASC
      `);
      // WITHOUT ROWID 表按联合主键删除，子查询由时间覆盖索引限量取键，避免反复全表扫描。
      pruneStmt = opened.prepare(asyncHydrate ? `
        DELETE FROM pair_funding_samples WHERE (symbol, venue, bucket_at) IN (
          SELECT symbol, venue, bucket_at FROM pair_funding_samples INDEXED BY idx_pair_funding_bucket
          WHERE bucket_at < ? ORDER BY bucket_at LIMIT ?
        )
      ` : 'DELETE FROM pair_funding_samples WHERE bucket_at < ?');
      hydrateFirstStmt = opened.prepare(`
        SELECT ${HYDRATE_COLUMNS}
        FROM pair_funding_samples
        ORDER BY symbol ASC, venue ASC, bucket_at ASC
        LIMIT ?
      `);
      hydrateNextStmt = opened.prepare(`
        SELECT ${HYDRATE_COLUMNS}
        FROM pair_funding_samples
        WHERE (symbol, venue, bucket_at) > (?, ?, ?)
        ORDER BY symbol ASC, venue ASC, bucket_at ASC
        LIMIT ?
      `);

      hydrateFirstStmt.setReturnArrays(true);
      hydrateNextStmt.setReturnArrays(true);
      db = opened;
      persisted = true;
      dbError = null;
      cacheVersion++;
      statsCache.clear();

      if (loadExisting && existingMax !== null) {
        // 内存仅加载最大查询窗口（7 天），磁盘仍保留 8 天以减少重启恢复耗时与堆占用。
        const cutoff = bucketFloor(Math.max(now(), existingMax)) - FUNDING_WINDOW_RULES['7d'].ms;
        const minRow = opened.prepare('SELECT MIN(bucket_at) AS min_bucket FROM pair_funding_samples WHERE bucket_at >= ?').get(cutoff) as { min_bucket: number | null } | undefined;
        const existingMin = optFinite(minRow?.min_bucket);
        if (existingMin !== null) {
          oldestBucketAt = existingMin;
          latestBucketAt = existingMax;
          hydrateCutoff = cutoff;
          hydrateCursor = null;
          hydrateLastSym = '';
          hydrateLastVen = '';
          hydrateLastCompact = null;
          hydrating = true;
          if (asyncHydrate) {
            // 启动时首个整批行情可能改写上千页，提交时的自动检查点也会卡住共享行情线程。
            opened.exec('PRAGMA wal_autocheckpoint=0');
            hydration = hydrateInBatches();
          } else {
            while (hydrateOneChunk()) { /* 同步调用方在构造期完成恢复。 */ }
          }
        }
      }
      return db !== null;
    } catch (error) {
      if (opened && db !== opened) {
        try { opened.close(); } catch { /* ignore */ }
      }
      dropDb('Var 历史资金费库不可用，已降级为内存记录', error);
      return false;
    }
  }

  // 启动时仅当磁盘上已有历史库才立即打开恢复（L214），无库则延后至首条样本到达再建库。
  if (dbPath && existsSync(dbPath)) {
    ensureDb(true);
  }

  return {
    record(samples: readonly FundingBucketSample[], at: number): number {
      if (closed || !Number.isFinite(at) || at <= 0 || samples.length === 0) return 0;
      const bucketAt = bucketFloor(at);
      if (bootMaxBucketAt !== null && bucketAt <= bootMaxBucketAt) return 0;
      if (runMaxBucketAt !== null && bucketAt < runMaxBucketAt) return 0;

      // 准备本桶待写入的新增 (symbol, venue) 行（同桶已写入的对不再覆写）。
      const seen = new Set<string>();
      const pending: { key: string; symbol: string; venue: string; point: FundingHistoryPoint }[] = [];
      for (const s of samples) {
        if (!s.symbol || !s.venue || !Number.isFinite(s.varAnn) || !Number.isFinite(s.extAnn)) continue;
        const symbol = s.symbol.trim().toUpperCase();
        const venue = s.venue.trim().toLowerCase();
        if (!symbol || !venue) continue;
        const key = pairId(symbol, venue);
        if (seen.has(key)) continue;
        seen.add(key);
        const lastAt = hydrating ? fullByPair.get(key)?.at(-1)?.at : compactByPair.get(key)?.lastAt();
        if (lastAt !== undefined && bucketAt <= lastAt) continue;
        const varAnn = round6(s.varAnn);
        const extAnn = round6(s.extAnn);
        const diffAnn = round6(extAnn - varAnn);
        pending.push({
          key,
          symbol,
          venue,
          point: {
            at: bucketAt,
            varAnn,
            extAnn,
            diffAnn,
            varSpreadBaseBps: optFinite(s.varSpreadBaseBps),
            varSpread1kBps: optFinite(s.varSpread1kBps),
            varSpread100kBps: optFinite(s.varSpread100kBps),
            extSpreadBps: optFinite(s.extSpreadBps),
            extTakerFeeBps: optFinite(s.extTakerFeeBps),
          },
        });
      }
      if (pending.length === 0) return 0;

      if (dbPath && !db && !openFailed) {
        ensureDb(true);
        // 若首次打开时库内意外已有更新的桶（防御性复查 L214），跳过本次写入。
        if (bootMaxBucketAt !== null && bucketAt <= bootMaxBucketAt) return 0;
      }

      const pruneDue = lastPruneAt === 0 || bucketAt - lastPruneAt >= FUNDING_PRUNE_INTERVAL_MS;
      let wroteToDb = false;
      if (db && insertStmt) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try {
            for (const row of pending) {
              const p = row.point;
              insertStmt.run(
                row.symbol,
                row.venue,
                p.at,
                p.varAnn,
                p.extAnn,
                p.diffAnn,
                p.varSpreadBaseBps,
                p.varSpread1kBps,
                p.varSpread100kBps,
                p.extSpreadBps,
                p.extTakerFeeBps,
              );
            }
            db.exec('COMMIT');
            wroteToDb = true;
          } catch (inner) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw inner;
          }
        } catch (error) {
          dropDb('Var 历史资金费写入失败，已降级为内存记录', error);
        }
      }

      let written = 0;
      const keepFull = !wroteToDb;
      for (const row of pending) {
        if (hydrating) {
          rememberFullPoint(row.key, row.point);
          latestBucketAt = bucketAt;
          written++;
        } else if (addMemoryPoint(row.key, row.point, keepFull)) written++;
      }
      if (written > 0) {
        runMaxBucketAt = bucketAt;
        cacheVersion++;
      }

      // 每小时清理一次 8 天前过期桶，并对 WAL 做轻度 checkpoint。
      if (pruneDue) {
        const cutoff = bucketAt - FUNDING_HISTORY_RETENTION_MS;
        if (!hydrating && pruneMemory(cutoff)) cacheVersion++;
        if (db && pruneStmt && asyncHydrate) {
          pruneBefore = cutoff;
          if (!pruning) void pruneInBatches(lastPruneAt !== 0 && !hydrating);
        } else if (db && pruneStmt) {
          try {
            pruneStmt.run(cutoff);
            db.exec('PRAGMA wal_checkpoint(PASSIVE)');
          } catch (error) {
            log(`Var 历史资金费过期清理失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        lastPruneAt = bucketAt;
      }

      return written;
    },

    meta(): FundingHistoryMeta {
      return {
        enabled: true,
        persisted,
        stepMinutes: FUNDING_HISTORY_STEP_MINUTES,
        retentionDays: FUNDING_HISTORY_RETENTION_DAYS,
        pairCount: compactByPair.size,
        bucketCount: bucketCounts.size,
        oldestAt: oldestBucketAt,
        latestAt: latestBucketAt,
        error: dbError,
      };
    },

    stats(window, currentNow, filter) {
      function read(): VarScreenerFundingStatsView {
        if (closed) throw new Error('Var 历史资金费库已关闭');
        const baseView = computeWindowStats(window, currentNow ?? now());
        const venueFilter = filter?.venue ? filter.venue.trim().toLowerCase() : undefined;
        const sufficientOnly = filter?.sufficientOnly === true;
        if (!venueFilter && !sufficientOnly) return baseView;
        return {
          ...baseView,
          pairs: baseView.pairs.filter(p =>
            (!venueFilter || p.venue === venueFilter) && (!sufficientOnly || p.sufficient),
          ),
        };
      }
      return hydrating && hydration ? hydration.then(read) : read();
    },

    history(symbol: string, venue: string, hours: FundingHistoryHours, currentNow: number): VarScreenerHistoryView {
      const sym = symbol.trim().toUpperCase();
      const ven = venue.trim().toLowerCase();
      const window = windowForHours(hours);
      const rule = FUNDING_WINDOW_RULES[window];
      const refBucketAt = bucketFloor(currentNow);
      const cutoff = refBucketAt - rule.ms;

      let points: FundingHistoryPoint[] = [];
      let readFromDb = false;
      if (db && readPairStmt) {
        try {
          const rows = readPairStmt.all(sym, ven, cutoff, refBucketAt) as {
            bucket_at: number;
            var_ann: number;
            ext_ann: number;
            diff_ann: number;
            var_spread_base_bps: number | null;
            var_spread_1k_bps: number | null;
            var_spread_100k_bps: number | null;
            ext_spread_bps: number | null;
            ext_taker_bps: number | null;
          }[];
          points = rows.filter(row => validSample(row.bucket_at, row.var_ann, row.ext_ann, row.diff_ann)).map(row => ({
            at: row.bucket_at,
            varAnn: row.var_ann,
            extAnn: row.ext_ann,
            diffAnn: row.diff_ann,
            varSpreadBaseBps: optFinite(row.var_spread_base_bps),
            varSpread1kBps: optFinite(row.var_spread_1k_bps),
            varSpread100kBps: optFinite(row.var_spread_100k_bps),
            extSpreadBps: optFinite(row.ext_spread_bps),
            extTakerFeeBps: optFinite(row.ext_taker_bps),
          }));
          readFromDb = true;
        } catch (error) {
          dropDb('Var 历史资金费读取失败，已回退内存数据', error);
        }
      }

      if (!readFromDb) {
        // 始终以 compactByPair 为完整时间轴，按桶合并降级后写入的 fullByPair 点差/费率，防止运行中降级丢弃降级前历史桶。
        const key = pairId(sym, ven);
        const compact = compactByPair.get(key);
        const full = fullByPair.get(key);
        const fullByAt = full && full.length > 0 ? new Map<number, FundingHistoryPoint>(full.map(p => [p.at, p])) : null;
        points = [];
        if (compact) {
          for (let i = 0; i < compact.length; i++) {
            const at = compact.at(i);
            if (at < cutoff || at > refBucketAt) continue;
            points.push(fullByAt?.get(at) ?? {
              at,
              varAnn: compact.rate(i, 1),
              extAnn: compact.rate(i, 2),
              diffAnn: compact.rate(i, 3),
              varSpreadBaseBps: null,
              varSpread1kBps: null,
              varSpread100kBps: null,
              extSpreadBps: null,
              extTakerFeeBps: null,
            });
          }
        }
      }

      const stats = computeFundingStability(points, window, sym, ven);
      const generatedAt = points.length > 0 ? points[points.length - 1]!.at : latestBucketAt;
      return {
        symbol: sym,
        venue: ven,
        hours,
        generatedAt,
        persisted,
        stepMinutes: FUNDING_HISTORY_STEP_MINUTES,
        minSamples: rule.minSamples,
        minSpanHours: rule.minSpanHours,
        error: dbError,
        stats,
        points,
      };
    },

    close(): void {
      closed = true;
      stopCheckpointTimer();
      stopMaintenance();
      if (db) {
        try { db.close(); } catch { /* ignore */ }
        db = null;
      }
      insertStmt = null;
      readPairStmt = null;
      pruneStmt = null;
      hydrateFirstStmt = null;
      hydrateNextStmt = null;
      statsCache.clear();
    },
  };
}
