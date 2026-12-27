// DEX 价差模块自己的数据库（varlighter.sqlite，docs/varlighter.md 第 7 节、docs/dexspread.md 第 7 节）：对齐样本、模拟盘持仓与成交、
// 参数与事件。执行器数据库结构不动；丢掉这个文件只丢采集历史与模拟盘记录，不影响任何真实交易。
// v0.88.0 起样本、持仓与成交写两腿口径的新表（leg_samples、leg_positions、leg_trades），旧表（samples、paper_positions、paper_trades）
// 不再写也不改：旧样本按配对键映射后与新表合并读出，旧持仓与成交在首次启动时一次性复制到新表（同一事务，带完成标记）。
// 回退到 v0.87.0 时旧版本照常读写旧表，升级后新开的模拟盘记录在回退版本里看不到（docs/dexspread.md 第 9 节）。
import { DatabaseSync } from 'node:sqlite';
import { expectSqliteNullableNumber, expectSqliteNullableString, expectSqliteNumber, expectSqliteString, queryRows, type SqliteRow } from '../core/sqlite-base.ts';
import { checkpointFile, passiveCheckpoint } from './checkpoint-worker.ts';
import { writeDexChange, type DexCommandWrite } from '../dex/command-write.ts';
import { SAMPLE_FIELDS, decodeSampleFromLookup, isRegime, legacyKeyOf, upgradeKey, varHourly, type BaselinePoint, type PriceSample, type Regime, type Sample } from './model.ts';
import { upgradePosition, type ClosedTrade, type LegFees, type Position } from './strategy.ts';
import type { Settings } from './views.ts';
import type { ClosedNetRow } from './daily-net.ts';
import type { LivePosition } from './live.ts';
import { FIRST_LEG_MISSED_NOTE } from './live-summary.ts';
import {
  SCALP_LINK_METRICS,
  SCALP_TELEMETRY_HOUR_MS,
  SCALP_TELEMETRY_RETENTION_DAYS,
  createLinkBucket,
  floorHour,
  floorMinute,
  mergeStoredLinkHist,
  type ScalpLinkBucket,
  type ScalpLinkMetric,
  type ScalpLinkResolution,
  type ScalpOrderSummaryRow,
  type StoredScalpOrderWithChain,
  type StoredScalpLinkHistRow,
  type StoredScalpOrder,
} from './scalp-telemetry.ts';
import type { ScalpChainTodo, StoredScalpChain } from './scalp-chain.ts';
import { openRebateLedgerTables, type RebateLedgerTables } from './rebate-ledger.ts';
import {
  SCALP_PROFIT_RETENTION_DAYS,
  type StoredScalpTrade,
} from './scalp-profit.ts';
import {
  MAKER_ACTIVE_KEY,
  MAKER_ORDERS_RETENTION_DAYS,
  MAKER_RUNTIME_KEY,
  MAKER_TRADES_RETENTION_DAYS,
  type MakerOrderRecord,
  type MakerTradeRecord,
} from './maker-types.ts';

export const VARLIGHTER_FILE = 'varlighter.sqlite';
/** 样本保留天数：约 300 个配对每分钟各一条（两腿都是行情流的配对每 20 秒一条、启用的每 5 秒一条，条数随这类配对的个数变），容量估算见 docs/varlighter.md 第 7 节。 */
export const SAMPLE_RETENTION_DAYS = 14;
/** 旧表迁移完成的标记（state 表的键）。 */
export const MIGRATED_KEY = 'legs_migrated';
export const SETTINGS_KEY = 'settings2', COOLDOWN_KEY = 'cooldown2';

// ---- 新表（两腿口径） ----
const snake = (field: string) => field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`).replace(/^([ab])([a-z])/, '$1_$2').replace(/(\d+)k$/, '$1k');
/** Sample 字段与列名一一对应（aBid0 → a_bid0，aBidRx → a_bid_rx，receivedAt → received_at）。 */
const LEG_FIELDS = SAMPLE_FIELDS;
const LEG_COLUMNS = LEG_FIELDS.map(snake);
const NOT_NULL = new Set(['symbol', 't', 'receivedAt', 'regime', 'ratio', 'aAt', 'aBid0', 'aAsk0', 'bAt', 'bBid0', 'bAsk0']);
const columnType = (field: string) => field === 'symbol' || field === 'regime' || field === 'captureKind' ? 'TEXT' : field === 't' || field.endsWith('At') ? 'INTEGER' : 'REAL';
const legDefinition = LEG_FIELDS.map((field, index) => `${LEG_COLUMNS[index]} ${columnType(field)}${NOT_NULL.has(field) ? ' NOT NULL' : ''}`).join(', ');
type LegRow = Record<string, unknown>;
const LEG_FIELD_TO_COLUMN = new Map<keyof Sample, string>(LEG_FIELDS.map((field, index) => [field, LEG_COLUMNS[index]!]));
const legRow = (sample: Sample): (string | number | null)[] => LEG_FIELDS.map(field => sample[field] ?? null);
const fromLegRow = (row: LegRow): Sample => decodeSampleFromLookup(field => row[LEG_FIELD_TO_COLUMN.get(field)!]);

const tupleNum = (tuple: readonly unknown[], index: number): number => {
  const value = tuple[index];
  if (typeof value !== 'number') throw new TypeError(`样本投影列 #${index} 预期为 number`);
  return value;
};
const tupleOptNum = (tuple: readonly unknown[], index: number): number | null => {
  const value = tuple[index];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'number') throw new TypeError(`样本投影列 #${index} 预期为 number | null`);
  return value;
};
const decodePriceSampleTuple = (raw: unknown): PriceSample => {
  if (!Array.isArray(raw) || raw.length < 15) throw new TypeError('样本投影行不是有效数组');
  const regime = raw[1];
  if (!isRegime(regime)) throw new TypeError(`样本投影时段非法：${String(regime)}`);
  return {
    t: tupleNum(raw, 0),
    regime,
    ratio: tupleNum(raw, 2),
    aBid0: tupleNum(raw, 3),
    aAsk0: tupleNum(raw, 4),
    bBid0: tupleNum(raw, 5),
    bAsk0: tupleNum(raw, 6),
    aBid1k: tupleOptNum(raw, 7),
    aAsk1k: tupleOptNum(raw, 8),
    bBid1k: tupleOptNum(raw, 9),
    bAsk1k: tupleOptNum(raw, 10),
    aBid100k: tupleOptNum(raw, 11),
    aAsk100k: tupleOptNum(raw, 12),
    bBid100k: tupleOptNum(raw, 13),
    bAsk100k: tupleOptNum(raw, 14),
  };
};

const decodeAccountSnapshotRow = (row: SqliteRow): AccountSnapshotRow => ({
  venue: expectSqliteString(row, 'venue'),
  accountHash: expectSqliteString(row, 'accountHash'),
  at: expectSqliteNumber(row, 'at'),
  equity: expectSqliteNumber(row, 'equity'),
  collateral: expectSqliteNumber(row, 'collateral'),
  available: expectSqliteNumber(row, 'available'),
  unrealizedPnl: expectSqliteNullableNumber(row, 'unrealizedPnl'),
  positions: expectSqliteNumber(row, 'positions'),
});

const decodeStoredEvent = (row: SqliteRow): StoredEvent => ({
  id: expectSqliteNumber(row, 'id'),
  at: expectSqliteNumber(row, 'at'),
  kind: expectSqliteString(row, 'kind'),
  symbol: expectSqliteNullableString(row, 'symbol'),
  message: expectSqliteString(row, 'message'),
});

// ---- 旧表（v0.87.0 以前，Var 对一个 Lighter 场所） ----
const OLD_COLUMNS = ['symbol', 't', 'received_at', 'regime', 'var_mark', 'var_bid0', 'var_ask0', 'var_bid1k', 'var_ask1k', 'var_bid100k', 'var_ask100k', 'var_funding',
  'rh_at', 'rh_bid0', 'rh_ask0', 'rh_mark', 'rh_index', 'rh_funding', 'rh_bid1k', 'rh_ask1k', 'rh_bid100k', 'rh_ask100k', 'rh_bid_rx', 'rh_ask_rx', 'var_bid_tk', 'var_ask_tk', 'var_tk_at', 'legacy_aligned'] as const;
type OldRow = Record<typeof OLD_COLUMNS[number], unknown>;
const nullable = (value: unknown): number | null => typeof value === 'number' ? value : null;
/** 旧样本换成两腿口径：A 是 Var（年化资金费折成每小时），B 是 Lighter 场所；乘数 1。 */
const fromOldRow = (row: OldRow, key: string): Sample => ({
  symbol: key, t: row.t as number, receivedAt: row.received_at as number, regime: row.regime as Regime, ratio: 1,
  aAt: row.t as number, aMark: nullable(row.var_mark), aIndex: null, aFunding: varHourly(nullable(row.var_funding)),
  aBid0: row.var_bid0 as number, aAsk0: row.var_ask0 as number, aBid1k: nullable(row.var_bid1k), aAsk1k: nullable(row.var_ask1k),
  aBid100k: nullable(row.var_bid100k), aAsk100k: nullable(row.var_ask100k), aBidRx: null, aAskRx: null,
  aBidTk: nullable(row.var_bid_tk), aAskTk: nullable(row.var_ask_tk), aTkAt: nullable(row.var_tk_at),
  bAt: row.rh_at as number, bMark: nullable(row.rh_mark), bIndex: nullable(row.rh_index), bFunding: nullable(row.rh_funding),
  bBid0: row.rh_bid0 as number, bAsk0: row.rh_ask0 as number, bBid1k: nullable(row.rh_bid1k), bAsk1k: nullable(row.rh_ask1k),
  bBid100k: nullable(row.rh_bid100k), bAsk100k: nullable(row.rh_ask100k), bBidRx: nullable(row.rh_bid_rx), bAskRx: nullable(row.rh_ask_rx),
  bBidTk: null, bAskTk: null, bTkAt: null,
  decisionAt: null, aRxAt: null, bRxAt: null, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
  captureKind: row.legacy_aligned === 1 ? 'aligned' : null,
});
/** 两组按 t 升序的样本合并；同一时刻以新表为准。 */
function mergeByTime(old: Sample[], fresh: Sample[]): Sample[] {
  if (!old.length) return fresh;
  if (!fresh.length) return old;
  const result: Sample[] = [];
  let i = 0, j = 0;
  while (i < old.length || j < fresh.length) {
    if (j >= fresh.length || (i < old.length && old[i].t < fresh[j].t)) result.push(old[i++]);
    else { if (i < old.length && old[i].t === fresh[j].t) i++; result.push(fresh[j++]); }
  }
  return result;
}

export interface StoredEvent { id: number; at: number; kind: string; symbol: string | null; message: string }
export interface AccountSnapshotRow {
  venue: string;
  accountHash: string;
  at: number;
  equity: number;
  collateral: number;
  available: number;
  unrealizedPnl: number | null;
  positions: number;
}
export interface AccountCurveScope { venue: string; hash: string }
export const ACCOUNT_SNAPSHOT_RETENTION_DAYS = 30;
export interface StoredEntropyFill {
  accountHash: string; tid: number; oid: number; cloid: string | null; time: number; coin: string; side: 'B' | 'A'; dir: string | null;
  crossed: boolean; px: number; sz: number; notionalUsd: number; feeUsd: number; feeToken: string; builderFeeUsd: number; closedPnl: number | null;
  livePositionId: string | null; livePurpose: string | null;
  assumedFeeBps: number | null; catalogFeeBps: number | null; deployerFeeScale: number | null; growthMode: string | null;
  hlCrossRate: number | null; hlReferralDiscount: number | null; hlStakingDiscount: number | null; hypePriceUsd: number | null;
  recordedAt: number;
}
export interface EntropyFillAggregate {
  fills: number; notionalUsd: number; usdcFeeUsd: number; usdcPositiveFeeUsd: number; usdcNotionalUsd: number; nonUsdcFeeCount: number;
  hypeWeighted: number; hypeNotional: number; digest: string;
}
export interface StoredEntropyFeeSnapshot {
  id?: number; accountHash: string; at: number;
  userCrossRate: number | null; userAddRate: number | null; referralDiscount: number | null; stakingDiscount: number | null;
  hypePriceUsd: number | null; assumedFeeBps: number | null;
}
export interface StoredEntropyOrderLink {
  cloid: string; accountHash: string; positionId: string; purpose: string; coin: string;
  assumedFeeBps: number | null; catalogFeeBps: number | null; deployerFeeScale: number | null; growthMode: string | null;
  at: number;
}
export type VarLighterStore = ReturnType<typeof openVarLighterStore>;
/** 迁移用的转换：旧参数换成新参数（引擎提供），旧持仓的手续费取旧参数里的 Var 与 Lighter 手续费。 */
export interface LegacyUpgrade { settings: (old: unknown) => unknown; cooldown: (old: unknown) => unknown; fees: (old: unknown) => LegFees }

type RangeStatement = ReturnType<DatabaseSync['prepare']>;
/** 旧表与新表里同一个配对 [from, to] 的行按时刻合并成一个升序序列；同一时刻以新表为准。 */
function* mergedRange<T>(selectRange: RangeStatement, oldRange: RangeStatement, symbol: string, from: number, to: number, fromNew: (row: LegRow) => T, fromOld: (row: LegRow) => T): Generator<T> {
  const old = legacyKeyOf(symbol);
  let older: ReturnType<typeof oldRange.iterate> | undefined;
  let newer: ReturnType<typeof selectRange.iterate> | undefined;
  try {
    older = old ? oldRange.iterate(old, from, to) : undefined;
    newer = selectRange.iterate(symbol, from, to);
    let left = older?.next(), right = newer.next();
    while ((left && !left.done) || !right.done) {
      if (left && !left.done && (right.done || Number(left.value.t) < Number(right.value.t))) {
        yield fromOld(left.value);
        left = older!.next();
      } else if (!right.done) {
        if (left && !left.done && left.value.t === right.value.t) left = older!.next();
        yield fromNew(right.value);
        right = newer.next();
      }
    }
  } finally { newer?.return?.(); older?.return?.(); }
}
// Both the DEX writer and the read-only replay worker must resolve duplicate timestamps the same way.
const spacedRows = (symbol: string, from: number, to: number, seek: RangeStatement, oldSeek: RangeStatement, takeNew: (row: LegRow) => number | null, takeOld: (row: LegRow) => number | null): void => {
  const old = legacyKeyOf(symbol);
  for (let cursor = from; cursor <= to;) {
    const fresh = seek.get(symbol, cursor, to) as LegRow | undefined, older = old ? oldSeek.get(old, cursor, to) as LegRow | undefined : undefined;
    const useNew = fresh !== undefined && (older === undefined || Number(fresh.t) <= Number(older.t)), row = useNew ? fresh : older;
    if (!row) return;
    const step = useNew ? takeNew(row) : takeOld(row);
    if (step === null) return;
    cursor = Number(row.t) + Math.max(1, step);
  }
};
export function prepareSampleRange(db: DatabaseSync) {
  const selectRange = db.prepare(`SELECT ${LEG_COLUMNS.join(', ')} FROM leg_samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t`);
  const oldRange = db.prepare(`SELECT ${OLD_COLUMNS.join(', ')} FROM samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t`);
  return (symbol: string, from: number, to: number): Generator<Sample> => mergedRange(selectRange, oldRange, symbol, from, to, fromLegRow, row => fromOldRow(row as OldRow, symbol));
}
export function prepareSampleAfterAt(db: DatabaseSync) {
  const selectNext = db.prepare('SELECT MIN(t) AS next FROM leg_samples WHERE symbol = ? AND t > ?');
  const oldNext = db.prepare('SELECT MIN(t) AS next FROM samples WHERE symbol = ? AND t > ?');
  return (symbol: string, after: number): number | null => {
    const old = legacyKeyOf(symbol);
    const a = (selectNext.get(symbol, after) as { next: number | null } | undefined)?.next;
    const b = old ? (oldNext.get(old, after) as { next: number | null } | undefined)?.next : null;
    if (typeof a === 'number' && typeof b === 'number') return Math.min(a, b);
    return typeof a === 'number' ? a : typeof b === 'number' ? b : null;
  };
}
export function prepareLatestSampleTime(db: DatabaseSync) {
  const selectLatest = db.prepare('SELECT t FROM leg_samples WHERE symbol = ? ORDER BY t DESC LIMIT 1');
  const oldLatest = db.prepare('SELECT t FROM samples WHERE symbol = ? ORDER BY t DESC LIMIT 1');
  return (symbol: string): number | null => {
    const newer = (selectLatest.get(symbol) as { t: number } | undefined)?.t;
    const old = legacyKeyOf(symbol);
    const older = old ? (oldLatest.get(old) as { t: number } | undefined)?.t : undefined;
    if (typeof newer === 'number' && typeof older === 'number') return Math.max(newer, older);
    return typeof newer === 'number' ? newer : typeof older === 'number' ? older : null;
  };
}
// 双流配对只存在于 leg_samples。每次沿主键找上一行 + gap 以后的第一行；不把中间样本或整行成交字段送到 JS。
export function prepareLiveRecommendationSamples(db: DatabaseSync) {
  const livePrices = db.prepare(`WITH RECURSIVE chosen(t) AS (
    SELECT min(t) FROM leg_samples WHERE symbol = :symbol AND t BETWEEN :start AND :end
    UNION ALL
    SELECT (SELECT min(s.t) FROM leg_samples s WHERE s.symbol = :symbol AND s.t BETWEEN chosen.t + :gap AND :end)
      FROM chosen WHERE t IS NOT NULL
  ) SELECT s.t, s.regime, s.ratio, s.a_bid0 AS aBid0, s.a_ask0 AS aAsk0, s.b_bid0 AS bBid0, s.b_ask0 AS bAsk0,
      s.a_bid1k AS aBid1k, s.a_ask1k AS aAsk1k, s.b_bid1k AS bBid1k, s.b_ask1k AS bAsk1k,
      s.a_bid100k AS aBid100k, s.a_ask100k AS aAsk100k, s.b_bid100k AS bBid100k, s.b_ask100k AS bAsk100k
    FROM chosen CROSS JOIN leg_samples s WHERE s.symbol = :symbol AND s.t = chosen.t ORDER BY chosen.t`);
  livePrices.setReturnArrays(true);
  // StatementSync 按列名逐行创建的对象会拖慢大批统计。只在这个固定投影按列序读，
  // 再以普通对象交回同一份 PriceSample，保留两侧缺档的 null。
  return (symbol: string, from: number, to: number, gapMs: number): PriceSample[] => {
    const rows: readonly unknown[] = livePrices.all({ symbol, start: from, end: to, gap: Math.max(1, gapMs) });
    return rows.map(decodePriceSampleTuple);
  };
}
export function prepareBaselineScan(db: DatabaseSync) {
  const baselineRange = db.prepare(`SELECT ${BASELINE_COLUMNS} FROM leg_samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t`);
  const oldBaselineRange = db.prepare(`SELECT ${OLD_BASELINE_COLUMNS} FROM samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t`);
  const seekBaseline = db.prepare(`SELECT ${BASELINE_COLUMNS} FROM leg_samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t LIMIT 1`);
  const oldSeekBaseline = db.prepare(`SELECT ${OLD_BASELINE_COLUMNS} FROM samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t LIMIT 1`);
  return (symbol: string, from: number, to: number, gapMs: number, each: (point: BaselinePoint) => boolean): void => {
    if (gapMs > 0) spacedRows(symbol, from, to, seekBaseline, oldSeekBaseline, row => each(baselineFromLeg(row)) ? gapMs : 1, row => each(baselineFromOld(row)) ? gapMs : 1);
    else for (const point of mergedRange(baselineRange, oldBaselineRange, symbol, from, to, baselineFromLeg, baselineFromOld)) each(point);
  };
}

// ---- 基线只用到的列（预热基线时不读整行） ----
const BASELINE_COLUMNS = 't, regime, ratio, a_bid0, a_ask0, b_bid0, b_ask0';
const OLD_BASELINE_COLUMNS = 't, regime, var_bid0, var_ask0, rh_bid0, rh_ask0';
const baselineFromLeg = (row: LegRow): BaselinePoint => ({ t: row.t as number, regime: row.regime as Regime, ratio: row.ratio as number, aBid0: row.a_bid0 as number, aAsk0: row.a_ask0 as number, bBid0: row.b_bid0 as number, bAsk0: row.b_ask0 as number });
const baselineFromOld = (row: LegRow): BaselinePoint => ({ t: row.t as number, regime: row.regime as Regime, ratio: 1, aBid0: row.var_bid0 as number, aAsk0: row.var_ask0 as number, bBid0: row.rh_bid0 as number, bAsk0: row.rh_ask0 as number });
/** 已结束实盘持仓按（配对、UTC 日、平仓原因、有没有成交、是否单腿）分组的一行。 */
/** sent：第一腿发出去过（没成交的记录用它区分「发出去没成交」与「发单前就放弃」；有成交的恒为真）。 */
export interface LiveSummaryRow { symbol: string; day: number; reason: string; traded: boolean; singleLeg: boolean; sent: boolean; count: number; netUsd: number; wins: number }

export function openVarLighterStore(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=2000; PRAGMA journal_size_limit=4194304; PRAGMA wal_autocheckpoint=0; PRAGMA cache_size=-2048; PRAGMA temp_store=FILE;
    CREATE TABLE IF NOT EXISTS samples (symbol TEXT NOT NULL, t INTEGER NOT NULL, received_at INTEGER NOT NULL, regime TEXT NOT NULL,
      var_mark REAL NOT NULL, var_bid0 REAL NOT NULL, var_ask0 REAL NOT NULL, var_bid1k REAL NOT NULL, var_ask1k REAL NOT NULL, var_bid100k REAL, var_ask100k REAL, var_funding REAL,
      rh_at INTEGER NOT NULL, rh_bid0 REAL NOT NULL, rh_ask0 REAL NOT NULL, rh_mark REAL, rh_index REAL, rh_funding REAL, rh_bid1k REAL, rh_ask1k REAL, rh_bid100k REAL, rh_ask100k REAL,
      rh_bid_rx REAL, rh_ask_rx REAL, var_bid_tk REAL, var_ask_tk REAL, var_tk_at REAL, legacy_aligned INTEGER,
      PRIMARY KEY (symbol, t)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS samples_t ON samples(t);
    CREATE TABLE IF NOT EXISTS paper_positions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS paper_trades (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, closed_at INTEGER NOT NULL, net_usd REAL NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS paper_trades_closed ON paper_trades(closed_at);
    CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, symbol TEXT, message TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS leg_samples (${legDefinition}, PRIMARY KEY (symbol, t)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS leg_samples_t ON leg_samples(t);
    CREATE TABLE IF NOT EXISTS leg_positions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS leg_trades (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, closed_at INTEGER NOT NULL, net_usd REAL NOT NULL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS leg_trades_closed ON leg_trades(closed_at);
    CREATE INDEX IF NOT EXISTS leg_trades_symbol ON leg_trades(symbol, closed_at);
    CREATE TABLE IF NOT EXISTS live_positions (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, state TEXT NOT NULL, opened_at INTEGER NOT NULL, closed_at INTEGER, net_usd REAL, json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS live_positions_state ON live_positions(state, closed_at);
    CREATE INDEX IF NOT EXISTS live_positions_symbol_closed ON live_positions(state, symbol, closed_at);
    CREATE TABLE IF NOT EXISTS account_snapshots (
      venue TEXT NOT NULL,
      account_hash TEXT NOT NULL,
      at INTEGER NOT NULL,
      equity REAL NOT NULL,
      collateral REAL NOT NULL,
      available REAL NOT NULL,
      unrealized_pnl REAL,
      positions INTEGER NOT NULL,
      PRIMARY KEY (venue, account_hash, at)
    );
    CREATE INDEX IF NOT EXISTS account_snapshots_at ON account_snapshots(at);
    CREATE TABLE IF NOT EXISTS entropy_fills (account_hash TEXT NOT NULL, tid INTEGER NOT NULL, oid INTEGER NOT NULL, cloid TEXT, time INTEGER NOT NULL,
      coin TEXT NOT NULL, side TEXT NOT NULL, dir TEXT, crossed INTEGER NOT NULL, px REAL NOT NULL, sz REAL NOT NULL, notional_usd REAL NOT NULL,
      fee_usd REAL NOT NULL, fee_token TEXT NOT NULL, builder_fee_usd REAL NOT NULL, closed_pnl REAL, live_position_id TEXT, live_purpose TEXT,
      assumed_fee_bps REAL, catalog_fee_bps REAL, deployer_fee_scale REAL, growth_mode TEXT,
      hl_cross_rate REAL, hl_referral_discount REAL, hl_staking_discount REAL, hype_price_usd REAL, recorded_at INTEGER NOT NULL,
      PRIMARY KEY (account_hash, tid)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS entropy_fills_account_time ON entropy_fills(account_hash, time);
    CREATE TABLE IF NOT EXISTS entropy_fee_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, account_hash TEXT NOT NULL, at INTEGER NOT NULL,
      user_cross_rate REAL, user_add_rate REAL, referral_discount REAL, staking_discount REAL, hype_price_usd REAL, assumed_fee_bps REAL);
    CREATE INDEX IF NOT EXISTS entropy_fee_snapshots_account_at ON entropy_fee_snapshots(account_hash, at);
    CREATE TABLE IF NOT EXISTS entropy_order_links (cloid TEXT PRIMARY KEY, account_hash TEXT NOT NULL, position_id TEXT NOT NULL, purpose TEXT NOT NULL,
      coin TEXT NOT NULL, assumed_fee_bps REAL, catalog_fee_bps REAL, deployer_fee_scale REAL, growth_mode TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS entropy_order_links_at ON entropy_order_links(at);
    CREATE TABLE IF NOT EXISTS scalp_orders (
      client_id INTEGER PRIMARY KEY,
      pair_key TEXT NOT NULL,
      role TEXT NOT NULL,
      side TEXT NOT NULL,
      qty REAL NOT NULL,
      filled_qty REAL NOT NULL,
      expected_price REAL NOT NULL,
      limit_price REAL NOT NULL,
      avg_price REAL,
      slippage_bps REAL,
      lead_move_bps REAL NOT NULL,
      signal_at INTEGER NOT NULL,
      sent_at INTEGER NOT NULL,
      ack_at INTEGER,
      confirm_at INTEGER NOT NULL,
      confirm_source TEXT NOT NULL,
      status TEXT NOT NULL,
      prep_ms REAL,
      http_ms REAL,
      total_ms REAL,
      submit_transport TEXT,
      ioc_miss INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS scalp_orders_sent ON scalp_orders(sent_at DESC, client_id DESC);
    CREATE INDEX IF NOT EXISTS scalp_orders_pair_sent ON scalp_orders(pair_key, sent_at DESC, client_id DESC);
    CREATE TABLE IF NOT EXISTS scalp_order_chain (
      client_id INTEGER PRIMARY KEY,
      chain_at INTEGER,
      source TEXT NOT NULL,
      status TEXT,
      tries INTEGER NOT NULL DEFAULT 0,
      checked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS scalp_link_hist (
      res INTEGER NOT NULL,
      bucket_at INTEGER NOT NULL,
      metric TEXT NOT NULL,
      n INTEGER NOT NULL,
      min_val REAL NOT NULL,
      max_val REAL NOT NULL,
      bins TEXT NOT NULL,
      PRIMARY KEY (res, bucket_at, metric)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS scalp_link_hist_metric ON scalp_link_hist(res, metric, bucket_at);
    CREATE TABLE IF NOT EXISTS scalp_trades (
      id TEXT PRIMARY KEY,
      pair_key TEXT NOT NULL,
      symbol TEXT NOT NULL,
      entropy_symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      opened_at INTEGER NOT NULL,
      closed_at INTEGER NOT NULL,
      qty REAL NOT NULL,
      entry_price REAL NOT NULL,
      exit_price REAL NOT NULL,
      notional_usd REAL NOT NULL,
      gross_usd REAL NOT NULL,
      fees_usd REAL NOT NULL,
      gross_fees_usd REAL NOT NULL,
      rebate_usd REAL NOT NULL,
      net_before_rebate_usd REAL NOT NULL,
      net_before_rebate_bps REAL NOT NULL,
      net_usd REAL NOT NULL,
      net_bps REAL NOT NULL,
      reason TEXT NOT NULL,
      estimated INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS scalp_trades_closed ON scalp_trades(closed_at ASC, id ASC);
    CREATE INDEX IF NOT EXISTS scalp_trades_pair_closed ON scalp_trades(pair_key, closed_at ASC, id ASC);
    CREATE TABLE IF NOT EXISTS maker_orders (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      role TEXT NOT NULL,
      strictness TEXT NOT NULL,
      qty REAL NOT NULL,
      filled_qty REAL,
      hedged_qty REAL,
      quote_price REAL NOT NULL,
      pred_fair_e REAL NOT NULL,
      ref_micro_b REAL NOT NULL,
      ref_lighter_mid REAL NOT NULL,
      queue_ahead_sz REAL NOT NULL,
      status TEXT NOT NULL,
      cancel_reason TEXT,
      touched INTEGER NOT NULL DEFAULT 0,
      sim_place_ms INTEGER NOT NULL,
      sim_cancel_ms INTEGER NOT NULL,
      sim_notify_ms INTEGER NOT NULL,
      sim_hedge_ms INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      resting_at INTEGER,
      cancel_req_at INTEGER,
      done_at INTEGER,
      fill_price REAL,
      hedge_expected_px REAL,
      hedge_price REAL,
      hedge_at INTEGER,
      hedge_slip_bps REAL,
      cancel_total_ms INTEGER,
      markout_1s_bps REAL,
      markout_3s_bps REAL,
      markout_10s_bps REAL,
      markout_l1s_bps REAL,
      markout_l3s_bps REAL,
      markout_l10s_bps REAL,
      note TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS maker_orders_created ON maker_orders(created_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS maker_orders_pair_created ON maker_orders(pair_key, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS maker_trades (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      pair_key TEXT NOT NULL,
      symbol TEXT NOT NULL,
      side TEXT NOT NULL,
      strictness TEXT NOT NULL,
      qty REAL NOT NULL,
      notional_usd REAL NOT NULL,
      opened_at INTEGER NOT NULL,
      closed_at INTEGER NOT NULL,
      entry_price_e REAL NOT NULL,
      entry_price_l REAL NOT NULL,
      exit_price_e REAL NOT NULL,
      exit_price_l REAL NOT NULL,
      gross_usd REAL NOT NULL,
      fees_usd REAL NOT NULL,
      gross_fees_usd REAL NOT NULL,
      rebate_usd REAL NOT NULL,
      net_before_rebate_usd REAL NOT NULL,
      net_usd REAL NOT NULL,
      reason TEXT NOT NULL,
      markout_1s_bps REAL,
      markout_3s_bps REAL,
      markout_10s_bps REAL
    );
    CREATE INDEX IF NOT EXISTS maker_trades_closed ON maker_trades(closed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS maker_trades_pair_closed ON maker_trades(pair_key, closed_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS events_at ON events(at);
    CREATE INDEX IF NOT EXISTS events_kind_id ON events(kind, id);`);
    // v0.81.0、v0.82.0 给旧表加的可空列；新版本不再写旧表，但旧库可能还没有这些列（读旧样本时按列名读）。
    db.exec('BEGIN IMMEDIATE');
    const existing = new Set((db.prepare('PRAGMA table_info(samples)').all() as { name: string }[]).map(column => column.name));
    if (!existing.has('legacy_aligned')) {
      // 只有从未加过判断盘口列的旧表才一次性登记现有行。默认 NULL 让回退后的新行保守地保持未知。
      const preLive = ['rh_bid_rx', 'rh_ask_rx', 'var_bid_tk', 'var_ask_tk', 'var_tk_at'].every(column => !existing.has(column));
      db.exec('ALTER TABLE samples ADD COLUMN legacy_aligned INTEGER');
      if (preLive) db.exec('UPDATE samples SET legacy_aligned = 1');
    }
    for (const column of ['rh_bid_rx', 'rh_ask_rx', 'var_bid_tk', 'var_ask_tk', 'var_tk_at']) if (!existing.has(column)) db.exec(`ALTER TABLE samples ADD COLUMN ${column} REAL`);
    // 旧两腿表按列名读写。只添可空列，保留历史缺证状态，也兼容旧版本继续写入。
    const legColumns = new Set((db.prepare('PRAGMA table_info(leg_samples)').all() as { name: string }[]).map(column => column.name));
    for (const field of LEG_FIELDS) {
      const column = snake(field);
      if (!legColumns.has(column)) db.exec(`ALTER TABLE leg_samples ADD COLUMN ${column} ${columnType(field)}`);
    }
    const orderColumns = new Set(db.prepare('PRAGMA table_info(maker_orders)').all().map(row => row.name));
    for (const column of ['filled_qty', 'hedged_qty']) {
      if (!orderColumns.has(column)) db.exec(`ALTER TABLE maker_orders ADD COLUMN ${column} REAL`);
    }
    db.exec('COMMIT');
    // 返佣对账凭证表独立建立：建表失败只让该功能显示不可用，不拖垮主库。
    let rebateTables: RebateLedgerTables | null = null, rebateTablesError: string | null = null;
    try { rebateTables = openRebateLedgerTables(db); } catch (error) { rebateTablesError = error instanceof Error ? error.message : String(error); }
  const insertSample = db.prepare(`INSERT OR IGNORE INTO leg_samples(${LEG_COLUMNS.join(', ')}) VALUES (${LEG_COLUMNS.map(() => '?').join(', ')})`);
  const sampleRange = prepareSampleRange(db);
  const liveRecommendationSamples = prepareLiveRecommendationSamples(db);
  const baselineScan = prepareBaselineScan(db);
  const seekSample = db.prepare(`SELECT ${LEG_COLUMNS.join(', ')} FROM leg_samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t LIMIT 1`);
  const oldSeekSample = db.prepare(`SELECT ${OLD_COLUMNS.join(', ')} FROM samples WHERE symbol = ? AND t >= ? AND t <= ? ORDER BY t LIMIT 1`);
  const selectAfter = db.prepare(`SELECT ${LEG_COLUMNS.join(', ')} FROM leg_samples WHERE symbol = ? AND t > ? ORDER BY t LIMIT ?`);
  const selectLatest = db.prepare(`SELECT ${LEG_COLUMNS.join(', ')} FROM leg_samples WHERE symbol = ? ORDER BY t DESC LIMIT 1`);
  const countSince = db.prepare('SELECT COUNT(*) AS n FROM leg_samples WHERE symbol = ? AND t >= ?');
  const firstSample = db.prepare('SELECT MIN(t) AS first FROM leg_samples');
  const firstOf = db.prepare('SELECT MIN(t) AS first FROM leg_samples WHERE symbol = ?');
  const pruneBatch = db.prepare('DELETE FROM leg_samples WHERE (symbol, t) IN (SELECT symbol, t FROM leg_samples WHERE t < ? ORDER BY t LIMIT ?)');
  const oldAfter = db.prepare(`SELECT ${OLD_COLUMNS.join(', ')} FROM samples WHERE symbol = ? AND t > ? ORDER BY t LIMIT ?`);
  const oldLatest = db.prepare(`SELECT ${OLD_COLUMNS.join(', ')} FROM samples WHERE symbol = ? ORDER BY t DESC LIMIT 1`);
  const oldCount = db.prepare('SELECT COUNT(*) AS n FROM samples WHERE symbol = ? AND t >= ? AND NOT EXISTS (SELECT 1 FROM leg_samples WHERE symbol = ? AND t = samples.t)');
  const oldFirst = db.prepare('SELECT MIN(t) AS first FROM samples');
  const oldFirstOf = db.prepare('SELECT MIN(t) AS first FROM samples WHERE symbol = ?');
  const oldPrune = db.prepare('DELETE FROM samples WHERE (symbol, t) IN (SELECT symbol, t FROM samples WHERE t < ? ORDER BY t LIMIT ?)');
  const upsertPosition = db.prepare('INSERT INTO leg_positions(id, symbol, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json');
  const deletePosition = db.prepare('DELETE FROM leg_positions WHERE id = ?');
  const allPositions = db.prepare('SELECT json FROM leg_positions');
  const insertTrade = db.prepare('INSERT OR IGNORE INTO leg_trades(id, symbol, closed_at, net_usd, json) VALUES (?, ?, ?, ?, ?)');
  const recentTrades = db.prepare('SELECT json FROM leg_trades ORDER BY closed_at DESC LIMIT ?');
  const tradesSince = db.prepare('SELECT json FROM leg_trades WHERE closed_at >= ? ORDER BY closed_at');
  const symbolTrades = db.prepare('SELECT json FROM leg_trades WHERE symbol = ? AND closed_at >= ? ORDER BY closed_at');
  const tradeTotals = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(net_usd), 0) AS net, SUM(CASE WHEN net_usd > 0 THEN 1 ELSE 0 END) AS wins, MIN(closed_at) AS first FROM leg_trades');
  const netSince = db.prepare('SELECT COALESCE(SUM(net_usd), 0) AS net FROM leg_trades WHERE closed_at >= ?');
  // 实盘（docs/dexspread.md 第 13 节）：新表，旧版本不读不写。未结束与已结束的实盘持仓都在这张表里，清空模拟盘不动它。
  const upsertLive = db.prepare('INSERT INTO live_positions(id, symbol, state, opened_at, closed_at, net_usd, json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, closed_at = excluded.closed_at, net_usd = excluded.net_usd, json = excluded.json');
  const deleteLiveStmt = db.prepare('DELETE FROM live_positions WHERE id = ?');
  const liveActive = db.prepare("SELECT json FROM live_positions WHERE state <> 'closed' ORDER BY opened_at");
  const liveStatus = db.prepare('SELECT state FROM live_positions WHERE id = ?');
  const liveClosed = db.prepare("SELECT json FROM live_positions WHERE state = 'closed' ORDER BY closed_at DESC LIMIT ?");
  // §79 24h 单配对遥测专项查询：全部成交记录不受 not_filled 或他配对 400 条上限挤出，仅对未成交空单做有界截断。
  const liveArbSymbolSince = db.prepare(`SELECT json FROM (
    SELECT closed_at, json FROM live_positions
    WHERE state = 'closed' AND symbol = ? AND closed_at >= ? AND json_extract(json, '$.strategy.arb') = 1
      AND (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0)
    UNION ALL
    SELECT closed_at, json FROM (
      SELECT closed_at, json FROM live_positions
      WHERE state = 'closed' AND symbol = ? AND closed_at >= ? AND json_extract(json, '$.strategy.arb') = 1
        AND NOT (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0)
      ORDER BY closed_at DESC LIMIT 500
    )
  ) ORDER BY closed_at ASC`);
  const liveArbTotalsStmt = db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN closed_at >= ? THEN net_usd ELSE 0 END), 0) AS today_net,
    COALESCE(SUM(net_usd), 0) AS total_net,
    COALESCE(SUM(CASE WHEN json_extract(json, '$.a.qty') > 0 AND json_extract(json, '$.b.qty') > 0 AND json_extract(json, '$.a.exitQty') > 0 AND json_extract(json, '$.b.exitQty') > 0 THEN 1 ELSE 0 END), 0) AS trades,
    COALESCE(SUM(CASE WHEN json_extract(json, '$.a.qty') > 0 AND json_extract(json, '$.b.qty') > 0 AND json_extract(json, '$.a.exitQty') > 0 AND json_extract(json, '$.b.exitQty') > 0 AND net_usd > 0 THEN 1 ELSE 0 END), 0) AS wins
    FROM live_positions
    WHERE state = 'closed' AND closed_at IS NOT NULL
      AND json_extract(json, '$.strategy.arb') = 1
      AND (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0)
      AND net_usd IS NOT NULL`);
  const liveNetSince = db.prepare("SELECT COALESCE(SUM(net_usd), 0) AS net FROM live_positions WHERE state = 'closed' AND closed_at >= ?");
  // 往日已减仓的部分归到当时的日子；没有 exitDay 的旧记录仍按结清日计整笔。
  const liveClosedNet = db.prepare(`SELECT COUNT(*) - COUNT(net_usd) AS missing, COALESCE(SUM(net_usd - CASE
      WHEN json_extract(json, '$.exitDay.startMs') = $from THEN json_extract(json, '$.exitDay.before')
      WHEN json_extract(json, '$.exitDay.startMs') < $from THEN net_usd ELSE 0 END), 0) AS net
    FROM live_positions WHERE state = 'closed' AND closed_at >= $from AND closed_at < $to`);
  const liveTotals = db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(net_usd), 0) AS net, SUM(CASE WHEN net_usd > 0 THEN 1 ELSE 0 END) AS wins FROM live_positions WHERE state = 'closed' AND (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0)");
  const liveTradedClosed = db.prepare("SELECT json FROM live_positions WHERE state = 'closed' AND (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0) ORDER BY closed_at DESC LIMIT ?");
  const liveSummary = db.prepare(`SELECT symbol, CAST(closed_at / 86400000 AS INTEGER) AS day, COALESCE(json_extract(json, '$.closeReason'), '') AS reason,
    (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0) AS traded, COALESCE(json_extract(json, '$.singleLeg'), 0) AS single,
    (json_extract(json, '$.a.qty') > 0 OR json_extract(json, '$.b.qty') > 0 OR instr(COALESCE(json_extract(json, '$.note'), ''), '${FIRST_LEG_MISSED_NOTE}') > 0
      OR EXISTS (SELECT 1 FROM json_each(live_positions.json, '$.orders') AS sent_order WHERE json_extract(sent_order.value, '$.role') = 'openA' AND COALESCE(json_extract(sent_order.value, '$.notSent'), 0) != 1)) AS sent,
    COUNT(*) AS n, COALESCE(SUM(net_usd), 0) AS net, SUM(CASE WHEN net_usd > 0 THEN 1 ELSE 0 END) AS wins
    FROM live_positions WHERE state = 'closed' AND closed_at IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6`);
  const insertEvent = db.prepare('INSERT INTO events(at, kind, symbol, message) VALUES (?, ?, ?, ?)');
  const recentEvents = db.prepare('SELECT id, at, kind, symbol, message FROM events ORDER BY id DESC LIMIT ?');
  const recentEventsByKind = db.prepare('SELECT id, at, kind, symbol, message FROM events WHERE kind = ? ORDER BY id DESC LIMIT ?');
  const pruneEventsBatch = db.prepare('DELETE FROM events WHERE id IN (SELECT id FROM events WHERE at < ? LIMIT ?)');
  const insertSnapshot = db.prepare('INSERT OR IGNORE INTO account_snapshots(venue, account_hash, at, equity, collateral, available, unrealized_pnl, positions) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const selectSnapshots = db.prepare('SELECT venue, account_hash AS accountHash, at, equity, collateral, available, unrealized_pnl AS unrealizedPnl, positions FROM account_snapshots WHERE venue = ? AND account_hash = ? AND at >= ? ORDER BY at');
  const selectEquity = db.prepare('SELECT at AS t, equity FROM account_snapshots WHERE venue = ? AND account_hash = ? AND at >= ? ORDER BY at');
  const snapshotBounds = db.prepare(`SELECT
    (SELECT at FROM account_snapshots WHERE venue=$venue AND account_hash=$hash AND at >= $since ORDER BY at LIMIT 1) AS first,
    (SELECT at FROM account_snapshots WHERE venue=$venue AND account_hash=$hash AND at >= $since ORDER BY at DESC LIMIT 1) AS last`);
  const roundQueries = new Map<number, RangeStatement>();
  // 将各账户的时间索引倒序归并，找到两个完整轮次就停止。单独扫描采样偏早的场所可能翻完整月才找到轮末。
  function roundQuery(count: number): RangeStatement {
    const known = roundQueries.get(count);
    if (known) return known;
    const indices = Array.from({ length: count }, (_, i) => i);
    const targets = indices.map(i => `($v${i}, $h${i})`).join(', ');
    const sources = indices.map(i => `SELECT at FROM account_snapshots WHERE venue=$v${i} AND account_hash=$h${i} AND at BETWEEN $lower AND $upper`);
    const stmt = db.prepare(`WITH targets(v,h) AS (VALUES ${targets}),
      candidates(t) AS (${sources.join(' UNION ')} ORDER BY 1 DESC LIMIT -1)
      SELECT t FROM candidates WHERE NOT EXISTS (
        SELECT 1 FROM targets WHERE NOT EXISTS (SELECT 1 FROM account_snapshots AS a
          WHERE a.venue=targets.v AND a.account_hash=targets.h AND a.at BETWEEN MAX($since,t-$stale) AND t)
      ) AND NOT EXISTS (
        SELECT 1 FROM targets WHERE EXISTS (SELECT 1 FROM account_snapshots AS b
          WHERE b.venue=targets.v AND b.account_hash=targets.h AND b.at > t AND b.at <= t+$merge)
      ) LIMIT 2`);
    roundQueries.set(count, stmt);
    return stmt;
  }
  const externalVersion = db.prepare('PRAGMA data_version');
  const snapshotRevisions = new Map<string, number>();
  let pruneRevision = 0;
  let closedLiveRev = 0;
  let entropyFillRev = 0;
  const pruneSnapshots = db.prepare('DELETE FROM account_snapshots WHERE at < ?');
  const readState = db.prepare('SELECT json FROM state WHERE key = ?');
  const readCommandIdentity = db.prepare(`
    SELECT key, json_extract(valid_json, '$.subject') AS subject,
      json_extract(valid_json, '$.operation') AS operation,
      json_extract(valid_json, '$.fingerprint') AS fingerprint
    FROM (
      SELECT key, CASE WHEN json_valid(json) THEN json END AS valid_json
      FROM state WHERE key IN (?, ?) ORDER BY key = ? DESC LIMIT 1
    )
  `);
  const writeState = db.prepare('INSERT INTO state(key, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at');
  const pruneCommandStatesStmt = db.prepare(`UPDATE state SET json = json_remove(json, '$.result') WHERE key IN (
    SELECT key FROM state
    WHERE (key LIKE 'dexCommand:v1:%' OR key LIKE 'dexCommandReduction:v1:%'
      OR key LIKE 'dexCommand:v2:%' OR key LIKE 'dexCommandReduction:v2:%')
      AND updated_at < ?
      AND json_valid(json) AND json_type(json, '$.result') IS NOT NULL
      AND (json_extract(json, '$.receipt') IS NOT NULL OR json_extract(json, '$.rejected') IS NOT NULL)
    ORDER BY updated_at ASC
    LIMIT ?
  )`);
  const upsertEntropyLink = db.prepare('INSERT INTO entropy_order_links(cloid, account_hash, position_id, purpose, coin, assumed_fee_bps, catalog_fee_bps, deployer_fee_scale, growth_mode, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(cloid) DO UPDATE SET account_hash = excluded.account_hash, position_id = excluded.position_id, purpose = excluded.purpose, coin = excluded.coin, assumed_fee_bps = excluded.assumed_fee_bps, catalog_fee_bps = excluded.catalog_fee_bps, deployer_fee_scale = excluded.deployer_fee_scale, growth_mode = excluded.growth_mode, at = excluded.at');
  const selectEntropyLink = db.prepare('SELECT cloid, account_hash, position_id, purpose, coin, assumed_fee_bps, catalog_fee_bps, deployer_fee_scale, growth_mode, at FROM entropy_order_links WHERE cloid = ?');
  const pruneEntropyLinks = db.prepare('DELETE FROM entropy_order_links WHERE at < ?');
  const insertEntropyFill = db.prepare(`INSERT OR IGNORE INTO entropy_fills(
    account_hash, tid, oid, cloid, time, coin, side, dir, crossed, px, sz, notional_usd, fee_usd, fee_token, builder_fee_usd, closed_pnl,
    live_position_id, live_purpose, assumed_fee_bps, catalog_fee_bps, deployer_fee_scale, growth_mode,
    hl_cross_rate, hl_referral_discount, hl_staking_discount, hype_price_usd, recorded_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const backfillEntropyFillHype = db.prepare('UPDATE entropy_fills SET hype_price_usd = ? WHERE account_hash = ? AND tid = ? AND hype_price_usd IS NULL');
  const selectEntropyFillsMissingHype = db.prepare('SELECT tid, time FROM entropy_fills WHERE account_hash = ? AND hype_price_usd IS NULL AND time >= ? ORDER BY time DESC LIMIT ?');
  const selectEntropyFills = db.prepare(`SELECT account_hash, tid, oid, cloid, time, coin, side, dir, crossed, px, sz, notional_usd, fee_usd, fee_token, builder_fee_usd, closed_pnl,
    live_position_id, live_purpose, assumed_fee_bps, catalog_fee_bps, deployer_fee_scale, growth_mode,
    hl_cross_rate, hl_referral_discount, hl_staking_discount, hype_price_usd, recorded_at
    FROM entropy_fills WHERE account_hash = ? AND time >= ? AND time <= ? ORDER BY time DESC, tid DESC LIMIT ?`);
  const selectEntropyFillsAll = db.prepare(`SELECT account_hash, tid, oid, cloid, time, coin, side, dir, crossed, px, sz, notional_usd, fee_usd, fee_token, builder_fee_usd, closed_pnl,
    live_position_id, live_purpose, assumed_fee_bps, catalog_fee_bps, deployer_fee_scale, growth_mode,
    hl_cross_rate, hl_referral_discount, hl_staking_discount, hype_price_usd, recorded_at
    FROM entropy_fills WHERE account_hash = ? AND time >= ? AND time <= ? ORDER BY time DESC, tid DESC`);
  const selectEntropyNextFillTime = db.prepare('SELECT MIN(time) AS next FROM entropy_fills WHERE account_hash = ? AND time > ?');
  // 返佣对账（docs/varlighter.md 第 14 节）：在 SQLite 里聚合，不把整期成交行送到 JS。取模求和只为得到不溢出的变化摘要。
  const selectEntropyFillAggregate = db.prepare(`SELECT COUNT(*) AS fills,
    TOTAL(notional_usd) AS notional,
    TOTAL(CASE WHEN fee_token = 'USDC' THEN fee_usd ELSE 0 END) AS usdc_fee,
    TOTAL(CASE WHEN fee_token = 'USDC' AND fee_usd > 0 THEN fee_usd ELSE 0 END) AS usdc_fee_positive,
    TOTAL(CASE WHEN fee_token = 'USDC' THEN notional_usd ELSE 0 END) AS usdc_notional,
    TOTAL(CASE WHEN fee_token = 'USDC' THEN 0 ELSE 1 END) AS non_usdc,
    TOTAL(CASE WHEN hype_price_usd > 0 THEN notional_usd * hype_price_usd ELSE 0 END) AS hype_weighted,
    TOTAL(CASE WHEN hype_price_usd > 0 THEN notional_usd ELSE 0 END) AS hype_notional,
    TOTAL(tid % 1000000007) AS tid_sum, TOTAL(time % 1000000007) AS time_sum, TOTAL(fee_usd) AS fee_sum
    FROM entropy_fills WHERE account_hash = ? AND time >= ? AND time <= ?`);
  const selectEntropyFillPrints = db.prepare('SELECT tid, time, coin, notional_usd, fee_usd, fee_token FROM entropy_fills WHERE account_hash = ? AND time >= ? AND time <= ? ORDER BY tid ASC');
  const selectEntropyFirstFillTimes = db.prepare(`SELECT cloid, MIN(time) AS time FROM entropy_fills
    WHERE account_hash = ? AND time >= ? AND cloid IS NOT NULL GROUP BY cloid ORDER BY time DESC LIMIT ?`);
  const insertEntropySnapshot = db.prepare('INSERT INTO entropy_fee_snapshots(account_hash, at, user_cross_rate, user_add_rate, referral_discount, staking_discount, hype_price_usd, assumed_fee_bps) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const selectLatestEntropySnapshot = db.prepare('SELECT id, account_hash, at, user_cross_rate, user_add_rate, referral_discount, staking_discount, hype_price_usd, assumed_fee_bps FROM entropy_fee_snapshots WHERE account_hash = ? ORDER BY id DESC LIMIT 1');
  // 剥头皮全链路下单与链路延时遥测（docs/dexspread.md 第 57 节）：新表，旧版本不读不写。
  const upsertScalpOrderStmt = db.prepare(`INSERT INTO scalp_orders(
    client_id, pair_key, role, side, qty, filled_qty, expected_price, limit_price, avg_price, slippage_bps,
    lead_move_bps, signal_at, sent_at, ack_at, confirm_at, confirm_source, status, prep_ms, http_ms, total_ms, submit_transport, ioc_miss
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(client_id) DO UPDATE SET
    pair_key = excluded.pair_key, role = excluded.role, side = excluded.side, qty = excluded.qty, filled_qty = excluded.filled_qty,
    expected_price = excluded.expected_price, limit_price = excluded.limit_price, avg_price = excluded.avg_price, slippage_bps = excluded.slippage_bps,
    lead_move_bps = excluded.lead_move_bps, signal_at = excluded.signal_at, sent_at = excluded.sent_at, ack_at = excluded.ack_at,
    confirm_at = excluded.confirm_at, confirm_source = excluded.confirm_source, status = excluded.status,
    prep_ms = excluded.prep_ms, http_ms = excluded.http_ms, total_ms = excluded.total_ms, submit_transport = excluded.submit_transport, ioc_miss = excluded.ioc_miss`);
  const insertIgnoreScalpOrderStmt = db.prepare(`INSERT OR IGNORE INTO scalp_orders(
    client_id, pair_key, role, side, qty, filled_qty, expected_price, limit_price, avg_price, slippage_bps,
    lead_move_bps, signal_at, sent_at, ack_at, confirm_at, confirm_source, status, prep_ms, http_ms, total_ms, submit_transport, ioc_miss
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const selectScalpSummaryAll = db.prepare(`SELECT o.role, o.filled_qty, o.slippage_bps, o.sent_at, o.confirm_at, o.prep_ms, o.http_ms, o.total_ms, o.ioc_miss, o.status, o.ack_at, c.chain_at
    FROM scalp_orders o LEFT JOIN scalp_order_chain c ON c.client_id = o.client_id WHERE o.sent_at >= ? AND o.sent_at <= ? ORDER BY o.sent_at DESC, o.client_id DESC LIMIT ?`);
  const selectScalpSummaryPair = db.prepare(`SELECT o.role, o.filled_qty, o.slippage_bps, o.sent_at, o.confirm_at, o.prep_ms, o.http_ms, o.total_ms, o.ioc_miss, o.status, o.ack_at, c.chain_at
    FROM scalp_orders o LEFT JOIN scalp_order_chain c ON c.client_id = o.client_id WHERE o.pair_key = ? AND o.sent_at >= ? AND o.sent_at <= ? ORDER BY o.sent_at DESC, o.client_id DESC LIMIT ?`);
  const countScalpOrdersAll = db.prepare('SELECT COUNT(*) AS n FROM scalp_orders WHERE sent_at >= ? AND sent_at <= ?');
  const countScalpOrdersPair = db.prepare('SELECT COUNT(*) AS n FROM scalp_orders WHERE pair_key = ? AND sent_at >= ? AND sent_at <= ?');
  const selectScalpOrdersAll = db.prepare(`SELECT o.client_id, o.pair_key, o.role, o.side, o.qty, o.filled_qty, o.expected_price, o.limit_price, o.avg_price, o.slippage_bps,
    o.lead_move_bps, o.signal_at, o.sent_at, o.ack_at, o.confirm_at, o.confirm_source, o.status, o.prep_ms, o.http_ms, o.total_ms, o.submit_transport, o.ioc_miss,
    c.chain_at, c.source AS chain_source
    FROM scalp_orders o LEFT JOIN scalp_order_chain c ON c.client_id = o.client_id WHERE o.sent_at >= ? AND o.sent_at <= ? ORDER BY o.sent_at DESC, o.client_id DESC LIMIT ?`);
  const selectScalpOrdersPair = db.prepare(`SELECT o.client_id, o.pair_key, o.role, o.side, o.qty, o.filled_qty, o.expected_price, o.limit_price, o.avg_price, o.slippage_bps,
    o.lead_move_bps, o.signal_at, o.sent_at, o.ack_at, o.confirm_at, o.confirm_source, o.status, o.prep_ms, o.http_ms, o.total_ms, o.submit_transport, o.ioc_miss,
    c.chain_at, c.source AS chain_source
    FROM scalp_orders o LEFT JOIN scalp_order_chain c ON c.client_id = o.client_id WHERE o.pair_key = ? AND o.sent_at >= ? AND o.sent_at <= ? ORDER BY o.sent_at DESC, o.client_id DESC LIMIT ?`);
  const earliestScalpOrderAll = db.prepare('SELECT MIN(sent_at) AS first FROM scalp_orders');
  const earliestScalpOrderPair = db.prepare('SELECT MIN(sent_at) AS first FROM scalp_orders WHERE pair_key = ?');
  const pruneScalpOrdersStmt = db.prepare('DELETE FROM scalp_orders WHERE client_id IN (SELECT client_id FROM scalp_orders WHERE sent_at < ? ORDER BY sent_at LIMIT ?)');
  // 剥头皮订单的上链时刻（docs/dexspread.md 第 65 节）：新表，旧版本不读不写；订单清掉后这里的行随后清。
  const selectScalpChainTodo = db.prepare(`SELECT o.client_id, o.sent_at, o.filled_qty, COALESCE(c.tries, 0) AS tries
    FROM scalp_orders o LEFT JOIN scalp_order_chain c ON c.client_id = o.client_id
    WHERE o.sent_at >= ? AND o.sent_at <= ? AND (c.client_id IS NULL OR (c.chain_at IS NULL AND c.tries < ? AND c.checked_at <= ?))
    ORDER BY o.sent_at DESC, o.client_id DESC LIMIT ?`);
  const upsertScalpChainStmt = db.prepare(`INSERT INTO scalp_order_chain(client_id, chain_at, source, status, tries, checked_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(client_id) DO UPDATE SET chain_at = excluded.chain_at, source = excluded.source, status = excluded.status, tries = excluded.tries, checked_at = excluded.checked_at`);
  const pruneScalpChainStmt = db.prepare('DELETE FROM scalp_order_chain WHERE client_id IN (SELECT c.client_id FROM scalp_order_chain c LEFT JOIN scalp_orders o ON o.client_id = c.client_id WHERE o.client_id IS NULL LIMIT ?)');
  const selectLinkHistOne = db.prepare('SELECT res, bucket_at, metric, n, min_val, max_val, bins FROM scalp_link_hist WHERE res = ? AND bucket_at = ? AND metric = ?');
  const upsertLinkHistStmt = db.prepare(`INSERT INTO scalp_link_hist(res, bucket_at, metric, n, min_val, max_val, bins) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(res, bucket_at, metric) DO UPDATE SET n = excluded.n, min_val = excluded.min_val, max_val = excluded.max_val, bins = excluded.bins`);
  const selectLinkHistRange = db.prepare('SELECT res, bucket_at, metric, n, min_val, max_val, bins FROM scalp_link_hist WHERE res = ? AND bucket_at >= ? AND bucket_at <= ? ORDER BY bucket_at');
  const earliestLinkHistMetric = db.prepare('SELECT MIN(bucket_at) AS first FROM scalp_link_hist WHERE res = 60 AND metric = ?');
  const earliestLinkHistMetricInRange = db.prepare('SELECT MIN(bucket_at) AS first FROM scalp_link_hist WHERE res = 60 AND metric = ? AND bucket_at >= ? AND bucket_at <= ?');
  const pruneLinkHistBatchStmt = db.prepare('DELETE FROM scalp_link_hist WHERE (res, bucket_at, metric) IN (SELECT res, bucket_at, metric FROM scalp_link_hist WHERE res = ? AND bucket_at < ? ORDER BY bucket_at LIMIT ?)');
  // 剥头皮 90 天平仓流水与盈利曲线（docs/dexspread.md 第 61 节）：新表，旧版本不读不写。
  const scalpTradeColumns = `id, pair_key, symbol, entropy_symbol, side, opened_at, closed_at, qty, entry_price, exit_price,
    notional_usd, gross_usd, fees_usd, gross_fees_usd, rebate_usd, net_before_rebate_usd, net_before_rebate_bps, net_usd, net_bps, reason, estimated`;
  const upsertScalpTradeStmt = db.prepare(`INSERT INTO scalp_trades(${scalpTradeColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      pair_key = excluded.pair_key, symbol = excluded.symbol, entropy_symbol = excluded.entropy_symbol, side = excluded.side,
      opened_at = excluded.opened_at, closed_at = excluded.closed_at, qty = excluded.qty, entry_price = excluded.entry_price,
      exit_price = excluded.exit_price, notional_usd = excluded.notional_usd, gross_usd = excluded.gross_usd, fees_usd = excluded.fees_usd,
      gross_fees_usd = excluded.gross_fees_usd, rebate_usd = excluded.rebate_usd, net_before_rebate_usd = excluded.net_before_rebate_usd,
      net_before_rebate_bps = excluded.net_before_rebate_bps, net_usd = excluded.net_usd, net_bps = excluded.net_bps,
      reason = excluded.reason, estimated = excluded.estimated`);
  const insertIgnoreScalpTradeStmt = db.prepare(`INSERT OR IGNORE INTO scalp_trades(${scalpTradeColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const selectScalpTradesAscAll = db.prepare(`SELECT ${scalpTradeColumns} FROM scalp_trades WHERE closed_at >= ? AND closed_at <= ? ORDER BY closed_at ASC, id ASC LIMIT ?`);
  const selectScalpTradesAscPair = db.prepare(`SELECT ${scalpTradeColumns} FROM scalp_trades WHERE pair_key = ? AND closed_at >= ? AND closed_at <= ? ORDER BY closed_at ASC, id ASC LIMIT ?`);
  const selectScalpTradesDescAll = db.prepare(`SELECT ${scalpTradeColumns} FROM scalp_trades WHERE closed_at >= ? AND closed_at <= ? ORDER BY closed_at DESC, id DESC LIMIT ?`);
  const selectScalpTradesDescPair = db.prepare(`SELECT ${scalpTradeColumns} FROM scalp_trades WHERE pair_key = ? AND closed_at >= ? AND closed_at <= ? ORDER BY closed_at DESC, id DESC LIMIT ?`);
  const countScalpTradesAll = db.prepare('SELECT COUNT(*) AS n FROM scalp_trades WHERE closed_at >= ? AND closed_at <= ?');
  const countScalpTradesPair = db.prepare('SELECT COUNT(*) AS n FROM scalp_trades WHERE pair_key = ? AND closed_at >= ? AND closed_at <= ?');
  const earliestScalpTradeAll = db.prepare('SELECT MIN(closed_at) AS first FROM scalp_trades');
  const earliestScalpTradePair = db.prepare('SELECT MIN(closed_at) AS first FROM scalp_trades WHERE pair_key = ?');
  const selectScalpTradePairs = db.prepare('SELECT pair_key FROM scalp_trades GROUP BY pair_key ORDER BY COUNT(*) DESC, pair_key ASC');
  const pruneScalpTradesStmt = db.prepare('DELETE FROM scalp_trades WHERE id IN (SELECT id FROM scalp_trades WHERE closed_at < ? ORDER BY closed_at ASC, id ASC LIMIT ?)');
  const scalpTradeParams = (t: StoredScalpTrade) => [
    t.id, t.pairKey, t.symbol, t.entropySymbol, t.side, t.openedAt, t.closedAt, t.qty, t.entryPrice, t.exitPrice,
    t.notionalUsd, t.grossUsd, t.feesUsd, t.grossFeesUsd, t.rebateUsd, t.netBeforeRebateUsd, t.netBeforeRebateBps,
    t.netUsd, t.netBps, t.reason, t.estimated ? 1 : 0,
  ] as const;
  const mapScalpTrade = (row: Record<string, unknown>): StoredScalpTrade => ({
    id: row.id as string,
    pairKey: row.pair_key as string,
    symbol: row.symbol as string,
    entropySymbol: row.entropy_symbol as string,
    side: row.side === 'sell' ? 'sell' : 'buy',
    openedAt: row.opened_at as number,
    closedAt: row.closed_at as number,
    qty: row.qty as number,
    entryPrice: row.entry_price as number,
    exitPrice: row.exit_price as number,
    notionalUsd: row.notional_usd as number,
    grossUsd: row.gross_usd as number,
    feesUsd: row.fees_usd as number,
    grossFeesUsd: row.gross_fees_usd as number,
    rebateUsd: row.rebate_usd as number,
    netBeforeRebateUsd: row.net_before_rebate_usd as number,
    netBeforeRebateBps: row.net_before_rebate_bps as number,
    netUsd: row.net_usd as number,
    netBps: row.net_bps as number,
    reason: row.reason as string,
    estimated: row.estimated === 1,
  });
  const scalpOrderParams = (o: StoredScalpOrder) => [
    o.clientId, o.pairKey, o.role, o.side, o.qty, o.filledQty, o.expectedPrice, o.limitPrice, o.avgPrice, o.slippageBps,
    o.leadMoveBps, o.signalAt, o.sentAt, o.ackAt, o.confirmAt, o.confirmSource, o.status, o.prepMs, o.httpMs, o.totalMs, o.submitTransport, o.iocMiss ? 1 : 0,
  ] as const;
  const mapScalpOrder = (row: Record<string, unknown>): StoredScalpOrderWithChain => ({
    clientId: row.client_id as number,
    pairKey: row.pair_key as string,
    role: row.role as StoredScalpOrder['role'],
    side: row.side === 'sell' ? 'sell' : 'buy',
    qty: row.qty as number,
    filledQty: row.filled_qty as number,
    expectedPrice: row.expected_price as number,
    limitPrice: row.limit_price as number,
    avgPrice: nullable(row.avg_price),
    slippageBps: nullable(row.slippage_bps),
    leadMoveBps: row.lead_move_bps as number,
    signalAt: row.signal_at as number,
    sentAt: row.sent_at as number,
    ackAt: nullable(row.ack_at),
    confirmAt: row.confirm_at as number,
    confirmSource: row.confirm_source as string,
    status: row.status as string,
    prepMs: nullable(row.prep_ms),
    httpMs: nullable(row.http_ms),
    totalMs: nullable(row.total_ms),
    submitTransport: (row.submit_transport as string | null) ?? null,
    iocMiss: row.ioc_miss === 1,
    chainAt: nullable(row.chain_at),
    chainSource: (row.chain_source as string | null) ?? null,
  });
  const mapScalpSummaryRow = (row: Record<string, unknown>): ScalpOrderSummaryRow => ({
    role: row.role as string,
    filledQty: row.filled_qty as number,
    slippageBps: nullable(row.slippage_bps),
    sentAt: row.sent_at as number,
    confirmAt: row.confirm_at as number,
    prepMs: nullable(row.prep_ms),
    httpMs: nullable(row.http_ms),
    totalMs: nullable(row.total_ms),
    iocMiss: row.ioc_miss === 1,
    status: row.status as string,
    ackAt: nullable(row.ack_at),
    chainAt: nullable(row.chain_at),
  });
  const mapLinkHistRow = (row: Record<string, unknown>): StoredScalpLinkHistRow => ({
    res: row.res as ScalpLinkResolution,
    bucketAt: row.bucket_at as number,
    metric: row.metric as ScalpLinkMetric,
    n: row.n as number,
    minVal: row.min_val as number,
    maxVal: row.max_val as number,
    bins: row.bins as string,
  });
  const mapEntropyFill = (row: Record<string, unknown>): StoredEntropyFill => ({
    accountHash: row.account_hash as string,
    tid: row.tid as number,
    oid: row.oid as number,
    cloid: (row.cloid as string | null) ?? null,
    time: row.time as number,
    coin: row.coin as string,
    side: row.side as 'B' | 'A',
    dir: (row.dir as string | null) ?? null,
    crossed: row.crossed === 1,
    px: row.px as number,
    sz: row.sz as number,
    notionalUsd: row.notional_usd as number,
    feeUsd: row.fee_usd as number,
    feeToken: row.fee_token as string,
    builderFeeUsd: row.builder_fee_usd as number,
    closedPnl: nullable(row.closed_pnl),
    livePositionId: (row.live_position_id as string | null) ?? null,
    livePurpose: (row.live_purpose as string | null) ?? null,
    assumedFeeBps: nullable(row.assumed_fee_bps),
    catalogFeeBps: nullable(row.catalog_fee_bps),
    deployerFeeScale: nullable(row.deployer_fee_scale),
    growthMode: (row.growth_mode as string | null) ?? null,
    hlCrossRate: nullable(row.hl_cross_rate),
    hlReferralDiscount: nullable(row.hl_referral_discount),
    hlStakingDiscount: nullable(row.hl_staking_discount),
    hypePriceUsd: nullable(row.hype_price_usd),
    recordedAt: row.recorded_at as number,
  });
  // 预测挂单观察模式与 M1 遥测/平仓流水（docs/dexspread.md 第 66 节）：新表，旧版本不读不写。
  const makerOrderColumns = `id, session_id, mode, pair_key, symbol, side, role, strictness, qty, filled_qty, hedged_qty, quote_price, pred_fair_e,
    ref_micro_b, ref_lighter_mid, queue_ahead_sz, status, cancel_reason, touched, sim_place_ms, sim_cancel_ms, sim_notify_ms, sim_hedge_ms,
    created_at, resting_at, cancel_req_at, done_at, fill_price, hedge_expected_px, hedge_price, hedge_at, hedge_slip_bps, cancel_total_ms,
    markout_1s_bps, markout_3s_bps, markout_10s_bps, markout_l1s_bps, markout_l3s_bps, markout_l10s_bps, note`;
  const upsertMakerOrderStmt = db.prepare(`INSERT INTO maker_orders(${makerOrderColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session_id = excluded.session_id, mode = excluded.mode, pair_key = excluded.pair_key, symbol = excluded.symbol,
      side = excluded.side, role = excluded.role, strictness = excluded.strictness, qty = excluded.qty,
      filled_qty = COALESCE(excluded.filled_qty, maker_orders.filled_qty),
      hedged_qty = COALESCE(excluded.hedged_qty, maker_orders.hedged_qty),
      quote_price = excluded.quote_price, pred_fair_e = excluded.pred_fair_e, ref_micro_b = excluded.ref_micro_b,
      ref_lighter_mid = excluded.ref_lighter_mid, queue_ahead_sz = excluded.queue_ahead_sz, status = excluded.status,
      cancel_reason = excluded.cancel_reason, touched = excluded.touched, sim_place_ms = excluded.sim_place_ms,
      sim_cancel_ms = excluded.sim_cancel_ms, sim_notify_ms = excluded.sim_notify_ms, sim_hedge_ms = excluded.sim_hedge_ms,
      created_at = excluded.created_at, resting_at = excluded.resting_at, cancel_req_at = excluded.cancel_req_at, done_at = excluded.done_at,
      fill_price = excluded.fill_price, hedge_expected_px = excluded.hedge_expected_px, hedge_price = excluded.hedge_price,
      hedge_at = excluded.hedge_at, hedge_slip_bps = excluded.hedge_slip_bps, cancel_total_ms = excluded.cancel_total_ms,
      markout_1s_bps = excluded.markout_1s_bps, markout_3s_bps = excluded.markout_3s_bps, markout_10s_bps = excluded.markout_10s_bps,
      markout_l1s_bps = excluded.markout_l1s_bps, markout_l3s_bps = excluded.markout_l3s_bps, markout_l10s_bps = excluded.markout_l10s_bps,
      note = excluded.note`);
  const selectMakerOrdersAll = db.prepare(`SELECT ${makerOrderColumns} FROM maker_orders WHERE created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT ?`);
  const selectMakerOrdersPair = db.prepare(`SELECT ${makerOrderColumns} FROM maker_orders WHERE pair_key = ? AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT ?`);
  const countMakerOrdersAll = db.prepare('SELECT COUNT(*) AS n FROM maker_orders WHERE created_at >= ? AND created_at <= ?');
  const countMakerOrdersPair = db.prepare('SELECT COUNT(*) AS n FROM maker_orders WHERE pair_key = ? AND created_at >= ? AND created_at <= ?');
  const earliestMakerOrderAll = db.prepare('SELECT MIN(created_at) AS first FROM maker_orders');
  const earliestMakerOrderPair = db.prepare('SELECT MIN(created_at) AS first FROM maker_orders WHERE pair_key = ?');
  const pruneMakerOrdersStmt = db.prepare('DELETE FROM maker_orders WHERE id IN (SELECT id FROM maker_orders WHERE created_at < ? ORDER BY created_at ASC, id ASC LIMIT ?)');
  const makerTradeColumns = `id, session_id, mode, pair_key, symbol, side, strictness, qty, notional_usd, opened_at, closed_at,
    entry_price_e, entry_price_l, exit_price_e, exit_price_l, gross_usd, fees_usd, gross_fees_usd, rebate_usd,
    net_before_rebate_usd, net_usd, reason, markout_1s_bps, markout_3s_bps, markout_10s_bps`;
  const upsertMakerTradeStmt = db.prepare(`INSERT INTO maker_trades(${makerTradeColumns})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      session_id = excluded.session_id, mode = excluded.mode, pair_key = excluded.pair_key, symbol = excluded.symbol,
      side = excluded.side, strictness = excluded.strictness, qty = excluded.qty, notional_usd = excluded.notional_usd,
      opened_at = excluded.opened_at, closed_at = excluded.closed_at, entry_price_e = excluded.entry_price_e,
      entry_price_l = excluded.entry_price_l, exit_price_e = excluded.exit_price_e, exit_price_l = excluded.exit_price_l,
      gross_usd = excluded.gross_usd, fees_usd = excluded.fees_usd, gross_fees_usd = excluded.gross_fees_usd,
      rebate_usd = excluded.rebate_usd, net_before_rebate_usd = excluded.net_before_rebate_usd, net_usd = excluded.net_usd,
      reason = excluded.reason, markout_1s_bps = excluded.markout_1s_bps, markout_3s_bps = excluded.markout_3s_bps,
      markout_10s_bps = excluded.markout_10s_bps`);
  const backfillMakerTradeMarkoutStmt = db.prepare('UPDATE maker_trades SET markout_1s_bps = ?, markout_3s_bps = ?, markout_10s_bps = ? WHERE id = ?');
  const backfillMakerOrderHedgeStmt = db.prepare('UPDATE maker_orders SET hedge_price = ?, hedge_at = ?, hedge_slip_bps = ? WHERE id = ? AND hedge_at IS NULL');
  const reconcileStaleMakerOrdersStmt = db.prepare("UPDATE maker_orders SET status = 'canceled', done_at = ?, cancel_reason = COALESCE(cancel_reason, '进程重启遗留挂起单收敛为已撤') WHERE status IN ('pending_place', 'resting', 'pending_cancel')");
  const selectMakerTradesAll = db.prepare(`SELECT ${makerTradeColumns} FROM maker_trades WHERE closed_at >= ? AND closed_at <= ? ORDER BY closed_at DESC, id DESC LIMIT ?`);
  const selectMakerTradesPair = db.prepare(`SELECT ${makerTradeColumns} FROM maker_trades WHERE pair_key = ? AND closed_at >= ? AND closed_at <= ? ORDER BY closed_at DESC, id DESC LIMIT ?`);
  const countMakerTradesAll = db.prepare('SELECT COUNT(*) AS n FROM maker_trades WHERE closed_at >= ? AND closed_at <= ?');
  const countMakerTradesPair = db.prepare('SELECT COUNT(*) AS n FROM maker_trades WHERE pair_key = ? AND closed_at >= ? AND closed_at <= ?');
  const makerLiveClosedNet = db.prepare("SELECT COUNT(*) - COUNT(net_usd) AS missing, COALESCE(SUM(net_usd), 0) AS net FROM maker_trades WHERE mode = 'live' AND closed_at >= ? AND closed_at < ?");
  const earliestMakerTradeAll = db.prepare('SELECT MIN(closed_at) AS first FROM maker_trades');
  const earliestMakerTradePair = db.prepare('SELECT MIN(closed_at) AS first FROM maker_trades WHERE pair_key = ?');
  const selectMakerTradePairs = db.prepare('SELECT pair_key FROM maker_trades GROUP BY pair_key ORDER BY COUNT(*) DESC, pair_key ASC');
  const pruneMakerTradesStmt = db.prepare('DELETE FROM maker_trades WHERE id IN (SELECT id FROM maker_trades WHERE closed_at < ? ORDER BY closed_at ASC, id ASC LIMIT ?)');
  const clearObserveMakerOrdersStmt = db.prepare("DELETE FROM maker_orders WHERE mode = 'observe'");
  const clearObserveMakerTradesStmt = db.prepare("DELETE FROM maker_trades WHERE mode = 'observe'");
  const makerOrderParams = (o: MakerOrderRecord) => [
    o.id, o.sessionId, o.mode, o.pairKey, o.symbol, o.side, o.role, o.strictness, o.qty, o.filledQty ?? null, o.hedgedQty ?? null, o.quotePrice, o.predFairE,
    o.refMicroB, o.refLighterMid, o.queueAheadSz, o.status, o.cancelReason, o.touched ? 1 : 0,
    o.simPlaceMs, o.simCancelMs, o.simNotifyMs, o.simHedgeMs, o.createdAt, o.restingAt, o.cancelReqAt, o.doneAt,
    o.fillPrice, o.hedgeExpectedPx, o.hedgePrice, o.hedgeAt, o.hedgeSlipBps, o.cancelTotalMs,
    o.markout1sBps, o.markout3sBps, o.markout10sBps, o.markoutL1sBps, o.markoutL3sBps, o.markoutL10sBps, o.note,
  ] as const;
  const mapMakerOrder = (row: Record<string, unknown>): MakerOrderRecord => ({
    id: row.id as string,
    sessionId: row.session_id as string,
    mode: row.mode === 'live' ? 'live' : 'observe',
    pairKey: row.pair_key as string,
    symbol: row.symbol as string,
    side: row.side === 'sell' ? 'sell' : 'buy',
    role: row.role === 'close' ? 'close' : 'open',
    strictness: row.strictness === 'optimistic' ? 'optimistic' : 'strict',
    qty: row.qty as number,
    ...(typeof row.filled_qty === 'number' ? { filledQty: row.filled_qty } : {}),
    ...(typeof row.hedged_qty === 'number' ? { hedgedQty: row.hedged_qty } : {}),
    quotePrice: row.quote_price as number,
    predFairE: row.pred_fair_e as number,
    refMicroB: row.ref_micro_b as number,
    refLighterMid: row.ref_lighter_mid as number,
    queueAheadSz: row.queue_ahead_sz as number,
    status: row.status as MakerOrderRecord['status'],
    cancelReason: (row.cancel_reason as string | null) ?? null,
    touched: row.touched === 1,
    simPlaceMs: row.sim_place_ms as number,
    simCancelMs: row.sim_cancel_ms as number,
    simNotifyMs: row.sim_notify_ms as number,
    simHedgeMs: row.sim_hedge_ms as number,
    createdAt: row.created_at as number,
    restingAt: nullable(row.resting_at),
    cancelReqAt: nullable(row.cancel_req_at),
    doneAt: nullable(row.done_at),
    fillPrice: nullable(row.fill_price),
    hedgeExpectedPx: nullable(row.hedge_expected_px),
    hedgePrice: nullable(row.hedge_price),
    hedgeAt: nullable(row.hedge_at),
    hedgeSlipBps: nullable(row.hedge_slip_bps),
    cancelTotalMs: nullable(row.cancel_total_ms),
    markout1sBps: nullable(row.markout_1s_bps),
    markout3sBps: nullable(row.markout_3s_bps),
    markout10sBps: nullable(row.markout_10s_bps),
    markoutL1sBps: nullable(row.markout_l1s_bps),
    markoutL3sBps: nullable(row.markout_l3s_bps),
    markoutL10sBps: nullable(row.markout_l10s_bps),
    note: row.note as string,
  });
  const makerTradeParams = (t: MakerTradeRecord) => [
    t.id, t.sessionId, t.mode, t.pairKey, t.symbol, t.side, t.strictness, t.qty, t.notionalUsd, t.openedAt, t.closedAt,
    t.entryPriceE, t.entryPriceL, t.exitPriceE, t.exitPriceL, t.grossUsd, t.feesUsd, t.grossFeesUsd, t.rebateUsd,
    t.netBeforeRebateUsd, t.netUsd, t.reason, t.markout1sBps, t.markout3sBps, t.markout10sBps,
  ] as const;
  const mapMakerTrade = (row: Record<string, unknown>): MakerTradeRecord => ({
    id: row.id as string,
    sessionId: row.session_id as string,
    mode: row.mode === 'live' ? 'live' : 'observe',
    pairKey: row.pair_key as string,
    symbol: row.symbol as string,
    side: row.side === 'sell' ? 'sell' : 'buy',
    strictness: row.strictness === 'optimistic' ? 'optimistic' : 'strict',
    qty: row.qty as number,
    notionalUsd: row.notional_usd as number,
    openedAt: row.opened_at as number,
    closedAt: row.closed_at as number,
    entryPriceE: row.entry_price_e as number,
    entryPriceL: row.entry_price_l as number,
    exitPriceE: row.exit_price_e as number,
    exitPriceL: row.exit_price_l as number,
    grossUsd: row.gross_usd as number,
    feesUsd: row.fees_usd as number,
    grossFeesUsd: row.gross_fees_usd as number,
    rebateUsd: row.rebate_usd as number,
    netBeforeRebateUsd: row.net_before_rebate_usd as number,
    netUsd: row.net_usd as number,
    reason: row.reason as string,
    markout1sBps: nullable(row.markout_1s_bps),
    markout3sBps: nullable(row.markout_3s_bps),
    markout10sBps: nullable(row.markout_10s_bps),
  });
  const transaction = <T>(work: () => T): T => {
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try { const result = work(); db.exec('COMMIT'); return result; } catch (error) { if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
  };
  const durableTransaction = <T>(work: () => T): T => {
    if (db.isTransaction) return work();
    db.exec('PRAGMA synchronous=FULL');
    try {
      db.exec('BEGIN IMMEDIATE');
      try { const result = work(); db.exec('COMMIT'); return result; }
      catch (error) { if (db.isTransaction) try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw error; }
    } finally {
      try { db.exec('PRAGMA synchronous=NORMAL'); } catch { /* ignore */ }
    }
  };
  /**
   * 逐条定位着读：从 from 起每次取新旧两表里时刻最早的一行（同一时刻以新表为准）交给 take，take 返回下一次从这行之后多久开始找（毫秒，至少 1），返回 null 就停。
   */
  const spaced = spacedRows;
  const legacy = (key: string, read: (old: string) => unknown[]): Sample[] => {
    const old = legacyKeyOf(key);
    return old ? (read(old) as OldRow[]).map(row => fromOldRow(row, key)) : [];
  };
  const fresh = (rows: unknown[]) => (rows as LegRow[]).map(fromLegRow);
  const parse = <T>(rows: unknown[]) => (rows as { json: string }[]).map(row => JSON.parse(row.json) as T);
  const minimum = (...values: (number | null | undefined)[]) => { const known = values.filter((value): value is number => typeof value === 'number'); return known.length ? Math.min(...known) : null; };
  /** 只返回本事务新插入的样本。重复键保留先前证据，采样方不能再次推进基线或成交。 */
  const addNewSamples = (samples: readonly Sample[]): Sample[] => samples.length
    ? transaction(() => samples.filter(sample => Number(insertSample.run(...legRow(sample)).changes) > 0)) : [];
  const store = {
    file,
    rebateLedgerTables: (): RebateLedgerTables | null => rebateTables,
    rebateLedgerTablesError: (): string | null => rebateTablesError,
    /** 写入一批样本，已有同一时刻的忽略；返回新写入的条数。 */
    addSamples(samples: readonly Sample[]): number {
      return addNewSamples(samples).length;
    },
    addNewSamples,
    samples(symbol: string, from: number, to: number): Sample[] {
      return [...sampleRange(symbol, from, to)];
    },
    liveRecommendationSamples,
    /**
     * 按间隔抽稀的样本（至多 limit 条）：[from, to] 里的第一条，之后每次取「上一条的时刻 + gapMs」以后的第一条，走主键逐条定位、不读中间的。
     * 结果与按时间顺序逐条看、离上一条取用的不足 gapMs 就跳过相同。要接着读就把 from 换成最后一条的时刻 + gapMs。
     */
    samplesSpaced(symbol: string, from: number, to: number, gapMs: number, limit = Infinity): Sample[] {
      const result: Sample[] = [];
      spaced(symbol, from, to, seekSample, oldSeekSample, row => { result.push(fromLegRow(row)); return result.length < limit ? gapMs : null; }, row => { result.push(fromOldRow(row as OldRow, symbol)); return result.length < limit ? gapMs : null; });
      return result;
    },
    /**
     * 预热基线用：[from, to] 里只带基线用到的列，按时刻升序逐条交给 each，返回这条有没有被采用。
     * gapMs 大于 0 时逐条定位着读：被采用的下一条从它的时刻 + gapMs 以后找，没被采用的从它之后紧接着找（与逐条全读的结果相同）。
     */
    baselineScan,
    /** 某配对 after 之后（不含）按时刻升序的至多 limit 条样本，走主键；只读导出（docs/mcp.md 第 8.3 节）用。 */
    samplesAfter(symbol: string, after: number, limit: number): Sample[] {
      return mergeByTime(legacy(symbol, old => oldAfter.all(old, after, limit)), fresh(selectAfter.all(symbol, after, limit))).slice(0, limit);
    },
    latest(symbol: string): Sample | null {
      const row = selectLatest.get(symbol) as LegRow | undefined, newer = row ? fromLegRow(row) : null;
      const old = legacyKeyOf(symbol), oldRow = old ? oldLatest.get(old) as OldRow | undefined : undefined, older = oldRow ? fromOldRow(oldRow, symbol) : null;
      return newer && (!older || newer.t >= older.t) ? newer : older;
    },
    /** 某配对某时刻以来的样本数（走主键；满量时合计约 100 ms，引擎缓存 10 分钟；旧表去重边界时刻）。 */
    countSince(symbol: string, since: number): number {
      const old = legacyKeyOf(symbol);
      return (countSince.get(symbol, since) as { n: number }).n + (old ? (oldCount.get(old, since, symbol) as { n: number }).n : 0);
    },
    /** 最早的样本时刻（走 t 索引）。 */
    firstSampleAt(): number | null { return minimum((firstSample.get() as { first: number | null } | undefined)?.first, (oldFirst.get() as { first: number | null } | undefined)?.first); },
    /** 某配对最早的样本时刻（走主键）。 */
    firstAt(symbol: string): number | null {
      const old = legacyKeyOf(symbol);
      return minimum((firstOf.get(symbol) as { first: number | null } | undefined)?.first, old ? (oldFirstOf.get(old) as { first: number | null } | undefined)?.first : null);
    },
    /** 删掉保留期以前最早的至多 limit 条样本（先旧表后新表），返回删除条数；调用方分批删、批间让出事件循环。 */
    pruneSamples(now: number, limit: number): number {
      const cutoff = now - SAMPLE_RETENTION_DAYS * 86_400_000, old = Number(oldPrune.run(cutoff, limit).changes);
      return old >= limit ? old : old + Number(pruneBatch.run(cutoff, limit - old).changes);
    },
    /** 分批删掉 30 天前的事件，避免单次大表 DELETE 长时间锁库。 */
    pruneEvents(now: number, chunkLimit = 2_000): number {
      const cutoff = now - 30 * 86_400_000;
      let total = 0;
      for (let round = 0; round < 10; round++) {
        const deleted = Number(pruneEventsBatch.run(cutoff, chunkLimit).changes);
        total += deleted;
        if (deleted < chunkLimit) break;
      }
      return total;
    },
    addAccountSnapshot(row: AccountSnapshotRow): void {
      const inserted = insertSnapshot.run(row.venue, row.accountHash, row.at, row.equity, row.collateral, row.available, row.unrealizedPnl, row.positions);
      if (inserted.changes) {
        const key = `${row.venue}:${row.accountHash}`;
        snapshotRevisions.set(key, (snapshotRevisions.get(key) ?? 0) + 1);
      }
    },
    accountSnapshots(venue: string, accountHash: string, since: number): AccountSnapshotRow[] {
      return queryRows(selectSnapshots, decodeAccountSnapshotRow, venue, accountHash, since);
    },
    accountEquityVersion(scopes: readonly AccountCurveScope[]): string {
      return JSON.stringify([externalVersion.get()!.data_version, pruneRevision, ...scopes.map(s => {
        const key = `${s.venue}:${s.hash}`; return [key, snapshotRevisions.get(key) ?? 0];
      })]);
    },
    accountEquityPoints(scope: AccountCurveScope, since: number): { t: number; equity: number }[] {
      return selectEquity.all(scope.venue, scope.hash, since) as { t: number; equity: number }[];
    },
    accountEquityBounds(scope: AccountCurveScope, since: number): { first: number | null; last: number | null } {
      return snapshotBounds.get({ ...scope, since }) as { first: number | null; last: number | null };
    },
    accountCompleteRounds(scopes: AccountCurveScope[], since: number, lower: number, upper: number, stale: number, merge: number): number[] {
      const params: Record<string, string | number> = { since, lower, upper, stale, merge };
      scopes.forEach((scope, i) => { params[`v${i}`] = scope.venue; params[`h${i}`] = scope.hash; });
      return roundQuery(scopes.length).all(params).map(row => Number(row.t));
    },
    pruneAccountSnapshots(now: number): void {
      if (pruneSnapshots.run(now - ACCOUNT_SNAPSHOT_RETENTION_DAYS * 86_400_000).changes) { pruneRevision++; snapshotRevisions.clear(); }
    },
    positions(): Position[] { return parse<Position>(allPositions.all()); },
    savePosition(position: Position): void { upsertPosition.run(position.id, position.symbol, JSON.stringify(position)); },
    /** 平仓时持仓、成交、事件和冷却一起提交。 */
    closePosition(trade: ClosedTrade, event: { at: number; kind: string; message: string }, cooldown: Record<string, number>): void {
      transaction(() => {
        deletePosition.run(trade.id);
        insertTrade.run(trade.id, trade.symbol, trade.closedAt, trade.netUsd, JSON.stringify(trade));
        writeState.run(COOLDOWN_KEY, JSON.stringify(cooldown), event.at);
        insertEvent.run(event.at, event.kind, trade.symbol, event.message);
      });
    },
    openPosition(position: Position, event: { at: number; kind: string; message: string }): void {
      transaction(() => { upsertPosition.run(position.id, position.symbol, JSON.stringify(position)); insertEvent.run(event.at, event.kind, position.symbol, event.message); });
    },
    trades(limit: number): ClosedTrade[] { return parse<ClosedTrade>(recentTrades.all(limit)); },
    tradesSince(since: number): ClosedTrade[] { return parse<ClosedTrade>(tradesSince.all(since)); },
    symbolTrades(symbol: string, since: number): ClosedTrade[] { return parse<ClosedTrade>(symbolTrades.all(symbol, since)); },
    totals(): { trades: number; netUsd: number; wins: number; first: number | null } {
      const row = tradeTotals.get() as { n: number; net: number; wins: number | null; first: number | null };
      return { trades: row.n, netUsd: row.net, wins: row.wins ?? 0, first: row.first };
    },
    netSince(since: number): number { return (netSince.get(since) as { net: number }).net; },
    writeLiveTransaction(work: () => void): void { durableTransaction(work); },
    saveLive(position: LivePosition): void {
      durableTransaction(() => { upsertLive.run(position.id, position.symbol, position.state, position.openedAt, position.closedAt, position.netUsd, JSON.stringify(position)); });
      if (position.state === 'closed') closedLiveRev++;
    },
    deleteLive(id: string): void {
      let deleted = 0;
      durableTransaction(() => { deleted = Number(deleteLiveStmt.run(id).changes); });
      if (deleted > 0) closedLiveRev++;
    },
    saveLiveState(key: string, value: unknown, at: number): void { durableTransaction(() => { writeState.run(key, JSON.stringify(value), at); }); },
    saveLiveIntent(runtimeKey: string, runtimeValue: unknown, position: LivePosition, at: number): void {
      durableTransaction(() => { writeState.run(runtimeKey, JSON.stringify(runtimeValue), at); store.saveLive(position); });
    },
    liveActive(): LivePosition[] { return parse<LivePosition>(liveActive.all()); },
    liveStatus(id: string): string | undefined { return liveStatus.get(id)?.state as string | undefined; },
    liveClosed(limit: number): LivePosition[] { return parse<LivePosition>(liveClosed.all(limit)); },
    /** §79 单配对 24h 遥测查询：已成交记录全量保留不被 not_filled 或其他配对挤出。 */
    liveArbClosedForSymbolSince(symbol: string, since: number): LivePosition[] {
      return parse<LivePosition>(liveArbSymbolSince.all(symbol, since, symbol, since));
    },
    /** 自适应套利累计/当日实盘汇总（直接 SQL 聚合，不受 400 条列表上限截断）。 */
    liveArbTotals(dayStartMs: number): { todayNetUsd: number; totalNetUsd: number; trades: number; wins: number } {
      const row = liveArbTotalsStmt.get(dayStartMs) as { today_net: number; total_net: number; trades: number; wins: number };
      return { todayNetUsd: row.today_net, totalNetUsd: row.total_net, trades: row.trades, wins: row.wins };
    },
    liveClosedVersion(): string { return `${externalVersion.get()!.data_version}:${closedLiveRev}`; },
    liveNetSince(since: number): number { return (liveNetSince.get(since) as { net: number }).net; },
    /** [from, to) 内全部已结束实盘持仓的净额合计与净额缺失的笔数。 */
    liveClosedNet(from: number, to: number): ClosedNetRow {
      const row = liveClosedNet.get({ from, to }) as { missing: number; net: number };
      return { missing: row.missing, netUsd: row.net };
    },
    /** 实盘成交过的笔数（第一腿没成交、什么都没发生的不算）与净盈亏。 */
    liveTotals(): { trades: number; netUsd: number; wins: number } {
      const row = liveTotals.get() as { n: number; net: number; wins: number | null };
      return { trades: row.n, netUsd: row.net, wins: row.wins ?? 0 };
    },
    /** 最近 limit 笔有成交的已结束实盘持仓（新的在前）。没成交的多时要扫过它们，调用方缓存。 */
    liveTradedClosed(limit: number): LivePosition[] { return parse<LivePosition>(liveTradedClosed.all(limit)); },
    /** 全部已结束实盘持仓的分组汇总（扫全表、逐行解析 JSON；调用方启动后读一次，之后自己累加）。 */
    liveSummaryRows(): LiveSummaryRow[] {
      return (liveSummary.all() as { symbol: string; day: number; reason: string; traded: number | null; single: number | null; sent: number | null; n: number; net: number; wins: number | null }[])
        .map(row => ({ symbol: row.symbol, day: row.day, reason: row.reason, traded: row.traded === 1, singleLeg: row.single === 1, sent: row.sent === 1, count: row.n, netUsd: row.net, wins: row.wins ?? 0 }));
    },
    event(at: number, kind: string, symbol: string | null, message: string): void { insertEvent.run(at, kind, symbol, message.slice(0, 500)); },
    events(limit: number): StoredEvent[] { return queryRows(recentEvents, decodeStoredEvent, limit); },
    eventsByKind(kind: string, limit: number): StoredEvent[] { return queryRows(recentEventsByKind, decodeStoredEvent, kind, limit); },
    /** 清空模拟盘的持仓、成交和冷却，保留事件历史。 */
    resetPaper(at: number): void {
      transaction(() => {
        db.exec('DELETE FROM leg_positions; DELETE FROM leg_trades;');
        writeState.run(COOLDOWN_KEY, '{}', at);
        insertEvent.run(at, 'reset', null, '模拟盘已清空');
      });
    },
    saveSettings(settings: Settings, at: number, message: string, command?: DexCommandWrite): void {
      const write = () => {
        writeState.run(SETTINGS_KEY, JSON.stringify(settings), at);
        insertEvent.run(at, 'settings', null, message.slice(0, 500));
      };
      if (command) writeDexChange(command, String(settings.revision), write, { revision: settings.revision });
      else transaction(write);
    },
    state<T>(key: string): T | null { const row = readState.get(key) as { json: string } | undefined; return row ? JSON.parse(row.json) as T : null; },
    commandIdentity(primary: string, fallback: string) {
      return readCommandIdentity.get(primary, fallback, primary) ?? null;
    },
    pruneCommandStates(olderThan: number, limit: number): number {
      if (limit <= 0) return 0;
      return Number(pruneCommandStatesStmt.run(olderThan, limit).changes);
    },
    setState(key: string, value: unknown, at: number): void { writeState.run(key, JSON.stringify(value), at); },
    saveEntropyOrderLink(link: StoredEntropyOrderLink): void {
      const cloid = link.cloid.startsWith('0x') || link.cloid.startsWith('0X') ? link.cloid.toLowerCase() : link.cloid;
      upsertEntropyLink.run(cloid, link.accountHash, link.positionId, link.purpose, link.coin, link.assumedFeeBps, link.catalogFeeBps, link.deployerFeeScale, link.growthMode, link.at);
    },
    entropyOrderLink(cloid: string): StoredEntropyOrderLink | null {
      const key = cloid.startsWith('0x') || cloid.startsWith('0X') ? cloid.toLowerCase() : cloid;
      const row = selectEntropyLink.get(key) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        cloid: row.cloid as string, accountHash: row.account_hash as string, positionId: row.position_id as string, purpose: row.purpose as string,
        coin: row.coin as string, assumedFeeBps: nullable(row.assumed_fee_bps), catalogFeeBps: nullable(row.catalog_fee_bps),
        deployerFeeScale: nullable(row.deployer_fee_scale), growthMode: (row.growth_mode as string | null) ?? null, at: row.at as number,
      };
    },
    upsertEntropyFills(fills: readonly StoredEntropyFill[]): number {
      if (!fills.length) return 0;
      const result = transaction(() => {
        let added = 0;
        let hypeBackfilled = 0;
        for (const fill of fills) {
          const changed = Number(insertEntropyFill.run(
            fill.accountHash, fill.tid, fill.oid, fill.cloid, fill.time, fill.coin, fill.side, fill.dir, fill.crossed ? 1 : 0,
            fill.px, fill.sz, fill.notionalUsd, fill.feeUsd, fill.feeToken, fill.builderFeeUsd, fill.closedPnl,
            fill.livePositionId, fill.livePurpose, fill.assumedFeeBps, fill.catalogFeeBps, fill.deployerFeeScale, fill.growthMode,
            fill.hlCrossRate, fill.hlReferralDiscount, fill.hlStakingDiscount, fill.hypePriceUsd, fill.recordedAt,
          ).changes);
          added += changed;
          if (!changed && fill.hypePriceUsd !== null) hypeBackfilled += Number(backfillEntropyFillHype.run(fill.hypePriceUsd, fill.accountHash, fill.tid).changes);
        }
        return { added, hypeBackfilled };
      });
      if (result.added > 0 || result.hypeBackfilled > 0) entropyFillRev++;
      return result.added;
    },
    entropyFillVersion(): string { return `${externalVersion.get()!.data_version}:${entropyFillRev}`; },
    /** 查询缺失历史 HYPE 估值的成交记录（有界，供定时回填任务补齐）。 */
    entropyFillsMissingHype(accountHash: string, since: number, limit = 500): { tid: number; time: number }[] {
      return selectEntropyFillsMissingHype.all(accountHash, since, limit) as { tid: number; time: number }[];
    },
    /** 批量回填历史成交缺失的 hype_price_usd（仅填 NULL 行），返回实际更新行数。 */
    backfillEntropyFillHypeBatch(accountHash: string, updates: readonly { tid: number; hypePriceUsd: number }[]): number {
      if (!updates.length) return 0;
      const changed = transaction(() => {
        let count = 0;
        for (const item of updates) {
          if (Number.isFinite(item.hypePriceUsd) && item.hypePriceUsd > 0) {
            count += Number(backfillEntropyFillHype.run(item.hypePriceUsd, accountHash, item.tid).changes);
          }
        }
        return count;
      });
      if (changed > 0) entropyFillRev++;
      return changed;
    },
    entropyFills(accountHash: string, from: number, to: number, limit: number): StoredEntropyFill[] {
      return (selectEntropyFills.all(accountHash, from, to, limit) as Record<string, unknown>[]).map(mapEntropyFill);
    },
    entropyFillsAll(accountHash: string, from: number, to: number): StoredEntropyFill[] {
      return (selectEntropyFillsAll.all(accountHash, from, to) as Record<string, unknown>[]).map(mapEntropyFill);
    },
    /** [from, to] 内成交的聚合（两端都含）；只读。 */
    entropyFillAggregate(accountHash: string, from: number, to: number): EntropyFillAggregate {
      const row = selectEntropyFillAggregate.get(accountHash, from, to) as Record<string, number>;
      return {
        fills: Number(row.fills), notionalUsd: row.notional!, usdcFeeUsd: row.usdc_fee!, usdcPositiveFeeUsd: row.usdc_fee_positive!, usdcNotionalUsd: row.usdc_notional!,
        nonUsdcFeeCount: Number(row.non_usdc), hypeWeighted: row.hype_weighted!, hypeNotional: row.hype_notional!,
        digest: `${row.fills}:${row.tid_sum}:${row.time_sum}:${row.fee_sum}:${row.notional}`,
      };
    },
    /** [from, to] 内成交按编号升序的识别字段（编号、时间、合约、成交额、手续费与币种）；只读。 */
    entropyFillPrints(accountHash: string, from: number, to: number): { tid: number; time: number; coin: string; notional_usd: number; fee_usd: number; fee_token: string }[] {
      return selectEntropyFillPrints.all(accountHash, from, to) as { tid: number; time: number; coin: string; notional_usd: number; fee_usd: number; fee_token: string }[];
    },
    entropyNextFillTime(accountHash: string, afterTime: number): number | null {
      const row = selectEntropyNextFillTime.get(accountHash, afterTime) as { next: number | null } | undefined;
      return typeof row?.next === 'number' ? row.next : null;
    },
    /** 每个自编号最早一条成交的交易所时间（from 起，新的在前，最多 limit 个自编号）；只读，供订单延时拆分。 */
    entropyFirstFillTimes(accountHash: string, from: number, limit: number): { cloid: string; time: number }[] {
      return selectEntropyFirstFillTimes.all(accountHash, from, limit) as { cloid: string; time: number }[];
    },
    addEntropyFeeSnapshot(snapshot: Omit<StoredEntropyFeeSnapshot, 'id'>): void {
      insertEntropySnapshot.run(snapshot.accountHash, snapshot.at, snapshot.userCrossRate, snapshot.userAddRate, snapshot.referralDiscount, snapshot.stakingDiscount, snapshot.hypePriceUsd, snapshot.assumedFeeBps);
    },
    latestEntropyFeeSnapshot(accountHash: string): StoredEntropyFeeSnapshot | null {
      const row = selectLatestEntropySnapshot.get(accountHash) as Record<string, unknown> | undefined;
      if (!row) return null;
      return {
        id: row.id as number, accountHash: row.account_hash as string, at: row.at as number,
        userCrossRate: nullable(row.user_cross_rate), userAddRate: nullable(row.user_add_rate),
        referralDiscount: nullable(row.referral_discount), stakingDiscount: nullable(row.staking_discount),
        hypePriceUsd: nullable(row.hype_price_usd), assumedFeeBps: nullable(row.assumed_fee_bps),
      };
    },
    pruneEntropyOrderLinks(now: number): number {
      return Number(pruneEntropyLinks.run(now - 90 * 86_400_000).changes);
    },
    upsertScalpOrder(order: StoredScalpOrder): void {
      upsertScalpOrderStmt.run(...scalpOrderParams(order));
    },
    backfillScalpOrders(orders: readonly StoredScalpOrder[]): number {
      if (!orders.length) return 0;
      return transaction(() => {
        let added = 0;
        for (const order of orders) added += Number(insertIgnoreScalpOrderStmt.run(...scalpOrderParams(order)).changes);
        return added;
      });
    },
    scalpOrderSummaryRows(from: number, to: number, pairKey: string | null, limit: number): ScalpOrderSummaryRow[] {
      const rows = pairKey
        ? selectScalpSummaryPair.all(pairKey, from, to, limit)
        : selectScalpSummaryAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapScalpSummaryRow);
    },
    scalpOrdersCount(from: number, to: number, pairKey: string | null): number {
      const row = (pairKey ? countScalpOrdersPair.get(pairKey, from, to) : countScalpOrdersAll.get(from, to)) as { n: number };
      return row.n;
    },
    scalpOrdersRecent(from: number, to: number, pairKey: string | null, limit: number): StoredScalpOrderWithChain[] {
      if (limit <= 0) return [];
      const rows = pairKey
        ? selectScalpOrdersPair.all(pairKey, from, to, limit)
        : selectScalpOrdersAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapScalpOrder);
    },
    earliestScalpOrderAt(pairKey?: string | null): number | null {
      const row = (pairKey ? earliestScalpOrderPair.get(pairKey) : earliestScalpOrderAll.get()) as { first: number | null } | undefined;
      return typeof row?.first === 'number' ? row.first : null;
    },
    pruneScalpOrders(now: number, limit: number): number {
      return Number(pruneScalpOrdersStmt.run(now - SCALP_TELEMETRY_RETENTION_DAYS * 86_400_000, limit).changes);
    },
    /** 还没有上链时刻的订单（新的在前）：没查过的，或查过没查到、不满 maxTries 次且上次查询不晚于 retryBefore 的。 */
    scalpChainTodo(from: number, sentBefore: number, retryBefore: number, maxTries: number, limit: number): ScalpChainTodo[] {
      return (selectScalpChainTodo.all(from, sentBefore, maxTries, retryBefore, limit) as Record<string, unknown>[])
        .map(row => ({ clientId: row.client_id as number, sentAt: row.sent_at as number, filledQty: row.filled_qty as number, tries: row.tries as number }));
    },
    saveScalpChain(rows: readonly StoredScalpChain[]): void {
      if (!rows.length) return;
      transaction(() => { for (const row of rows) upsertScalpChainStmt.run(row.clientId, row.chainAt, row.source, row.status, row.tries, row.checkedAt); });
    },
    /** 清掉订单已不在遥测表里的上链时刻行。 */
    pruneScalpChain(limit: number): number {
      return Number(pruneScalpChainStmt.run(limit).changes);
    },
    /** 将已完成的分钟增量单事务累加写入 1 分钟与 1 小时双分辨率直方图表。 */
    mergeScalpLinkHist(items: readonly { minuteAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }[]): void {
      if (!items.length) return;
      const byHour = new Map<string, { hourAt: number; metric: ScalpLinkMetric; bucket: ScalpLinkBucket }>();
      const mergeInto = (target: ScalpLinkBucket, src: ScalpLinkBucket) => {
        if (src.n <= 0) return;
        target.n += src.n;
        if (src.min < target.min) target.min = src.min;
        if (src.max > target.max) target.max = src.max;
        for (const [idx, cnt] of src.bins) target.bins.set(idx, (target.bins.get(idx) ?? 0) + cnt);
      };
      for (const item of items) {
        if (item.bucket.n <= 0) continue;
        const hourAt = floorHour(item.minuteAt);
        const key = `${hourAt}:${item.metric}`;
        let acc = byHour.get(key);
        if (!acc) { acc = { hourAt, metric: item.metric, bucket: createLinkBucket() }; byHour.set(key, acc); }
        mergeInto(acc.bucket, item.bucket);
      }
      transaction(() => {
        const writeOne = (res: ScalpLinkResolution, bucketAt: number, metric: ScalpLinkMetric, delta: ScalpLinkBucket) => {
          if (delta.n <= 0) return;
          const prevRaw = selectLinkHistOne.get(res, bucketAt, metric) as Record<string, unknown> | undefined;
          const merged = mergeStoredLinkHist(res, bucketAt, metric, prevRaw ? mapLinkHistRow(prevRaw) : null, delta);
          if (merged.n > 0) upsertLinkHistStmt.run(merged.res, merged.bucketAt, merged.metric, merged.n, merged.minVal, merged.maxVal, merged.bins);
        };
        for (const item of items) writeOne(60, item.minuteAt, item.metric, item.bucket);
        for (const item of byHour.values()) writeOne(3600, item.hourAt, item.metric, item.bucket);
      });
    },
    scalpLinkHistRange(res: ScalpLinkResolution, fromBucket: number, toBucketInclusive: number): StoredScalpLinkHistRow[] {
      return (selectLinkHistRange.all(res, fromBucket, toBucketInclusive) as Record<string, unknown>[]).map(mapLinkHistRow);
    },
    earliestScalpLinkAt(): { feed: number | null; exec: number | null } {
      let feed: number | null = null;
      let exec: number | null = null;
      for (const metric of SCALP_LINK_METRICS) {
        const row = earliestLinkHistMetric.get(metric) as { first: number | null } | undefined;
        if (typeof row?.first !== 'number') continue;
        if (metric === 'hl_ping') exec = exec === null ? row.first : Math.min(exec, row.first);
        else feed = feed === null ? row.first : Math.min(feed, row.first);
      }
      return { feed, exec };
    },
    earliestScalpLinkInRange(fromMin: number, toMinInclusive: number): { feed: number | null; exec: number | null } {
      let feed: number | null = null;
      let exec: number | null = null;
      for (const metric of SCALP_LINK_METRICS) {
        const row = earliestLinkHistMetricInRange.get(metric, fromMin, toMinInclusive) as { first: number | null } | undefined;
        if (typeof row?.first !== 'number') continue;
        if (metric === 'hl_ping') exec = exec === null ? row.first : Math.min(exec, row.first);
        else feed = feed === null ? row.first : Math.min(feed, row.first);
      }
      return { feed, exec };
    },
    pruneScalpLinkHist(now: number, limit = 5_000): number {
      const cutoff = now - SCALP_TELEMETRY_RETENTION_DAYS * 86_400_000;
      const minDeleted = Number(pruneLinkHistBatchStmt.run(60, floorMinute(cutoff) - SCALP_TELEMETRY_HOUR_MS, limit).changes);
      if (minDeleted >= limit) return minDeleted;
      return minDeleted + Number(pruneLinkHistBatchStmt.run(3600, floorHour(cutoff) - SCALP_TELEMETRY_HOUR_MS, limit - minDeleted).changes);
    },
    upsertScalpTrade(trade: StoredScalpTrade): void {
      upsertScalpTradeStmt.run(...scalpTradeParams(trade));
    },
    backfillScalpTrades(trades: readonly StoredScalpTrade[]): number {
      if (!trades.length) return 0;
      return transaction(() => {
        let added = 0;
        for (const trade of trades) added += Number(insertIgnoreScalpTradeStmt.run(...scalpTradeParams(trade)).changes);
        return added;
      });
    },
    scalpTradesRangeAsc(from: number, to: number, pairKey: string | null, limit: number): StoredScalpTrade[] {
      if (limit <= 0) return [];
      const rows = pairKey
        ? selectScalpTradesAscPair.all(pairKey, from, to, limit)
        : selectScalpTradesAscAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapScalpTrade);
    },
    scalpTradesRecentDesc(from: number, to: number, pairKey: string | null, limit: number): StoredScalpTrade[] {
      if (limit <= 0) return [];
      const rows = pairKey
        ? selectScalpTradesDescPair.all(pairKey, from, to, limit)
        : selectScalpTradesDescAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapScalpTrade);
    },
    scalpTradesCount(from: number, to: number, pairKey: string | null): number {
      const row = (pairKey ? countScalpTradesPair.get(pairKey, from, to) : countScalpTradesAll.get(from, to)) as { n: number };
      return row.n;
    },
    earliestScalpTradeAt(pairKey?: string | null): number | null {
      const row = (pairKey ? earliestScalpTradePair.get(pairKey) : earliestScalpTradeAll.get()) as { first: number | null } | undefined;
      return typeof row?.first === 'number' ? row.first : null;
    },
    scalpTradePairs(): string[] {
      return (selectScalpTradePairs.all() as { pair_key: string }[]).map(row => row.pair_key);
    },
    pruneScalpTrades(now: number, limit: number): number {
      return Number(pruneScalpTradesStmt.run(now - SCALP_PROFIT_RETENTION_DAYS * 86_400_000, limit).changes);
    },
    upsertMakerOrder(order: MakerOrderRecord): void {
      upsertMakerOrderStmt.run(...makerOrderParams(order));
    },
    upsertMakerOrdersBatch(orders: readonly MakerOrderRecord[]): void {
      if (!orders.length) return;
      transaction(() => {
        for (const order of orders) upsertMakerOrderStmt.run(...makerOrderParams(order));
      });
    },
    makerOrdersRecent(from: number, to: number, pairKey: string | null, limit: number): MakerOrderRecord[] {
      if (limit <= 0) return [];
      const rows = pairKey
        ? selectMakerOrdersPair.all(pairKey, from, to, limit)
        : selectMakerOrdersAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapMakerOrder);
    },
    makerOrdersCount(from: number, to: number, pairKey: string | null): number {
      const row = (pairKey ? countMakerOrdersPair.get(pairKey, from, to) : countMakerOrdersAll.get(from, to)) as { n: number };
      return row.n;
    },
    earliestMakerOrderAt(pairKey?: string | null): number | null {
      const row = (pairKey ? earliestMakerOrderPair.get(pairKey) : earliestMakerOrderAll.get()) as { first: number | null } | undefined;
      return typeof row?.first === 'number' ? row.first : null;
    },
    pruneMakerOrders(now: number, limit: number): number {
      return Number(pruneMakerOrdersStmt.run(now - MAKER_ORDERS_RETENTION_DAYS * 86_400_000, limit).changes);
    },
    upsertMakerTrade(trade: MakerTradeRecord): void {
      upsertMakerTradeStmt.run(...makerTradeParams(trade));
    },
    backfillMakerTradeMarkout(tradeId: string, markout1sBps: number | null, markout3sBps: number | null, markout10sBps: number | null): void {
      backfillMakerTradeMarkoutStmt.run(markout1sBps, markout3sBps, markout10sBps, tradeId);
    },
    backfillMakerOrderHedge(orderId: string, hedgePrice: number, hedgeAt: number, hedgeSlipBps: number): void {
      backfillMakerOrderHedgeStmt.run(hedgePrice, hedgeAt, hedgeSlipBps, orderId);
    },
    reconcileStaleMakerOrders(at: number): number {
      return Number(reconcileStaleMakerOrdersStmt.run(at).changes);
    },
    makerTradesRecent(from: number, to: number, pairKey: string | null, limit: number): MakerTradeRecord[] {
      if (limit <= 0) return [];
      const rows = pairKey
        ? selectMakerTradesPair.all(pairKey, from, to, limit)
        : selectMakerTradesAll.all(from, to, limit);
      return (rows as Record<string, unknown>[]).map(mapMakerTrade);
    },
    makerTradesCount(from: number, to: number, pairKey: string | null): number {
      const row = (pairKey ? countMakerTradesPair.get(pairKey, from, to) : countMakerTradesAll.get(from, to)) as { n: number };
      return row.n;
    },
    /** [from, to) 内全部实盘预测挂单成交的净额合计与净额缺失的笔数，不含观察盘。 */
    makerLiveClosedNet(from: number, to: number): ClosedNetRow {
      const row = makerLiveClosedNet.get(from, to) as { missing: number; net: number };
      return { missing: row.missing, netUsd: row.net };
    },
    earliestMakerTradeAt(pairKey?: string | null): number | null {
      const row = (pairKey ? earliestMakerTradePair.get(pairKey) : earliestMakerTradeAll.get()) as { first: number | null } | undefined;
      return typeof row?.first === 'number' ? row.first : null;
    },
    makerTradePairs(): string[] {
      return (selectMakerTradePairs.all() as { pair_key: string }[]).map(row => row.pair_key);
    },
    pruneMakerTrades(now: number, limit: number): number {
      return Number(pruneMakerTradesStmt.run(now - MAKER_TRADES_RETENTION_DAYS * 86_400_000, limit).changes);
    },
    resetMakerPaper(at: number, nextRuntime: unknown): void {
      transaction(() => {
        clearObserveMakerOrdersStmt.run();
        clearObserveMakerTradesStmt.run();
        writeState.run(MAKER_ACTIVE_KEY, '[]', at);
        writeState.run(MAKER_RUNTIME_KEY, JSON.stringify(nextRuntime), at);
        insertEvent.run(at, 'maker', null, '预测挂单观察盘模拟仓位与累计统计已重置');
      });
    },
    /**
     * 首次启动的一次性迁移（已有完成标记时什么都不做，返回 false）：旧持仓与成交换成两腿口径复制到新表，旧参数（settings）
     * 与冷却（cooldown）换成新键（settings2、cooldown2）。全部在一个事务里，失败整体回滚、下次启动重试。旧表与旧键原样保留。
     */
    migrateLegacy(at: number, upgrade: LegacyUpgrade): { positions: number; trades: number; skipped: number } | false {
      return transaction(() => {
        if (readState.get(MIGRATED_KEY)) return false;
        const oldSettings = (readState.get('settings') as { json: string } | undefined)?.json;
        const parsedSettings: unknown = oldSettings ? JSON.parse(oldSettings) : null;
        const fees = upgrade.fees(parsedSettings);
        let positions = 0, trades = 0, skipped = 0;
        for (const row of db.prepare('SELECT symbol, json FROM paper_positions').all() as { symbol: string; json: string }[]) {
          const key = upgradeKey(row.symbol), position = key ? upgradePosition<Position>(JSON.parse(row.json), key, fees) : null;
          if (!position) { skipped++; continue; }
          upsertPosition.run(position.id, position.symbol, JSON.stringify(position)); positions++;
        }
        for (const row of db.prepare('SELECT symbol, json FROM paper_trades').all() as { symbol: string; json: string }[]) {
          const key = upgradeKey(row.symbol), trade = key ? upgradePosition<ClosedTrade>(JSON.parse(row.json), key, fees) : null;
          if (!trade) { skipped++; continue; }
          insertTrade.run(trade.id, trade.symbol, trade.closedAt, trade.netUsd, JSON.stringify(trade)); trades++;
        }
        if (parsedSettings !== null) writeState.run(SETTINGS_KEY, JSON.stringify(upgrade.settings(parsedSettings)), at);
        const oldCooldown = (readState.get('cooldown') as { json: string } | undefined)?.json;
        if (oldCooldown) writeState.run(COOLDOWN_KEY, JSON.stringify(upgrade.cooldown(JSON.parse(oldCooldown))), at);
        const result = { positions, trades, skipped };
        writeState.run(MIGRATED_KEY, JSON.stringify({ at, ...result }), at);
        if (positions || trades || parsedSettings !== null) insertEvent.run(at, 'migrate', null, `已升级为两腿口径：持仓 ${positions} 笔、成交 ${trades} 笔${skipped ? `，${skipped} 条无法识别未迁移` : ''}`);
        return result;
      });
    },
    checkpointPassive(): { busy: number; log: number; checkpointed: number } {
      return passiveCheckpoint(db);
    },
    async checkpointInBackground() {
      const location = db.location();
      if (location) return checkpointFile(location);
      const start = performance.now(), result = passiveCheckpoint(db);
      return { ...result, sqliteMs: performance.now() - start };
    },
    close(): void { db.close(); },
  };
  return store;
  } catch (error) {
    try { db.close(); } catch { /* ignore */ }
    throw error;
  }
}
