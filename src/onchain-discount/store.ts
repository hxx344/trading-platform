// Top 100 链上折价与「砸盘 vs 超发」归因监控独立 SQLite 存储（onchain-discount.sqlite，docs/onchain-discount.md）。
// 复用 Layer 0 托管底座 src/core/sqlite-base.ts，不改动执行器主库；支持 BigInt 原始字符串、24h 降采样与 14d 清理。
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import {
  openManagedSqlite,
  queryOne,
  queryRows,
  type ManagedSqlite,
  type SqliteRow,
  type WalCheckpointResult,
} from '../core/sqlite-base.ts';
import type { AlertHysteresisSnapshot } from '../core/alert-hysteresis.ts';
import { parseAlertHysteresisSnapshot } from '../core/alert-hysteresis.ts';
import {
  DETAIL_RANGE_MS,
  ONCHAIN_DISCOUNT_DB_FILE,
  ONCHAIN_DISCOUNT_MAX_CUSTOM_TARGETS,
  buildTargetId,
  normalizeSymbol,
  normalizeTokenAddress,
} from './contracts.ts';
import type {
  AttributionEvidence,
  AttributionVerdict,
  DetailTimeRange,
  LstRateSpec,
  MintEventRecord,
  OnchainAssetCategory,
  OnchainDiscountAlertConfig,
  OnchainDiscountAlertHistoryRow,
  OnchainDiscountChainId,
  OnchainDiscountDetailPoint,
  OnchainDiscountSnapshotRow,
  OnchainDiscountTarget,
  OnchainTargetOrigin,
  SpotReferenceQuorum,
} from './types.ts';
import type { SupplyBaselines } from './attribution.ts';

const SNAPSHOT_RAW_WINDOW_MS = 24 * 3_600_000;
const SNAPSHOT_DOWNSAMPLE_BUCKET_MS = 5 * 60_000;
const SNAPSHOT_RETENTION_MS = 14 * 24 * 3_600_000;
const MINT_EVENT_RETENTION_MS = 30 * 24 * 3_600_000;
const ALERT_HISTORY_MAX_ROWS = 300;

export const DEFAULT_ALERT_CONFIG: OnchainDiscountAlertConfig = {
  enabled: false,
  minDiscountPct: 3.0,
  recoverDiscountPct: 1.5,
  minLiquidityUsd: 100_000,
  overmintSupplyJumpPct: 5.0,
  alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
  cooldownMinutes: 30,
  includeStablecoins: false,
  notifyRecovery: true,
};

export interface SaveCustomTargetInput {
  readonly id?: string;
  readonly anchorSymbol: string;
  readonly tokenSymbol: string;
  readonly displayName?: string;
  readonly chainId: OnchainDiscountChainId;
  readonly tokenAddress: string;
  readonly decimals: number;
  readonly category: OnchainAssetCategory;
  readonly protocol?: string | null;
  readonly fixedCap?: boolean;
  readonly rateSpec?: LstRateSpec | null;
  readonly checkPaused?: boolean;
  readonly enabled?: boolean;
  readonly notes?: string;
}

export interface PersistedAlertState {
  readonly targetId: string;
  readonly hysteresis: AlertHysteresisSnapshot;
  readonly lastVerdict: AttributionVerdict;
  readonly lastAlertedVerdict: AttributionVerdict | null;
  readonly updatedAt: number;
}

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY,
  anchor_symbol TEXT NOT NULL,
  token_symbol TEXT NOT NULL,
  display_name TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  token_address TEXT NOT NULL,
  decimals INTEGER NOT NULL,
  category TEXT NOT NULL,
  origin TEXT NOT NULL,
  coin_id TEXT,
  market_cap_rank INTEGER,
  market_cap_usd REAL,
  circulating_supply REAL,
  protocol TEXT,
  fixed_cap INTEGER NOT NULL DEFAULT 0,
  rate_spec_json TEXT,
  check_paused INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(chain_id, token_address)
);
CREATE INDEX IF NOT EXISTS idx_od_targets_origin_rank ON targets(origin, market_cap_rank);

CREATE TABLE IF NOT EXISTS snapshots (
  target_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  spot_ref_price_usd REAL,
  spot_quorum TEXT NOT NULL,
  onchain_exchange_rate REAL,
  fair_price_usd REAL,
  onchain_price_usd REAL,
  discount_pct REAL,
  total_liquidity_usd REAL NOT NULL,
  volume_h1_usd REAL NOT NULL,
  volume_h24_usd REAL NOT NULL,
  sell_pressure_m5 REAL,
  sell_pressure_h1 REAL,
  volume_spike_ratio REAL,
  total_supply_raw TEXT,
  total_supply_formatted REAL,
  supply_delta_15m_pct REAL,
  supply_delta_1h_pct REAL,
  supply_delta_24h_pct REAL,
  mint_usd_1h REAL,
  mint_to_liquidity_ratio REAL,
  verdict TEXT NOT NULL,
  confidence TEXT NOT NULL,
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  PRIMARY KEY (target_id, ts)
);
CREATE INDEX IF NOT EXISTS idx_od_snapshots_ts ON snapshots(ts);

CREATE TABLE IF NOT EXISTS mint_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_timestamp_ms INTEGER,
  recipient TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  amount_formatted REAL NOT NULL,
  amount_usd REAL,
  transferred_out_ratio REAL,
  observed_at INTEGER NOT NULL,
  UNIQUE(chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS idx_od_mint_target_obs ON mint_events(target_id, observed_at DESC);

CREATE TABLE IF NOT EXISTS alert_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_state (
  target_id TEXT PRIMARY KEY,
  hysteresis_json TEXT NOT NULL,
  last_verdict TEXT NOT NULL,
  last_alerted_verdict TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id TEXT NOT NULL,
  token_symbol TEXT NOT NULL,
  anchor_symbol TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  verdict TEXT NOT NULL,
  discount_pct REAL,
  supply_delta_1h_pct REAL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  accepted INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_od_alert_history_sent ON alert_history(sent_at DESC);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function parseChainId(raw: unknown): OnchainDiscountChainId {
  if (raw === 'solana') return 'solana';
  const n = Number(raw);
  if (n === 1 || n === 42161 || n === 8453 || n === 56 || n === 43114) return n;
  return 1;
}

function decodeTarget(row: SqliteRow): OnchainDiscountTarget {
  let rateSpec: LstRateSpec | null = null;
  if (typeof row.rate_spec_json === 'string' && row.rate_spec_json) {
    try {
      rateSpec = JSON.parse(row.rate_spec_json) as LstRateSpec;
    } catch {
      rateSpec = null;
    }
  }
  return {
    id: String(row.id),
    anchorSymbol: String(row.anchor_symbol),
    tokenSymbol: String(row.token_symbol),
    displayName: String(row.display_name),
    chainId: parseChainId(row.chain_id),
    tokenAddress: String(row.token_address),
    decimals: Number(row.decimals),
    category: String(row.category) as OnchainAssetCategory,
    origin: String(row.origin) as OnchainTargetOrigin,
    coinId: typeof row.coin_id === 'string' ? row.coin_id : null,
    marketCapRank: typeof row.market_cap_rank === 'number' ? row.market_cap_rank : null,
    marketCapUsd: typeof row.market_cap_usd === 'number' ? row.market_cap_usd : null,
    circulatingSupply: typeof row.circulating_supply === 'number' ? row.circulating_supply : null,
    protocol: typeof row.protocol === 'string' ? row.protocol : null,
    fixedCap: Number(row.fixed_cap) === 1,
    rateSpec,
    checkPaused: Number(row.check_paused) === 1,
    enabled: Number(row.enabled) === 1,
    notes: typeof row.notes === 'string' ? row.notes : '',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function decodeSnapshot(row: SqliteRow): OnchainDiscountSnapshotRow {
  let evidence: AttributionEvidence;
  try {
    evidence = JSON.parse(String(row.evidence_json)) as AttributionEvidence;
  } catch {
    evidence = {
      has15mBaseline: false,
      has1hBaseline: false,
      has24hBaseline: false,
      supplyDelta15mPct: null,
      supplyDelta1hPct: null,
      supplyDelta24hPct: null,
      exchangeRateDelta24hPct: null,
      supplyFresh: false,
      spotQuorum: 'unavailable',
      spotDispersionPct: null,
      totalLiquidityUsd: 0,
      sellPressureM5: null,
      sellPressureH1: null,
      volumeSpikeRatio: null,
      volumeToLiquidity1h: null,
      mintStatus: 'not_needed',
      mintEventCount1h: 0,
      mintAmount1h: 0,
      mintUsd1h: null,
      mintPctOfSupply1h: null,
      mintToLiquidityRatio: null,
      mintedSoldRatio: null,
      contractPaused: null,
      reasons: [],
      missingEvidence: [],
    };
  }
  return {
    targetId: String(row.target_id),
    ts: Number(row.ts),
    spotRefPriceUsd: typeof row.spot_ref_price_usd === 'number' ? row.spot_ref_price_usd : null,
    spotQuorum: String(row.spot_quorum) as SpotReferenceQuorum,
    onchainExchangeRate: typeof row.onchain_exchange_rate === 'number' ? row.onchain_exchange_rate : null,
    fairPriceUsd: typeof row.fair_price_usd === 'number' ? row.fair_price_usd : null,
    onchainPriceUsd: typeof row.onchain_price_usd === 'number' ? row.onchain_price_usd : null,
    discountPct: typeof row.discount_pct === 'number' ? row.discount_pct : null,
    totalLiquidityUsd: Number(row.total_liquidity_usd),
    volumeH1Usd: Number(row.volume_h1_usd),
    volumeH24Usd: Number(row.volume_h24_usd),
    sellPressureM5: typeof row.sell_pressure_m5 === 'number' ? row.sell_pressure_m5 : null,
    sellPressureH1: typeof row.sell_pressure_h1 === 'number' ? row.sell_pressure_h1 : null,
    volumeSpikeRatio: typeof row.volume_spike_ratio === 'number' ? row.volume_spike_ratio : null,
    totalSupplyRaw: typeof row.total_supply_raw === 'string' ? row.total_supply_raw : null,
    totalSupplyFormatted: typeof row.total_supply_formatted === 'number' ? row.total_supply_formatted : null,
    supplyDelta15mPct: typeof row.supply_delta_15m_pct === 'number' ? row.supply_delta_15m_pct : null,
    supplyDelta1hPct: typeof row.supply_delta_1h_pct === 'number' ? row.supply_delta_1h_pct : null,
    supplyDelta24hPct: typeof row.supply_delta_24h_pct === 'number' ? row.supply_delta_24h_pct : null,
    mintUsd1h: typeof row.mint_usd_1h === 'number' ? row.mint_usd_1h : null,
    mintToLiquidityRatio: typeof row.mint_to_liquidity_ratio === 'number' ? row.mint_to_liquidity_ratio : null,
    verdict: String(row.verdict) as AttributionVerdict,
    confidence: String(row.confidence) as 'high' | 'medium' | 'low',
    summary: String(row.summary),
    evidence,
  };
}

function decodeMintEvent(row: SqliteRow): MintEventRecord {
  return {
    id: Number(row.id),
    targetId: String(row.target_id),
    chainId: parseChainId(row.chain_id),
    txHash: String(row.tx_hash),
    logIndex: Number(row.log_index),
    blockNumber: Number(row.block_number),
    blockTimestampMs: typeof row.block_timestamp_ms === 'number' ? row.block_timestamp_ms : null,
    recipient: String(row.recipient),
    amountRaw: String(row.amount_raw),
    amountFormatted: Number(row.amount_formatted),
    amountUsd: typeof row.amount_usd === 'number' ? row.amount_usd : null,
    transferredOutRatio: typeof row.transferred_out_ratio === 'number' ? row.transferred_out_ratio : null,
    observedAt: Number(row.observed_at),
  };
}

function decodeAlertHistory(row: SqliteRow): OnchainDiscountAlertHistoryRow {
  return {
    id: Number(row.id),
    targetId: String(row.target_id),
    tokenSymbol: String(row.token_symbol),
    anchorSymbol: String(row.anchor_symbol),
    chainId: parseChainId(row.chain_id),
    kind: String(row.kind) as OnchainDiscountAlertHistoryRow['kind'],
    verdict: String(row.verdict) as AttributionVerdict,
    discountPct: typeof row.discount_pct === 'number' ? row.discount_pct : null,
    supplyDelta1hPct: typeof row.supply_delta_1h_pct === 'number' ? row.supply_delta_1h_pct : null,
    title: String(row.title),
    summary: String(row.summary),
    sentAt: Number(row.sent_at),
    accepted: Number(row.accepted) === 1,
  };
}

export function openOnchainDiscountStore(dir: string) {
  const file = dir === ':memory:' ? ':memory:' : join(dir, ONCHAIN_DISCOUNT_DB_FILE);
  const managed: ManagedSqlite = openManagedSqlite(file, {
    mkdirParent: file !== ':memory:',
    cacheSize: -1024,
    initSql: INIT_SQL,
  });
  const { db } = managed;

  const stmtListTargets = db.prepare('SELECT * FROM targets ORDER BY CASE WHEN market_cap_rank IS NULL THEN 999999 ELSE market_cap_rank END ASC, origin ASC, token_symbol ASC');
  const stmtGetTarget = db.prepare('SELECT * FROM targets WHERE id = ?');
  const stmtGetTargetByAddr = db.prepare('SELECT * FROM targets WHERE chain_id = ? AND token_address = ?');
  const stmtCountCustom = db.prepare("SELECT COUNT(*) AS cnt FROM targets WHERE origin = 'custom'");

  const stmtUpsertTarget = db.prepare(`
    INSERT INTO targets (
      id, anchor_symbol, token_symbol, display_name, chain_id, token_address, decimals,
      category, origin, coin_id, market_cap_rank, market_cap_usd, circulating_supply,
      protocol, fixed_cap, rate_spec_json, check_paused, enabled, notes, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      anchor_symbol = excluded.anchor_symbol,
      token_symbol = excluded.token_symbol,
      display_name = excluded.display_name,
      chain_id = excluded.chain_id,
      token_address = excluded.token_address,
      decimals = excluded.decimals,
      category = excluded.category,
      coin_id = excluded.coin_id,
      market_cap_rank = COALESCE(excluded.market_cap_rank, targets.market_cap_rank),
      market_cap_usd = COALESCE(excluded.market_cap_usd, targets.market_cap_usd),
      circulating_supply = COALESCE(excluded.circulating_supply, targets.circulating_supply),
      protocol = excluded.protocol,
      fixed_cap = excluded.fixed_cap,
      rate_spec_json = excluded.rate_spec_json,
      check_paused = excluded.check_paused,
      enabled = excluded.enabled,
      notes = excluded.notes,
      updated_at = excluded.updated_at
  `);

  const stmtUpdateMarketMeta = db.prepare(`
    UPDATE targets
    SET market_cap_rank = ?, market_cap_usd = ?, circulating_supply = ?, updated_at = ?
    WHERE id = ?
  `);

  const stmtInsertSnapshot = db.prepare(`
    INSERT OR REPLACE INTO snapshots (
      target_id, ts, spot_ref_price_usd, spot_quorum, onchain_exchange_rate,
      fair_price_usd, onchain_price_usd, discount_pct, total_liquidity_usd,
      volume_h1_usd, volume_h24_usd, sell_pressure_m5, sell_pressure_h1, volume_spike_ratio,
      total_supply_raw, total_supply_formatted, supply_delta_15m_pct, supply_delta_1h_pct,
      supply_delta_24h_pct, mint_usd_1h, mint_to_liquidity_ratio,
      verdict, confidence, summary, evidence_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtLatestSnapshots = db.prepare(`
    SELECT s.* FROM snapshots s
    INNER JOIN (SELECT target_id, MAX(ts) AS max_ts FROM snapshots GROUP BY target_id) m
      ON s.target_id = m.target_id AND s.ts = m.max_ts
  `);

  const stmtBaselineSupplyBefore = db.prepare(`
    SELECT total_supply_raw, onchain_exchange_rate FROM snapshots
    WHERE target_id = ? AND ts <= ? AND ts >= ? AND total_supply_raw IS NOT NULL
    ORDER BY ts DESC LIMIT 1
  `);

  const stmtBaselineRateBefore = db.prepare(`
    SELECT onchain_exchange_rate FROM snapshots
    WHERE target_id = ? AND ts <= ? AND ts >= ? AND onchain_exchange_rate IS NOT NULL
    ORDER BY ts DESC LIMIT 1
  `);

  const stmtDetailSeries = db.prepare(`
    SELECT ts, discount_pct, fair_price_usd, onchain_price_usd, total_supply_formatted,
           onchain_exchange_rate, total_liquidity_usd, verdict
    FROM snapshots
    WHERE target_id = ? AND ts >= ?
    ORDER BY ts ASC
  `);

  const stmtUpsertMintEvent = db.prepare(`
    INSERT INTO mint_events (
      target_id, chain_id, tx_hash, log_index, block_number, block_timestamp_ms,
      recipient, amount_raw, amount_formatted, amount_usd, transferred_out_ratio, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chain_id, tx_hash, log_index) DO UPDATE SET
      amount_usd = COALESCE(excluded.amount_usd, mint_events.amount_usd),
      transferred_out_ratio = COALESCE(excluded.transferred_out_ratio, mint_events.transferred_out_ratio),
      observed_at = excluded.observed_at
  `);

  const stmtListMintEvents = db.prepare(`
    SELECT * FROM mint_events
    WHERE target_id = ?
    ORDER BY block_number DESC, log_index DESC
    LIMIT ?
  `);

  const stmtGetMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const stmtSetMeta = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');

  function getMeta(key: string): string | null {
    const row = queryOne(stmtGetMeta, r => String(r.value), key);
    return row ?? null;
  }

  function setMeta(key: string, value: string): void {
    stmtSetMeta.run(key, value);
  }

  function listTargets(): OnchainDiscountTarget[] {
    return queryRows(stmtListTargets, decodeTarget);
  }

  function getTarget(id: string): OnchainDiscountTarget | null {
    return queryOne(stmtGetTarget, decodeTarget, id) ?? null;
  }

  /** 启动时幂等写入内置精选标的（已存在条目保留用户对 enabled/notes 的修改）。 */
  function ensureCuratedTargets(seeds: readonly OnchainDiscountTarget[]): void {
    managed.withImmediateTransaction(() => {
      for (const seed of seeds) {
        const existingById = queryOne(stmtGetTarget, decodeTarget, seed.id);
        const existingByAddr = queryOne(stmtGetTargetByAddr, decodeTarget, String(seed.chainId), seed.tokenAddress);
        if (existingById) {
          // 保留用户启停与备注，仅刷新代码里修正过的精选元数据（如 tokenAddress / rateSpec / protocol / decimals）
          if (existingById.origin === 'curated') {
            const addrChanged = existingById.chainId !== seed.chainId || existingById.tokenAddress !== seed.tokenAddress;
            let mergedNotes = existingById.notes;
            // 若新地址已被用户手动添加的 custom 或自动发现的 auto_top100 占用，先合并备注并移除冲突行，避免 UNIQUE(chain_id, token_address) 导致升级初始化崩溃
            if (existingByAddr && existingByAddr.id !== existingById.id) {
              if (existingByAddr.origin === 'curated') continue;
              if (!mergedNotes && existingByAddr.notes) mergedNotes = existingByAddr.notes;
              db.prepare('DELETE FROM targets WHERE id = ?').run(existingByAddr.id);
              db.prepare('DELETE FROM snapshots WHERE target_id = ?').run(existingByAddr.id);
              db.prepare('DELETE FROM mint_events WHERE target_id = ?').run(existingByAddr.id);
              db.prepare('DELETE FROM alert_state WHERE target_id = ?').run(existingByAddr.id);
            }
            stmtUpsertTarget.run(
              existingById.id,
              seed.anchorSymbol,
              seed.tokenSymbol,
              seed.displayName,
              String(seed.chainId),
              seed.tokenAddress,
              seed.decimals,
              seed.category,
              'curated',
              seed.coinId,
              existingById.marketCapRank,
              existingById.marketCapUsd,
              existingById.circulatingSupply,
              seed.protocol,
              seed.fixedCap ? 1 : 0,
              seed.rateSpec ? JSON.stringify(seed.rateSpec) : null,
              seed.checkPaused ? 1 : 0,
              existingById.enabled ? 1 : 0,
              mergedNotes,
              existingById.createdAt,
              seed.updatedAt,
            );
            if (addrChanged) {
              db.prepare('DELETE FROM snapshots WHERE target_id = ?').run(existingById.id);
              db.prepare('DELETE FROM mint_events WHERE target_id = ?').run(existingById.id);
              db.prepare('DELETE FROM alert_state WHERE target_id = ?').run(existingById.id);
            }
          }
          continue;
        }
        if (existingByAddr) {
          continue;
        }
        stmtUpsertTarget.run(
          seed.id,
          seed.anchorSymbol,
          seed.tokenSymbol,
          seed.displayName,
          String(seed.chainId),
          seed.tokenAddress,
          seed.decimals,
          seed.category,
          'curated',
          seed.coinId,
          seed.marketCapRank,
          seed.marketCapUsd,
          seed.circulatingSupply,
          seed.protocol,
          seed.fixedCap ? 1 : 0,
          seed.rateSpec ? JSON.stringify(seed.rateSpec) : null,
          seed.checkPaused ? 1 : 0,
          seed.enabled ? 1 : 0,
          seed.notes,
          seed.createdAt,
          seed.updatedAt,
        );
      }
    });
  }

  /** 同步自动发现的 Top 100 原生链上标的，同时为匹配的精选/自定义标的回填市值排名。 */
  function syncDiscoveredTop100(
    discovered: readonly OnchainDiscountTarget[],
    metaByCoinId: ReadonlyMap<string, { rank: number | null; marketCapUsd: number | null; circulatingSupply: number | null }>,
    nowMs: number,
  ): void {
    managed.withImmediateTransaction(() => {
      const existingAll = listTargets();
      const occupiedAddr = new Set(existingAll.map(t => `${String(t.chainId)}:${t.tokenAddress}`));

      // 1. 回填所有既有标的的市值排名（按 coinId）
      for (const existing of existingAll) {
        if (!existing.coinId) continue;
        const meta = metaByCoinId.get(existing.coinId);
        if (meta) {
          stmtUpdateMarketMeta.run(meta.rank, meta.marketCapUsd, meta.circulatingSupply, nowMs, existing.id);
        }
      }

      // 2. 插入或刷新 auto_top100 标的（跳过已被 curated/custom 占用的链上地址）
      const activeAutoIds = new Set<string>();
      for (const item of discovered) {
        const addrKey = `${String(item.chainId)}:${item.tokenAddress}`;
        const existingByAddr = queryOne(stmtGetTargetByAddr, decodeTarget, String(item.chainId), item.tokenAddress);
        if (existingByAddr && existingByAddr.origin !== 'auto_top100') continue;
        if (!existingByAddr && occupiedAddr.has(addrKey)) continue;
        const targetId = existingByAddr?.id ?? item.id;
        activeAutoIds.add(targetId);
        stmtUpsertTarget.run(
          targetId,
          item.anchorSymbol,
          item.tokenSymbol,
          item.displayName,
          String(item.chainId),
          item.tokenAddress,
          existingByAddr ? existingByAddr.decimals : item.decimals,
          item.category,
          'auto_top100',
          item.coinId,
          item.marketCapRank,
          item.marketCapUsd,
          item.circulatingSupply,
          item.protocol,
          item.fixedCap ? 1 : 0,
          item.rateSpec ? JSON.stringify(item.rateSpec) : null,
          item.checkPaused ? 1 : 0,
          existingByAddr ? (existingByAddr.enabled ? 1 : 0) : 1,
          existingByAddr?.notes ?? '',
          existingByAddr?.createdAt ?? nowMs,
          nowMs,
        );
      }

      // 3. 跌出 Top 100 的旧 auto_top100 标的自动停用（保留历史快照不强删）
      if (discovered.length >= 10) {
        for (const existing of existingAll) {
          if (existing.origin === 'auto_top100' && existing.enabled && !activeAutoIds.has(existing.id)) {
            db.prepare('UPDATE targets SET enabled = 0, updated_at = ? WHERE id = ?').run(nowMs, existing.id);
          }
        }
      }
      setMeta('top100_updated_at', String(nowMs));
    });
  }

  function saveTarget(input: SaveCustomTargetInput, nowMs: number): OnchainDiscountTarget {
    const chainId = input.chainId;
    const tokenAddress = normalizeTokenAddress(chainId, input.tokenAddress);
    const anchorSymbol = normalizeSymbol(input.anchorSymbol);
    const tokenSymbol = normalizeSymbol(input.tokenSymbol);
    const displayName = (input.displayName?.trim() || `${tokenSymbol} (${anchorSymbol})`).slice(0, 60);

    return managed.withImmediateTransaction(() => {
      const existingById = input.id ? queryOne(stmtGetTarget, decodeTarget, input.id) : undefined;
      const existingByAddr = queryOne(stmtGetTargetByAddr, decodeTarget, String(chainId), tokenAddress);
      const existing = existingById ?? existingByAddr;

      if (existingById && existingByAddr && existingById.id !== existingByAddr.id) {
        throw new Error('该链上的合约地址已存在于监控列表');
      }

      if (!existing) {
        const cntRow = queryOne(stmtCountCustom, r => Number(r.cnt));
        if ((cntRow ?? 0) >= ONCHAIN_DISCOUNT_MAX_CUSTOM_TARGETS) {
          throw new Error(`自定义监控标的最多支持 ${ONCHAIN_DISCOUNT_MAX_CUSTOM_TARGETS} 条`);
        }
      }

      // 对于内置 curated / auto_top100 标的，允许切换 enabled 与修改备注/固定上限，不破坏原 origin 与合约地址
      if (existing && existing.origin !== 'custom') {
        const nextEnabled = input.enabled ?? existing.enabled;
        const nextNotes = input.notes !== undefined ? input.notes.trim().slice(0, 200) : existing.notes;
        const nextFixedCap = input.fixedCap !== undefined ? input.fixedCap : existing.fixedCap;
        db.prepare('UPDATE targets SET enabled = ?, notes = ?, fixed_cap = ?, updated_at = ? WHERE id = ?')
          .run(nextEnabled ? 1 : 0, nextNotes, nextFixedCap ? 1 : 0, nowMs, existing.id);
        return queryOne(stmtGetTarget, decodeTarget, existing.id)!;
      }

      if (input.category === 'lst_exchange_rate' && !input.rateSpec) {
        throw new ContractError(400, 'invalid_input', '自定义标的暂不支持汇率型 LST（缺少链上汇率合约规格），请选择包装/跨链币或 Rebase 质押币');
      }

      const id = existing?.id ?? buildTargetId('custom', chainId, tokenAddress);
      stmtUpsertTarget.run(
        id,
        anchorSymbol,
        tokenSymbol,
        displayName,
        String(chainId),
        tokenAddress,
        input.decimals,
        input.category,
        'custom',
        existing?.coinId ?? null,
        existing?.marketCapRank ?? null,
        existing?.marketCapUsd ?? null,
        existing?.circulatingSupply ?? null,
        input.protocol?.trim() || null,
        input.fixedCap ? 1 : 0,
        input.rateSpec ? JSON.stringify(input.rateSpec) : null,
        input.checkPaused ? 1 : 0,
        (input.enabled ?? true) ? 1 : 0,
        (input.notes ?? '').trim().slice(0, 200),
        existing?.createdAt ?? nowMs,
        nowMs,
      );
      return queryOne(stmtGetTarget, decodeTarget, id)!;
    });
  }

  function deleteTarget(id: string): boolean {
    return managed.withImmediateTransaction(() => {
      const existing = queryOne(stmtGetTarget, decodeTarget, id);
      if (!existing) return false;
      if (existing.origin !== 'custom') {
        throw new Error('内置 Top 100 标的不可删除，可将其切换为停用');
      }
      db.prepare('DELETE FROM targets WHERE id = ?').run(id);
      db.prepare('DELETE FROM snapshots WHERE target_id = ?').run(id);
      db.prepare('DELETE FROM mint_events WHERE target_id = ?').run(id);
      db.prepare('DELETE FROM alert_state WHERE target_id = ?').run(id);
      return true;
    });
  }

  function updateTargetDecimals(id: string, decimals: number, nowMs: number): void {
    if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return;
    db.prepare('UPDATE targets SET decimals = ?, updated_at = ? WHERE id = ? AND decimals != ?')
      .run(decimals, nowMs, id, decimals);
  }

  function readSupplyBaselines(targetId: string, nowMs: number): SupplyBaselines {
    // 为各基线窗口设置最旧下界，防止服务停机/断采样数小时或数天后将陈旧历史当作近期 15m/1h/24h 急性跳变基线
    const r15 = queryOne(stmtBaselineSupplyBefore, r => String(r.total_supply_raw), targetId, nowMs - 15 * 60_000, nowMs - 30 * 60_000) ?? null;
    const r1h = queryOne(stmtBaselineSupplyBefore, r => String(r.total_supply_raw), targetId, nowMs - 60 * 60_000, nowMs - 2 * 60 * 60_000) ?? null;
    const r24h = queryOne(stmtBaselineSupplyBefore, r => String(r.total_supply_raw), targetId, nowMs - 24 * 60 * 60_000, nowMs - 30 * 60 * 60_000) ?? null;
    const rate24h = queryOne(
      stmtBaselineRateBefore,
      r => (typeof r.onchain_exchange_rate === 'number' ? r.onchain_exchange_rate : null),
      targetId,
      nowMs - 24 * 60 * 60_000,
      nowMs - 30 * 60 * 60_000,
    ) ?? null;
    return {
      supplyRaw15m: r15,
      supplyRaw1h: r1h,
      supplyRaw24h: r24h,
      exchangeRate24h: rate24h,
    };
  }

  function insertSnapshots(rows: readonly OnchainDiscountSnapshotRow[]): void {
    if (rows.length === 0) return;
    managed.withImmediateTransaction(() => {
      for (const s of rows) {
        stmtInsertSnapshot.run(
          s.targetId,
          s.ts,
          s.spotRefPriceUsd,
          s.spotQuorum,
          s.onchainExchangeRate,
          s.fairPriceUsd,
          s.onchainPriceUsd,
          s.discountPct,
          s.totalLiquidityUsd,
          s.volumeH1Usd,
          s.volumeH24Usd,
          s.sellPressureM5,
          s.sellPressureH1,
          s.volumeSpikeRatio,
          s.totalSupplyRaw,
          s.totalSupplyFormatted,
          s.supplyDelta15mPct,
          s.supplyDelta1hPct,
          s.supplyDelta24hPct,
          s.mintUsd1h,
          s.mintToLiquidityRatio,
          s.verdict,
          s.confidence,
          s.summary,
          JSON.stringify(s.evidence),
        );
      }
    });
  }

  function latestSnapshotsMap(): Map<string, OnchainDiscountSnapshotRow> {
    const out = new Map<string, OnchainDiscountSnapshotRow>();
    for (const row of queryRows(stmtLatestSnapshots, decodeSnapshot)) {
      out.set(row.targetId, row);
    }
    return out;
  }

  function readDetailSeries(targetId: string, range: DetailTimeRange, nowMs: number): OnchainDiscountDetailPoint[] {
    const since = nowMs - DETAIL_RANGE_MS[range];
    return queryRows(
      stmtDetailSeries,
      row => ({
        ts: Number(row.ts),
        discountPct: typeof row.discount_pct === 'number' ? row.discount_pct : null,
        fairPriceUsd: typeof row.fair_price_usd === 'number' ? row.fair_price_usd : null,
        onchainPriceUsd: typeof row.onchain_price_usd === 'number' ? row.onchain_price_usd : null,
        totalSupplyFormatted: typeof row.total_supply_formatted === 'number' ? row.total_supply_formatted : null,
        onchainExchangeRate: typeof row.onchain_exchange_rate === 'number' ? row.onchain_exchange_rate : null,
        totalLiquidityUsd: Number(row.total_liquidity_usd),
        verdict: String(row.verdict) as AttributionVerdict,
      }),
      targetId,
      since,
    );
  }

  function upsertMintEvents(events: readonly MintEventRecord[]): void {
    if (events.length === 0) return;
    managed.withImmediateTransaction(() => {
      for (const ev of events) {
        stmtUpsertMintEvent.run(
          ev.targetId,
          String(ev.chainId),
          ev.txHash,
          ev.logIndex,
          ev.blockNumber,
          ev.blockTimestampMs,
          ev.recipient,
          ev.amountRaw,
          ev.amountFormatted,
          ev.amountUsd,
          ev.transferredOutRatio,
          ev.observedAt,
        );
      }
    });
  }

  function listMintEvents(targetId: string, limit = 30): MintEventRecord[] {
    return queryRows(stmtListMintEvents, decodeMintEvent, targetId, Math.max(1, Math.min(100, limit)));
  }

  function getAlertConfig(): OnchainDiscountAlertConfig {
    const raw = queryOne(db.prepare('SELECT config_json FROM alert_config WHERE id = 1'), r => String(r.config_json));
    if (!raw) return { ...DEFAULT_ALERT_CONFIG };
    try {
      const parsed = JSON.parse(raw) as Partial<OnchainDiscountAlertConfig>;
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_ALERT_CONFIG.enabled,
        minDiscountPct: typeof parsed.minDiscountPct === 'number' && Number.isFinite(parsed.minDiscountPct) ? parsed.minDiscountPct : DEFAULT_ALERT_CONFIG.minDiscountPct,
        recoverDiscountPct: typeof parsed.recoverDiscountPct === 'number' && Number.isFinite(parsed.recoverDiscountPct) ? parsed.recoverDiscountPct : DEFAULT_ALERT_CONFIG.recoverDiscountPct,
        minLiquidityUsd: typeof parsed.minLiquidityUsd === 'number' && Number.isFinite(parsed.minLiquidityUsd) ? parsed.minLiquidityUsd : DEFAULT_ALERT_CONFIG.minLiquidityUsd,
        overmintSupplyJumpPct: typeof parsed.overmintSupplyJumpPct === 'number' && Number.isFinite(parsed.overmintSupplyJumpPct) ? parsed.overmintSupplyJumpPct : DEFAULT_ALERT_CONFIG.overmintSupplyJumpPct,
        alertVerdicts: Array.isArray(parsed.alertVerdicts) ? parsed.alertVerdicts : DEFAULT_ALERT_CONFIG.alertVerdicts,
        cooldownMinutes: typeof parsed.cooldownMinutes === 'number' && Number.isFinite(parsed.cooldownMinutes) ? parsed.cooldownMinutes : DEFAULT_ALERT_CONFIG.cooldownMinutes,
        includeStablecoins: typeof parsed.includeStablecoins === 'boolean' ? parsed.includeStablecoins : DEFAULT_ALERT_CONFIG.includeStablecoins,
        notifyRecovery: typeof parsed.notifyRecovery === 'boolean' ? parsed.notifyRecovery : DEFAULT_ALERT_CONFIG.notifyRecovery,
      };
    } catch {
      return { ...DEFAULT_ALERT_CONFIG };
    }
  }

  function saveAlertConfig(config: OnchainDiscountAlertConfig, nowMs: number): void {
    db.prepare('INSERT OR REPLACE INTO alert_config (id, config_json, updated_at) VALUES (1, ?, ?)')
      .run(JSON.stringify(config), nowMs);
  }

  function loadAlertStates(): Map<string, PersistedAlertState> {
    const out = new Map<string, PersistedAlertState>();
    const rows = db.prepare('SELECT target_id, hysteresis_json, last_verdict, last_alerted_verdict, updated_at FROM alert_state').all() as SqliteRow[];
    for (const row of rows) {
      try {
        const parsed = parseAlertHysteresisSnapshot(JSON.parse(String(row.hysteresis_json)));
        if (!parsed) continue;
        const targetId = String(row.target_id);
        out.set(targetId, {
          targetId,
          hysteresis: parsed,
          lastVerdict: String(row.last_verdict) as AttributionVerdict,
          lastAlertedVerdict: typeof row.last_alerted_verdict === 'string'
            ? (row.last_alerted_verdict as AttributionVerdict)
            : null,
          updatedAt: Number(row.updated_at),
        });
      } catch {
        /* ignore corrupted single state row */
      }
    }
    return out;
  }

  function saveAlertState(state: PersistedAlertState): void {
    db.prepare(`
      INSERT OR REPLACE INTO alert_state (target_id, hysteresis_json, last_verdict, last_alerted_verdict, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      state.targetId,
      JSON.stringify(state.hysteresis),
      state.lastVerdict,
      state.lastAlertedVerdict,
      state.updatedAt,
    );
  }

  function recordAlertHistory(row: Omit<OnchainDiscountAlertHistoryRow, 'id'>): void {
    managed.withImmediateTransaction(() => {
      db.prepare(`
        INSERT INTO alert_history (
          target_id, token_symbol, anchor_symbol, chain_id, kind, verdict,
          discount_pct, supply_delta_1h_pct, title, summary, sent_at, accepted
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        row.targetId,
        row.tokenSymbol,
        row.anchorSymbol,
        String(row.chainId),
        row.kind,
        row.verdict,
        row.discountPct,
        row.supplyDelta1hPct,
        row.title,
        row.summary,
        row.sentAt,
        row.accepted ? 1 : 0,
      );
      db.prepare(`
        DELETE FROM alert_history
        WHERE id NOT IN (SELECT id FROM alert_history ORDER BY sent_at DESC, id DESC LIMIT ?)
      `).run(ALERT_HISTORY_MAX_ROWS);
    });
  }

  function listAlertHistory(limit = 50, targetId?: string): OnchainDiscountAlertHistoryRow[] {
    const cap = Math.max(1, Math.min(200, limit));
    if (targetId) {
      return queryRows(
        db.prepare('SELECT * FROM alert_history WHERE target_id = ? ORDER BY sent_at DESC, id DESC LIMIT ?'),
        decodeAlertHistory,
        targetId,
        cap,
      );
    }
    return queryRows(
      db.prepare('SELECT * FROM alert_history ORDER BY sent_at DESC, id DESC LIMIT ?'),
      decodeAlertHistory,
      cap,
    );
  }

  function getSamplingEnabled(): boolean {
    return getMeta('sampling_enabled') !== '0';
  }

  function setSamplingEnabled(enabled: boolean): void {
    setMeta('sampling_enabled', enabled ? '1' : '0');
  }

  /**
   * 定期清理与降采样：
   * - 超过 14 天的快照删除；
   * - 24h–14d 之间按 5 分钟桶保留每个桶的最后一条快照，避免数据库无限膨胀；
   * - 超过 30 天的 mint_events 删除。
   */
  function pruneAndDownsample(nowMs: number): { deletedSnapshots: number; deletedMints: number } {
    const expireSnapshotsAt = nowMs - SNAPSHOT_RETENTION_MS;
    const downsampleBefore = nowMs - SNAPSHOT_RAW_WINDOW_MS;
    const expireMintsAt = nowMs - MINT_EVENT_RETENTION_MS;

    return managed.withImmediateTransaction(() => {
      const delOld = db.prepare('DELETE FROM snapshots WHERE ts < ?').run(expireSnapshotsAt);
      const delDownsampled = db.prepare(`
        DELETE FROM snapshots
        WHERE ts < ? AND ts >= ?
          AND (target_id, ts) NOT IN (
            SELECT target_id, MAX(ts) FROM snapshots
            WHERE ts < ? AND ts >= ?
            GROUP BY target_id, CAST(ts / ? AS INTEGER)
          )
      `).run(
        downsampleBefore,
        expireSnapshotsAt,
        downsampleBefore,
        expireSnapshotsAt,
        SNAPSHOT_DOWNSAMPLE_BUCKET_MS,
      );
      const delMints = db.prepare('DELETE FROM mint_events WHERE observed_at < ?').run(expireMintsAt);
      return {
        deletedSnapshots: Number(delOld.changes) + Number(delDownsampled.changes),
        deletedMints: Number(delMints.changes),
      };
    });
  }

  function checkpointPassive(): WalCheckpointResult {
    return managed.checkpointPassive();
  }

  function close(): void {
    managed.close();
  }

  return {
    db,
    file,
    getMeta,
    setMeta,
    listTargets,
    getTarget,
    ensureCuratedTargets,
    syncDiscoveredTop100,
    saveTarget,
    updateTargetDecimals,
    deleteTarget,
    readSupplyBaselines,
    insertSnapshots,
    latestSnapshotsMap,
    readDetailSeries,
    upsertMintEvents,
    listMintEvents,
    getAlertConfig,
    saveAlertConfig,
    loadAlertStates,
    saveAlertState,
    recordAlertHistory,
    listAlertHistory,
    getSamplingEnabled,
    setSamplingEnabled,
    pruneAndDownsample,
    checkpointPassive,
    close,
  };
}

export type OnchainDiscountStore = ReturnType<typeof openOnchainDiscountStore>;
