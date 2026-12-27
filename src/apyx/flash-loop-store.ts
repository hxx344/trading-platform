// Apyx apyUSD 单块原子循环贷独立状态库 apyx-flash-loop.sqlite（R3，L095 / L212 / L213）。
// 强制 WAL + synchronous=FULL + foreign_keys=ON + busy_timeout=2000 + BEGIN IMMEDIATE；
// 任何建库、版本高于当前支持或写入异常直接抛出（fail-closed），绝不触碰 apyx-exec.sqlite 或主库。
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { PageCursor } from '../contracts.ts';
import { cmp, fromUnits, isZero, units, sub } from '../decimal.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import { dailyRealizedRow, type DailyRealizedRow } from './daily-realized.ts';
import {
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_DB_FILE,
  parsePersistedFlashLoopConfig,
  type FlashLoopConfig,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRuntimeIntent,
  type FlashLoopSubmitMode,
} from './flash-loop-types.ts';
import type { ApyxReceiptSearch } from './wallet.ts';
import type { OrderReport } from '../connector.ts';
import { checkStrcBooking, strcEvidenceKey } from './strc-order-evidence.ts';

function restoreReceiptSearch(raw: unknown): ApyxReceiptSearch {
  const result: ApyxReceiptSearch = {};
  if (raw === null || raw === undefined || raw === '') return result;
  try {
    const stored = JSON.parse(String(raw));
    const range = stored?.range;
    const validHeight = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
    const validHash = (s: unknown): s is string => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s);
    const validHeader = (h: unknown): boolean => {
      if (!h || typeof h !== 'object') return false;
      const b = h as { number?: unknown; hash?: unknown; timestamp?: unknown; parentHash?: unknown };
      return validHeight(b.number) && validHash(b.hash) && validHeight(b.timestamp)
        && (b.parentHash === null || validHash(b.parentHash));
    };
    const validAncestry = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const path = value as { target?: unknown; height?: unknown; root?: unknown; hash?: unknown; rootHash?: unknown; parentHash?: unknown };
      return validHeight(path.target) && validHeight(path.height) && validHeight(path.root)
        && Number(path.target) < Number(path.height) && Number(path.height) <= Number(path.root)
        && validHash(path.hash) && validHash(path.rootHash)
        && (path.parentHash === null || validHash(path.parentHash));
    };
    const validAnchoredPath = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      const p = value as { anchor?: unknown; ancestry?: unknown };
      return validHeader(p.anchor) && (p.ancestry === undefined || validAncestry(p.ancestry));
    };
    if (validHeight(range?.low) && validHeight(range?.high) && range.high >= range.low) {
      result.range = { low: range.low, high: range.high };
    }
    type Path = NonNullable<ApyxReceiptSearch['paths']>[number];
    const paths: unknown[] = Array.isArray(stored?.paths) ? stored.paths.slice(-3) : [stored?.ancestry];
    const validPaths = paths.filter((value): value is Path => validAncestry(value));
    if (validPaths.length > 0) result.paths = validPaths;
    if (Array.isArray(stored?.currentPaths)) {
      type CurrentWork = NonNullable<ApyxReceiptSearch['currentPaths']>[number];
      const currentPaths = stored.currentPaths.slice(-3).filter((value: unknown): value is CurrentWork => {
        if (!validAnchoredPath(value)) return false;
        const w = value as { target?: unknown; block?: unknown; renewal?: unknown };
        return validHeight(w.target)
          && (w.block === undefined || validHeader(w.block))
          && (w.renewal === undefined || validAnchoredPath(w.renewal));
      });
      if (currentPaths.length > 0) result.currentPaths = currentPaths;
    }
    if (['indexed', 'recorded', 'nonce'].includes(stored?.nextProof)) {
      result.nextProof = stored.nextProof;
    }
  } catch { /* 缺失或损坏的游标从原证据重建。 */ }
  return result;
}

function receiptSearchJson(search?: ApyxReceiptSearch): string | null {
  if (!search || (!search.range && !search.paths?.length && !search.currentPaths?.length && !search.nextProof)) return null;
  return JSON.stringify({ range: search.range, paths: search.paths, currentPaths: search.currentPaths, nextProof: search.nextProof });
}

export const FLASH_LOOP_SCHEMA_VERSION = 1;

export type FlashLoopPositionStatus = 'hedging' | 'hedged' | 'unwinding' | 'closed' | 'attention';
export type FlashLoopTxKind = 'open' | 'deloop' | 'operator_repay' | 'emergency_pause' | 'deploy';
export type FlashLoopTxStatus = 'prepared' | 'inflight' | 'confirmed' | 'reverted' | 'dropped' | 'replaced' | 'rejected';
export type FlashLoopTxFinalityState = 'pending' | 'tip_confirmed' | 'finalized' | 'reorged';
export type FlashLoopHedgeRole = 'hedge' | 'unwind';
export type FlashLoopHedgeOrderType = 'LIMIT_IOC' | 'LIMIT_GTX' | 'MARKET';
export type FlashLoopHedgeStatus = 'inflight' | 'filled' | 'partial' | 'canceled' | 'rejected' | 'unknown';
export type FlashLoopUnlockStatus = 'locked' | 'claimable' | 'claimed' | 'unknown';

export interface FlashLoopConfigState {
  config: FlashLoopConfig;
  revision: number;
  updatedAt: number;
}

export interface FlashLoopPositionRecord {
  id: string;
  mode: FlashLoopMode;
  status: FlashLoopPositionStatus;
  vaultAddress: string | null;
  equityUsdc: number;
  debtUsdc: number;
  collateralApy: number;
  equityUsdcRaw: string;
  debtUsdcRaw: string;
  collateralApyRaw: string;
  borrowSharesRaw: string;
  closedCollateralApyRaw: string;
  repaidDebtUsdcRaw: string;
  entryPriceUsdc: number;
  entryAnchorCr: number;
  entryVaultRate: number;
  entryVaultRate18: string;
  routerUsed: FlashLoopRouterMode;
  openTxHash: string | null;
  closeTxHash: string | null;
  hedgeSymbol: string;
  hedgeRatio: number;
  targetHedgeQty: string;
  hedgeQty: string;
  unwoundHedgeQty: string;
  hedgeAvgPrice: string | null;
  unwindAvgPrice: string | null;
  hedgeFeeUsdc: number;
  realizedPnlUsdc: number | null;
  attentionReason: string | null;
  binanceAccountKey: string | null;
  marketKey: string | null;
  marketId: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
}

export interface FlashLoopTxRecord {
  id: string;
  kind: FlashLoopTxKind;
  mode: FlashLoopMode;
  positionId: string | null;
  status: FlashLoopTxStatus;
  finalityState: FlashLoopTxFinalityState | null;
  finalizedBlockHash: string | null;
  replacementTxHash: string | null;
  txHash: string;
  nonce: number;
  targetBlock: number | null;
  blockNumber: number | null;
  blockHash: string | null;
  submitMode: FlashLoopSubmitMode;
  routerMode: FlashLoopRouterMode | null;
  builderSummaryJson: string | null;
  gasUsed: string | null;
  effectiveGasPriceWei: string | null;
  feeEth: number | null;
  equityUsdc: number | null;
  debtDeltaUsdc: number | null;
  apyDelta: number | null;
  walletAddress: string | null;
  operatorAddress: string | null;
  deadlineBlock: number | null;
  contextJson: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface FlashLoopHedgeRecord {
  clientOrderId: string;
  positionId: string;
  mode: FlashLoopMode;
  role: FlashLoopHedgeRole;
  attempt: number;
  symbol: string;
  side: 'buy' | 'sell';
  positionSide: 'short';
  reduceOnly: boolean;
  orderType: FlashLoopHedgeOrderType;
  limitPrice: string | null;
  qty: string;
  filledQty: string;
  avgPrice: string | null;
  feeUsd: number | null;
  status: FlashLoopHedgeStatus;
  remoteId: string | null;
  sentAt: number;
  ackAt: number | null;
  error: string | null;
  binanceAccountKey: string | null;
}

export interface FlashLoopUnlockRecord {
  tokenId: string;
  vaultAddress: string;
  apyShares: string;
  netApxAssets: string;
  feeInAssets: string;
  previewClaimAssets: string;
  createdAt: number;
  claimableAt: number;
  isClaimable: boolean;
  status: FlashLoopUnlockStatus;
  claimTxHash: string | null;
  updatedAt: number;
}

export interface FlashLoopCommandRecord {
  requestId: string;
  subject: string;
  operation: string;
  state: 'accepted' | 'rejected';
  rejectionCode: TradeRequestRejectionCode | null;
  referenceKind: string;
  referenceId: string;
  payloadHash: string;
  responseJson: string;
  acceptedAt: number;
}

export interface FlashLoopStats {
  totalOpens: number;
  totalDeLoops: number;
  consecutiveReverts: number;
  totalRealizedPnlUsdc: number;
}

export type FlashLoopPositionInsert = Omit<
  FlashLoopPositionRecord,
  'entryVaultRate18' | 'binanceAccountKey' | 'marketKey' | 'marketId'
> & {
  entryVaultRate18?: string;
  binanceAccountKey?: string | null;
  marketKey?: string | null;
  marketId?: string | null;
};

export type FlashLoopTxInsert = Omit<
  FlashLoopTxRecord,
  'finalityState' | 'finalizedBlockHash' | 'replacementTxHash'
> & {
  finalityState?: FlashLoopTxFinalityState | null;
  finalizedBlockHash?: string | null;
  replacementTxHash?: string | null;
};

export type FlashLoopHedgeInsert = Omit<FlashLoopHedgeRecord, 'binanceAccountKey'> & {
  binanceAccountKey?: string | null;
};

function defaultVaultRate18FromNumber(rate: number): string {
  const safe = Number.isFinite(rate) && rate > 0 ? rate : 1;
  return (BigInt(Math.round(safe * 1e8)) * 10n ** 10n).toString();
}

function revertResetMetaKey(walletAddress: string, operatorAddress: string): string {
  return `revert_reset_nonce:${walletAddress.toLowerCase()}:${operatorAddress.toLowerCase()}`;
}

interface PreparedStatements {
  getConfig: StatementSync;
  insertConfig: StatementSync;
  updateConfig: StatementSync;
  getMeta: StatementSync;
  setMeta: StatementSync;
  deleteMeta: StatementSync;
  insertPosition: StatementSync;
  updatePosition: StatementSync;
  getPosition: StatementSync;
  getPositionByOpenTx: StatementSync;
  listActivePositionsAll: StatementSync;
  listActivePositionsMode: StatementSync;
  listArchivedLiveDebt: StatementSync;
  insertTx: StatementSync;
  updateTx: StatementSync;
  getTx: StatementSync;
  getTxByHash: StatementSync;
  listPendingTxsAll: StatementSync;
  listPendingTxsMode: StatementSync;
  listPendingExecTxsFiltered: StatementSync;
  listTipConfirmedTxsFiltered: StatementSync;
  listConfirmedTxsAfterNonce: StatementSync;
  listConfirmedOpenTxsAfterBlock: StatementSync;
  listPendingDeployTxsOpNonce: StatementSync;
  listRecentTxsAll: StatementSync;
  listRecentTxsMode: StatementSync;
  listCanonicalSettlementTxs: StatementSync;
  listCanonicalSettlementTxsAll: StatementSync;
  listCanonicalReduceRiskTxs: StatementSync;
  listCanonicalReduceRiskTxsAll: StatementSync;
  maxSettledNonce: StatementSync;
  maxSettledNonceAll: StatementSync;
  loadPendingReceiptSearch: StatementSync;
  savePendingReceiptSearch: StatementSync;
  clearAllReceiptSearches: StatementSync;
  insertHedge: StatementSync;
  upsertHedgeInflight: StatementSync;
  updateHedge: StatementSync;
  rejectUncreatedHedge: StatementSync;
  rememberHedgeRemoteId: StatementSync;
  getHedge: StatementSync;
  listUnsettledHedges: StatementSync;
  listHedgesByPosition: StatementSync;
  listRecentHedges: StatementSync;
  upsertUnlock: StatementSync;
  getUnlock: StatementSync;
  listUnlocks: StatementSync;
  getCommand: StatementSync;
  saveCommand: StatementSync;
  countConfirmedOpens: StatementSync;
  countConfirmedDeLoops: StatementSync;
  sumRealizedPnl: StatementSync;
}

export class ApyxFlashLoopStore {
  readonly db: DatabaseSync;
  private readonly stmts: PreparedStatements;
  private txDepth = 0;
  private closed = false;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA journal_size_limit = 67108864;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 2000;
        PRAGMA cache_size = -256;
        PRAGMA temp_store = FILE;
      `);
      this.migrate();
      this.stmts = this.prepareAll();
    } catch (error) {
      try { this.db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  static openInDir(dir: string): ApyxFlashLoopStore {
    return new ApyxFlashLoopStore(join(dir, FLASH_LOOP_DB_FILE));
  }

  private migrate(): void {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = versionRow?.user_version ?? 0;
    if (version > FLASH_LOOP_SCHEMA_VERSION) {
      throw new Error(`apyx-flash-loop.sqlite 结构版本 ${version} 高于当前程序支持版本 ${FLASH_LOOP_SCHEMA_VERSION}`);
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fl_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fl_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fl_positions (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        vault_address TEXT,
        equity_usdc REAL NOT NULL,
        debt_usdc REAL NOT NULL,
        collateral_apy REAL NOT NULL,
        equity_usdc_raw TEXT NOT NULL,
        debt_usdc_raw TEXT NOT NULL,
        collateral_apy_raw TEXT NOT NULL,
        borrow_shares_raw TEXT NOT NULL,
        closed_collateral_apy_raw TEXT NOT NULL,
        repaid_debt_usdc_raw TEXT NOT NULL,
        entry_price_usdc REAL NOT NULL,
        entry_anchor_cr REAL NOT NULL,
        entry_vault_rate REAL NOT NULL,
        entry_vault_rate_18 TEXT NOT NULL DEFAULT '1000000000000000000',
        router_used TEXT NOT NULL,
        open_tx_hash TEXT,
        close_tx_hash TEXT,
        hedge_symbol TEXT NOT NULL,
        hedge_ratio REAL NOT NULL,
        target_hedge_qty TEXT NOT NULL,
        hedge_qty TEXT NOT NULL,
        unwound_hedge_qty TEXT NOT NULL,
        hedge_avg_price TEXT,
        unwind_avg_price TEXT,
        hedge_fee_usdc REAL NOT NULL,
        realized_pnl_usdc REAL,
        attention_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        closed_at INTEGER,
        first_closed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_fl_positions_status ON fl_positions (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_fl_positions_closed ON fl_positions (closed_at DESC, id DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fl_positions_open_tx ON fl_positions (open_tx_hash) WHERE open_tx_hash IS NOT NULL;

      CREATE TABLE IF NOT EXISTS fl_txs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        mode TEXT NOT NULL,
        position_id TEXT,
        status TEXT NOT NULL,
        tx_hash TEXT NOT NULL,
        nonce INTEGER NOT NULL,
        target_block INTEGER,
        block_number INTEGER,
        block_hash TEXT,
        submit_mode TEXT NOT NULL,
        router_mode TEXT,
        builder_summary_json TEXT,
        gas_used TEXT,
        effective_gas_price_wei TEXT,
        fee_eth REAL,
        equity_usdc REAL,
        debt_delta_usdc REAL,
        apy_delta REAL,
        wallet_address TEXT,
        operator_address TEXT,
        deadline_block INTEGER,
        context_json TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fl_txs_status ON fl_txs (status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_fl_txs_hash ON fl_txs (tx_hash);
      CREATE INDEX IF NOT EXISTS idx_fl_txs_wallet_nonce ON fl_txs (wallet_address, operator_address, nonce DESC, created_at DESC);

      CREATE TABLE IF NOT EXISTS fl_hedges (
        client_order_id TEXT PRIMARY KEY,
        position_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        role TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        symbol TEXT NOT NULL,
        side TEXT NOT NULL,
        position_side TEXT NOT NULL,
        reduce_only INTEGER NOT NULL,
        order_type TEXT NOT NULL,
        limit_price TEXT,
        qty TEXT NOT NULL,
        filled_qty TEXT NOT NULL,
        avg_price TEXT,
        fee_usd REAL,
        status TEXT NOT NULL,
        remote_id TEXT,
        sent_at INTEGER NOT NULL,
        ack_at INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_fl_hedges_pos ON fl_hedges (position_id, sent_at ASC);
      CREATE INDEX IF NOT EXISTS idx_fl_hedges_status ON fl_hedges (status, sent_at ASC);

      CREATE TABLE IF NOT EXISTS fl_unlocks (
        token_id TEXT PRIMARY KEY,
        vault_address TEXT NOT NULL,
        apy_shares TEXT NOT NULL,
        net_apx_assets TEXT NOT NULL,
        fee_in_assets TEXT NOT NULL,
        preview_claim_assets TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        claimable_at INTEGER NOT NULL,
        is_claimable INTEGER NOT NULL,
        status TEXT NOT NULL,
        claim_tx_hash TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fl_unlocks_vault ON fl_unlocks (vault_address, claimable_at ASC);

      CREATE TABLE IF NOT EXISTS fl_commands (
        request_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        operation TEXT NOT NULL,
        state TEXT NOT NULL,
        rejection_code TEXT,
        reference_kind TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        PRIMARY KEY (request_id, subject)
      );
      CREATE INDEX IF NOT EXISTS idx_fl_commands_at ON fl_commands (accepted_at DESC);
    `);

    this.ensureColumn('fl_positions', 'entry_vault_rate_18', "TEXT NOT NULL DEFAULT '1000000000000000000'");
    this.ensureColumn('fl_positions', 'binance_account_key', 'TEXT');
    this.ensureColumn('fl_positions', 'market_key', 'TEXT');
    this.ensureColumn('fl_positions', 'market_id', 'TEXT');
    this.ensureColumn('fl_hedges', 'binance_account_key', 'TEXT');
    this.ensureColumn('fl_txs', 'finality_state', 'TEXT');
    this.ensureColumn('fl_txs', 'finalized_block_hash', 'TEXT');
    this.ensureColumn('fl_txs', 'replacement_tx_hash', 'TEXT');
    this.ensureColumn('fl_txs', 'receipt_search_json', 'TEXT');
    this.addFirstClosedAt();
    if (!this.db.prepare("SELECT 1 FROM fl_meta WHERE key = 'reviewed_strc_archives_v1'").get()) {
      this.tx(() => this.restoreUnsettledStrcArchives());
    }
    if (version < FLASH_LOOP_SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${FLASH_LOOP_SCHEMA_VERSION}`);
    }
  }

  /** 归档仓补还债或重开后再结清会改写 closed_at，净额却仍含往日盈亏，因此另记首次结清时刻。 */
  private addFirstClosedAt(): void {
    const cols = this.db.prepare('PRAGMA table_info(fl_positions)').all() as Array<{ name: string }>;
    if (cols.some(c => c.name === 'first_closed_at')) return;
    this.tx(() => {
      this.db.exec('ALTER TABLE fl_positions ADD COLUMN first_closed_at INTEGER');
      // 旧库没有留下首次结清时刻。已结清、待核对和抵押已全部撤出的仓都可能结清过，记 0 表示不明。
      this.db.exec(`UPDATE fl_positions SET first_closed_at = 0
        WHERE closed_at IS NOT NULL OR status IN ('closed', 'attention') OR closed_collateral_apy_raw = collateral_apy_raw`);
    });
  }

  private restoreUnsettledStrcArchives(): void {
    // 旧版人工归档曾给真实在途单写入本地 canceled。只恢复带该操作专用标记的记录。
    const archivedOrders = this.db.prepare(`
      SELECT h.client_order_id, p.id FROM fl_hedges h JOIN fl_positions p ON p.id = h.position_id
      WHERE h.mode = 'live' AND h.status = 'canceled'
        AND (h.error = '随持仓人工核实归档' OR h.error LIKE '%（随持仓人工核实归档）')
        AND p.mode = 'live' AND p.status = 'closed'
        AND (p.attention_reason = '人工核实归档' OR p.attention_reason LIKE '人工核实归档：%')
    `);
    const reopenOrder = this.db.prepare("UPDATE fl_hedges SET status = 'unknown' WHERE client_order_id = ?");
    const reopenPosition = this.db.prepare(`UPDATE fl_positions SET status = 'attention', closed_at = NULL,
      attention_reason = attention_reason || '。旧版归档未取得 STRC 委托终态，请核对原单' WHERE id = ? AND status = 'closed'`);
    for (const order of archivedOrders.all() as Array<{ client_order_id: string; id: string }>) {
      reopenOrder.run(order.client_order_id);
      reopenPosition.run(order.id);
    }
    // 旧版自动归档把小于交易步长的空仓视为已平。用原十进制精度核对，保留真正的零和已明确人工核实的归档。
    const autoClosed = this.db.prepare(`SELECT id, hedge_qty, unwound_hedge_qty FROM fl_positions
      WHERE mode = 'live' AND status = 'closed' AND closed_at IS NOT NULL AND realized_pnl_usdc IS NOT NULL
        AND hedge_qty != unwound_hedge_qty AND COALESCE(attention_reason, '') NOT LIKE '人工核实归档%'`);
    const preserveNet = this.db.prepare("UPDATE fl_positions SET status = 'attention', closed_at = NULL, attention_reason = ? WHERE id = ?");
    for (const row of autoClosed.all() as Array<{ id: string; hedge_qty: string; unwound_hedge_qty: string }>) {
      const net = sub(row.hedge_qty, row.unwound_hedge_qty);
      if (!isZero(net)) preserveNet.run(`旧版自动归档仍有账面净空 ${net} STRC，请核对原仓`, row.id);
    }
    this.db.prepare("INSERT OR IGNORE INTO fl_meta(key, value) VALUES ('reviewed_strc_archives_v1', '1')").run();
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private prepareAll(): PreparedStatements {
    return {
      getConfig: this.db.prepare('SELECT config_json, revision, updated_at FROM fl_config WHERE id = 1'),
      insertConfig: this.db.prepare('INSERT INTO fl_config (id, config_json, revision, updated_at) VALUES (1, ?, ?, ?)'),
      updateConfig: this.db.prepare('UPDATE fl_config SET config_json = ?, revision = ?, updated_at = ? WHERE id = 1 AND revision = ?'),
      getMeta: this.db.prepare('SELECT value FROM fl_meta WHERE key = ?'),
      setMeta: this.db.prepare('INSERT INTO fl_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      deleteMeta: this.db.prepare('DELETE FROM fl_meta WHERE key = ?'),
      insertPosition: this.db.prepare(`
        INSERT INTO fl_positions (
          id, mode, status, vault_address, equity_usdc, debt_usdc, collateral_apy,
          equity_usdc_raw, debt_usdc_raw, collateral_apy_raw, borrow_shares_raw,
          closed_collateral_apy_raw, repaid_debt_usdc_raw,
          entry_price_usdc, entry_anchor_cr, entry_vault_rate, entry_vault_rate_18, router_used,
          open_tx_hash, close_tx_hash, hedge_symbol, hedge_ratio, target_hedge_qty,
          hedge_qty, unwound_hedge_qty, hedge_avg_price, unwind_avg_price, hedge_fee_usdc,
          realized_pnl_usdc, attention_reason, binance_account_key, market_key, market_id,
          created_at, updated_at, closed_at, first_closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updatePosition: this.db.prepare(`
        UPDATE fl_positions SET
          status = ?, equity_usdc = ?, debt_usdc = ?, collateral_apy = ?,
          equity_usdc_raw = ?, debt_usdc_raw = ?, collateral_apy_raw = ?, borrow_shares_raw = ?, entry_price_usdc = ?,
          closed_collateral_apy_raw = ?, repaid_debt_usdc_raw = ?,
          close_tx_hash = ?, target_hedge_qty = ?, hedge_qty = ?, unwound_hedge_qty = ?,
          hedge_avg_price = ?, unwind_avg_price = ?, hedge_fee_usdc = ?,
          realized_pnl_usdc = ?, attention_reason = ?, binance_account_key = ?,
          updated_at = ?, closed_at = ?, first_closed_at = COALESCE(first_closed_at, closed_at, ?)
        WHERE id = ?
      `),
      getPosition: this.db.prepare('SELECT * FROM fl_positions WHERE id = ?'),
      getPositionByOpenTx: this.db.prepare('SELECT * FROM fl_positions WHERE open_tx_hash = ?'),
      listArchivedLiveDebt: this.db.prepare(`SELECT * FROM fl_positions WHERE mode = 'live' AND status = 'closed'
        AND LTRIM(borrow_shares_raw, '0') != '' ORDER BY created_at DESC, id DESC`),
      listActivePositionsAll: this.db.prepare("SELECT * FROM fl_positions WHERE status != 'closed' ORDER BY created_at DESC"),
      listActivePositionsMode: this.db.prepare("SELECT * FROM fl_positions WHERE status != 'closed' AND mode = ? ORDER BY created_at DESC"),
      insertTx: this.db.prepare(`
        INSERT INTO fl_txs (
          id, kind, mode, position_id, status, finality_state, finalized_block_hash, replacement_tx_hash,
          tx_hash, nonce, target_block, block_number, block_hash,
          submit_mode, router_mode, builder_summary_json, gas_used, effective_gas_price_wei, fee_eth,
          equity_usdc, debt_delta_usdc, apy_delta, wallet_address, operator_address, deadline_block,
          context_json, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      updateTx: this.db.prepare(`
        UPDATE fl_txs SET
          position_id = ?, status = ?, finality_state = ?, finalized_block_hash = ?, replacement_tx_hash = ?,
          block_number = ?, block_hash = ?, submit_mode = ?,
          builder_summary_json = ?, gas_used = ?, effective_gas_price_wei = ?, fee_eth = ?,
          equity_usdc = ?, debt_delta_usdc = ?, apy_delta = ?, context_json = ?, error = ?, updated_at = ?
        WHERE id = ?
      `),
      getTx: this.db.prepare('SELECT * FROM fl_txs WHERE id = ?'),
      getTxByHash: this.db.prepare('SELECT * FROM fl_txs WHERE tx_hash = ? ORDER BY created_at DESC LIMIT 1'),
      listPendingTxsAll: this.db.prepare("SELECT * FROM fl_txs WHERE status IN ('prepared', 'inflight') ORDER BY nonce ASC, created_at ASC"),
      listPendingTxsMode: this.db.prepare("SELECT * FROM fl_txs WHERE status IN ('prepared', 'inflight') AND mode = ? ORDER BY nonce ASC, created_at ASC"),
      listPendingExecTxsFiltered: this.db.prepare(`
        SELECT * FROM fl_txs
        WHERE status IN ('prepared', 'inflight')
          AND kind IN ('open', 'deloop', 'operator_repay', 'emergency_pause')
          AND (? IS NULL OR mode = ?)
          AND (? IS NULL OR wallet_address = ? COLLATE NOCASE)
          AND (? IS NULL OR operator_address = ? COLLATE NOCASE)
        ORDER BY nonce ASC, created_at ASC
      `),
      listTipConfirmedTxsFiltered: this.db.prepare(`
        SELECT * FROM fl_txs
        WHERE status = 'confirmed' AND finality_state = 'tip_confirmed'
          AND (? IS NULL OR mode = ?)
          AND (? IS NULL OR wallet_address = ? COLLATE NOCASE)
          AND (? IS NULL OR operator_address = ? COLLATE NOCASE)
        ORDER BY nonce ASC, created_at ASC
      `),
      listConfirmedTxsAfterNonce: this.db.prepare("SELECT * FROM fl_txs WHERE mode = ? AND wallet_address = ? COLLATE NOCASE AND (? IS NULL OR operator_address = ? COLLATE NOCASE) AND status = 'confirmed' AND finality_state IN ('tip_confirmed', 'finalized') AND nonce > ? ORDER BY nonce ASC, created_at ASC"),
      listConfirmedOpenTxsAfterBlock: this.db.prepare("SELECT * FROM fl_txs WHERE status = 'confirmed' AND kind = 'open' AND mode = ? AND wallet_address = ? AND operator_address = ? AND block_number IS NOT NULL AND block_number > ? ORDER BY block_number DESC"),
      listPendingDeployTxsOpNonce: this.db.prepare("SELECT * FROM fl_txs WHERE status IN ('prepared', 'inflight') AND kind = 'deploy' AND operator_address = ? AND nonce = ? ORDER BY created_at ASC"),
      listRecentTxsAll: this.db.prepare('SELECT * FROM fl_txs ORDER BY created_at DESC, id DESC LIMIT ?'),
      listRecentTxsMode: this.db.prepare('SELECT * FROM fl_txs WHERE mode = ? ORDER BY created_at DESC, id DESC LIMIT ?'),
      listCanonicalSettlementTxs: this.db.prepare(`
        SELECT status, nonce FROM fl_txs
        WHERE mode = 'live' AND kind IN ('open', 'deloop', 'operator_repay', 'emergency_pause')
          AND status IN ('confirmed', 'reverted')
          AND wallet_address = ? AND operator_address = ?
          AND nonce > ?
        ORDER BY nonce DESC, updated_at DESC
        LIMIT 32
      `),
      listCanonicalSettlementTxsAll: this.db.prepare(`
        SELECT status, nonce FROM fl_txs
        WHERE mode = 'live' AND kind IN ('open', 'deloop', 'operator_repay', 'emergency_pause')
          AND status IN ('confirmed', 'reverted')
        ORDER BY nonce DESC, updated_at DESC
        LIMIT 32
      `),
      listCanonicalReduceRiskTxs: this.db.prepare(`
        SELECT status, nonce, context_json FROM fl_txs
        WHERE mode = 'live' AND kind IN ('deloop', 'operator_repay')
          AND status IN ('confirmed', 'reverted')
          AND wallet_address = ? AND operator_address = ?
          AND nonce > ?
        ORDER BY nonce DESC, updated_at DESC
        LIMIT 32
      `),
      listCanonicalReduceRiskTxsAll: this.db.prepare(`
        SELECT status, nonce, context_json FROM fl_txs
        WHERE mode = 'live' AND kind IN ('deloop', 'operator_repay')
          AND status IN ('confirmed', 'reverted')
        ORDER BY nonce DESC, updated_at DESC
        LIMIT 32
      `),
      maxSettledNonce: this.db.prepare(`
        SELECT MAX(nonce) AS max_nonce FROM fl_txs
        WHERE mode = 'live' AND kind IN ('open', 'deloop', 'operator_repay', 'emergency_pause')
          AND status IN ('confirmed', 'reverted')
          AND wallet_address = ? AND operator_address = ?
      `),
      maxSettledNonceAll: this.db.prepare(`
        SELECT MAX(nonce) AS max_nonce FROM fl_txs
        WHERE mode = 'live' AND kind IN ('open', 'deloop', 'operator_repay', 'emergency_pause')
          AND status IN ('confirmed', 'reverted')
      `),
      loadPendingReceiptSearch: this.db.prepare('SELECT receipt_search_json FROM fl_txs WHERE tx_hash = ? COLLATE NOCASE ORDER BY created_at DESC LIMIT 1'),
      savePendingReceiptSearch: this.db.prepare('UPDATE fl_txs SET receipt_search_json = ? WHERE tx_hash = ? COLLATE NOCASE'),
      clearAllReceiptSearches: this.db.prepare('UPDATE fl_txs SET receipt_search_json = NULL WHERE receipt_search_json IS NOT NULL'),
      insertHedge: this.db.prepare(`
        INSERT INTO fl_hedges (
          client_order_id, position_id, mode, role, attempt, symbol, side, position_side, reduce_only,
          order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error, binance_account_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      upsertHedgeInflight: this.db.prepare(`
        INSERT INTO fl_hedges (
          client_order_id, position_id, mode, role, attempt, symbol, side, position_side, reduce_only,
          order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error, binance_account_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(client_order_id) DO UPDATE SET
          sent_at = excluded.sent_at
        WHERE fl_hedges.status = 'inflight'
          AND fl_hedges.remote_id IS NULL AND fl_hedges.filled_qty = '0'
          AND NOT EXISTS (SELECT 1 FROM fl_meta WHERE key = 'strc_evidence:' || fl_hedges.client_order_id)
          AND fl_hedges.position_id = excluded.position_id
          AND fl_hedges.binance_account_key IS excluded.binance_account_key
      `),
      updateHedge: this.db.prepare(`
        UPDATE fl_hedges
        SET filled_qty = ?, avg_price = ?, fee_usd = ?, status = ?, remote_id = COALESCE(remote_id, ?), ack_at = ?, error = ?
        WHERE client_order_id = ?
      `),
      rejectUncreatedHedge: this.db.prepare(`
        UPDATE fl_hedges
        SET status = 'rejected', ack_at = ?, error = ?
        WHERE client_order_id = ?
          AND position_id = ?
          AND binance_account_key = ?
          AND mode = 'live'
          AND status IN ('inflight', 'unknown')
          AND remote_id IS NULL
          AND filled_qty = '0'
          AND COALESCE(error, '') NOT LIKE 'STRC 原单冻结%'
          AND NOT EXISTS (SELECT 1 FROM fl_meta WHERE key = 'strc_evidence:' || fl_hedges.client_order_id)
          AND EXISTS (
            SELECT 1 FROM fl_positions p
            WHERE p.id = fl_hedges.position_id
              AND p.mode = 'live'
              AND p.status <> 'closed'
              AND p.binance_account_key = fl_hedges.binance_account_key
          )
      `),
      rememberHedgeRemoteId: this.db.prepare(`UPDATE fl_hedges SET remote_id = ?
        WHERE client_order_id = ? AND binance_account_key = ? AND mode = 'live'
          AND status IN ('inflight', 'unknown') AND remote_id IS NULL
          AND COALESCE(error, '') NOT LIKE 'STRC 原单冻结%'
          AND NOT EXISTS (SELECT 1 FROM fl_meta WHERE key = 'strc_evidence:' || fl_hedges.client_order_id)`),
      getHedge: this.db.prepare('SELECT * FROM fl_hedges WHERE client_order_id = ?'),
      listUnsettledHedges: this.db.prepare("SELECT * FROM fl_hedges WHERE status IN ('inflight', 'unknown') ORDER BY sent_at ASC"),
      listHedgesByPosition: this.db.prepare('SELECT * FROM fl_hedges WHERE position_id = ? ORDER BY sent_at ASC'),
      listRecentHedges: this.db.prepare('SELECT * FROM fl_hedges ORDER BY sent_at DESC LIMIT ?'),
      upsertUnlock: this.db.prepare(`
        INSERT INTO fl_unlocks (
          token_id, vault_address, apy_shares, net_apx_assets, fee_in_assets, preview_claim_assets,
          created_at, claimable_at, is_claimable, status, claim_tx_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(token_id) DO UPDATE SET
          vault_address = excluded.vault_address,
          apy_shares = CASE WHEN excluded.apy_shares != '0' THEN excluded.apy_shares ELSE fl_unlocks.apy_shares END,
          net_apx_assets = excluded.net_apx_assets,
          fee_in_assets = excluded.fee_in_assets,
          preview_claim_assets = excluded.preview_claim_assets,
          created_at = excluded.created_at,
          claimable_at = excluded.claimable_at,
          is_claimable = excluded.is_claimable,
          status = excluded.status,
          claim_tx_hash = COALESCE(excluded.claim_tx_hash, fl_unlocks.claim_tx_hash),
          updated_at = excluded.updated_at
      `),
      getUnlock: this.db.prepare('SELECT * FROM fl_unlocks WHERE token_id = ?'),
      listUnlocks: this.db.prepare('SELECT * FROM fl_unlocks ORDER BY created_at DESC, token_id DESC'),
      getCommand: this.db.prepare('SELECT * FROM fl_commands WHERE request_id = ? AND subject = ?'),
      saveCommand: this.db.prepare(`
        INSERT INTO fl_commands (
          request_id, subject, operation, state, rejection_code, reference_kind, reference_id, payload_hash, response_json, accepted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(request_id, subject) DO NOTHING
      `),
      countConfirmedOpens: this.db.prepare("SELECT COUNT(*) AS cnt FROM fl_txs WHERE kind = 'open' AND status = 'confirmed'"),
      countConfirmedDeLoops: this.db.prepare("SELECT COUNT(*) AS cnt FROM fl_txs WHERE kind = 'deloop' AND status = 'confirmed'"),
      sumRealizedPnl: this.db.prepare("SELECT COALESCE(SUM(realized_pnl_usdc), 0) AS total FROM fl_positions WHERE status = 'closed' AND realized_pnl_usdc IS NOT NULL"),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  isClosed(): boolean {
    return this.closed;
  }

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    } finally {
      this.txDepth--;
    }
  }

  // ---- Config & Meta ----

  loadConfig(now = Date.now, onUnknownKeys?: (keys: string[]) => void): FlashLoopConfigState {
    const row = this.stmts.getConfig.get() as { config_json: string; revision: number; updated_at: number } | undefined;
    if (!row) {
      const t = now();
      const def: FlashLoopConfig = {
        ...DEFAULT_FLASH_LOOP_CONFIG,
        discountLadder: DEFAULT_FLASH_LOOP_CONFIG.discountLadder.map(r => ({ ...r })),
        builderEndpoints: [...DEFAULT_FLASH_LOOP_CONFIG.builderEndpoints],
        rpcUrls: [...DEFAULT_FLASH_LOOP_CONFIG.rpcUrls],
      };
      this.tx(() => {
        this.stmts.insertConfig.run(JSON.stringify(def), 1, t);
      });
      return { config: def, revision: 1, updatedAt: t };
    }
    const parsed = JSON.parse(row.config_json) as unknown;
    // 兼容读取历史旧 fl_config：平滑剥离遗留 wsRpcUrl 并将旧 direct 路由偏好归一化为 auto（不改库，保回滚无损）
    const sanitized = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (() => {
        const copy = { ...(parsed as Record<string, unknown>) };
        delete copy.wsRpcUrl;
        if (copy.routerPreference === 'direct') copy.routerPreference = 'auto';
        return copy;
      })()
      : parsed;
    return {
      config: parsePersistedFlashLoopConfig(sanitized, onUnknownKeys),
      revision: Number(row.revision),
      updatedAt: Number(row.updated_at),
    };
  }

  saveConfig(config: FlashLoopConfig, expectedRevision: number, now: number): FlashLoopConfigState {
    return this.tx(() => {
      const row = this.stmts.getConfig.get() as { revision: number } | undefined;
      const currentRev = row ? Number(row.revision) : 0;
      if (currentRev !== expectedRevision) {
        throw new Error(`revision_mismatch: expected ${expectedRevision}, actual ${currentRev}`);
      }
      const nextRev = currentRev + 1;
      const res = this.stmts.updateConfig.run(JSON.stringify(config), nextRev, now, expectedRevision);
      if (Number(res.changes) !== 1) {
        throw new Error(`revision_mismatch: concurrent update at ${expectedRevision}`);
      }
      return { config, revision: nextRev, updatedAt: now };
    });
  }

  getMeta(key: string): string | null {
    const row = this.stmts.getMeta.get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) {
      this.stmts.deleteMeta.run(key);
    } else {
      this.stmts.setMeta.run(key, value);
    }
  }

  getRuntimeIntentRaw(): string | null {
    return this.getMeta('runtime_intent');
  }

  saveRuntimeIntent(intent: FlashLoopRuntimeIntent): void {
    this.setMeta('runtime_intent', JSON.stringify(intent));
  }

  clearRuntimeIntent(): void {
    this.setMeta('runtime_intent', null);
  }

  /** P1 #8：读取持久化 Capped CR 单轮骤降检测基线（重启后不丢失）。 */
  getLastKnownCappedCr(): number | null {
    const raw = this.getMeta('last_known_capped_cr');
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** P1 #8：写入或清除持久化 Capped CR 基线（仅在未触发熔断时更新）。 */
  setLastKnownCappedCr(cr: number | null): void {
    if (cr === null || !Number.isFinite(cr) || cr <= 0) {
      this.setMeta('last_known_capped_cr', null);
    } else {
      this.setMeta('last_known_capped_cr', String(cr));
    }
  }

  // ---- Positions ----

  private mapPosition(row: Record<string, unknown>): FlashLoopPositionRecord {
    return {
      id: String(row.id),
      mode: row.mode === 'live' ? 'live' : 'observe',
      status: String(row.status) as FlashLoopPositionStatus,
      vaultAddress: row.vault_address === null ? null : String(row.vault_address),
      equityUsdc: Number(row.equity_usdc),
      debtUsdc: Number(row.debt_usdc),
      collateralApy: Number(row.collateral_apy),
      equityUsdcRaw: String(row.equity_usdc_raw),
      debtUsdcRaw: String(row.debt_usdc_raw),
      collateralApyRaw: String(row.collateral_apy_raw),
      borrowSharesRaw: String(row.borrow_shares_raw),
      closedCollateralApyRaw: String(row.closed_collateral_apy_raw),
      repaidDebtUsdcRaw: String(row.repaid_debt_usdc_raw),
      entryPriceUsdc: Number(row.entry_price_usdc),
      entryAnchorCr: Number(row.entry_anchor_cr),
      entryVaultRate: Number(row.entry_vault_rate),
      entryVaultRate18: typeof row.entry_vault_rate_18 === 'string' && /^\d+$/.test(row.entry_vault_rate_18)
        && row.entry_vault_rate_18 !== '1000000000000000000'
        ? row.entry_vault_rate_18
        : (typeof row.entry_vault_rate_18 === 'string' && /^\d+$/.test(row.entry_vault_rate_18) && Number(row.entry_vault_rate) === 1
          ? row.entry_vault_rate_18
          : defaultVaultRate18FromNumber(Number(row.entry_vault_rate))),
      routerUsed: String(row.router_used) as FlashLoopRouterMode,
      openTxHash: row.open_tx_hash === null ? null : String(row.open_tx_hash),
      closeTxHash: row.close_tx_hash === null ? null : String(row.close_tx_hash),
      hedgeSymbol: String(row.hedge_symbol),
      hedgeRatio: Number(row.hedge_ratio),
      targetHedgeQty: String(row.target_hedge_qty),
      hedgeQty: String(row.hedge_qty),
      unwoundHedgeQty: String(row.unwound_hedge_qty),
      hedgeAvgPrice: row.hedge_avg_price === null ? null : String(row.hedge_avg_price),
      unwindAvgPrice: row.unwind_avg_price === null ? null : String(row.unwind_avg_price),
      hedgeFeeUsdc: Number(row.hedge_fee_usdc),
      realizedPnlUsdc: row.realized_pnl_usdc === null ? null : Number(row.realized_pnl_usdc),
      attentionReason: row.attention_reason === null ? null : String(row.attention_reason),
      binanceAccountKey: row.binance_account_key === null || row.binance_account_key === undefined ? null : String(row.binance_account_key),
      marketKey: row.market_key === null || row.market_key === undefined ? null : String(row.market_key),
      marketId: row.market_id === null || row.market_id === undefined ? null : String(row.market_id),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      closedAt: row.closed_at === null ? null : Number(row.closed_at),
    };
  }

  insertPosition(pos: FlashLoopPositionInsert): void {
    const rate18 = pos.entryVaultRate18 && /^\d+$/.test(pos.entryVaultRate18)
      ? pos.entryVaultRate18
      : defaultVaultRate18FromNumber(pos.entryVaultRate);
    this.stmts.insertPosition.run(
      pos.id, pos.mode, pos.status, pos.vaultAddress, pos.equityUsdc, pos.debtUsdc, pos.collateralApy,
      pos.equityUsdcRaw, pos.debtUsdcRaw, pos.collateralApyRaw, pos.borrowSharesRaw,
      pos.closedCollateralApyRaw, pos.repaidDebtUsdcRaw,
      pos.entryPriceUsdc, pos.entryAnchorCr, pos.entryVaultRate, rate18, pos.routerUsed,
      pos.openTxHash, pos.closeTxHash, pos.hedgeSymbol, pos.hedgeRatio, pos.targetHedgeQty,
      pos.hedgeQty, pos.unwoundHedgeQty, pos.hedgeAvgPrice, pos.unwindAvgPrice, pos.hedgeFeeUsdc,
      pos.realizedPnlUsdc, pos.attentionReason, pos.binanceAccountKey ?? null, pos.marketKey ?? null,
      pos.marketId ? pos.marketId.toLowerCase() : null,
      pos.createdAt, pos.updatedAt, pos.closedAt, pos.closedAt,
    );
  }

  updatePosition(pos: FlashLoopPositionRecord): void {
    this.stmts.updatePosition.run(
      pos.status, pos.equityUsdc, pos.debtUsdc, pos.collateralApy,
      pos.equityUsdcRaw, pos.debtUsdcRaw, pos.collateralApyRaw, pos.borrowSharesRaw, pos.entryPriceUsdc,
      pos.closedCollateralApyRaw, pos.repaidDebtUsdcRaw,
      pos.closeTxHash, pos.targetHedgeQty, pos.hedgeQty, pos.unwoundHedgeQty,
      pos.hedgeAvgPrice, pos.unwindAvgPrice, pos.hedgeFeeUsdc,
      pos.realizedPnlUsdc, pos.attentionReason, pos.binanceAccountKey ?? null,
      pos.updatedAt, pos.closedAt, pos.closedAt,
      pos.id,
    );
  }

  getPosition(id: string): FlashLoopPositionRecord | null {
    const row = this.stmts.getPosition.get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPosition(row) : null;
  }

  getPositionByOpenTxHash(openTxHash: string): FlashLoopPositionRecord | null {
    const row = this.stmts.getPositionByOpenTx.get(openTxHash.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapPosition(row) : null;
  }

  listActivePositions(mode?: FlashLoopMode): FlashLoopPositionRecord[] {
    const rows = (mode
      ? this.stmts.listActivePositionsMode.all(mode)
      : this.stmts.listActivePositionsAll.all()) as Record<string, unknown>[];
    return rows.map(r => this.mapPosition(r));
  }

  listArchivedLiveDebt(): FlashLoopPositionRecord[] {
    const rows = this.stmts.listArchivedLiveDebt.all() as Record<string, unknown>[];
    return rows.map(row => this.mapPosition(row));
  }

  listClosedPositions(options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }): {
    items: FlashLoopPositionRecord[];
    nextCursor: string | null;
  } {
    const clauses: string[] = ["status = 'closed'"];
    const params: (string | number)[] = [];
    if (options.mode !== 'all') {
      clauses.push('mode = ?');
      params.push(options.mode);
    }
    if (options.before) {
      clauses.push('(COALESCE(closed_at, created_at) < ? OR (COALESCE(closed_at, created_at) = ? AND id < ?))');
      params.push(options.before.at, options.before.at, options.before.id);
    }
    const sql = `
      SELECT * FROM fl_positions
      WHERE ${clauses.join(' AND ')}
      ORDER BY COALESCE(closed_at, created_at) DESC, id DESC
      LIMIT ?
    `;
    const rows = this.db.prepare(sql).all(...params, options.limit + 1) as Record<string, unknown>[];
    const hasMore = rows.length > options.limit;
    const sliced = hasMore ? rows.slice(0, options.limit) : rows;
    const items = sliced.map(r => this.mapPosition(r));
    const last = items.length > 0 ? items[items.length - 1]! : null;
    const nextCursor = hasMore && last ? `${last.closedAt ?? last.createdAt}.${last.id}` : null;
    return { items, nextCursor };
  }

  /**
   * [from, until) 内结清的实盘仓净额聚合。
   * 未结清仓的 realized_pnl_usdc 只是卖出回款减还债的现金流，不含本金与对冲盈亏，只计仓位数。
   */
  liveRealizedBetween(from: number, until: number): DailyRealizedRow {
    return dailyRealizedRow(this.db.prepare(`SELECT COUNT(*) AS settled, COUNT(*) - COUNT(realized_pnl_usdc) AS unpriced,
        COUNT(CASE WHEN COALESCE(first_closed_at, 0) < ? THEN 1 END) + (SELECT COUNT(*) FROM fl_positions WHERE mode = 'live' AND closed_at IS NULL
          AND first_closed_at >= ? AND first_closed_at < ?) AS reclosed, COALESCE(SUM(realized_pnl_usdc), 0) AS net,
        (SELECT COUNT(*) FROM fl_positions WHERE mode = 'live' AND status <> 'closed' AND closed_at IS NULL
          AND (CAST(closed_collateral_apy_raw AS REAL) > 0 OR CAST(repaid_debt_usdc_raw AS REAL) > 0 OR CAST(unwound_hedge_qty AS REAL) > 0)) AS exiting
      FROM fl_positions WHERE mode = 'live' AND status IN ('closed', 'attention') AND closed_at >= ? AND closed_at < ?`)
      .get(from, from, until, from, until));
  }

  // ---- Onchain Txs (L095 / L212 / L213) ----

  private mapTx(row: Record<string, unknown>): FlashLoopTxRecord {
    return {
      id: String(row.id),
      kind: String(row.kind) as FlashLoopTxKind,
      mode: row.mode === 'live' ? 'live' : 'observe',
      positionId: row.position_id === null ? null : String(row.position_id),
      status: String(row.status) as FlashLoopTxStatus,
      finalityState: row.finality_state === null || row.finality_state === undefined
        ? null
        : String(row.finality_state) as FlashLoopTxFinalityState,
      finalizedBlockHash: row.finalized_block_hash === null || row.finalized_block_hash === undefined
        ? null
        : String(row.finalized_block_hash),
      replacementTxHash: row.replacement_tx_hash === null || row.replacement_tx_hash === undefined
        ? null
        : String(row.replacement_tx_hash),
      txHash: String(row.tx_hash),
      nonce: Number(row.nonce),
      targetBlock: row.target_block === null ? null : Number(row.target_block),
      blockNumber: row.block_number === null ? null : Number(row.block_number),
      blockHash: row.block_hash === null ? null : String(row.block_hash),
      submitMode: String(row.submit_mode) as FlashLoopSubmitMode,
      routerMode: row.router_mode === null ? null : String(row.router_mode) as FlashLoopRouterMode,
      builderSummaryJson: row.builder_summary_json === null ? null : String(row.builder_summary_json),
      gasUsed: row.gas_used === null ? null : String(row.gas_used),
      effectiveGasPriceWei: row.effective_gas_price_wei === null ? null : String(row.effective_gas_price_wei),
      feeEth: row.fee_eth === null ? null : Number(row.fee_eth),
      equityUsdc: row.equity_usdc === null ? null : Number(row.equity_usdc),
      debtDeltaUsdc: row.debt_delta_usdc === null ? null : Number(row.debt_delta_usdc),
      apyDelta: row.apy_delta === null ? null : Number(row.apy_delta),
      walletAddress: row.wallet_address === null ? null : String(row.wallet_address),
      operatorAddress: row.operator_address === null ? null : String(row.operator_address),
      deadlineBlock: row.deadline_block === null ? null : Number(row.deadline_block),
      contextJson: row.context_json === null ? null : String(row.context_json),
      error: row.error === null ? null : String(row.error),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  insertTx(tx: FlashLoopTxInsert): void {
    this.stmts.insertTx.run(
      tx.id, tx.kind, tx.mode, tx.positionId, tx.status,
      tx.finalityState ?? null,
      tx.finalizedBlockHash ? tx.finalizedBlockHash.toLowerCase() : null,
      tx.replacementTxHash ? tx.replacementTxHash.toLowerCase() : null,
      tx.txHash.toLowerCase(), tx.nonce,
      tx.targetBlock, tx.blockNumber, tx.blockHash, tx.submitMode, tx.routerMode,
      tx.builderSummaryJson, tx.gasUsed, tx.effectiveGasPriceWei, tx.feeEth,
      tx.equityUsdc, tx.debtDeltaUsdc, tx.apyDelta,
      tx.walletAddress ? tx.walletAddress.toLowerCase() : null,
      tx.operatorAddress ? tx.operatorAddress.toLowerCase() : null,
      tx.deadlineBlock, tx.contextJson, tx.error, tx.createdAt, tx.updatedAt,
    );
  }

  updateTx(tx: FlashLoopTxRecord): void {
    this.stmts.updateTx.run(
      tx.positionId, tx.status,
      tx.finalityState ?? null,
      tx.finalizedBlockHash ? tx.finalizedBlockHash.toLowerCase() : null,
      tx.replacementTxHash ? tx.replacementTxHash.toLowerCase() : null,
      tx.blockNumber, tx.blockHash, tx.submitMode,
      tx.builderSummaryJson, tx.gasUsed, tx.effectiveGasPriceWei, tx.feeEth,
      tx.equityUsdc, tx.debtDeltaUsdc, tx.apyDelta, tx.contextJson, tx.error, tx.updatedAt,
      tx.id,
    );
  }

  getTx(id: string): FlashLoopTxRecord | null {
    const row = this.stmts.getTx.get(id) as Record<string, unknown> | undefined;
    return row ? this.mapTx(row) : null;
  }

  getTxByHash(txHash: string): FlashLoopTxRecord | null {
    const row = this.stmts.getTxByHash.get(txHash.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapTx(row) : null;
  }

  listPendingTxs(mode?: FlashLoopMode): FlashLoopTxRecord[] {
    const rows = (mode
      ? this.stmts.listPendingTxsMode.all(mode)
      : this.stmts.listPendingTxsAll.all()) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  /** P1-3 / P2-39：仅返回在途执行交易（open/deloop/operator_repay/emergency_pause），按传入的 mode/walletAddress/operatorAddress 各自独立过滤，绝不静默放宽为全钱包扫描。 */
  listPendingExecTxs(
    mode?: FlashLoopMode,
    walletAddress?: string | null,
    operatorAddress?: string | null,
  ): FlashLoopTxRecord[] {
    const m = mode ?? null;
    const w = walletAddress ? walletAddress.toLowerCase() : null;
    const o = operatorAddress ? operatorAddress.toLowerCase() : null;
    const rows = this.stmts.listPendingExecTxsFiltered.all(m, m, w, w, o, o) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  /** P0-2 / P2-39（L213 两阶段终局性）：枚举链尖已快轨确认但尚未到达主网 finalized + EIP-2935 证明的交易，按传入维度严格过滤。 */
  listTipConfirmedTxs(
    mode?: FlashLoopMode,
    walletAddress?: string | null,
    operatorAddress?: string | null,
  ): FlashLoopTxRecord[] {
    const m = mode ?? null;
    const w = walletAddress ? walletAddress.toLowerCase() : null;
    const o = operatorAddress ? operatorAddress.toLowerCase() : null;
    const rows = this.stmts.listTipConfirmedTxsFiltered.all(m, m, w, w, o, o) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  /** R3 Round-2 P1 + Round-3 P2：枚举同模式、同金库（及同 Operator）且 nonce 严格高于指定值的已确认交易（含 tip_confirmed 与 finalized），用于良性重组写冲突检测。 */
  listConfirmedTxsAfterNonce(
    mode: FlashLoopMode,
    walletAddress: string,
    afterNonce: number,
    operatorAddress?: string | null,
  ): FlashLoopTxRecord[] {
    const op = operatorAddress ? operatorAddress.toLowerCase() : null;
    const rows = this.stmts.listConfirmedTxsAfterNonce.all(
      mode,
      walletAddress.toLowerCase(),
      op,
      op,
      afterNonce,
    ) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  /** L054：枚举已确认但确认块号严格高于指定链上快照块号的 open 交易，避免滞后节点读出旧块零抵押误判新仓被强平。 */
  listConfirmedOpenTxsAfterBlock(
    mode: FlashLoopMode,
    walletAddress: string,
    operatorAddress: string,
    blockNumber: number,
  ): FlashLoopTxRecord[] {
    const rows = this.stmts.listConfirmedOpenTxsAfterBlock.all(
      mode,
      walletAddress.toLowerCase(),
      operatorAddress.toLowerCase(),
      blockNumber,
    ) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }
  listPendingDeployTxsByOperatorNonce(operatorAddress: string, nonce: number): FlashLoopTxRecord[] {
    const rows = this.stmts.listPendingDeployTxsOpNonce.all(operatorAddress.toLowerCase(), nonce) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  listRecentTxs(limit = 30, mode: FlashLoopMode | 'all' = 'all'): FlashLoopTxRecord[] {
    const rows = (mode === 'all'
      ? this.stmts.listRecentTxsAll.all(limit)
      : this.stmts.listRecentTxsMode.all(mode, limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapTx(r));
  }

  /** P1-2：读取按 (vault, operator) 作用域存储的连续回滚重置水位 nonce（无水位返回 -1）。 */
  getRevertResetNonce(walletAddress?: string | null, operatorAddress?: string | null): number {
    if (!walletAddress || !operatorAddress) return -1;
    const raw = this.getMeta(revertResetMetaKey(walletAddress, operatorAddress));
    if (raw === null) return -1;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : -1;
  }

  setRevertResetNonce(walletAddress: string, operatorAddress: string, nonce: number): void {
    this.setMeta(revertResetMetaKey(walletAddress, operatorAddress), String(Math.max(0, Math.floor(nonce))));
  }

  getMaxSettledNonce(walletAddress?: string | null, operatorAddress?: string | null): number | null {
    const row = (walletAddress && operatorAddress
      ? this.stmts.maxSettledNonce.get(walletAddress.toLowerCase(), operatorAddress.toLowerCase())
      : this.stmts.maxSettledNonceAll.get()) as { max_nonce?: number | null } | undefined;
    if (row?.max_nonce === null || row?.max_nonce === undefined) return null;
    const n = Number(row.max_nonce);
    return Number.isSafeInteger(n) ? n : null;
  }

  /** L213 + P1-2：按钱包与规范 Nonce 逆序统计高于重置水位 revertResetNonce 的连续链上回滚次数。 */
  countCanonicalConsecutiveReverts(walletAddress?: string | null, operatorAddress?: string | null): number {
    const resetNonce = this.getRevertResetNonce(walletAddress, operatorAddress);
    const rows = (walletAddress && operatorAddress
      ? this.stmts.listCanonicalSettlementTxs.all(walletAddress.toLowerCase(), operatorAddress.toLowerCase(), resetNonce)
      : this.stmts.listCanonicalSettlementTxsAll.all()) as Array<{ status: string; nonce: number }>;
    let count = 0;
    for (const row of rows) {
      if (row.status === 'reverted') {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  /** L084 / P1-D10：独立的减险交易（deloop / operator_repay，排除 0-ETH 自转取消）连续规范回滚次数，单笔减险确认或重置水位即清零。 */
  countCanonicalConsecutiveReduceRiskReverts(walletAddress?: string | null, operatorAddress?: string | null): number {
    const resetNonce = this.getRevertResetNonce(walletAddress, operatorAddress);
    const rows = (walletAddress && operatorAddress
      ? this.stmts.listCanonicalReduceRiskTxs.all(walletAddress.toLowerCase(), operatorAddress.toLowerCase(), resetNonce)
      : this.stmts.listCanonicalReduceRiskTxsAll.all()) as Array<{ status: string; nonce: number; context_json: string | null }>;
    let count = 0;
    for (const row of rows) {
      if (row.context_json) {
        try {
          const ctx = JSON.parse(row.context_json) as { isSelfCancel?: unknown };
          if (ctx.isSelfCancel === true) continue;
        } catch {
          // ignore malformed context
        }
      }
      if (row.status === 'reverted') {
        count++;
      } else {
        break;
      }
    }
    return count;
  }

  /** P2-36（L213）：按 txHash 读取/保存/清理持久化回执终局搜索游标，避免进程重启后慢回执从头扫块。 */
  loadPendingReceiptSearch(txHash: string): ApyxReceiptSearch {
    const row = this.stmts.loadPendingReceiptSearch.get(txHash.toLowerCase()) as { receipt_search_json?: unknown } | undefined;
    return restoreReceiptSearch(row?.receipt_search_json);
  }

  savePendingReceiptSearch(txHash: string, search?: ApyxReceiptSearch): void {
    this.stmts.savePendingReceiptSearch.run(receiptSearchJson(search), txHash.toLowerCase());
  }

  clearAllReceiptSearches(): void {
    this.stmts.clearAllReceiptSearches.run();
  }

  // ---- Binance STRC Hedges (L095 / L212) ----

  private mapHedge(row: Record<string, unknown>): FlashLoopHedgeRecord {
    return {
      clientOrderId: String(row.client_order_id),
      positionId: String(row.position_id),
      mode: row.mode === 'live' ? 'live' : 'observe',
      role: row.role === 'unwind' ? 'unwind' : 'hedge',
      attempt: Number(row.attempt),
      symbol: String(row.symbol),
      side: row.side === 'buy' ? 'buy' : 'sell',
      positionSide: 'short',
      reduceOnly: Number(row.reduce_only) === 1,
      orderType: row.order_type === 'MARKET'
        ? 'MARKET'
        : row.order_type === 'LIMIT_GTX'
          ? 'LIMIT_GTX'
          : 'LIMIT_IOC',
      limitPrice: row.limit_price === null ? null : String(row.limit_price),
      qty: String(row.qty),
      filledQty: String(row.filled_qty),
      avgPrice: row.avg_price === null ? null : String(row.avg_price),
      feeUsd: row.fee_usd === null ? null : Number(row.fee_usd),
      status: String(row.status) as FlashLoopHedgeStatus,
      remoteId: row.remote_id === null ? null : String(row.remote_id),
      sentAt: Number(row.sent_at),
      ackAt: row.ack_at === null ? null : Number(row.ack_at),
      error: row.error === null ? null : String(row.error),
      binanceAccountKey: row.binance_account_key === null || row.binance_account_key === undefined
        ? null
        : String(row.binance_account_key),
    };
  }

  insertHedge(rec: FlashLoopHedgeInsert): void {
    this.stmts.insertHedge.run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error,
      rec.binanceAccountKey ?? null,
    );
  }

  /** P2-7：发单前幂等落盘 inflight，强断言 changes===1 及 position_id/binance_account_key 归属一致。 */
  upsertHedgeInflight(rec: FlashLoopHedgeInsert): void {
    const saved = this.stmts.upsertHedgeInflight.run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error,
      rec.binanceAccountKey ?? null,
    );
    if (Number(saved.changes) !== 1) {
      throw new Error('Binance 在途委托编号、状态、持仓或账户冲突，已阻止发送');
    }
  }

  updateHedge(rec: FlashLoopHedgeRecord): void {
    this.stmts.updateHedge.run(
      rec.filledQty, rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.ackAt, rec.error,
      rec.clientOrderId,
    );
  }

  /** P0-2（L205 / L212）：仅在原单确无 remote_id 且 filled_qty='0'、原仓仍活跃且归属一致时原子判拒；返回 false 时调用方须重读走未知/受理分支。 */
  rejectUncreatedHedge(rec: FlashLoopHedgeRecord): boolean {
    if (!rec.binanceAccountKey || rec.remoteId !== null || cmp(rec.filledQty, '0') !== 0) return false;
    return Number(this.stmts.rejectUncreatedHedge.run(
      rec.ackAt,
      rec.error,
      rec.clientOrderId,
      rec.positionId,
      rec.binanceAccountKey,
    ).changes) === 1;
  }

  getHedge(clientOrderId: string): FlashLoopHedgeRecord | null {
    const row = this.stmts.getHedge.get(clientOrderId) as Record<string, unknown> | undefined;
    return row ? this.mapHedge(row) : null;
  }

  rememberHedgeRemoteId(accountKey: string, clientOrderId: string, remoteId: string): void {
    if (remoteId) this.stmts.rememberHedgeRemoteId.run(remoteId, clientOrderId, accountKey);
  }

  /** 单事务原子落盘对冲单结果并按精确 BigInt orderValueDelta 单调累加至所属循环贷仓位（L095 / L212 / P2-7）。 */
  saveHedgeAndAccruePosition(rec: FlashLoopHedgeInsert, now = Date.now(), report?: OrderReport): { hedge: FlashLoopHedgeRecord; deltaQty: string } {
    // 受理证据独立于成交记账。即使仓位写入回滚，重启也不能把已知原单按查无结清。
    if (rec.mode === 'live' && rec.binanceAccountKey && rec.remoteId) {
      this.rememberHedgeRemoteId(rec.binanceAccountKey, rec.clientOrderId, rec.remoteId);
    }
    return this.tx(() => {
      const existing = this.getHedge(rec.clientOrderId);
      const clearEvidence = checkStrcBooking(this, existing, rec, report);
      if (existing && existing.positionId !== rec.positionId) {
        throw new Error('Binance 对冲回报与原委托所属循环贷持仓不一致，须人工核对');
      }
      const prevFilled = existing ? existing.filledQty : '0';
      const prevFee = existing?.feeUsd ?? 0;
      const nextFilled = cmp(rec.filledQty, prevFilled) > 0 ? rec.filledQty : prevFilled;
      const nextFee = rec.feeUsd !== null && rec.feeUsd > prevFee ? rec.feeUsd : (existing?.feeUsd ?? rec.feeUsd);
      const nextAvg = cmp(rec.filledQty, prevFilled) < 0
        ? existing!.avgPrice
        : (rec.avgPrice ?? existing?.avgPrice ?? null);
      const saved: FlashLoopHedgeRecord = {
        ...rec,
        binanceAccountKey: rec.binanceAccountKey ?? existing?.binanceAccountKey ?? null,
        filledQty: nextFilled,
        avgPrice: nextAvg,
        feeUsd: nextFee,
        remoteId: rec.remoteId ?? existing?.remoteId ?? null,
      };
      if (existing && (existing.status === 'unknown' || existing.status === 'inflight')
        && rec.status !== 'unknown' && rec.status !== 'inflight' && cmp(rec.filledQty, prevFilled) < 0) {
        saved.status = 'unknown';
        saved.error = `交易所终态累计成交 ${rec.filledQty} 小于原单已确认的 ${prevFilled} STRC，继续核对原单`;
      }
      if (existing) {
        this.updateHedge(saved);
      } else {
        this.insertHedge(saved);
      }

      const deltaQty = sub(nextFilled, prevFilled);
      const deltaFee = Math.max(0, (nextFee ?? 0) - prevFee);
      if (cmp(deltaQty, '0') > 0) {
        if (!saved.avgPrice) {
          throw new Error('STRC 新增成交回报缺少成交均价，须人工核对');
        }
        const pos = this.getPosition(saved.positionId);
        if (pos) {
          const unwind = saved.role === 'unwind';
          const prior = units(unwind ? pos.unwoundHedgeQty : pos.hedgeQty);
          const priorAvg = unwind ? pos.unwindAvgPrice : pos.hedgeAvgPrice;
          if ((prior > 0n && !priorAvg) || units(prevFilled) > prior || (units(prevFilled) > 0n && !existing?.avgPrice)) {
            throw new Error('STRC 累计回报缺少先前成交账，须人工核对');
          }
          const total = prior + units(deltaQty);
          const orderValueDelta = units(nextFilled) * units(saved.avgPrice) - units(prevFilled) * units(existing?.avgPrice ?? '0');
          if (orderValueDelta <= 0n) {
            throw new Error('STRC 新增成交量与累计成交额冲突，须人工核对');
          }
          const average = fromUnits((prior * units(priorAvg ?? '0') + orderValueDelta + total / 2n) / total);
          this.updatePosition({
            ...pos,
            ...(unwind
              ? { unwoundHedgeQty: fromUnits(total), unwindAvgPrice: average }
              : { hedgeQty: fromUnits(total), hedgeAvgPrice: average }),
            hedgeFeeUsdc: Math.round((pos.hedgeFeeUsdc + deltaFee) * 10000) / 10000,
            updatedAt: now,
          });
        }
      }
      if (clearEvidence && saved.status !== 'unknown') this.setMeta(strcEvidenceKey(saved.clientOrderId), null);
      return { hedge: saved, deltaQty };
    });
  }

  listUnsettledHedges(): FlashLoopHedgeRecord[] {
    const rows = this.stmts.listUnsettledHedges.all() as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  listHedgesByPosition(positionId: string): FlashLoopHedgeRecord[] {
    const rows = this.stmts.listHedgesByPosition.all(positionId) as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  listRecentHedges(limit = 30): FlashLoopHedgeRecord[] {
    const rows = this.stmts.listRecentHedges.all(limit) as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  // ---- UnlockReceipt Tracking ----

  private mapUnlock(row: Record<string, unknown>): FlashLoopUnlockRecord {
    return {
      tokenId: String(row.token_id),
      vaultAddress: String(row.vault_address),
      apyShares: String(row.apy_shares),
      netApxAssets: String(row.net_apx_assets),
      feeInAssets: String(row.fee_in_assets),
      previewClaimAssets: String(row.preview_claim_assets),
      createdAt: Number(row.created_at),
      claimableAt: Number(row.claimable_at),
      isClaimable: Number(row.is_claimable) === 1,
      status: String(row.status) as FlashLoopUnlockStatus,
      claimTxHash: row.claim_tx_hash === null ? null : String(row.claim_tx_hash),
      updatedAt: Number(row.updated_at),
    };
  }

  upsertUnlock(rec: FlashLoopUnlockRecord): FlashLoopUnlockRecord {
    this.stmts.upsertUnlock.run(
      rec.tokenId,
      rec.vaultAddress.toLowerCase(),
      rec.apyShares,
      rec.netApxAssets,
      rec.feeInAssets,
      rec.previewClaimAssets,
      rec.createdAt,
      rec.claimableAt,
      rec.isClaimable ? 1 : 0,
      rec.status,
      rec.claimTxHash,
      rec.updatedAt,
    );
    return this.getUnlock(rec.tokenId) ?? rec;
  }

  getUnlock(tokenId: string): FlashLoopUnlockRecord | null {
    const row = this.stmts.getUnlock.get(tokenId) as Record<string, unknown> | undefined;
    return row ? this.mapUnlock(row) : null;
  }

  listUnlocks(): FlashLoopUnlockRecord[] {
    const rows = this.stmts.listUnlocks.all() as Record<string, unknown>[];
    return rows.map(r => this.mapUnlock(r));
  }

  // ---- Numbered Trade Commands (L204, isolated by (requestId, subject)) ----

  getCommand(requestId: string, subject: string): FlashLoopCommandRecord | null {
    const row = this.stmts.getCommand.get(requestId, subject) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      subject: String(row.subject),
      operation: String(row.operation),
      state: row.state === 'rejected' ? 'rejected' : 'accepted',
      rejectionCode: row.rejection_code === null ? null : row.rejection_code as TradeRequestRejectionCode,
      referenceKind: String(row.reference_kind),
      referenceId: String(row.reference_id),
      payloadHash: String(row.payload_hash),
      responseJson: String(row.response_json),
      acceptedAt: Number(row.accepted_at),
    };
  }

  saveCommand(rec: FlashLoopCommandRecord): void {
    this.stmts.saveCommand.run(
      rec.requestId, rec.subject, rec.operation, rec.state, rec.rejectionCode,
      rec.referenceKind, rec.referenceId, rec.payloadHash, rec.responseJson, rec.acceptedAt,
    );
  }

  // ---- Stats ----

  stats(walletAddress?: string | null, operatorAddress?: string | null): FlashLoopStats {
    const opens = this.stmts.countConfirmedOpens.get() as { cnt?: number } | undefined;
    const deloops = this.stmts.countConfirmedDeLoops.get() as { cnt?: number } | undefined;
    const pnl = this.stmts.sumRealizedPnl.get() as { total?: number } | undefined;
    return {
      totalOpens: Number(opens?.cnt ?? 0),
      totalDeLoops: Number(deloops?.cnt ?? 0),
      consecutiveReverts: this.countCanonicalConsecutiveReverts(walletAddress, operatorAddress),
      totalRealizedPnlUsdc: Math.round(Number(pnl?.total ?? 0) * 100) / 100,
    };
  }

  /** 纯只读排重键：供 analytics 外部套利剔除与 apyx-flash-loop 重叠的链上交易和 Binance 对冲委托（L205）。 */
  listAutomatedDedupKeys(): { txHashes: string[]; binanceOrderIds: string[] } {
    const txHashes = new Set<string>();
    const addHash = (raw: unknown) => {
      if (typeof raw === 'string' && raw.trim()) txHashes.add(raw.trim().toLowerCase());
    };
    for (const r of this.db.prepare('SELECT tx_hash, replacement_tx_hash FROM fl_txs').all() as Array<{ tx_hash?: unknown; replacement_tx_hash?: unknown }>) {
      addHash(r.tx_hash);
      addHash(r.replacement_tx_hash);
    }
    for (const r of this.db.prepare('SELECT open_tx_hash, close_tx_hash FROM fl_positions').all() as Array<{ open_tx_hash?: unknown; close_tx_hash?: unknown }>) {
      addHash(r.open_tx_hash);
      addHash(r.close_tx_hash);
    }
    for (const r of this.db.prepare('SELECT claim_tx_hash FROM fl_unlocks WHERE claim_tx_hash IS NOT NULL').all() as Array<{ claim_tx_hash?: unknown }>) {
      addHash(r.claim_tx_hash);
    }

    const binanceOrderIds = new Set<string>();
    for (const r of this.db.prepare('SELECT remote_id FROM fl_hedges WHERE remote_id IS NOT NULL').all() as Array<{ remote_id?: unknown }>) {
      if (typeof r.remote_id === 'string' && r.remote_id.trim()) binanceOrderIds.add(r.remote_id.trim());
    }
    return { txHashes: [...txHashes], binanceOrderIds: [...binanceOrderIds] };
  }
}
