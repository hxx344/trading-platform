// Apyx CoW Swap + Binance STRCUSDT 独立执行状态库 apyx-exec.sqlite（docs/apyx.md 第 6 节）。
// 强制 WAL + synchronous=FULL + foreign_keys=ON + BEGIN IMMEDIATE；任何建库或写入异常直接抛出（fail-closed），
// 绝不静默降级为内存缓冲，亦不触碰主库 executor-live.sqlite 或只读监控库 apyx.sqlite。
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PageCursor } from '../contracts.ts';
import { add, cmp, isZero, mul, sub } from '../decimal.ts';
import { scaleBigInt } from './abi.ts';
import { APYX_DECIMALS, APYX_EXEC_DB_FILE } from './contracts.ts';
import {
  DEFAULT_APYX_EXEC_CONFIG,
  validateApyxExecConfig,
  type ApyxApproveTxRecord,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxHedgeRecord,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ApyxWalletMode,
  type CowOrderStatus,
} from './exec-types.ts';

export const APYX_EXEC_SCHEMA_VERSION = 2;

export type ApyxCowOrderInsert = Omit<
  ApyxCowOrderRecord,
  'walletMode' | 'vaultAddress' | 'signingScheme' | 'operatorAddress' | 'vaultEpoch'
> & Partial<Pick<
  ApyxCowOrderRecord,
  'walletMode' | 'vaultAddress' | 'signingScheme' | 'operatorAddress' | 'vaultEpoch'
>>;

export type ApyxPositionInsert = Omit<
  ApyxPositionRecord,
  'walletMode' | 'vaultAddress' | 'tradingAddress'
> & Partial<Pick<
  ApyxPositionRecord,
  'walletMode' | 'vaultAddress' | 'tradingAddress'
>>;

export interface ApyxExecConfigState {
  config: ApyxExecConfig;
  revision: number;
  updatedAt: number;
}

export interface ClaimCowFillResult {
  order: ApyxCowOrderRecord;
  deltaApxRaw: bigint;
  deltaUsdcRaw: bigint;
  newlyFilled: boolean;
}

function weightedAvgDec(prevQty: string, prevAvg: string | null, addQty: string, addAvg: string): string {
  if (isZero(addQty)) return prevAvg ?? addAvg;
  if (isZero(prevQty) || !prevAvg) return addAvg;
  const total = add(prevQty, addQty);
  const sum = add(mul(prevQty, prevAvg), mul(addQty, addAvg));
  const val = Number(sum) / Number(total);
  return Number.isFinite(val) ? val.toFixed(4) : addAvg;
}

export class ApyxExecStore {
  readonly db: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 2000;
      `);
      this.migrate();
    } catch (error) {
      try { this.db.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  static openInDir(dir: string): ApyxExecStore {
    return new ApyxExecStore(join(dir, APYX_EXEC_DB_FILE));
  }

  private migrate(): void {
    const versionRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const version = versionRow?.user_version ?? 0;
    if (version > APYX_EXEC_SCHEMA_VERSION) {
      throw new Error(`apyx-exec.sqlite 结构版本 ${version} 高于当前程序支持版本 ${APYX_EXEC_SCHEMA_VERSION}`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS apyx_exec_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS apyx_exec_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS apyx_approve_txs (
        tx_hash TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        token TEXT NOT NULL,
        spender TEXT NOT NULL,
        amount_raw TEXT NOT NULL,
        nonce INTEGER NOT NULL,
        gas_limit TEXT NOT NULL,
        max_fee_per_gas TEXT NOT NULL,
        max_priority_fee_per_gas TEXT NOT NULL,
        worst_fee_wei TEXT NOT NULL,
        status TEXT NOT NULL,
        block_number INTEGER,
        block_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_approve_status ON apyx_approve_txs (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS apyx_cow_orders (
        order_uid TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        wallet_mode TEXT NOT NULL DEFAULT 'eoa',
        vault_address TEXT,
        signing_scheme TEXT NOT NULL DEFAULT 'eip712',
        operator_address TEXT,
        vault_epoch TEXT,
        side TEXT NOT NULL,
        tier_index INTEGER,
        position_id TEXT,
        owner TEXT NOT NULL,
        sell_token TEXT NOT NULL,
        buy_token TEXT NOT NULL,
        sell_amount_raw TEXT NOT NULL,
        buy_amount_raw TEXT NOT NULL,
        executed_sell_raw TEXT NOT NULL,
        executed_buy_raw TEXT NOT NULL,
        accounted_apx_raw TEXT NOT NULL,
        limit_price_usd REAL NOT NULL,
        anchor_cr_at_create REAL NOT NULL,
        discount_pct REAL,
        valid_to INTEGER NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cancel_requested_at INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_cow_status ON apyx_cow_orders (status, valid_to);
      CREATE INDEX IF NOT EXISTS idx_apyx_cow_pos ON apyx_cow_orders (position_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS apyx_positions (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        wallet_mode TEXT NOT NULL DEFAULT 'eoa',
        vault_address TEXT,
        trading_address TEXT,
        status TEXT NOT NULL,
        apx_qty_raw TEXT NOT NULL,
        apx_sold_raw TEXT NOT NULL,
        entry_usdc_raw TEXT NOT NULL,
        exit_usdc_raw TEXT NOT NULL,
        entry_avg_price_usd REAL NOT NULL,
        exit_avg_price_usd REAL,
        anchor_cr_at_entry REAL NOT NULL,
        hedge_ratio REAL NOT NULL,
        target_strc_qty TEXT NOT NULL,
        hedged_strc_qty TEXT NOT NULL,
        unwound_strc_qty TEXT NOT NULL,
        hedge_avg_price TEXT,
        unwind_avg_price TEXT,
        hedge_fee_usd REAL NOT NULL,
        realized_pnl_usd REAL,
        opened_at INTEGER NOT NULL,
        closed_at INTEGER,
        updated_at INTEGER NOT NULL,
        attention_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_pos_status ON apyx_positions (status, opened_at DESC);
      CREATE INDEX IF NOT EXISTS idx_apyx_pos_closed ON apyx_positions (closed_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS apyx_vault_txs (
        tx_hash TEXT PRIMARY KEY,
        vault_address TEXT NOT NULL,
        operator_address TEXT NOT NULL,
        kind TEXT NOT NULL,
        order_uids_json TEXT NOT NULL,
        nonce INTEGER NOT NULL,
        gas_limit TEXT NOT NULL,
        max_fee_per_gas TEXT NOT NULL,
        max_priority_fee_per_gas TEXT NOT NULL,
        worst_fee_wei TEXT NOT NULL,
        status TEXT NOT NULL,
        block_number INTEGER,
        block_hash TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_vault_tx_status ON apyx_vault_txs (status, created_at DESC);

      CREATE TABLE IF NOT EXISTS apyx_hedges (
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
      CREATE INDEX IF NOT EXISTS idx_apyx_hedges_pos ON apyx_hedges (position_id, sent_at ASC);
      CREATE INDEX IF NOT EXISTS idx_apyx_hedges_status ON apyx_hedges (status, sent_at ASC);

      CREATE TABLE IF NOT EXISTS apyx_commands (
        request_id TEXT PRIMARY KEY,
        subject TEXT NOT NULL,
        operation TEXT NOT NULL,
        state TEXT NOT NULL,
        rejection_code TEXT,
        reference_kind TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        accepted_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_commands_at ON apyx_commands (accepted_at DESC);
    `);

    // 幂等兼容 v1 -> v2 列迁移（旧库数据与已平仓/在途单零丢失）
    this.ensureColumn('apyx_cow_orders', 'wallet_mode', "TEXT NOT NULL DEFAULT 'eoa'");
    this.ensureColumn('apyx_cow_orders', 'vault_address', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'signing_scheme', "TEXT NOT NULL DEFAULT 'eip712'");
    this.ensureColumn('apyx_cow_orders', 'operator_address', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'vault_epoch', 'TEXT');
    this.ensureColumn('apyx_positions', 'wallet_mode', "TEXT NOT NULL DEFAULT 'eoa'");
    this.ensureColumn('apyx_positions', 'vault_address', 'TEXT');
    this.ensureColumn('apyx_positions', 'trading_address', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_apyx_cow_owner_status ON apyx_cow_orders (owner, status, valid_to);');

    if (version < APYX_EXEC_SCHEMA_VERSION) {
      this.db.exec(`PRAGMA user_version = ${APYX_EXEC_SCHEMA_VERSION};`);
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some(c => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    } finally {
      this.txDepth = 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }

  // ---- Config & Meta ----

  loadConfig(now = Date.now): ApyxExecConfigState {
    const row = this.db.prepare('SELECT config_json, revision, updated_at FROM apyx_exec_config WHERE id = 1').get() as {
      config_json: string;
      revision: number;
      updated_at: number;
    } | undefined;
    if (!row) {
      const at = now();
      this.db.prepare(
        'INSERT INTO apyx_exec_config (id, config_json, revision, updated_at) VALUES (1, ?, 1, ?)',
      ).run(JSON.stringify(DEFAULT_APYX_EXEC_CONFIG), at);
      return { config: structuredClone(DEFAULT_APYX_EXEC_CONFIG), revision: 1, updatedAt: at };
    }
    const parsed = validateApyxExecConfig(JSON.parse(row.config_json));
    return { config: parsed, revision: row.revision, updatedAt: row.updated_at };
  }

  saveConfig(config: ApyxExecConfig, expectedRevision: number, updatedAt: number): ApyxExecConfigState {
    return this.tx(() => {
      const cur = this.loadConfig(() => updatedAt);
      if (cur.revision !== expectedRevision) {
        throw new Error(`revision_mismatch:${cur.revision}`);
      }
      const nextRev = cur.revision + 1;
      this.db.prepare(
        'UPDATE apyx_exec_config SET config_json = ?, revision = ?, updated_at = ? WHERE id = 1',
      ).run(JSON.stringify(config), nextRev, updatedAt);
      return { config, revision: nextRev, updatedAt };
    });
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM apyx_exec_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM apyx_exec_meta WHERE key = ?').run(key);
    } else {
      this.db.prepare(
        'INSERT INTO apyx_exec_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(key, value);
    }
  }

  // ---- Approve Txs ----

  private mapApprove(r: Record<string, unknown>): ApyxApproveTxRecord {
    return {
      txHash: String(r.tx_hash),
      owner: String(r.owner),
      token: r.token as ApyxApproveTxRecord['token'],
      spender: String(r.spender),
      amountRaw: String(r.amount_raw),
      nonce: Number(r.nonce),
      gasLimit: String(r.gas_limit),
      maxFeePerGas: String(r.max_fee_per_gas),
      maxPriorityFeePerGas: String(r.max_priority_fee_per_gas),
      worstFeeWei: String(r.worst_fee_wei),
      status: r.status as ApyxApproveTxRecord['status'],
      blockNumber: r.block_number === null ? null : Number(r.block_number),
      blockHash: r.block_hash === null ? null : String(r.block_hash),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      error: r.error === null ? null : String(r.error),
    };
  }

  insertApproveTx(rec: ApyxApproveTxRecord): void {
    this.db.prepare(`
      INSERT INTO apyx_approve_txs (
        tx_hash, owner, token, spender, amount_raw, nonce, gas_limit, max_fee_per_gas, max_priority_fee_per_gas,
        worst_fee_wei, status, block_number, block_hash, created_at, updated_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.txHash, rec.owner, rec.token, rec.spender, rec.amountRaw, rec.nonce, rec.gasLimit,
      rec.maxFeePerGas, rec.maxPriorityFeePerGas, rec.worstFeeWei, rec.status, rec.blockNumber,
      rec.blockHash, rec.createdAt, rec.updatedAt, rec.error,
    );
  }

  updateApproveTx(rec: ApyxApproveTxRecord): void {
    this.db.prepare(`
      UPDATE apyx_approve_txs
      SET status = ?, block_number = ?, block_hash = ?, updated_at = ?, error = ?
      WHERE tx_hash = ?
    `).run(rec.status, rec.blockNumber, rec.blockHash, rec.updatedAt, rec.error, rec.txHash);
  }

  listPendingApproveTxs(owner?: string): ApyxApproveTxRecord[] {
    const sql = owner
      ? `SELECT * FROM apyx_approve_txs WHERE owner = ? AND status IN ('prepared', 'sent') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_approve_txs WHERE status IN ('prepared', 'sent') ORDER BY created_at ASC`;
    const rows = (owner ? this.db.prepare(sql).all(owner.toLowerCase()) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapApprove(r));
  }

  listRecentApproveTxs(limit = 15): ApyxApproveTxRecord[] {
    const rows = this.db.prepare('SELECT * FROM apyx_approve_txs ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map(r => this.mapApprove(r));
  }

  // ---- Vault Operator Txs ----

  private mapVaultTx(r: Record<string, unknown>): ApyxVaultTxRecord {
    let orderUids: string[] = [];
    try {
      const parsed = JSON.parse(String(r.order_uids_json ?? '[]'));
      if (Array.isArray(parsed)) orderUids = parsed.map(x => String(x).toLowerCase());
    } catch { orderUids = []; }
    return {
      txHash: String(r.tx_hash),
      vaultAddress: String(r.vault_address),
      operatorAddress: String(r.operator_address),
      kind: r.kind as ApyxVaultTxRecord['kind'],
      orderUids,
      nonce: Number(r.nonce),
      gasLimit: String(r.gas_limit),
      maxFeePerGas: String(r.max_fee_per_gas),
      maxPriorityFeePerGas: String(r.max_priority_fee_per_gas),
      worstFeeWei: String(r.worst_fee_wei),
      status: r.status as ApyxVaultTxRecord['status'],
      blockNumber: r.block_number === null ? null : Number(r.block_number),
      blockHash: r.block_hash === null ? null : String(r.block_hash),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      error: r.error === null ? null : String(r.error),
    };
  }

  insertVaultTx(rec: ApyxVaultTxRecord): void {
    this.db.prepare(`
      INSERT INTO apyx_vault_txs (
        tx_hash, vault_address, operator_address, kind, order_uids_json, nonce, gas_limit,
        max_fee_per_gas, max_priority_fee_per_gas, worst_fee_wei, status, block_number, block_hash,
        created_at, updated_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.txHash, rec.vaultAddress, rec.operatorAddress, rec.kind, JSON.stringify(rec.orderUids),
      rec.nonce, rec.gasLimit, rec.maxFeePerGas, rec.maxPriorityFeePerGas, rec.worstFeeWei,
      rec.status, rec.blockNumber, rec.blockHash, rec.createdAt, rec.updatedAt, rec.error,
    );
  }

  updateVaultTx(rec: ApyxVaultTxRecord): void {
    this.db.prepare(`
      UPDATE apyx_vault_txs
      SET status = ?, block_number = ?, block_hash = ?, updated_at = ?, error = ?
      WHERE tx_hash = ?
    `).run(rec.status, rec.blockNumber, rec.blockHash, rec.updatedAt, rec.error, rec.txHash);
  }

  listPendingVaultTxs(vaultAddress?: string): ApyxVaultTxRecord[] {
    const sql = vaultAddress
      ? `SELECT * FROM apyx_vault_txs WHERE vault_address = ? AND status IN ('prepared', 'sent') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_vault_txs WHERE status IN ('prepared', 'sent') ORDER BY created_at ASC`;
    const rows = (vaultAddress ? this.db.prepare(sql).all(vaultAddress.toLowerCase()) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapVaultTx(r));
  }

  listRecentVaultTxs(limit = 15, vaultAddress?: string): ApyxVaultTxRecord[] {
    const sql = vaultAddress
      ? 'SELECT * FROM apyx_vault_txs WHERE vault_address = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM apyx_vault_txs ORDER BY created_at DESC LIMIT ?';
    const rows = (vaultAddress ? this.db.prepare(sql).all(vaultAddress.toLowerCase(), limit) : this.db.prepare(sql).all(limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapVaultTx(r));
  }

  // ---- CoW Orders ----

  private mapCowOrder(r: Record<string, unknown>): ApyxCowOrderRecord {
    return {
      orderUid: String(r.order_uid),
      mode: r.mode as ApyxExecMode,
      walletMode: (r.wallet_mode === 'vault' ? 'vault' : 'eoa') as ApyxWalletMode,
      vaultAddress: r.vault_address === null || r.vault_address === undefined ? null : String(r.vault_address),
      signingScheme: r.signing_scheme === 'eip1271' ? 'eip1271' : 'eip712',
      operatorAddress: r.operator_address === null || r.operator_address === undefined ? null : String(r.operator_address),
      vaultEpoch: r.vault_epoch === null || r.vault_epoch === undefined ? null : String(r.vault_epoch),
      side: r.side as ApyxCowOrderRecord['side'],
      tierIndex: r.tier_index === null ? null : Number(r.tier_index),
      positionId: r.position_id === null ? null : String(r.position_id),
      owner: String(r.owner),
      sellToken: String(r.sell_token),
      buyToken: String(r.buy_token),
      sellAmountRaw: String(r.sell_amount_raw),
      buyAmountRaw: String(r.buy_amount_raw),
      executedSellRaw: String(r.executed_sell_raw),
      executedBuyRaw: String(r.executed_buy_raw),
      accountedApxRaw: String(r.accounted_apx_raw),
      limitPriceUsd: Number(r.limit_price_usd),
      anchorCrAtCreate: Number(r.anchor_cr_at_create),
      discountPct: r.discount_pct === null ? null : Number(r.discount_pct),
      validTo: Number(r.valid_to),
      status: r.status as CowOrderStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      cancelRequestedAt: r.cancel_requested_at === null ? null : Number(r.cancel_requested_at),
      error: r.error === null ? null : String(r.error),
    };
  }

  insertCowOrder(rec: ApyxCowOrderInsert): void {
    const walletMode: ApyxWalletMode = rec.walletMode ?? 'eoa';
    const vaultAddress = rec.vaultAddress ?? null;
    const signingScheme = rec.signingScheme ?? (walletMode === 'vault' ? 'eip1271' : 'eip712');
    const operatorAddress = rec.operatorAddress ?? null;
    const vaultEpoch = rec.vaultEpoch ?? null;
    this.db.prepare(`
      INSERT INTO apyx_cow_orders (
        order_uid, mode, wallet_mode, vault_address, signing_scheme, operator_address, vault_epoch,
        side, tier_index, position_id, owner, sell_token, buy_token,
        sell_amount_raw, buy_amount_raw, executed_sell_raw, executed_buy_raw, accounted_apx_raw,
        limit_price_usd, anchor_cr_at_create, discount_pct, valid_to, status, created_at, updated_at, cancel_requested_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.orderUid, rec.mode, walletMode, vaultAddress, signingScheme, operatorAddress, vaultEpoch,
      rec.side, rec.tierIndex, rec.positionId, rec.owner, rec.sellToken, rec.buyToken,
      rec.sellAmountRaw, rec.buyAmountRaw, rec.executedSellRaw, rec.executedBuyRaw, rec.accountedApxRaw,
      rec.limitPriceUsd, rec.anchorCrAtCreate, rec.discountPct, rec.validTo, rec.status, rec.createdAt, rec.updatedAt,
      rec.cancelRequestedAt, rec.error,
    );
  }

  updateCowOrder(rec: ApyxCowOrderRecord): void {
    this.db.prepare(`
      UPDATE apyx_cow_orders
      SET status = ?, executed_sell_raw = ?, executed_buy_raw = ?, accounted_apx_raw = ?,
          position_id = ?, updated_at = ?, cancel_requested_at = ?, error = ?
      WHERE order_uid = ?
    `).run(
      rec.status, rec.executedSellRaw, rec.executedBuyRaw, rec.accountedApxRaw,
      rec.positionId, rec.updatedAt, rec.cancelRequestedAt, rec.error, rec.orderUid,
    );
  }

  getCowOrder(orderUid: string): ApyxCowOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_cow_orders WHERE order_uid = ?').get(orderUid.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapCowOrder(row) : null;
  }

  listTrackingCowOrders(mode?: ApyxExecMode): ApyxCowOrderRecord[] {
    const sql = mode
      ? `SELECT * FROM apyx_cow_orders WHERE mode = ? AND status IN ('prepared', 'open', 'canceling', 'unknown') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_cow_orders WHERE status IN ('prepared', 'open', 'canceling', 'unknown') ORDER BY created_at ASC`;
    const rows = (mode ? this.db.prepare(sql).all(mode) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapCowOrder(r));
  }

  listRecentCowOrders(limit = 50, mode?: ApyxExecMode): ApyxCowOrderRecord[] {
    const sql = mode
      ? 'SELECT * FROM apyx_cow_orders WHERE mode = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM apyx_cow_orders ORDER BY created_at DESC LIMIT ?';
    const rows = (mode ? this.db.prepare(sql).all(mode, limit) : this.db.prepare(sql).all(limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapCowOrder(r));
  }

  /**
   * 事务级 CoW 成交增量原子认领（防重复记账 / 防乱序回退）：
   * - buy_apx：按 executedBuyRaw（apxUSD）增量为准，同时单调推进 executedSellRaw（USDC）；
   * - sell_apx：按 executedSellRaw（apxUSD）增量为准，同时单调推进 executedBuyRaw（USDC）。
   */
  claimCowFillDelta(params: {
    orderUid: string;
    executedSellRaw: string;
    executedBuyRaw: string;
    nextStatus: CowOrderStatus;
    updatedAt: number;
    error?: string | null;
  }): ClaimCowFillResult | null {
    return this.tx(() => {
      const existing = this.getCowOrder(params.orderUid);
      if (!existing) return null;
      const prevSell = BigInt(existing.executedSellRaw);
      const prevBuy = BigInt(existing.executedBuyRaw);
      const prevAccounted = BigInt(existing.accountedApxRaw);
      const repSell = BigInt(params.executedSellRaw);
      const repBuy = BigInt(params.executedBuyRaw);
      // 严禁成交量回退
      const nextSell = repSell > prevSell ? repSell : prevSell;
      const nextBuy = repBuy > prevBuy ? repBuy : prevBuy;

      const totalApx = existing.side === 'buy_apx' ? nextBuy : nextSell;
      const deltaApxRaw = totalApx > prevAccounted ? totalApx - prevAccounted : 0n;
      const deltaUsdcRaw = existing.side === 'buy_apx'
        ? (nextSell > prevSell ? nextSell - prevSell : 0n)
        : (nextBuy > prevBuy ? nextBuy - prevBuy : 0n);

      const nextAccounted = prevAccounted + deltaApxRaw;
      const updated: ApyxCowOrderRecord = {
        ...existing,
        executedSellRaw: nextSell.toString(),
        executedBuyRaw: nextBuy.toString(),
        accountedApxRaw: nextAccounted.toString(),
        status: params.nextStatus,
        updatedAt: params.updatedAt,
        error: params.error !== undefined ? params.error : existing.error,
      };
      this.updateCowOrder(updated);
      return {
        order: updated,
        deltaApxRaw,
        deltaUsdcRaw,
        newlyFilled: deltaApxRaw > 0n,
      };
    });
  }

  /**
   * 单事务原子认领买单成交并建仓（防 claimCowFillDelta 与 insertPosition 间崩溃导致实盘成交无仓位、永不对冲）。
   */
  claimBuyFillAndOpenPosition(params: {
    orderUid: string;
    executedSellRaw: string;
    executedBuyRaw: string;
    nextStatus: CowOrderStatus;
    updatedAt: number;
    positionId: string;
    hedgeRatio: number;
    error?: string | null;
  }): (ClaimCowFillResult & { position: ApyxPositionRecord | null }) | null {
    return this.tx(() => {
      const claim = this.claimCowFillDelta({
        orderUid: params.orderUid,
        executedSellRaw: params.executedSellRaw,
        executedBuyRaw: params.executedBuyRaw,
        nextStatus: params.nextStatus,
        updatedAt: params.updatedAt,
        error: params.error,
      });
      if (!claim) return null;
      if (!claim.newlyFilled) {
        const existingPos = claim.order.positionId ? this.getPosition(claim.order.positionId) : null;
        return { ...claim, position: existingPos };
      }

      if (claim.order.positionId) {
        const existingPos = this.getPosition(claim.order.positionId);
        if (existingPos) {
          const nextApx = BigInt(existingPos.apxQtyRaw) + claim.deltaApxRaw;
          const nextUsdc = BigInt(existingPos.entryUsdcRaw) + claim.deltaUsdcRaw;
          const apxNum = scaleBigInt(nextApx, APYX_DECIMALS.apxUsd, 6);
          const usdcNum = scaleBigInt(nextUsdc, APYX_DECIMALS.usdc, 6);
          const avgPrice = apxNum > 0 ? Math.round((usdcNum / apxNum) * 1e6) / 1e6 : existingPos.entryAvgPriceUsd;
          const updatedPos: ApyxPositionRecord = {
            ...existingPos,
            status: existingPos.status === 'closed' ? 'attention' : 'hedging',
            apxQtyRaw: nextApx.toString(),
            entryUsdcRaw: nextUsdc.toString(),
            entryAvgPriceUsd: avgPrice,
            updatedAt: params.updatedAt,
          };
          this.updatePosition(updatedPos);
          return { ...claim, position: updatedPos };
        }
      }

      const apxNum = scaleBigInt(claim.deltaApxRaw, APYX_DECIMALS.apxUsd, 6);
      const usdcNum = scaleBigInt(claim.deltaUsdcRaw, APYX_DECIMALS.usdc, 6);
      const avgPrice = apxNum > 0 ? Math.round((usdcNum / apxNum) * 1e6) / 1e6 : claim.order.limitPriceUsd;
      const pos: ApyxPositionRecord = {
        id: params.positionId,
        mode: claim.order.mode,
        walletMode: claim.order.walletMode,
        vaultAddress: claim.order.vaultAddress,
        tradingAddress: claim.order.owner,
        status: 'hedging',
        apxQtyRaw: claim.deltaApxRaw.toString(),
        apxSoldRaw: '0',
        entryUsdcRaw: claim.deltaUsdcRaw.toString(),
        exitUsdcRaw: '0',
        entryAvgPriceUsd: avgPrice,
        exitAvgPriceUsd: null,
        anchorCrAtEntry: claim.order.anchorCrAtCreate,
        hedgeRatio: params.hedgeRatio,
        targetStrcQty: '0',
        hedgedStrcQty: '0',
        unwoundStrcQty: '0',
        hedgeAvgPrice: null,
        unwindAvgPrice: null,
        hedgeFeeUsd: 0,
        realizedPnlUsd: null,
        openedAt: params.updatedAt,
        closedAt: null,
        updatedAt: params.updatedAt,
        attentionReason: null,
      };
      this.insertPosition(pos);
      const linkedOrder: ApyxCowOrderRecord = { ...claim.order, positionId: pos.id, updatedAt: params.updatedAt };
      this.updateCowOrder(linkedOrder);
      return { ...claim, order: linkedOrder, position: pos };
    });
  }

  /**
   * 单事务原子认领卖单成交并累计持仓已卖量与回笼 USDC。
   */
  claimSellFillAndRecordExit(params: {
    orderUid: string;
    executedSellRaw: string;
    executedBuyRaw: string;
    nextStatus: CowOrderStatus;
    updatedAt: number;
    error?: string | null;
  }): (ClaimCowFillResult & { position: ApyxPositionRecord | null }) | null {
    return this.tx(() => {
      const claim = this.claimCowFillDelta({
        orderUid: params.orderUid,
        executedSellRaw: params.executedSellRaw,
        executedBuyRaw: params.executedBuyRaw,
        nextStatus: params.nextStatus,
        updatedAt: params.updatedAt,
        error: params.error,
      });
      if (!claim) return null;
      const pos = claim.order.positionId ? this.getPosition(claim.order.positionId) : null;
      if (!claim.newlyFilled || !pos || pos.status === 'closed') {
        return { ...claim, position: pos };
      }

      const totalSoldApx = BigInt(pos.apxSoldRaw) + claim.deltaApxRaw;
      const totalExitUsdc = BigInt(pos.exitUsdcRaw) + claim.deltaUsdcRaw;
      const soldNum = scaleBigInt(totalSoldApx, APYX_DECIMALS.apxUsd, 6);
      const exitUsdcNum = scaleBigInt(totalExitUsdc, APYX_DECIMALS.usdc, 6);
      const exitAvg = soldNum > 0 ? Math.round((exitUsdcNum / soldNum) * 1e6) / 1e6 : claim.order.limitPriceUsd;
      const updatedPos: ApyxPositionRecord = {
        ...pos,
        apxSoldRaw: totalSoldApx.toString(),
        exitUsdcRaw: totalExitUsdc.toString(),
        exitAvgPriceUsd: exitAvg,
        updatedAt: params.updatedAt,
      };
      this.updatePosition(updatedPos);
      return { ...claim, position: updatedPos };
    });
  }

  /**
   * 链上 GPv2Settlement.filledAmount 发现晚成交但 CoW API 未给明细时，单事务标订单 filled 并落盘/升级 attention 持仓，
   * 保证人工核对归档前无法误重启实盘。
   */
  recordOnchainLateFillAttention(params: {
    orderUid: string;
    filledAmountRaw: bigint;
    executedSellRaw?: bigint;
    executedBuyRaw?: bigint;
    positionId: string;
    hedgeRatio: number;
    reason: string;
    now: number;
  }): ApyxPositionRecord | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order) return null;

      const sellTarget = BigInt(order.sellAmountRaw);
      const buyTarget = BigInt(order.buyAmountRaw);
      const prevSell = BigInt(order.executedSellRaw);
      const prevBuy = BigInt(order.executedBuyRaw);
      const candidateSell = params.executedSellRaw !== undefined && params.executedSellRaw > 0n
        ? params.executedSellRaw
        : (params.filledAmountRaw > 0n ? params.filledAmountRaw : sellTarget);
      const effectiveSell = candidateSell > prevSell ? candidateSell : prevSell;

      const inferredBuy = effectiveSell > 0n && sellTarget > 0n
        ? (effectiveSell >= sellTarget ? buyTarget : (effectiveSell * buyTarget) / sellTarget)
        : buyTarget;
      const candidateBuy = params.executedBuyRaw !== undefined && params.executedBuyRaw > 0n
        ? params.executedBuyRaw
        : inferredBuy;
      const effectiveBuy = candidateBuy > prevBuy ? candidateBuy : prevBuy;

      const prevAccounted = BigInt(order.accountedApxRaw);
      const nextApxAccounted = order.side === 'buy_apx' ? effectiveBuy : effectiveSell;
      const effectiveAccountedApx = nextApxAccounted > prevAccounted ? nextApxAccounted : prevAccounted;

      const nextExecFields = {
        executedSellRaw: effectiveSell.toString(),
        executedBuyRaw: effectiveBuy.toString(),
        accountedApxRaw: effectiveAccountedApx.toString(),
      };

      let pos = order.positionId ? this.getPosition(order.positionId) : null;
      if (pos) {
        if (pos.status !== 'closed') {
          pos = {
            ...pos,
            status: 'attention',
            attentionReason: params.reason,
            updatedAt: params.now,
          };
          this.updatePosition(pos);
        }
        this.updateCowOrder({
          ...order,
          ...nextExecFields,
          status: 'filled',
          updatedAt: params.now,
          error: params.reason,
        });
        return pos;
      }

      if (order.side === 'buy_apx') {
        const apxNum = scaleBigInt(effectiveBuy, APYX_DECIMALS.apxUsd, 6);
        const usdcNum = scaleBigInt(effectiveSell, APYX_DECIMALS.usdc, 6);
        const entryAvgPriceUsd = apxNum > 0 ? Math.round((usdcNum / apxNum) * 1e6) / 1e6 : order.limitPriceUsd;
        pos = {
          id: params.positionId,
          mode: order.mode,
          walletMode: order.walletMode,
          vaultAddress: order.vaultAddress,
          tradingAddress: order.owner,
          status: 'attention',
          apxQtyRaw: effectiveBuy.toString(),
          apxSoldRaw: '0',
          entryUsdcRaw: effectiveSell.toString(),
          exitUsdcRaw: '0',
          entryAvgPriceUsd,
          exitAvgPriceUsd: null,
          anchorCrAtEntry: order.anchorCrAtCreate,
          hedgeRatio: params.hedgeRatio,
          targetStrcQty: '0',
          hedgedStrcQty: '0',
          unwoundStrcQty: '0',
          hedgeAvgPrice: null,
          unwindAvgPrice: null,
          hedgeFeeUsd: 0,
          realizedPnlUsd: null,
          openedAt: params.now,
          closedAt: null,
          updatedAt: params.now,
          attentionReason: params.reason,
        };
        this.insertPosition(pos);
        this.updateCowOrder({
          ...order,
          ...nextExecFields,
          status: 'filled',
          positionId: pos.id,
          updatedAt: params.now,
          error: params.reason,
        });
        return pos;
      }

      const soldNum = scaleBigInt(effectiveSell, APYX_DECIMALS.apxUsd, 6);
      const exitUsdcNum = scaleBigInt(effectiveBuy, APYX_DECIMALS.usdc, 6);
      const exitAvgPriceUsd = soldNum > 0 ? Math.round((exitUsdcNum / soldNum) * 1e6) / 1e6 : order.limitPriceUsd;
      pos = {
        id: params.positionId,
        mode: order.mode,
        walletMode: order.walletMode,
        vaultAddress: order.vaultAddress,
        tradingAddress: order.owner,
        status: 'attention',
        apxQtyRaw: effectiveSell.toString(),
        apxSoldRaw: effectiveSell.toString(),
        entryUsdcRaw: '0',
        exitUsdcRaw: effectiveBuy.toString(),
        entryAvgPriceUsd: order.limitPriceUsd,
        exitAvgPriceUsd,
        anchorCrAtEntry: order.anchorCrAtCreate,
        hedgeRatio: params.hedgeRatio,
        targetStrcQty: '0',
        hedgedStrcQty: '0',
        unwoundStrcQty: '0',
        hedgeAvgPrice: null,
        unwindAvgPrice: null,
        hedgeFeeUsd: 0,
        realizedPnlUsd: null,
        openedAt: params.now,
        closedAt: null,
        updatedAt: params.now,
        attentionReason: params.reason,
      };
      this.insertPosition(pos);
      this.updateCowOrder({
        ...order,
        ...nextExecFields,
        status: 'filled',
        positionId: pos.id,
        updatedAt: params.now,
        error: params.reason,
      });
      return pos;
    });
  }

  // ---- Positions ----

  private mapPosition(r: Record<string, unknown>): ApyxPositionRecord {
    return {
      id: String(r.id),
      mode: r.mode as ApyxExecMode,
      walletMode: (r.wallet_mode === 'vault' ? 'vault' : 'eoa') as ApyxWalletMode,
      vaultAddress: r.vault_address === null || r.vault_address === undefined ? null : String(r.vault_address),
      tradingAddress: r.trading_address === null || r.trading_address === undefined ? null : String(r.trading_address),
      status: r.status as ApyxPositionRecord['status'],
      apxQtyRaw: String(r.apx_qty_raw),
      apxSoldRaw: String(r.apx_sold_raw),
      entryUsdcRaw: String(r.entry_usdc_raw),
      exitUsdcRaw: String(r.exit_usdc_raw),
      entryAvgPriceUsd: Number(r.entry_avg_price_usd),
      exitAvgPriceUsd: r.exit_avg_price_usd === null ? null : Number(r.exit_avg_price_usd),
      anchorCrAtEntry: Number(r.anchor_cr_at_entry),
      hedgeRatio: Number(r.hedge_ratio),
      targetStrcQty: String(r.target_strc_qty),
      hedgedStrcQty: String(r.hedged_strc_qty),
      unwoundStrcQty: String(r.unwound_strc_qty),
      hedgeAvgPrice: r.hedge_avg_price === null ? null : String(r.hedge_avg_price),
      unwindAvgPrice: r.unwind_avg_price === null ? null : String(r.unwind_avg_price),
      hedgeFeeUsd: Number(r.hedge_fee_usd),
      realizedPnlUsd: r.realized_pnl_usd === null ? null : Number(r.realized_pnl_usd),
      openedAt: Number(r.opened_at),
      closedAt: r.closed_at === null ? null : Number(r.closed_at),
      updatedAt: Number(r.updated_at),
      attentionReason: r.attention_reason === null ? null : String(r.attention_reason),
    };
  }

  insertPosition(pos: ApyxPositionInsert): void {
    const walletMode: ApyxWalletMode = pos.walletMode ?? 'eoa';
    const vaultAddress = pos.vaultAddress ?? null;
    const tradingAddress = pos.tradingAddress ?? null;
    this.db.prepare(`
      INSERT INTO apyx_positions (
        id, mode, wallet_mode, vault_address, trading_address, status, apx_qty_raw, apx_sold_raw, entry_usdc_raw, exit_usdc_raw,
        entry_avg_price_usd, exit_avg_price_usd, anchor_cr_at_entry, hedge_ratio,
        target_strc_qty, hedged_strc_qty, unwound_strc_qty, hedge_avg_price, unwind_avg_price,
        hedge_fee_usd, realized_pnl_usd, opened_at, closed_at, updated_at, attention_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      pos.id, pos.mode, walletMode, vaultAddress, tradingAddress, pos.status, pos.apxQtyRaw, pos.apxSoldRaw, pos.entryUsdcRaw, pos.exitUsdcRaw,
      pos.entryAvgPriceUsd, pos.exitAvgPriceUsd, pos.anchorCrAtEntry, pos.hedgeRatio,
      pos.targetStrcQty, pos.hedgedStrcQty, pos.unwoundStrcQty, pos.hedgeAvgPrice, pos.unwindAvgPrice,
      pos.hedgeFeeUsd, pos.realizedPnlUsd, pos.openedAt, pos.closedAt, pos.updatedAt, pos.attentionReason,
    );
  }

  updatePosition(pos: ApyxPositionRecord): void {
    this.db.prepare(`
      UPDATE apyx_positions
      SET status = ?, apx_qty_raw = ?, apx_sold_raw = ?, entry_usdc_raw = ?, exit_usdc_raw = ?,
          entry_avg_price_usd = ?, exit_avg_price_usd = ?, target_strc_qty = ?, hedged_strc_qty = ?,
          unwound_strc_qty = ?, hedge_avg_price = ?, unwind_avg_price = ?, hedge_fee_usd = ?,
          realized_pnl_usd = ?, closed_at = ?, updated_at = ?, attention_reason = ?
      WHERE id = ?
    `).run(
      pos.status, pos.apxQtyRaw, pos.apxSoldRaw, pos.entryUsdcRaw, pos.exitUsdcRaw,
      pos.entryAvgPriceUsd, pos.exitAvgPriceUsd, pos.targetStrcQty, pos.hedgedStrcQty,
      pos.unwoundStrcQty, pos.hedgeAvgPrice, pos.unwindAvgPrice, pos.hedgeFeeUsd,
      pos.realizedPnlUsd, pos.closedAt, pos.updatedAt, pos.attentionReason, pos.id,
    );
  }

  getPosition(id: string): ApyxPositionRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_positions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapPosition(row) : null;
  }

  listActivePositions(mode?: ApyxExecMode): ApyxPositionRecord[] {
    const sql = mode
      ? `SELECT * FROM apyx_positions WHERE mode = ? AND status != 'closed' ORDER BY opened_at DESC`
      : `SELECT * FROM apyx_positions WHERE status != 'closed' ORDER BY opened_at DESC`;
    const rows = (mode ? this.db.prepare(sql).all(mode) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapPosition(r));
  }

  /** 复合游标分页（closed_at DESC, id DESC），杜绝同毫秒遗漏或重复。 */
  listClosedPositions(options: { before: PageCursor | null; limit: number; mode: ApyxExecMode | 'all' }): {
    items: ApyxPositionRecord[];
    nextCursor: PageCursor | null;
  } {
    const { before, limit, mode } = options;
    const where: string[] = ["status = 'closed'", 'closed_at IS NOT NULL'];
    const args: (string | number)[] = [];
    if (mode !== 'all') {
      where.push('mode = ?');
      args.push(mode);
    }
    if (before) {
      where.push('(closed_at < ? OR (closed_at = ? AND id < ?))');
      args.push(before.at, before.at, before.id);
    }
    args.push(limit + 1);
    const rows = this.db.prepare(
      `SELECT * FROM apyx_positions WHERE ${where.join(' AND ')} ORDER BY closed_at DESC, id DESC LIMIT ?`,
    ).all(...args) as Record<string, unknown>[];
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map(r => this.mapPosition(r));
    const last = items.length > 0 ? items[items.length - 1]! : null;
    return {
      items,
      nextCursor: hasMore && last && last.closedAt !== null ? { at: last.closedAt, id: last.id } : null,
    };
  }

  sumTodayRealizedPnl(utcDayStartMs: number, mode: ApyxExecMode): number {
    const row = this.db.prepare(
      `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS total FROM apyx_positions WHERE mode = ? AND status = 'closed' AND closed_at >= ?`,
    ).get(mode, utcDayStartMs) as { total?: number } | undefined;
    return typeof row?.total === 'number' && Number.isFinite(row.total) ? row.total : 0;
  }

  // ---- Hedges ----

  private mapHedge(r: Record<string, unknown>): ApyxHedgeRecord {
    return {
      clientOrderId: String(r.client_order_id),
      positionId: String(r.position_id),
      mode: r.mode as ApyxExecMode,
      role: r.role as ApyxHedgeRecord['role'],
      attempt: Number(r.attempt),
      symbol: String(r.symbol),
      side: r.side as ApyxHedgeRecord['side'],
      positionSide: 'short',
      reduceOnly: Number(r.reduce_only) === 1,
      orderType: r.order_type as ApyxHedgeRecord['orderType'],
      limitPrice: r.limit_price === null ? null : String(r.limit_price),
      qty: String(r.qty),
      filledQty: String(r.filled_qty),
      avgPrice: r.avg_price === null ? null : String(r.avg_price),
      feeUsd: r.fee_usd === null ? null : Number(r.fee_usd),
      status: r.status as ApyxHedgeRecord['status'],
      remoteId: r.remote_id === null ? null : String(r.remote_id),
      sentAt: Number(r.sent_at),
      ackAt: r.ack_at === null ? null : Number(r.ack_at),
      error: r.error === null ? null : String(r.error),
    };
  }

  insertHedge(rec: ApyxHedgeRecord): void {
    this.db.prepare(`
      INSERT INTO apyx_hedges (
        client_order_id, position_id, mode, role, attempt, symbol, side, position_side, reduce_only,
        order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error,
    );
  }

  /** 发单前幂等落盘 inflight（兼容 Binance -1021 时钟校时后二次调用 beforeSend 刷新 sent_at）。 */
  upsertHedgeInflight(rec: ApyxHedgeRecord): void {
    this.db.prepare(`
      INSERT INTO apyx_hedges (
        client_order_id, position_id, mode, role, attempt, symbol, side, position_side, reduce_only,
        order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_order_id) DO UPDATE SET
        sent_at = excluded.sent_at
      WHERE apyx_hedges.status = 'inflight'
    `).run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error,
    );
  }

  getHedge(clientOrderId: string): ApyxHedgeRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_hedges WHERE client_order_id = ?').get(clientOrderId) as Record<string, unknown> | undefined;
    return row ? this.mapHedge(row) : null;
  }

  updateHedge(rec: ApyxHedgeRecord): void {
    this.db.prepare(`
      UPDATE apyx_hedges
      SET filled_qty = ?, avg_price = ?, fee_usd = ?, status = ?, remote_id = ?, ack_at = ?, error = ?
      WHERE client_order_id = ?
    `).run(rec.filledQty, rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.ackAt, rec.error, rec.clientOrderId);
  }

  /**
   * 单事务原子写入对冲单结果并按单调增量累加至所属持仓，杜绝 updateHedge 与 position 累加分裂或重复记账（L095 / L212）。
   */
  saveHedgeAndAccruePosition(rec: ApyxHedgeRecord, now: number): { hedge: ApyxHedgeRecord; deltaQty: string } {
    return this.tx(() => {
      const existing = this.getHedge(rec.clientOrderId);
      const prevFilled = existing ? existing.filledQty : '0';
      const prevFee = existing?.feeUsd ?? 0;
      const nextFilled = cmp(rec.filledQty, prevFilled) > 0 ? rec.filledQty : prevFilled;
      const nextFee = rec.feeUsd !== null && rec.feeUsd > prevFee ? rec.feeUsd : (existing?.feeUsd ?? rec.feeUsd);
      const saved: ApyxHedgeRecord = {
        ...rec,
        filledQty: nextFilled,
        feeUsd: nextFee,
      };
      if (existing) {
        this.updateHedge(saved);
      } else {
        this.insertHedge(saved);
      }

      const deltaQty = sub(nextFilled, prevFilled);
      const deltaFee = Math.max(0, (nextFee ?? 0) - prevFee);
      if (cmp(deltaQty, '0') > 0 && saved.avgPrice) {
        const pos = this.getPosition(saved.positionId);
        if (pos) {
          if (saved.role === 'hedge') {
            const nextAvg = weightedAvgDec(pos.hedgedStrcQty, pos.hedgeAvgPrice, deltaQty, saved.avgPrice);
            const nextHedged = add(pos.hedgedStrcQty, deltaQty);
            this.updatePosition({
              ...pos,
              hedgedStrcQty: nextHedged,
              hedgeAvgPrice: nextAvg,
              hedgeFeeUsd: Math.round((pos.hedgeFeeUsd + deltaFee) * 10000) / 10000,
              updatedAt: now,
            });
          } else {
            const nextAvg = weightedAvgDec(pos.unwoundStrcQty, pos.unwindAvgPrice, deltaQty, saved.avgPrice);
            const nextUnwound = add(pos.unwoundStrcQty, deltaQty);
            this.updatePosition({
              ...pos,
              unwoundStrcQty: nextUnwound,
              unwindAvgPrice: nextAvg,
              hedgeFeeUsd: Math.round((pos.hedgeFeeUsd + deltaFee) * 10000) / 10000,
              updatedAt: now,
            });
          }
        }
      }
      return { hedge: saved, deltaQty };
    });
  }

  listUnsettledHedges(): ApyxHedgeRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM apyx_hedges WHERE status IN ('inflight', 'unknown') ORDER BY sent_at ASC`,
    ).all() as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  listHedgesByPosition(positionId: string): ApyxHedgeRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM apyx_hedges WHERE position_id = ? ORDER BY sent_at ASC',
    ).all(positionId) as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  listRecentHedges(limit = 40): ApyxHedgeRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM apyx_hedges ORDER BY sent_at DESC LIMIT ?',
    ).all(limit) as Record<string, unknown>[];
    return rows.map(r => this.mapHedge(r));
  }

  // ---- Numbered Trade Commands (L204) ----

  getCommand(requestId: string, subject: string): ApyxCommandRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM apyx_commands WHERE request_id = ? AND subject = ?',
    ).get(requestId, subject) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      subject: String(row.subject),
      operation: String(row.operation),
      state: row.state === 'rejected' ? 'rejected' : 'accepted',
      rejectionCode: row.rejection_code === null ? null : row.rejection_code as ApyxCommandRecord['rejectionCode'],
      referenceKind: String(row.reference_kind),
      referenceId: String(row.reference_id),
      payloadHash: String(row.payload_hash),
      responseJson: String(row.response_json),
      acceptedAt: Number(row.accepted_at),
    };
  }

  getCommandAnySubject(requestId: string): ApyxCommandRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_commands WHERE request_id = ?').get(requestId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      requestId: String(row.request_id),
      subject: String(row.subject),
      operation: String(row.operation),
      state: row.state === 'rejected' ? 'rejected' : 'accepted',
      rejectionCode: row.rejection_code === null ? null : row.rejection_code as ApyxCommandRecord['rejectionCode'],
      referenceKind: String(row.reference_kind),
      referenceId: String(row.reference_id),
      payloadHash: String(row.payload_hash),
      responseJson: String(row.response_json),
      acceptedAt: Number(row.accepted_at),
    };
  }

  saveCommand(rec: ApyxCommandRecord): void {
    this.db.prepare(`
      INSERT INTO apyx_commands (
        request_id, subject, operation, state, rejection_code, reference_kind, reference_id, payload_hash, response_json, accepted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING
    `).run(
      rec.requestId, rec.subject, rec.operation, rec.state, rec.rejectionCode,
      rec.referenceKind, rec.referenceId, rec.payloadHash, rec.responseJson, rec.acceptedAt,
    );
  }
}
