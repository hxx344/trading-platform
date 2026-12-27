// Apyx CoW Swap + Binance STRCUSDT 独立执行状态库 apyx-exec.sqlite（docs/apyx.md 第 6 节）。
// 强制 WAL + synchronous=FULL + foreign_keys=ON + BEGIN IMMEDIATE；任何建库或写入异常直接抛出（fail-closed），
// 绝不静默降级为内存缓冲，亦不触碰主库 executor-live.sqlite 或只读监控库 apyx.sqlite。
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ContractError, type PageCursor } from '../contracts.ts';
import { cmp, fromUnits, sub, units } from '../decimal.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { scaleBigInt } from './abi.ts';
import { keccak256 } from '../aster/eip712.ts';
import { bytesOf, hexOf, isAddress, lower, minimalBytes, rlpEncode } from '../mev/codec.ts';
import { dailyRealizedRow, type DailyRealizedRow } from './daily-realized.ts';
import type { ApyxReceiptSearch, CowFinalizedFill } from './wallet.ts';
import { verifiedKyberCancelKey } from './kyber-finality.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_EXEC_DB_FILE } from './contracts.ts';
import type { OrderReport } from '../connector.ts';
import { checkStrcBooking, strcEvidenceKey } from './strc-order-evidence.ts';
import { computeCowOrderDigest, COW_INVALIDATED_FILLED_AMOUNT, COW_KNOWN_APP_DATA_HASHES, hashCowOrderStruct, packCowOrderUid, unpackCowOrderUid } from './cow-eip712.ts';
import {
  DEFAULT_APYX_EXEC_CONFIG,
  isTrackingCowStatus,
  isTrackingKyberStatus,
  validateApyxExecConfig,
  type ApyxApproveTxRecord,
  type ApyxBaseAsset,
  type ApyxCommandRecord,
  type ApyxCowOrderRecord,
  type ApyxExecConfig,
  type ApyxExecMode,
  type ApyxExecRuntimeIntent,
  type ApyxHedgeRecord,
  type ApyxKyberDustRecord,
  type ApyxKyberFillEventRecord,
  type ApyxKyberOrderRecord,
  type ApyxOrderVenue,
  type ApyxPositionRecord,
  type ApyxVaultTxRecord,
  type ApyxWalletMode,
  type CowOrderSide,
  type CowOrderStatus,
  type CowProvisionalState,
  type KyberFillEventState,
  type KyberOrderSide,
  type KyberOrderStatus,
} from './exec-types.ts';

export const APYX_EXEC_SCHEMA_VERSION = 2;

type UidOnlyCowCancelScope = {
  owner: string; walletMode: ApyxWalletMode; vaultAddress: string | null; accountKey?: string | null;
  pendingUids: readonly string[]; now: number;
};
const uidOnlyCowCancelRows = `FROM apyx_cow_orders WHERE mode = 'live' AND side = 'buy_apx'
  AND wallet_mode = ? AND lower(owner) = ? AND lower(vault_address) IS ? AND (? OR binance_account_key IS ?)
  AND status = 'canceling' AND cancel_uid_only = 1 AND cancel_requested_at IS NULL AND valid_to > ?
  AND (provisional_state IS NULL OR provisional_state = 'reorg_reverted') AND cancel_uid_retry_at < valid_to * 1000
  AND order_uid NOT IN (SELECT value FROM json_each(?))`;

function uidOnlyCowCancelArgs(scope: UidOnlyCowCancelScope) {
  return [scope.walletMode, scope.owner, scope.vaultAddress, Number(scope.accountKey === undefined), scope.accountKey ?? null,
    Math.floor(scope.now / 1000), JSON.stringify(scope.pendingUids)];
}

const receiptTables = { approve: 'apyx_approve_txs', vault: 'apyx_vault_txs' } as const;
type WalletTxKind = keyof typeof receiptTables;
const historicTerminal = "status IN ('confirmed','reverted','replaced')";
const txHashPattern = /^0x[0-9a-f]{64}$/i;
const nonzeroDeployHash = (hash: unknown): hash is string =>
  typeof hash === 'string' && txHashPattern.test(hash) && !/^0x0{64}$/i.test(hash);
const acceptedDeployCommand = `operation = 'vault-deploy' AND state = 'accepted' AND rejection_code IS NULL
  AND reference_kind = 'apyx-vault-deploy'`;
const deploySetupJson = `CASE WHEN json_valid(response_json) THEN
  CASE WHEN json_type(response_json, '$.recovered') IS NULL AND json_type(response_json, '$.wallet.vaultSetup') = 'object'
    THEN json_extract(response_json, '$.wallet.vaultSetup') END END`;
const emptyWalletDeployReceipt = `CASE WHEN json_valid(response_json) THEN
  json_type(response_json, '$.wallet.configured') = 'false' AND json_type(response_json, '$.wallet.vaultSetup') = 'null'
  AND json_type(response_json, '$.wallet.error') = 'null' AND json_type(response_json, '$.wallet.operatorAddress') = 'null'
  AND json_type(response_json, '$.recovered') IS NULL ELSE 0 END`;

interface UnlocatedDeploy {
  txHash: string;
  requestId: string;
  payloadHash: string;
  at: number;
  sender: string | null;
}

const LEGACY_DEPLOY_MAX_GAS_LIMIT = 5_500_000n;
const LEGACY_DEPLOY_MAX_FEE_WEI = 250_000_000_000_000_000n;

interface LegacyPendingDeployTx {
  nonce: number;
  hash: string;
  expectedVaultAddress: string;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  at: number;
}

function legacyCreateAddress(sender: string, nonce: number): string {
  return hexOf(keccak256(rlpEncode([bytesOf(lower(sender)), minimalBytes(BigInt(nonce))])).subarray(12));
}

interface UnprovenDeploy {
  txHash: string;
  at: number;
  staged: LegacyPendingDeployTx | null;
}

interface LegacyDeploySnapshot {
  sender: string;
  hash: string;
  nonce: number;
  expectedVaultAddress: string;
  at: number | null;
  gasLimit: unknown;
  maxFeePerGas: unknown;
  maxPriorityFeePerGas: unknown;
}

function legacyDeploySnapshot(raw: unknown, hash: string): LegacyDeploySnapshot | null {
  if (typeof raw !== 'string') return null;
  let setup;
  try { setup = JSON.parse(raw); } catch { return null; }
  const tx = setup?.deploy, sender = setup?.operatorAddress;
  if (!isAddress(sender) || typeof tx?.hash !== 'string' || tx.hash.toLowerCase() !== hash ||
      !Number.isSafeInteger(tx.nonce) || tx.nonce < 0 || !isAddress(tx.expectedVaultAddress) ||
      tx.expectedVaultAddress.toLowerCase() !== legacyCreateAddress(sender, tx.nonce)) return null;
  return { sender: sender.toLowerCase(), hash, nonce: tx.nonce, expectedVaultAddress: tx.expectedVaultAddress.toLowerCase(),
    at: Number.isSafeInteger(tx.at) && tx.at >= 0 ? tx.at : null,
    gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas };
}

function publicDeployGas(snapshot: LegacyDeploySnapshot): LegacyPendingDeployTx | null {
  const { hash, nonce, expectedVaultAddress, at, gasLimit, maxFeePerGas, maxPriorityFeePerGas } = snapshot;
  const decimal = (value: unknown): value is string => typeof value === 'string' && /^(0|[1-9][0-9]{0,17})$/.test(value);
  if (at === null || at <= 0 || !decimal(gasLimit) || !decimal(maxFeePerGas) || !decimal(maxPriorityFeePerGas)) return null;
  const gas = BigInt(gasLimit), fee = BigInt(maxFeePerGas);
  if (gas <= 0n || gas > LEGACY_DEPLOY_MAX_GAS_LIMIT || fee <= 0n || gas * fee > LEGACY_DEPLOY_MAX_FEE_WEI ||
      BigInt(maxPriorityFeePerGas) > fee) return null;
  return { hash, nonce, expectedVaultAddress, at, gasLimit, maxFeePerGas, maxPriorityFeePerGas };
}

export interface ApyxDeployNonceRecord {
  sender: string;
  nonce: number;
  txHash: string;
  intentHash: string;
  at?: number;
}

export interface DeployReplacement {
  nonce: number;
  previousHash: string;
  intentHash: string;
}

function deployNonceConflict(): ContractError {
  return new ContractError(409, 'wallet_tx_unverified', '原发送者的部署或钱包交易仍占用该 nonce，请核实原交易');
}
export interface LegacyWalletReceipt {
  kind: WalletTxKind;
  hash: string;
  sender: string;
  nonce: number;
  status: string;
  blockNumber: number | null;
  blockHash: string | null;
  createdAt: number;
  search: ApyxReceiptSearch;
  nextAt: number;
}

function publicTxStatus(row: Record<string, unknown>): ApyxApproveTxRecord['status'] {
  const status = row.status as ApyxApproveTxRecord['status'];
  return row.receipt_recheck_at !== null && ['confirmed', 'replaced', 'reverted'].includes(status) ? 'unverified' : status;
}

function publicTxError(row: Record<string, unknown>): string | null {
  if (publicTxStatus(row) === 'unverified' && !row.receipt_recheck_at) return `旧版记录为 ${row.status}，等待原哈希与最终规范区块核对`;
  return row.error == null ? null : String(row.error);
}

function restoreReceiptSearch(raw: unknown): ApyxReceiptSearch {
  const result: ApyxReceiptSearch = {};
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
    if (validHeight(range?.low) && validHeight(range?.high) && range.high >= range.low) result.range = range;
    // 旧版仅存一个 ancestry；已校验的祖先路径按目标高度续用。
    type Path = NonNullable<ApyxReceiptSearch['paths']>[number];
    const paths: unknown[] = Array.isArray(stored?.paths) ? stored.paths.slice(-3) : [stored?.ancestry];
    result.paths = paths.filter((value): value is Path => validAncestry(value));
    if (Array.isArray(stored?.currentPaths)) {
      type CurrentWork = NonNullable<ApyxReceiptSearch['currentPaths']>[number];
      const currentPaths = stored.currentPaths.slice(-3).filter((value: unknown): value is CurrentWork => {
        if (!validAnchoredPath(value)) return false;
        const w = value as { target?: unknown; block?: unknown; renewal?: unknown };
        return validHeight(w.target)
          && (w.block === undefined || validHeader(w.block))
          && (w.renewal === undefined || validAnchoredPath(w.renewal));
      });
      if (currentPaths.length) result.currentPaths = currentPaths;
    }
    if (['indexed', 'recorded', 'nonce'].includes(stored?.nextProof)) result.nextProof = stored.nextProof;
  } catch { /* 缺失或损坏的游标从原证据重建。 */ }
  return result;
}

function receiptSearchJson(search?: ApyxReceiptSearch): string | null {
  if (!search || (!search.range && !search.paths?.length && !search.currentPaths?.length && !search.nextProof)) return null;
  return JSON.stringify({
    range: search.range,
    paths: search.paths,
    currentPaths: search.currentPaths,
    nextProof: search.nextProof,
  });
}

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

export interface CowBlockProof { hash: string; anchorHash: string }
export function cowProofKey(uid: string, stage: 'expiry' | 'trade'): string { return `cow_finality_${stage}:${uid}`; }

interface CowFillClaim {
  orderUid: string;
  executedSellRaw: string;
  executedBuyRaw: string;
  updatedAt: number;
  finalized?: CowBlockProof;
}

export interface ClaimCowFillResult {
  order: ApyxCowOrderRecord;
  deltaApxRaw: bigint;
  deltaUsdcRaw: bigint;
}

const kyberBuySourceColumns = `f.base_asset AS fill_asset, o.order_hash, o.base_asset, o.side, o.mode, o.wallet_mode,
  o.owner, lower(o.vault_address) AS vault_address, o.binance_account_key, o.maker_asset, o.taker_asset`;

function matchesKyberBuySource(row: Record<string, unknown>, source: ApyxKyberOrderRecord | ApyxPositionRecord): boolean {
  const owner = 'owner' in source ? source.owner : source.tradingAddress ?? source.vaultAddress;
  const orderHash = 'owner' in source ? source.orderHash : source.kyberOrderHash;
  const base = source.baseAsset ?? 'apxUSD';
  return row.side === 'buy' && row.mode === source.mode && row.wallet_mode === source.walletMode
    && row.owner === owner?.toLowerCase() && row.vault_address === (source.vaultAddress?.toLowerCase() ?? null)
    && row.binance_account_key === (source.binanceAccountKey ?? null)
    && (source.mode !== 'live' || source.binanceAccountKey != null || row.order_hash === orderHash)
    && row.base_asset === base && row.fill_asset === base && row.maker_asset === APYX_CONTRACTS.usdc.toLowerCase()
    && row.taker_asset === (base === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd).toLowerCase();
}

/** 核对本地已认领 FOK 的方向、原生数量与 UID 内的主体；成交最终性由 CoW 认领入口负责。 */
function matchesClaimedFill(order: ApyxCowOrderRecord, pos: ApyxPositionRecord): boolean {
  const buy = order.side === 'buy_apx';
  try {
    const uid = unpackCowOrderUid(order.orderUid);
    const owner = order.owner.toLowerCase();
    const sold = BigInt(order.executedSellRaw);
    const bought = BigInt(order.executedBuyRaw);
    const baseTokenAddr = (pos.baseAsset === 'apyUSD' ? APYX_CONTRACTS.apyUsd : APYX_CONTRACTS.apxUsd).toLowerCase();
    return order.mode === 'live' && order.status === 'filled' && order.walletMode === pos.walletMode
      && (!order.binanceAccountKey || !pos.binanceAccountKey || order.binanceAccountKey === pos.binanceAccountKey)
      && uid.owner === owner && uid.validTo === order.validTo && (!pos.tradingAddress || pos.tradingAddress.toLowerCase() === owner)
      && (pos.walletMode === 'vault' ? order.signingScheme === 'eip1271' && order.vaultAddress?.toLowerCase() === owner
        && pos.vaultAddress?.toLowerCase() === owner : order.signingScheme === 'eip712' && order.vaultAddress === null)
      && order.sellToken.toLowerCase() === (buy ? APYX_CONTRACTS.usdc.toLowerCase() : baseTokenAddr)
      && order.buyToken.toLowerCase() === (buy ? baseTokenAddr : APYX_CONTRACTS.usdc.toLowerCase())
      && sold > 0n && sold === BigInt(order.sellAmountRaw) && BigInt(order.buyAmountRaw) > 0n && bought >= BigInt(order.buyAmountRaw)
      && BigInt(order.accountedApxRaw) === (buy ? bought : sold);
  } catch {
    return false;
  }
}

function cowEntryPrice(soldUsdc: bigint, boughtBase: bigint, fallback: number): number {
  const base = scaleBigInt(boughtBase, APYX_DECIMALS.apxUsd, 6);
  const usdc = scaleBigInt(soldUsdc, APYX_DECIMALS.usdc, 6);
  return base > 0 ? Math.round(usdc / base * 1e6) / 1e6 : fallback;
}

/** 现货成本按原生已售数量分摊，余数一直保留到两腿损益与手续费汇总后再舍入到美分。 */
export function cowRealizedPnlUsd(pos: ApyxPositionRecord): number | null {
  const quantity = BigInt(pos.apxQtyRaw), sold = BigInt(pos.apxSoldRaw);
  const entry = BigInt(pos.entryUsdcRaw), proceeds = BigInt(pos.exitUsdcRaw);
  if (quantity <= 0n || sold < 0n || sold > quantity || entry < 0n || proceeds < 0n || (sold === 0n && proceeds !== 0n)) return null;
  const scale = units('1'), valueScale = scale * scale;
  const hedge = pos.hedgeAvgPrice && pos.unwindAvgPrice
    ? (units(pos.hedgeAvgPrice) - units(pos.unwindAvgPrice)) * units(pos.unwoundStrcQty) : 0n;
  const fee = units(pos.hedgeFeeUsd.toFixed(4)) * scale;
  const spot = (proceeds * quantity - entry * sold) * (valueScale / 10n ** BigInt(APYX_DECIMALS.usdc));
  const denominator = valueScale * quantity;
  const cents = (spot + (hedge - fee) * quantity) * 100n;
  // 与 Math.round 相同，恰好半分向正方向舍入。
  const remainder = (cents % denominator) * 2n;
  const rounded = cents / denominator + (remainder >= denominator ? 1n : remainder < -denominator ? -1n : 0n);
  return Number(rounded) / 100;
}

export const MANUAL_SHORT_CLOSE_REASON = '已请求仅平清 STRC 空单，须核清原委托和关联卖单；剩余空仓可再次人工平清';
export const COW_EXPIRE_CHAIN_GRACE_SEC = 60;

export function verifyStoredCowUid(order: ApyxCowOrderRecord): void {
  const matched = COW_KNOWN_APP_DATA_HASHES.some(appDataHash => {
    const digest = computeCowOrderDigest(hashCowOrderStruct({ sellToken: order.sellToken, buyToken: order.buyToken, receiver: order.owner,
      sellAmount: BigInt(order.sellAmountRaw), buyAmount: BigInt(order.buyAmountRaw), validTo: order.validTo, appDataHash }));
    return packCowOrderUid(digest, order.owner, order.validTo) === order.orderUid;
  });
  if (!matched) throw new Error('本地签名条款无法还原 UID');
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
        PRAGMA journal_size_limit = 67108864;
        PRAGMA synchronous = FULL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 2000;
        PRAGMA cache_size = -256;
        PRAGMA temp_store = FILE;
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

      CREATE TABLE IF NOT EXISTS apyx_cow_orphan_queue (
        seq INTEGER PRIMARY KEY,
        owner TEXT NOT NULL,
        wallet_mode TEXT NOT NULL,
        order_uid TEXT NOT NULL,
        error TEXT,
        UNIQUE (owner, wallet_mode, order_uid)
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_orphan_queue ON apyx_cow_orphan_queue (owner, wallet_mode, seq);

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

      CREATE TABLE IF NOT EXISTS apyx_deploy_nonces (
        tx_hash TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        nonce INTEGER NOT NULL,
        intent_hash TEXT,
        observed_at INTEGER NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','rejected','consumed'))
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_deploy_nonce ON apyx_deploy_nonces(sender, state, nonce, observed_at);
      CREATE TABLE IF NOT EXISTS apyx_unlocated_deploys (
        tx_hash TEXT PRIMARY KEY,
        request_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        accepted_at INTEGER NOT NULL,
        sender TEXT,
        lookup_round INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_unlocated_sender ON apyx_unlocated_deploys(sender, accepted_at, tx_hash);
      CREATE TABLE IF NOT EXISTS apyx_consumed_wallet_nonces (
        sender TEXT PRIMARY KEY,
        nonce INTEGER NOT NULL CHECK (nonce >= 0)
      );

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
      CREATE INDEX IF NOT EXISTS idx_apyx_deploy_command_hash ON apyx_commands(reference_id COLLATE NOCASE, accepted_at)
        WHERE ${acceptedDeployCommand};

      CREATE TABLE IF NOT EXISTS apyx_kyber_orders (
        order_hash TEXT PRIMARY KEY,
        binance_account_key TEXT,
        mode TEXT NOT NULL,
        wallet_mode TEXT NOT NULL DEFAULT 'vault',
        vault_address TEXT,
        operator_address TEXT,
        base_asset TEXT NOT NULL DEFAULT 'apxUSD',
        side TEXT NOT NULL,
        tier_index INTEGER,
        position_id TEXT,
        owner TEXT NOT NULL,
        maker_asset TEXT NOT NULL,
        taker_asset TEXT NOT NULL,
        making_amount_raw TEXT NOT NULL,
        taking_amount_raw TEXT NOT NULL,
        filled_making_raw TEXT NOT NULL DEFAULT '0',
        filled_taking_raw TEXT NOT NULL DEFAULT '0',
        accounted_taking_raw TEXT NOT NULL DEFAULT '0',
        fee_bps INTEGER NOT NULL DEFAULT 10,
        fee_config TEXT NOT NULL,
        salt TEXT NOT NULL,
        predicate_hex TEXT NOT NULL,
        order_json TEXT NOT NULL,
        limit_price_usd REAL NOT NULL,
        anchor_cr_at_create REAL NOT NULL,
        entry_vault_rate REAL,
        discount_pct REAL,
        expired_at INTEGER NOT NULL,
        protocol_nonce TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cancel_requested_at INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_kyber_status ON apyx_kyber_orders (status, expired_at);
      CREATE INDEX IF NOT EXISTS idx_apyx_kyber_owner ON apyx_kyber_orders (owner, status, expired_at);

      CREATE TABLE IF NOT EXISTS apyx_kyber_fill_events (
        tx_hash TEXT NOT NULL,
        log_index INTEGER NOT NULL,
        order_hash TEXT NOT NULL,
        base_asset TEXT NOT NULL DEFAULT 'apxUSD',
        making_amount_raw TEXT NOT NULL,
        taking_amount_raw TEXT NOT NULL,
        fee_amount_raw TEXT NOT NULL DEFAULT '0',
        block_number INTEGER NOT NULL,
        block_hash TEXT NOT NULL,
        confirmations INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        position_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        error TEXT,
        PRIMARY KEY (tx_hash, log_index)
      );
      CREATE INDEX IF NOT EXISTS idx_apyx_kyber_fills_order ON apyx_kyber_fill_events (order_hash, block_number ASC);
      CREATE INDEX IF NOT EXISTS idx_apyx_kyber_fills_pos ON apyx_kyber_fill_events (position_id, state);
      CREATE INDEX IF NOT EXISTS idx_apyx_kyber_fills_state ON apyx_kyber_fill_events (state, block_number ASC);

      CREATE TABLE IF NOT EXISTS apyx_kyber_dust_buffer (
        base_asset TEXT NOT NULL,
        wallet_address TEXT NOT NULL,
        accumulated_qty_raw TEXT NOT NULL DEFAULT '0',
        accumulated_usdc_raw TEXT NOT NULL DEFAULT '0',
        accumulated_fee_raw TEXT NOT NULL DEFAULT '0',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (base_asset, wallet_address)
      );
    `);

    // 幂等兼容 v1 -> v2 列迁移（旧库数据与已平仓/在途单零丢失）
    this.ensureColumn('apyx_cow_orders', 'wallet_mode', "TEXT NOT NULL DEFAULT 'eoa'");
    this.ensureColumn('apyx_cow_orders', 'vault_address', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'signing_scheme', "TEXT NOT NULL DEFAULT 'eip712'");
    this.ensureColumn('apyx_cow_orders', 'operator_address', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'vault_epoch', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'finalized_block_hash', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'finalized_anchor_hash', 'TEXT');
    // 无版本的旧证明未核清所有规范 Trade，也可能仅续证到上一轮最终头。
    this.ensureColumn('apyx_cow_orders', 'finalized_proof_version', 'INTEGER');
    this.ensureColumn('apyx_cow_orders', 'archive_origin', 'TEXT');
    // 老版本曾把 OrderBook 的 DuplicatedOrder 写成 rejected，该 UID 可能已经在簿上。
    this.db.exec("UPDATE apyx_cow_orders SET archive_origin = 'rejected' WHERE mode = 'live' AND status = 'rejected' AND archive_origin IS NULL AND error LIKE '%DuplicatedOrder%'");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_apyx_cow_unproved_version ON apyx_cow_orders (updated_at, order_uid) WHERE mode = 'live' AND finalized_proof_version IS NOT 1 AND status IN ('canceled', 'expired', 'filled', 'rejected')");
    this.ensureColumn('apyx_positions', 'wallet_mode', "TEXT NOT NULL DEFAULT 'eoa'");
    this.ensureColumn('apyx_positions', 'vault_address', 'TEXT');
    this.ensureColumn('apyx_positions', 'trading_address', 'TEXT');
    for (const [kind, table] of Object.entries(receiptTables)) {
      // NULL = 新代码核实的最终性，0 = 未复核旧终态，正数 = 下次复核时间。旧程序按原列名读写。
      this.ensureColumn(table, 'receipt_recheck_at', 'INTEGER DEFAULT 0');
      this.ensureColumn(table, 'receipt_search_json', 'TEXT');
      this.ensureColumn(table, 'broadcast_started', 'INTEGER');
      const sender = kind === 'approve' ? 'owner' : 'operator_address';
      const account = kind === 'approve' ? 'owner' : 'operator_address, vault_address';
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${kind}_receipt_queue ON ${table}(${account}, receipt_recheck_at, created_at DESC, tx_hash)
        WHERE ${historicTerminal} AND receipt_recheck_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_${kind}_receipt_nonce ON ${table}(${sender}, nonce DESC)
        WHERE ${historicTerminal} AND receipt_recheck_at IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_${kind}_proved_nonce ON ${table}(${sender}, nonce DESC)
        WHERE ${historicTerminal} AND receipt_recheck_at IS NULL`);
    }
    this.ensureColumn('apyx_cow_orders', 'binance_account_key', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'base_asset', "TEXT DEFAULT 'apxUSD'");
    this.ensureColumn('apyx_cow_orders', 'entry_vault_rate', 'REAL');
    this.ensureColumn('apyx_cow_orders', 'rollover_state', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'cancel_uid_only', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('apyx_cow_orders', 'cancel_uid_retry_at', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('apyx_cow_orders', 'provisional_state', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'provisional_block_number', 'INTEGER');
    this.ensureColumn('apyx_cow_orders', 'provisional_block_hash', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'provisional_sell_raw', 'TEXT');
    this.ensureColumn('apyx_cow_orders', 'provisional_buy_raw', 'TEXT');
    this.ensureColumn('apyx_positions', 'binance_account_key', 'TEXT');
    this.ensureColumn('apyx_positions', 'venue', "TEXT DEFAULT 'cow'");
    this.ensureColumn('apyx_positions', 'base_asset', "TEXT DEFAULT 'apxUSD'");
    this.ensureColumn('apyx_positions', 'entry_vault_rate', 'REAL');
    // 旧版新建 CoW 异常仓时漏存币种。只订正由同一笔订单创建、收付与可见账本完全一致的记录。
    this.db.prepare(`UPDATE apyx_positions AS p SET base_asset = 'apyUSD', entry_vault_rate = COALESCE(p.entry_vault_rate, o.entry_vault_rate)
      FROM apyx_cow_orders o WHERE o.position_id = p.id AND o.status = 'attention' AND p.status = 'attention'
        AND o.mode = 'live' AND p.mode = o.mode AND o.wallet_mode = 'vault' AND p.wallet_mode = o.wallet_mode
        AND lower(o.owner) = lower(p.trading_address) AND lower(o.vault_address) = lower(p.vault_address)
        AND p.venue = 'cow' AND p.base_asset = 'apxUSD' AND o.base_asset = 'apyUSD'
        AND p.opened_at = o.updated_at AND p.attention_reason = o.error AND p.apx_qty_raw = o.accounted_apx_raw
        AND ((o.side = 'buy_apx' AND lower(o.sell_token) = ? AND lower(o.buy_token) = ?
          AND p.apx_sold_raw = '0' AND p.entry_usdc_raw = o.executed_sell_raw AND p.exit_usdc_raw = '0'
          AND p.apx_qty_raw = o.executed_buy_raw)
         OR (o.side = 'sell_apx' AND lower(o.sell_token) = ? AND lower(o.buy_token) = ?
          AND p.apx_sold_raw = o.executed_sell_raw AND p.entry_usdc_raw = '0' AND p.exit_usdc_raw = o.executed_buy_raw
          AND p.apx_qty_raw = p.apx_sold_raw))
        AND NOT EXISTS (SELECT 1 FROM apyx_cow_orders peer WHERE peer.position_id = p.id AND peer.order_uid <> o.order_uid)`)
      .run(lower(APYX_CONTRACTS.usdc), lower(APYX_CONTRACTS.apyUsd), lower(APYX_CONTRACTS.apyUsd), lower(APYX_CONTRACTS.usdc));
    this.ensureColumn('apyx_positions', 'kyber_order_hash', 'TEXT');
    this.ensureColumn('apyx_positions', 'source_fill_tx_hash', 'TEXT');
    this.ensureColumn('apyx_positions', 'source_fill_log_index', 'INTEGER');
    this.ensureColumn('apyx_vault_txs', 'kyber_orders_json', 'TEXT');
    this.ensureColumn('apyx_kyber_orders', 'cancel_origin_status', 'TEXT');
    this.ensureColumn('apyx_hedges', 'binance_account_key', 'TEXT');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_apyx_cow_owner_status ON apyx_cow_orders (owner, status, valid_to);');
    this.ensureColumn('apyx_unlocated_deploys', 'lookup_round', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_apyx_unlocated_round ON apyx_unlocated_deploys(lookup_round, accepted_at, tx_hash)');
    this.importLegacyDeployCommands();
    this.repairArchivedPartialSalePnl();
    this.recoverArchivedStrcBalances();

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

  private recoverArchivedStrcBalances(): void {
    // 自动结仓写入结算时刻与损益；显式人工归档始终写入核对原因。保留原结算日与损益，供日亏限额及人工核账沿用。
    const rows = this.db.prepare(`SELECT id, hedged_strc_qty, unwound_strc_qty FROM apyx_positions
      WHERE mode = 'live' AND status = 'closed' AND attention_reason IS NULL AND closed_at IS NOT NULL
        AND realized_pnl_usd IS NOT NULL AND hedged_strc_qty <> unwound_strc_qty`).all();
    if (!rows.length) return;
    this.tx(() => {
      const reopen = this.db.prepare(`UPDATE apyx_positions SET status = 'attention', attention_reason = ?, updated_at = MAX(updated_at, ?)
        WHERE id = ? AND status = 'closed' AND attention_reason IS NULL AND hedged_strc_qty = ? AND unwound_strc_qty = ?`);
      const now = Date.now();
      for (const row of rows) {
        const net = sub(String(row.hedged_strc_qty), String(row.unwound_strc_qty));
        if (net !== '0') reopen.run(`旧版自动结仓时 STRC 净空差额为 ${net}，已保留原结算记录，请核对原账户及委托`,
          now, row.id, row.hedged_strc_qty, row.unwound_strc_qty);
      }
    });
  }

  private repairArchivedPartialSalePnl(): void {
    const rows = this.db.prepare(`SELECT * FROM apyx_positions WHERE mode = 'live' AND status = 'closed'
      AND closed_at IS NOT NULL AND realized_pnl_usd IS NOT NULL AND attention_reason IS NULL
      AND apx_sold_raw <> '0' AND apx_sold_raw <> apx_qty_raw`).all();
    for (const row of rows) {
      const pos = this.mapPosition(row);
      const sold = BigInt(pos.apxSoldRaw);
      if (sold <= 0n || sold >= BigInt(pos.apxQtyRaw)) continue;
      const pnl = cowRealizedPnlUsd(pos);
      if (pnl === null || pnl === pos.realizedPnlUsd || this.hasUnsettledExitOrder(pos)
        || this.positionFillState(pos) !== 'verified' || !this.hasConfirmedSellTotal(pos)) continue;
      // 只订正能复现旧版整仓扣成本公式的记录，避免覆盖人工校账或其他来源的历史损益。
      const oldSpot = scaleBigInt(BigInt(pos.exitUsdcRaw), APYX_DECIMALS.usdc, 6) - scaleBigInt(BigInt(pos.entryUsdcRaw), APYX_DECIMALS.usdc, 6);
      const oldHedge = pos.hedgeAvgPrice && pos.unwindAvgPrice
        ? (Number(pos.hedgeAvgPrice) - Number(pos.unwindAvgPrice)) * Number(pos.unwoundStrcQty) : 0;
      if (Math.round((oldSpot + oldHedge - pos.hedgeFeeUsd) * 100) / 100 !== pos.realizedPnlUsd) continue;
      this.tx(() => {
        const changed = this.db.prepare(`UPDATE apyx_positions SET realized_pnl_usd = ? WHERE id = ? AND status = 'closed'
          AND attention_reason IS NULL AND updated_at = ? AND realized_pnl_usd = ?`).run(pnl, pos.id, pos.updatedAt, pos.realizedPnlUsd);
        if (changed.changes === 1) this.setMeta('partial_sale_pnl:' + pos.id, JSON.stringify({
          closedAt: pos.closedAt, previousPnlUsd: pos.realizedPnlUsd, correctedPnlUsd: pnl,
        }));
      });
    }
  }

  private importLegacyDeployCommands(): void {
    // v0.196.0 的暂存可能已删，HTTP 可能只留下 accepted 回执和原交易哈希。
    const receipts = this.db.prepare(`SELECT reference_id, request_id, payload_hash, accepted_at, ${deploySetupJson} AS setup_json
      FROM apyx_commands AS c WHERE ${acceptedDeployCommand} AND length(c.reference_id) = 66 AND NOT EXISTS (
        SELECT 1 FROM apyx_deploy_nonces d WHERE d.tx_hash = lower(c.reference_id))
      ORDER BY c.accepted_at, c.rowid`).all() as {
        reference_id: string; request_id: string; payload_hash: string; setup_json: string | null; accepted_at: number;
      }[];
    if (!receipts.length) return;
    this.tx(() => {
      for (const receipt of receipts) {
        if (!nonzeroDeployHash(receipt.reference_id)) continue;
        const hash = receipt.reference_id.toLowerCase();
        this.enqueueUnlocatedDeploy(hash, receipt.request_id, receipt.payload_hash, receipt.accepted_at);
        const snapshot = legacyDeploySnapshot(receipt.setup_json, hash);
        if (!snapshot) continue;
        // 启动补录可能投影后来变更的 Owner 或护栏，只有原签名证据能确认部署参数。
        this.writeDeployEvidence(snapshot.sender, snapshot.nonce, hash, null, snapshot.at ?? receipt.accepted_at);
      }
    });
  }

  unprovenDeploys(sender: string, nonce: number): UnprovenDeploy[] {
    if (!isAddress(sender) || !Number.isSafeInteger(nonce) || nonce < 0) throw new Error('部署发送者或 nonce 无效');
    const owner = sender.toLowerCase();
    const candidates = this.db.prepare(`SELECT tx_hash, observed_at FROM apyx_deploy_nonces
      WHERE sender = ? AND nonce = ? AND state = 'pending' AND intent_hash IS NULL
      ORDER BY observed_at, rowid LIMIT 4`).all(owner, nonce) as { tx_hash: string; observed_at: number }[];
    if (!candidates.length) return [];
    const receipts = this.db.prepare(`SELECT ${deploySetupJson} AS setup_json FROM apyx_commands
      WHERE ${acceptedDeployCommand} AND reference_id = ? COLLATE NOCASE ORDER BY accepted_at, rowid`);
    return candidates.map(({ tx_hash: txHash, observed_at: at }) => {
      for (const receipt of receipts.iterate(txHash)) {
        const snapshot = legacyDeploySnapshot(receipt.setup_json, txHash);
        if (snapshot?.sender !== owner || snapshot.nonce !== nonce) continue;
        const staged = publicDeployGas(snapshot);
        if (staged) return { txHash, at, staged };
      }
      return { txHash, at, staged: null };
    });
  }

  private enqueueUnlocatedDeploy(hash: string, requestId: string, payloadHash: string, at: number): void {
    // 旧版启动补记可返回暂存、正式钱包或错误状态；这些回执里的请求摘要不能证明原哈希归属。
    const validMetadata = validTradeRequestId(requestId) && typeof payloadHash === 'string' && /^[0-9a-f]{64}$/.test(payloadHash) &&
      Boolean(this.db.prepare(`SELECT 1 FROM apyx_commands WHERE request_id = ? AND ${emptyWalletDeployReceipt}`).get(requestId));
    this.db.prepare(`INSERT INTO apyx_unlocated_deploys(tx_hash, request_id, payload_hash, accepted_at)
      SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM apyx_deploy_nonces WHERE tx_hash = ?)
      ON CONFLICT(tx_hash) DO UPDATE SET request_id = excluded.request_id, payload_hash = excluded.payload_hash
      WHERE apyx_unlocated_deploys.sender IS NULL AND apyx_unlocated_deploys.payload_hash = '' AND excluded.payload_hash != ''`)
      .run(hash, validMetadata ? requestId : '', validMetadata ? payloadHash : '', Number.isSafeInteger(at) && at >= 0 ? at : 0, hash);
  }

  unlocatedDeploys(sender: string, limit = 4): UnlocatedDeploy[] {
    if (!isAddress(sender)) throw new Error('金库部署发送者地址无效');
    const take = Number.isFinite(limit) ? Math.min(4, Math.max(0, Math.floor(limit))) : 4;
    return this.readUnlocatedDeploys(sender.toLowerCase(), take, false);
  }

  takeUnlocatedDeploys(sender: string): UnlocatedDeploy[] {
    if (!this.unlocatedDeploys(sender, 1).length) return [];
    return this.tx(() => {
      const rows = this.readUnlocatedDeploys(sender.toLowerCase(), 4, true);
      if (rows.length) {
        const next = this.db.prepare('SELECT max(lookup_round) + 1 AS round FROM apyx_unlocated_deploys').get()!;
        const mark = this.db.prepare('UPDATE apyx_unlocated_deploys SET lookup_round = ? WHERE tx_hash = ?');
        for (const row of rows) mark.run(next.round, row.txHash);
      }
      return rows;
    });
  }

  private readUnlocatedDeploys(sender: string, limit: number, byRound: boolean): UnlocatedDeploy[] {
    return this.db.prepare(`SELECT tx_hash, request_id, payload_hash, accepted_at, sender
      FROM apyx_unlocated_deploys WHERE sender IS NULL OR sender = ?
      ORDER BY ${byRound ? 'lookup_round,' : ''} accepted_at, tx_hash LIMIT ?`).all(sender, limit).map(row => ({
        txHash: String(row.tx_hash), requestId: String(row.request_id), payloadHash: String(row.payload_hash),
        at: Number(row.accepted_at), sender: row.sender === null ? null : String(row.sender),
      }));
  }

  bindUnlocatedDeploySender(txHash: string, sender: string): boolean {
    if (!nonzeroDeployHash(txHash) || !isAddress(sender)) return false;
    const owner = sender.toLowerCase();
    return Boolean(this.db.prepare(`UPDATE apyx_unlocated_deploys SET sender = ?
      WHERE tx_hash = ? AND payload_hash != '' AND (sender IS NULL OR sender = ?)`).run(owner, txHash.toLowerCase(), owner).changes);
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

  getRuntimeIntentRaw(): string | null {
    return this.getMeta('runtime_intent');
  }

  saveRuntimeIntent(intent: ApyxExecRuntimeIntent): void {
    this.setMeta('runtime_intent', JSON.stringify(intent));
  }

  clearRuntimeIntent(): void {
    this.setMeta('runtime_intent', null);
  }

  // ---- Approve Txs ----

  private static mapApprove(r: Record<string, unknown>): ApyxApproveTxRecord {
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
      status: publicTxStatus(r),
      blockNumber: r.block_number === null ? null : Number(r.block_number),
      blockHash: r.block_hash === null ? null : String(r.block_hash),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      error: publicTxError(r),
    };
  }

  insertApproveTx(rec: ApyxApproveTxRecord, locallyPrepared = false): void {
    this.writeWalletIntent(rec.owner, rec.nonce, locallyPrepared, () => {
      const result = this.db.prepare(`
        INSERT INTO apyx_approve_txs (
          tx_hash, owner, token, spender, amount_raw, nonce, gas_limit, max_fee_per_gas, max_priority_fee_per_gas,
          worst_fee_wei, status, block_number, block_hash, created_at, updated_at, error, broadcast_started
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tx_hash) DO UPDATE SET status = 'prepared', updated_at = excluded.updated_at, error = NULL
        WHERE excluded.broadcast_started = 0 AND apyx_approve_txs.broadcast_started = 0 AND apyx_approve_txs.status = 'rejected'
      `).run(
        rec.txHash, rec.owner, rec.token, rec.spender, rec.amountRaw, rec.nonce, rec.gasLimit,
        rec.maxFeePerGas, rec.maxPriorityFeePerGas, rec.worstFeeWei, rec.status, rec.blockNumber,
        rec.blockHash, rec.createdAt, rec.updatedAt, rec.error, locallyPrepared ? 0 : null,
      );
      if (!result.changes) throw new Error('原授权交易已存在');
    });
  }

  updateApproveTx(rec: ApyxApproveTxRecord, finalized = false): boolean {
    return Boolean(this.db.prepare(`
      UPDATE apyx_approve_txs
      SET status = ?, block_number = ?, block_hash = ?, updated_at = ?, error = ?, receipt_recheck_at = ?
      WHERE tx_hash = ? AND status IN ('prepared','sent')
    `).run(rec.status, rec.blockNumber, rec.blockHash, rec.updatedAt, rec.error, finalized ? null : 0, rec.txHash).changes);
  }

  notePendingTx(kind: 'approve' | 'vault', hash: string, detail: string, now: number): void {
    const table = kind === 'approve' ? 'apyx_approve_txs' : 'apyx_vault_txs';
    this.db.prepare(`UPDATE ${table} SET error = ?, updated_at = ?
      WHERE tx_hash = ? AND status IN ('prepared', 'sent') AND error IS NOT ?`).run(detail, now, hash, detail);
  }

  beginWalletBroadcast(kind: WalletTxKind, hash: string): void {
    const row = this.db.prepare(`UPDATE ${receiptTables[kind]} SET broadcast_started = 1
      WHERE tx_hash = ? AND status = 'prepared' AND broadcast_started = 0`).run(hash);
    if (!row.changes) throw new Error('原交易的准备记录已经变化，请重新核实');
  }

  closeNeverBroadcast(kind: WalletTxKind, hash: string, now: number): boolean {
    return Boolean(this.db.prepare(`UPDATE ${receiptTables[kind]} SET status = 'rejected', updated_at = ?,
      error = '服务在开始广播前中断，原交易未提交'
      WHERE tx_hash = ? AND status = 'prepared' AND broadcast_started = 0`).run(now, hash).changes);
  }

  loadPendingReceiptSearch(kind: WalletTxKind, hash: string): ApyxReceiptSearch {
    return restoreReceiptSearch(this.db.prepare(`SELECT receipt_search_json FROM ${receiptTables[kind]} WHERE tx_hash = ?`).get(hash)?.receipt_search_json);
  }

  savePendingReceiptSearch(kind: WalletTxKind, hash: string, search?: ApyxReceiptSearch): void {
    const content = receiptSearchJson(search);
    this.db.prepare(`UPDATE ${receiptTables[kind]} SET receipt_search_json = ?
      WHERE tx_hash = ? AND status IN ('prepared','sent') AND receipt_search_json IS NOT ?`).run(content, hash, content);
  }

  private latestDeploy(sender: string, nonce: number) {
    return this.db.prepare(`SELECT tx_hash, observed_at FROM apyx_deploy_nonces
      WHERE sender = ? AND nonce = ? AND state = 'pending' ORDER BY observed_at DESC, rowid DESC LIMIT 1`)
      .get(sender, nonce) as { tx_hash: string; observed_at: number } | undefined;
  }

  private writeWalletIntent(sender: string, nonce: number, locallyPrepared: boolean, insert: () => void): void {
    if (!locallyPrepared) return insert();
    const owner = sender.toLowerCase();
    this.tx(() => {
      if (this.unlocatedDeploys(owner, 1).length) throw deployNonceConflict();
      const consumed = this.highestFinalizedNonce(owner);
      if (nonce <= consumed) throw deployNonceConflict();
      const pending = this.db.prepare(`SELECT max(nonce) AS n FROM apyx_deploy_nonces
        WHERE sender = ? AND state = 'pending' AND nonce >= ?`).get(owner, nonce);
      if (Number(pending?.n ?? -1) > consumed) throw deployNonceConflict();
      insert();
    });
  }

  private canReplaceDeploy(sender: string, replacement: DeployReplacement): boolean {
    const latest = this.latestDeploy(sender, replacement.nonce);
    if (!latest || latest.tx_hash !== replacement.previousHash.toLowerCase()) return false;
    return !this.db.prepare(`SELECT 1 FROM apyx_deploy_nonces WHERE sender = ? AND nonce = ?
      AND state = 'pending' AND intent_hash IS NOT ? LIMIT 1`)
      .get(sender, replacement.nonce, replacement.intentHash.toLowerCase());
  }

  private highestWalletNonce(sender: string, condition: string, excludeVaultTxHashes: readonly string[] = []): number {
    const approveRow = this.db.prepare(
      `SELECT max(nonce) AS n FROM apyx_approve_txs WHERE owner = ? COLLATE NOCASE AND ${condition}`,
    ).get(sender) as { n: number | null };
    let vaultMax: number | null;
    if (excludeVaultTxHashes.length > 0) {
      const normalized = excludeVaultTxHashes.map(h => h.toLowerCase());
      const placeholders = normalized.map(() => '?').join(', ');
      const vaultRow = this.db.prepare(
        `SELECT max(nonce) AS n FROM apyx_vault_txs WHERE operator_address = ? COLLATE NOCASE AND (${condition}) AND NOT (status = 'sent' AND lower(tx_hash) IN (${placeholders}))`,
      ).get(sender, ...normalized) as { n: number | null };
      vaultMax = vaultRow.n;
    } else {
      const vaultRow = this.db.prepare(
        `SELECT max(nonce) AS n FROM apyx_vault_txs WHERE operator_address = ? COLLATE NOCASE AND ${condition}`,
      ).get(sender) as { n: number | null };
      vaultMax = vaultRow.n;
    }
    return Math.max(approveRow.n ?? -1, vaultMax ?? -1);
  }

  private highestFinalizedNonce(sender: string): number {
    const watermark = this.db.prepare('SELECT nonce FROM apyx_consumed_wallet_nonces WHERE sender = ?').get(sender);
    return Math.max(Number(watermark?.nonce ?? -1), this.highestWalletNonce(sender, `${historicTerminal} AND receipt_recheck_at IS NULL`));
  }

  highestUnverifiedNonce(
    sender: string,
    replacement?: DeployReplacement,
    options?: { excludeVaultTxHashes?: readonly string[] },
  ): number | null {
    const owner = sender.toLowerCase();
    const except = replacement && this.canReplaceDeploy(owner, replacement) ? replacement.nonce : -1;
    const deployed = this.db.prepare(`SELECT max(nonce) AS n FROM apyx_deploy_nonces
      WHERE sender = ? AND state = 'pending' AND nonce != ?`).get(owner, except);
    const outstanding = Math.max(Number(deployed?.n ?? -1), this.highestWalletNonce(
      owner,
      `(status IN ('prepared','sent') OR (${historicTerminal} AND receipt_recheck_at IS NOT NULL))`,
      options?.excludeVaultTxHashes,
    ));
    // 最终成交、回滚或替换证明这个 nonce 以及此前所有 nonce 已被原账户消耗。
    return outstanding > this.highestFinalizedNonce(owner) ? outstanding : null;
  }

  /** P1-6：核验目标 nonce 是否允许同 nonce 高 Gas Vault RBF（无未定位部署、未 finalized、未被 deploy/approve/更高 vault nonce 占用）。 */
  canRbfVaultNonce(sender: string, nonce: number): boolean {
    if (!Number.isSafeInteger(nonce) || nonce < 0) return false;
    const owner = sender.toLowerCase();
    if (this.unlocatedDeploys(owner, 1).length > 0) return false;
    if (nonce <= this.highestFinalizedNonce(owner)) return false;
    const deployPending = this.db.prepare(
      `SELECT 1 FROM apyx_deploy_nonces WHERE sender = ? AND state = 'pending' AND nonce >= ? LIMIT 1`,
    ).get(owner, nonce);
    if (deployPending) return false;
    const approvePending = this.db.prepare(
      `SELECT 1 FROM apyx_approve_txs WHERE owner = ? COLLATE NOCASE AND status IN ('prepared', 'sent') AND nonce >= ? LIMIT 1`,
    ).get(owner, nonce);
    if (approvePending) return false;
    const higherVault = this.db.prepare(
      `SELECT 1 FROM apyx_vault_txs WHERE operator_address = ? COLLATE NOCASE AND status IN ('prepared', 'sent') AND nonce > ? LIMIT 1`,
    ).get(owner, nonce);
    if (higherVault) return false;
    return true;
  }

  private writeDeployEvidence(sender: string, nonce: number, hash: string, intent: string | null, at: number): boolean {
    const queued = this.db.prepare('SELECT sender FROM apyx_unlocated_deploys WHERE tx_hash = ?').get(hash);
    if (queued?.sender && queued.sender !== sender) return false;
    const prior = this.db.prepare('SELECT sender, nonce, intent_hash FROM apyx_deploy_nonces WHERE tx_hash = ?').get(hash);
    if (prior && (prior.sender !== sender || prior.nonce !== nonce || (intent && prior.intent_hash && prior.intent_hash !== intent))) {
      return false;
    }
    const state = nonce <= this.highestFinalizedNonce(sender) ? 'consumed' : 'pending';
    this.db.prepare(`INSERT INTO apyx_deploy_nonces(tx_hash, sender, nonce, intent_hash, observed_at, state)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tx_hash) DO UPDATE SET intent_hash = excluded.intent_hash
      WHERE apyx_deploy_nonces.intent_hash IS NULL AND excluded.intent_hash IS NOT NULL`).run(hash, sender, nonce, intent, at, state);
    this.db.prepare('DELETE FROM apyx_unlocated_deploys WHERE tx_hash = ?').run(hash);
    return true;
  }

  hasDeployNonce(record: ApyxDeployNonceRecord): boolean {
    if (!nonzeroDeployHash(record.txHash) || !isAddress(record.sender) ||
        !Number.isSafeInteger(record.nonce) || typeof record.intentHash !== 'string') return false;
    return Boolean(this.db.prepare(`SELECT 1 FROM apyx_deploy_nonces
      WHERE tx_hash = ? AND sender = ? AND nonce = ? AND intent_hash = ?`)
      .get(record.txHash.toLowerCase(), record.sender.toLowerCase(), record.nonce, record.intentHash.toLowerCase()));
  }

  private checkDeployRecord(record: ApyxDeployNonceRecord): void {
    if (!isAddress(record.sender) || !Number.isSafeInteger(record.nonce) || record.nonce < 0 ||
        !nonzeroDeployHash(record.txHash) || !txHashPattern.test(record.intentHash) ||
        (record.at !== undefined && (!Number.isSafeInteger(record.at) || record.at < 0))) {
      throw new Error('金库部署缺少可核实的发送者、nonce、交易哈希或部署数据指纹');
    }
  }

  importDeployNonce(record: ApyxDeployNonceRecord): void {
    this.checkDeployRecord(record);
    this.tx(() => {
      if (!this.writeDeployEvidence(record.sender.toLowerCase(), record.nonce, record.txHash.toLowerCase(),
        record.intentHash.toLowerCase(), record.at ?? Date.now())) throw deployNonceConflict();
    });
  }

  reserveDeployNonce(record: ApyxDeployNonceRecord, previousHash?: string): void {
    this.checkDeployRecord(record);
    const sender = record.sender.toLowerCase(), hash = record.txHash.toLowerCase(), intent = record.intentHash.toLowerCase();
    this.tx(() => {
      if (this.unlocatedDeploys(sender, 1).length) throw deployNonceConflict();
      const current = this.latestDeploy(sender, record.nonce);
      const replacement = previousHash ? { nonce: record.nonce, previousHash, intentHash: intent } : undefined;
      if ((replacement && !this.canReplaceDeploy(sender, replacement)) || (!replacement && current) ||
          this.highestFinalizedNonce(sender) >= record.nonce || (this.highestUnverifiedNonce(sender, replacement) ?? -1) >= record.nonce) {
        throw deployNonceConflict();
      }
      const at = Math.max(record.at ?? Date.now(), (current?.observed_at ?? -1) + 1);
      const old = this.db.prepare('SELECT state FROM apyx_deploy_nonces WHERE tx_hash = ?').get(hash);
      if (old && old.state !== 'rejected') throw deployNonceConflict();
      if (!this.writeDeployEvidence(sender, record.nonce, hash, intent, at)) throw deployNonceConflict();
      if (old) this.db.prepare("UPDATE apyx_deploy_nonces SET state = 'pending', observed_at = ? WHERE tx_hash = ?").run(at, hash);
    });
  }

  rejectDeployNonce(sender: string, nonce: number, hash: string): boolean {
    return !!this.db.prepare(`UPDATE apyx_deploy_nonces SET state = 'rejected'
      WHERE sender = ? AND nonce = ? AND tx_hash = ? AND state = 'pending'`).run(sender.toLowerCase(), nonce, hash.toLowerCase()).changes;
  }

  /** 已验证最终块的账户交易数大于 highest。此证据只结清 nonce，部署结果仍须单独核实。 */
  consumeDeployNoncesThrough(sender: string, highest: number): void {
    if (!isAddress(sender) || !Number.isSafeInteger(highest) || highest < 0) throw new Error('最终账户 nonce 证据无效');
    const owner = sender.toLowerCase();
    this.tx(() => {
      this.db.prepare(`INSERT INTO apyx_consumed_wallet_nonces(sender, nonce) VALUES (?, ?)
        ON CONFLICT(sender) DO UPDATE SET nonce = excluded.nonce
        WHERE excluded.nonce > apyx_consumed_wallet_nonces.nonce`).run(owner, highest);
      this.db.prepare(`UPDATE apyx_deploy_nonces SET state = 'consumed'
        WHERE sender = ? AND nonce <= ? AND state = 'pending'`).run(owner, highest);
    });
  }

  legacyReceipts(sender: string, vault: string | null, now: number): LegacyWalletReceipt[] {
    const kind = vault === null ? 'approve' : 'vault';
    const account = vault === null ? 'owner = ?' : 'operator_address = ? AND vault_address = ?';
    const parameters = vault === null ? [sender] : [sender, vault];
    const result: LegacyWalletReceipt[] = [];
    // 每轮分别取一条新记录和一条到期重试，两组都不让对方饥饿。
    for (const condition of ['receipt_recheck_at = 0', 'receipt_recheck_at > 0 AND receipt_recheck_at <= ?']) {
      const args = condition.includes('<=') ? [...parameters, now] : parameters;
      const row = this.db.prepare(`SELECT tx_hash, nonce, status, block_number, block_hash, created_at, receipt_search_json, receipt_recheck_at
        FROM ${receiptTables[kind]} WHERE ${account} AND ${historicTerminal} AND ${condition}
        ORDER BY receipt_recheck_at, created_at DESC, tx_hash LIMIT 1`).get(...args);
      if (!row) continue;
      result.push({ kind, hash: String(row.tx_hash), sender, nonce: Number(row.nonce), status: String(row.status),
        blockNumber: row.block_number === null ? null : Number(row.block_number), blockHash: row.block_hash === null ? null : String(row.block_hash),
        createdAt: Number(row.created_at), search: restoreReceiptSearch(row.receipt_search_json), nextAt: Number(row.receipt_recheck_at) });
    }
    return result;
  }

  updateLegacyReceipt(row: LegacyWalletReceipt, evidence: {
    state: 'pending' | 'confirmed' | 'reverted' | 'replaced'; blockNumber: number | null; blockHash: string | null; detail?: string;
  }, search: ApyxReceiptSearch | undefined, now: number): void {
    const table = receiptTables[row.kind];
    const guard = 'WHERE tx_hash = ? AND status = ? AND receipt_recheck_at = ?';
    if (evidence.state === 'pending') {
      // 已取得的定位进度在下一轮继续；能力不足的旧行延后重试，仍可换节点重新核实。
      const progress = search?.range || search?.paths?.length || search?.currentPaths?.length;
      this.db.prepare(`UPDATE ${table} SET receipt_recheck_at = ?, receipt_search_json = ?, error = ? ${guard}`)
        .run(now + (progress ? 5000 : 60_000), receiptSearchJson(search),
          evidence.detail ?? '历史原交易仍待最终链证据，可更换支持历史读取的以太坊主网 RPC', row.hash, row.status, row.nextAt);
    } else {
      this.db.prepare(`UPDATE ${table} SET status = ?, block_number = ?, block_hash = ?, error = ?,
        updated_at = ?, receipt_recheck_at = NULL, receipt_search_json = NULL ${guard}`)
        .run(evidence.state, evidence.blockNumber, evidence.blockHash, evidence.detail ?? null, now, row.hash, row.status, row.nextAt);
    }
  }

  listPendingApproveTxs(owner?: string): ApyxApproveTxRecord[] {
    const sql = owner
      ? `SELECT * FROM apyx_approve_txs WHERE owner = ? AND status IN ('prepared', 'sent') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_approve_txs WHERE status IN ('prepared', 'sent') ORDER BY created_at ASC`;
    const rows = (owner ? this.db.prepare(sql).all(owner.toLowerCase()) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(ApyxExecStore.mapApprove);
  }

  listRecentApproveTxs(limit = 15): ApyxApproveTxRecord[] {
    const rows = this.db.prepare('SELECT * FROM apyx_approve_txs ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
    return rows.map(ApyxExecStore.mapApprove);
  }

  // ---- Vault Operator Txs ----

  private static mapVaultTx(r: Record<string, unknown>): ApyxVaultTxRecord {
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
      kyberOrdersJson: r.kyber_orders_json === null || r.kyber_orders_json === undefined ? null : String(r.kyber_orders_json),
      nonce: Number(r.nonce),
      gasLimit: String(r.gas_limit),
      maxFeePerGas: String(r.max_fee_per_gas),
      maxPriorityFeePerGas: String(r.max_priority_fee_per_gas),
      worstFeeWei: String(r.worst_fee_wei),
      status: publicTxStatus(r),
      blockNumber: r.block_number === null ? null : Number(r.block_number),
      blockHash: r.block_hash === null ? null : String(r.block_hash),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      error: publicTxError(r),
    };
  }

  insertVaultTx(rec: ApyxVaultTxRecord, locallyPrepared = false): void {
    this.writeWalletIntent(rec.operatorAddress, rec.nonce, locallyPrepared, () => {
      const result = this.db.prepare(`
        INSERT INTO apyx_vault_txs (
          tx_hash, vault_address, operator_address, kind, order_uids_json, kyber_orders_json, nonce, gas_limit,
          max_fee_per_gas, max_priority_fee_per_gas, worst_fee_wei, status, block_number, block_hash,
          created_at, updated_at, error, broadcast_started
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tx_hash) DO UPDATE SET status = 'prepared', updated_at = excluded.updated_at, error = NULL
        WHERE excluded.broadcast_started = 0 AND apyx_vault_txs.broadcast_started = 0 AND apyx_vault_txs.status = 'rejected'
      `).run(
        rec.txHash, rec.vaultAddress, rec.operatorAddress, rec.kind, JSON.stringify(rec.orderUids), rec.kyberOrdersJson ?? null,
        rec.nonce, rec.gasLimit, rec.maxFeePerGas, rec.maxPriorityFeePerGas, rec.worstFeeWei,
        rec.status, rec.blockNumber, rec.blockHash, rec.createdAt, rec.updatedAt, rec.error, locallyPrepared ? 0 : null,
      );
      if (!result.changes) throw new Error('原 Vault 交易已存在');
    });
  }

  updateVaultTx(rec: ApyxVaultTxRecord, finalized = false): boolean {
    const update = () => Boolean(this.db.prepare(`
      UPDATE apyx_vault_txs
      SET status = ?, block_number = ?, block_hash = ?, updated_at = ?, error = ?, receipt_recheck_at = ?
      WHERE tx_hash = ? AND status IN ('prepared','sent')
    `).run(rec.status, rec.blockNumber, rec.blockHash, rec.updatedAt, rec.error, finalized ? null : 0, rec.txHash).changes);
    if (!finalized || (rec.status !== 'confirmed' && rec.status !== 'reverted' && rec.status !== 'replaced')
        || (rec.kind !== 'invalidate_orders' && rec.kind !== 'bump_epoch' && rec.kind !== 'emergency_pause')) return update();
    return this.tx(() => {
      const changed = update();
      if (changed) this.recordScopedCowCancelReceipt(rec);
      return changed;
    });
  }

  listPendingVaultTxs(vaultAddress?: string): ApyxVaultTxRecord[] {
    const sql = vaultAddress
      ? `SELECT * FROM apyx_vault_txs WHERE vault_address = ? AND status IN ('prepared', 'sent') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_vault_txs WHERE status IN ('prepared', 'sent') ORDER BY created_at ASC`;
    const rows = (vaultAddress ? this.db.prepare(sql).all(vaultAddress.toLowerCase()) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(ApyxExecStore.mapVaultTx);
  }

  /** R3 P0 + P1-D24：查询同 (vaultAddress, operatorAddress, nonce) 且回执已核实的己方确认 Vault 交易，排除旧库未核实回执。 */
  listConfirmedVaultTxsByNonce(vaultAddress: string, operatorAddress: string, nonce: number): ApyxVaultTxRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM apyx_vault_txs
      WHERE vault_address = ? COLLATE NOCASE
        AND operator_address = ? COLLATE NOCASE
        AND nonce = ?
        AND status = 'confirmed'
        AND receipt_recheck_at IS NULL
      ORDER BY created_at ASC
    `).all(vaultAddress.toLowerCase(), operatorAddress.toLowerCase(), nonce) as Record<string, unknown>[];
    return rows.map(ApyxExecStore.mapVaultTx);
  }

  hasConfirmedKyberOrderCancel(vaultAddress: string, orderHash: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM apyx_vault_txs
      WHERE status = 'confirmed' AND receipt_recheck_at IS NULL AND kind = 'cancel_kyber_orders'
        AND block_number IS NOT NULL AND block_hash IS NOT NULL
        AND vault_address = ? COLLATE NOCASE
        AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(order_uids_json) THEN order_uids_json ELSE '[]' END)
                    WHERE value = ? COLLATE NOCASE)
      LIMIT 1
    `).get(vaultAddress, orderHash));
  }

  listRecentVaultTxs(limit = 15, vaultAddress?: string): ApyxVaultTxRecord[] {
    const sql = vaultAddress
      ? 'SELECT * FROM apyx_vault_txs WHERE vault_address = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM apyx_vault_txs ORDER BY created_at DESC LIMIT ?';
    const rows = (vaultAddress ? this.db.prepare(sql).all(vaultAddress.toLowerCase(), limit) : this.db.prepare(sql).all(limit)) as Record<string, unknown>[];
    return rows.map(ApyxExecStore.mapVaultTx);
  }

  /** 本机只读恢复工具可查未升级库，不能在正在运行的交易库上执行迁移。 */
  static walletTxByHash(db: DatabaseSync, hash: string): ApyxApproveTxRecord | ApyxVaultTxRecord {
    const approve = db.prepare('SELECT * FROM apyx_approve_txs WHERE tx_hash = ?').get(hash);
    const hasVault = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'apyx_vault_txs'").get();
    const vault = hasVault && db.prepare('SELECT * FROM apyx_vault_txs WHERE tx_hash = ?').get(hash);
    if (approve && vault) throw new Error('同一哈希关联了两类钱包记录，请按链上交易人工核实');
    if (approve) return ApyxExecStore.mapApprove(approve);
    if (vault) return ApyxExecStore.mapVaultTx(vault);
    throw new Error('本地交易库没有该原哈希');
  }

  // ---- CoW Orders ----

  private mapCowOrder(r: Record<string, unknown>): ApyxCowOrderRecord {
    return {
      orderUid: String(r.order_uid),
      binanceAccountKey: r.binance_account_key as string | null,
      mode: r.mode as ApyxExecMode,
      walletMode: (r.wallet_mode === 'vault' ? 'vault' : 'eoa') as ApyxWalletMode,
      vaultAddress: r.vault_address === null || r.vault_address === undefined ? null : String(r.vault_address),
      signingScheme: r.signing_scheme === 'eip1271' ? 'eip1271' : 'eip712',
      operatorAddress: r.operator_address === null || r.operator_address === undefined ? null : String(r.operator_address),
      vaultEpoch: r.vault_epoch === null || r.vault_epoch === undefined ? null : String(r.vault_epoch),
      side: r.side as ApyxCowOrderRecord['side'],
      baseAsset: (r.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      entryVaultRate: r.entry_vault_rate === null || r.entry_vault_rate === undefined ? null : Number(r.entry_vault_rate),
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
      rolloverState: r.rollover_state === 'natural_expired' || r.rollover_state === 'eoa_rollover_canceled'
        ? r.rollover_state
        : null,
      provisionalState: r.provisional_state === 'provisional_hedging'
        || r.provisional_state === 'provisional_hedged'
        || r.provisional_state === 'finalized'
        || r.provisional_state === 'reorg_reverted'
        ? r.provisional_state as CowProvisionalState
        : null,
      provisionalBlockNumber: r.provisional_block_number === null || r.provisional_block_number === undefined
        ? null
        : Number(r.provisional_block_number),
      provisionalBlockHash: r.provisional_block_hash === null || r.provisional_block_hash === undefined
        ? null
        : String(r.provisional_block_hash),
      provisionalSellRaw: r.provisional_sell_raw === null || r.provisional_sell_raw === undefined
        ? null
        : String(r.provisional_sell_raw),
      provisionalBuyRaw: r.provisional_buy_raw === null || r.provisional_buy_raw === undefined
        ? null
        : String(r.provisional_buy_raw),
      finalizedProofVersion: r.finalized_proof_version === null || r.finalized_proof_version === undefined
        ? null
        : Number(r.finalized_proof_version),
      finalizedBlockHash: r.finalized_block_hash === null || r.finalized_block_hash === undefined
        ? null
        : String(r.finalized_block_hash),
      finalizedAnchorHash: r.finalized_anchor_hash === null || r.finalized_anchor_hash === undefined
        ? null
        : String(r.finalized_anchor_hash),
      error: r.error === null ? null : String(r.error),
    };
  }

  insertCowOrder(rec: ApyxCowOrderInsert): boolean {
    const walletMode: ApyxWalletMode = rec.walletMode ?? 'eoa';
    const vaultAddress = rec.vaultAddress ?? null;
    const signingScheme = rec.signingScheme ?? (walletMode === 'vault' ? 'eip1271' : 'eip712');
    const operatorAddress = rec.operatorAddress ?? null;
    const vaultEpoch = rec.vaultEpoch ?? null;
    const insert = this.db.prepare(`
      INSERT INTO apyx_cow_orders (
        order_uid, mode, wallet_mode, vault_address, signing_scheme, operator_address, vault_epoch,
        side, base_asset, entry_vault_rate, tier_index, position_id, owner, sell_token, buy_token,
        sell_amount_raw, buy_amount_raw, executed_sell_raw, executed_buy_raw, accounted_apx_raw,
        limit_price_usd, anchor_cr_at_create, discount_pct, valid_to, status, created_at, updated_at, cancel_requested_at, error, binance_account_key
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE ? = 0 OR NOT EXISTS (SELECT 1 FROM apyx_cow_orphan_queue WHERE owner = ? AND wallet_mode = ? AND order_uid = ?)
      ON CONFLICT(order_uid) DO NOTHING
    `).run(
      rec.orderUid, rec.mode, walletMode, vaultAddress, signingScheme, operatorAddress, vaultEpoch,
      rec.side, rec.baseAsset ?? 'apxUSD', rec.entryVaultRate ?? null, rec.tierIndex, rec.positionId, rec.owner, rec.sellToken, rec.buyToken,
      rec.sellAmountRaw, rec.buyAmountRaw, rec.executedSellRaw, rec.executedBuyRaw, rec.accountedApxRaw,
      rec.limitPriceUsd, rec.anchorCrAtCreate, rec.discountPct, rec.validTo, rec.status, rec.createdAt, rec.updatedAt,
      rec.cancelRequestedAt, rec.error, rec.binanceAccountKey ?? null,
      Number(rec.mode === 'live' && rec.status === 'prepared'), rec.owner, walletMode, rec.orderUid,
    );
    return insert.changes === 1;
  }

  /** 查单与撤单均可能在等待 I/O 时被成交认领赶超，迟到的状态不能改写终态或记账字段。 */
  updateCowOrder(rec: ApyxCowOrderRecord): void {
    this.db.prepare(`
      UPDATE apyx_cow_orders SET status = ?, updated_at = ?, cancel_requested_at = ?, error = ?
      WHERE order_uid = ? AND status IN ('prepared', 'open', 'canceling', 'unknown')
        AND NOT (status = 'canceling' AND ? IN ('open', 'unknown'))
    `).run(rec.status, rec.updatedAt, rec.cancelRequestedAt, rec.error, rec.orderUid, rec.status);
  }

  /** 仅允许对当前 open 且未发起过撤单的买单原子写入 natural_expired 接力标记，严防 prepared/unknown/canceling 与退出卖单被漂白。 */
  markCowNaturalExpired(orderUid: string): boolean {
    const res = this.db.prepare(`
      UPDATE apyx_cow_orders
      SET rollover_state = 'natural_expired'
      WHERE order_uid = ? AND side = 'buy_apx' AND status = 'open' AND cancel_requested_at IS NULL AND rollover_state IS NULL
    `).run(orderUid.toLowerCase());
    return res.changes === 1;
  }

  /** EOA 接力新单确认 open 后，原子将原 open 旧单转入 canceling 并落盘 eoa_rollover_canceled 标记。 */
  markCowEoaRolloverCanceling(orderUid: string, updatedAt: number, error: string): boolean {
    const res = this.db.prepare(`
      UPDATE apyx_cow_orders
      SET status = 'canceling', rollover_state = 'eoa_rollover_canceled', updated_at = ?, error = ?
      WHERE order_uid = ? AND mode = 'live' AND wallet_mode = 'eoa' AND status = 'open' AND cancel_requested_at IS NULL AND rollover_state IS NULL
    `).run(updatedAt, error, orderUid.toLowerCase());
    return res.changes === 1;
  }

  /** 每轮只取一批旧归档。已核清的区块哈希与终态一同落盘，重启后从余项继续。 */
  unverifiedArchivedCowOrders(limit: number): ApyxCowOrderRecord[] {
    const rows = this.db.prepare(`
      SELECT o.* FROM apyx_cow_orders o WHERE o.mode = 'live' AND o.finalized_proof_version IS NOT 1
        AND o.status IN ('canceled', 'expired', 'filled', 'rejected')
        AND (o.status <> 'rejected' OR o.archive_origin IS NOT NULL)
        AND (o.status <> 'filled' OR EXISTS (SELECT 1 FROM apyx_positions p WHERE p.id = o.position_id AND p.status <> 'closed'))
      ORDER BY o.updated_at, o.order_uid LIMIT ?
    `).all(limit);
    return rows.map(r => this.mapCowOrder(r));
  }

  flagReportedRejectedCowOrder(uid: string): void {
    this.db.prepare("UPDATE apyx_cow_orders SET archive_origin = 'rejected' WHERE order_uid = ? AND status = 'rejected' AND archive_origin IS NULL AND finalized_proof_version IS NOT 1").run(uid);
  }

  resumeArchivedCowOrder(order: ApyxCowOrderRecord, now: number): void {
    this.db.prepare(`UPDATE apyx_cow_orders SET archive_origin = status, status = 'canceling', cancel_requested_at = NULL,
      updated_at = ?, error = '旧归档缺少最终链证明，恢复跟踪并核实撤单' WHERE order_uid = ? AND status = ?
      AND finalized_proof_version IS NOT 1`).run(now, order.orderUid, order.status);
  }

  wasArchivedCowOrder(uid: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM apyx_cow_orders WHERE order_uid = ? AND archive_origin IS NOT NULL').get(uid);
  }

  hasFinalizedCowFill(uid: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM apyx_cow_orders WHERE order_uid = ? AND status = 'filled'
      AND finalized_proof_version = 1 AND finalized_block_hash IS NOT NULL AND finalized_anchor_hash IS NOT NULL`).get(uid));
  }

  private kyberBuyEvidence(pos: ApyxPositionRecord): 'verified' | 'pending' | 'reverted' | 'missing' {
    const rows = this.db.prepare(`SELECT f.state, f.making_amount_raw, f.taking_amount_raw, ${kyberBuySourceColumns}
      FROM apyx_kyber_fill_events f LEFT JOIN apyx_kyber_orders o ON o.order_hash = f.order_hash
      WHERE f.position_id = ?`).all(pos.id);
    // 旧账可能只关联了触发合仓的最后一笔碎单。先核对组成整仓的两种资产，才能授权整仓操作。
    let making = 0n, taking = 0n;
    for (const row of rows) {
      if (!matchesKyberBuySource(row, pos)) return 'missing';
      const spent = BigInt(String(row.making_amount_raw)), bought = BigInt(String(row.taking_amount_raw));
      if (spent <= 0n || bought <= 0n) return 'missing';
      making += spent;
      taking += bought;
    }
    if (!rows.length || making !== BigInt(pos.entryUsdcRaw) || taking !== BigInt(pos.apxQtyRaw)) return 'missing';
    if (rows.every(row => row.state === 'finalized')) return 'verified';
    if (rows.every(row => row.state === 'reorg_reverted')) return 'reverted';
    return rows.every(row => row.state === 'finalized' || row.state === 'dust_accumulated'
      || row.state === 'provisional_hedging' || row.state === 'provisional_hedged') ? 'pending' : 'missing';
  }

  positionFillState(pos: ApyxPositionRecord): 'verified' | 'pending' | 'missing' {
    if (pos.mode !== 'live') return 'verified';
    if (pos.venue === 'kyber') {
      const buy = this.kyberBuyEvidence(pos);
      if (buy !== 'verified') return buy === 'pending' ? buy : 'missing';
      const pendingCowSell = this.db.prepare(
        `SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND mode = 'live'
         AND ((status = 'filled' AND finalized_proof_version IS NOT 1)
           OR (status IN ('prepared', 'open', 'canceling', 'unknown')
             AND provisional_state IN ('provisional_hedging', 'provisional_hedged')))
         LIMIT 1`,
      ).get(pos.id);
      if (pendingCowSell) return 'pending';
      return 'verified';
    }
    const pending = this.db.prepare(
      `SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND mode = 'live'
       AND ((status = 'filled' AND finalized_proof_version IS NOT 1)
         OR (status IN ('prepared', 'open', 'canceling', 'unknown')
           AND provisional_state IN ('provisional_hedging', 'provisional_hedged')))
       LIMIT 1`,
    ).get(pos.id);
    if (pending) return 'pending';
    return this.originalBuyForPosition(pos, true) ? 'verified' : 'missing';
  }

  /** P0-3：是否存在未终局的 2 确认预对冲/预平空买单或卖单（无论是否 forceClose 均禁止提前结仓）。 */
  hasActiveProvisionalOrderForPosition(positionId: string): boolean {
    const cowRow = this.db.prepare(
      `SELECT 1 FROM apyx_cow_orders WHERE position_id = ?
       AND provisional_state IN ('provisional_hedging', 'provisional_hedged') LIMIT 1`,
    ).get(positionId);
    if (cowRow) return true;
    const kyberRow = this.db.prepare(
      `SELECT 1 FROM apyx_kyber_fill_events WHERE position_id = ?
       AND state IN ('provisional_hedging', 'provisional_hedged', 'dust_accumulated') LIMIT 1`,
    ).get(positionId);
    return Boolean(kyberRow);
  }

  hasRevertedFillForPosition(positionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND provisional_state = 'reorg_reverted'
      UNION ALL SELECT 1 FROM apyx_kyber_fill_events WHERE position_id = ? AND state = 'reorg_reverted' LIMIT 1`).get(positionId, positionId));
  }

  hasUnsettledExitOrder(pos: ApyxPositionRecord): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND mode = ? AND side = 'sell_apx'
      AND (status IN ('prepared', 'open', 'canceling', 'unknown', 'attention')
        OR (mode = 'live' AND finalized_proof_version IS NOT 1
          AND (status IN ('canceled', 'expired', 'filled') OR (status = 'rejected' AND archive_origin IS NOT NULL)))) LIMIT 1`)
      .get(pos.id, pos.mode));
  }

  attentionExitOrders(owner: string): ApyxCowOrderRecord[] {
    const rows = this.db.prepare(`SELECT o.* FROM apyx_cow_orders o JOIN apyx_positions p ON p.id = o.position_id
      WHERE p.status = 'attention' AND p.mode = 'live' AND o.mode = p.mode AND o.status = 'attention' AND o.side = 'sell_apx'
        AND lower(o.owner) = ? AND lower(p.trading_address) = ? AND o.wallet_mode = p.wallet_mode
        AND o.binance_account_key = p.binance_account_key AND o.provisional_state IS NULL AND o.finalized_proof_version IS NOT 1
        AND o.accounted_apx_raw = '0' AND o.executed_sell_raw = '0' AND o.executed_buy_raw = '0'`).all(owner, owner);
    return rows.map(row => this.mapCowOrder(row));
  }

  /** P0-3 / P1-2：核验该实盘仓位的原买单已 finalized 且存在活跃 2 确认预平空卖单（仅放行卖单预平空减险，不放行结仓或新卖单）。 */
  hasVerifiedBuyWithProvisionalSell(pos: ApyxPositionRecord): boolean {
    if (pos.mode !== 'live') return false;
    if (pos.venue === 'kyber') {
      return this.kyberBuyEvidence(pos) === 'verified' && this.provisionalSoldApxRawForPosition(pos) > 0n;
    }
    const buyOrUnfinalizedPending = this.db.prepare(
      `SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND mode = 'live'
       AND ((status = 'filled' AND finalized_proof_version IS NOT 1)
         OR (side = 'buy_apx' AND status IN ('prepared', 'open', 'canceling', 'unknown')
           AND provisional_state IN ('provisional_hedging', 'provisional_hedged')))
       LIMIT 1`,
    ).get(pos.id);
    if (buyOrUnfinalizedPending) return false;
    return Boolean(this.originalBuyForPosition(pos, true)) && this.provisionalSoldApxRawForPosition(pos) > 0n;
  }

  /** 红线 #2：核验该仓位存在已原子落盘的 2 确认快轨预对冲买单（仅用于授权预对冲开空，绝不放行卖单或结仓）。 */
  hasProvisionalBuyFill(pos: ApyxPositionRecord): boolean {
    if (pos.mode !== 'live') return false;
    if (pos.venue === 'kyber') {
      return this.kyberBuyEvidence(pos) === 'pending';
    }
    const rows = this.db.prepare(
      `SELECT * FROM apyx_cow_orders WHERE position_id = ? AND side = 'buy_apx' AND mode = 'live'
       AND provisional_state IN ('provisional_hedging', 'provisional_hedged') LIMIT 2`,
    ).all(pos.id) as Record<string, unknown>[];
    if (rows.length !== 1) return false;
    const buy = this.mapCowOrder(rows[0]!);
    return buy.tierIndex !== null
      && buy.provisionalBlockHash != null
      && buy.provisionalSellRaw != null
      && buy.provisionalBuyRaw != null
      && BigInt(buy.provisionalSellRaw) === BigInt(buy.sellAmountRaw)
      && BigInt(buy.provisionalBuyRaw) >= BigInt(buy.buyAmountRaw)
      && BigInt(buy.provisionalSellRaw) === BigInt(pos.entryUsdcRaw)
      && BigInt(buy.provisionalBuyRaw) === BigInt(pos.apxQtyRaw);
  }

  /** 红线 #2 (d)：核验该仓位因 >2 块重组否定成交需要自动 reduceOnly 平清预对冲空单。 */
  hasProvisionalReorgUnwind(pos: ApyxPositionRecord): boolean {
    if (pos.mode !== 'live') return false;
    if (pos.venue === 'kyber') {
      return this.kyberBuyEvidence(pos) === 'reverted';
    }
    const row = this.db.prepare(
      `SELECT 1 FROM apyx_cow_orders WHERE position_id = ? AND side = 'buy_apx' AND mode = 'live'
       AND provisional_state = 'reorg_reverted' LIMIT 1`,
    ).get(pos.id);
    return Boolean(row);
  }

  /** 红线 #2：汇总该仓位已 2 确认预对冲但尚未 finalized 的卖单 apxUSD 原始数量（不提前改写 pos.apxSoldRaw）。 */
  provisionalSoldApxRawForPosition(pos: ApyxPositionRecord): bigint {
    if (pos.mode !== 'live') return 0n;
    const rows = this.db.prepare(
      `SELECT provisional_sell_raw FROM apyx_cow_orders WHERE position_id = ? AND side = 'sell_apx' AND mode = 'live'
       AND status IN ('prepared', 'open', 'canceling', 'unknown')
       AND provisional_state IN ('provisional_hedging', 'provisional_hedged')
       AND provisional_sell_raw IS NOT NULL`,
    ).all(pos.id) as { provisional_sell_raw: string }[];
    let sum = 0n;
    for (const r of rows) {
      sum += BigInt(r.provisional_sell_raw);
    }
    return sum;
  }

  deferArchivedCowOrder(order: ApyxCowOrderRecord, now: number, reason: string): boolean {
    const result = this.db.prepare(`UPDATE apyx_cow_orders SET updated_at = ?, error = ? WHERE order_uid = ?
      AND status = ? AND finalized_proof_version IS NOT 1`).run(now, reason, order.orderUid, order.status);
    return result.changes > 0;
  }

  enqueueCowOrphans(owner: string, mode: ApyxWalletMode, uids: Iterable<string>): void {
    this.tx(() => {
      const insert = this.db.prepare('INSERT INTO apyx_cow_orphan_queue(owner, wallet_mode, order_uid) VALUES (?, ?, ?) ON CONFLICT(owner, wallet_mode, order_uid) DO NOTHING');
      for (const uid of uids) insert.run(owner, mode, uid);
    });
  }

  pendingCowOrphans(owner: string, mode: ApyxWalletMode, limit: number): { uid: string; error: string | null }[] {
    return this.db.prepare('SELECT order_uid AS uid, error FROM apyx_cow_orphan_queue WHERE owner = ? AND wallet_mode = ? ORDER BY seq LIMIT ?')
      .all(owner, mode, limit) as { uid: string; error: string | null }[];
  }

  /** 先排到队尾再发 RPC；进程即使中断，同一 UID 也不会一直排在后续工作之前。 */
  rotateCowOrphan(owner: string, mode: ApyxWalletMode, uid: string): void {
    this.db.prepare(`UPDATE apyx_cow_orphan_queue SET seq = (SELECT MAX(seq) + 1 FROM apyx_cow_orphan_queue)
      WHERE owner = ? AND wallet_mode = ? AND order_uid = ?`).run(owner, mode, uid);
  }

  finishCowOrphanCheck(owner: string, mode: ApyxWalletMode, uid: string, error: string | null): void {
    if (error === null) {
      this.db.prepare('DELETE FROM apyx_cow_orphan_queue WHERE owner = ? AND wallet_mode = ? AND order_uid = ?').run(owner, mode, uid);
    } else {
      this.db.prepare('UPDATE apyx_cow_orphan_queue SET error = ? WHERE owner = ? AND wallet_mode = ? AND order_uid = ?').run(error, owner, mode, uid);
    }
  }

  private clearCowProof(uid: string): void {
    this.db.prepare('DELETE FROM apyx_exec_meta WHERE key IN (?, ?)').run(cowProofKey(uid, 'expiry'), cowProofKey(uid, 'trade'));
  }

  confirmCowArchive(
    order: ApyxCowOrderRecord,
    status: 'canceled' | 'expired' | 'filled',
    proof: CowBlockProof,
    now: number,
  ): boolean {
    return this.tx(() => {
      const saved = this.db.prepare(`UPDATE apyx_cow_orders SET status = ?, finalized_block_hash = ?, finalized_anchor_hash = ?, finalized_proof_version = 1,
        provisional_state = CASE WHEN provisional_state IN ('provisional_hedging', 'provisional_hedged') THEN NULL ELSE provisional_state END,
        updated_at = ?, error = NULL
        WHERE order_uid = ? AND status = ?`).run(status, proof.hash, proof.anchorHash, now, order.orderUid, order.status);
      if (saved.changes) this.clearCowProof(order.orderUid);
      return saved.changes > 0;
    });
  }

  /**
   * R3 P1：将已获主网 finalized 零成交/链上作废证明的预对冲订单在单事务内原子归档并转入 reorg_reverted，
   * 同步标记关联仓位 attention 与原因、写入持久 halt_reason 并清理 runtime_intent，杜绝归档与重组否定间的崩溃半状态。
   */
  archiveFinalizedProvisionalNegation(
    order: ApyxCowOrderRecord,
    finalStatus: 'canceled' | 'expired',
    proof: CowBlockProof,
    reason: string,
    now: number,
  ): { order: ApyxCowOrderRecord; position: ApyxPositionRecord | null; fullReason: string } | null {
    return this.tx(() => {
      const current = this.getCowOrder(order.orderUid);
      if (
        !current
        || current.status !== order.status
        || (current.provisionalState !== 'provisional_hedging' && current.provisionalState !== 'provisional_hedged')
      ) {
        return null;
      }
      const fullReason = `CoW 单 ${current.orderUid.slice(0, 12)} 预确认成交遭链上深重组否定：${reason}`;
      const saved = this.db.prepare(`
        UPDATE apyx_cow_orders
        SET status = ?,
            finalized_block_hash = ?,
            finalized_anchor_hash = ?,
            finalized_proof_version = 1,
            provisional_state = 'reorg_reverted',
            updated_at = ?,
            error = ?
        WHERE order_uid = ? AND status = ?
          AND provisional_state IN ('provisional_hedging', 'provisional_hedged')
      `).run(finalStatus, proof.hash, proof.anchorHash, now, reason, current.orderUid, order.status);
      if (!saved.changes) return null;
      this.clearCowProof(current.orderUid);

      let nextPos = current.positionId ? this.getPosition(current.positionId) : null;
      if (nextPos && nextPos.status !== 'closed') {
        const posReason = current.side === 'sell_apx'
          ? `${fullReason}；退出卖单预平空遭重组否定，链上仍持有 apxUSD 而 STRC 空单已平清（裸多风险），请立即人工核对并重补对冲或卖出`
          : fullReason;
        nextPos = {
          ...nextPos,
          status: 'attention',
          attentionReason: posReason,
          updatedAt: now,
        };
        this.updatePosition(nextPos);
      }

      this.setMeta('halt_reason', fullReason);
      this.clearRuntimeIntent();
      return { order: this.getCowOrder(current.orderUid)!, position: nextPos, fullReason };
    });
  }

  /** R3 P1：扫描重启后需要兜底闭环的预对冲重组否定订单（已归档仍残留活跃预对冲态，或已转 reorg_reverted 但关联活跃仓尚未闭环）。 */
  listProvisionalReorgRecoveryOrders(): ApyxCowOrderRecord[] {
    const rows = this.db.prepare(`
      SELECT o.* FROM apyx_cow_orders o
      WHERE o.mode = 'live'
        AND (
          (o.status IN ('expired', 'canceled') AND o.provisional_state IN ('provisional_hedging', 'provisional_hedged'))
          OR (
            o.provisional_state = 'reorg_reverted'
            AND o.position_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM apyx_positions p WHERE p.id = o.position_id AND p.status <> 'closed')
          )
        )
      ORDER BY o.updated_at ASC, o.order_uid ASC
    `).all() as Record<string, unknown>[];
    return rows.map(r => this.mapCowOrder(r));
  }

  private saveCowAccounting(rec: ApyxCowOrderRecord, finalized?: CowBlockProof): void {
    const provisionalUpdate = finalized
      ? `CASE WHEN provisional_state IN ('provisional_hedging', 'provisional_hedged') THEN 'finalized' ELSE provisional_state END`
      : rec.status === 'attention'
        ? `CASE WHEN provisional_state IN ('provisional_hedging', 'provisional_hedged') THEN NULL ELSE provisional_state END`
        : 'provisional_state';
    this.db.prepare(`
      UPDATE apyx_cow_orders SET status = ?, executed_sell_raw = ?, executed_buy_raw = ?, accounted_apx_raw = ?,
          position_id = ?, updated_at = ?, error = ?, finalized_block_hash = COALESCE(?, finalized_block_hash),
          finalized_anchor_hash = COALESCE(?, finalized_anchor_hash), finalized_proof_version = COALESCE(?, finalized_proof_version),
          provisional_state = ${provisionalUpdate} WHERE order_uid = ?
    `).run(rec.status, rec.executedSellRaw, rec.executedBuyRaw, rec.accountedApxRaw,
      rec.positionId, rec.updatedAt, rec.error, finalized?.hash ?? null, finalized?.anchorHash ?? null, finalized ? 1 : null, rec.orderUid);
    if (finalized || rec.status === 'attention') this.clearCowProof(rec.orderUid);
  }

  getCowOrder(orderUid: string): ApyxCowOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_cow_orders WHERE order_uid = ?').get(orderUid.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapCowOrder(row) : null;
  }

  /** 旧版可能已经按部分回报建仓。恢复在途对冲前先核对仍有关联的成交与账面数量。 */
  conflictingCowFill(pos: ApyxPositionRecord): ApyxCowOrderRecord | null {
    const rows = this.db.prepare("SELECT * FROM apyx_cow_orders WHERE position_id = ? AND status = 'filled'").all(pos.id);
    for (const row of rows) {
      const order = this.mapCowOrder(row);
      const sold = BigInt(order.executedSellRaw);
      const bought = BigInt(order.executedBuyRaw);
      const isBuy = order.side === 'buy_apx';
      if (sold <= 0n || sold !== BigInt(order.sellAmountRaw) || bought <= 0n || bought < BigInt(order.buyAmountRaw)
          || BigInt(order.accountedApxRaw) !== (isBuy ? bought : sold) || order.mode !== pos.mode || order.walletMode !== pos.walletMode
          || (pos.tradingAddress !== null && pos.tradingAddress.toLowerCase() !== order.owner.toLowerCase())
          || (isBuy ? bought !== BigInt(pos.apxQtyRaw) || sold !== BigInt(pos.entryUsdcRaw)
            : sold > BigInt(pos.apxSoldRaw) || bought > BigInt(pos.exitUsdcRaw))) return order;
    }
    return null;
  }

  listTrackingCowOrders(mode?: ApyxExecMode): ApyxCowOrderRecord[] {
    const sql = mode
      ? `SELECT * FROM apyx_cow_orders WHERE mode = ? AND status IN ('prepared', 'open', 'canceling', 'unknown') ORDER BY created_at ASC`
      : `SELECT * FROM apyx_cow_orders WHERE status IN ('prepared', 'open', 'canceling', 'unknown') ORDER BY created_at ASC`;
    const rows = (mode ? this.db.prepare(sql).all(mode) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapCowOrder(r));
  }

  isUidOnlyCowCancel(uid: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM apyx_cow_orders WHERE order_uid = ? AND status = 'canceling' AND cancel_uid_only = 1").get(uid));
  }

  nextUidOnlyCowCancelAt(scope: UidOnlyCowCancelScope): number | null {
    const row = this.db.prepare(`SELECT min(cancel_uid_retry_at) AS next_at ${uidOnlyCowCancelRows}`).get(...uidOnlyCowCancelArgs(scope));
    return typeof row?.next_at === 'number' ? row.next_at : null;
  }

  pendingUidOnlyCowCancelReceipts(owner: string, now: number): { hash: string; expiresAt: number }[] {
    const rows = this.db.prepare(`WITH targets AS (
        SELECT t.vault_address, t.operator_address, t.nonce, min(o.valid_to) AS valid_to FROM apyx_vault_txs t JOIN apyx_cow_orders o
        ON lower(o.owner) = t.vault_address AND o.status = 'canceling' AND o.cancel_uid_only = 1 AND o.wallet_mode = 'vault'
        WHERE t.vault_address = ? AND t.status IN ('prepared','sent') AND t.kind IN ('invalidate_orders','bump_epoch','emergency_pause')
        AND o.valid_to > ? AND (t.kind <> 'invalidate_orders' OR o.order_uid IN (SELECT value FROM json_each(
          CASE WHEN json_valid(t.order_uids_json) THEN t.order_uids_json ELSE '[]' END)))
        GROUP BY t.vault_address, t.operator_address, t.nonce
      ) SELECT s.tx_hash, targets.valid_to FROM targets JOIN apyx_vault_txs s USING (vault_address, operator_address, nonce)
      WHERE s.status IN ('prepared','sent')`).all(owner, Math.floor(now / 1000));
    return rows.map(row => ({ hash: String(row.tx_hash), expiresAt: Number(row.valid_to) * 1000 }));
  }

  recordScopedCowCancelReceipt(tx: ApyxVaultTxRecord): void {
    if (tx.kind !== 'invalidate_orders' && tx.kind !== 'bump_epoch' && tx.kind !== 'emergency_pause') return;
    const confirmed = tx.status === 'confirmed';
    if (!confirmed && tx.status !== 'reverted' && tx.status !== 'replaced') return;
    const protection = confirmed ? 'o.cancel_requested_at IS NULL' : `o.cancel_requested_at IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM apyx_vault_txs t WHERE t.vault_address = lower(o.owner)
        AND (t.status IN ('prepared','sent') OR (t.status = 'confirmed' AND t.receipt_recheck_at IS NULL))
        AND ((t.kind IN ('bump_epoch','emergency_pause') AND o.created_at <= t.created_at)
          OR (t.kind = 'invalidate_orders' AND o.order_uid IN (SELECT value FROM json_each(
            CASE WHEN json_valid(t.order_uids_json) THEN t.order_uids_json ELSE '[]' END)))))`;
    this.db.prepare(`UPDATE apyx_cow_orders AS o SET cancel_requested_at = ? WHERE o.status = 'canceling' AND o.cancel_uid_only = 1
      AND o.wallet_mode = 'vault' AND lower(o.owner) = ? AND ${protection}
      AND ((? = 'invalidate_orders' AND o.order_uid IN (SELECT value FROM json_each(?))) OR (? <> 'invalidate_orders' AND o.created_at <= ?))`)
      .run(confirmed ? tx.updatedAt : null, lower(tx.vaultAddress), tx.kind, JSON.stringify(tx.orderUids), tx.kind, tx.createdAt);
  }

  claimUidOnlyCowCancelBatch(params: UidOnlyCowCancelScope & { limit: number; retryMs: number }): ApyxCowOrderRecord[] {
    const { now, retryMs } = params;
    const due = this.db.prepare(`SELECT order_uid ${uidOnlyCowCancelRows} AND cancel_uid_retry_at <= ?
      ORDER BY cancel_uid_retry_at, valid_to, created_at, order_uid LIMIT ?`).all(...uidOnlyCowCancelArgs(params), now, params.limit);
    if (!due.length) return [];
    // 先预留当前批次。另一个入口或重启只会拿到仍未认领的 UID，临期失败最多等剩余时间的一半。
    return this.db.prepare(`UPDATE apyx_cow_orders SET cancel_uid_retry_at = ? + max(1000, min(?, (valid_to * 1000 - ?) / 2))
      WHERE order_uid IN (SELECT value FROM json_each(?)) AND status = 'canceling' AND cancel_requested_at IS NULL
        AND cancel_uid_retry_at <= ? AND (provisional_state IS NULL OR provisional_state = 'reorg_reverted')
      RETURNING *`).all(now, retryMs, now, JSON.stringify(due.map(r => r.order_uid)), now).map(row => this.mapCowOrder(row));
  }

  listRecentCowOrders(limit = 50, mode?: ApyxExecMode): ApyxCowOrderRecord[] {
    const sql = mode
      ? 'SELECT * FROM apyx_cow_orders WHERE mode = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM apyx_cow_orders ORDER BY created_at DESC LIMIT ?';
    const rows = (mode ? this.db.prepare(sql).all(mode, limit) : this.db.prepare(sql).all(limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapCowOrder(r));
  }

  /** 买卖两侧在同一事务中认领整笔 FOK 和写入仓位。重复或迟到的回报不能补写差额。 */
  private claimCowFill(params: CowFillClaim, side: CowOrderSide): ClaimCowFillResult | null {
    const order = this.getCowOrder(params.orderUid);
    if (!order || !isTrackingCowStatus(order.status)) return null;
    const sold = BigInt(params.executedSellRaw);
    const bought = BigInt(params.executedBuyRaw);
    if (order.side !== side || sold <= 0n || sold !== BigInt(order.sellAmountRaw) || bought <= 0n || bought < BigInt(order.buyAmountRaw)
        || BigInt(order.accountedApxRaw) !== 0n || BigInt(order.executedSellRaw) !== 0n || BigInt(order.executedBuyRaw) !== 0n) {
      throw new Error('CoW FOK 成交与本地数量或已记账记录冲突');
    }
    const deltaApxRaw = side === 'buy_apx' ? bought : sold;
    const filled: ApyxCowOrderRecord = { ...order, status: 'filled', executedSellRaw: sold.toString(), executedBuyRaw: bought.toString(),
      accountedApxRaw: deltaApxRaw.toString(), updatedAt: params.updatedAt, error: null };
    this.saveCowAccounting(filled, params.finalized);
    return { order: filled, deltaApxRaw, deltaUsdcRaw: side === 'buy_apx' ? sold : bought };
  }

  claimBuyFillAndOpenPosition(params: CowFillClaim & { positionId: string; hedgeRatio: number }): (ClaimCowFillResult & { position: ApyxPositionRecord }) | null {
    return this.tx(() => {
      const claim = this.claimCowFill(params, 'buy_apx');
      if (!claim) return null;
      if (claim.order.positionId) throw new Error('CoW 买单已关联持仓，须核对先前的记账');
      const pos: ApyxPositionRecord = {
        id: params.positionId,
        mode: claim.order.mode,
        walletMode: claim.order.walletMode,
        vaultAddress: claim.order.vaultAddress,
        tradingAddress: claim.order.owner,
        binanceAccountKey: claim.order.binanceAccountKey,
        venue: 'cow',
        baseAsset: claim.order.baseAsset ?? 'apxUSD',
        entryVaultRate: claim.order.entryVaultRate ?? null,
        status: 'hedging',
        apxQtyRaw: claim.deltaApxRaw.toString(),
        apxSoldRaw: '0',
        entryUsdcRaw: claim.deltaUsdcRaw.toString(),
        exitUsdcRaw: '0',
        entryAvgPriceUsd: cowEntryPrice(claim.deltaUsdcRaw, claim.deltaApxRaw, claim.order.limitPriceUsd),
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
      this.saveCowAccounting(linkedOrder);
      return { ...claim, order: linkedOrder, position: pos };
    });
  }

  /**
   * 单事务原子认领卖单成交并累计持仓已卖量与回笼 USDC。
   */
  claimSellFillAndRecordExit(params: CowFillClaim): (ClaimCowFillResult & { position: ApyxPositionRecord }) | null {
    return this.tx(() => {
      const claim = this.claimCowFill(params, 'sell_apx');
      if (!claim) return null;
      const pos = claim.order.positionId ? this.positionForExecution(claim.order.positionId) : null;
      if (!pos || (pos.status !== 'hedged' && pos.status !== 'unwinding' && pos.status !== 'attention')
          || pos.mode !== claim.order.mode || pos.walletMode !== claim.order.walletMode
          || (pos.mode === 'live' && (pos.tradingAddress?.toLowerCase() !== claim.order.owner.toLowerCase()
            || (claim.order.binanceAccountKey && claim.order.binanceAccountKey !== pos.binanceAccountKey)))) {
        throw new Error('CoW 卖单缺少对应交易主体的可退出持仓');
      }

      const totalSoldApx = BigInt(pos.apxSoldRaw) + claim.deltaApxRaw;
      if (totalSoldApx > BigInt(pos.apxQtyRaw)) throw new Error('CoW 卖出量超过本地剩余持仓');
      const totalExitUsdc = BigInt(pos.exitUsdcRaw) + claim.deltaUsdcRaw;
      const soldNum = scaleBigInt(totalSoldApx, APYX_DECIMALS.apxUsd, 6);
      const exitUsdcNum = scaleBigInt(totalExitUsdc, APYX_DECIMALS.usdc, 6);
      const exitAvg = soldNum > 0 ? Math.round((exitUsdcNum / soldNum) * 1e6) / 1e6 : claim.order.limitPriceUsd;
      const updatedPos: ApyxPositionRecord = {
        ...pos,
        status: pos.status === 'attention' ? 'attention' : 'unwinding',
        apxSoldRaw: totalSoldApx.toString(),
        exitUsdcRaw: totalExitUsdc.toString(),
        exitAvgPriceUsd: exitAvg,
        updatedAt: params.updatedAt,
      };
      this.updatePosition(updatedPos);
      return { ...claim, position: updatedPos };
    });
  }

  private unaccountedExitPosition(order: ApyxCowOrderRecord, sold: string, bought: string): ApyxPositionRecord | null {
    const pos = order.positionId ? this.getPosition(order.positionId) : null;
    if (order.side !== 'sell_apx' || !pos || pos.mode !== 'live' || pos.status !== 'attention'
        || !pos.tradingAddress || !order.binanceAccountKey || order.binanceAccountKey !== pos.binanceAccountKey
        || order.provisionalState !== null || order.provisionalBlockNumber != null || order.provisionalBlockHash != null
        || order.provisionalSellRaw != null || order.provisionalBuyRaw != null
        || this.positionFillState(pos) !== 'verified' || !this.hasConfirmedSellTotal(pos)
        || BigInt(order.accountedApxRaw) !== 0n || BigInt(order.executedSellRaw) !== 0n || BigInt(order.executedBuyRaw) !== 0n
        || !matchesClaimedFill({ ...order, status: 'filled', executedSellRaw: sold, executedBuyRaw: bought, accountedApxRaw: sold }, pos)) return null;
    return pos;
  }

  archiveUnfilledExitForAttention(uid: string, proof: CowFinalizedFill, now: number): string | null {
    return this.tx(() => {
      const row = this.db.prepare(`SELECT * FROM apyx_cow_orders WHERE order_uid = ?
        AND (status IN ('prepared','open','canceling','unknown','attention','expired','canceled')
          OR (status = 'rejected' AND archive_origin IS NOT NULL)) AND finalized_proof_version IS NOT 1`).get(uid);
      if (!row || proof.orderUid !== uid) return null;
      const order = this.mapCowOrder(row);
      const expired = proof.amount === 0n && proof.coversExpiry && now >= (order.validTo + COW_EXPIRE_CHAIN_GRACE_SEC) * 1000;
      // EOA 的作废可以覆盖先前成交，金库只允许从零作废。
      const canceled = order.walletMode === 'vault' && proof.amount === COW_INVALIDATED_FILLED_AMOUNT;
      if (!expired && !canceled) return null;
      verifyStoredCowUid(order);
      const pos = this.unaccountedExitPosition(order, order.sellAmountRaw, order.buyAmountRaw);
      return pos && this.confirmCowArchive(order, canceled ? 'canceled' : 'expired', proof, now) ? pos.id : null;
    });
  }

  /** 未入账的原卖单凭最终 Trade 认领收付款，原仓的独立异常保持可见。 */
  claimExitForAttention(params: CowFillClaim & { finalized: CowBlockProof }): ApyxPositionRecord | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order) return null;
      const pos = this.unaccountedExitPosition(order, params.executedSellRaw, params.executedBuyRaw);
      if (!pos || BigInt(pos.apxSoldRaw) + BigInt(params.executedSellRaw) > BigInt(pos.apxQtyRaw)) return null;
      const restored = this.db.prepare(`UPDATE apyx_cow_orders SET status = 'canceling' WHERE order_uid = ?
        AND finalized_proof_version IS NOT 1 AND (status IN ('prepared', 'open', 'canceling', 'unknown', 'attention', 'canceled', 'expired')
          OR (archive_origin IS NOT NULL AND status = 'rejected'))`).run(order.orderUid);
      if (restored.changes !== 1) return null;
      return this.claimSellFillAndRecordExit(params)!.position;
    });
  }

  /**
   * 红线 #2 (a)（L212）：2 确认快轨预对冲——发 Binance 空单前单事务原子落盘 provisional_hedging。
   * 买单 status 保持 tracking（槽位不提前释放，L213），accounted_apx_raw 保持 '0'，等待 finalized 正式终结。
   */
  claimProvisionalBuyFill(params: {
    orderUid: string;
    positionId: string;
    hedgeRatio: number;
    executedSellRaw: string;
    executedBuyRaw: string;
    blockNumber: number;
    blockHash: string;
    updatedAt: number;
  }): { order: ApyxCowOrderRecord; position: ApyxPositionRecord; deltaApxRaw: bigint; deltaUsdcRaw: bigint } | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order || order.mode !== 'live' || order.side !== 'buy_apx' || !isTrackingCowStatus(order.status)) return null;
      if (order.provisionalState !== null || order.positionId !== null) return null;
      const sold = BigInt(params.executedSellRaw);
      const bought = BigInt(params.executedBuyRaw);
      if (sold <= 0n || sold !== BigInt(order.sellAmountRaw) || bought <= 0n || bought < BigInt(order.buyAmountRaw)
          || BigInt(order.accountedApxRaw) !== 0n) {
        throw new Error('CoW 2 确认预对冲成交量与签名条款冲突');
      }
      const pos: ApyxPositionRecord = {
        id: params.positionId,
        mode: 'live',
        walletMode: order.walletMode,
        vaultAddress: order.vaultAddress,
        tradingAddress: order.owner,
        binanceAccountKey: order.binanceAccountKey,
        venue: 'cow',
        baseAsset: order.baseAsset ?? 'apxUSD',
        entryVaultRate: order.entryVaultRate ?? null,
        status: 'provisional_hedging',
        apxQtyRaw: bought.toString(),
        apxSoldRaw: '0',
        entryUsdcRaw: sold.toString(),
        exitUsdcRaw: '0',
        entryAvgPriceUsd: cowEntryPrice(sold, bought, order.limitPriceUsd),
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
        openedAt: params.updatedAt,
        closedAt: null,
        updatedAt: params.updatedAt,
        attentionReason: null,
      };
      this.insertPosition(pos);
      const blockHashNorm = params.blockHash.toLowerCase();
      this.db.prepare(`
        UPDATE apyx_cow_orders
        SET position_id = ?, provisional_state = 'provisional_hedging',
            rollover_state = NULL,
            provisional_block_number = ?, provisional_block_hash = ?,
            provisional_sell_raw = ?, provisional_buy_raw = ?,
            updated_at = ?, error = '2 确认快轨预对冲中，等待主网 finalized 终局证明'
        WHERE order_uid = ? AND provisional_state IS NULL
      `).run(
        pos.id,
        params.blockNumber,
        blockHashNorm,
        sold.toString(),
        bought.toString(),
        params.updatedAt,
        order.orderUid,
      );
      const updatedOrder = this.getCowOrder(order.orderUid)!;
      return { order: updatedOrder, position: pos, deltaApxRaw: bought, deltaUsdcRaw: sold };
    });
  }

  /** 红线 #2 (a)：卖单 2 确认快轨预平空——发 reduceOnly 平空单前先落盘 provisional_hedging（不提前改写 apxSoldRaw 或结仓）。 */
  claimProvisionalSellFill(params: {
    orderUid: string;
    executedSellRaw: string;
    executedBuyRaw: string;
    blockNumber: number;
    blockHash: string;
    updatedAt: number;
  }): { order: ApyxCowOrderRecord; position: ApyxPositionRecord; deltaApxRaw: bigint; deltaUsdcRaw: bigint } | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order || order.mode !== 'live' || order.side !== 'sell_apx' || !isTrackingCowStatus(order.status)) return null;
      if (order.provisionalState !== null || !order.positionId) return null;
      const sold = BigInt(params.executedSellRaw);
      const bought = BigInt(params.executedBuyRaw);
      if (sold <= 0n || sold !== BigInt(order.sellAmountRaw) || bought <= 0n || bought < BigInt(order.buyAmountRaw)
          || BigInt(order.accountedApxRaw) !== 0n) {
        throw new Error('CoW 卖单 2 确认预平空成交量与签名条款冲突');
      }
      const pos = this.positionForExecution(order.positionId);
      if (!pos || (pos.status !== 'hedged' && pos.status !== 'unwinding')
          || pos.mode !== 'live' || pos.walletMode !== order.walletMode
          || pos.tradingAddress?.toLowerCase() !== order.owner.toLowerCase()
          || (order.binanceAccountKey && order.binanceAccountKey !== pos.binanceAccountKey)) {
        throw new Error('CoW 卖单缺少对应交易主体的可退出持仓');
      }
      if (BigInt(pos.apxSoldRaw) + this.provisionalSoldApxRawForPosition(pos) + sold > BigInt(pos.apxQtyRaw)) {
        throw new Error('CoW 预平空卖出量超过本地剩余持仓');
      }
      if (pos.status === 'hedged') {
        this.updatePosition({ ...pos, status: 'unwinding', updatedAt: params.updatedAt });
      }
      const blockHashNorm = params.blockHash.toLowerCase();
      this.db.prepare(`
        UPDATE apyx_cow_orders
        SET provisional_state = 'provisional_hedging',
            provisional_block_number = ?, provisional_block_hash = ?,
            provisional_sell_raw = ?, provisional_buy_raw = ?,
            updated_at = ?, error = '2 确认快轨预平空中，等待主网 finalized 终局证明'
        WHERE order_uid = ? AND provisional_state IS NULL
      `).run(
        params.blockNumber,
        blockHashNorm,
        sold.toString(),
        bought.toString(),
        params.updatedAt,
        order.orderUid,
      );
      return {
        order: this.getCowOrder(order.orderUid)!,
        position: this.getPosition(pos.id)!,
        deltaApxRaw: sold,
        deltaUsdcRaw: bought,
      };
    });
  }

  /** 红线 #2：预对冲/预平空完成后更新为 provisional_hedged（仍保持订单跟踪等待 finalized）。 */
  markProvisionalHedged(orderUid: string, positionId: string | null, updatedAt: number): void {
    this.tx(() => {
      this.db.prepare(`
        UPDATE apyx_cow_orders
        SET provisional_state = 'provisional_hedged', updated_at = ?, error = '已完成 2 确认预对冲，等待主网 finalized 终局归档'
        WHERE order_uid = ? AND provisional_state = 'provisional_hedging'
      `).run(updatedAt, orderUid.toLowerCase());
      if (positionId) {
        const pos = this.getPosition(positionId);
        if (pos && pos.status === 'provisional_hedging') {
          this.updatePosition({ ...pos, status: 'provisional_hedged', updatedAt });
        }
      }
    });
  }

  /**
   * 红线 #2 (b)(c)：主网 finalized + EIP-2935 终局证明到达时，按 orderUid 精确去重晋升已有预对冲仓位，绝不新建二号仓或双倍对冲。
   */
  finalizeProvisionalBuyFill(params: CowFillClaim & { finalized: CowBlockProof }): (ClaimCowFillResult & { position: ApyxPositionRecord; haltReason: string | null }) | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order || order.side !== 'buy_apx' || !isTrackingCowStatus(order.status)) return null;
      if (order.provisionalState !== 'provisional_hedging' && order.provisionalState !== 'provisional_hedged') return null;
      if (!order.positionId) throw new Error('预对冲买单缺少关联持仓，须人工核对');
      const sold = BigInt(params.executedSellRaw);
      const bought = BigInt(params.executedBuyRaw);
      if (order.provisionalSellRaw !== sold.toString() || !order.provisionalBuyRaw) throw new Error('预对冲买单缺少一致的 FOK 卖出量或预确认买量');
      const claim = this.claimCowFill(params, 'buy_apx');
      if (!claim) return null;
      const pos = this.getPosition(order.positionId);
      if (!pos) throw new Error('预对冲买单关联持仓不存在，须人工核对');
      let haltReason: string | null = null;
      let nextPos = pos;
      if (order.provisionalBuyRaw !== bought.toString()) {
        if (pos.status === 'closed' || !matchesClaimedFill(claim.order, pos)
            || pos.apxQtyRaw !== order.provisionalBuyRaw || pos.entryUsdcRaw !== order.provisionalSellRaw || BigInt(pos.apxSoldRaw) !== 0n) {
          throw new Error('无法将最终买量归入原预对冲持仓，须核对已有账本');
        }
        const hedgeStarted = pos.status !== 'provisional_hedging' || cmp(pos.hedgedStrcQty, '0') !== 0
          || this.listHedgesByPosition(pos.id).some(h => h.status === 'inflight' || h.status === 'unknown' || cmp(h.filledQty, '0') !== 0);
        if (hedgeStarted) {
          haltReason = `CoW 买单 ${order.orderUid.slice(0, 12)} 最终到账 ${bought} 与预确认的 ${order.provisionalBuyRaw} 不同，已保留原 STRC 对冲，请核对敞口`;
          this.setMeta('halt_reason', haltReason);
          this.clearRuntimeIntent();
          // 与停机一同提交。恢复仅需按原 UID 补撤，已送达的撤单和仍在确认的成交保留原状态。
          this.db.prepare(`UPDATE apyx_cow_orders SET cancel_uid_only = 1, status = 'canceling', updated_at = ?,
              error = CASE WHEN status = 'canceling' THEN error ELSE ? END
            WHERE mode = 'live' AND side = 'buy_apx' AND wallet_mode = ? AND lower(owner) = ?
              AND lower(vault_address) IS ? AND binance_account_key IS ? AND valid_to > ?
              AND status IN ('prepared','open','unknown','canceling') AND (provisional_state IS NULL OR provisional_state = 'reorg_reverted')`)
            .run(params.updatedAt, haltReason, order.walletMode, lower(order.owner), order.vaultAddress?.toLowerCase() ?? null,
              order.binanceAccountKey ?? pos.binanceAccountKey ?? null, Math.floor(params.updatedAt / 1000));
          // P1-D14：同 (vault, binanceAccountKey) 活跃实盘 Kyber 买单同步落盘 canceling，防止停机或崩溃重启期间继续成交扩大敞口
          if (order.walletMode === 'vault') {
            const scopeVault = (order.vaultAddress ?? order.owner).toLowerCase();
            const scopeAcct = order.binanceAccountKey ?? pos.binanceAccountKey ?? null;
            this.db.prepare(`UPDATE apyx_kyber_orders
              SET cancel_origin_status = CASE WHEN status = 'canceling' THEN cancel_origin_status ELSE status END,
                  status = 'canceling', updated_at = ?,
                  error = CASE WHEN status = 'canceling' THEN error ELSE ? END
              WHERE mode = 'live' AND side = 'buy' AND wallet_mode = 'vault'
                AND (lower(owner) = ? OR lower(vault_address) = ?)
                AND binance_account_key IS ? AND expired_at > ?
                AND status IN ('prepared','open','partial','unknown')`)
              .run(params.updatedAt, haltReason, scopeVault, scopeVault, scopeAcct, Math.floor(params.updatedAt / 1000));
          }
        }
        nextPos = { ...pos, status: hedgeStarted ? 'attention' : 'hedging', apxQtyRaw: bought.toString(),
          entryAvgPriceUsd: cowEntryPrice(sold, bought, order.limitPriceUsd), targetStrcQty: hedgeStarted ? pos.targetStrcQty : '0',
          attentionReason: haltReason, updatedAt: params.updatedAt };
      } else if (pos.status === 'provisional_hedged') {
        nextPos = { ...pos, status: 'hedged', updatedAt: params.updatedAt };
      } else if (pos.status === 'provisional_hedging') {
        nextPos = { ...pos, status: 'hedging', updatedAt: params.updatedAt };
      }
      if (nextPos !== pos) this.updatePosition(nextPos);
      return { ...claim, order: this.getCowOrder(order.orderUid)!, position: nextPos, haltReason };
    });
  }

  /** 红线 #2 (b)(c)：卖单终局证明到达时按 orderUid 精确去重结清（已有 unwoundStrcQty 不重复平空）。 */
  finalizeProvisionalSellFill(params: CowFillClaim & { finalized: CowBlockProof }): (ClaimCowFillResult & { position: ApyxPositionRecord }) | null {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order || order.side !== 'sell_apx' || !isTrackingCowStatus(order.status)) return null;
      if (order.provisionalState !== 'provisional_hedging' && order.provisionalState !== 'provisional_hedged') return null;
      const sold = BigInt(params.executedSellRaw);
      if (order.provisionalSellRaw !== sold.toString() || !order.provisionalBuyRaw) throw new Error('预平空卖单缺少一致的 FOK 卖出量或预确认买量');
      const res = this.claimSellFillAndRecordExit(params);
      if (!res) return null;
      return { ...res, order: this.getCowOrder(order.orderUid)! };
    });
  }

  /** 红线 #2 (d)：兄弟块重组后同一 CoW 结算交易重入新规范块时，刷新预确认区块高度与哈希，保留有效预对冲不误平。 */
  updateProvisionalOrderBlock(orderUid: string, blockNumber: number, blockHash: string, updatedAt: number): void {
    this.db.prepare(`
      UPDATE apyx_cow_orders
      SET provisional_block_number = ?, provisional_block_hash = ?, updated_at = ?
      WHERE order_uid = ? AND provisional_state IN ('provisional_hedging', 'provisional_hedged')
    `).run(blockNumber, blockHash.toLowerCase(), updatedAt, orderUid.toLowerCase());
  }

  /** 红线 #2 (d)：罕见 >2 块重组否定预对冲成交时原子标记 reorg_reverted、仓位异常与持久停机原因，供引擎立刻 reduceOnly 平清并停机。 */
  markProvisionalReorgReverted(orderUid: string, reason: string, updatedAt: number): { order: ApyxCowOrderRecord; position: ApyxPositionRecord | null; fullReason: string } | null {
    return this.tx(() => {
      const order = this.getCowOrder(orderUid);
      if (!order || (order.provisionalState !== 'provisional_hedging' && order.provisionalState !== 'provisional_hedged')) {
        return null;
      }
      const fullReason = `CoW 单 ${order.orderUid.slice(0, 12)} 预确认成交遭链上深重组否定：${reason}`;
      this.db.prepare(`
        UPDATE apyx_cow_orders
        SET provisional_state = 'reorg_reverted', updated_at = ?, error = ?
        WHERE order_uid = ?
      `).run(updatedAt, reason, order.orderUid);
      let pos = order.positionId ? this.getPosition(order.positionId) : null;
      if (pos && pos.status !== 'closed') {
        const posReason = order.side === 'sell_apx'
          ? `${fullReason}；退出卖单预平空遭重组否定，链上仍持有 apxUSD 而 STRC 空单已平清（裸多风险），请立即人工核对并重补对冲或卖出`
          : fullReason;
        pos = {
          ...pos,
          status: 'attention',
          attentionReason: posReason,
          updatedAt,
        };
        this.updatePosition(pos);
      }
      this.setMeta('halt_reason', fullReason);
      this.clearRuntimeIntent();
      return { order: this.getCowOrder(order.orderUid)!, position: pos, fullReason };
    });
  }

  /** 保留原账并建立一次人工核对。仅在新建异常仓且有完整核实明细时记录实际收付。 */
  recordCowFillAttention(params: {
    orderUid: string;
    previousStatus: CowOrderStatus;
    fill?: { sold: bigint; bought: bigint };
    positionId: string;
    hedgeRatio: number;
    reason: string;
    now: number;
  }): boolean {
    return this.tx(() => {
      const order = this.getCowOrder(params.orderUid);
      if (!order || order.status === 'attention' || (order.status !== params.previousStatus && !isTrackingCowStatus(order.status))) return false;
      const pos = order.positionId ? this.getPosition(order.positionId) : null;
      const updated = { ...order, status: 'attention' as const, updatedAt: params.now, error: params.reason };
      if (pos && pos.status !== 'closed') {
        const related = order.side === 'sell_apx' && order.provisionalState === null && pos.status === 'attention';
        if (!related || pos.attentionReason === null || this.canArchiveManualShortClose(pos)) {
          this.updatePosition({ ...pos, status: 'attention', attentionReason: params.reason, updatedAt: params.now });
        }
      } else {
        // 已关闭仓位保留历史账。仅有 filledAmount 时，买币数量未知，留给人工核对。
        const fill = !pos && BigInt(order.accountedApxRaw) === 0n ? params.fill : undefined;
        const isBuy = order.side === 'buy_apx';
        const apx = fill ? (isBuy ? fill.bought : fill.sold) : 0n;
        const usdc = fill ? (isBuy ? fill.sold : fill.bought) : 0n;
        const apxNum = scaleBigInt(apx, APYX_DECIMALS.apxUsd, 6);
        const price = apxNum > 0 ? Math.round(scaleBigInt(usdc, APYX_DECIMALS.usdc, 6) / apxNum * 1e6) / 1e6 : 0;
        this.insertPosition({
          id: params.positionId, mode: order.mode, walletMode: order.walletMode, vaultAddress: order.vaultAddress,
          venue: 'cow', baseAsset: order.baseAsset, entryVaultRate: order.entryVaultRate,
          tradingAddress: order.owner, status: 'attention', apxQtyRaw: apx.toString(), apxSoldRaw: isBuy ? '0' : apx.toString(),
          binanceAccountKey: order.binanceAccountKey,
          entryUsdcRaw: isBuy ? usdc.toString() : '0', exitUsdcRaw: isBuy ? '0' : usdc.toString(),
          entryAvgPriceUsd: isBuy ? price : 0, exitAvgPriceUsd: !isBuy && fill ? price : null,
          anchorCrAtEntry: order.anchorCrAtCreate, hedgeRatio: params.hedgeRatio, targetStrcQty: '0',
          hedgedStrcQty: '0', unwoundStrcQty: '0', hedgeAvgPrice: null, unwindAvgPrice: null, hedgeFeeUsd: 0,
          realizedPnlUsd: null, openedAt: params.now, closedAt: null, updatedAt: params.now, attentionReason: params.reason,
        });
        if (!pos) updated.positionId = params.positionId;
        if (fill) {
          updated.executedSellRaw = fill.sold.toString();
          updated.executedBuyRaw = fill.bought.toString();
          updated.accountedApxRaw = apx.toString();
        }
      }
      this.saveCowAccounting(updated);
      return true;
    });
  }

  // ---- Positions ----

  private mapPosition(r: Record<string, unknown>): ApyxPositionRecord {
    return {
      id: String(r.id),
      binanceAccountKey: r.binance_account_key as string | null,
      mode: r.mode as ApyxExecMode,
      walletMode: (r.wallet_mode === 'vault' ? 'vault' : 'eoa') as ApyxWalletMode,
      vaultAddress: r.vault_address === null || r.vault_address === undefined ? null : String(r.vault_address),
      tradingAddress: r.trading_address === null || r.trading_address === undefined ? null : String(r.trading_address),
      venue: (r.venue === 'kyber' ? 'kyber' : 'cow') as ApyxOrderVenue,
      baseAsset: (r.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      entryVaultRate: r.entry_vault_rate === null || r.entry_vault_rate === undefined ? null : Number(r.entry_vault_rate),
      kyberOrderHash: r.kyber_order_hash === null || r.kyber_order_hash === undefined ? null : String(r.kyber_order_hash),
      sourceFillTxHash: r.source_fill_tx_hash === null || r.source_fill_tx_hash === undefined ? null : String(r.source_fill_tx_hash),
      sourceFillLogIndex: r.source_fill_log_index === null || r.source_fill_log_index === undefined ? null : Number(r.source_fill_log_index),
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
    const venue: ApyxOrderVenue = pos.venue ?? 'cow';
    const baseAsset: ApyxBaseAsset = pos.baseAsset ?? 'apxUSD';
    const entryVaultRate = pos.entryVaultRate ?? null;
    const kyberOrderHash = pos.kyberOrderHash ?? null;
    const sourceFillTxHash = pos.sourceFillTxHash ?? null;
    const sourceFillLogIndex = pos.sourceFillLogIndex ?? null;
    this.db.prepare(`
      INSERT INTO apyx_positions (
        id, mode, wallet_mode, vault_address, trading_address, venue, base_asset, entry_vault_rate,
        kyber_order_hash, source_fill_tx_hash, source_fill_log_index, status, apx_qty_raw, apx_sold_raw, entry_usdc_raw, exit_usdc_raw,
        entry_avg_price_usd, exit_avg_price_usd, anchor_cr_at_entry, hedge_ratio,
        target_strc_qty, hedged_strc_qty, unwound_strc_qty, hedge_avg_price, unwind_avg_price,
        hedge_fee_usd, realized_pnl_usd, opened_at, closed_at, updated_at, attention_reason, binance_account_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      pos.id, pos.mode, walletMode, vaultAddress, tradingAddress, venue, baseAsset, entryVaultRate,
      kyberOrderHash, sourceFillTxHash, sourceFillLogIndex, pos.status, pos.apxQtyRaw, pos.apxSoldRaw, pos.entryUsdcRaw, pos.exitUsdcRaw,
      pos.entryAvgPriceUsd, pos.exitAvgPriceUsd, pos.anchorCrAtEntry, pos.hedgeRatio,
      pos.targetStrcQty, pos.hedgedStrcQty, pos.unwoundStrcQty, pos.hedgeAvgPrice, pos.unwindAvgPrice,
      pos.hedgeFeeUsd, pos.realizedPnlUsd, pos.openedAt, pos.closedAt, pos.updatedAt, pos.attentionReason, pos.binanceAccountKey ?? null,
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

  private originalBuyForPosition(pos: ApyxPositionRecord, requireFinalized: boolean): ApyxCowOrderRecord | null {
    const rows = this.db.prepare("SELECT * FROM apyx_cow_orders WHERE position_id = ? AND side = 'buy_apx' LIMIT 2").all(pos.id);
    if (rows.length !== 1 || (requireFinalized && (rows[0]!.finalized_proof_version !== 1 || !rows[0]!.finalized_anchor_hash || !rows[0]!.finalized_block_hash))) return null;
    const buy = this.mapCowOrder(rows[0]!);
    if (buy.tierIndex === null || !matchesClaimedFill(buy, pos)
        || BigInt(buy.executedBuyRaw) !== BigInt(pos.apxQtyRaw) || BigInt(buy.executedSellRaw) !== BigInt(pos.entryUsdcRaw)) return null;
    return buy;
  }

  /** 签单时记录的账户归属可用于查证原单；发出新交易还须经 positionFillState 核实实际收付。 */
  positionForExecution(id: string): ApyxPositionRecord | null {
    const pos = this.getPosition(id);
    if (!pos || pos.mode !== 'live' || (pos.tradingAddress && pos.binanceAccountKey)) return pos;
    const buy = this.originalBuyForPosition(pos, false);
    if (!buy) return pos;
    const owner = pos.tradingAddress ?? buy.owner.toLowerCase();
    const binding = pos.binanceAccountKey ?? buy.binanceAccountKey ?? null;
    if (owner !== pos.tradingAddress || binding !== pos.binanceAccountKey) {
      this.db.prepare('UPDATE apyx_positions SET trading_address = COALESCE(trading_address, ?), binance_account_key = COALESCE(binance_account_key, ?) WHERE id = ?')
        .run(owner, binding, id);
    }
    return { ...pos, tradingAddress: owner, binanceAccountKey: binding };
  }

  rememberManualShortClose(pos: ApyxPositionRecord): void {
    const key = 'manual_short_close:' + pos.id;
    if (this.getMeta(key) === null) this.setMeta(key, JSON.stringify([pos.mode, pos.walletMode, pos.tradingAddress?.toLowerCase(), pos.binanceAccountKey]));
  }

  hasManualShortClose(pos: ApyxPositionRecord): boolean {
    if (pos.status === 'attention' && pos.attentionReason === MANUAL_SHORT_CLOSE_REASON) this.rememberManualShortClose(pos);
    return this.getMeta('manual_short_close:' + pos.id) === JSON.stringify([pos.mode, pos.walletMode, pos.tradingAddress?.toLowerCase(), pos.binanceAccountKey]);
  }

  canArchiveManualShortClose(pos: ApyxPositionRecord): boolean {
    return pos.attentionReason === MANUAL_SHORT_CLOSE_REASON || (pos.attentionReason !== null
      && pos.attentionReason === this.getMeta('manual_close_pending_reason:' + pos.id));
  }

  rememberManualOrderWait(pos: ApyxPositionRecord, reason: string): void {
    if (this.hasManualShortClose(pos) && this.canArchiveManualShortClose(pos)) this.setMeta('manual_close_pending_reason:' + pos.id, reason);
  }

  acceptedPositionUnwinds(id: string): { request_id: string; payload_hash: string; session_id: string | null }[] {
    return this.db.prepare(`SELECT request_id, payload_hash, CASE WHEN json_valid(response_json) THEN json_extract(response_json,'$.sessionId') END AS session_id
      FROM apyx_commands WHERE operation = 'unwind' AND state = 'accepted' AND reference_kind = 'apyx-position' AND reference_id = ?`).all(id) as
      { request_id: string; payload_hash: string; session_id: string | null }[];
  }

  hasConfirmedSellTotal(pos: ApyxPositionRecord): boolean {
    const rows = this.db.prepare("SELECT * FROM apyx_cow_orders WHERE position_id = ? AND side = 'sell_apx' AND status = 'filled'").all(pos.id);
    let sold = 0n, received = 0n;
    for (const row of rows) {
      const order = this.mapCowOrder(row);
      if (row.finalized_proof_version !== 1 || !row.finalized_block_hash || !row.finalized_anchor_hash || !matchesClaimedFill(order, pos)) return false;
      sold += BigInt(order.accountedApxRaw);
      received += BigInt(order.executedBuyRaw);
    }
    const total = BigInt(pos.apxQtyRaw);
    return total > 0n && sold === BigInt(pos.apxSoldRaw) && sold <= total && received === BigInt(pos.exitUsdcRaw);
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
      `SELECT COALESCE(SUM(realized_pnl_usd), 0) AS total FROM apyx_positions WHERE mode = ? AND status IN ('closed', 'attention') AND closed_at >= ?`,
    ).get(mode, utcDayStartMs) as { total?: number } | undefined;
    return typeof row?.total === 'number' && Number.isFinite(row.total) ? row.total : 0;
  }

  /** [from, until) 内结清的实盘仓净额聚合。待核对仓写入 closed_at 时已完成退出，同样计入。 */
  liveRealizedBetween(from: number, until: number): DailyRealizedRow {
    return dailyRealizedRow(this.db.prepare(`SELECT COUNT(*) AS settled, COUNT(*) - COUNT(realized_pnl_usd) AS unpriced, 0 AS reclosed,
        COALESCE(SUM(realized_pnl_usd), 0) AS net,
        (SELECT COUNT(*) FROM apyx_positions WHERE mode = 'live' AND status <> 'closed' AND closed_at IS NULL
          AND (CAST(apx_sold_raw AS REAL) > 0 OR CAST(exit_usdc_raw AS REAL) > 0 OR CAST(unwound_strc_qty AS REAL) > 0)) AS exiting
      FROM apyx_positions WHERE mode = 'live' AND status IN ('closed', 'attention') AND closed_at >= ? AND closed_at < ?`)
      .get(from, until));
  }

  // ---- Hedges ----

  private mapHedge(r: Record<string, unknown>): ApyxHedgeRecord {
    return {
      clientOrderId: String(r.client_order_id),
      binanceAccountKey: r.binance_account_key as string | null,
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
        order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error, binance_account_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error, rec.binanceAccountKey ?? null,
    );
  }

  /** 发单前幂等落盘 inflight（兼容 Binance -1021 时钟校时后二次调用 beforeSend 刷新 sent_at）。 */
  upsertHedgeInflight(rec: ApyxHedgeRecord): void {
    const saved = this.db.prepare(`
      INSERT INTO apyx_hedges (
        client_order_id, position_id, mode, role, attempt, symbol, side, position_side, reduce_only,
        order_type, limit_price, qty, filled_qty, avg_price, fee_usd, status, remote_id, sent_at, ack_at, error, binance_account_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_order_id) DO UPDATE SET
        sent_at = excluded.sent_at
        WHERE apyx_hedges.status = 'inflight' AND apyx_hedges.remote_id IS NULL AND apyx_hedges.filled_qty = '0'
        AND NOT EXISTS (SELECT 1 FROM apyx_exec_meta WHERE key = 'strc_evidence:' || apyx_hedges.client_order_id)
        AND apyx_hedges.position_id = excluded.position_id AND apyx_hedges.binance_account_key IS excluded.binance_account_key
    `).run(
      rec.clientOrderId, rec.positionId, rec.mode, rec.role, rec.attempt, rec.symbol, rec.side,
      rec.positionSide, rec.reduceOnly ? 1 : 0, rec.orderType, rec.limitPrice, rec.qty, rec.filledQty,
      rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.sentAt, rec.ackAt, rec.error, rec.binanceAccountKey ?? null,
    );
    if (saved.changes !== 1) throw new Error('Binance 在途委托编号、状态或账户冲突，已阻止发送');
  }

  getHedge(clientOrderId: string): ApyxHedgeRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_hedges WHERE client_order_id = ?').get(clientOrderId) as Record<string, unknown> | undefined;
    return row ? this.mapHedge(row) : null;
  }

  rememberHedgeRemoteId(clientOrderId: string, accountKey: string, remoteId: string): void {
    this.db.prepare(`UPDATE apyx_hedges SET remote_id = ?
      WHERE client_order_id = ? AND binance_account_key = ? AND mode = 'live'
        AND status IN ('inflight', 'unknown') AND remote_id IS NULL
        AND COALESCE(error, '') NOT LIKE 'STRC 原单冻结%'
        AND NOT EXISTS (SELECT 1 FROM apyx_exec_meta WHERE key = 'strc_evidence:' || apyx_hedges.client_order_id)`).run(remoteId, clientOrderId, accountKey);
  }

  rejectUncreatedHedge(rec: ApyxHedgeRecord): boolean {
    if (!rec.binanceAccountKey || rec.remoteId !== null || cmp(rec.filledQty, '0') !== 0) return false;
    return this.db.prepare(`UPDATE apyx_hedges SET status = 'rejected', ack_at = ?, error = ?
      WHERE client_order_id = ? AND position_id = ? AND binance_account_key = ? AND mode = 'live'
        AND status IN ('inflight', 'unknown') AND remote_id IS NULL AND filled_qty = ?
        AND COALESCE(error, '') NOT LIKE 'STRC 原单冻结%'
        AND NOT EXISTS (SELECT 1 FROM apyx_exec_meta WHERE key = 'strc_evidence:' || apyx_hedges.client_order_id)
        AND EXISTS (SELECT 1 FROM apyx_positions p WHERE p.id = apyx_hedges.position_id
          AND p.mode = 'live' AND p.status <> 'closed' AND p.binance_account_key = apyx_hedges.binance_account_key)`)
      .run(rec.ackAt, rec.error, rec.clientOrderId, rec.positionId, rec.binanceAccountKey, rec.filledQty).changes === 1;
  }

  updateHedge(rec: ApyxHedgeRecord): void {
    this.db.prepare(`
      UPDATE apyx_hedges
      SET filled_qty = ?, avg_price = ?, fee_usd = ?, status = ?, remote_id = COALESCE(remote_id, ?), ack_at = ?, error = ?
      WHERE client_order_id = ?
    `).run(rec.filledQty, rec.avgPrice, rec.feeUsd, rec.status, rec.remoteId, rec.ackAt, rec.error, rec.clientOrderId);
  }

  /**
   * 单事务原子写入对冲单结果并按单调增量累加至所属持仓，杜绝 updateHedge 与 position 累加分裂或重复记账（L095 / L212）。
   */
  saveHedgeAndAccruePosition(rec: ApyxHedgeRecord, now: number, report?: OrderReport): { hedge: ApyxHedgeRecord; deltaQty: string } {
    // 即使后续累计成交与仓位账冲突，也要保留原账户已受理的证据，供断电后按交易所原号查询。
    if (rec.mode === 'live' && rec.binanceAccountKey && rec.remoteId) this.rememberHedgeRemoteId(rec.clientOrderId, rec.binanceAccountKey, rec.remoteId);
    return this.tx(() => {
      const existing = this.getHedge(rec.clientOrderId);
      const clearEvidence = checkStrcBooking(this, existing, rec, report);
      if (existing && (existing.positionId !== rec.positionId || existing.mode !== rec.mode || existing.role !== rec.role
        || existing.binanceAccountKey !== (rec.binanceAccountKey ?? null) || cmp(existing.qty, rec.qty) !== 0)) {
        throw new Error('STRC 委托回报与原仓位、账户或委托数量不符，须人工核对');
      }
      const prevFilled = existing ? existing.filledQty : '0';
      if (cmp(rec.filledQty, '0') < 0 || cmp(rec.filledQty, rec.qty) > 0
        || (rec.status !== 'inflight' && rec.status !== 'unknown' && cmp(rec.filledQty, prevFilled) < 0)) {
        throw new Error('STRC 终态累计成交与已见成交或原委托量冲突，须核对原单');
      }
      const prevFee = existing?.feeUsd ?? 0;
      const nextFilled = cmp(rec.filledQty, prevFilled) > 0 ? rec.filledQty : prevFilled;
      const nextFee = rec.feeUsd !== null && rec.feeUsd > prevFee ? rec.feeUsd : (existing?.feeUsd ?? rec.feeUsd);
      const saved: ApyxHedgeRecord = {
        ...rec,
        filledQty: nextFilled,
        avgPrice: cmp(rec.filledQty, prevFilled) < 0 ? existing!.avgPrice : rec.avgPrice ?? existing?.avgPrice ?? null,
        feeUsd: nextFee,
      };
      if (existing) {
        this.updateHedge(saved);
      } else {
        this.insertHedge(saved);
      }

      const deltaQty = sub(nextFilled, prevFilled);
      const deltaFee = Math.max(0, (nextFee ?? 0) - prevFee);
      if (cmp(deltaQty, '0') > 0 && !saved.avgPrice) {
        throw new Error('STRC 新增成交缺少有效成交均价，拒绝跳过仓位记账');
      }
      if (cmp(deltaQty, '0') > 0 && saved.avgPrice) {
        const savedAvgUnits = units(saved.avgPrice);
        if (savedAvgUnits <= 0n) {
          throw new Error('STRC 新增成交缺少有效成交均价，拒绝跳过仓位记账');
        }
        const pos = this.getPosition(saved.positionId);
        if (!pos || pos.mode !== rec.mode || (pos.binanceAccountKey && rec.binanceAccountKey && pos.binanceAccountKey !== rec.binanceAccountKey)) {
          throw new Error('STRC 成交缺少对应原账户与仓位，保留原单待核');
        } else {
          const unwind = saved.role === 'unwind';
          const prior = units(unwind ? pos.unwoundStrcQty : pos.hedgedStrcQty);
          const priorAvg = unwind ? pos.unwindAvgPrice : pos.hedgeAvgPrice;
          if ((prior > 0n && !priorAvg) || units(prevFilled) > prior || (units(prevFilled) > 0n && !existing?.avgPrice)) {
            throw new Error('STRC 累计回报缺少先前成交账，须人工核对');
          }
          const total = prior + units(deltaQty);
          if (unwind && total > units(pos.hedgedStrcQty)) throw new Error('STRC 平空累计将超过原仓位开空量，须人工核对');
          const prevAvgStr = existing?.avgPrice ?? null;
          const orderValueDelta = units(nextFilled) * savedAvgUnits - units(prevFilled) * units(prevAvgStr ?? '0');
          if (orderValueDelta <= 0n) {
            // P1-9 + R3 P1：Binance avgPrice 经 decimal()/fromUnits() 已去尾零，不能按 fracLen 退化为 dec=0（$1.00 容差）；
            // 强制最小 4 位小数（ulp <= $0.0001）并收紧至半 ULP 上界（units(qty)*units(price) 与 units(qty)*ulpUnits 同为 10^36 标度）
            const fracLen = (s: string): number => {
              const dot = s.indexOf('.');
              return dot === -1 ? 0 : s.length - dot - 1;
            };
            const dec = Math.min(18, Math.max(4, prevAvgStr ? fracLen(prevAvgStr) : 0, fracLen(saved.avgPrice)));
            const ulpUnits = 10n ** BigInt(18 - dec);
            const maxRoundingSlack = ((units(prevFilled) + units(nextFilled)) * ulpUnits) / 2n + 1n;
            if (-orderValueDelta > maxRoundingSlack) {
              throw new Error('STRC 新增成交量与累计成交额冲突，须人工核对');
            }
          }
          // P1-9：按同方向全部有效 apyx_hedges（含当前更新行）重算仓位加权均价，彻底消除 1 ULP 舍入倒挂与累进漂移
          const sameRoleHedges = this.listHedgesByPosition(saved.positionId)
            .filter(h => h.role === saved.role && units(h.filledQty) > 0n);
          let hedgesQty = 0n;
          let hedgesValue = 0n;
          let allHedgesValid = sameRoleHedges.length > 0;
          for (const h of sameRoleHedges) {
            if (!h.avgPrice || units(h.avgPrice) <= 0n) {
              allHedgesValid = false;
              break;
            }
            const q = units(h.filledQty);
            hedgesQty += q;
            hedgesValue += q * units(h.avgPrice);
          }
          let totalWeightedValue: bigint;
          if (allHedgesValid && hedgesQty > 0n && hedgesQty <= total) {
            const uncovered = total - hedgesQty;
            totalWeightedValue = uncovered * units(priorAvg ?? '0') + hedgesValue;
          } else {
            totalWeightedValue = prior * units(priorAvg ?? '0') + (orderValueDelta > 0n ? orderValueDelta : 0n);
          }
          if (totalWeightedValue <= 0n) {
            throw new Error('STRC 新增成交量与累计成交额冲突，须人工核对');
          }
          const average = fromUnits((totalWeightedValue + total / 2n) / total);
          this.updatePosition({ ...pos, ...(unwind ? { unwoundStrcQty: fromUnits(total), unwindAvgPrice: average }
            : { hedgedStrcQty: fromUnits(total), hedgeAvgPrice: average }),
            hedgeFeeUsd: Math.round((pos.hedgeFeeUsd + deltaFee) * 10000) / 10000, updatedAt: now });
        }
      }
      if (clearEvidence) this.setMeta(strcEvidenceKey(saved.clientOrderId), null);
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
    const keepDeployHash = rec.operation === 'vault-deploy' && rec.state === 'accepted' && rec.rejectionCode === null &&
      rec.referenceKind === 'apyx-vault-deploy' && nonzeroDeployHash(rec.referenceId);
    const insert = this.db.prepare(`
      INSERT INTO apyx_commands (
        request_id, subject, operation, state, rejection_code, reference_kind, reference_id, payload_hash, response_json, accepted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING
    `);
    const save = () => insert.run(
      rec.requestId, rec.subject, rec.operation, rec.state, rec.rejectionCode,
      rec.referenceKind, rec.referenceId, rec.payloadHash, rec.responseJson, rec.acceptedAt,
    );
    if (!keepDeployHash) { save(); return; }
    this.tx(() => {
      if (save().changes) this.enqueueUnlocatedDeploy(rec.referenceId.toLowerCase(), rec.requestId, rec.payloadHash, rec.acceptedAt);
    });
  }

  // ---- KyberSwap DSLO Orders, Fill Events & Dust Buffer ----

  private mapKyberOrder(r: Record<string, unknown>): ApyxKyberOrderRecord {
    return {
      orderHash: String(r.order_hash),
      binanceAccountKey: r.binance_account_key === null || r.binance_account_key === undefined ? null : String(r.binance_account_key),
      mode: r.mode as ApyxExecMode,
      walletMode: (r.wallet_mode === 'eoa' ? 'eoa' : 'vault') as ApyxWalletMode,
      vaultAddress: r.vault_address === null || r.vault_address === undefined ? null : String(r.vault_address),
      operatorAddress: r.operator_address === null || r.operator_address === undefined ? null : String(r.operator_address),
      baseAsset: (r.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      side: (r.side === 'sell' ? 'sell' : 'buy') as KyberOrderSide,
      tierIndex: r.tier_index === null || r.tier_index === undefined ? null : Number(r.tier_index),
      positionId: r.position_id === null || r.position_id === undefined ? null : String(r.position_id),
      owner: String(r.owner),
      makerAsset: String(r.maker_asset),
      takerAsset: String(r.taker_asset),
      makingAmountRaw: String(r.making_amount_raw),
      takingAmountRaw: String(r.taking_amount_raw),
      filledMakingRaw: String(r.filled_making_raw),
      filledTakingRaw: String(r.filled_taking_raw),
      accountedTakingRaw: String(r.accounted_taking_raw),
      feeBps: Number(r.fee_bps),
      feeConfig: String(r.fee_config),
      salt: String(r.salt),
      predicateHex: String(r.predicate_hex),
      orderJson: String(r.order_json),
      limitPriceUsd: Number(r.limit_price_usd),
      anchorCrAtCreate: Number(r.anchor_cr_at_create),
      entryVaultRate: r.entry_vault_rate === null || r.entry_vault_rate === undefined ? null : Number(r.entry_vault_rate),
      discountPct: r.discount_pct === null || r.discount_pct === undefined ? null : Number(r.discount_pct),
      expiredAt: Number(r.expired_at),
      protocolNonce: String(r.protocol_nonce),
      status: r.status as KyberOrderStatus,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      cancelRequestedAt: r.cancel_requested_at === null || r.cancel_requested_at === undefined ? null : Number(r.cancel_requested_at),
      error: r.error === null || r.error === undefined ? null : String(r.error),
    };
  }

  private mapKyberFillEvent(r: Record<string, unknown>): ApyxKyberFillEventRecord {
    return {
      txHash: String(r.tx_hash),
      logIndex: Number(r.log_index),
      orderHash: String(r.order_hash),
      baseAsset: (r.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      makingAmountRaw: String(r.making_amount_raw),
      takingAmountRaw: String(r.taking_amount_raw),
      feeAmountRaw: String(r.fee_amount_raw),
      blockNumber: Number(r.block_number),
      blockHash: String(r.block_hash),
      confirmations: Number(r.confirmations),
      state: r.state as KyberFillEventState,
      positionId: r.position_id === null || r.position_id === undefined ? null : String(r.position_id),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
      error: r.error === null || r.error === undefined ? null : String(r.error),
    };
  }

  insertKyberOrder(rec: ApyxKyberOrderRecord): boolean {
    const res = this.db.prepare(`
      INSERT INTO apyx_kyber_orders (
        order_hash, binance_account_key, mode, wallet_mode, vault_address, operator_address,
        base_asset, side, tier_index, position_id, owner, maker_asset, taker_asset,
        making_amount_raw, taking_amount_raw, filled_making_raw, filled_taking_raw, accounted_taking_raw,
        fee_bps, fee_config, salt, predicate_hex, order_json, limit_price_usd, anchor_cr_at_create,
        entry_vault_rate, discount_pct, expired_at, protocol_nonce, status, created_at, updated_at,
        cancel_requested_at, error
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(order_hash) DO NOTHING
    `).run(
      rec.orderHash.toLowerCase(),
      rec.binanceAccountKey ?? null,
      rec.mode,
      rec.walletMode,
      rec.vaultAddress,
      rec.operatorAddress,
      rec.baseAsset,
      rec.side,
      rec.tierIndex,
      rec.positionId,
      rec.owner.toLowerCase(),
      rec.makerAsset.toLowerCase(),
      rec.takerAsset.toLowerCase(),
      rec.makingAmountRaw,
      rec.takingAmountRaw,
      rec.filledMakingRaw,
      rec.filledTakingRaw,
      rec.accountedTakingRaw,
      rec.feeBps,
      rec.feeConfig,
      rec.salt,
      rec.predicateHex,
      rec.orderJson,
      rec.limitPriceUsd,
      rec.anchorCrAtCreate,
      rec.entryVaultRate,
      rec.discountPct,
      rec.expiredAt,
      rec.protocolNonce,
      rec.status,
      rec.createdAt,
      rec.updatedAt,
      rec.cancelRequestedAt,
      rec.error,
    );
    return res.changes === 1;
  }

  getKyberOrder(orderHash: string): ApyxKyberOrderRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_kyber_orders WHERE order_hash = ?').get(orderHash.toLowerCase()) as Record<string, unknown> | undefined;
    return row ? this.mapKyberOrder(row) : null;
  }

  updateKyberOrder(rec: Pick<ApyxKyberOrderRecord, 'orderHash' | 'status' | 'updatedAt' | 'cancelRequestedAt' | 'error'>): void {
    this.db.prepare(`
      UPDATE apyx_kyber_orders
      SET cancel_origin_status = CASE WHEN ? = 'canceling'
          THEN CASE WHEN status = 'canceling' THEN cancel_origin_status ELSE status END ELSE NULL END,
          status = ?, updated_at = ?, cancel_requested_at = ?, error = ?
      WHERE order_hash = ? AND status IN ('prepared', 'open', 'partial', 'canceling', 'unknown')
        AND NOT (status = 'canceling' AND ? IN ('open', 'unknown'))
    `).run(rec.status, rec.status, rec.updatedAt, rec.cancelRequestedAt, rec.error, rec.orderHash.toLowerCase(), rec.status);
  }

  /** 提交响应可以晚于撤单请求。保留撤单锁和更强的部分成交证据；P1-D17 限制 rejected 仅允许从 prepared（或 cancel_origin_status='prepared'）迁移。 */
  recordKyberSubmissionResult(rec: { orderHash: string; status: 'open' | 'unknown' | 'rejected'; updatedAt: number; error: string | null }): void {
    this.db.prepare(`
      UPDATE apyx_kyber_orders SET
        cancel_origin_status = CASE WHEN status = 'canceling' AND :result != 'rejected' THEN :result ELSE NULL END,
        status = CASE WHEN status = 'canceling' AND :result != 'rejected' THEN status ELSE :result END,
        cancel_requested_at = CASE WHEN status = 'canceling' AND :result != 'rejected' THEN cancel_requested_at ELSE NULL END,
        error = CASE WHEN status = 'canceling' AND :result != 'rejected' THEN error ELSE :error END,
        updated_at = :updatedAt
      WHERE order_hash = :hash
        AND (
          status = 'prepared'
          OR (status = 'canceling' AND cancel_origin_status = 'prepared')
          OR (:result != 'rejected' AND (
            status = 'unknown'
            OR (status = 'canceling' AND COALESCE(cancel_origin_status, 'unknown') = 'unknown')
          ))
        )
        AND CAST(filled_making_raw AS INTEGER) = 0
    `).run({ result: rec.status, error: rec.error, updatedAt: rec.updatedAt, hash: rec.orderHash.toLowerCase() });
  }

  /** 仅凭原提交响应或实际成交恢复订单。旧库的撤前状态未知时保持 unknown。 */
  rollbackKyberCancelingOrder(rec: {
    orderHash: string;
    updatedAt: number;
    error: string | null;
    requireUndelivered?: boolean;
  }): boolean {
    const r = this.db.prepare(`
      UPDATE apyx_kyber_orders
      SET status = CASE WHEN CAST(filled_making_raw AS INTEGER) > 0 THEN 'partial'
                 WHEN cancel_origin_status IN ('prepared','open','partial') THEN cancel_origin_status ELSE 'unknown' END,
          updated_at = ?, cancel_requested_at = NULL, cancel_origin_status = NULL, error = ?
      WHERE order_hash = ? AND status = 'canceling' AND (? = 0 OR cancel_requested_at IS NULL)
    `).run(rec.updatedAt, rec.error, rec.orderHash.toLowerCase(), Number(Boolean(rec.requireUndelivered)));
    return Number(r.changes ?? 0) > 0;
  }

  listActiveKyberOrders(mode?: ApyxExecMode): ApyxKyberOrderRecord[] {
    const sql = mode
      ? `SELECT * FROM apyx_kyber_orders WHERE mode = ? AND status IN ('prepared', 'open', 'partial', 'canceling', 'unknown') ORDER BY created_at DESC`
      : `SELECT * FROM apyx_kyber_orders WHERE status IN ('prepared', 'open', 'partial', 'canceling', 'unknown') ORDER BY created_at DESC`;
    const rows = (mode ? this.db.prepare(sql).all(mode) : this.db.prepare(sql).all()) as Record<string, unknown>[];
    return rows.map(r => this.mapKyberOrder(r));
  }

  /** 仅供链上核账。待核单不能重新进入报价、接力和撤单的活动集合。 */
  listLiveAttentionKyberOrders(): ApyxKyberOrderRecord[] {
    const rows = this.db.prepare("SELECT * FROM apyx_kyber_orders WHERE mode = 'live' AND status = 'attention'")
      .all() as Record<string, unknown>[];
    return rows.map(row => this.mapKyberOrder(row));
  }

  /** 旧版待核买单可能只有 owner，或尚未关联成交仓位；支持按模式与可选钱包地址检查。 */
  hasAttentionKyberOrder(modeOrVault: ApyxExecMode | string = 'live', makerAddress?: string | null): boolean {
    if (modeOrVault !== 'live' && modeOrVault !== 'observe') {
      const vault = modeOrVault;
      return Boolean(this.db.prepare(`SELECT 1 FROM apyx_kyber_orders WHERE status = 'attention' AND mode = 'live'
        AND (owner = ? COLLATE NOCASE OR vault_address = ? COLLATE NOCASE) LIMIT 1`).get(vault, vault));
    }
    if (makerAddress) {
      return Boolean(this.db.prepare(`SELECT 1 FROM apyx_kyber_orders WHERE status = 'attention' AND mode = ?
        AND (owner = ? COLLATE NOCASE OR vault_address = ? COLLATE NOCASE) LIMIT 1`).get(modeOrVault, makerAddress, makerAddress));
    }
    return Boolean(this.db.prepare(`SELECT 1 FROM apyx_kyber_orders WHERE status = 'attention' AND mode = ? LIMIT 1`).get(modeOrVault));
  }

  /** 本机超时只适用于观察单。实盘自然到期由扫描器核清，人工入口只能采用已核实的撤单。 */
  archiveAttentionKyberOrder(orderHash: string, nextStatus: 'canceled' | 'expired' | 'filled', updatedAt: number = Date.now()): boolean {
    const r = this.db.prepare(
      `UPDATE apyx_kyber_orders SET status = ?, updated_at = ? WHERE order_hash = ? AND status = 'attention'`,
    ).run(nextStatus, updatedAt, orderHash.toLowerCase());
    return Number(r.changes ?? 0) > 0;
  }

  countOpenPositionsByKyberOrder(orderHash: string, excludePositionId?: string): number {
    const hashLower = orderHash.toLowerCase();
    // P2-42（L224）：统计多单合仓在 apyx_kyber_fill_events 的全部来源关联持仓，防止误关仍有其他开放合仓的异常 Kyber 订单
    const row = (excludePositionId
      ? this.db.prepare(`
        SELECT COUNT(DISTINCT p.id) AS cnt FROM apyx_positions p
        WHERE p.status != 'closed' AND p.id != ?
          AND (
            p.kyber_order_hash = ? COLLATE NOCASE
            OR EXISTS (SELECT 1 FROM apyx_kyber_fill_events f WHERE f.position_id = p.id AND f.order_hash = ? COLLATE NOCASE)
          )
      `).get(excludePositionId, hashLower, hashLower)
      : this.db.prepare(`
        SELECT COUNT(DISTINCT p.id) AS cnt FROM apyx_positions p
        WHERE p.status != 'closed'
          AND (
            p.kyber_order_hash = ? COLLATE NOCASE
            OR EXISTS (SELECT 1 FROM apyx_kyber_fill_events f WHERE f.position_id = p.id AND f.order_hash = ? COLLATE NOCASE)
          )
      `).get(hashLower, hashLower)) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  /** P2-42 / P1-D18：返回持仓关联的全部 Kyber 订单哈希（涵盖主单与多单合仓在 apyx_kyber_fill_events 的全部来源订单）。 */
  listKyberOrderHashesForPosition(positionId: string): string[] {
    const hashes = new Set<string>();
    const pos = this.getPosition(positionId);
    if (pos?.kyberOrderHash) hashes.add(pos.kyberOrderHash.toLowerCase());
    const rows = this.db.prepare(
      'SELECT DISTINCT order_hash FROM apyx_kyber_fill_events WHERE position_id = ?',
    ).all(positionId) as Array<{ order_hash?: unknown }>;
    for (const r of rows) {
      if (typeof r.order_hash === 'string' && r.order_hash) hashes.add(r.order_hash.toLowerCase());
    }
    return [...hashes];
  }

  /** P1-D18（L224）：按持仓查询全部关联的 Kyber 成交事件（用于重启恢复多成员块哈希验真）。 */
  listKyberFillEventsByPosition(positionId: string): ApyxKyberFillEventRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM apyx_kyber_fill_events WHERE position_id = ? ORDER BY block_number ASC, log_index ASC',
    ).all(positionId) as Record<string, unknown>[];
    return rows.map(r => this.mapKyberFillEvent(r));
  }

  hasProvisionalKyberFillForOrder(orderHash: string): boolean {
    return Boolean(this.db.prepare(
      `SELECT 1 FROM apyx_kyber_fill_events WHERE order_hash = ? AND state IN ('provisional_hedging', 'provisional_hedged', 'dust_accumulated') LIMIT 1`,
    ).get(orderHash.toLowerCase()));
  }

  private ensureKyberAttentionPlaceholder(order: ApyxKyberOrderRecord, reason: string, now: number): void {
    const hashLower = order.orderHash.toLowerCase();
    const existing = this.db.prepare(
      `SELECT 1 FROM apyx_positions WHERE kyber_order_hash = ? COLLATE NOCASE AND status != 'closed' LIMIT 1`,
    ).get(hashLower);
    if (existing) return;
    this.insertPosition({
      id: `kyb-attn-${randomUUID().slice(0, 12)}`,
      mode: order.mode,
      walletMode: order.walletMode,
      vaultAddress: order.vaultAddress,
      tradingAddress: order.owner,
      binanceAccountKey: order.binanceAccountKey ?? null,
      venue: 'kyber',
      baseAsset: order.baseAsset,
      entryVaultRate: order.entryVaultRate,
      kyberOrderHash: hashLower,
      sourceFillTxHash: null,
      sourceFillLogIndex: null,
      status: 'attention',
      apxQtyRaw: '0',
      apxSoldRaw: '0',
      entryUsdcRaw: '0',
      exitUsdcRaw: '0',
      entryAvgPriceUsd: 0,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: order.anchorCrAtCreate,
      hedgeRatio: 0,
      targetStrcQty: '0',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: now,
      closedAt: null,
      updatedAt: now,
      attentionReason: reason,
    });
  }

  /** 冷启动为旧库遗留的无关联活跃仓位 attention Kyber 单补齐可核实归档的零数量占位异常仓。 */
  ensureOrphanAttentionKyberPositions(now: number): number {
    return this.tx(() => {
      const rows = this.db.prepare(
        `SELECT * FROM apyx_kyber_orders o
         WHERE o.status = 'attention'
           AND NOT EXISTS (
             SELECT 1 FROM apyx_positions p
             WHERE p.kyber_order_hash = o.order_hash COLLATE NOCASE AND p.status != 'closed'
           )`,
      ).all() as Record<string, unknown>[];
      for (const row of rows) {
        const order = this.mapKyberOrder(row);
        this.ensureKyberAttentionPlaceholder(order, order.error ?? 'Kyber 历史挂单异常待人工核对', now);
      }
      return rows.length;
    });
  }

  listRecentKyberOrders(limit = 30, mode?: ApyxExecMode): ApyxKyberOrderRecord[] {
    const sql = mode
      ? 'SELECT * FROM apyx_kyber_orders WHERE mode = ? ORDER BY created_at DESC LIMIT ?'
      : 'SELECT * FROM apyx_kyber_orders ORDER BY created_at DESC LIMIT ?';
    const rows = (mode ? this.db.prepare(sql).all(mode, limit) : this.db.prepare(sql).all(limit)) as Record<string, unknown>[];
    return rows.map(r => this.mapKyberOrder(r));
  }

  getKyberFillEvent(txHash: string, logIndex: number): ApyxKyberFillEventRecord | null {
    const row = this.db.prepare('SELECT * FROM apyx_kyber_fill_events WHERE tx_hash = ? AND log_index = ?')
      .get(txHash.toLowerCase(), logIndex) as Record<string, unknown> | undefined;
    return row ? this.mapKyberFillEvent(row) : null;
  }

  listKyberFillEventsByOrder(orderHash: string): ApyxKyberFillEventRecord[] {
    const rows = this.db.prepare('SELECT * FROM apyx_kyber_fill_events WHERE order_hash = ? ORDER BY block_number ASC, log_index ASC')
      .all(orderHash.toLowerCase()) as Record<string, unknown>[];
    return rows.map(r => this.mapKyberFillEvent(r));
  }

  listProvisionalKyberFillEvents(): ApyxKyberFillEventRecord[] {
    const rows = this.db.prepare(
      `SELECT * FROM apyx_kyber_fill_events WHERE state IN ('provisional_hedging', 'provisional_hedged', 'dust_accumulated') ORDER BY block_number ASC, log_index ASC`,
    ).all() as Record<string, unknown>[];
    return rows.map(r => this.mapKyberFillEvent(r));
  }

  /**
   * Chunk-per-Fill 原子认领（幂等主键 tx_hash + log_index）：
   * 单事务插入 apyx_kyber_fill_events、更新 apyx_kyber_orders 累计成交量，并新建独立 apyx_positions 仓位。
   */
  claimKyberFillAndOpenPosition(params: {
    orderHash: string;
    txHash: string;
    logIndex: number;
    makingAmountRaw: string;
    takingAmountRaw: string;
    feeAmountRaw: string;
    blockNumber: number;
    blockHash: string;
    confirmations: number;
    provisional: boolean;
    positionId: string;
    hedgeRatio: number;
    updatedAt: number;
  }): { order: ApyxKyberOrderRecord; fill: ApyxKyberFillEventRecord; position: ApyxPositionRecord } | null {
    return this.tx(() => {
      const txHashNorm = params.txHash.toLowerCase();
      const orderHashNorm = params.orderHash.toLowerCase();
      const existing = this.getKyberFillEvent(txHashNorm, params.logIndex);
      if (existing) return null;
      const order = this.getKyberOrder(orderHashNorm);
      if (!order) return null;
      const deltaMaking = BigInt(params.makingAmountRaw);
      const deltaTaking = BigInt(params.takingAmountRaw);
      if (deltaMaking <= 0n || deltaTaking <= 0n) {
        throw new Error('Kyber 成交事件数量必须为正整数');
      }
      const nextFilledMaking = BigInt(order.filledMakingRaw) + deltaMaking;
      const nextFilledTaking = BigInt(order.filledTakingRaw) + deltaTaking;
      const nextAccountedTaking = BigInt(order.accountedTakingRaw) + deltaTaking;
      const totalMaking = BigInt(order.makingAmountRaw);
      const nextStatus: KyberOrderStatus = order.status !== 'attention' && nextFilledMaking >= totalMaking
        ? 'filled'
        : order.status !== 'canceling' && isTrackingKyberStatus(order.status) ? 'partial' : order.status;

      const baseDecimals = order.baseAsset === 'apyUSD' ? APYX_DECIMALS.apyUsd : APYX_DECIMALS.apxUsd;
      const baseNum = scaleBigInt(deltaTaking, baseDecimals, 6);
      const usdcNum = scaleBigInt(deltaMaking, APYX_DECIMALS.usdc, 6);
      const avgPrice = baseNum > 0 ? Math.round((usdcNum / baseNum) * 1e6) / 1e6 : order.limitPriceUsd;

      const pos: ApyxPositionRecord = {
        id: params.positionId,
        mode: order.mode,
        walletMode: order.walletMode,
        vaultAddress: order.vaultAddress,
        tradingAddress: order.owner,
        binanceAccountKey: order.binanceAccountKey,
        venue: 'kyber',
        baseAsset: order.baseAsset,
        entryVaultRate: order.entryVaultRate,
        kyberOrderHash: orderHashNorm,
        sourceFillTxHash: txHashNorm,
        sourceFillLogIndex: params.logIndex,
        status: params.provisional ? 'provisional_hedging' : 'hedging',
        apxQtyRaw: deltaTaking.toString(),
        apxSoldRaw: '0',
        entryUsdcRaw: deltaMaking.toString(),
        exitUsdcRaw: '0',
        entryAvgPriceUsd: avgPrice,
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
        openedAt: params.updatedAt,
        closedAt: null,
        updatedAt: params.updatedAt,
        attentionReason: null,
      };
      this.insertPosition(pos);

      const fillState: KyberFillEventState = params.provisional ? 'provisional_hedging' : 'finalized';
      this.db.prepare(`
        INSERT INTO apyx_kyber_fill_events (
          tx_hash, log_index, order_hash, base_asset, making_amount_raw, taking_amount_raw,
          fee_amount_raw, block_number, block_hash, confirmations, state, position_id,
          created_at, updated_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        txHashNorm,
        params.logIndex,
        orderHashNorm,
        order.baseAsset,
        deltaMaking.toString(),
        deltaTaking.toString(),
        params.feeAmountRaw,
        params.blockNumber,
        params.blockHash.toLowerCase(),
        params.confirmations,
        fillState,
        pos.id,
        params.updatedAt,
        params.updatedAt,
        null,
      );

      this.db.prepare(`
        UPDATE apyx_kyber_orders
        SET filled_making_raw = ?, filled_taking_raw = ?, accounted_taking_raw = ?,
            status = ?, updated_at = ?
        WHERE order_hash = ?
      `).run(
        nextFilledMaking.toString(),
        nextFilledTaking.toString(),
        nextAccountedTaking.toString(),
        nextStatus,
        params.updatedAt,
        orderHashNorm,
      );

      return {
        order: this.getKyberOrder(orderHashNorm)!,
        fill: this.getKyberFillEvent(txHashNorm, params.logIndex)!,
        position: pos,
      };
    });
  }

  /** 旧库只存桶的合计。按入账顺序倒查，凑足本桶即停；不能跳过最近的异账户碎单去选更早的同额记录。 */
  private kyberDustMembers(order: ApyxKyberOrderRecord, qty: bigint, usdc: bigint, fee: bigint) {
    const members: { txHash: string; logIndex: number; state: KyberFillEventState; sameSource: boolean }[] = [];
    if (qty === 0n && usdc === 0n && fee === 0n) return members;
    // 直接逆读 rowid，找到本桶就停止，避免先按状态索引读完并排序所有未分配旧账。
    const rows = this.db.prepare(`SELECT f.tx_hash, f.log_index, f.state, f.making_amount_raw, f.taking_amount_raw,
      f.fee_amount_raw, ${kyberBuySourceColumns}
      FROM apyx_kyber_fill_events f NOT INDEXED JOIN apyx_kyber_orders o ON o.order_hash = f.order_hash
      WHERE o.owner = ? AND f.base_asset = ? AND f.position_id IS NULL AND f.state IN ('dust_accumulated', 'finalized')
      ORDER BY f.rowid DESC`);
    for (const row of rows.iterate(order.owner.toLowerCase(), order.baseAsset)) {
      const making = BigInt(String(row.making_amount_raw)), taking = BigInt(String(row.taking_amount_raw));
      const feeRaw = BigInt(String(row.fee_amount_raw));
      if (making <= 0n || taking <= 0n || feeRaw < 0n) return null;
      qty -= taking;
      usdc -= making;
      fee -= feeRaw;
      members.push({ txHash: String(row.tx_hash), logIndex: Number(row.log_index),
        state: row.state as KyberFillEventState, sameSource: matchesKyberBuySource(row, order) });
      if (qty === 0n && usdc === 0n && fee === 0n) return members;
      if (qty <= 0n || usdc <= 0n || fee < 0n) return null;
    }
    return null;
  }

  private buildKyberDustPosition(order: ApyxKyberOrderRecord, p: {
    positionId: string;
    hedgeRatio: number;
    totalQty: bigint;
    totalUsdc: bigint;
    sourceTxHash: string;
    sourceLogIndex: number;
    status: 'provisional_hedging' | 'hedging';
    updatedAt: number;
  }): ApyxPositionRecord {
    const baseDecimals = order.baseAsset === 'apyUSD' ? APYX_DECIMALS.apyUsd : APYX_DECIMALS.apxUsd;
    const baseNum = scaleBigInt(p.totalQty, baseDecimals, 6);
    const usdcNum = scaleBigInt(p.totalUsdc, APYX_DECIMALS.usdc, 6);
    const avgPrice = baseNum > 0 ? Math.round((usdcNum / baseNum) * 1e6) / 1e6 : order.limitPriceUsd;
    return {
      id: p.positionId,
      mode: order.mode,
      walletMode: order.walletMode,
      vaultAddress: order.vaultAddress,
      tradingAddress: order.owner,
      binanceAccountKey: order.binanceAccountKey,
      venue: 'kyber',
      baseAsset: order.baseAsset,
      entryVaultRate: order.entryVaultRate,
      kyberOrderHash: order.orderHash.toLowerCase(),
      sourceFillTxHash: p.sourceTxHash,
      sourceFillLogIndex: p.sourceLogIndex,
      status: p.status,
      apxQtyRaw: p.totalQty.toString(),
      apxSoldRaw: '0',
      entryUsdcRaw: p.totalUsdc.toString(),
      exitUsdcRaw: '0',
      entryAvgPriceUsd: avgPrice,
      exitAvgPriceUsd: null,
      anchorCrAtEntry: order.anchorCrAtCreate,
      hedgeRatio: p.hedgeRatio,
      targetStrcQty: '0',
      hedgedStrcQty: '0',
      unwoundStrcQty: '0',
      hedgeAvgPrice: null,
      unwindAvgPrice: null,
      hedgeFeeUsd: 0,
      realizedPnlUsd: null,
      openedAt: p.updatedAt,
      closedAt: null,
      updatedAt: p.updatedAt,
      attentionReason: null,
    };
  }

  /** 碎单桶的当前汇总与最新一笔成员所属订单；桶为空或成员无法定位时返回 null。 */
  kyberDustBucketAnchor(baseAsset: ApyxBaseAsset, owner: string): { dust: ApyxKyberDustRecord; order: ApyxKyberOrderRecord } | null {
    const dust = this.getKyberDust(baseAsset, owner);
    if (!dust || BigInt(dust.accumulatedQtyRaw) <= 0n || BigInt(dust.accumulatedUsdcRaw) <= 0n) return null;
    const row = this.db.prepare(`SELECT f.order_hash FROM apyx_kyber_fill_events f JOIN apyx_kyber_orders o ON o.order_hash = f.order_hash
      WHERE o.owner = ? AND f.base_asset = ? AND f.position_id IS NULL AND f.state IN ('dust_accumulated', 'finalized')
      ORDER BY f.rowid DESC LIMIT 1`).get(owner.toLowerCase(), baseAsset) as { order_hash?: unknown } | undefined;
    const order = row?.order_hash ? this.getKyberOrder(String(row.order_hash)) : null;
    return order ? { dust, order } : null;
  }

  /**
   * 碎单在 2 确认时入桶、之后晋升终局时不会再走入桶合仓判断。本方法在桶内成员全部终局、来源一致且汇总与桶余额一致时，
   * 按整桶开仓、关联全部成员并清桶；任一条件不满足时不改任何记录。调用方先按桶汇总确认可对冲。
   */
  openFinalizedKyberDustBucket(params: {
    baseAsset: ApyxBaseAsset;
    owner: string;
    positionId: string;
    hedgeRatio: number;
    updatedAt: number;
  }): ApyxPositionRecord | null {
    return this.tx(() => {
      const anchor = this.kyberDustBucketAnchor(params.baseAsset, params.owner);
      if (!anchor) return null;
      const { dust, order } = anchor;
      const totalQty = BigInt(dust.accumulatedQtyRaw);
      const totalUsdc = BigInt(dust.accumulatedUsdcRaw);
      const totalFee = BigInt(dust.accumulatedFeeRaw);
      const members = this.kyberDustMembers(order, totalQty, totalUsdc, totalFee);
      if (!members || members.length === 0) return null;
      if (!members.every(fill => fill.sameSource && fill.state === 'finalized')) return null;
      const source = members[0]!;
      const pos = this.buildKyberDustPosition(order, {
        positionId: params.positionId,
        hedgeRatio: params.hedgeRatio,
        totalQty,
        totalUsdc,
        sourceTxHash: source.txHash,
        sourceLogIndex: source.logIndex,
        status: 'hedging',
        updatedAt: params.updatedAt,
      });
      this.insertPosition(pos);
      const link = this.db.prepare(`UPDATE apyx_kyber_fill_events SET position_id = ?, updated_at = ?
        WHERE tx_hash = ? AND log_index = ? AND position_id IS NULL AND state = 'finalized'`);
      for (const fill of members) {
        if (link.run(pos.id, params.updatedAt, fill.txHash, fill.logIndex).changes !== 1) {
          throw new Error('Kyber 碎单桶成员关联失败，放弃合仓');
        }
      }
      this.db.prepare(`
        UPDATE apyx_kyber_dust_buffer
        SET accumulated_qty_raw = '0', accumulated_usdc_raw = '0', accumulated_fee_raw = '0', updated_at = ?
        WHERE base_asset = ? AND wallet_address = ?
      `).run(params.updatedAt, dust.baseAsset, dust.walletAddress);
      return pos;
    });
  }

  /** 同一事务登记碎单。达到门槛且能核实桶内所有来源时，关联这些成交，开仓并清桶。 */
  accumulateKyberDustAndMaybeOpenPosition(params: {
    orderHash: string;
    txHash: string;
    logIndex: number;
    makingAmountRaw: string;
    takingAmountRaw: string;
    feeAmountRaw: string;
    blockNumber: number;
    blockHash: string;
    confirmations: number;
    updatedAt: number;
    openPosition?: {
      positionId: string;
      hedgeRatio: number;
      provisional: boolean;
    };
  }): { order: ApyxKyberOrderRecord; fill: ApyxKyberFillEventRecord; dust: ApyxKyberDustRecord; position: ApyxPositionRecord | null } | null {
    return this.tx(() => {
      const txHashNorm = params.txHash.toLowerCase();
      const orderHashNorm = params.orderHash.toLowerCase();
      if (this.getKyberFillEvent(txHashNorm, params.logIndex)) return null;
      const order = this.getKyberOrder(orderHashNorm);
      if (!order) return null;
      const deltaMaking = BigInt(params.makingAmountRaw);
      const deltaTaking = BigInt(params.takingAmountRaw);
      const deltaFee = BigInt(params.feeAmountRaw);
      if (deltaMaking <= 0n || deltaTaking <= 0n || deltaFee < 0n) {
        throw new Error('Kyber 碎单数量须为正整数，手续费须为非负整数');
      }
      const prevDust = this.getKyberDust(order.baseAsset, order.owner);
      const totalQty = BigInt(prevDust?.accumulatedQtyRaw ?? '0') + deltaTaking;
      const totalUsdc = BigInt(prevDust?.accumulatedUsdcRaw ?? '0') + deltaMaking;
      const totalFee = BigInt(prevDust?.accumulatedFeeRaw ?? '0') + deltaFee;

      this.db.prepare(`
        INSERT INTO apyx_kyber_fill_events (
          tx_hash, log_index, order_hash, base_asset, making_amount_raw, taking_amount_raw,
          fee_amount_raw, block_number, block_hash, confirmations, state, position_id,
          created_at, updated_at, error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)
      `).run(txHashNorm, params.logIndex, orderHashNorm, order.baseAsset, deltaMaking.toString(), deltaTaking.toString(),
        deltaFee.toString(), params.blockNumber, params.blockHash.toLowerCase(), params.confirmations,
        params.openPosition?.provisional === false ? 'finalized' : 'dust_accumulated', params.updatedAt, params.updatedAt);

      let openedPos: ApyxPositionRecord | null = null;
      const members = params.openPosition ? this.kyberDustMembers(order, totalQty, totalUsdc, totalFee) : null;
      if (params.openPosition && members && members.every(fill => fill.sameSource)) {
        openedPos = this.buildKyberDustPosition(order, {
          positionId: params.openPosition.positionId,
          hedgeRatio: params.openPosition.hedgeRatio,
          totalQty,
          totalUsdc,
          sourceTxHash: txHashNorm,
          sourceLogIndex: params.logIndex,
          status: members.some(fill => fill.state !== 'finalized') ? 'provisional_hedging' : 'hedging',
          updatedAt: params.updatedAt,
        });
        this.insertPosition(openedPos);
        const link = this.db.prepare(`UPDATE apyx_kyber_fill_events SET position_id = ?, state = ?, updated_at = ?
          WHERE tx_hash = ? AND log_index = ? AND position_id IS NULL`);
        for (const fill of members) {
          const state = fill.txHash === txHashNorm && fill.logIndex === params.logIndex && params.openPosition.provisional
            ? 'provisional_hedging' : fill.state;
          link.run(openedPos.id, state, params.updatedAt, fill.txHash, fill.logIndex);
        }
      }

      this.db.prepare(`
        INSERT INTO apyx_kyber_dust_buffer (
          base_asset, wallet_address, accumulated_qty_raw, accumulated_usdc_raw, accumulated_fee_raw, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(base_asset, wallet_address) DO UPDATE SET
          accumulated_qty_raw = excluded.accumulated_qty_raw,
          accumulated_usdc_raw = excluded.accumulated_usdc_raw,
          accumulated_fee_raw = excluded.accumulated_fee_raw,
          updated_at = excluded.updated_at
      `).run(order.baseAsset, order.owner.toLowerCase(), openedPos ? '0' : totalQty.toString(),
        openedPos ? '0' : totalUsdc.toString(), openedPos ? '0' : totalFee.toString(), params.updatedAt);

      const nextFilledMaking = BigInt(order.filledMakingRaw) + deltaMaking;
      const nextFilledTaking = BigInt(order.filledTakingRaw) + deltaTaking;
      const nextAccountedTaking = BigInt(order.accountedTakingRaw) + deltaTaking;
      const totalMaking = BigInt(order.makingAmountRaw);
      const nextStatus: KyberOrderStatus = order.status !== 'attention' && nextFilledMaking >= totalMaking
        ? 'filled'
        : order.status !== 'canceling' && isTrackingKyberStatus(order.status) ? 'partial' : order.status;
      this.db.prepare(`
        UPDATE apyx_kyber_orders
        SET filled_making_raw = ?, filled_taking_raw = ?, accounted_taking_raw = ?,
            status = ?, updated_at = ?
        WHERE order_hash = ?
      `).run(
        nextFilledMaking.toString(),
        nextFilledTaking.toString(),
        nextAccountedTaking.toString(),
        nextStatus,
        params.updatedAt,
        orderHashNorm,
      );

      return {
        order: this.getKyberOrder(orderHashNorm)!,
        fill: this.getKyberFillEvent(txHashNorm, params.logIndex)!,
        dust: this.getKyberDust(order.baseAsset, order.owner)!,
        position: openedPos,
      };
    });
  }

  markKyberFillProvisionalHedged(txHash: string, logIndex: number, updatedAt: number): boolean {
    const res = this.db.prepare(`
      UPDATE apyx_kyber_fill_events
      SET state = 'provisional_hedged', updated_at = ?
      WHERE tx_hash = ? AND log_index = ? AND state = 'provisional_hedging'
    `).run(updatedAt, txHash.toLowerCase(), logIndex);
    return res.changes === 1;
  }

  promoteKyberProvisionalFill(txHash: string, logIndex: number, updatedAt: number,
    canonical?: { blockNumber: number; blockHash: string; logIndex: number }): boolean {
    return this.tx(() => {
      const fill = this.getKyberFillEvent(txHash, logIndex);
      if (!fill) return false;
      if (fill.state === 'finalized') return true;
      if (fill.state === 'reorg_reverted') return false;
      const targetLogIndex = canonical?.logIndex ?? fill.logIndex;
      const targetBlockNumber = canonical?.blockNumber ?? fill.blockNumber;
      const targetBlockHash = canonical?.blockHash?.toLowerCase() ?? fill.blockHash;
      if (targetLogIndex !== fill.logIndex) {
        // P2-44（L224）：良性重组导致 log_index 平移时，先处置目标主键占用的旧 reorg_reverted 或避免抛 UNIQUE 死循环
        const occupant = this.getKyberFillEvent(fill.txHash, targetLogIndex);
        if (occupant) {
          if (occupant.state === 'reorg_reverted' && occupant.orderHash === fill.orderHash) {
            this.db.prepare(
              `DELETE FROM apyx_kyber_fill_events WHERE tx_hash = ? AND log_index = ? AND state = 'reorg_reverted'`,
            ).run(fill.txHash, targetLogIndex);
          } else if (
            occupant.state === 'finalized'
            && occupant.orderHash === fill.orderHash
            && occupant.blockHash === targetBlockHash
            && occupant.makingAmountRaw === fill.makingAmountRaw
            && occupant.takingAmountRaw === fill.takingAmountRaw
          ) {
            return false;
          } else if (occupant.orderHash === fill.orderHash && occupant.state !== 'finalized') {
            // 同交易同单多笔成交整体平移：将尚未晋升的相邻占位行临时移至空闲负序号，避免原地 UPDATE 触发主键冲突
            const minRow = this.db.prepare(
              'SELECT MIN(log_index) AS min_idx FROM apyx_kyber_fill_events WHERE tx_hash = ?',
            ).get(fill.txHash) as { min_idx?: unknown } | undefined;
            const tempIdx = Math.min(-1, Number(minRow?.min_idx ?? 0) - 1);
            this.db.prepare(
              'UPDATE apyx_kyber_fill_events SET log_index = ?, updated_at = ? WHERE tx_hash = ? AND log_index = ?',
            ).run(tempIdx, updatedAt, fill.txHash, targetLogIndex);
            if (occupant.positionId) {
              this.db.prepare(
                'UPDATE apyx_positions SET source_fill_log_index = ?, updated_at = ? WHERE id = ? AND source_fill_tx_hash = ? AND source_fill_log_index = ?',
              ).run(tempIdx, updatedAt, occupant.positionId, fill.txHash, targetLogIndex);
            }
          } else {
            return false;
          }
        }
      }
      this.db.prepare(`
        UPDATE apyx_kyber_fill_events
        SET state = 'finalized', updated_at = ?, error = NULL, block_number = ?, block_hash = ?, log_index = ?
        WHERE tx_hash = ? AND log_index = ?
      `).run(updatedAt, targetBlockNumber, targetBlockHash, targetLogIndex, fill.txHash, fill.logIndex);
      if (fill.positionId) {
        const pos = this.getPosition(fill.positionId);
        if (canonical && canonical.logIndex !== fill.logIndex) {
          this.db.prepare(`UPDATE apyx_positions SET source_fill_log_index = ?, updated_at = ?
            WHERE id = ? AND source_fill_tx_hash = ? AND source_fill_log_index = ?`)
            .run(canonical.logIndex, updatedAt, fill.positionId, fill.txHash, fill.logIndex);
        }
        if (pos && (pos.status === 'provisional_hedged' || pos.status === 'provisional_hedging')) {
          if (this.kyberBuyEvidence(pos) !== 'verified') return true;
          const promotedStatus = pos.status === 'provisional_hedged' ? 'hedged' : 'hedging';
          this.updatePosition({ ...pos, status: promotedStatus, updatedAt });
        }
      }
      return true;
    });
  }

  revertKyberProvisionalReorg(params: {
    txHash: string;
    logIndex: number;
    reason: string;
    updatedAt: number;
  }): boolean {
    return this.tx(() => {
      const fill = this.getKyberFillEvent(params.txHash, params.logIndex);
      if (!fill || fill.state === 'reorg_reverted' || fill.state === 'finalized') return false;
      const order = this.getKyberOrder(fill.orderHash);
      const dust = order && fill.state === 'dust_accumulated' && !fill.positionId ? this.getKyberDust(order.baseAsset, order.owner) : null;
      // 先核对本桶成员，清过桶的旧成交仍会收到重组证明，但不能扣走后来累积的余额。
      const inDust = dust && order && this.kyberDustMembers(order, BigInt(dust.accumulatedQtyRaw),
        BigInt(dust.accumulatedUsdcRaw), BigInt(dust.accumulatedFeeRaw))
        ?.some(member => member.txHash === fill.txHash && member.logIndex === fill.logIndex);
      this.db.prepare(`
        UPDATE apyx_kyber_fill_events
        SET state = 'reorg_reverted', updated_at = ?, error = ?
        WHERE tx_hash = ? AND log_index = ?
      `).run(params.updatedAt, params.reason, fill.txHash, fill.logIndex);
      if (order) {
        this.setMeta(verifiedKyberCancelKey(order.orderHash), null);
        const decMaking = BigInt(fill.makingAmountRaw);
        const decTaking = BigInt(fill.takingAmountRaw);
        const curMaking = BigInt(order.filledMakingRaw);
        const curTaking = BigInt(order.filledTakingRaw);
        const curAcc = BigInt(order.accountedTakingRaw);
        const nextMaking = curMaking > decMaking ? curMaking - decMaking : 0n;
        const nextTaking = curTaking > decTaking ? curTaking - decTaking : 0n;
        const nextAcc = curAcc > decTaking ? curAcc - decTaking : 0n;
        this.db.prepare(`
          UPDATE apyx_kyber_orders
          SET filled_making_raw = ?, filled_taking_raw = ?, accounted_taking_raw = ?,
              status = 'attention', updated_at = ?, error = ?
          WHERE order_hash = ?
        `).run(nextMaking.toString(), nextTaking.toString(), nextAcc.toString(), params.updatedAt, params.reason, order.orderHash);
      }
      if (inDust && dust) {
        this.db.prepare(`
          UPDATE apyx_kyber_dust_buffer
          SET accumulated_qty_raw = ?, accumulated_usdc_raw = ?, accumulated_fee_raw = ?, updated_at = ?
          WHERE base_asset = ? AND wallet_address = ?
        `).run(
          (BigInt(dust.accumulatedQtyRaw) - BigInt(fill.takingAmountRaw)).toString(),
          (BigInt(dust.accumulatedUsdcRaw) - BigInt(fill.makingAmountRaw)).toString(),
          (BigInt(dust.accumulatedFeeRaw) - BigInt(fill.feeAmountRaw)).toString(),
          params.updatedAt, dust.baseAsset, dust.walletAddress,
        );
      }
      const pos = fill.positionId ? this.getPosition(fill.positionId) : null;
      if (pos && pos.status !== 'closed') {
        this.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: params.reason,
          updatedAt: params.updatedAt,
        });
      } else if (order) {
        this.ensureKyberAttentionPlaceholder(order, params.reason, params.updatedAt);
      }
      this.setMeta('halt_reason', params.reason);
      this.clearRuntimeIntent();
      return true;
    });
  }

  /** P0-2：规范成交已落链但订单总账守恒失配——保留真实持仓与既有空单对冲，仅标记 attention + 停机，绝不平空。 */
  markKyberConservationMismatch(params: {
    orderHash: string;
    txHash?: string | null;
    logIndex?: number | null;
    positionId?: string | null;
    reason: string;
    updatedAt: number;
  }): void {
    this.tx(() => {
      const orderHashNorm = params.orderHash.toLowerCase();
      const order = this.getKyberOrder(orderHashNorm);
      this.setMeta(verifiedKyberCancelKey(orderHashNorm), null);
      this.db.prepare(`
        UPDATE apyx_kyber_orders
        SET status = 'attention', updated_at = ?, error = ?
        WHERE order_hash = ?
      `).run(params.updatedAt, params.reason, orderHashNorm);
      if (params.txHash && params.logIndex !== null && params.logIndex !== undefined) {
        this.db.prepare(`
          UPDATE apyx_kyber_fill_events
          SET updated_at = ?, error = ?
          WHERE tx_hash = ? AND log_index = ?
        `).run(params.updatedAt, params.reason, params.txHash.toLowerCase(), params.logIndex);
      }
      const pos = params.positionId ? this.getPosition(params.positionId) : null;
      if (pos && pos.status !== 'closed') {
        this.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: params.reason,
          updatedAt: params.updatedAt,
        });
      } else if (order) {
        this.ensureKyberAttentionPlaceholder(order, params.reason, params.updatedAt);
      }
      this.setMeta('halt_reason', params.reason);
      this.clearRuntimeIntent();
    });
  }

  listKyberFillEventsByState(state: KyberFillEventState): ApyxKyberFillEventRecord[] {
    const rows = this.db.prepare(`
      SELECT * FROM apyx_kyber_fill_events
      WHERE state = ?
      ORDER BY block_number ASC, log_index ASC
    `).all(state) as Record<string, unknown>[];
    return rows.map(r => this.mapKyberFillEvent(r));
  }

  getKyberDust(baseAsset: ApyxBaseAsset, walletAddress: string): ApyxKyberDustRecord | null {
    const row = this.db.prepare(
      'SELECT * FROM apyx_kyber_dust_buffer WHERE base_asset = ? AND wallet_address = ?',
    ).get(baseAsset, walletAddress.toLowerCase()) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      baseAsset: (row.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      walletAddress: String(row.wallet_address),
      accumulatedQtyRaw: String(row.accumulated_qty_raw),
      accumulatedUsdcRaw: String(row.accumulated_usdc_raw),
      accumulatedFeeRaw: String(row.accumulated_fee_raw),
      updatedAt: Number(row.updated_at),
    };
  }

  listKyberDust(walletAddress?: string): ApyxKyberDustRecord[] {
    const rows = (walletAddress
      ? this.db.prepare('SELECT * FROM apyx_kyber_dust_buffer WHERE wallet_address = ? ORDER BY base_asset ASC').all(walletAddress.toLowerCase())
      : this.db.prepare('SELECT * FROM apyx_kyber_dust_buffer ORDER BY wallet_address ASC, base_asset ASC').all()
    ) as Record<string, unknown>[];
    return rows.map(row => ({
      baseAsset: (row.base_asset === 'apyUSD' ? 'apyUSD' : 'apxUSD') as ApyxBaseAsset,
      walletAddress: String(row.wallet_address),
      accumulatedQtyRaw: String(row.accumulated_qty_raw),
      accumulatedUsdcRaw: String(row.accumulated_usdc_raw),
      accumulatedFeeRaw: String(row.accumulated_fee_raw),
      updatedAt: Number(row.updated_at),
    }));
  }

  clearKyberDust(baseAsset: ApyxBaseAsset, walletAddress: string, updatedAt: number): void {
    this.db.prepare(`
      UPDATE apyx_kyber_dust_buffer
      SET accumulated_qty_raw = '0', accumulated_usdc_raw = '0', accumulated_fee_raw = '0', updated_at = ?
      WHERE base_asset = ? AND wallet_address = ?
    `).run(updatedAt, baseAsset, walletAddress.toLowerCase());
  }

  /** 纯只读排重键：供 analytics 外部套利剔除与 apyx-exec 重叠的链上交易和 Binance 对冲委托（L205）。 */
  listAutomatedDedupKeys(): { txHashes: string[]; binanceOrderIds: string[] } {
    const txHashes = new Set<string>();
    const addHash = (raw: unknown) => {
      if (typeof raw === 'string' && raw.trim()) txHashes.add(raw.trim().toLowerCase());
    };
    for (const r of this.db.prepare('SELECT tx_hash FROM apyx_vault_txs').all() as Array<{ tx_hash?: unknown }>) addHash(r.tx_hash);
    for (const r of this.db.prepare('SELECT tx_hash FROM apyx_approve_txs').all() as Array<{ tx_hash?: unknown }>) addHash(r.tx_hash);
    for (const r of this.db.prepare('SELECT DISTINCT tx_hash FROM apyx_kyber_fill_events').all() as Array<{ tx_hash?: unknown }>) addHash(r.tx_hash);
    for (const r of this.db.prepare('SELECT source_fill_tx_hash FROM apyx_positions WHERE source_fill_tx_hash IS NOT NULL').all() as Array<{ source_fill_tx_hash?: unknown }>) {
      addHash(r.source_fill_tx_hash);
    }

    const binanceOrderIds = new Set<string>();
    for (const r of this.db.prepare('SELECT remote_id FROM apyx_hedges WHERE remote_id IS NOT NULL').all() as Array<{ remote_id?: unknown }>) {
      if (typeof r.remote_id === 'string' && r.remote_id.trim()) binanceOrderIds.add(r.remote_id.trim());
    }
    return { txHashes: [...txHashes], binanceOrderIds: [...binanceOrderIds] };
  }
}
