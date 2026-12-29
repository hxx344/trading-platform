// 币种阶段与见顶见底研判（tokenRegime）独立 SQLite 持久层（token-regime.sqlite，docs/token-regime.md 第 6 节）。
// - 独立 WAL SQLite，绝不触碰 executor-live.sqlite 或 asset.sqlite；
// - 打开失败自动降级内存只读态并禁用写操作（写接口抛 ContractError 503），不阻断主服务启动；
// - L214 续录保护：按 (token_id, exchange, interval) 追踪最大已确认 bucket_ts，防止旧样本倒灌覆写闭合桶。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import {
  expectSqliteEnum,
  expectSqliteNullableEnum,
  expectSqliteNullableNumber,
  expectSqliteNullableString,
  expectSqliteNumber,
  expectSqliteString,
  openManagedSqlite,
  queryOne,
  queryRows,
  withImmediateTransaction,
  type ManagedSqlite,
  type SqliteRow,
} from '../core/sqlite-base.ts';
import {
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  TOKEN_REGIME_ALERT_HISTORY_MAX,
  parseTokenRegimeAlertConfig,
  type TokenRegimeAlertConfig,
  type TokenRegimeAlertConfigRecord,
  type TokenRegimeAlertHistoryRow,
  type TokenRegimeAlertPersistence,
  type TokenRegimeAlertRuleState,
} from './alerts.ts';
import {
  ADDRESS_TAG_TYPES,
  BUILTIN_CEX_SEEDS,
  isSupportedChainId,
  isValidAddressTagType,
  isValidEvmAddress,
  isValidUnlockCategory,
  normalizeEvmAddress,
  normalizeSymbol,
  sanitizeTokenRegimeError,
  TOKEN_REGIME_DB_FILE,
  TOKEN_REGIME_MAX_WATCHED,
  unlockPressureClass,
  type AddressTagType,
  type TokenRegimeChainId,
  type UnlockCategory,
} from './contracts.ts';
import type {
  AlphaControlMetaRecord,
  AlphaControlRecord,
} from './alpha-control-rules.ts';
import {
  TOKEN_REGIME_PHASES,
  type AddressTagRecord,
  type DexPoolEntry,
  type DexSampleRecord,
  type HolderEntry,
  type HolderSnapshotRecord,
  type HolderSourceMode,
  type OnchainTransferRecord,
  type PerpBarSample,
  type PerpHistoryInterval,
  type RegimeEvidence,
  type RegimeHistoryRecord,
  type SourceHealthItem,
  type TokenChainBinding,
  type TokenRegimePhase,
  type TokenRegimeSamplingChange,
  type TransferFlowType,
  type UnlockEventRecord,
  type ValuationSampleRecord,
  type WatchedTokenRecord,
} from './types.ts';

const RETENTION_PERP_5M_MS = 14 * 86_400_000;
const RETENTION_PERP_15M_MS = 30 * 86_400_000;
const RETENTION_PERP_1H_4H_MS = 180 * 86_400_000;
const RETENTION_TRANSFERS_MS = 30 * 86_400_000;
const RETENTION_DEX_MS = 30 * 86_400_000;
const RETENTION_VALUATION_MS = 90 * 86_400_000;
const RETENTION_ALPHA_CONTROL_MS = 7 * 86_400_000;

function validOi(value: number | null): number | null {
  return value !== null && value >= 0 && Number.isFinite(value) ? value : null;
}

const TRANSFER_FLOW_TYPES: readonly TransferFlowType[] = [
  'cex_inflow',
  'cex_outflow',
  'internal_cex_rebalance',
  'peer_transfer',
];

function expectChainId(row: SqliteRow, column: string): TokenRegimeChainId {
  const n = expectSqliteNumber(row, column);
  if (!isSupportedChainId(n)) throw new TypeError(`SQLite 列 ${column} 链 ID 非法：${n}`);
  return n;
}

function decodeOnchainCursor(row: SqliteRow): OnchainScanCursor {
  return {
    chainId: expectChainId(row, 'chainId'),
    tokenAddress: expectSqliteString(row, 'tokenAddress'),
    tokenId: expectSqliteNullableString(row, 'tokenId'),
    decimals: expectSqliteNullableNumber(row, 'decimals'),
    lastBlock: expectSqliteNullableNumber(row, 'lastBlock'),
    lastBlockHash: expectSqliteNullableString(row, 'lastBlockHash'),
    lastScanAt: expectSqliteNullableNumber(row, 'lastScanAt'),
    lastError: expectSqliteNullableString(row, 'lastError'),
    firstBlock: expectSqliteNullableNumber(row, 'firstBlock'),
    coveredFrom: expectSqliteNullableNumber(row, 'coveredFrom'),
    coveredTo: expectSqliteNullableNumber(row, 'coveredTo'),
    truncated: Boolean(expectSqliteNullableNumber(row, 'truncated')),
    retryBlocks: expectSqliteNullableNumber(row, 'retryBlocks'),
    retryProbeWait: expectSqliteNullableNumber(row, 'retryProbeWait'),
    retryProbeBackoff: expectSqliteNullableNumber(row, 'retryProbeBackoff'),
    endpointLabel: expectSqliteNullableString(row, 'endpointLabel'),
  };
}

function decodeOnchainWindowStats(row: SqliteRow): Omit<OnchainWindow, 'largeTransfers'> {
  return {
    inflow24h: expectSqliteNumber(row, 'inflow24h'),
    outflow24h: expectSqliteNumber(row, 'outflow24h'),
    inflow1h: expectSqliteNumber(row, 'inflow1h'),
    outflow1h: expectSqliteNumber(row, 'outflow1h'),
    mmOrTreasury24h: expectSqliteNumber(row, 'mmOrTreasury24h'),
    recipient24h: expectSqliteNumber(row, 'recipient24h'),
    internalCount24h: expectSqliteNumber(row, 'internalCount24h'),
    missingUsd24h: expectSqliteNumber(row, 'missingUsd24h'),
    missingUsd1h: expectSqliteNumber(row, 'missingUsd1h'),
  };
}

function decodeOnchainTransfer(row: SqliteRow): OnchainTransferRecord {
  return {
    chainId: expectChainId(row, 'chainId'),
    tokenId: expectSqliteString(row, 'tokenId'),
    tokenAddress: expectSqliteString(row, 'tokenAddress'),
    txHash: expectSqliteString(row, 'txHash'),
    logIndex: expectSqliteNumber(row, 'logIndex'),
    blockNumber: expectSqliteNumber(row, 'blockNumber'),
    timestamp: expectSqliteNumber(row, 'timestamp'),
    fromAddress: expectSqliteString(row, 'fromAddress'),
    toAddress: expectSqliteString(row, 'toAddress'),
    amountTokens: expectSqliteNumber(row, 'amountTokens'),
    usdValue: expectSqliteNullableNumber(row, 'usdValue'),
    flowType: expectSqliteEnum(row, 'flowType', TRANSFER_FLOW_TYPES),
    fromTagType: expectSqliteNullableEnum(row, 'fromTagType', ADDRESS_TAG_TYPES),
    fromLabel: expectSqliteNullableString(row, 'fromLabel'),
    toTagType: expectSqliteNullableEnum(row, 'toTagType', ADDRESS_TAG_TYPES),
    toLabel: expectSqliteNullableString(row, 'toLabel'),
    exchangeName: expectSqliteNullableString(row, 'exchangeName'),
  };
}

function decodeOnchainTransferWithRowId(row: SqliteRow): OnchainTransferRecord & { id: number } {
  return {
    id: expectSqliteNumber(row, 'id'),
    ...decodeOnchainTransfer(row),
  };
}

export interface OnchainScanCursor {
  chainId: TokenRegimeChainId;
  tokenAddress: string;
  lastBlock: number | null;
  lastBlockHash: string | null;
  lastScanAt: number | null;
  lastError: string | null;
  tokenId?: string | null;
  decimals?: number | null;
  firstBlock?: number | null;
  coveredFrom?: number | null;
  coveredTo?: number | null;
  truncated?: boolean;
  retryBlocks?: number | null;
  retryProbeWait?: number | null;
  retryProbeBackoff?: number | null;
  endpointLabel?: string | null;
}

export interface OnchainWindow {
  inflow24h: number;
  outflow24h: number;
  inflow1h: number;
  outflow1h: number;
  mmOrTreasury24h: number;
  recipient24h: number;
  internalCount24h: number;
  missingUsd1h: number;
  missingUsd24h: number;
  largeTransfers: OnchainTransferRecord[];
}

export interface SaveWatchedTokenInput {
  id?: string;
  symbol: string;
  displayName?: string;
  llamaSlug?: string | null;
  totalSupply?: number | null;
  notes?: string;
  enabled?: boolean;
  chains: TokenChainBinding[];
}

export interface SaveAddressTagInput {
  chainId: TokenRegimeChainId;
  address: string;
  tokenId: string | null;
  tagType: AddressTagType;
  label: string;
  exchangeName: string | null;
}

export interface SaveUnlockEventInput {
  id?: string;
  tokenId: string;
  unlockAt: number;
  amountTokens: number;
  pctCirculating: number | null;
  category: UnlockCategory;
  recipientAddress: string | null;
  note: string;
}

export type PerpOiGap = {
  exchange: string;
  interval: '1h' | '4h';
  missing: number;
  oldest: number;
  nextStart: number;
  attempts: number;
  retryAt: number;
  scanAfter: number;
  venueUntil: number;
};

export interface TokenRegimeStore extends TokenRegimeAlertPersistence {
  status(): { degraded: boolean; error: string | null };
  revision(): number;
  saveSampling(change: TokenRegimeSamplingChange, now: number): boolean;
  listWatchedTokens(): WatchedTokenRecord[];
  getWatchedToken(id: string): WatchedTokenRecord | null;
  saveWatchedToken(input: SaveWatchedTokenInput, now: number): WatchedTokenRecord;
  deleteWatchedToken(id: string): boolean;

  listAddressTags(tokenId?: string | null): AddressTagRecord[];
  editAddressTags(edit: () => void, tokenId: string | null, reclassify: (id: string) => void): void;
  saveAddressTag(input: SaveAddressTagInput, now: number): AddressTagRecord;
  deleteAddressTag(chainId: TokenRegimeChainId, address: string, tokenId: string | null): boolean;

  listUnlockEvents(tokenId?: string): UnlockEventRecord[];
  saveUnlockEvent(input: SaveUnlockEventInput, now: number): UnlockEventRecord;
  deleteUnlockEvent(id: string): boolean;

  /** L214：返回每个 (tokenId, exchange, interval) 库中已落盘的最大 bucket_ts。 */
  getMaxPerpBucketTs(tokenId: string, exchange: string, interval: PerpHistoryInterval): number | null;
  /** L214：只接受 >= 已记录最新桶的样本，闭合历史桶不覆写，不接受倒退覆盖。 */
  upsertPerpBars(samples: readonly PerpBarSample[], options?: {
    allowHistoricalBackfill?: boolean; oiOnly?: boolean;
  }): number;
  perpOiGaps(tokenId: string, now: number): PerpOiGap[];
  recordOiRetry(tokenId: string, exchange: string, interval: '1h' | '4h', retry: {
    attempts: number; retryAt: number; scanAfter: number; venueUntil: number;
  } | null): void;
  oiVenueCooldowns(now: number): Record<string, number>;
  extendOiVenueCooldown(exchange: string, until: number): boolean;
  queryPerpBars(tokenId: string, interval: PerpHistoryInterval, fromMs: number, toMs: number): PerpBarSample[];

  getOnchainCursor(chainId: TokenRegimeChainId, tokenAddress: string): OnchainScanCursor | null;
  listOnchainCursorsForToken(tokenId: string): OnchainScanCursor[];
  upsertOnchainCursor(cursor: OnchainScanCursor): void;
  commitOnchainScan(cursor: OnchainScanCursor, rows: readonly OnchainTransferRecord[], replaceFromBlock?: number, replaceThroughBlock?: number): void;
  queryOnchainWindow(tokenId: string, through: number, recipients: string[], largeMinUsd: number | null): OnchainWindow;

  insertOnchainTransfers(rows: readonly OnchainTransferRecord[]): number;
  queryOnchainTransfers(tokenId: string, sinceMs: number, limit?: number, toMs?: number): OnchainTransferRecord[];
  reclassifyTransfersForToken(tokenId: string, classify: (row: OnchainTransferRecord) => OnchainTransferRecord): void;

  upsertHolderSnapshot(snapshot: HolderSnapshotRecord): void;
  getLatestHolderSnapshots(tokenId: string): HolderSnapshotRecord[];

  upsertDexSample(sample: DexSampleRecord): void;
  getLatestDexSample(tokenId: string, at?: number, sinceMs?: number): DexSampleRecord | null;
  queryDexSamples(tokenId: string, sinceMs: number, latestAt?: number): DexSampleRecord[];

  upsertValuationSample(sample: ValuationSampleRecord): void;
  getLatestValuationSample(tokenId: string, sinceMs?: number): ValuationSampleRecord | null;

  appendRegimeHistory(
    entry: Omit<RegimeHistoryRecord, 'id'>,
    pending?: { price: number | null; prevDurationMs: number | null },
  ): RegimeHistoryRecord | null;
  listRegimeHistory(tokenId: string, limit?: number): RegimeHistoryRecord[];

  listAlphaControlSnapshots(): AlphaControlRecord[];
  getAlphaControlSnapshot(alphaKey: string): AlphaControlRecord | null;
  upsertAlphaControlSnapshots(records: readonly AlphaControlRecord[]): void;
  getAlphaControlMeta(): AlphaControlMetaRecord | null;
  saveAlphaControlMeta(meta: AlphaControlMetaRecord): void;

  pruneAndCheckpoint(now: number): void;
  close(): void;
}

function writeAlertState(db: DatabaseSync, state: TokenRegimeAlertRuleState): void {
  db.prepare(
    `INSERT INTO alert_state (rule_key, last_triggered_at, meta, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(rule_key) DO UPDATE SET
       last_triggered_at = excluded.last_triggered_at,
       meta = excluded.meta,
       updated_at = excluded.updated_at`,
  ).run(state.ruleKey, state.lastTriggeredAt, state.meta, state.updatedAt);
}

function writeAlertHistory(db: DatabaseSync, entry: Omit<TokenRegimeAlertHistoryRow, 'id'>, keepLimit: number): number {
  const res = db.prepare(
    `INSERT INTO alert_history (at, token_id, symbol, kind, severity, message, delivered)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(entry.at, entry.tokenId, entry.symbol, entry.kind, entry.severity, entry.message, entry.delivered);
  db.prepare(
    `DELETE FROM alert_history WHERE id NOT IN (SELECT id FROM alert_history ORDER BY id DESC LIMIT ?)`,
  ).run(Math.max(10, keepLimit));
  return Number(res.lastInsertRowid);
}

function chainSetKey(chains: readonly TokenChainBinding[]): string {
  return chains.map(ch => `${ch.chainId}:${normalizeEvmAddress(ch.tokenAddress)}`).sort().join(',');
}

function valuationKey(token: WatchedTokenRecord): string {
  return JSON.stringify([token.symbol, token.llamaSlug, token.totalSupply, chainSetKey(token.chains)]);
}

const TRANSFER_FIELDS = `
  t.chain_id AS chainId, t.token_id AS tokenId, t.token_address AS tokenAddress, t.tx_hash AS txHash,
  t.log_index AS logIndex, t.block_number AS blockNumber, t.timestamp, t.from_address AS fromAddress,
  t.to_address AS toAddress, t.amount_tokens AS amountTokens, t.usd_value AS usdValue, t.flow_type AS flowType,
  t.from_tag_type AS fromTagType, t.from_label AS fromLabel, t.to_tag_type AS toTagType,
  t.to_label AS toLabel, t.exchange_name AS exchangeName`;

const BOUND_TRANSFERS = `
  FROM onchain_transfers t JOIN token_chains b USING (token_id, chain_id, token_address)
  WHERE t.token_id = $token AND t.timestamp BETWEEN $since AND $through`;

// 缺少扫描证明的旧流水仅在库中保留。明细和汇总共用当前绑定、精度和覆盖区间。
const COVERED_TRANSFERS = `${BOUND_TRANSFERS}
  AND EXISTS (SELECT 1 FROM onchain_scan_cursors c
    WHERE c.chain_id = t.chain_id AND c.token_address = t.token_address AND c.token_id = t.token_id
      AND c.decimals = b.decimals AND t.block_number BETWEEN c.first_block AND c.last_block)`;

const TRANSFER_ORDER = 'ORDER BY t.timestamp DESC, t.block_number DESC, t.log_index DESC, t.chain_id, t.tx_hash';

function writeTransfers(db: DatabaseSync, rows: readonly OnchainTransferRecord[]): number {
  if (!rows.length) return 0;
  const stmt = db.prepare(
    `INSERT INTO onchain_transfers (
       chain_id, token_id, token_address, tx_hash, log_index, block_number, timestamp,
       from_address, to_address, amount_tokens, usd_value, flow_type,
       from_tag_type, from_label, to_tag_type, to_label, exchange_name
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chain_id, tx_hash, log_index) DO NOTHING`,
  );
  let inserted = 0;
  for (const r of rows) {
    const res = stmt.run(
      r.chainId, r.tokenId, normalizeEvmAddress(r.tokenAddress), r.txHash.toLowerCase(),
      r.logIndex, r.blockNumber, r.timestamp, normalizeEvmAddress(r.fromAddress), normalizeEvmAddress(r.toAddress),
      r.amountTokens, r.usdValue, r.flowType, r.fromTagType, r.fromLabel, r.toTagType, r.toLabel, r.exchangeName,
    );
    inserted += Number(res.changes);
  }
  return inserted;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function createTokenRegimeStore(options: { dir?: string; log?: (line: string) => void } = {}): TokenRegimeStore {
  const { dir, log } = options;
  let managed: ManagedSqlite | null = null;
  let db: DatabaseSync | null = null;
  let totalChangesStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  let degraded = false;
  let lastError: string | null = null;
  let closed = false;
  let samplingEnabled = false;
  // L214：内存缓存各 (tokenId, exchange, interval) 已落盘的最大桶时间，重启时从 SQLite 恢复。
  const maxBucketByKey = new Map<string, number>();

  const dbPath = dir ? join(dir, TOKEN_REGIME_DB_FILE) : ':memory:';

  try {
    managed = openManagedSqlite(dbPath, {
      busyTimeoutMs: 2000,
      foreignKeys: true,
      checkpointOnClose: 'PASSIVE',
      initSql: `
      CREATE TABLE IF NOT EXISTS sampling_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      );

      CREATE TABLE IF NOT EXISTS watched_tokens (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        display_name TEXT NOT NULL,
        llama_slug TEXT,
        total_supply REAL,
        notes TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS token_chains (
        token_id TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        token_address TEXT NOT NULL,
        decimals INTEGER NOT NULL DEFAULT 18,
        blockscout_base_url TEXT,
        PRIMARY KEY (token_id, chain_id, token_address),
        FOREIGN KEY (token_id) REFERENCES watched_tokens(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS address_tags (
        chain_id INTEGER NOT NULL,
        address TEXT NOT NULL,
        token_id TEXT NOT NULL DEFAULT '',
        tag_type TEXT NOT NULL,
        label TEXT NOT NULL,
        exchange_name TEXT,
        source TEXT NOT NULL DEFAULT 'manual',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chain_id, address, token_id)
      );

      CREATE TABLE IF NOT EXISTS token_unlock_events (
        id TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        unlock_at INTEGER NOT NULL,
        amount_tokens REAL NOT NULL,
        pct_circulating REAL,
        category TEXT NOT NULL,
        pressure_class TEXT NOT NULL,
        recipient_address TEXT,
        note TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (token_id) REFERENCES watched_tokens(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS perp_bar_samples (
        token_id TEXT NOT NULL,
        exchange TEXT NOT NULL,
        interval TEXT NOT NULL,
        bucket_ts INTEGER NOT NULL,
        close_price REAL,
        oi_coin REAL,
        oi_usd REAL,
        funding_rate_8h REAL,
        volume_usd REAL,
        PRIMARY KEY (token_id, exchange, interval, bucket_ts)
      );
      CREATE INDEX IF NOT EXISTS idx_perp_bar_query ON perp_bar_samples (token_id, interval, bucket_ts);
      CREATE INDEX IF NOT EXISTS idx_perp_bar_prune ON perp_bar_samples (interval, bucket_ts);
      CREATE TABLE IF NOT EXISTS perp_oi_retry (
        token_id TEXT NOT NULL, exchange TEXT NOT NULL, interval TEXT NOT NULL,
        attempts INTEGER NOT NULL, retry_at INTEGER NOT NULL,
        scan_after INTEGER NOT NULL, venue_until INTEGER NOT NULL,
        PRIMARY KEY (token_id, exchange, interval)
      );

      CREATE TABLE IF NOT EXISTS onchain_scan_cursors (
        chain_id INTEGER NOT NULL,
        token_address TEXT NOT NULL,
        last_block INTEGER,
        last_block_hash TEXT,
        last_scan_at INTEGER,
        last_error TEXT,
        PRIMARY KEY (chain_id, token_address)
      );

      CREATE TABLE IF NOT EXISTS onchain_transfers (
        chain_id INTEGER NOT NULL,
        token_id TEXT NOT NULL,
        token_address TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        amount_tokens REAL NOT NULL,
        usd_value REAL,
        flow_type TEXT NOT NULL,
        from_tag_type TEXT,
        from_label TEXT,
        to_tag_type TEXT,
        to_label TEXT,
        exchange_name TEXT,
        PRIMARY KEY (chain_id, tx_hash, log_index)
      );
      CREATE INDEX IF NOT EXISTS idx_onchain_transfers_token_ts ON onchain_transfers (token_id, timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_onchain_flow_window ON onchain_transfers (token_id, timestamp)
        WHERE flow_type != 'peer_transfer';
      CREATE INDEX IF NOT EXISTS idx_onchain_transfer_owner ON onchain_transfers (token_id);
      CREATE INDEX IF NOT EXISTS idx_onchain_transfer_range ON onchain_transfers (chain_id, token_address, block_number);
      CREATE INDEX IF NOT EXISTS idx_onchain_transfer_ts ON onchain_transfers (timestamp);

      CREATE TABLE IF NOT EXISTS onchain_holder_snapshots (
        token_id TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        captured_at INTEGER NOT NULL,
        source_mode TEXT NOT NULL,
        top10_pct REAL,
        top20_pct REAL,
        total_supply REAL,
        holders_json TEXT NOT NULL,
        PRIMARY KEY (token_id, chain_id, captured_at)
      );
      CREATE INDEX IF NOT EXISTS idx_onchain_holder_captured ON onchain_holder_snapshots (captured_at);

      CREATE TABLE IF NOT EXISTS dex_samples (
        token_id TEXT NOT NULL,
        bucket_at INTEGER NOT NULL,
        liquidity_usd REAL NOT NULL,
        volume_m5 REAL NOT NULL,
        volume_h1 REAL NOT NULL,
        volume_h6 REAL NOT NULL,
        volume_h24 REAL NOT NULL,
        buys_m5 INTEGER NOT NULL,
        sells_m5 INTEGER NOT NULL,
        buys_h1 INTEGER NOT NULL,
        sells_h1 INTEGER NOT NULL,
        buys_h24 INTEGER NOT NULL,
        sells_h24 INTEGER NOT NULL,
        sell_share_h1 REAL,
        buy_sell_ratio_h1 REAL,
        turnover_to_liq_h1 REAL,
        pools_json TEXT NOT NULL,
        PRIMARY KEY (token_id, bucket_at)
      );
      CREATE INDEX IF NOT EXISTS idx_dex_samples_bucket ON dex_samples (bucket_at);

      CREATE TABLE IF NOT EXISTS valuation_samples (
        token_id TEXT NOT NULL,
        bucket_at INTEGER NOT NULL,
        tvl_usd REAL,
        fdv_usd REAL,
        mcap_usd REAL,
        tvl_fdv_ratio REAL,
        source TEXT NOT NULL,
        PRIMARY KEY (token_id, bucket_at)
      );
      CREATE INDEX IF NOT EXISTS idx_valuation_samples_bucket ON valuation_samples (bucket_at);

      CREATE TABLE IF NOT EXISTS regime_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        token_id TEXT NOT NULL,
        from_regime TEXT NOT NULL,
        to_regime TEXT NOT NULL,
        switched_at INTEGER NOT NULL,
        evidences_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_regime_history_token ON regime_history (token_id, switched_at DESC);

      CREATE TABLE IF NOT EXISTS alert_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alert_state (
        rule_key TEXT PRIMARY KEY,
        last_triggered_at INTEGER,
        meta TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        token_id TEXT NOT NULL,
        symbol TEXT NOT NULL,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        message TEXT NOT NULL,
        delivered TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alert_history_at ON alert_history (at DESC);

      CREATE TABLE IF NOT EXISTS alpha_control_snapshots (
        alpha_key TEXT PRIMARY KEY,
        alpha_id TEXT,
        symbol TEXT NOT NULL,
        name TEXT NOT NULL,
        chain_norm TEXT NOT NULL,
        chain_id_raw TEXT NOT NULL,
        contract_address TEXT,
        decimals INTEGER,
        listing_time INTEGER,
        online_tge INTEGER NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL,
        tier TEXT,
        window_stage TEXT NOT NULL,
        penetration_status TEXT NOT NULL,
        effective_control_min_pct REAL,
        effective_control_max_pct REAL,
        true_float_min_usd REAL,
        true_float_max_usd REAL,
        deep_scanned_at INTEGER,
        discovered_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alpha_control_verdict ON alpha_control_snapshots (verdict, listing_time DESC);
      CREATE INDEX IF NOT EXISTS idx_alpha_control_updated ON alpha_control_snapshots (updated_at DESC);

      CREATE TABLE IF NOT EXISTS alpha_control_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_discovery_at INTEGER,
        last_deep_scan_at INTEGER,
        universe_total INTEGER NOT NULL DEFAULT 0,
        in_window_45_90_count INTEGER NOT NULL DEFAULT 0,
        sources_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
      `,
    });
    db = managed.db;

    // 旧库没有开关时沿用原有采样行为。存储损坏导致无法确认开关时保持停采。
    const sampling = db.prepare('SELECT enabled FROM sampling_settings WHERE id = 1').get();
    samplingEnabled = !sampling || sampling.enabled === 1;

    managed.ensureColumns('onchain_scan_cursors', [
      { name: 'decimals', definition: 'INTEGER' },
      { name: 'first_block', definition: 'INTEGER' },
      { name: 'covered_from', definition: 'INTEGER' },
      { name: 'covered_to', definition: 'INTEGER' },
      { name: 'truncated', definition: 'INTEGER' },
      { name: 'retry_blocks', definition: 'INTEGER' },
      { name: 'retry_probe_wait', definition: 'INTEGER' },
      { name: 'retry_probe_backoff', definition: 'INTEGER' },
      { name: 'token_id', definition: 'TEXT' },
      { name: 'endpoint_label', definition: 'TEXT' },
    ]);
    // 回退版本通过 UPDATE 单独推进游标，不可沿用之前的覆盖证明。新版本整行替换。
    db.exec(`CREATE TRIGGER IF NOT EXISTS invalidate_legacy_scan AFTER UPDATE OF last_block, last_scan_at
       ON onchain_scan_cursors BEGIN
         UPDATE onchain_scan_cursors SET covered_from=NULL, covered_to=NULL, first_block=NULL
           WHERE chain_id=NEW.chain_id AND token_address=NEW.token_address;
       END`);

    // 旧样本缺少采样时的完整绑定集合，可能混合了其他链的池及 FDV，保留原行但不作新口径证据。
    for (const table of ['dex_samples', 'valuation_samples']) {
      managed.ensureColumns(table, [
        { name: 'binding_key', definition: 'TEXT' },
        { name: 'sampled_at', definition: 'INTEGER' },
      ]);
    }

    // v0.287.0 曾把单期原值混入 funding_rate_8h，历史周期不可还原。
    // v0.327.0 曾按 Bybit V5 双边口径写入 oi_coin/oi_usd；新版用独立列隔离 Bybit 单边口径，回退时保留双边旧列零跳变（#77 §六 P1-17）。
    managed.ensureColumns('perp_bar_samples', [
      { name: 'funding_rate_8h_v2', definition: 'REAL' },
      { name: 'funding_at_v2', definition: 'INTEGER' },
      { name: 'oi_coin_v2', definition: 'REAL' },
      { name: 'oi_usd_v2', definition: 'REAL' },
    ]);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_perp_missing_oi ON perp_bar_samples(token_id, exchange, interval, bucket_ts)
      WHERE COALESCE(CASE WHEN exchange = 'bybit' THEN oi_coin_v2 ELSE oi_coin END, -1) < 0`);
    // 持仓快照绑定精确合约地址，防止删链/换合约残留旧快照污染当前研判（#77 §六 P1-22）。
    managed.ensureColumns('onchain_holder_snapshots', [
      { name: 'token_address', definition: 'TEXT' },
    ]);

    // 旧版本历史没有交接意图，不追发。删币时删除历史也会同步取消待交付事件。
    managed.ensureColumns('regime_history', [
      { name: 'alert_key', definition: 'TEXT' },
      { name: 'alert_price', definition: 'REAL' },
      { name: 'prev_duration_ms', definition: 'INTEGER' },
      { name: 'last_alert_failure_at', definition: 'INTEGER' },
    ]);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_regime_pending ON regime_history (token_id, id) WHERE alert_key IS NOT NULL`);

    // 恢复 L214 最大已录桶时间水位
    const maxRows = db.prepare(
      'SELECT token_id, exchange, interval, MAX(bucket_ts) AS max_ts FROM perp_bar_samples GROUP BY token_id, exchange, interval',
    ).all() as Array<{ token_id: string; exchange: string; interval: string; max_ts: number | null }>;
    for (const row of maxRows) {
      if (typeof row.max_ts === 'number' && Number.isFinite(row.max_ts)) {
        maxBucketByKey.set(`${row.token_id}|${row.exchange}|${row.interval}`, row.max_ts);
      }
    }
    totalChangesStmt = db.prepare('SELECT total_changes() AS n');
  } catch (error) {
    degraded = true;
    lastError = sanitizeTokenRegimeError(error, 'token-regime.sqlite 打开失败');
    log?.(`token-regime: 独立存储打开失败，已降级为内存只读态：${lastError}`);
    managed?.close();
    managed = null;
    db = null;
    totalChangesStmt = null;
  }

  const requireDb = (): DatabaseSync => {
    if (closed || !db || degraded) {
      throw new ContractError(503, 'storage_unavailable', lastError ?? '币种阶段研判本地存储当前不可用');
    }
    return db;
  };

  function loadChains(handle: DatabaseSync, tokenId: string): TokenChainBinding[] {
    const rows = handle.prepare(
      'SELECT chain_id, token_address, decimals, blockscout_base_url FROM token_chains WHERE token_id = ? ORDER BY chain_id ASC, token_address ASC',
    ).all(tokenId) as Array<{ chain_id: number; token_address: string; decimals: number; blockscout_base_url: string | null }>;
    const out: TokenChainBinding[] = [];
    for (const r of rows) {
      if (!isSupportedChainId(r.chain_id) || !isValidEvmAddress(r.token_address)) continue;
      out.push({
        chainId: r.chain_id,
        tokenAddress: normalizeEvmAddress(r.token_address),
        decimals: Number.isInteger(r.decimals) && r.decimals >= 0 && r.decimals <= 36 ? r.decimals : 18,
        blockscoutBaseUrl: typeof r.blockscout_base_url === 'string' && r.blockscout_base_url ? r.blockscout_base_url : null,
      });
    }
    return out;
  }

  function mapWatchedRow(handle: DatabaseSync, r: {
    id: string;
    symbol: string;
    display_name: string;
    llama_slug: string | null;
    total_supply: number | null;
    notes: string;
    enabled: number;
    created_at: number;
    updated_at: number;
  }): WatchedTokenRecord {
    return {
      id: r.id,
      symbol: r.symbol,
      displayName: r.display_name,
      llamaSlug: r.llama_slug ?? null,
      totalSupply: typeof r.total_supply === 'number' && Number.isFinite(r.total_supply) && r.total_supply > 0 ? r.total_supply : null,
      notes: r.notes ?? '',
      enabled: Boolean(r.enabled),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      chains: loadChains(handle, r.id),
    };
  }

  function builtinTags(): AddressTagRecord[] {
    return BUILTIN_CEX_SEEDS.map(seed => ({
      chainId: seed.chainId,
      address: normalizeEvmAddress(seed.address),
      tokenId: null,
      tagType: seed.tagType,
      label: seed.label,
      exchangeName: seed.exchangeName,
      source: 'builtin',
      updatedAt: 0,
    }));
  }

  return {
    status() {
      return { degraded: degraded || closed || !db, error: lastError };
    },
    revision() {
      if (!db || !totalChangesStmt || degraded || closed) return -1;
      try {
        return Number((totalChangesStmt.get() as { n: number | bigint }).n);
      } catch {
        return -1;
      }
    },
    samplingEnabled() {
      return samplingEnabled && !degraded && !closed;
    },
    saveSampling(change, now) {
      const handle = requireDb();
      const flag = change.samplingEnabled ? 1 : 0;
      if (change.tokenId !== undefined) {
        const row = handle.prepare('SELECT enabled FROM watched_tokens WHERE id = ?').get(change.tokenId);
        if (!row) throw new ContractError(404, 'not_found', '观察币不存在');
        if (row.enabled === flag) return false;
        handle.prepare('UPDATE watched_tokens SET enabled = ?, updated_at = ? WHERE id = ?').run(flag, now, change.tokenId);
        return true;
      }
      if (samplingEnabled === change.samplingEnabled) return false;
      handle.prepare('INSERT INTO sampling_settings (id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled')
        .run(flag);
      samplingEnabled = change.samplingEnabled;
      return true;
    },
    isAvailable() {
      return Boolean(db && !degraded && !closed);
    },
    storageError() {
      return degraded || closed || !db ? (lastError ?? '币种阶段研判本地存储当前不可用') : null;
    },

    listWatchedTokens() {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          'SELECT id, symbol, display_name, llama_slug, total_supply, notes, enabled, created_at, updated_at FROM watched_tokens ORDER BY created_at ASC, symbol ASC',
        ).all() as Array<{
          id: string;
          symbol: string;
          display_name: string;
          llama_slug: string | null;
          total_supply: number | null;
          notes: string;
          enabled: number;
          created_at: number;
          updated_at: number;
        }>;
        return rows.map(r => mapWatchedRow(db!, r));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取观察池失败');
        return [];
      }
    },

    getWatchedToken(id: string) {
      if (!db || degraded || closed) return null;
      try {
        const row = db.prepare(
          'SELECT id, symbol, display_name, llama_slug, total_supply, notes, enabled, created_at, updated_at FROM watched_tokens WHERE id = ?',
        ).get(id) as {
          id: string;
          symbol: string;
          display_name: string;
          llama_slug: string | null;
          total_supply: number | null;
          notes: string;
          enabled: number;
          created_at: number;
          updated_at: number;
        } | undefined;
        return row ? mapWatchedRow(db, row) : null;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取观察币失败');
        return null;
      }
    },

    saveWatchedToken(input, now) {
      const handle = requireDb();
      const symbol = normalizeSymbol(input.symbol);
      if (!symbol) throw new ContractError(400, 'invalid_input', '币种符号不能为空');
      const id = input.id?.trim() || symbol.toLowerCase();
      const displayName = (input.displayName?.trim() || symbol).slice(0, 48);
      const llamaSlug = input.llamaSlug?.trim() || null;
      const totalSupply = typeof input.totalSupply === 'number' && Number.isFinite(input.totalSupply) && input.totalSupply > 0
        ? input.totalSupply
        : null;
      const notes = (input.notes ?? '').trim().slice(0, 200);
      try {
        const result = withImmediateTransaction(handle, () => {
          const existing = handle.prepare('SELECT symbol, created_at, enabled FROM watched_tokens WHERE id = ?').get(id) as
            | { symbol: string; created_at: number; enabled: number }
            | undefined;
          // 各维历史与告警均按 id 归属，修改符号会把原币历史错误地交给新币。
          if (existing && existing.symbol !== symbol) {
            throw new ContractError(400, 'invalid_input', '已有观察币不能更换符号，请单独添加新币种');
          }
          const enabled = input.enabled ?? (existing?.enabled !== 0);
          if (!existing) {
            const countRow = handle.prepare('SELECT COUNT(*) AS cnt FROM watched_tokens').get() as { cnt: number } | undefined;
            if ((countRow?.cnt ?? 0) >= TOKEN_REGIME_MAX_WATCHED) {
              throw new ContractError(400, 'limit_reached', `深度观察池最多保存 ${TOKEN_REGIME_MAX_WATCHED} 个币种，请先移除不关注的币种`);
            }
          }
          const createdAt = existing?.created_at ?? now;
          handle.prepare(
            `INSERT INTO watched_tokens (id, symbol, display_name, llama_slug, total_supply, notes, enabled, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               display_name = excluded.display_name,
               llama_slug = excluded.llama_slug,
               total_supply = excluded.total_supply,
               notes = excluded.notes,
               enabled = excluded.enabled,
               updated_at = excluded.updated_at`,
          ).run(id, symbol, displayName, llamaSlug, totalSupply, notes, enabled ? 1 : 0, createdAt, now);

          handle.prepare('DELETE FROM token_chains WHERE token_id = ?').run(id);
          const dedup = new Set<string>();
          const cleanChains: TokenChainBinding[] = [];
          for (const ch of input.chains) {
            if (!isSupportedChainId(ch.chainId) || !isValidEvmAddress(ch.tokenAddress)) {
              throw new ContractError(400, 'invalid_input', '链合约地址或链 ID 无效');
            }
            const addr = normalizeEvmAddress(ch.tokenAddress);
            const key = `${ch.chainId}:${addr}`;
            if (dedup.has(key)) continue;
            dedup.add(key);
            const decimals = Number.isInteger(ch.decimals) && ch.decimals >= 0 && ch.decimals <= 36 ? ch.decimals : 18;
            const bsUrl = ch.blockscoutBaseUrl?.trim() || null;
            handle.prepare(
              'INSERT INTO token_chains (token_id, chain_id, token_address, decimals, blockscout_base_url) VALUES (?, ?, ?, ?, ?)',
            ).run(id, ch.chainId, addr, decimals, bsUrl);
            cleanChains.push({ chainId: ch.chainId, tokenAddress: addr, decimals, blockscoutBaseUrl: bsUrl });
          }
          handle.prepare(`DELETE FROM onchain_scan_cursors AS c
            WHERE token_id = ? AND NOT EXISTS (
              SELECT 1 FROM token_chains b WHERE b.token_id = c.token_id AND b.chain_id = c.chain_id
                AND b.token_address = c.token_address AND b.decimals = c.decimals)`).run(id);
          handle.prepare(`DELETE FROM onchain_holder_snapshots AS h
            WHERE token_id = ? AND (
              h.token_address IS NULL OR NOT EXISTS (
                SELECT 1 FROM token_chains b
                WHERE b.token_id = h.token_id AND b.chain_id = h.chain_id AND b.token_address = h.token_address
              )
            )`).run(id);
          return {
            id,
            symbol,
            displayName,
            llamaSlug,
            totalSupply,
            notes,
            enabled,
            createdAt,
            updatedAt: now,
            chains: cleanChains,
          };
        });
        lastError = null;
        return result;
      } catch (error) {
        if (error instanceof ContractError) throw error;
        lastError = sanitizeTokenRegimeError(error, '保存观察币失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },

    deleteWatchedToken(id: string) {
      const handle = requireDb();
      try {
        const res = withImmediateTransaction(handle, () => {
          handle.prepare('DELETE FROM perp_bar_samples WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM perp_oi_retry WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM onchain_transfers WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM onchain_scan_cursors WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM onchain_holder_snapshots WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM dex_samples WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM valuation_samples WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM regime_history WHERE token_id = ?').run(id);
          handle.prepare('DELETE FROM address_tags WHERE token_id = ?').run(id);
          return handle.prepare('DELETE FROM watched_tokens WHERE id = ?').run(id);
        });
        for (const k of [...maxBucketByKey.keys()]) {
          if (k.startsWith(`${id}|`)) maxBucketByKey.delete(k);
        }
        lastError = null;
        return Number(res.changes ?? 0) > 0;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '移除观察币失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },

    listAddressTags(tokenId = null) {
      const merged = new Map<string, AddressTagRecord>();
      // 先加载内置 CEX 种子（最低优先级），手动全局/币种级标签按顺序覆盖
      for (const b of builtinTags()) {
        merged.set(`${b.chainId}:${b.address}:`, b);
      }
      if (db && !degraded && !closed) {
        try {
          const rows = (tokenId
            ? db.prepare(
                `SELECT chain_id, address, token_id, tag_type, label, exchange_name, source, updated_at
                 FROM address_tags WHERE token_id = '' OR token_id = ? ORDER BY updated_at DESC`,
              ).all(tokenId)
            : db.prepare(
                `SELECT chain_id, address, token_id, tag_type, label, exchange_name, source, updated_at
                 FROM address_tags ORDER BY updated_at DESC`,
              ).all()) as Array<{
            chain_id: number;
            address: string;
            token_id: string;
            tag_type: string;
            label: string;
            exchange_name: string | null;
            source: string;
            updated_at: number;
          }>;
          for (const r of rows) {
            if (!isSupportedChainId(r.chain_id) || !isValidEvmAddress(r.address) || !isValidAddressTagType(r.tag_type)) continue;
            const addr = normalizeEvmAddress(r.address);
            const tid = r.token_id ? r.token_id : null;
            merged.set(`${r.chain_id}:${addr}:${tid ?? ''}`, {
              chainId: r.chain_id,
              address: addr,
              tokenId: tid,
              tagType: r.tag_type,
              label: r.label,
              exchangeName: r.exchange_name ?? null,
              source: r.source === 'builtin' ? 'builtin' : 'manual',
              updatedAt: r.updated_at,
            });
          }
        } catch (error) {
          lastError = sanitizeTokenRegimeError(error, '读取地址标签失败');
          throw new ContractError(503, 'storage_unavailable', lastError);
        }
      }
      return [...merged.values()];
    },

    editAddressTags(edit, tokenId, reclassify) {
      const handle = requireDb();
      try {
        withImmediateTransaction(handle, () => {
          edit();
          const targets = tokenId ? [{ id: tokenId }] : handle.prepare('SELECT id FROM watched_tokens').all() as Array<{ id: string }>;
          for (const { id } of targets) reclassify(id);
        });
      } catch (error) {
        if (error instanceof ContractError) throw error;
        lastError = sanitizeTokenRegimeError(error, '更新地址标签或重算流水失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },

    saveAddressTag(input, now) {
      const handle = requireDb();
      if (!isSupportedChainId(input.chainId) || !isValidEvmAddress(input.address) || !isValidAddressTagType(input.tagType)) {
        throw new ContractError(400, 'invalid_input', '地址标签参数无效');
      }
      const addr = normalizeEvmAddress(input.address);
      const tokenIdKey = input.tokenId?.trim() || '';
      const label = input.label.trim().slice(0, 60);
      const exchangeName = input.exchangeName?.trim().slice(0, 32) || null;
      handle.prepare(
        `INSERT INTO address_tags (chain_id, address, token_id, tag_type, label, exchange_name, source, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)
         ON CONFLICT(chain_id, address, token_id) DO UPDATE SET
           tag_type = excluded.tag_type,
           label = excluded.label,
           exchange_name = excluded.exchange_name,
           source = 'manual',
           updated_at = excluded.updated_at`,
      ).run(input.chainId, addr, tokenIdKey, input.tagType, label, exchangeName, now);
      lastError = null;
      return {
        chainId: input.chainId,
        address: addr,
        tokenId: tokenIdKey || null,
        tagType: input.tagType,
        label,
        exchangeName,
        source: 'manual',
        updatedAt: now,
      };
    },

    deleteAddressTag(chainId, address, tokenId) {
      const handle = requireDb();
      const addr = normalizeEvmAddress(address);
      const res = handle.prepare(
        `DELETE FROM address_tags WHERE chain_id = ? AND address = ? AND token_id = ? AND source = 'manual'`,
      ).run(chainId, addr, tokenId?.trim() || '');
      lastError = null;
      return Number(res.changes ?? 0) > 0;
    },

    listUnlockEvents(tokenId) {
      if (!db || degraded || closed) return [];
      try {
        const rows = (tokenId
          ? db.prepare(
              `SELECT id, token_id, unlock_at, amount_tokens, pct_circulating, category, pressure_class, recipient_address, note, updated_at
               FROM token_unlock_events WHERE token_id = ? ORDER BY unlock_at ASC`,
            ).all(tokenId)
          : db.prepare(
              `SELECT id, token_id, unlock_at, amount_tokens, pct_circulating, category, pressure_class, recipient_address, note, updated_at
               FROM token_unlock_events ORDER BY unlock_at ASC`,
            ).all()) as Array<{
          id: string;
          token_id: string;
          unlock_at: number;
          amount_tokens: number;
          pct_circulating: number | null;
          category: string;
          pressure_class: string;
          recipient_address: string | null;
          note: string;
          updated_at: number;
        }>;
        return rows
          .filter(r => isValidUnlockCategory(r.category))
          .map(r => {
            const cat = r.category as UnlockCategory;
            return {
              id: r.id,
              tokenId: r.token_id,
              unlockAt: r.unlock_at,
              amountTokens: r.amount_tokens,
              pctCirculating: r.pct_circulating,
              category: cat,
              pressureClass: unlockPressureClass(cat),
              recipientAddress: r.recipient_address ?? null,
              note: r.note ?? '',
              updatedAt: r.updated_at,
            };
          });
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取解锁日历失败');
        return [];
      }
    },

    saveUnlockEvent(input, now) {
      const handle = requireDb();
      if (!isValidUnlockCategory(input.category)) {
        throw new ContractError(400, 'invalid_input', '解锁类别无效');
      }
      const id = input.id?.trim() || randomUUID();
      const pressureClass = unlockPressureClass(input.category);
      const recipient = input.recipientAddress && isValidEvmAddress(input.recipientAddress)
        ? normalizeEvmAddress(input.recipientAddress)
        : null;
      const note = (input.note ?? '').trim().slice(0, 160);
      handle.prepare(
        `INSERT INTO token_unlock_events (id, token_id, unlock_at, amount_tokens, pct_circulating, category, pressure_class, recipient_address, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           unlock_at = excluded.unlock_at,
           amount_tokens = excluded.amount_tokens,
           pct_circulating = excluded.pct_circulating,
           category = excluded.category,
           pressure_class = excluded.pressure_class,
           recipient_address = excluded.recipient_address,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      ).run(
        id,
        input.tokenId,
        input.unlockAt,
        input.amountTokens,
        input.pctCirculating,
        input.category,
        pressureClass,
        recipient,
        note,
        now,
      );
      lastError = null;
      return {
        id,
        tokenId: input.tokenId,
        unlockAt: input.unlockAt,
        amountTokens: input.amountTokens,
        pctCirculating: input.pctCirculating,
        category: input.category,
        pressureClass,
        recipientAddress: recipient,
        note,
        updatedAt: now,
      };
    },

    deleteUnlockEvent(id: string) {
      const handle = requireDb();
      const res = handle.prepare('DELETE FROM token_unlock_events WHERE id = ?').run(id);
      lastError = null;
      return Number(res.changes ?? 0) > 0;
    },

    getMaxPerpBucketTs(tokenId, exchange, interval) {
      const key = `${tokenId}|${exchange}|${interval}`;
      return maxBucketByKey.get(key) ?? null;
    },

    perpOiGaps(tokenId, now) {
      if (!db || degraded || closed) return [];
      try {
        // 以实际按币 OI 为准，Bybit 旧双边列不能证明新口径已回补；排除当前未闭合的 1h/4h 活动桶。
        const active1h = Math.floor(now / 3_600_000) * 3_600_000;
        const active4h = Math.floor(now / (4 * 3_600_000)) * (4 * 3_600_000);
        return db.prepare(
          `SELECT b.exchange, b.interval, COUNT(*) AS missing, MIN(b.bucket_ts) AS oldest,
             COALESCE(MIN(CASE WHEN b.bucket_ts > r.scan_after THEN b.bucket_ts END), MIN(b.bucket_ts)) AS nextStart,
             COALESCE(r.attempts, 0) AS attempts, COALESCE(r.retry_at, 0) AS retryAt,
             COALESCE(r.scan_after, 0) AS scanAfter, COALESCE(r.venue_until, 0) AS venueUntil
           FROM perp_bar_samples b LEFT JOIN perp_oi_retry r USING(token_id, exchange, interval)
           WHERE b.token_id = ? AND b.interval IN ('1h','4h')
             AND b.bucket_ts >= ? AND b.bucket_ts < ?
             AND (b.interval = '1h' OR b.bucket_ts < ?)
             AND COALESCE(CASE WHEN b.exchange = 'bybit' THEN b.oi_coin_v2 ELSE b.oi_coin END, -1) < 0
           GROUP BY b.exchange, b.interval`,
        ).all(tokenId, now - 30 * 86_400_000, active1h, active4h) as PerpOiGap[];
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '检查历史 OI 覆盖失败');
        return [];
      }
    },

    oiVenueCooldowns(now) {
      if (!db || degraded || closed) return {};
      try {
        const rows = db.prepare(`SELECT exchange, MAX(venue_until) AS until FROM perp_oi_retry
          WHERE venue_until > ? GROUP BY exchange`).all(now) as { exchange: string; until: number }[];
        return Object.fromEntries(rows.map(r => [r.exchange, r.until]));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取 OI 限流时间失败');
        return {};
      }
    },

    extendOiVenueCooldown(exchange, until) {
      if (!db || degraded || closed) return false;
      try {
        // 整所限流跨币、跨粒度生效，不能改动实际回补次数、扫描位置或缩短已有退避。
        db.prepare(`UPDATE perp_oi_retry SET venue_until = ?, retry_at = MAX(retry_at, ?)
          WHERE exchange = ? AND venue_until < ?`).run(until, until, exchange, until);
        return true;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '延长 OI 限流时间失败');
        return false;
      }
    },

    recordOiRetry(tokenId, exchange, interval, retry) {
      if (!db || degraded || closed) return;
      try {
        if (!retry) {
          db.prepare('DELETE FROM perp_oi_retry WHERE token_id=? AND exchange=? AND interval=?').run(tokenId, exchange, interval);
        } else {
          db.prepare(`INSERT OR REPLACE INTO perp_oi_retry (token_id, exchange, interval, attempts, retry_at, scan_after, venue_until)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(tokenId, exchange, interval, retry.attempts, retry.retryAt, retry.scanAfter, retry.venueUntil);
        }
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '记录 OI 回补退避失败');
      }
    },

    upsertPerpBars(samples, opts = {}) {
      if (!db || degraded || closed || samples.length === 0) return 0;
      const allowBackfill = opts.allowHistoricalBackfill === true;
      const handle = db;
      try {
        const pendingWatermarks = new Map<string, number>();
        const written = withImmediateTransaction(handle, () => {
          let count = 0;
          const insertOrIgnore = handle.prepare(
            `INSERT OR IGNORE INTO perp_bar_samples (
               token_id, exchange, interval, bucket_ts, close_price,
               oi_coin, oi_usd, oi_coin_v2, oi_usd_v2,
               funding_rate_8h_v2, funding_at_v2, volume_usd
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          const fillMissingOiClosed = handle.prepare(
            `UPDATE perp_bar_samples
             SET oi_coin = CASE WHEN oi_coin >= 0 THEN oi_coin ELSE ? END,
                 oi_usd = CASE WHEN oi_usd >= 0 THEN oi_usd ELSE ? END
             WHERE token_id = ? AND exchange = ? AND interval = ? AND bucket_ts = ?
               AND (COALESCE(oi_coin, -1) < 0 OR COALESCE(oi_usd, -1) < 0)`,
          );
          const fillMissingOiBybitClosed = handle.prepare(
            `UPDATE perp_bar_samples
             SET oi_coin_v2 = CASE WHEN oi_coin_v2 >= 0 THEN oi_coin_v2 ELSE ? END,
                 oi_usd_v2 = CASE WHEN oi_usd_v2 >= 0 THEN oi_usd_v2 ELSE ? END,
                 oi_coin = CASE WHEN oi_coin >= 0 THEN oi_coin ELSE ? END,
                 oi_usd = CASE WHEN oi_usd >= 0 THEN oi_usd ELSE ? END
             WHERE token_id = ? AND exchange = 'bybit' AND interval = ? AND bucket_ts = ?
               AND (COALESCE(oi_coin_v2, -1) < 0 OR COALESCE(oi_usd_v2, -1) < 0)`,
          );
          const upsertActive = handle.prepare(
            `INSERT INTO perp_bar_samples (
               token_id, exchange, interval, bucket_ts, close_price,
               oi_coin, oi_usd, oi_coin_v2, oi_usd_v2,
               funding_rate_8h_v2, funding_at_v2, volume_usd
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(token_id, exchange, interval, bucket_ts) DO UPDATE SET
               close_price = COALESCE(excluded.close_price, perp_bar_samples.close_price),
               oi_coin = COALESCE(excluded.oi_coin, perp_bar_samples.oi_coin),
               oi_usd = COALESCE(excluded.oi_usd, perp_bar_samples.oi_usd),
               oi_coin_v2 = COALESCE(excluded.oi_coin_v2, perp_bar_samples.oi_coin_v2),
               oi_usd_v2 = COALESCE(excluded.oi_usd_v2, perp_bar_samples.oi_usd_v2),
               funding_rate_8h_v2 = CASE
                 WHEN perp_bar_samples.funding_at_v2 IS NULL OR excluded.funding_at_v2 >= perp_bar_samples.funding_at_v2
                 THEN COALESCE(excluded.funding_rate_8h_v2, perp_bar_samples.funding_rate_8h_v2)
                 ELSE perp_bar_samples.funding_rate_8h_v2 END,
               funding_at_v2 = CASE
                 WHEN perp_bar_samples.funding_at_v2 IS NULL OR excluded.funding_at_v2 >= perp_bar_samples.funding_at_v2
                 THEN excluded.funding_at_v2 ELSE perp_bar_samples.funding_at_v2 END,
               volume_usd = COALESCE(excluded.volume_usd, perp_bar_samples.volume_usd)`,
          );
          for (const s of samples) {
            if (!Number.isFinite(s.bucketTs) || s.bucketTs <= 0) continue;
            const key = `${s.tokenId}|${s.exchange}|${s.interval}`;
            const prevMax = pendingWatermarks.get(key) ?? maxBucketByKey.get(key);
            const fundingAt = s.fundingRate8h === null ? null : s.fundingAt ?? null;
            const isBybit = s.exchange === 'bybit';
            const oiCoin = validOi(s.oiCoin), oiUsd = validOi(s.oiUsd);
            const oiCoinV2 = isBybit ? oiCoin : null;
            const oiUsdV2 = isBybit ? oiUsd : null;
            // 回退兼容：Bybit 旧列继续按双边口径落盘（2×单边），新版仅读 oi_coin_v2/oi_usd_v2
            const oiCoinLegacy = isBybit && oiCoin !== null ? oiCoin * 2 : oiCoin;
            const oiUsdLegacy = isBybit && oiUsd !== null ? oiUsd * 2 : oiUsd;
            // 普通采样可在推进水位前写入上一活动桶的最终价量。单补 OI 即便命中末桶也只填空值。
            if (opts.oiOnly || (prevMax !== undefined && s.bucketTs < prevMax)) {
              // L214：已确认的历史闭合桶严禁被新轮倒退覆写；
              // 仅在冷启动/历史回补时允许补写不存在的缺口（INSERT OR IGNORE），
              // NULL 和旧库中的负数均可单向补齐，已有有效值（含零）不可覆写。
              if (allowBackfill && !opts.oiOnly) {
                const res = insertOrIgnore.run(
                  s.tokenId, s.exchange, s.interval, s.bucketTs,
                  s.closePrice, oiCoinLegacy, oiUsdLegacy, oiCoinV2, oiUsdV2,
                  s.fundingRate8h, fundingAt, s.volumeUsd,
                );
                if (Number(res.changes ?? 0) > 0) count++;
              }
              if (oiCoin !== null || oiUsd !== null) {
                const fillRes = isBybit
                  ? fillMissingOiBybitClosed.run(oiCoinV2, oiUsdV2, oiCoinLegacy, oiUsdLegacy, s.tokenId, s.interval, s.bucketTs)
                  : fillMissingOiClosed.run(oiCoinLegacy, oiUsdLegacy, s.tokenId, s.exchange, s.interval, s.bucketTs);
                if (Number(fillRes.changes ?? 0) > 0) count++;
              }
              continue;
            }
            upsertActive.run(
              s.tokenId, s.exchange, s.interval, s.bucketTs,
              s.closePrice, oiCoinLegacy, oiUsdLegacy, oiCoinV2, oiUsdV2,
              s.fundingRate8h, fundingAt, s.volumeUsd,
            );
            count++;
            if (prevMax === undefined || s.bucketTs > prevMax) {
              pendingWatermarks.set(key, s.bucketTs);
            }
          }
          return count;
        });
        for (const [key, ts] of pendingWatermarks) maxBucketByKey.set(key, ts);
        lastError = null;
        return written;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入衍生品桶样本失败');
        return 0;
      }
    },

    queryPerpBars(tokenId, interval, fromMs, toMs) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT token_id, exchange, interval, bucket_ts, close_price,
                  CASE WHEN exchange = 'bybit' THEN oi_coin_v2 ELSE oi_coin END AS oi_coin,
                  CASE WHEN exchange = 'bybit' THEN oi_usd_v2 ELSE oi_usd END AS oi_usd,
                  funding_rate_8h_v2, funding_at_v2, volume_usd
           FROM perp_bar_samples
           WHERE token_id = ? AND interval = ? AND bucket_ts >= ? AND bucket_ts <= ?
           ORDER BY bucket_ts ASC, exchange ASC`,
        ).all(tokenId, interval, fromMs, toMs) as Array<{
          token_id: string;
          exchange: string;
          interval: string;
          bucket_ts: number;
          close_price: number | null;
          oi_coin: number | null;
          oi_usd: number | null;
          funding_rate_8h_v2: number | null;
          funding_at_v2: number | null;
          volume_usd: number | null;
        }>;
        return rows.map(r => ({
          tokenId: r.token_id,
          exchange: r.exchange,
          interval: r.interval as PerpHistoryInterval,
          bucketTs: r.bucket_ts,
          closePrice: r.close_price,
          oiCoin: validOi(r.oi_coin),
          oiUsd: validOi(r.oi_usd),
          fundingRate8h: r.funding_rate_8h_v2,
          fundingAt: r.funding_at_v2,
          volumeUsd: r.volume_usd,
        }));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '查询衍生品历史失败');
        return [];
      }
    },

    getOnchainCursor(chainId, tokenAddress) {
      const db = requireDb();
      const row = queryOne(
        db.prepare(
          `SELECT chain_id AS chainId, token_address AS tokenAddress, token_id AS tokenId, decimals,
                  last_block AS lastBlock, last_block_hash AS lastBlockHash, last_scan_at AS lastScanAt,
                  last_error AS lastError, first_block AS firstBlock, covered_from AS coveredFrom,
                  covered_to AS coveredTo, truncated, retry_blocks AS retryBlocks,
                  retry_probe_wait AS retryProbeWait, retry_probe_backoff AS retryProbeBackoff,
                  endpoint_label AS endpointLabel
             FROM onchain_scan_cursors WHERE chain_id = ? AND token_address = ?`,
        ),
        decodeOnchainCursor,
        chainId,
        normalizeEvmAddress(tokenAddress),
      );
      return row ?? null;
    },
    listOnchainCursorsForToken(tokenId) {
      if (!db || degraded || closed) return [];
      const token = this.getWatchedToken(tokenId);
      if (!token) return [];
      const out: OnchainScanCursor[] = [];
      for (const ch of token.chains) {
        let existing: OnchainScanCursor | null;
        try {
          existing = this.getOnchainCursor(ch.chainId, ch.tokenAddress);
        } catch {
          existing = null;
        }
        out.push(existing ?? {
          chainId: ch.chainId,
          tokenAddress: ch.tokenAddress,
          lastBlock: null,
          lastBlockHash: null,
          lastScanAt: null,
          lastError: null,
        });
      }
      return out;
    },

    upsertOnchainCursor(cursor) {
      requireDb().prepare(
        `INSERT OR REPLACE INTO onchain_scan_cursors
           (chain_id, token_address, last_block, last_block_hash, last_scan_at, last_error, token_id,
            decimals, first_block, covered_from, covered_to, truncated, retry_blocks,
            retry_probe_wait, retry_probe_backoff, endpoint_label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        cursor.chainId, normalizeEvmAddress(cursor.tokenAddress), cursor.lastBlock, cursor.lastBlockHash,
        cursor.lastScanAt, cursor.lastError, cursor.tokenId ?? null, cursor.decimals ?? null,
        cursor.firstBlock ?? null, cursor.coveredFrom ?? null, cursor.coveredTo ?? null,
        cursor.truncated ? 1 : 0, cursor.retryBlocks ?? null,
        cursor.retryProbeWait ?? null, cursor.retryProbeBackoff ?? null, cursor.endpointLabel ?? null,
      );
    },

    commitOnchainScan(cursor, rows, replaceFromBlock, replaceThroughBlock) {
      const handle = requireDb();
      withImmediateTransaction(handle, () => {
        if (replaceFromBlock !== undefined) {
          handle.prepare(
            'DELETE FROM onchain_transfers WHERE chain_id = ? AND token_address = ? AND block_number BETWEEN ? AND ?',
          ).run(cursor.chainId, normalizeEvmAddress(cursor.tokenAddress), replaceFromBlock, replaceThroughBlock ?? cursor.lastBlock);
        }
        writeTransfers(handle, rows);
        this.upsertOnchainCursor(cursor);
      });
    },

    insertOnchainTransfers(rows) {
      if (!db || degraded || closed || rows.length === 0) return 0;
      const handle = db;
      try {
        return withImmediateTransaction(handle, () => writeTransfers(handle, rows));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入链上大额流水失败');
        return 0;
      }
    },
    queryOnchainWindow(tokenId, through, recipients, largeMinUsd) {
      const db = requireDb();
      const hour = through - 3_600_000;
      const bounds = { $token: tokenId, $since: through - 86_400_000, $through: through };
      // 列表与窗口分开读。total() 的空集为 0，缺价行另计，由调用方按各自窗口判未知。
      const stats = queryOne(
        db.prepare(`
          SELECT total(usd_value) FILTER (WHERE flow_type = 'cex_inflow') AS inflow24h,
                 total(usd_value) FILTER (WHERE flow_type = 'cex_outflow') AS outflow24h,
                 total(usd_value) FILTER (WHERE flow_type = 'cex_inflow' AND timestamp >= $hour) AS inflow1h,
                 total(usd_value) FILTER (WHERE flow_type = 'cex_outflow' AND timestamp >= $hour) AS outflow1h,
                 total(usd_value) FILTER (WHERE flow_type = 'cex_inflow'
                   AND from_tag_type IN ('market_maker','treasury')) AS mmOrTreasury24h,
                 total(usd_value) FILTER (WHERE flow_type = 'cex_inflow'
                   AND from_address IN (SELECT value FROM json_each($recipients))) AS recipient24h,
                 count(*) FILTER (WHERE flow_type = 'internal_cex_rebalance') AS internalCount24h,
                 count(*) FILTER (WHERE flow_type IN ('cex_inflow','cex_outflow') AND usd_value IS NULL) AS missingUsd24h,
                 count(*) FILTER (WHERE flow_type IN ('cex_inflow','cex_outflow')
                   AND usd_value IS NULL AND timestamp >= $hour) AS missingUsd1h
            ${COVERED_TRANSFERS} AND flow_type != 'peer_transfer'
        `),
        decodeOnchainWindowStats,
        { ...bounds, $hour: hour, $recipients: JSON.stringify(recipients) },
      );
      if (!stats) throw new Error('链上窗口汇总查询未返回聚合行');
      const largeTransfers = largeMinUsd === null ? [] : queryRows(
        db.prepare(`
          SELECT ${TRANSFER_FIELDS} ${COVERED_TRANSFERS}
             AND flow_type = 'cex_inflow' AND usd_value >= $threshold ${TRANSFER_ORDER}
        `),
        decodeOnchainTransfer,
        { ...bounds, $since: hour, $threshold: largeMinUsd },
      );
      return { ...stats, largeTransfers };
    },

    queryOnchainTransfers(tokenId, sinceMs, limit = 200, toMs = Number.MAX_SAFE_INTEGER) {
      if (!db || degraded || closed) return [];
      try {
        return queryRows(
          db.prepare(`
            SELECT ${TRANSFER_FIELDS} ${COVERED_TRANSFERS}
              AND (flow_type != 'peer_transfer' OR from_tag_type IS NOT NULL OR to_tag_type IS NOT NULL OR usd_value >= 5000)
            ${TRANSFER_ORDER} LIMIT $limit
          `),
          decodeOnchainTransfer,
          { $token: tokenId, $since: sinceMs, $through: toMs, $limit: limit },
        );
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '查询链上转账流水失败');
        return [];
      }
    },
    reclassifyTransfersForToken(tokenId, classify) {
      const handle = requireDb();
      try {
        withImmediateTransaction(handle, () => {
          const stmt = handle.prepare(
            `UPDATE onchain_transfers
             SET flow_type = ?, from_tag_type = ?, from_label = ?, to_tag_type = ?, to_label = ?, exchange_name = ?
             WHERE chain_id = ? AND tx_hash = ? AND log_index = ?`,
          );
          const read = handle.prepare(`SELECT t.rowid AS id, ${TRANSFER_FIELDS} FROM onchain_transfers t
            WHERE token_id = ? AND t.rowid > ? ORDER BY t.rowid LIMIT 512`);
          let after = 0;
          for (;;) {
            const batch = queryRows(read, decodeOnchainTransferWithRowId, tokenId, after);
            if (!batch.length) break;
            for (const row of batch) {
              after = row.id;
              const next = classify(row);
              if (row.flowType === next.flowType && row.fromTagType === next.fromTagType && row.toTagType === next.toTagType
                && row.fromLabel === next.fromLabel && row.toLabel === next.toLabel && row.exchangeName === next.exchangeName) continue;
              stmt.run(
                next.flowType, next.fromTagType, next.fromLabel, next.toTagType, next.toLabel,
                next.exchangeName, row.chainId, row.txHash, row.logIndex,
              );
            }
          }
        });
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '重算链上流向标签失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },

    upsertHolderSnapshot(snapshot) {
      if (!db || degraded || closed) return;
      try {
        const tokenAddress = snapshot.tokenAddress && isValidEvmAddress(snapshot.tokenAddress)
          ? normalizeEvmAddress(snapshot.tokenAddress)
          : null;
        db.prepare(
          `INSERT INTO onchain_holder_snapshots (token_id, chain_id, token_address, captured_at, source_mode, top10_pct, top20_pct, total_supply, holders_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(token_id, chain_id, captured_at) DO UPDATE SET
             token_address = excluded.token_address,
             source_mode = excluded.source_mode,
             top10_pct = excluded.top10_pct,
             top20_pct = excluded.top20_pct,
             total_supply = excluded.total_supply,
             holders_json = excluded.holders_json`,
        ).run(
          snapshot.tokenId,
          snapshot.chainId,
          tokenAddress,
          snapshot.capturedAt,
          snapshot.sourceMode,
          snapshot.top10Pct,
          snapshot.top20Pct,
          snapshot.totalSupply,
          JSON.stringify(snapshot.holders),
        );
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入持仓快照失败');
      }
    },

    getLatestHolderSnapshots(tokenId) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT s.token_id, s.chain_id, s.token_address, s.captured_at, s.source_mode, s.top10_pct, s.top20_pct, s.total_supply, s.holders_json
           FROM onchain_holder_snapshots s
           INNER JOIN token_chains b
             ON b.token_id = s.token_id AND b.chain_id = s.chain_id AND b.token_address = s.token_address
           INNER JOIN (
             SELECT h.chain_id, h.token_address, MAX(h.captured_at) AS max_at
             FROM onchain_holder_snapshots h
             INNER JOIN token_chains c
               ON c.token_id = h.token_id AND c.chain_id = h.chain_id AND c.token_address = h.token_address
             WHERE h.token_id = ?
             GROUP BY h.chain_id, h.token_address
           ) latest ON s.chain_id = latest.chain_id AND s.token_address = latest.token_address AND s.captured_at = latest.max_at
           WHERE s.token_id = ?
           ORDER BY s.chain_id ASC, s.token_address ASC`,
        ).all(tokenId, tokenId) as Array<{
          token_id: string;
          chain_id: number;
          token_address: string | null;
          captured_at: number;
          source_mode: string;
          top10_pct: number | null;
          top20_pct: number | null;
          total_supply: number | null;
          holders_json: string;
        }>;
        return rows
          .filter(r => isSupportedChainId(r.chain_id))
          .map(r => ({
            tokenId: r.token_id,
            chainId: r.chain_id as TokenRegimeChainId,
            tokenAddress: r.token_address,
            capturedAt: r.captured_at,
            sourceMode: (r.source_mode === 'blockscout_v2' ? 'blockscout_v2' : 'rpc_multicall3') as HolderSourceMode,
            top10Pct: r.top10_pct,
            top20Pct: r.top20_pct,
            totalSupply: r.total_supply,
            holders: safeJsonParse<HolderEntry[]>(r.holders_json, []),
          }));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取持仓快照失败');
        return [];
      }
    },

    upsertDexSample(sample) {
      if (!db || degraded || closed) return;
      try {
        db.prepare(
          `INSERT INTO dex_samples (
             token_id, bucket_at, liquidity_usd, volume_m5, volume_h1, volume_h6, volume_h24,
             buys_m5, sells_m5, buys_h1, sells_h1, buys_h24, sells_h24,
             sell_share_h1, buy_sell_ratio_h1, turnover_to_liq_h1, pools_json, binding_key, sampled_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(token_id, bucket_at) DO UPDATE SET
             liquidity_usd = excluded.liquidity_usd,
             volume_m5 = excluded.volume_m5,
             volume_h1 = excluded.volume_h1,
             volume_h6 = excluded.volume_h6,
             volume_h24 = excluded.volume_h24,
             buys_m5 = excluded.buys_m5,
             sells_m5 = excluded.sells_m5,
             buys_h1 = excluded.buys_h1,
             sells_h1 = excluded.sells_h1,
             buys_h24 = excluded.buys_h24,
             sells_h24 = excluded.sells_h24,
             sell_share_h1 = excluded.sell_share_h1,
             buy_sell_ratio_h1 = excluded.buy_sell_ratio_h1,
             turnover_to_liq_h1 = excluded.turnover_to_liq_h1,
             pools_json = excluded.pools_json,
             binding_key = excluded.binding_key,
             sampled_at = excluded.sampled_at
           WHERE dex_samples.sampled_at IS NULL OR excluded.sampled_at >= dex_samples.sampled_at`,
        ).run(
          sample.tokenId,
          sample.bucketAt,
          sample.liquidityUsd,
          sample.volumeM5,
          sample.volumeH1,
          sample.volumeH6,
          sample.volumeH24,
          sample.buysM5,
          sample.sellsM5,
          sample.buysH1,
          sample.sellsH1,
          sample.buysH24,
          sample.sellsH24,
          sample.sellShareH1,
          sample.buySellRatioH1,
          sample.turnoverToLiqH1,
          JSON.stringify(sample.pools),
          chainSetKey(loadChains(db, sample.tokenId)),
          sample.sampledAt,
        );
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入 DEX 样本失败');
      }
    },

    getLatestDexSample(tokenId, at = Number.MAX_SAFE_INTEGER, sinceMs = 0) {
      const row = this.queryDexSamples(tokenId, sinceMs, at)[0];
      // 回退旧版后同桶更新仍可能保留新增列，须核对池中是否确有合约身份。
      return row && Array.isArray(row.pools) && row.pools.length > 0 && row.pools.every(p => isValidEvmAddress(p?.tokenAddress))
        ? row : null;
    },

    queryDexSamples(tokenId, sinceMs, latestAt) {
      if (!db || degraded || closed) return [];
      try {
        const key = chainSetKey(loadChains(db, tokenId));
        if (!key) return [];
        const cutoff = latestAt ?? Number.MAX_SAFE_INTEGER;
        const rows = db.prepare(
          `SELECT token_id, bucket_at, sampled_at, liquidity_usd, volume_m5, volume_h1, volume_h6, volume_h24,
                  buys_m5, sells_m5, buys_h1, sells_h1, buys_h24, sells_h24,
                  sell_share_h1, buy_sell_ratio_h1, turnover_to_liq_h1, pools_json
           FROM dex_samples WHERE token_id = ? AND bucket_at BETWEEN ? AND ?
             AND binding_key = ? AND sampled_at <= ? ORDER BY bucket_at DESC LIMIT ?`,
        ).all(tokenId, sinceMs, cutoff, key, cutoff, latestAt === undefined ? -1 : 1) as Array<{
          token_id: string;
          bucket_at: number;
          sampled_at: number;
          liquidity_usd: number;
          volume_m5: number;
          volume_h1: number;
          volume_h6: number;
          volume_h24: number;
          buys_m5: number;
          sells_m5: number;
          buys_h1: number;
          sells_h1: number;
          buys_h24: number;
          sells_h24: number;
          sell_share_h1: number | null;
          buy_sell_ratio_h1: number | null;
          turnover_to_liq_h1: number | null;
          pools_json: string;
        }>;
        return rows.reverse().map(r => ({
          tokenId: r.token_id,
          bucketAt: r.bucket_at,
          sampledAt: r.sampled_at,
          liquidityUsd: r.liquidity_usd,
          volumeM5: r.volume_m5,
          volumeH1: r.volume_h1,
          volumeH6: r.volume_h6,
          volumeH24: r.volume_h24,
          buysM5: r.buys_m5,
          sellsM5: r.sells_m5,
          buysH1: r.buys_h1,
          sellsH1: r.sells_h1,
          buysH24: r.buys_h24,
          sellsH24: r.sells_h24,
          sellShareH1: r.sell_share_h1,
          buySellRatioH1: r.buy_sell_ratio_h1,
          turnoverToLiqH1: r.turnover_to_liq_h1,
          pools: safeJsonParse<DexPoolEntry[]>(r.pools_json, []),
        }));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '查询 DEX 样本失败');
        return [];
      }
    },

    upsertValuationSample(sample) {
      if (!db || degraded || closed) return;
      try {
        const token = this.getWatchedToken(sample.tokenId);
        if (!token) return;
        db.prepare(
          `INSERT INTO valuation_samples (token_id, bucket_at, tvl_usd, fdv_usd, mcap_usd, tvl_fdv_ratio, source, binding_key, sampled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(token_id, bucket_at) DO UPDATE SET
             tvl_usd = excluded.tvl_usd,
             fdv_usd = excluded.fdv_usd,
             mcap_usd = excluded.mcap_usd,
             tvl_fdv_ratio = excluded.tvl_fdv_ratio,
             source = excluded.source,
             binding_key = excluded.binding_key,
             sampled_at = excluded.sampled_at
           WHERE valuation_samples.sampled_at IS NULL OR excluded.sampled_at >= valuation_samples.sampled_at`,
        ).run(
          sample.tokenId,
          sample.bucketAt,
          sample.tvlUsd,
          sample.fdvUsd,
          sample.mcapUsd,
          sample.tvlFdvRatio,
          sample.source,
          valuationKey(token),
          sample.sampledAt,
        );
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入估值样本失败');
      }
    },

    getLatestValuationSample(tokenId, sinceMs = 0) {
      if (!db || degraded || closed) return null;
      try {
        const token = this.getWatchedToken(tokenId);
        if (!token) return null;
        const row = db.prepare(
          `SELECT token_id, bucket_at, sampled_at, tvl_usd, fdv_usd, mcap_usd, tvl_fdv_ratio, source
           FROM valuation_samples WHERE token_id = ? AND binding_key = ? AND bucket_at >= ? ORDER BY bucket_at DESC LIMIT 1`,
        ).get(tokenId, valuationKey(token), sinceMs) as {
          token_id: string;
          bucket_at: number;
          sampled_at: number;
          tvl_usd: number | null;
          fdv_usd: number | null;
          mcap_usd: number | null;
          tvl_fdv_ratio: number | null;
          source: string;
        } | undefined;
        if (!row || row.source.endsWith('+FDV推算')) return null;
        return {
          tokenId: row.token_id,
          bucketAt: row.bucket_at,
          sampledAt: row.sampled_at,
          tvlUsd: row.tvl_usd,
          fdvUsd: row.fdv_usd,
          mcapUsd: row.mcap_usd,
          tvlFdvRatio: row.tvl_fdv_ratio,
          source: row.source,
        };
      } catch {
        return null;
      }
    },

    appendRegimeHistory(entry, pending) {
      if (!db || degraded || closed) return null;
      try {
        const res = db.prepare(
          `INSERT INTO regime_history (token_id, from_regime, to_regime, switched_at, evidences_json,
             alert_key, alert_price, prev_duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          entry.tokenId,
          entry.fromRegime,
          entry.toRegime,
          entry.switchedAt,
          JSON.stringify(entry.evidences),
          pending ? `token-regime:switch:${randomUUID()}` : null,
          pending?.price ?? null,
          pending?.prevDurationMs ?? null,
        );
        return {
          id: Number(res.lastInsertRowid ?? 0),
          ...entry,
        };
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入阶段切换历史失败');
        return null;
      }
    },

    pendingRegimeSwitches(tokenId) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT alert_key, from_regime, to_regime, switched_at, evidences_json, alert_price, prev_duration_ms
           FROM regime_history WHERE token_id = ? AND alert_key IS NOT NULL ORDER BY id LIMIT 4`,
        ).all(tokenId) as Array<{
          alert_key: string; from_regime: TokenRegimePhase; to_regime: TokenRegimePhase;
          switched_at: number; evidences_json: string; alert_price: number | null; prev_duration_ms: number | null;
        }>;
        return rows.filter(r => TOKEN_REGIME_PHASES.includes(r.from_regime) && TOKEN_REGIME_PHASES.includes(r.to_regime))
          .map(r => ({
            eventKey: r.alert_key, from: r.from_regime, to: r.to_regime, switchedAt: r.switched_at,
            price: r.alert_price, prevDurationMs: r.prev_duration_ms,
            evidences: safeJsonParse<RegimeEvidence[]>(r.evidences_json, []),
          }));
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取待交付切换失败');
        return [];
      }
    },

    commitRegimeSwitchAlert(eventKey, entry, state) {
      if (!db || degraded || closed) return false;
      const handle = db;
      try {
        withImmediateTransaction(handle, () => {
          if (entry?.delivered === 'failed') {
            // 每轮都可重试，同一事件的失败历史至多每 10 分钟一条。
            const logged = handle.prepare(
              `UPDATE regime_history SET last_alert_failure_at = ? WHERE alert_key = ?
               AND (last_alert_failure_at IS NULL OR last_alert_failure_at <= ? OR last_alert_failure_at > ?)`,
            ).run(entry.at, eventKey, entry.at - 600_000, entry.at);
            if (!logged.changes) return;
          } else {
            const ack = handle.prepare('UPDATE regime_history SET alert_key = NULL WHERE alert_key = ?').run(eventKey);
            if (ack.changes !== 1) throw new Error('待交付阶段切换不存在');
            if (state) writeAlertState(handle, state);
          }
          if (entry) entry.id = writeAlertHistory(handle, entry, TOKEN_REGIME_ALERT_HISTORY_MAX);
        });
        return true;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '阶段切换交接未确认');
        return false;
      }
    },

    listRegimeHistory(tokenId, limit = 50) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT id, token_id, from_regime, to_regime, switched_at, evidences_json
           FROM regime_history WHERE token_id = ? ORDER BY switched_at DESC, id DESC LIMIT ?`,
        ).all(tokenId, limit) as Array<{
          id: number;
          token_id: string;
          from_regime: string;
          to_regime: string;
          switched_at: number;
          evidences_json: string;
        }>;
        return rows
          .filter(
            r =>
              (TOKEN_REGIME_PHASES as readonly string[]).includes(r.from_regime)
              && (TOKEN_REGIME_PHASES as readonly string[]).includes(r.to_regime),
          )
          .map(r => ({
            id: r.id,
            tokenId: r.token_id,
            fromRegime: r.from_regime as TokenRegimePhase,
            toRegime: r.to_regime as TokenRegimePhase,
            switchedAt: r.switched_at,
            evidences: safeJsonParse<RegimeEvidence[]>(r.evidences_json, []),
          }));
      } catch {
        return [];
      }
    },

    getAlertConfig(): TokenRegimeAlertConfigRecord {
      const fallback = (): TokenRegimeAlertConfigRecord => ({
        revision: 0,
        config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, watchRegimes: [...DEFAULT_TOKEN_REGIME_ALERT_CONFIG.watchRegimes] },
        updatedAt: 0,
      });
      if (!db || degraded || closed) return fallback();
      try {
        const row = db.prepare('SELECT revision, json, updated_at FROM alert_config WHERE id = 1').get() as
          | { revision: number; json: string; updated_at: number }
          | undefined;
        if (!row) return fallback();
        const parsed = parseTokenRegimeAlertConfig(JSON.parse(row.json), {
          allowUnknown: true,
          onUnknownKeys: keys => log?.(`token-regime: alert_config 忽略未知字段（${keys.join(', ')}）`),
        });
        return {
          revision: Number.isInteger(row.revision) && row.revision >= 0 ? row.revision : 1,
          config: parsed,
          updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
        };
      } catch (error) {
        log?.(`token-regime: 告警配置解析失败，已回落默认配置：${sanitizeTokenRegimeError(error)}`);
        return fallback();
      }
    },

    saveAlertConfig(config: TokenRegimeAlertConfig, expectedRevision: number, now: number): TokenRegimeAlertConfigRecord {
      const handle = requireDb();
      const json = JSON.stringify(config);
      try {
        const result = withImmediateTransaction(handle, () => {
          const existing = handle.prepare('SELECT revision FROM alert_config WHERE id = 1').get() as
            | { revision: number }
            | undefined;
          if (!existing) {
            if (expectedRevision !== 0) {
              throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
            }
            handle.prepare('INSERT INTO alert_config (id, revision, json, updated_at) VALUES (1, 1, ?, ?)').run(json, now);
            return { revision: 1, config: { ...config, watchRegimes: [...config.watchRegimes] }, updatedAt: now };
          }
          if (existing.revision !== expectedRevision) {
            throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
          }
          const nextRevision = existing.revision + 1;
          const res = handle.prepare(
            'UPDATE alert_config SET revision = ?, json = ?, updated_at = ? WHERE id = 1 AND revision = ?',
          ).run(nextRevision, json, now, expectedRevision);
          if (Number(res.changes ?? 0) !== 1) {
            throw new ContractError(409, 'stale_revision', '告警配置已在别处修改，请先载入最新设置');
          }
          // 显式停用或取消关注时放弃相应的未交付切换，重新开启不重放。
          const watched = config.enabled && config.regimeSwitchEnabled ? config.watchRegimes : [];
          handle.prepare(`UPDATE regime_history SET alert_key = NULL WHERE alert_key IS NOT NULL
            AND to_regime NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(watched));
          return { revision: nextRevision, config: { ...config, watchRegimes: [...config.watchRegimes] }, updatedAt: now };
        });
        lastError = null;
        return result;
      } catch (error) {
        if (error instanceof ContractError) throw error;
        lastError = sanitizeTokenRegimeError(error, '保存告警配置失败');
        throw new ContractError(503, 'storage_unavailable', lastError);
      }
    },

    getAlertStates() {
      const out = new Map<string, TokenRegimeAlertRuleState>();
      if (!db || degraded || closed) return out;
      try {
        const rows = db.prepare('SELECT rule_key, last_triggered_at, meta, updated_at FROM alert_state').all() as Array<{
          rule_key: string;
          last_triggered_at: number | null;
          meta: string | null;
          updated_at: number;
        }>;
        for (const r of rows) {
          out.set(r.rule_key, {
            ruleKey: r.rule_key,
            lastTriggeredAt: r.last_triggered_at,
            meta: r.meta,
            updatedAt: r.updated_at,
          });
        }
      } catch { /* ignore */ }
      return out;
    },

    upsertAlertState(state) {
      if (!db || degraded || closed) return;
      try {
        writeAlertState(db, state);
      } catch { /* ignore */ }
    },

    appendAlertHistory(entry, keepLimit) {
      if (!db || degraded || closed) return null;
      try {
        return { id: writeAlertHistory(db, entry, keepLimit), ...entry };
      } catch {
        return null;
      }
    },

    listAlertHistory(limit) {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          `SELECT id, at, token_id, symbol, kind, severity, message, delivered
           FROM alert_history ORDER BY at DESC, id DESC LIMIT ?`,
        ).all(limit) as Array<{
          id: number;
          at: number;
          token_id: string;
          symbol: string;
          kind: TokenRegimeAlertHistoryRow['kind'];
          severity: TokenRegimeAlertHistoryRow['severity'];
          message: string;
          delivered: TokenRegimeAlertHistoryRow['delivered'];
        }>;
        return rows.map(r => ({
          id: r.id,
          at: r.at,
          tokenId: r.token_id,
          symbol: r.symbol,
          kind: r.kind,
          severity: r.severity,
          message: r.message,
          delivered: r.delivered,
        }));
      } catch {
        return [];
      }
    },

    countAlertsSince(sinceMs) {
      if (!db || degraded || closed) return 0;
      try {
        const row = db.prepare('SELECT COUNT(*) AS cnt FROM alert_history WHERE at >= ?').get(sinceMs) as
          | { cnt: number }
          | undefined;
        return Number(row?.cnt ?? 0);
      } catch {
        return 0;
      }
    },

    listAlphaControlSnapshots() {
      if (!db || degraded || closed) return [];
      try {
        const rows = db.prepare(
          'SELECT payload_json FROM alpha_control_snapshots ORDER BY updated_at DESC, alpha_key ASC',
        ).all() as Array<{ payload_json: string }>;
        const out: AlphaControlRecord[] = [];
        for (const row of rows) {
          const parsed = safeJsonParse<AlphaControlRecord | null>(row.payload_json, null);
          if (parsed && typeof parsed.alphaKey === 'string' && typeof parsed.symbol === 'string') {
            out.push(parsed);
          }
        }
        return out;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取 Alpha 高控盘快照失败');
        return [];
      }
    },

    getAlphaControlSnapshot(alphaKey: string) {
      if (!db || degraded || closed) return null;
      try {
        const row = db.prepare(
          'SELECT payload_json FROM alpha_control_snapshots WHERE alpha_key = ?',
        ).get(alphaKey) as { payload_json: string } | undefined;
        if (!row) return null;
        const parsed = safeJsonParse<AlphaControlRecord | null>(row.payload_json, null);
        return parsed && typeof parsed.alphaKey === 'string' && typeof parsed.symbol === 'string' ? parsed : null;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取单条 Alpha 高控盘快照失败');
        return null;
      }
    },

    upsertAlphaControlSnapshots(records) {
      if (!db || degraded || closed || records.length === 0) return;
      const handle = db;
      try {
        withImmediateTransaction(handle, () => {
          const stmt = handle.prepare(
            `INSERT INTO alpha_control_snapshots (
               alpha_key, alpha_id, symbol, name, chain_norm, chain_id_raw,
               contract_address, decimals, listing_time, online_tge,
               verdict, tier, window_stage, penetration_status,
               effective_control_min_pct, effective_control_max_pct,
               true_float_min_usd, true_float_max_usd,
               deep_scanned_at, discovered_at, updated_at, payload_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(alpha_key) DO UPDATE SET
               alpha_id = excluded.alpha_id,
               symbol = excluded.symbol,
               name = excluded.name,
               chain_norm = excluded.chain_norm,
               chain_id_raw = excluded.chain_id_raw,
               contract_address = excluded.contract_address,
               decimals = excluded.decimals,
               listing_time = excluded.listing_time,
               online_tge = excluded.online_tge,
               verdict = excluded.verdict,
               tier = excluded.tier,
               window_stage = excluded.window_stage,
               penetration_status = excluded.penetration_status,
               effective_control_min_pct = excluded.effective_control_min_pct,
               effective_control_max_pct = excluded.effective_control_max_pct,
               true_float_min_usd = excluded.true_float_min_usd,
               true_float_max_usd = excluded.true_float_max_usd,
               deep_scanned_at = excluded.deep_scanned_at,
               discovered_at = excluded.discovered_at,
               updated_at = excluded.updated_at,
               payload_json = excluded.payload_json`,
          );
          for (const rec of records) {
            stmt.run(
              rec.alphaKey,
              rec.alphaId,
              rec.symbol,
              rec.name,
              rec.chainNorm,
              rec.chainIdRaw,
              rec.contractAddress,
              rec.decimals,
              rec.listingTime,
              rec.onlineTge ? 1 : 0,
              rec.verdict,
              rec.tier,
              rec.windowStage,
              rec.penetrationStatus,
              rec.effectiveControlMinPct,
              rec.effectiveControlMaxPct,
              rec.trueFloatMinUsd,
              rec.trueFloatMaxUsd,
              rec.deepScannedAt,
              rec.discoveredAt,
              rec.updatedAt,
              JSON.stringify(rec),
            );
          }
        });
        lastError = null;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '写入 Alpha 高控盘快照失败');
      }
    },

    getAlphaControlMeta() {
      if (!db || degraded || closed) return null;
      try {
        const row = db.prepare(
          `SELECT last_discovery_at, last_deep_scan_at, universe_total, in_window_45_90_count, sources_json, updated_at
           FROM alpha_control_meta WHERE id = 1`,
        ).get() as
          | {
              last_discovery_at: number | null;
              last_deep_scan_at: number | null;
              universe_total: number;
              in_window_45_90_count: number;
              sources_json: string;
              updated_at: number;
            }
          | undefined;
        if (!row) return null;
        const sources = safeJsonParse<SourceHealthItem[]>(row.sources_json, []);
        return {
          lastDiscoveryAt: typeof row.last_discovery_at === 'number' && Number.isFinite(row.last_discovery_at) ? row.last_discovery_at : null,
          lastDeepScanAt: typeof row.last_deep_scan_at === 'number' && Number.isFinite(row.last_deep_scan_at) ? row.last_deep_scan_at : null,
          universeTotal: Number.isFinite(row.universe_total) ? row.universe_total : 0,
          inWindow45_90Count: Number.isFinite(row.in_window_45_90_count) ? row.in_window_45_90_count : 0,
          sources: Array.isArray(sources) ? sources : [],
          updatedAt: Number.isFinite(row.updated_at) ? row.updated_at : 0,
        };
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '读取 Alpha 高控盘元数据失败');
        return null;
      }
    },

    saveAlphaControlMeta(meta) {
      if (!db || degraded || closed) return;
      try {
        db.prepare(
          `INSERT INTO alpha_control_meta (
             id, last_discovery_at, last_deep_scan_at, universe_total, in_window_45_90_count, sources_json, updated_at
           ) VALUES (1, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             last_discovery_at = excluded.last_discovery_at,
             last_deep_scan_at = excluded.last_deep_scan_at,
             universe_total = excluded.universe_total,
             in_window_45_90_count = excluded.in_window_45_90_count,
             sources_json = excluded.sources_json,
             updated_at = excluded.updated_at`,
        ).run(
          meta.lastDiscoveryAt,
          meta.lastDeepScanAt,
          meta.universeTotal,
          meta.inWindow45_90Count,
          JSON.stringify(meta.sources),
          meta.updatedAt,
        );
        lastError = null;
      } catch (error) {
        lastError = sanitizeTokenRegimeError(error, '保存 Alpha 高控盘元数据失败');
      }
    },

    pruneAndCheckpoint(now) {
      if (!db || !managed || degraded || closed) return;
      try {
        db.prepare("DELETE FROM perp_bar_samples WHERE interval = '5m' AND bucket_ts < ?").run(now - RETENTION_PERP_5M_MS);
        db.prepare("DELETE FROM perp_bar_samples WHERE interval = '15m' AND bucket_ts < ?").run(now - RETENTION_PERP_15M_MS);
        db.prepare("DELETE FROM perp_bar_samples WHERE interval IN ('1h', '4h') AND bucket_ts < ?").run(now - RETENTION_PERP_1H_4H_MS);
        db.prepare('DELETE FROM onchain_transfers WHERE timestamp < ?').run(now - RETENTION_TRANSFERS_MS);
        db.prepare(`DELETE FROM onchain_transfers WHERE timestamp < ? AND flow_type = 'peer_transfer'
          AND from_tag_type IS NULL AND to_tag_type IS NULL AND (usd_value IS NULL OR usd_value < 5000)`)
          .run(now - 86_400_000 - 5 * 60_000);
        db.prepare('DELETE FROM onchain_holder_snapshots WHERE captured_at < ?').run(now - RETENTION_TRANSFERS_MS);
        db.prepare('DELETE FROM dex_samples WHERE bucket_at < ?').run(now - RETENTION_DEX_MS);
        db.prepare('DELETE FROM valuation_samples WHERE bucket_at < ?').run(now - RETENTION_VALUATION_MS);
        db.prepare('DELETE FROM alpha_control_snapshots WHERE discovered_at < ? AND updated_at < ?')
          .run(now - RETENTION_ALPHA_CONTROL_MS, now - RETENTION_ALPHA_CONTROL_MS);
        const res = managed.checkpointPassive();
        if (dbPath !== ':memory:' && res.ok && !res.skipped && res.busy === 0 && res.logFrames > 0 && res.checkpointedFrames === res.logFrames) {
          try {
            try { db.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE);'); }
            finally { db.exec('PRAGMA busy_timeout = 2000;'); }
          } catch { /* best effort */ }
        }
      } catch (error) {
        log?.(`token-regime: 过期清理或 WAL checkpoint 失败：${sanitizeTokenRegimeError(error)}`);
      }
    },

    close() {
      if (closed) return;
      closed = true;
      totalChangesStmt = null;
      managed?.close();
      managed = null;
      db = null;
    },
  };
}
