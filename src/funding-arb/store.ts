// 跨所资金费套利监控（fundingArb）独立持久化存储（funding-arb.sqlite，docs/funding-arb.md 第 5 节）。
// 1) 按单腿 (asset_key, venue, bucket_at) 落盘 15 分钟桶并保留 8 天，内存仅维护最近 7 天紧凑索引；
// 2) 严格遵循 L214 重启单调续录：记录 bootMaxBucketAt、键集分页异步恢复、INSERT OR IGNORE 不覆写旧桶；
// 3) 建库或读写异常自动降级为只读内存模式，清空半截恢复前缀，写操作抛出 storage_unavailable 而不崩溃进程。
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { hasLegBlocks, hydrateBlocks, LEG_BLOCK_FIELDS, LEG_ROW_SCHEMA, legBlocks, legFloor } from './sample-blocks.ts';
import { FundingSeries } from '../core/compact-history.ts';
import { midBasisBps, type FundingArbBasisHistory } from './basis.ts';
import { createTracker, emptyTrackingReport, type TrackingTarget } from './tracking-archive.ts';
import {
  legIdentity, trackingDetail,
  type FundingArbTrackingDetail, type FundingArbTrackingReport, type TrackingDepth, type TrackingRecords,
} from './tracking.ts';
import {
  FUNDING_ARB_MAX_WATCHLIST,
  FUNDING_ARB_RETENTION_DAYS,
  FUNDING_ARB_RETENTION_MS,
  FUNDING_ARB_STEP_MINUTES,
  FUNDING_ARB_STEP_MS,
  FUNDING_ARB_VENUE_COUNT,
  FUNDING_ARB_VENUE_IDS,
  FUNDING_ARB_WINDOW_RULES,
  computePairStabilityFromArrays,
  computePairStabilityFromGrid,
  fundingArbBucketFloor,
  invertPairStability,
  isFundingArbVenueId,
  parseAssetKey,
  round6,
  venueIndexOf,
  watchRuleKeys,
  watchRuleScope,
  windowForHours,
  type FundingArbHistoryMeta,
  type FundingArbHistoryPoint,
  type FundingArbHours,
  type FundingArbMarketSnapshot,
  type FundingArbOpportunityRow,
  type FundingArbPairStability,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type FundingArbWindow,
  type WatchlistPairRecord,
} from './types.ts';

export const FUNDING_ARB_DB_FILE = 'funding-arb.sqlite';
export const FUNDING_ARB_PRUNE_INTERVAL_MS = 60 * 60_000;
const DEFAULT_HYDRATE_CHUNK_ROWS = 15_000;

export interface LegBucketSample {
  assetKey: string;
  venue: FundingArbVenueId;
  identity?: string;
  bid?: number | null;
  ask?: number | null;
  bidAskAt?: number | null;
  closed?: boolean;
  annRate: number;
  rate: number | null;
  intervalH: number | null;
  spreadBps: number | null;
  spread1kBps: number | null;
  spread100kBps: number | null;
  takerFeeBps: number | null;
}

export interface SaveWatchlistPairInput {
  id?: string;
  assetKey: string;
  longVenue: FundingArbVenueId;
  shortVenue: FundingArbVenueId;
  note?: string;
  alertEnabled?: boolean;
  minGapAnnPct?: number | null;
  openSpreadTargetBps?: number | null;
  closeSpreadTargetBps?: number | null;
}

export interface StoredAlertConfigRow {
  revision: number;
  configJson: string | null;
  updatedAt: number;
}

export interface StoredAlertRuleState {
  ruleKey: string;
  armed: boolean;
  lastTriggeredAt: number | null;
  lastValue: number | null;
  meta: string | null;
  updatedAt: number;
  /** 自选规则绑定的不可变组合作用域，换腿或合约换代时拒绝沿用旧状态。 */
  scope?: string | null;
  /** 单调递増的触发期次：每次确认解除武装或单规则阈值重置后 +1，用于构造跨库幂等事件键。 */
  episode?: number;
}

export interface StoredAlertHistoryRow {
  id: number;
  at: number;
  kind: string;
  assetKey: string;
  symbol: string;
  longVenue: string;
  shortVenue: string;
  severity: 'critical' | 'warning' | 'opportunity' | 'info';
  message: string;
  delivered: 'sent' | 'no_robot' | 'failed';
}

export interface FundingArbStoreOptions {
  dir?: string;
  now?: () => number;
  log?: (line: string) => void;
  asyncHydrate?: boolean | 'cooperative';
  hydrateChunkRows?: number;
}

const SCHEMA_SQL = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA busy_timeout=2000;
PRAGMA cache_size=-2048;
PRAGMA journal_size_limit=8388608;
PRAGMA temp_store=FILE;

CREATE TABLE IF NOT EXISTS funding_contracts (
  id INTEGER PRIMARY KEY,
  identity TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS watchlist_pairs (
  id TEXT PRIMARY KEY,
  asset_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  category TEXT NOT NULL,
  long_venue TEXT NOT NULL,
  short_venue TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  alert_enabled INTEGER NOT NULL DEFAULT 1,
  min_gap_ann_pct REAL,
  open_spread_target_bps REAL,
  close_spread_target_bps REAL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (asset_key, long_venue, short_venue)
);

CREATE TABLE IF NOT EXISTS alert_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_state (
  rule_key TEXT PRIMARY KEY,
  armed INTEGER NOT NULL DEFAULT 1,
  last_triggered_at INTEGER,
  last_value REAL,
  meta TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  asset_key TEXT NOT NULL,
  symbol TEXT NOT NULL,
  long_venue TEXT NOT NULL,
  short_venue TEXT NOT NULL,
  severity TEXT NOT NULL,
  message TEXT NOT NULL,
  delivered TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_funding_arb_alert_history_at ON alert_history(at DESC, id DESC);
`;

const optFinite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// 旧表只增可空列，旧版本仍可读写。旧桶无合约身份，只在未指定身份的旧读取中可见。
function migrate(opened: DatabaseSync, packed: boolean): void {
  const add = (table: string, columns: Record<string, string>) => {
    const names = new Set(opened.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    for (const [column, type] of Object.entries(columns)) {
      if (!names.has(column)) opened.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  };
  if (!packed) add('leg_funding_samples', {
    contract_id: 'INTEGER', observed_at: 'INTEGER', bid: 'REAL', ask: 'REAL', book_at: 'INTEGER',
  });
  add('watchlist_pairs', { long_identity: 'TEXT', short_identity: 'TEXT', alert_epoch: 'INTEGER' });
  add('alert_state', { scope: 'TEXT', episode: 'INTEGER' });
}

// 恢复批次按固定列序取数组，省去每行的列名对象和单独的三列游标。
const HYDRATE_COLUMNS = 'asset_key, venue, bucket_at, ann_rate, contract_id, observed_at, bid, ask, book_at';
type HydrateRow = [
  assetKey: string, venue: string, at: number, annRate: number, contractId: number | null,
  observedAt: number | null, bid: number | null, ask: number | null, bookAt: number | null,
];

// 来源时间相对观测允许 -60s 到 +5s，编码为 1..65001，0 表示无有效盘口。
export const BOOK_TIME_BIAS = 60_001;

export interface FundingArbLegBookBuffers {
  readonly mid: Float64Array;
  readonly observedOffset: Uint32Array;
  readonly bookOffset: Uint16Array;
}

export interface FundingArbLegSeriesView {
  readonly identity: string | null;
  readonly length: number;
  at(index: number): number;
  rate(index: number): number;
  lastAt(): number;
  lowerBound(targetAt: number): number;
  upperBound(targetAt: number): number;
  readonly books: FundingArbLegBookBuffers | null;
}

function bookBuffers(capacity: number) {
  return {
    mid: new Float64Array(capacity),
    observedOffset: new Uint32Array(capacity),
    bookOffset: new Uint16Array(capacity),
  };
}

/** 单腿费率索引。有盘口的序列额外保存每点 14 字节的中价和时间。 */
class CompactLegSeries extends FundingSeries {
  identity: string | null = null;
  observedIdentity: string | null = null;
  books: ReturnType<typeof bookBuffers> | null = null;

  constructor() {
    super(2, FUNDING_ARB_STEP_MS, FUNDING_ARB_WINDOW_RULES['7d'].ms, FUNDING_ARB_PRUNE_INTERVAL_MS);
  }

  push(bucketAt: number, annRate: number, observedAt: number | null,
    bid: number | null, ask: number | null, bookAt: number | null): void {
    const index = this.length;
    this.append(bucketAt, annRate);
    if (this.books && this.books.mid.length < this.capacity) {
      const books = bookBuffers(this.capacity);
      books.mid.set(this.books.mid);
      books.observedOffset.set(this.books.observedOffset);
      books.bookOffset.set(this.books.bookOffset);
      this.books = books;
    }
    // 实时与恢复走同一校验。换约、裁剪后可能复用旧下标，无效盘口必须清零。
    if (observedAt !== null && Number.isSafeInteger(observedAt) && observedAt >= bucketAt && observedAt < bucketAt + FUNDING_ARB_STEP_MS
      && bookAt !== null && Number.isSafeInteger(bookAt) && bookAt > 0 && bookAt >= observedAt - 60_000 && bookAt <= observedAt + 5_000
      && bid !== null && ask !== null && bid > 0 && ask >= bid && Number.isFinite(bid + ask)) {
      const books = this.books ??= bookBuffers(this.capacity);
      books.mid[index] = (bid + ask) / 2;
      books.observedOffset[index] = observedAt - bucketAt;
      books.bookOffset[index] = bookAt - observedAt + BOOK_TIME_BIAS;
    } else if (this.books) {
      this.books.bookOffset[index] = 0;
    }
  }

  override dropPrefix(drop: number): void {
    if (this.books && drop > 0 && drop < this.length) {
      this.books.mid.copyWithin(0, drop, this.length);
      this.books.observedOffset.copyWithin(0, drop, this.length);
      this.books.bookOffset.copyWithin(0, drop, this.length);
    }
    super.dropPrefix(drop);
  }
}

export interface FundingArbStore {
  isAvailable(): boolean;
  storageError(): string | null;
  revision(): number;
  hasAsset(assetKey: string): boolean;
  meta(): FundingArbHistoryMeta;
  whenHydrated(): Promise<void>;
  requireHydrated(): void;
  recordBuckets(samples: readonly LegBucketSample[], at: number): number;
  /** 零拷贝只读访问当前合约连续同代次的 7 天单腿 15m 费率与盘口中价序列（零 SQLite 读写、零数组复制）。 */
  legSeries(assetKey: string, venue: FundingArbVenueId, expectedIdentity?: string | null): FundingArbLegSeriesView | null;
  pairBasis(long: FundingArbVenueLeg, short: FundingArbVenueLeg, window: FundingArbWindow, now: number): FundingArbBasisHistory;
  pairStability(
    assetKey: string,
    longVenue: FundingArbVenueId,
    shortVenue: FundingArbVenueId,
    window: FundingArbWindow,
    currentNow: number,
  ): FundingArbPairStability | null;
  pairHistory(
    assetKey: string,
    longVenue: FundingArbVenueId,
    shortVenue: FundingArbVenueId,
    hours: FundingArbHours,
    currentNow: number,
  ): { points: FundingArbHistoryPoint[]; stability: FundingArbPairStability | null };
  listWatchlist(): WatchlistPairRecord[];
  bindWatchlist(snapshot: FundingArbMarketSnapshot): void;
  saveWatchlist(input: SaveWatchlistPairInput, now: number, snapshot?: FundingArbMarketSnapshot): WatchlistPairRecord;
  deleteWatchlist(id: string): boolean;
  track(snapshot: FundingArbMarketSnapshot, rows: () => readonly FundingArbOpportunityRow[],
    records: TrackingRecords, depth?: TrackingDepth, signal?: AbortSignal): Promise<void>;
  trackingReport(): FundingArbTrackingReport;
  trackingTargets(ts: number): TrackingTarget[];
  trackingDetail(long: FundingArbVenueLeg, short: FundingArbVenueLeg, hours: FundingArbHours,
    ts: number, records: TrackingRecords, amountUsd?: number): FundingArbTrackingDetail;
  getAlertConfigRow(): StoredAlertConfigRow;
  saveAlertConfigRow(configJson: string, expectedRevision: number, now: number): StoredAlertConfigRow;
  getAlertStates(): Map<string, StoredAlertRuleState>;
  upsertAlertState(state: StoredAlertRuleState): void;
  /** 在单事务内原子落盘本轮告警状态与历史记录（状态先于历史）。 */
  commitAlertEvaluation(
    states: readonly StoredAlertRuleState[],
    historyEntries: readonly Omit<StoredAlertHistoryRow, 'id'>[],
    keepLimit: number,
  ): void;
  /** 删除给定规则键的告警状态，返回实际删除的条数。 */
  deleteAlertStates(ruleKeys: readonly string[]): number;
  appendAlertHistory(entry: Omit<StoredAlertHistoryRow, 'id'>, keepLimit: number): StoredAlertHistoryRow | null;
  listAlertHistory(limit: number): StoredAlertHistoryRow[];
  close(): void;
}

function rowToWatchlist(row: Record<string, unknown>): WatchlistPairRecord | null {
  const assetKey = typeof row.asset_key === 'string' ? row.asset_key : '';
  const parsed = parseAssetKey(assetKey);
  if (!parsed || !isFundingArbVenueId(row.long_venue) || !isFundingArbVenueId(row.short_venue)) return null;
  return {
    id: String(row.id),
    assetKey: parsed.assetKey,
    symbol: parsed.symbol,
    category: parsed.category,
    longVenue: row.long_venue,
    shortVenue: row.short_venue,
    longIdentity: typeof row.long_identity === 'string' ? row.long_identity : null,
    shortIdentity: typeof row.short_identity === 'string' ? row.short_identity : null,
    alertEpoch: optFinite(row.alert_epoch) ?? 1,
    note: typeof row.note === 'string' ? row.note : '',
    alertEnabled: Number(row.alert_enabled) !== 0,
    minGapAnnPct: optFinite(row.min_gap_ann_pct),
    openSpreadTargetBps: optFinite(row.open_spread_target_bps),
    closeSpreadTargetBps: optFinite(row.close_spread_target_bps),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function identityAt(snapshot: FundingArbMarketSnapshot | undefined, asset: string, venue: FundingArbVenueId) {
  const leg = snapshot?.byAsset.get(asset)?.find(item => item.venue === venue);
  return leg && leg.historyIdentity !== null ? legIdentity(leg) : null;
}

export function openFundingArbStore({
  dir,
  now = Date.now,
  log = line => process.stderr.write(`${line}\n`),
  asyncHydrate = false,
  hydrateChunkRows,
}: FundingArbStoreOptions = {}): FundingArbStore {
  const dbPath = dir ? join(dir, FUNDING_ARB_DB_FILE) : null;
  const chunkRows = Math.max(1, Math.floor(hydrateChunkRows ?? (asyncHydrate === 'cooperative' ? 2048 : DEFAULT_HYDRATE_CHUNK_ROWS)));

  let db: DatabaseSync | null = null;
  let tracker: ReturnType<typeof createTracker> | null = null;
  let currentSnapshot: FundingArbMarketSnapshot | undefined;
  const currentIdentities = new Map<string, string | null>();
  const contracts = new Map<string, number>();
  const identities = new Map<number, string>();
  let blocks: ReturnType<typeof legBlocks> | null = null;
  let sealTimer: ReturnType<typeof setInterval> | undefined;
  let insertSampleStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let pruneSamplesStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let hydrateFirstStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let hydrateNextStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let persisted = false;
  let openFailed = false;
  let dbError: string | null = null;
  let closed = false;

  // L214 键集分页异步恢复状态
  let hydrating = false;
  let hydrateCutoff = 0;
  let hydrateCursor: HydrateRow | null = null;
  let hydrateLastAsset = '';
  let hydrateLastVenue = '';
  let hydrateLastSeries: CompactLegSeries | null = null;
  let hydration = Promise.resolve();

  // 内存 7 天单腿索引：assetKey -> venue -> CompactLegSeries
  const legsByAsset = new Map<string, Map<FundingArbVenueId, CompactLegSeries>>();
  const bucketCounts = new Map<number, number>();
  let legSeriesCount = 0;

  let bootMaxBucketAt: number | null = null;
  let runMaxBucketAt: number | null = null;
  let oldestBucketAt: number | null = null;
  let latestBucketAt: number | null = null;
  let lastPruneAt = 0;
  let cacheVersion = 0;
  let trackVersion = 0;

  interface AssetWindowMatrix {
    rates: Float64Array;
    masks: Uint32Array;
    rowIndexByVenue: Int8Array;
    isDenseRow: Uint8Array;
    offGridRow: Uint8Array;
    seriesByRow: CompactLegSeries[];
  }

  interface AssetWindowEntry {
    pairTable: Array<FundingArbPairStability | null | undefined>;
  }

  interface WindowStabilityCache {
    version: number;
    refBucketAt: number;
    mruNow: number;
    cutoff: number;
    gridLen: number;
    wordCount: number;
    byAsset: Map<string, AssetWindowEntry>;
    mruAssetKey: string;
    mruEntry: AssetWindowEntry | null;
    mruMatrix: AssetWindowMatrix | null;
  }

  // 每个窗口保存各资产的双向统计结果。逐币扫描只复用当前资产的密集矩阵。
  let winCache24h: WindowStabilityCache | null = null;
  let winCache3d: WindowStabilityCache | null = null;
  let winCache7d: WindowStabilityCache | null = null;
  const clearStabilityCache = () => {
    winCache24h = null;
    winCache3d = null;
    winCache7d = null;
  };

  // 内存缓存（在无 dir 或 DB 不可用时保证只读安全）
  let watchlistCache: WatchlistPairRecord[] = [];
  let alertConfigCache: StoredAlertConfigRow = { revision: 0, configJson: null, updatedAt: 0 };
  let alertStatesCache = new Map<string, StoredAlertRuleState>();
  let alertHistoryCache: StoredAlertHistoryRow[] = [];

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

  function getOrCreateSeries(assetKey: string, venue: FundingArbVenueId): CompactLegSeries {
    let byVenue = legsByAsset.get(assetKey);
    if (!byVenue) {
      byVenue = new Map();
      legsByAsset.set(assetKey, byVenue);
    }
    let series = byVenue.get(venue);
    if (!series) {
      series = new CompactLegSeries();
      byVenue.set(venue, series);
      legSeriesCount++;
    }
    return series;
  }

  function activeSeries(assetKey: string, venue: FundingArbVenueId) {
    const series = legsByAsset.get(assetKey)?.get(venue);
    if (!series || series.observedIdentity !== series.identity) return;
    if (currentSnapshot) {
      const key = assetKey + '\0' + venue;
      if (!currentIdentities.has(key)) currentIdentities.set(key, identityAt(currentSnapshot, assetKey, venue));
      if (!series.identity || currentIdentities.get(key) !== series.identity) return;
    }
    return series;
  }

  function changeContract(series: CompactLegSeries, identity: string | null) {
    series.observedIdentity = identity;
    if (series.identity === identity) return;
    // 同一场所换了代表合约，序列从新合约第一桶重新起算。重启恢复也遵循这个边界。
    for (let i = 0; i < series.length; i++) {
      const at = series.at(i);
      const left = (bucketCounts.get(at) ?? 1) - 1;
      if (left <= 0) bucketCounts.delete(at);
      else bucketCounts.set(at, left);
    }
    if (series.length) recomputeBounds();
    series.length = 0;
    series.identity = identity;
  }

  function pruneMemory(cutoff: number): boolean {
    let changed = false;
    for (const [assetKey, byVenue] of legsByAsset) {
      for (const [venue, series] of byVenue) {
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
        if (series.length === 0) {
          byVenue.delete(venue);
          legSeriesCount = Math.max(0, legSeriesCount - 1);
        }
      }
      if (byVenue.size === 0) legsByAsset.delete(assetKey);
    }
    if (changed) recomputeBounds();
    return changed;
  }

  function stopHydrate(): void {
    hydrating = false;
    hydrateCursor = null;
    hydrateLastAsset = '';
    hydrateLastVenue = '';
    hydrateLastSeries = null;
  }

  function dropDb(reason: string, error?: unknown): void {
    const droppedMidHydrate = hydrating;
    stopCheckpointTimer();
    blocks = null;
    stopHydrate();
    if (droppedMidHydrate) {
      // L214：异步恢复中途失败清空半截索引，防止后续统计与新桶建立在截断序列上。
      legsByAsset.clear();
      bucketCounts.clear();
      legSeriesCount = 0;
    }
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    insertSampleStmt = null;
    tracker = null;
    pruneSamplesStmt = null;
    hydrateFirstStmt = null;
    hydrateNextStmt = null;
    persisted = false;
    openFailed = true;
    dbError = reason;
    recomputeBounds();
    cacheVersion++;
    clearStabilityCache();
    log(`跨所资金费套利库降级为只读内存模式：${error instanceof Error ? error.message : reason}`);
  }

  function hydrateOneChunk(): boolean {
    if (!hydrating || closed || !db || !hydrateFirstStmt || !hydrateNextStmt) {
      hydrating = false;
      return false;
    }
    try {
      const source: Iterable<unknown> = hydrateCursor
        ? hydrateNextStmt.iterate(hydrateCursor[0], hydrateCursor[1], hydrateCursor[2], hydrateCutoff, chunkRows)
        : hydrateFirstStmt.iterate(hydrateCutoff, chunkRows);
      let count = 0;
      for (const raw of blocks ? hydrateBlocks(source, hydrateCutoff, chunkRows) : source) {
        count++;
        hydrateCursor = raw as HydrateRow;
        const [assetKey, venue, at, annRate, contractId, observedAt, bid, ask, bookAt] = hydrateCursor;
        if (!Number.isFinite(at) || !Number.isFinite(annRate) || !isFundingArbVenueId(venue)) {
          continue;
        }
        if (assetKey !== hydrateLastAsset || venue !== hydrateLastVenue || !hydrateLastSeries) {
          hydrateLastAsset = assetKey;
          hydrateLastVenue = venue;
          hydrateLastSeries = getOrCreateSeries(assetKey, venue);
        }
        if (at <= hydrateLastSeries.lastAt()) continue;
        changeContract(hydrateLastSeries, contractId === null ? null : (identities.get(contractId) ?? null));
        hydrateLastSeries.push(at, annRate, observedAt, bid, ask, bookAt);
        bucketCounts.set(at, (bucketCounts.get(at) ?? 0) + 1);
        if (oldestBucketAt === null || at < oldestBucketAt) oldestBucketAt = at;
        if (latestBucketAt === null || at > latestBucketAt) latestBucketAt = at;
      }
      if (count < chunkRows) {
        hydrating = false;
        hydrateCursor = null;
        hydrateLastAsset = '';
        hydrateLastVenue = '';
        hydrateLastSeries = null;
        recomputeBounds();
        cacheVersion++;
        clearStabilityCache();
        return false;
      }
      return true;
    } catch (error) {
      dropDb('跨所资金费历史恢复失败，已降级为内存模式', error);
      return false;
    }
  }

  function requireHydrated(): void {
    if (hydrating && asyncHydrate === 'cooperative') {
      throw new ContractError(503, 'history_warming', '资金费历史正在恢复，请稍后重试');
    }
    // 只有显式使用同步或兼容模式的独立存储调用方才会同步读完。
    while (hydrating && !closed) {
      if (!hydrateOneChunk()) break;
    }
  }

  async function hydrateInBatches(): Promise<void> {
    while (hydrating && !closed) {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!hydrating || closed || !hydrateOneChunk()) break;
    }
  }

  function loadMetadataFromDb(opened: DatabaseSync): void {
    const wlRows = opened.prepare(
      'SELECT * FROM watchlist_pairs ORDER BY created_at ASC, id ASC',
    ).all() as Record<string, unknown>[];
    watchlistCache = wlRows.map(rowToWatchlist).filter((r): r is WatchlistPairRecord => r !== null);

    const cfgRow = opened.prepare('SELECT revision, config_json, updated_at FROM alert_config WHERE id = 1').get() as
      | { revision: number; config_json: string; updated_at: number }
      | undefined;
    alertConfigCache = cfgRow
      ? { revision: Number(cfgRow.revision) || 0, configJson: cfgRow.config_json, updatedAt: Number(cfgRow.updated_at) || 0 }
      : { revision: 0, configJson: null, updatedAt: 0 };

    const stRows = opened.prepare('SELECT rule_key, armed, last_triggered_at, last_value, meta, updated_at, scope, episode FROM alert_state').all() as {
      rule_key: string;
      armed: number;
      last_triggered_at: number | null;
      last_value: number | null;
      meta: string | null;
      updated_at: number;
      scope: string | null;
      episode: number | null;
    }[];
    alertStatesCache = new Map();
    for (const r of stRows) {
      alertStatesCache.set(r.rule_key, {
        ruleKey: r.rule_key,
        armed: Number(r.armed) !== 0,
        lastTriggeredAt: optFinite(r.last_triggered_at),
        lastValue: optFinite(r.last_value),
        meta: typeof r.meta === 'string' ? r.meta : null,
        updatedAt: Number(r.updated_at) || 0,
        scope: typeof r.scope === 'string' ? r.scope : null,
        episode: optFinite(r.episode) ?? 0,
      });
    }

    const histRows = opened.prepare(
      'SELECT id, at, kind, asset_key, symbol, long_venue, short_venue, severity, message, delivered FROM alert_history ORDER BY at DESC, id DESC LIMIT 100',
    ).all() as {
      id: number;
      at: number;
      kind: string;
      asset_key: string;
      symbol: string;
      long_venue: string;
      short_venue: string;
      severity: StoredAlertHistoryRow['severity'];
      message: string;
      delivered: StoredAlertHistoryRow['delivered'];
    }[];
    alertHistoryCache = histRows.map(r => ({
      id: Number(r.id),
      at: Number(r.at),
      kind: r.kind,
      assetKey: r.asset_key,
      symbol: r.symbol,
      longVenue: r.long_venue,
      shortVenue: r.short_venue,
      severity: r.severity,
      message: r.message,
      delivered: r.delivered,
    }));
  }

  let checkpointTimer: ReturnType<typeof setInterval> | undefined;
  const stopCheckpointTimer = () => {
    if (sealTimer !== undefined) { clearInterval(sealTimer); sealTimer = undefined; }
    if (checkpointTimer !== undefined) {
      clearInterval(checkpointTimer);
      checkpointTimer = undefined;
    }
  };

  function ensureDb(loadExisting: boolean): boolean {
    if (closed || openFailed) return false;
    if (db) return true;
    let opened: DatabaseSync | null = null;
    try {
      opened = new DatabaseSync(dbPath ?? ':memory:');
      opened.exec(SCHEMA_SQL);
      if (dbPath) {
        stopCheckpointTimer();
        checkpointTimer = setInterval(() => {
          if (closed || !db || hydrating) return;
          try {
            const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy?: number; log?: number; checkpointed?: number } | undefined;
            if (row && Number(row.busy) === 0 && Number(row.log) > 0 && Number(row.checkpointed) === Number(row.log)) {
              try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
              finally { db.exec('PRAGMA busy_timeout = 2000;'); }
            }
          } catch { /* best effort */ }
        }, 10 * 60_000);
        checkpointTimer.unref?.();
      }
      const packed = hasLegBlocks(opened);
      if (!packed) opened.exec(LEG_ROW_SCHEMA.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')
        .replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS '));
      migrate(opened, packed);
      if (packed) {
        blocks = legBlocks(opened);
        sealTimer = setInterval(() => {
          if (closed || hydrating || !blocks) return;
          try { blocks.seal(); }
          catch (error) { dropDb('跨所资金费历史封存失败', error); }
        }, 2000);
        sealTimer.unref();
      }
      const timeColumn = packed ? 'last_at' : 'bucket_at';
      const cursorColumn = packed ? 'first_at' : 'bucket_at';
      const fields = packed ? LEG_BLOCK_FIELDS : HYDRATE_COLUMNS;
      for (const row of opened.prepare('SELECT id, identity FROM funding_contracts').iterate()) {
        contracts.set(String(row.identity), Number(row.id));
        identities.set(Number(row.id), String(row.identity));
      }
      tracker = createTracker(opened, now, () => closed || openFailed);
      const maxRow = opened.prepare(`SELECT MAX(${timeColumn}) AS max_bucket FROM leg_funding_samples`).get() as
        | { max_bucket: number | null }
        | undefined;
      const existingMax = optFinite(maxRow?.max_bucket);
      if (existingMax !== null) {
        bootMaxBucketAt = bootMaxBucketAt === null ? existingMax : Math.max(bootMaxBucketAt, existingMax);
      }

      insertSampleStmt = packed ? null : opened.prepare(`
        INSERT OR IGNORE INTO leg_funding_samples (
          asset_key, venue, bucket_at, ann_rate, rate, interval_h,
          spread_bps, spread_1k_bps, spread_100k_bps, taker_fee_bps,
          contract_id, observed_at, bid, ask, book_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      pruneSamplesStmt = packed ? null : opened.prepare('DELETE FROM leg_funding_samples WHERE bucket_at < ?');
      hydrateFirstStmt = opened.prepare(`
        SELECT ${fields}
        FROM leg_funding_samples
        WHERE +${timeColumn} >= ?
        ORDER BY asset_key ASC, venue ASC, ${cursorColumn} ASC
        LIMIT ?
      `);
      hydrateNextStmt = opened.prepare(`
        SELECT ${fields}
        FROM leg_funding_samples
        WHERE (asset_key, venue, ${cursorColumn}) > (?, ?, ?) AND +${timeColumn} >= ?
        ORDER BY asset_key ASC, venue ASC, ${cursorColumn} ASC
        LIMIT ?
      `);

      hydrateFirstStmt.setReturnArrays(true);
      hydrateNextStmt.setReturnArrays(true);
      loadMetadataFromDb(opened);

      db = opened;
      persisted = Boolean(dbPath);
      dbError = null;
      cacheVersion++;
      clearStabilityCache();

      if (loadExisting && existingMax !== null) {
        const cutoff = Math.max(packed ? legFloor(opened) : 0, fundingArbBucketFloor(Math.max(now(), existingMax)) - FUNDING_ARB_WINDOW_RULES['7d'].ms);
        const minRow = opened.prepare(`SELECT MIN(${timeColumn}) AS min_bucket FROM leg_funding_samples WHERE ${timeColumn} >= ?`).get(cutoff) as
          | { min_bucket: number | null }
          | undefined;
        const existingMin = optFinite(minRow?.min_bucket);
        if (existingMin !== null) {
          oldestBucketAt = existingMin;
          latestBucketAt = existingMax;
          hydrateCutoff = cutoff;
          hydrateCursor = null;
          hydrateLastAsset = '';
          hydrateLastVenue = '';
          hydrateLastSeries = null;
          hydrating = true;
          if (asyncHydrate) hydration = hydrateInBatches();
          else requireHydrated();
        }
      }
      return db !== null;
    } catch (error) {
      if (opened && db !== opened) {
        try { opened.close(); } catch { /* ignore */ }
      }
      dropDb('跨所资金费套利数据库不可用，已降级为只读内存模式', error);
      return false;
    }
  }

  // 若磁盘已存在库则启动即打开恢复（L214）；若目录存在但库尚不存在，延迟到首条写入再创建。
  if (!dbPath || existsSync(dbPath)) {
    ensureDb(true);
  }

  function requireWritableDb(): DatabaseSync {
    if (closed) throw new ContractError(503, 'storage_unavailable', '存储已关闭');
    if (dbPath && !db && !openFailed) ensureDb(false);
    if (!db) {
      throw new ContractError(503, 'storage_unavailable', dbError ?? '跨所资金费套利持久化存储不可用');
    }
    return db;
  }

  function intersectTwoSeries(
    sA: CompactLegSeries,
    sB: CompactLegSeries,
    cutoff: number,
    refBucketAt: number,
  ): { ats: number[]; annA: number[]; annB: number[] } {
    let i = sA.lowerBound(cutoff);
    const endA = sA.upperBound(refBucketAt);
    let j = sB.lowerBound(cutoff);
    const endB = sB.upperBound(refBucketAt);
    const ats: number[] = [];
    const annA: number[] = [];
    const annB: number[] = [];
    while (i < endA && j < endB) {
      const tA = sA.at(i);
      const tB = sB.at(j);
      if (tA === tB) {
        ats.push(tA);
        annA.push(sA.rate(i));
        annB.push(sB.rate(j));
        i++;
        j++;
      } else if (tA < tB) {
        i++;
      } else {
        j++;
      }
    }
    return { ats, annA, annB };
  }

  function buildAssetWindowMatrix(
    assetKey: string,
    cutoff: number,
    refBucketAt: number,
    gridLen: number,
    wordCount: number,
  ): AssetWindowMatrix | null {
    const byVenue = legsByAsset.get(assetKey);
    if (!byVenue || byVenue.size < 2) return null;

    const rowIndexByVenue = new Int8Array(FUNDING_ARB_VENUE_COUNT);
    rowIndexByVenue.fill(-1);
    const activeRanges: Array<{ vIdx: number; series: CompactLegSeries; start: number; end: number }> = [];

    for (let vIdx = 0; vIdx < FUNDING_ARB_VENUE_COUNT; vIdx++) {
      const venue = FUNDING_ARB_VENUE_IDS[vIdx]!;
      const s = activeSeries(assetKey, venue);
      if (!s || s.length === 0 || s.lastAt() < cutoff) continue;
      const start = s.lowerBound(cutoff);
      const end = s.upperBound(refBucketAt);
      if (start >= end) continue;
      rowIndexByVenue[vIdx] = activeRanges.length;
      activeRanges.push({ vIdx, series: s, start, end });
    }

    const activeCount = activeRanges.length;
    if (activeCount < 2) return null;

    const rates = new Float64Array(activeCount * gridLen);
    const masks = new Uint32Array(activeCount * wordCount);
    const isDenseRow = new Uint8Array(activeCount);
    const offGridRow = new Uint8Array(activeCount);
    const seriesByRow = new Array<CompactLegSeries>(activeCount);
    const fullWords = gridLen >>> 5;
    const remMask = (gridLen & 31) > 0 ? ((1 << (gridLen & 31)) - 1) >>> 0 : 0;

    for (let r = 0; r < activeCount; r++) {
      const { series: s, start, end } = activeRanges[r]!;
      seriesByRow[r] = s;
      const count = end - start;
      const rateOff = r * gridLen;
      const maskOff = r * wordCount;
      let onGrid = true;

      if (count === gridLen && s.at(start) === cutoff && s.at(end - 1) === refBucketAt) {
        for (let k = 0; k < gridLen; k++) {
          const idx = start + k;
          if (s.at(idx) !== cutoff + k * FUNDING_ARB_STEP_MS) {
            onGrid = false;
            break;
          }
          rates[rateOff + k] = s.rate(idx);
        }
        if (onGrid) {
          isDenseRow[r] = 1;
          for (let w = 0; w < fullWords; w++) masks[maskOff + w] = 0xffffffff;
          if (remMask !== 0) masks[maskOff + fullWords] = remMask;
        }
      } else {
        for (let idx = start; idx < end; idx++) {
          const diff = s.at(idx) - cutoff;
          if (diff < 0 || diff % FUNDING_ARB_STEP_MS !== 0) {
            onGrid = false;
            break;
          }
          const slot = diff / FUNDING_ARB_STEP_MS;
          if (slot >= gridLen) {
            onGrid = false;
            break;
          }
          rates[rateOff + slot] = s.rate(idx);
          masks[maskOff + (slot >>> 5)] |= (1 << (slot & 31));
        }
        if (onGrid && count === gridLen) isDenseRow[r] = 1;
      }

      if (!onGrid) offGridRow[r] = 1;
    }

    return {
      rates,
      masks,
      rowIndexByVenue,
      isDenseRow,
      offGridRow,
      seriesByRow,
    };
  }

  function computePairStabilityCached(
    assetKey: string,
    longVenue: FundingArbVenueId,
    shortVenue: FundingArbVenueId,
    window: FundingArbWindow,
    currentNow: number,
  ): FundingArbPairStability | null {
    if (longVenue === shortVenue) return null;
    if (hydrating) requireHydrated();
    // 本地 15m 采样最多留存 8 天，不缓存也不伪造 30d 采样稳定度；30d 视图的回退窗口由调用方显式请求 '7d'。
    if (window === '30d') return null;
    const vLong = venueIndexOf(longVenue);
    const vShort = venueIndexOf(shortVenue);
    if (vLong < 0 || vShort < 0) return null;

    let winCache = window === '7d' ? winCache7d : window === '3d' ? winCache3d : winCache24h;
    if (!winCache || winCache.version !== cacheVersion || winCache.mruNow !== currentNow) {
      const refBucketAt = fundingArbBucketFloor(currentNow);
      if (!winCache || winCache.version !== cacheVersion || winCache.refBucketAt !== refBucketAt) {
        const rule = FUNDING_ARB_WINDOW_RULES[window];
        const cutoff = refBucketAt - rule.ms;
        const gridLen = Math.floor(rule.ms / FUNDING_ARB_STEP_MS) + 1;
        const wordCount = (gridLen + 31) >>> 5;
        winCache = {
          version: cacheVersion,
          refBucketAt,
          mruNow: currentNow,
          cutoff,
          gridLen,
          wordCount,
          byAsset: new Map(),
          mruAssetKey: '',
          mruEntry: null,
          mruMatrix: null,
        };
        if (window === '7d') winCache7d = winCache;
        else if (window === '3d') winCache3d = winCache;
        else winCache24h = winCache;
      } else {
        winCache.mruNow = currentNow;
      }
    }
    const refBucketAt = winCache.refBucketAt;

    let entry: AssetWindowEntry | undefined;
    if (winCache.mruAssetKey === assetKey && winCache.mruEntry !== null) {
      entry = winCache.mruEntry;
    } else {
      entry = winCache.byAsset.get(assetKey);
      if (!entry) {
        entry = {
          pairTable: new Array(FUNDING_ARB_VENUE_COUNT * FUNDING_ARB_VENUE_COUNT),
        };
        winCache.byAsset.set(assetKey, entry);
      }
      winCache.mruAssetKey = assetKey;
      winCache.mruEntry = entry;
      winCache.mruMatrix = null;
    }

    const directSlot = vLong * FUNDING_ARB_VENUE_COUNT + vShort;
    const cached = entry.pairTable[directSlot];
    if (cached !== undefined) return cached;

    const matrix = winCache.mruMatrix ??= buildAssetWindowMatrix(
      assetKey, winCache.cutoff, refBucketAt, winCache.gridLen, winCache.wordCount,
    );
    if (!matrix) {
      entry.pairTable.fill(null);
      return null;
    }

    const rLong = matrix.rowIndexByVenue[vLong]!;
    const rShort = matrix.rowIndexByVenue[vShort]!;
    const reverseSlot = vShort * FUNDING_ARB_VENUE_COUNT + vLong;
    if (rLong < 0 || rShort < 0) {
      entry.pairTable[directSlot] = null;
      entry.pairTable[reverseSlot] = null;
      return null;
    }

    const inverted = longVenue > shortVenue;
    const rCanonA = inverted ? rShort : rLong;
    const rCanonB = inverted ? rLong : rShort;
    const slotCanon = inverted ? reverseSlot : directSlot;
    const slotInv = inverted ? directSlot : reverseSlot;

    let canonicalStats: FundingArbPairStability | null;
    if (matrix.offGridRow[rCanonA] === 0 && matrix.offGridRow[rCanonB] === 0) {
      canonicalStats = computePairStabilityFromGrid(
        matrix.rates,
        rCanonA * winCache.gridLen,
        rCanonB * winCache.gridLen,
        matrix.masks,
        rCanonA * winCache.wordCount,
        rCanonB * winCache.wordCount,
        winCache.wordCount,
        matrix.isDenseRow[rCanonA] === 1 && matrix.isDenseRow[rCanonB] === 1,
        winCache.gridLen,
        winCache.cutoff,
        refBucketAt,
        window,
      );
    } else {
      const sA = matrix.seriesByRow[rCanonA]!;
      const sB = matrix.seriesByRow[rCanonB]!;
      const { ats, annA, annB } = intersectTwoSeries(sA, sB, winCache.cutoff, refBucketAt);
      canonicalStats = ats.length > 0
        ? computePairStabilityFromArrays(ats, annA, annB, ats.length, window, null, { refBucketAt })
        : null;
    }

    const invertedStats = canonicalStats ? invertPairStability(canonicalStats, null) : null;
    entry.pairTable[slotCanon] = canonicalStats;
    entry.pairTable[slotInv] = invertedStats;
    return inverted ? invertedStats : canonicalStats;
  }

  return {
    isAvailable: () => !closed && (dbPath === null ? true : !openFailed),
    storageError: () => dbError,
    revision: () => cacheVersion + trackVersion,
    whenHydrated: () => hydration,
    requireHydrated,
    hasAsset(assetKey: string): boolean {
      if (hydrating) requireHydrated();
      return legsByAsset.has(assetKey);
    },

    meta(): FundingArbHistoryMeta {
      return {
        persisted,
        hydrating,
        stepMinutes: FUNDING_ARB_STEP_MINUTES,
        retentionDays: FUNDING_ARB_RETENTION_DAYS,
        oldestBucketAt: blocks && hydrating ? null : oldestBucketAt,
        latestBucketAt,
        legSeriesCount,
        error: dbError,
      };
    },

    recordBuckets(samples: readonly LegBucketSample[], at: number): number {
      if (closed || !Number.isFinite(at) || at <= 0 || samples.length === 0) return 0;
      const bucketAt = fundingArbBucketFloor(at);
      // L214 严格单调守卫：绝不覆写启动前已落盘的最大桶，也不向过去倒灌。
      if (bootMaxBucketAt !== null && bucketAt < bootMaxBucketAt) return 0;
      if (runMaxBucketAt !== null && bucketAt < runMaxBucketAt) return 0;
      if (hydrating) requireHydrated();

      const seen = new Set<string>();
      const pending: LegBucketSample[] = [];
      let identityChanged = false;
      for (const s of samples) {
        if (!s.assetKey || !isFundingArbVenueId(s.venue) || !Number.isFinite(s.annRate)) continue;
        const k = `${s.assetKey}\0${s.venue}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const existing = legsByAsset.get(s.assetKey)?.get(s.venue);
        const nextIdentity = s.identity ?? null;
        if (existing && existing.observedIdentity !== nextIdentity) {
          existing.observedIdentity = nextIdentity;
          identityChanged = true;
        }
        if (bucketAt === bootMaxBucketAt) continue;
        if (existing && bucketAt <= existing.lastAt()) continue;
        const rounded = round6(s.annRate);
        pending.push({ ...s, annRate: rounded === 0 ? 0 : rounded });
      }
      if (pending.length === 0) {
        if (identityChanged) {
          cacheVersion++;
          clearStabilityCache();
        }
        return 0;
      }

      if (dbPath && !db && !openFailed) ensureDb(false);
      if (db && (blocks || insertSampleStmt)) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try {
            const insertContract = db.prepare('INSERT INTO funding_contracts (identity) VALUES (?)');
            const insert = blocks ? blocks.insert : insertSampleStmt!.run.bind(insertSampleStmt!);
            for (const s of pending) {
              if (s.identity && !contracts.has(s.identity)) {
                const id = Number(insertContract.run(s.identity).lastInsertRowid);
                contracts.set(s.identity, id);
                identities.set(id, s.identity);
              }
              insert(
                s.assetKey,
                s.venue,
                bucketAt,
                s.annRate,
                s.rate,
                s.intervalH,
                s.spreadBps,
                s.spread1kBps,
                s.spread100kBps,
                s.takerFeeBps,
                s.identity ? contracts.get(s.identity)! : null,
                at,
                s.closed ? null : optFinite(s.bid),
                s.closed ? null : optFinite(s.ask),
                s.closed ? null : optFinite(s.bidAskAt),
              );
            }
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
        } catch (error) {
          dropDb('跨所资金费历史写入失败，已降级为内存模式', error);
        }
      }

      for (const s of pending) {
        const series = getOrCreateSeries(s.assetKey, s.venue);
        if (bucketAt <= series.lastAt()) continue;
        changeContract(series, s.identity ?? null);
        series.push(bucketAt, s.annRate, at, s.bid ?? null, s.ask ?? null, s.closed ? null : s.bidAskAt ?? null);
        bucketCounts.set(bucketAt, (bucketCounts.get(bucketAt) ?? 0) + 1);
        if (oldestBucketAt === null || bucketAt < oldestBucketAt) oldestBucketAt = bucketAt;
        if (latestBucketAt === null || bucketAt > latestBucketAt) latestBucketAt = bucketAt;
      }

      runMaxBucketAt = runMaxBucketAt === null ? bucketAt : Math.max(runMaxBucketAt, bucketAt);
      cacheVersion++;
      clearStabilityCache();

      // 每小时执行一次 8 天保留清理与 PASSIVE WAL 检查点
      const curNow = now();
      if (curNow - lastPruneAt >= FUNDING_ARB_PRUNE_INTERVAL_MS) {
        lastPruneAt = curNow;
        const memCutoff = bucketAt - FUNDING_ARB_WINDOW_RULES['7d'].ms;
        pruneMemory(memCutoff);
        if (db && (blocks || pruneSamplesStmt)) {
          try {
            const cutoff = bucketAt - FUNDING_ARB_RETENTION_MS;
            if (blocks) blocks.prune(cutoff);
            else pruneSamplesStmt!.run(cutoff);
            db.exec('PRAGMA wal_checkpoint(PASSIVE)');
          } catch (error) {
            dropDb('跨所资金费历史清理失败，已降级为内存模式', error);
          }
        }
      }

      return pending.length;
    },

    pairStability: computePairStabilityCached,

    legSeries(assetKey: string, venue: FundingArbVenueId, expectedIdentity?: string | null): FundingArbLegSeriesView | null {
      if (hydrating) requireHydrated();
      if (expectedIdentity !== undefined) {
        if (!expectedIdentity) return null;
        const series = legsByAsset.get(assetKey)?.get(venue);
        if (!series || series.observedIdentity !== series.identity || series.identity !== expectedIdentity) return null;
        return series;
      }
      return activeSeries(assetKey, venue) ?? null;
    },

    pairBasis(long, short, window, currentNow) {
      const effectiveWindow = window === '30d' ? '7d' : window;
      const rule = FUNDING_ARB_WINDOW_RULES[effectiveWindow];
      let samples = 0;
      let latestAt: number | null = null;
      const unavailable = (note: string): FundingArbBasisHistory => ({ window: effectiveWindow, samples, latestAt, meanBps: null, note });
      if (!Number.isFinite(currentNow)) return unavailable('统计时间无效');
      if (long.assetKey !== short.assetKey || long.venue === short.venue || long.historyIdentity === null
        || short.historyIdentity === null || !long.contractSymbol || !short.contractSymbol) {
        return unavailable('双腿合约身份未核实');
      }
      if (!long.quoteCurrency || long.quoteCurrency !== short.quoteCurrency) return unavailable('双腿计价币不同或缺失');
      if (long.scaled || short.scaled) return unavailable('合约倍率未对齐');
      if (hydrating) requireHydrated();
      // activeSeries 排除同桶已换约的旧腿，changeContract 只保留连续同身份的落盘桶。
      const a = activeSeries(long.assetKey, long.venue);
      const b = activeSeries(short.assetKey, short.venue);
      if (!a || !b || a.identity !== legIdentity(long) || b.identity !== legIdentity(short)) {
        return unavailable('暂无当前双腿合约的历史采样');
      }
      const left = a.books;
      const right = b.books;
      if (!left || !right) return unavailable('缺少有效的历史盘口');

      // 只对当前页逐对求交，不分配点数组。窗口按实际观测时间滚动，不能复用整桶的稳定度缓存。
      const cutoff = currentNow - rule.ms;
      const from = fundingArbBucketFloor(cutoff);
      let i = a.lowerBound(from);
      let j = b.lowerBound(from);
      let firstAt = 0;
      let lastLong = 0;
      let lastShort = 0;
      let sum = 0;
      while (i < a.length && j < b.length) {
        const t = a.at(i);
        const other = b.at(j);
        if (t > currentNow || other > currentNow) break;
        if (t < other) { i++; continue; }
        if (other < t) { j++; continue; }
        const l = i++;
        const r = j++;
        if (!left.bookOffset[l] || !right.bookOffset[r] || left.observedOffset[l] !== right.observedOffset[r]) continue;
        const observed = t + left.observedOffset[l];
        if (observed < cutoff || observed > currentNow) continue;
        const longAt = observed + left.bookOffset[l] - BOOK_TIME_BIAS;
        const shortAt = observed + right.bookOffset[r] - BOOK_TIME_BIAS;
        if (Math.abs(longAt - shortAt) > 5_000 || longAt > currentNow || shortAt > currentNow
          || longAt <= lastLong || shortAt <= lastShort) continue;
        const basis = midBasisBps(left.mid[l], right.mid[r]);
        if (basis === null) continue;
        if (samples === 0) firstAt = observed;
        latestAt = observed;
        lastLong = longAt;
        lastShort = shortAt;
        samples++;
        sum += basis;
      }
      if (latestAt === null) return unavailable('窗口内无时间对齐的有效双腿盘口');
      if (currentNow - latestAt > 30 * 60_000) return unavailable('最近有效样本已超过 30 分钟');
      if (samples < rule.minSamples) return unavailable(`有效样本不足 ${rule.minSamples} 个`);
      if (latestAt - firstAt < rule.minSpanHours * 3_600_000) return unavailable(`样本跨度不足 ${rule.minSpanHours} 小时`);
      return { window, samples, latestAt, meanBps: sum / samples, note: null };
    },

    pairHistory(
      assetKey: string,
      longVenue: FundingArbVenueId,
      shortVenue: FundingArbVenueId,
      hours: FundingArbHours,
      currentNow: number,
    ): { points: FundingArbHistoryPoint[]; stability: FundingArbPairStability | null } {
      if (longVenue === shortVenue) return { points: [], stability: null };
      if (hydrating) requireHydrated();
      const sLong = activeSeries(assetKey, longVenue);
      const sShort = activeSeries(assetKey, shortVenue);
      if (!sLong || !sShort || sLong.length === 0 || sShort.length === 0) return { points: [], stability: null };

      const window = windowForHours(hours);
      const refBucketAt = fundingArbBucketFloor(currentNow);
      const cutoff = refBucketAt - hours * 3_600_000;
      const { ats, annA, annB } = intersectTwoSeries(sLong, sShort, cutoff, refBucketAt);
      if (ats.length === 0) return { points: [], stability: null };

      const points: FundingArbHistoryPoint[] = new Array(ats.length);
      for (let i = 0; i < ats.length; i++) {
        points[i] = {
          at: ats[i]!,
          longAnn: annA[i]!,
          shortAnn: annB[i]!,
          diffAnn: round6(annB[i]! - annA[i]!),
        };
      }
      const stability = computePairStabilityFromArrays(ats, annA, annB, ats.length, window, null, { refBucketAt });
      return { points, stability };
    },

    listWatchlist(): WatchlistPairRecord[] {
      return watchlistCache.map(r => ({ ...r }));
    },

    bindWatchlist(snapshot: FundingArbMarketSnapshot): void {
      const snapshotChanged = currentSnapshot !== snapshot;
      currentSnapshot = snapshot;
      currentIdentities.clear();
      if (snapshotChanged) {
        cacheVersion++;
        clearStabilityCache();
      }
      for (const record of watchlistCache) {
        if (record.longIdentity && record.shortIdentity) continue;
        const long = record.longIdentity ?? identityAt(snapshot, record.assetKey, record.longVenue);
        const short = record.shortIdentity ?? identityAt(snapshot, record.assetKey, record.shortVenue);
        if (long === record.longIdentity && short === record.shortIdentity) continue;
        try {
          if (dbPath) requireWritableDb().prepare(
            'UPDATE watchlist_pairs SET long_identity = ?, short_identity = ? WHERE id = ?',
          ).run(long, short, record.id);
          record.longIdentity = long;
          record.shortIdentity = short;
        } catch (error) {
          if (!openFailed) dropDb('自选合约身份更新失败，已降级为只读内存模式', error);
          return;
        }
      }
    },

    saveWatchlist(input: SaveWatchlistPairInput, ts: number, snapshot = currentSnapshot): WatchlistPairRecord {
      const parsed = parseAssetKey(input.assetKey);
      if (!parsed) throw new ContractError(400, 'invalid_input', '无效的标的键 assetKey');
      if (input.longVenue === input.shortVenue) {
        throw new ContractError(400, 'invalid_input', '做多场所与做空场所不能相同');
      }

      const existingById = input.id ? watchlistCache.find(r => r.id === input.id) : undefined;
      if (input.id && !existingById) {
        throw new ContractError(404, 'not_found', '待修改的自选对不存在');
      }

      const conflict = watchlistCache.find(
        r => r.assetKey === parsed.assetKey
          && r.longVenue === input.longVenue
          && r.shortVenue === input.shortVenue
          && r.id !== existingById?.id,
      );
      if (conflict) {
        throw new ContractError(409, 'duplicate_pair', '该标的与多空场所组合已在自选列表中');
      }
      if (!existingById && watchlistCache.length >= FUNDING_ARB_MAX_WATCHLIST) {
        throw new ContractError(400, 'watchlist_limit', `自选对最多支持 ${FUNDING_ARB_MAX_WATCHLIST} 条`);
      }

      const fixedIdentity = (venue: FundingArbVenueId) => {
        // 编辑备注、更换另一腿都不能静默接管原场所新上市或不同计价的合约。
        if (existingById?.assetKey === parsed.assetKey) {
          if (existingById.longVenue === venue && existingById.longIdentity) return existingById.longIdentity;
          if (existingById.shortVenue === venue && existingById.shortIdentity) return existingById.shortIdentity;
        }
        return identityAt(snapshot, parsed.assetKey, venue);
      };
      const nextLongIdentity = fixedIdentity(input.longVenue);
      const nextShortIdentity = fixedIdentity(input.shortVenue);
      const pairChanged = Boolean(existingById && (
        existingById.assetKey !== parsed.assetKey
        || existingById.longVenue !== input.longVenue
        || existingById.shortVenue !== input.shortVenue
        || (existingById.longIdentity ?? null) !== (nextLongIdentity ?? null)
        || (existingById.shortIdentity ?? null) !== (nextShortIdentity ?? null)
      ));
      const prevEpoch = existingById?.alertEpoch ?? 1;
      const record: WatchlistPairRecord = {
        id: existingById?.id ?? randomUUID(),
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        longVenue: input.longVenue,
        shortVenue: input.shortVenue,
        longIdentity: nextLongIdentity,
        shortIdentity: nextShortIdentity,
        alertEpoch: existingById ? (pairChanged ? prevEpoch + 1 : prevEpoch) : 1,
        note: (input.note ?? existingById?.note ?? '').trim(),
        alertEnabled: input.alertEnabled ?? existingById?.alertEnabled ?? true,
        minGapAnnPct: input.minGapAnnPct !== undefined ? input.minGapAnnPct : (existingById?.minGapAnnPct ?? null),
        openSpreadTargetBps: input.openSpreadTargetBps !== undefined
          ? input.openSpreadTargetBps
          : (existingById?.openSpreadTargetBps ?? null),
        closeSpreadTargetBps: input.closeSpreadTargetBps !== undefined
          ? input.closeSpreadTargetBps
          : (existingById?.closeSpreadTargetBps ?? null),
        createdAt: existingById?.createdAt ?? ts,
        updatedAt: ts,
      };

      // 组合变化：递增 alertEpoch 并原子清空本条自选全部 5 类告警状态；
      // 组合不变仅改阈值：只重置对应单条规则并推进其 episode（防止新阈值事件键撞旧 once）；
      // 仅改备注/开关：完全保留原有去重、冷却与确认进度。
      const keysToDelete = pairChanged ? watchRuleKeys(record.id) : [];
      const thresholdResetStates: StoredAlertRuleState[] = [];
      if (existingById && !pairChanged) {
        const nextScope = watchRuleScope(record);
        const addReset = (ruleKey: string) => {
          const prev = alertStatesCache.get(ruleKey);
          thresholdResetStates.push({
            ruleKey,
            armed: true,
            lastTriggeredAt: null,
            lastValue: null,
            meta: null,
            updatedAt: ts,
            scope: nextScope,
            episode: (prev?.episode ?? 0) + 1,
          });
        };
        if (existingById.minGapAnnPct !== record.minGapAnnPct) addReset(`watch:narrow:${record.id}`);
        if (existingById.openSpreadTargetBps !== record.openSpreadTargetBps) addReset(`watch:open:${record.id}`);
        if (existingById.closeSpreadTargetBps !== record.closeSpreadTargetBps) addReset(`watch:close:${record.id}`);
      }

      if (dbPath) {
        const opened = requireWritableDb();
        try {
          opened.exec('BEGIN IMMEDIATE');
          try {
            if (existingById) {
              opened.prepare(`
                UPDATE watchlist_pairs
                SET asset_key = ?, symbol = ?, category = ?, long_venue = ?, short_venue = ?,
                    note = ?, alert_enabled = ?, min_gap_ann_pct = ?, open_spread_target_bps = ?,
                    close_spread_target_bps = ?, updated_at = ?, long_identity = ?, short_identity = ?, alert_epoch = ?
                WHERE id = ?
              `).run(
                record.assetKey,
                record.symbol,
                record.category,
                record.longVenue,
                record.shortVenue,
                record.note,
                record.alertEnabled ? 1 : 0,
                record.minGapAnnPct,
                record.openSpreadTargetBps,
                record.closeSpreadTargetBps,
                record.updatedAt,
                record.longIdentity ?? null,
                record.shortIdentity ?? null,
                record.alertEpoch ?? 1,
                record.id,
              );
            } else {
              opened.prepare(`
                INSERT INTO watchlist_pairs (
                  id, asset_key, symbol, category, long_venue, short_venue,
                  note, alert_enabled, min_gap_ann_pct, open_spread_target_bps,
                  close_spread_target_bps, created_at, updated_at, long_identity, short_identity, alert_epoch
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                record.id,
                record.assetKey,
                record.symbol,
                record.category,
                record.longVenue,
                record.shortVenue,
                record.note,
                record.alertEnabled ? 1 : 0,
                record.minGapAnnPct,
                record.openSpreadTargetBps,
                record.closeSpreadTargetBps,
                record.createdAt,
                record.updatedAt,
                record.longIdentity ?? null,
                record.shortIdentity ?? null,
                record.alertEpoch ?? 1,
              );
            }
            if (keysToDelete.length > 0) {
              const delState = opened.prepare('DELETE FROM alert_state WHERE rule_key = ?');
              for (const key of keysToDelete) delState.run(key);
            }
            if (thresholdResetStates.length > 0) {
              const upsertState = opened.prepare(`
                INSERT INTO alert_state (rule_key, armed, last_triggered_at, last_value, meta, updated_at, scope, episode)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(rule_key) DO UPDATE SET
                  armed = excluded.armed,
                  last_triggered_at = excluded.last_triggered_at,
                  last_value = excluded.last_value,
                  meta = excluded.meta,
                  updated_at = excluded.updated_at,
                  scope = excluded.scope,
                  episode = excluded.episode
              `);
              for (const st of thresholdResetStates) {
                upsertState.run(
                  st.ruleKey,
                  st.armed ? 1 : 0,
                  st.lastTriggeredAt,
                  st.lastValue,
                  st.meta,
                  st.updatedAt,
                  st.scope ?? null,
                  st.episode ?? 0,
                );
              }
            }
            opened.exec('COMMIT');
          } catch (err) {
            try { opened.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
        } catch (error) {
          dropDb('自选对写入失败，已降级为只读内存模式', error);
          throw new ContractError(503, 'storage_unavailable', '自选对写入失败，已降级为只读内存模式');
        }
      }

      if (existingById) {
        watchlistCache = watchlistCache.map(r => (r.id === record.id ? record : r));
      } else {
        watchlistCache = [...watchlistCache, record];
      }
      for (const key of keysToDelete) alertStatesCache.delete(key);
      for (const st of thresholdResetStates) alertStatesCache.set(st.ruleKey, { ...st });
      return { ...record };
    },

    deleteWatchlist(id: string): boolean {
      const idx = watchlistCache.findIndex(r => r.id === id);
      if (idx < 0) return false;
      const keysToDelete = watchRuleKeys(id);
      if (dbPath) {
        const opened = requireWritableDb();
        try {
          opened.exec('BEGIN IMMEDIATE');
          try {
            opened.prepare('DELETE FROM watchlist_pairs WHERE id = ?').run(id);
            const delState = opened.prepare('DELETE FROM alert_state WHERE rule_key = ?');
            for (const key of keysToDelete) delState.run(key);
            opened.exec('COMMIT');
          } catch (err) {
            try { opened.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
        } catch (error) {
          dropDb('自选对删除失败，已降级为只读内存模式', error);
          throw new ContractError(503, 'storage_unavailable', '自选对删除失败，已降级为只读内存模式');
        }
      }
      watchlistCache = watchlistCache.filter(r => r.id !== id);
      for (const key of keysToDelete) alertStatesCache.delete(key);
      return true;
    },

    async track(snapshot, rows, records, depth, signal) {
      if (closed || openFailed || signal?.aborted) return;
      if (!db) ensureDb(false);
      try {
        await tracker?.track(snapshot, rows, watchlistCache, records, depth, signal);
        trackVersion++;
      } catch (error) {
        if (!closed && !openFailed) dropDb('前向跟踪写入失败，已降级为只读内存模式', error);
      }
    },

    trackingReport() {
      try {
        return tracker?.report() ?? emptyTrackingReport();
      } catch (error) {
        dropDb('前向跟踪汇总读取失败，已降级为只读内存模式', error);
        return emptyTrackingReport();
      }
    },

    trackingTargets(ts) {
      try {
        return tracker?.targets(ts) ?? [];
      } catch (error) {
        dropDb('前向跟踪到期样本读取失败，已降级为只读内存模式', error);
        return [];
      }
    },

    trackingDetail(long, short, hours, ts, records, amountUsd = 1_000) {
      try {
        return trackingDetail(db, long, short, hours, ts, records, amountUsd);
      } catch (error) {
        dropDb('前向跟踪明细读取失败，已降级为只读内存模式', error);
        return trackingDetail(null, long, short, hours, ts, () => undefined, amountUsd);
      }
    },

    getAlertConfigRow(): StoredAlertConfigRow {
      return { ...alertConfigCache };
    },

    saveAlertConfigRow(configJson: string, expectedRevision: number, ts: number): StoredAlertConfigRow {
      if (expectedRevision !== alertConfigCache.revision) {
        throw new ContractError(409, 'stale_revision', '告警配置已被其他窗口更新，请刷新后重试');
      }
      const nextRevision = alertConfigCache.revision + 1;
      if (dbPath) {
        const opened = requireWritableDb();
        try {
          if (alertConfigCache.revision === 0 && alertConfigCache.configJson === null) {
            opened.prepare(
              'INSERT INTO alert_config (id, revision, config_json, updated_at) VALUES (1, ?, ?, ?)',
            ).run(nextRevision, configJson, ts);
          } else {
            const res = opened.prepare(
              'UPDATE alert_config SET revision = ?, config_json = ?, updated_at = ? WHERE id = 1 AND revision = ?',
            ).run(nextRevision, configJson, ts, expectedRevision);
            if (Number(res.changes) === 0) {
              throw new ContractError(409, 'stale_revision', '告警配置已被其他窗口更新，请刷新后重试');
            }
          }
        } catch (error) {
          if (error instanceof ContractError) throw error;
          dropDb('告警配置写入失败，已降级为只读内存模式', error);
          throw new ContractError(503, 'storage_unavailable', '告警配置写入失败，已降级为只读内存模式');
        }
      }
      alertConfigCache = { revision: nextRevision, configJson, updatedAt: ts };
      return { ...alertConfigCache };
    },

    getAlertStates(): Map<string, StoredAlertRuleState> {
      const copy = new Map<string, StoredAlertRuleState>();
      for (const [k, v] of alertStatesCache) copy.set(k, { ...v });
      return copy;
    },

    upsertAlertState(state: StoredAlertRuleState): void {
      if (dbPath && !db && !openFailed) ensureDb(false);
      if (db) {
        try {
          db.prepare(`
            INSERT INTO alert_state (rule_key, armed, last_triggered_at, last_value, meta, updated_at, scope, episode)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(rule_key) DO UPDATE SET
              armed = excluded.armed,
              last_triggered_at = excluded.last_triggered_at,
              last_value = excluded.last_value,
              meta = excluded.meta,
              updated_at = excluded.updated_at,
              scope = excluded.scope,
              episode = excluded.episode
          `).run(
            state.ruleKey,
            state.armed ? 1 : 0,
            state.lastTriggeredAt,
            state.lastValue,
            state.meta,
            state.updatedAt,
            state.scope ?? null,
            state.episode ?? 0,
          );
        } catch (error) {
          dropDb('告警状态写入失败，已降级为内存模式', error);
        }
      }
      alertStatesCache.set(state.ruleKey, { ...state });
    },

    commitAlertEvaluation(
      states: readonly StoredAlertRuleState[],
      historyEntries: readonly Omit<StoredAlertHistoryRow, 'id'>[],
      keepLimit: number,
    ): void {
      if (states.length === 0 && historyEntries.length === 0) return;
      const limit = Math.max(1, keepLimit);
      let nextFallbackId = (alertHistoryCache[0]?.id ?? 0) + 1;
      const persistedIds: number[] = [];
      if (dbPath && !db && !openFailed) ensureDb(false);
      if (db) {
        try {
          db.exec('BEGIN IMMEDIATE');
          try {
            if (states.length > 0) {
              const upsertStmt = db.prepare(`
                INSERT INTO alert_state (rule_key, armed, last_triggered_at, last_value, meta, updated_at, scope, episode)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(rule_key) DO UPDATE SET
                  armed = excluded.armed,
                  last_triggered_at = excluded.last_triggered_at,
                  last_value = excluded.last_value,
                  meta = excluded.meta,
                  updated_at = excluded.updated_at,
                  scope = excluded.scope,
                  episode = excluded.episode
              `);
              for (const state of states) {
                upsertStmt.run(
                  state.ruleKey,
                  state.armed ? 1 : 0,
                  state.lastTriggeredAt,
                  state.lastValue,
                  state.meta,
                  state.updatedAt,
                  state.scope ?? null,
                  state.episode ?? 0,
                );
              }
            }
            if (historyEntries.length > 0) {
              const insertHist = db.prepare(`
                INSERT INTO alert_history (at, kind, asset_key, symbol, long_venue, short_venue, severity, message, delivered)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
              `);
              for (const entry of historyEntries) {
                const res = insertHist.run(
                  entry.at,
                  entry.kind,
                  entry.assetKey,
                  entry.symbol,
                  entry.longVenue,
                  entry.shortVenue,
                  entry.severity,
                  entry.message,
                  entry.delivered,
                );
                persistedIds.push(Number(res.lastInsertRowid) || nextFallbackId++);
              }
              db.prepare(`
                DELETE FROM alert_history
                WHERE id NOT IN (SELECT id FROM alert_history ORDER BY at DESC, id DESC LIMIT ?)
              `).run(limit);
            }
            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
            throw err;
          }
        } catch (error) {
          dropDb('告警状态写入失败，已降级为内存模式', error);
        }
      }
      for (const state of states) alertStatesCache.set(state.ruleKey, { ...state });
      if (historyEntries.length > 0) {
        const added = historyEntries.map((entry, idx) => ({
          id: persistedIds[idx] ?? nextFallbackId++,
          ...entry,
        })).reverse();
        alertHistoryCache = [...added, ...alertHistoryCache].slice(0, limit);
      }
    },

    deleteAlertStates(ruleKeys: readonly string[]): number {
      const present = ruleKeys.filter(key => alertStatesCache.has(key));
      if (present.length === 0) return 0;
      if (dbPath && !db && !openFailed) ensureDb(false);
      if (db) {
        try {
          const del = db.prepare('DELETE FROM alert_state WHERE rule_key = ?');
          for (const key of present) del.run(key);
        } catch (error) {
          dropDb('告警状态删除失败，已降级为内存模式', error);
        }
      }
      for (const key of present) alertStatesCache.delete(key);
      return present.length;
    },

    appendAlertHistory(entry: Omit<StoredAlertHistoryRow, 'id'>, keepLimit: number): StoredAlertHistoryRow | null {
      let id = (alertHistoryCache[0]?.id ?? 0) + 1;
      if (dbPath && !db && !openFailed) ensureDb(false);
      if (db) {
        try {
          const res = db.prepare(`
            INSERT INTO alert_history (at, kind, asset_key, symbol, long_venue, short_venue, severity, message, delivered)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            entry.at,
            entry.kind,
            entry.assetKey,
            entry.symbol,
            entry.longVenue,
            entry.shortVenue,
            entry.severity,
            entry.message,
            entry.delivered,
          );
          id = Number(res.lastInsertRowid) || id;
          db.prepare(`
            DELETE FROM alert_history
            WHERE id NOT IN (SELECT id FROM alert_history ORDER BY at DESC, id DESC LIMIT ?)
          `).run(Math.max(1, keepLimit));
        } catch (error) {
          dropDb('告警历史写入失败，已降级为内存模式', error);
        }
      }
      const row: StoredAlertHistoryRow = { id, ...entry };
      alertHistoryCache = [row, ...alertHistoryCache].slice(0, Math.max(1, keepLimit));
      return { ...row };
    },

    listAlertHistory(limit: number): StoredAlertHistoryRow[] {
      return alertHistoryCache.slice(0, Math.max(1, limit)).map(r => ({ ...r }));
    },

    close(): void {
      if (closed) return;
      closed = true;
      stopCheckpointTimer();
      blocks = null;
      tracker = null;
      stopHydrate();
      if (db) {
        try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* ignore */ }
        try { db.close(); } catch { /* ignore */ }
        db = null;
      }
      insertSampleStmt = null;
      pruneSamplesStmt = null;
      hydrateFirstStmt = null;
      hydrateNextStmt = null;
    },
  };
}
