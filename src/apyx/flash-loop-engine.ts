// Apyx apyUSD 单块原子循环贷执行引擎、Binance STRCUSDT 串行对冲器与低延迟区块头调度（R3）。
// 安全铁律：
// - 冷启动一律 stopped，先执行 boot 恢复（核对未结链上交易、规范块回执与未结 Binance 对冲单），严禁自动启动实盘；
// - L095 / L212：链上交易与 Binance 对冲单发往外部前必先同步落库 inflight，落库失败绝不发单；
// - L213：链上回执须校验规范 blockHash，按钱包与原 nonce 顺序结清连续回滚熔断；
// - Bundle / PrivateTx 模式全部 Builder 拒绝时严禁滑落公开内存池（防夹子与失败 Gas）；
// - L202 / L204 / L205 / L206 / L207 / L208 全量闭环，全程零外部运行时依赖。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { addressOf, keccak256 } from '../aster/eip712.ts';
import { ContractError, type AccountBinding, type Instrument, type PageCursor, type Quote } from '../contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, fromUnits, isZero, min, mul, sub, units } from '../decimal.ts';
import { hexOf, isAddress, lower, quantity, selector, toQuantity, type Hex } from '../mev/codec.ts';
import { RpcError, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import type { TradeRequestRejectionCode } from '../trade-request.ts';
import { ABI_SELECTORS, decodeAddress, decodeMorphoMarket, decodeUint256, encodeBytes32, encodeCall, encodeUint256, scaleBigInt } from './abi.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, APYX_HEDGE_SYMBOL, ETH_MAINNET_CHAIN_ID, isFlashLoopRecoveryAction, vaultHeadIsCurrent } from './contracts.ts';
import { anchorStrcRef, computeConservativeAnchor, hedgeAccountKey, idleAutoResumeView, priceAtOffsetBps } from './exec-types.ts';
import { submitFlashLoopTransaction, type BuilderEndpointResult, type SubmitFlashLoopTxResult } from './flash-loop-builder.ts';
import { decodePositionAdjustedLog } from './flash-loop-codec.ts';
import {
  buildFlashLoopOwnerCalldata,
  cleanFlashLoopWalletTemps,
  flashLoopExpectedCodeHash,
  flashLoopExpectedOwner,
  flashLoopIdentityPrivateKey,
  flashLoopMarketId,
  flashLoopOperatorAddress,
  flashLoopRpcHost,
  flashLoopVaultAddress,
  parseFlashLoopWalletRpc,
  parseFlashLoopWalletSetup,
  planFlashLoopOperatorTx,
  readFlashLoopOnchainState,
  readFlashLoopWallet,
  removeFlashLoopWallet,
  resolveFlashLoopRpcUrl,
  resolveFlashLoopWsRpcUrl,
  signFlashLoopOperatorTx,
  writeFlashLoopWallet,
  type FlashLoopOnchainStatus,
  type FlashLoopOwnerCalldataReply,
  type FlashLoopWalletFile,
  type SerializedFlashLoopGuardConfig,
} from './flash-loop-wallet.ts';
import {
  quoteBestFlashLoopRoute,
  type DirectQuoteProvider,
  type DirectSubpathKind,
  type FlashLoopRouteCandidate,
  type FlashLoopTradeDirection,
} from './flash-loop-router.ts';
import {
  ApyxFlashLoopStore,
  type FlashLoopCommandRecord,
  type FlashLoopConfigState,
  type FlashLoopHedgeRecord,
  type FlashLoopHedgeRole,
  type FlashLoopPositionRecord,
  type FlashLoopStats,
  type FlashLoopTxRecord,
  type FlashLoopUnlockRecord,
  type FlashLoopUnlockStatus,
} from './flash-loop-store.ts';
import {
  computeApyUsdHedgeQty,
  computeRealAnchorLtvCapBps,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  MORPHO_APY_USDC_LLTV_BPS,
  parseFlashLoopRuntimeIntent,
  planFlashLoopSizing,
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validateFlashLoopConfig,
  type ApyxAutoResumeView,
  type FlashLoopConfig,
  type FlashLoopMode,
  type FlashLoopRouterMode,
  type FlashLoopRouterPreference,
  type FlashLoopRuntimeIntent,
  type FlashLoopSizingCapReason,
  type FlashLoopSizingPlan,
  type FlashLoopStatus,
  type FlashLoopWalletFingerprint,
} from './flash-loop-types.ts';
import {
  createBlockHeadWatcher,
  type BlockHeadWatcher,
  type BlockHeadWatcherStatus,
  type WebSocketConstructor,
} from './flash-loop-watcher.ts';
import type { ApyxSnapshotView } from './model.ts';
import {
  createEthMainnetRpc,
  parseDecimalToRaw,
} from './wallet.ts';

const ACTIVE_TICK_MS = 5_000;
const IDLE_TICK_MS = 15_000;
const WALLET_STATE_POLL_MS = 15_000;
const L205_REFRESH_MS = 15_000;
const UNLOCK_REFRESH_MS = 60_000;
const STRC_HISTORY_WINDOW_MS = 6 * 60_000;
const STRC_MAX_STALE_MS = 20_000;
const RPC_SNAP_MAX_STALE_MS = 60_000;
const RULES_TTL_MS = 60_000;
const BINANCE_TAKER_FEE_RATE = 0.00045;
const MAX_HEDGE_ATTEMPTS = 3;
const MAX_UNWIND_ATTEMPTS = 5;
const DRAIN_WAIT_MS = 4_000;
const AUTO_RESUME_BACKOFF_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];
const AUTO_RESUME_MAX_ATTEMPTS = 30;
const AUTO_RESUME_MAX_WAIT_MS = 10 * 60_000;
const AUTO_RESUME_ATTEMPT_TIMEOUT_MS = 15_000;
const DEFAULT_MIN_CAPPED_CR = 0.7;
const DEFAULT_ETH_PRICE_USD = 2_500;
const PREVIEW_DUMMY_VAULT = '0x1111111111111111111111111111111111111111';
const PREVIEW_DUMMY_OPERATOR = '0x2222222222222222222222222222222222222222';

const ZERO_ADDR_LOWER = '0x' + '0'.repeat(40);
const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));
const MORPHO_BLUE_LOWER = lower(APYX_CONTRACTS.morphoBlue);
const MORPHO_BORROW_TOPIC = hexOf(
  keccak256(utf8('Borrow(bytes32,address,address,address,uint256,uint256)')),
).toLowerCase();
const MORPHO_REPAY_TOPIC = hexOf(
  keccak256(utf8('Repay(bytes32,address,address,uint256,uint256)')),
).toLowerCase();
const MORPHO_WITHDRAW_COL_TOPIC = hexOf(
  keccak256(utf8('WithdrawCollateral(bytes32,address,address,address,uint256)')),
).toLowerCase();
const MORPHO_VIRTUAL_SHARES = 1_000_000n;
const MORPHO_VIRTUAL_ASSETS = 1n;

const UNLOCK_OWNER_OF_SEL = selector('ownerOf(uint256)'); // 0x6352211e
const UNLOCK_GET_RECEIPT_SEL = selector('getReceipt(uint256)'); // 0xb63e6ac3
const UNLOCK_PREVIEW_CLAIM_SEL = selector('previewClaim(uint256)'); // 0xae648e90
const UNLOCK_IS_CLAIMABLE_SEL = selector('isClaimable(uint256)'); // 0x89610a09
const UNLOCK_RECEIPT_LOWER = lower(FLASH_LOOP_CONTRACTS.unlockReceipt);
const MORPHO_MARKET_ID_LOWER = lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);

export interface FlashLoopLoopContext {
  stopped(): boolean;
  pause(ms: number): Promise<void>;
}

export interface ApyxFlashLoopEngineDeps {
  dataDir: string;
  getMonitorSnapshot: () => ApyxSnapshotView;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  otherWallets?: () => readonly string[];
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
  createRpcClient?: (url: string, signal: AbortSignal) => RpcClient;
  fetchImpl?: FetchLike;
  WebSocketImpl?: WebSocketConstructor;
  directQuote?: DirectQuoteProvider;
  paraswapBaseUrl?: string;
  pendleBaseUrl?: string;
  getEthPriceUsd?: () => number | null;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onWakeFeed?: () => void;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  log?: (line: string) => void;
  autoResumeMaxAttempts?: number;
  autoResumeMaxWaitMs?: number;
  autoResumeBackoffMs?: readonly number[];
}

export interface SerializedFlashLoopVaultState extends SerializedFlashLoopGuardConfig {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  morpho: string;
  marketId: string;
  loanToken: string;
  collateralToken: string;
  loanDecimals: number;
  collateralDecimals: number;
  lltv: string;
}

export interface SerializedFlashLoopPositionState {
  collateral: string;
  borrowShares: string;
  debt: string;
  oraclePrice: string;
  ltvBps: number;
  healthFactor1e4: string;
  loanBalance: string;
  collateralBalance: string;
  morphoAvailableLoan: string;
}

export interface SerializedFlashLoopOnchainStatus {
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  baseFeePerGasWei: string;
  operatorAddress: string;
  operatorNonce: number;
  operatorEthWei: string;
  vaultAddress: string;
  expectedCodeHash: string;
  codeHashActual: string | null;
  codeVerified: boolean;
  codeHashMismatch: boolean;
  codeMissing: boolean;
  stateReadUnauthorized: boolean;
  marketMatches: boolean;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paraswapAllowed: boolean | null;
  pendleAllowed: boolean | null;
  vaultEthWei: string | null;
  apxBalance: string | null;
  vaultRate18: string | null;
  cappedCr1e8: string | null;
  cappedCrUpdatedAtMs: number | null;
  vaultState: SerializedFlashLoopVaultState | null;
  positionState: SerializedFlashLoopPositionState | null;
  checkedAt: number;
  error: string | null;
}

export interface FlashLoopRouteCandidateView {
  routerMode: FlashLoopRouterMode;
  routerAddress: string | null;
  executable: boolean;
  ok: boolean;
  amountInRaw: string;
  expectedOutRaw: string;
  minOutRaw: string;
  netOutRaw: string;
  estimatedGas: string | null;
  routerData: Hex;
  directSubpath: DirectSubpathKind | null;
  routeSummary: string | null;
  latencyMs: number;
  error: string | null;
}

export interface FlashLoopSizingPlanView {
  ok: boolean;
  equityUsdc6: string;
  flashAmountUsdc6: string;
  totalUsdc6: string;
  estimatedApyOut18: string;
  effectiveOracleLtvBps: number;
  targetOracleLtvCapBps: number;
  projectedDebtUsdc6: string;
  projectedHf: number | null;
  cappedBy: FlashLoopSizingCapReason;
  reason: string | null;
}

export interface FlashLoopQuoteSnapshot {
  ok: boolean;
  direction: FlashLoopTradeDirection;
  inputAmountRaw: string;
  selected: FlashLoopRouteCandidateView | null;
  candidates: FlashLoopRouteCandidateView[];
  sizing?: FlashLoopSizingPlanView | null;
  reason: string | null;
  quotedAt: number;
}

export interface FlashLoopStateView {
  status: FlashLoopStatus;
  mode: FlashLoopMode;
  sessionId: string | null;
  revision: number;
  haltReason: string | null;
  lastError: string | null;
  lastBlockNumber: number | null;
  lastTickAt: number | null;
  updatedAt: number;
  config: FlashLoopConfig;
  watcher: BlockHeadWatcherStatus;
  wallet: {
    configured: boolean;
    vaultAddress: string | null;
    operatorAddress: string | null;
    expectedOwner: string | null;
    expectedCodeHash: string | null;
    marketId: string | null;
    rpcHost: string;
    wsRpcHost: string | null;
    flashbotsIdentityAddress: string | null;
    onchain: SerializedFlashLoopOnchainStatus | null;
    lastError: string | null;
  };
  binance: {
    configured: boolean;
    account: string | null;
    symbol: string;
    externalConflict: string | null;
  };
  morpho: {
    availableUsdc: number | null;
    utilization: number | null;
    borrowApy: number | null;
    oraclePrice: number | null;
    vaultRate: number | null;
  };
  anchor: {
    cappedCr: number | null;
    liveEstimatedCr: number | null;
    effectiveAnchorCr: number | null;
    offHours: boolean;
    apxSpotPrice: number | null;
    apySpotPrice: number | null;
    discountPct: number | null;
    realAnchorLtvCapBps: number | null;
  };
  latestQuote: FlashLoopQuoteSnapshot | null;
  activePositions: FlashLoopPositionRecord[];
  recentTxs: FlashLoopTxRecord[];
  unlocks: FlashLoopUnlockRecord[];
  stats: FlashLoopStats;
  blockers: string[];
  autoResume?: ApyxAutoResumeView;
}

export interface FlashLoopHistoryView {
  items: FlashLoopPositionRecord[];
  txs: FlashLoopTxRecord[];
  nextCursor: string | null;
}

interface FlashLoopStrcRules {
  symbol: string;
  tickSize: string;
  qtyStep: string;
  minQty: string;
  maxQty: string;
  maxMarketQty: string;
  minNotional: string;
  fetchedAt: number;
}

interface FlashLoopHedgeOutcome {
  ok: boolean;
  filledQty: string;
  avgPrice: string | null;
  remainingQty: string;
  attentionReason: string | null;
}

interface OpenTxContext {
  kind: 'open';
  equityUsdcRaw: string;
  flashAmountUsdcRaw: string;
  minApyOutRaw: string;
  routerMode: FlashLoopRouterMode;
  entryAnchorCr: number;
  entryVaultRate: number;
  entryVaultRate18: string;
  hedgeRatio: number;
  enableBinanceHedge: boolean;
  preCollateralApyRaw: string;
  preDebtUsdcRaw: string;
  preBorrowSharesRaw: string;
  preLoanBalanceRaw?: string;
}

interface DeLoopTxContext {
  kind: 'deloop';
  positionId: string | null;
  targetPositionIds: string[];
  closeAll: boolean;
  repaySharesRaw: string;
  withdrawApyRaw: string;
  minUsdcOutRaw: string;
  routerMode: FlashLoopRouterMode;
  enableBinanceHedge: boolean;
  preCollateralApyRaw: string;
  preDebtUsdcRaw: string;
  preBorrowSharesRaw: string;
}

interface RpcReceiptLog {
  address?: unknown;
  topics?: unknown;
  data?: unknown;
}

interface RpcTxReceipt {
  transactionHash?: unknown;
  blockNumber?: unknown;
  blockHash?: unknown;
  status?: unknown;
  gasUsed?: unknown;
  effectiveGasPrice?: unknown;
  logs?: unknown;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(v => stableJson(v)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).filter(k => rec[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function hashPayload(operation: string, payload: unknown): string {
  return createHash('sha256').update(`${operation}:${stableJson(payload)}`).digest('hex');
}

function rejectionCodeOf(error: ContractError): TradeRequestRejectionCode {
  if (error.status === 400) return 'invalid_request';
  if (error.status === 403) return 'not_permitted';
  return 'precondition_failed';
}

function requireSessionIdToken(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 96) {
    throw new ContractError(400, 'invalid_session_id', '缺少有效的会话编号 expectedSessionId');
  }
  return raw.trim();
}

function weightedAvg(prevQty: string, prevAvg: string | null, addQty: string, addAvg: string): string {
  if (isZero(addQty)) return prevAvg ?? addAvg;
  if (isZero(prevQty) || !prevAvg) return addAvg;
  const total = add(prevQty, addQty);
  const sum = add(mul(prevQty, prevAvg), mul(addQty, addAvg));
  const val = Number(sum) / Number(total);
  return Number.isFinite(val) ? val.toFixed(4) : addAvg;
}

function makeClientOrderId(role: FlashLoopHedgeRole, attempt: number): string {
  const tag = role === 'hedge' ? 'h' : 'u';
  return `fl-${tag}${attempt}-${randomBytes(5).toString('hex')}`;
}

function serializeOnchainStatus(status: FlashLoopOnchainStatus | null): SerializedFlashLoopOnchainStatus | null {
  if (!status) return null;
  const vs = status.vaultState;
  const ps = status.positionState;
  return {
    chainId: status.chainId,
    blockNumber: status.blockNumber,
    blockTimestamp: status.blockTimestamp,
    baseFeePerGasWei: status.baseFeePerGasWei,
    operatorAddress: status.operatorAddress,
    operatorNonce: status.operatorNonce,
    operatorEthWei: status.operatorEthWei,
    vaultAddress: status.vaultAddress,
    expectedCodeHash: status.expectedCodeHash,
    codeHashActual: status.codeHashActual,
    codeVerified: status.codeVerified,
    codeHashMismatch: status.codeHashMismatch,
    codeMissing: status.codeMissing,
    stateReadUnauthorized: status.stateReadUnauthorized,
    marketMatches: status.marketMatches,
    operatorMatches: status.operatorMatches,
    ownerSeparationOk: status.ownerSeparationOk,
    paraswapAllowed: status.paraswapAllowed,
    pendleAllowed: status.pendleAllowed,
    vaultEthWei: status.vaultEthWei,
    apxBalance: status.apxBalance,
    vaultRate18: status.vaultRate18,
    cappedCr1e8: status.cappedCr1e8,
    cappedCrUpdatedAtMs: status.cappedCrUpdatedAtMs,
    vaultState: vs ? {
      owner: vs.owner,
      pendingOwner: vs.pendingOwner,
      operator: vs.operator,
      paused: vs.paused,
      morpho: vs.morpho,
      marketId: vs.marketId,
      loanToken: vs.loanToken,
      collateralToken: vs.collateralToken,
      loanDecimals: vs.loanDecimals,
      collateralDecimals: vs.collateralDecimals,
      lltv: vs.lltv.toString(),
      maxBuyPrice: vs.maxBuyPrice.toString(),
      minSellPrice: vs.minSellPrice.toString(),
      maxLtvBps: vs.maxLtvBps,
      maxTotalDebt: vs.maxTotalDebt.toString(),
      maxEquityPerTx: vs.maxEquityPerTx.toString(),
      maxEquityTopUpPerTx: vs.maxEquityTopUpPerTx.toString(),
      allowOperatorDeLoop: vs.allowOperatorDeLoop,
    } : null,
    positionState: ps ? {
      collateral: ps.collateral.toString(),
      borrowShares: ps.borrowShares.toString(),
      debt: ps.debt.toString(),
      oraclePrice: ps.oraclePrice.toString(),
      ltvBps: ps.ltvBps > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ps.ltvBps),
      healthFactor1e4: ps.healthFactor1e4.toString(),
      loanBalance: ps.loanBalance.toString(),
      collateralBalance: ps.collateralBalance.toString(),
      morphoAvailableLoan: ps.morphoAvailableLoan.toString(),
    } : null,
    checkedAt: status.checkedAt,
    error: status.error,
  };
}

function serializeCandidate(cand: FlashLoopRouteCandidate): FlashLoopRouteCandidateView {
  return {
    routerMode: cand.routerMode,
    routerAddress: cand.routerAddress,
    executable: cand.executable,
    ok: cand.ok,
    amountInRaw: cand.amountInRaw.toString(),
    expectedOutRaw: cand.expectedOutRaw.toString(),
    minOutRaw: cand.minOutRaw.toString(),
    netOutRaw: cand.netOutRaw.toString(),
    estimatedGas: cand.estimatedGas !== null ? cand.estimatedGas.toString() : null,
    routerData: cand.routerData,
    directSubpath: cand.directSubpath,
    routeSummary: cand.routeSummary,
    latencyMs: cand.latencyMs,
    error: cand.error,
  };
}

function serializeSizing(plan: FlashLoopSizingPlan | null): FlashLoopSizingPlanView | null {
  if (!plan) return null;
  return {
    ok: plan.ok,
    equityUsdc6: plan.equityUsdc6.toString(),
    flashAmountUsdc6: plan.flashAmountUsdc6.toString(),
    totalUsdc6: plan.totalUsdc6.toString(),
    estimatedApyOut18: plan.estimatedApyOut18.toString(),
    effectiveOracleLtvBps: plan.effectiveOracleLtvBps,
    targetOracleLtvCapBps: plan.targetOracleLtvCapBps,
    projectedDebtUsdc6: plan.projectedDebtUsdc6.toString(),
    projectedHf: plan.projectedHf,
    cappedBy: plan.cappedBy,
    reason: plan.reason,
  };
}

function idleWatcherStatus(wsConfigured: boolean): BlockHeadWatcherStatus {
  return {
    state: 'stopped',
    wsConfigured,
    wsConnected: false,
    fallbackPolling: false,
    lastBlockNumber: null,
    lastBlockAt: null,
    lastSource: null,
    reconnectAttempts: 0,
    lastError: null,
  };
}

function parseReceiptFlashLoopEvent(
  logs: unknown,
  vaultAddress: string,
): { collateralAdded: bigint; debtAdded: bigint } | null {
  if (!Array.isArray(logs)) return null;
  for (const item of logs) {
    const evt = decodePositionAdjustedLog(item as RpcReceiptLog, vaultAddress);
    if (evt && evt.actionType === 1) {
      return { collateralAdded: evt.amount0, debtAdded: evt.amount1 };
    }
  }
  return null;
}

function parseReceiptDeLoopEvent(
  logs: unknown,
  vaultAddress: string,
): { repayAssets: bigint; loanFromSwap: bigint } | null {
  if (!Array.isArray(logs)) return null;
  for (const item of logs) {
    const evt = decodePositionAdjustedLog(item as RpcReceiptLog, vaultAddress);
    if (evt && (evt.actionType === 2 || evt.actionType === 3)) {
      return { repayAssets: evt.amount0, loanFromSwap: evt.amount1 };
    }
  }
  return null;
}

function parseReceiptMorphoRepayEvent(
  logs: unknown,
  vaultAddress: string,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object') continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_REPAY_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== MORPHO_MARKET_ID_LOWER) continue;
    if (typeof log.topics[2] !== 'string' || log.topics[2].length < 66) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{192,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      const shares = decodeUint256(log.data, 2);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

function parseReceiptMorphoWithdrawCollateralEvent(
  logs: unknown,
  vaultAddress: string,
): bigint | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  let matched = false;
  let totalAssets = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object') continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_WITHDRAW_COL_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== MORPHO_MARKET_ID_LOWER) continue;
    if (typeof log.topics[2] !== 'string' || log.topics[2].length < 66) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      totalAssets += assets;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? totalAssets : null;
}

function parseReceiptMorphoBorrowEvent(
  logs: unknown,
  vaultAddress: string,
): { assets: bigint; shares: bigint } | null {
  if (!Array.isArray(logs)) return null;
  const vaultLower = lower(vaultAddress);
  let matched = false;
  let totalAssets = 0n;
  let totalShares = 0n;
  for (const item of logs) {
    const log = item as RpcReceiptLog | null;
    if (!log || typeof log !== 'object') continue;
    if (typeof log.address !== 'string' || lower(log.address) !== MORPHO_BLUE_LOWER) continue;
    if (!Array.isArray(log.topics) || log.topics.length < 3) continue;
    if (typeof log.topics[0] !== 'string' || log.topics[0].toLowerCase() !== MORPHO_BORROW_TOPIC) continue;
    if (typeof log.topics[1] !== 'string' || log.topics[1].toLowerCase() !== MORPHO_MARKET_ID_LOWER) continue;
    if (typeof log.topics[2] !== 'string' || log.topics[2].length < 66) continue;
    let onBehalf: string;
    try { onBehalf = decodeAddress(log.topics[2], 0); } catch { continue; }
    if (onBehalf !== vaultLower) continue;
    if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{192,}$/.test(log.data)) continue;
    try {
      const assets = decodeUint256(log.data, 1);
      const shares = decodeUint256(log.data, 2);
      totalAssets += assets;
      totalShares += shares;
      matched = true;
    } catch {
      continue;
    }
  }
  return matched ? { assets: totalAssets, shares: totalShares } : null;
}

function isDeterministicContractRevert(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  const msg = err.message.toLowerCase();
  if (/\b(timeout|timed out|rate.?limit|too many requests|429|500|502|503|504|pruned|missing trie node|header not found|state not available|temporarily unavailable|internal error|service unavailable|limit exceeded)\b/.test(msg)) {
    return false;
  }
  if (err.code === 3) return true;
  if (/\b(execution reverted|nonexistent|invalid token|owner query for nonexistent|erc721nonexistenttoken|erc721: invalid token id)\b/.test(msg)) {
    return true;
  }
  return false;
}

function parseHexBigInt(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  try { return quantity(value); } catch { return null; }
}

/**
 * 专用 Binance STRCUSDT 串行对冲执行器（服务于 ApyxFlashLoopStore）。
 * 严守 L039 / L084 / L091 / L092 / L093 / L095 / L212，与 CoW 执行器隔离账本。
 */
export class FlashLoopStrcHedger {
  private readonly store: ApyxFlashLoopStore;
  private readonly binance?: VenueConnector;
  private readonly binding?: AccountBinding;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly onHaltNeeded?: (reason: string) => void;
  private readonly log: (line: string) => void;

  private queueTail: Promise<unknown> = Promise.resolve();
  private inflightCount = 0;
  private cachedRules: FlashLoopStrcRules | null = null;
  private lastQuote: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;

  constructor(deps: {
    store: ApyxFlashLoopStore;
    binance?: VenueConnector;
    binanceBinding?: AccountBinding;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
    onHaltNeeded?: (reason: string) => void;
    log?: (line: string) => void;
  }) {
    this.store = deps.store;
    this.binance = deps.binance;
    this.binding = deps.binanceBinding;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onAlert = deps.onAlert;
    this.onHaltNeeded = deps.onHaltNeeded;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-fl-hedger] ${line}\n`));
  }

  configured(): boolean {
    return Boolean(this.binance && this.binding);
  }

  accountId(): string | null {
    return this.binding?.accountId ?? null;
  }

  activeInFlightCount(): number {
    return this.inflightCount;
  }

  lastRules(): FlashLoopStrcRules | null {
    return this.cachedRules;
  }

  lastBook(): { bid: string; ask: string; spreadBps: number; receivedAt: number } | null {
    return this.lastQuote;
  }

  async waitIdle(timeoutMs = 5_000): Promise<void> {
    if (this.inflightCount === 0) return;
    await Promise.race([this.queueTail, this.sleep(timeoutMs)]);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.inflightCount++;
      try { return await fn(); } finally { this.inflightCount--; }
    };
    const next = this.queueTail.then(run, run);
    this.queueTail = next.catch(() => undefined);
    return next;
  }

  async readRules(signal: AbortSignal, force = false): Promise<FlashLoopStrcRules> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const t = this.now();
    if (!force && this.cachedRules && t - this.cachedRules.fetchedAt < RULES_TTL_MS) {
      return this.cachedRules;
    }
    const inst: Instrument = await this.binance.instrument(APYX_HEDGE_SYMBOL, { signal });
    const rules: FlashLoopStrcRules = {
      symbol: APYX_HEDGE_SYMBOL,
      tickSize: inst.tickSize,
      qtyStep: inst.quantityStep,
      minQty: inst.minQuantity,
      maxQty: inst.maxQuantity ?? '100000',
      maxMarketQty: inst.maxMarketQuantity ?? inst.maxQuantity ?? '100000',
      minNotional: inst.minNotional ?? '5',
      fetchedAt: this.now(),
    };
    this.cachedRules = rules;
    return rules;
  }

  async readBook(signal: AbortSignal, maxAgeMs = STRC_MAX_STALE_MS): Promise<{ bid: string; ask: string; spreadBps: number; receivedAt: number }> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const quote: Quote = await this.binance.quote(APYX_HEDGE_SYMBOL, { signal });
    if (quote.complete === false) throw new Error('Binance STRCUSDT 盘口不完整');
    const bidNum = Number(quote.bid);
    const askNum = Number(quote.ask);
    if (!Number.isFinite(bidNum) || !Number.isFinite(askNum) || bidNum <= 0 || askNum < bidNum) {
      throw new Error('Binance STRCUSDT 盘口价格无效');
    }
    const t = this.now();
    if (quote.sourceTime !== null && quote.sourceTime > t + 10_000) {
      throw new Error('Binance STRCUSDT 盘口来源时间异常超前');
    }
    if (t - quote.receivedAt > maxAgeMs) {
      throw new Error(`Binance STRCUSDT 盘口已过期（${Math.round((t - quote.receivedAt) / 1000)}s）`);
    }
    const spreadBps = ((askNum - bidNum) / ((askNum + bidNum) / 2)) * 10_000;
    const book = { bid: quote.bid, ask: quote.ask, spreadBps: Math.round(spreadBps * 10) / 10, receivedAt: quote.receivedAt };
    this.lastQuote = book;
    return book;
  }

  checkApyHedgeable(params: {
    apyQty18: bigint;
    vaultRate18: bigint;
    effectiveAnchorCr: number;
    hedgeRatio: number;
    strcRefPrice: string;
    rules: FlashLoopStrcRules;
  }): { ok: boolean; qty: string; notionalUsd: number; reason: string | null } {
    const computed = computeApyUsdHedgeQty({
      apyQty18: params.apyQty18,
      vaultRate18: params.vaultRate18,
      effectiveAnchorCr: params.effectiveAnchorCr,
      hedgeRatio: params.hedgeRatio,
      strcRefPrice: params.strcRefPrice,
      qtyStep: params.rules.qtyStep,
    });
    if (isZero(computed.qty) || cmp(computed.qty, params.rules.minQty) < 0) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲数量 ${computed.qty} 低于 Binance 最小下单量 ${params.rules.minQty}`,
      };
    }
    const requiredNotional = Number(params.rules.minNotional) * 1.25;
    if (computed.targetNotionalUsd < requiredNotional) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲名义 $${computed.targetNotionalUsd.toFixed(1)} 低于安全下限 $${requiredNotional.toFixed(1)}`,
      };
    }
    return { ok: true, qty: computed.qty, notionalUsd: computed.targetNotionalUsd, reason: null };
  }

  hedgePosition(positionId: string, config: FlashLoopConfig, signal: AbortSignal, fallbackStrcPrice?: number | null): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', targetQtyOverride: null, config, signal, fallbackStrcPrice }));
  }

  unwindShort(positionId: string, targetCloseQty: string, config: FlashLoopConfig, signal: AbortSignal, fallbackStrcPrice?: number | null): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'unwind', targetQtyOverride: targetCloseQty, config, signal, fallbackStrcPrice }));
  }

  recoverUnsettledHedges(signal: AbortSignal): Promise<{ checked: number; settled: number; attentionIds: string[] }> {
    return this.enqueue(async () => {
      const unsettled = this.store.listUnsettledHedges();
      const attentionIds: string[] = [];
      let settled = 0;
      for (const hedge of unsettled) {
        if (signal.aborted) break;
        if (hedge.mode === 'observe') {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
          settled++;
          continue;
        }
        const pos = this.store.getPosition(hedge.positionId);
        if (!pos) {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '关联循环贷仓位缺失' });
          settled++;
          continue;
        }
        if (!this.binance || !this.binding) {
          const reason = `重启发现未结实盘循环贷 STRC 对冲单 ${hedge.clientOrderId}，但 Binance 账户未装配`;
          this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        const orderReq: OrderRequest = {
          clientOrderId: hedge.clientOrderId,
          symbol: hedge.symbol,
          side: hedge.side,
          positionSide: 'short',
          quantity: hedge.qty,
          type: hedge.orderType === 'MARKET' ? 'market' : 'limit',
          limitPrice: hedge.limitPrice,
          timeInForce: 'ioc',
          reduceOnly: hedge.reduceOnly,
        };
        const res = await this.reconcileUnknownHedge(hedge, orderReq, pos.id, signal, true, hedge.remoteId !== null);
        if (signal.aborted) break;
        if (res.settled) {
          settled++;
        } else {
          const reason = res.reason ?? `重启核验 Binance 委托 ${hedge.clientOrderId} 未结清`;
          this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
        }
      }
      return { checked: unsettled.length, settled, attentionIds };
    });
  }

  private async runLeg(params: {
    positionId: string;
    role: FlashLoopHedgeRole;
    targetQtyOverride: string | null;
    config: FlashLoopConfig;
    signal: AbortSignal;
    fallbackStrcPrice?: number | null;
  }): Promise<FlashLoopHedgeOutcome> {
    const { positionId, role, targetQtyOverride, config, signal, fallbackStrcPrice } = params;
    const pos = this.store.getPosition(positionId);
    if (!pos) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: '循环贷持仓记录不存在' };
    }

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';
    const vaultRate18 = /^\d+$/.test(pos.entryVaultRate18) && BigInt(pos.entryVaultRate18) > 0n
      ? BigInt(pos.entryVaultRate18)
      : BigInt(Math.round(Math.max(1, pos.entryVaultRate) * 1e8)) * 10n ** 10n;

    if (pos.mode === 'observe') {
      const refStr = this.lastQuote
        ? (side === 'buy' ? this.lastQuote.ask : this.lastQuote.bid)
        : (fallbackStrcPrice && Number.isFinite(fallbackStrcPrice) && fallbackStrcPrice > 0 ? fallbackStrcPrice.toFixed(4) : '98.00');
      const step = this.cachedRules?.qtyStep ?? '0.01';
      const tick = this.cachedRules?.tickSize ?? '0.01';
      let targetQty = targetQtyOverride;
      if (targetQty === null) {
        const computed = computeApyUsdHedgeQty({
          apyQty18: BigInt(pos.collateralApyRaw),
          vaultRate18,
          effectiveAnchorCr: pos.entryAnchorCr,
          hedgeRatio: pos.hedgeRatio,
          strcRefPrice: refStr,
          qtyStep: step,
        });
        const delta = sub(computed.qty, pos.hedgeQty);
        targetQty = cmp(delta, '0') > 0 ? floorToStep(delta, step) : '0';
        this.store.updatePosition({ ...pos, targetHedgeQty: computed.qty, updatedAt: this.now() });
      }
      const sendQty = floorToStep(targetQty, step);
      if (isZero(sendQty)) {
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      }
      const simAvg = priceAtOffsetBps(refStr, side === 'buy' ? 5 : -5, tick, side === 'buy' ? 'ceil' : 'floor');
      const feeUsd = Number((Number(mul(sendQty, simAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4));
      const t = this.now();
      this.store.saveHedgeAndAccruePosition({
        clientOrderId: makeClientOrderId(role, 1),
        positionId,
        mode: 'observe',
        role,
        attempt: 1,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: 'LIMIT_IOC',
        limitPrice: simAvg,
        qty: sendQty,
        filledQty: sendQty,
        avgPrice: simAvg,
        feeUsd,
        status: 'filled',
        remoteId: `obs-fl-${t}`,
        sentAt: t,
        ackAt: t,
        error: null,
      }, t);
      return { ok: true, filledQty: sendQty, avgPrice: simAvg, remainingQty: '0', attentionReason: null };
    }

    if (!this.binance || !this.binding) {
      const reason = '未配置 Binance 执行账户，无法执行循环贷 STRCUSDT 对冲/平空';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let rules: FlashLoopStrcRules;
    try {
      rules = await this.readRules(signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取 Binance STRCUSDT 规则失败：${sanitizeFlashLoopError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number };
    try {
      book = await this.readBook(signal, STRC_MAX_STALE_MS);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取新鲜 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let desiredQty: string;
    if (role === 'hedge') {
      const computed = computeApyUsdHedgeQty({
        apyQty18: BigInt(pos.collateralApyRaw),
        vaultRate18,
        effectiveAnchorCr: pos.entryAnchorCr,
        hedgeRatio: pos.hedgeRatio,
        strcRefPrice: book.bid,
        qtyStep: rules.qtyStep,
      });
      const updatedTarget = cmp(computed.qty, pos.targetHedgeQty) > 0 ? computed.qty : pos.targetHedgeQty;
      if (updatedTarget !== pos.targetHedgeQty) {
        this.store.updatePosition({ ...pos, targetHedgeQty: updatedTarget, updatedAt: this.now() });
      }
      const gap = sub(updatedTarget, pos.hedgeQty);
      desiredQty = cmp(gap, '0') > 0 ? floorToStep(gap, rules.qtyStep) : '0';
    } else {
      const netOpenShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
      const rawTarget = targetQtyOverride ?? netOpenShort;
      const capped = cmp(rawTarget, netOpenShort) > 0 ? netOpenShort : rawTarget;
      desiredQty = cmp(capped, '0') > 0 ? floorToStep(capped, rules.qtyStep) : '0';
    }

    if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
      if (role === 'hedge' && isZero(pos.hedgeQty)) {
        const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位未对冲已转人工核对并停机`;
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
      }
      return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
    }

    const maxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;

      if (attempt > 1) {
        try {
          book = await this.readBook(signal, STRC_MAX_STALE_MS);
        } catch (error) {
          lastError = `重读 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
          if (attempt < maxAttempts) await this.sleep(500, signal);
          continue;
        }
      }

      const refPrice = side === 'buy' ? book.ask : book.bid;
      const useMarket = role === 'hedge' ? attempt === MAX_HEDGE_ATTEMPTS : attempt >= 4;
      const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
      const sendQty = floorToStep(min(remaining, capQty), rules.qtyStep);
      if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) break;

      if (!reduceOnly && cmp(mul(sendQty, refPrice), rules.minNotional) < 0) {
        lastError = `剩余对冲名义低于 Binance 最小下单额 ${rules.minNotional}`;
        break;
      }

      if (useMarket) {
        const spreadLimit = role === 'unwind' ? Math.max(config.hedgeMaxSpreadBps * 2, 250) : config.hedgeMaxSpreadBps;
        if (book.spreadBps >= spreadLimit) {
          lastError = `Binance STRCUSDT 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${spreadLimit} bps），拒绝市价兜底`;
          if (attempt < maxAttempts) await this.sleep(800, signal);
          continue;
        }
      }

      const slipBps = attempt === 1 ? 25 : attempt === 2 ? 60 : 120;
      const limitPrice = useMarket
        ? null
        : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const clientOrderId = makeClientOrderId(role, attempt);
      const orderReq: OrderRequest = {
        clientOrderId,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        quantity: sendQty,
        type: useMarket ? 'market' : 'limit',
        limitPrice,
        timeInForce: 'ioc',
        reduceOnly,
      };
      const rec: FlashLoopHedgeRecord = {
        clientOrderId,
        positionId,
        mode: 'live',
        role,
        attempt,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: useMarket ? 'MARKET' : 'LIMIT_IOC',
        limitPrice,
        qty: sendQty,
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'inflight',
        remoteId: null,
        sentAt: this.now(),
        ackAt: null,
        error: null,
      };

      let persisted = false;
      let report: OrderReport | null = null;
      let placeError: unknown = null;

      try {
        report = await this.binance.place(this.binding, orderReq, {
          signal,
          expectedAssetClass: 'equity',
          beforeSend: () => {
            rec.sentAt = this.now();
            this.store.tx(() => {
              this.store.upsertHedgeInflight(rec);
            });
            persisted = true;
          },
        });
      } catch (error) {
        placeError = error;
      }

      if (report !== null) {
        const ackAt = this.now();
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : null;

        if (!report.terminal) {
          let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
          try {
            saved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: filled,
              avgPrice: avg,
              feeUsd,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt,
              error: '交易所返回非终态回执，进入查证',
            }, ackAt);
          } catch (dbErr) {
            const reason = `Binance 非终态回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason);
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(saved.deltaQty) && avg) {
            totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
            totalFilled = add(totalFilled, saved.deltaQty);
            remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          }
          const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
          if (!recov.settled) {
            const reason = recov.reason ?? `Binance 非终态委托 ${clientOrderId} 查证未结清`;
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(recov.deltaQty) && recov.avgPrice) {
            totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
            totalFilled = add(totalFilled, recov.deltaQty);
            remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
          }
          continue;
        }

        const status: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
        try {
          saved = this.store.saveHedgeAndAccruePosition({
            ...rec,
            filledQty: filled,
            avgPrice: avg,
            feeUsd,
            status,
            remoteId: report.remoteId,
            ackAt,
            error: null,
          }, ackAt);
        } catch (dbErr) {
          const reason = `Binance 成交回执（${clientOrderId}）落库失败，立即停机防重复对冲：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason);
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(saved.deltaQty) && avg) {
          totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
          totalFilled = add(totalFilled, saved.deltaQty);
          remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
        }
      } else {
        const errAt = this.now();
        const msg = sanitizeFlashLoopError(placeError);
        lastError = msg;

        if (!persisted) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          const reason = `对冲单未发出即中止：${msg}`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }

        if (placeError instanceof VenueError && (placeError.kind === 'rejected' || placeError.kind === 'not-sent')) {
          this.store.updateHedge({ ...rec, status: 'rejected', ackAt: errAt, error: msg });
          if (attempt < maxAttempts) await this.sleep(300, signal);
          continue;
        }

        const unknownRec: FlashLoopHedgeRecord = { ...rec, status: 'unknown', ackAt: errAt, error: msg };
        this.store.updateHedge(unknownRec);
        const recov = await this.reconcileUnknownHedge(unknownRec, orderReq, positionId, signal, false, false);
        if (!recov.settled) {
          const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(recov.deltaQty) && recov.avgPrice) {
          totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
          totalFilled = add(totalFilled, recov.deltaQty);
          remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
        }
      }
    }

    const finalRemaining = cmp(remaining, '0') > 0 ? remaining : '0';
    const remUsd = Number(finalRemaining) * Number(book.ask);
    const latestPos = this.store.getPosition(positionId);
    const hasAnyHedge = latestPos ? !isZero(latestPos.hedgeQty) : !isZero(totalFilled);
    const ok = role === 'unwind'
      ? (isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0)
      : ((isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0 || remUsd < 15) && hasAnyHedge);
    if (!ok) {
      const reason = lastError ?? `Binance STRCUSDT ${role === 'hedge' ? '开空对冲' : '平空减仓'}后仍剩余 ${finalRemaining}（约 $${remUsd.toFixed(1)}）`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: reason };
    }
    return { ok: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: null };
  }

  private async reconcileUnknownHedge(
    hedge: FlashLoopHedgeRecord,
    orderReq: OrderRequest,
    positionId: string,
    signal: AbortSignal,
    isBootRecovery: boolean,
    initialSawWorking = false,
  ): Promise<{ settled: boolean; filledQty: string; deltaQty: string; avgPrice: string | null; feeUsd: number; reason: string | null }> {
    if (!this.binance || !this.binding) {
      return { settled: false, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: 'Binance 连接器不可用' };
    }
    const validityMs = Math.max(10_000, this.binance.capabilities.requestValidityMs ?? 10_000);
    const delays = isBootRecovery ? [0, 1500, 3000, 5000] : [1000, 2000, 3500, 5000, 6000, 7000];
    let current = hedge;
    let sawWorkingOrder = initialSawWorking || current.remoteId !== null;
    let consecutiveNotFound = 0;
    let totalDelta = '0';
    let lastAvg = current.avgPrice;

    for (const delay of delays) {
      if (signal.aborted) break;
      if (delay > 0) await this.sleep(delay, signal);
      if (signal.aborted) break;
      try {
        const report = await this.binance.query(this.binding, orderReq, {
          signal,
          remoteId: current.remoteId,
          expectedAssetClass: 'equity',
        });
        if (report === null) {
          consecutiveNotFound++;
          const elapsed = this.now() - current.sentAt;
          if (!sawWorkingOrder && consecutiveNotFound >= 2 && elapsed >= validityMs) {
            const verify = await this.verifyZeroImpactOnAccount(current.clientOrderId, positionId, signal);
            if (verify.confirmedUncreated) {
              this.store.updateHedge({
                ...current,
                status: 'rejected',
                ackAt: this.now(),
                error: '满请求有效期连续查无且后置账户净仓核对一致，确认未创建',
              });
              return { settled: true, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: null };
            }
            return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason: verify.reason };
          }
          continue;
        }

        consecutiveNotFound = 0;
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
        const t = this.now();

        if (!report.terminal) {
          sawWorkingOrder = true;
          const partialSaved = this.store.saveHedgeAndAccruePosition({
            ...current,
            filledQty: filled,
            avgPrice: avg ?? current.avgPrice,
            feeUsd: feeUsd > 0 ? feeUsd : current.feeUsd,
            remoteId: report.remoteId,
            ackAt: t,
          }, t);
          current = partialSaved.hedge;
          if (!isZero(partialSaved.deltaQty) && (avg ?? current.avgPrice)) {
            lastAvg = weightedAvg(totalDelta, lastAvg, partialSaved.deltaQty, (avg ?? current.avgPrice)!);
            totalDelta = add(totalDelta, partialSaved.deltaQty);
          }
          continue;
        }

        const finalStatus: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        const effectiveAvg = avg ?? current.avgPrice;
        const finalSaved = this.store.saveHedgeAndAccruePosition({
          ...current,
          filledQty: filled,
          avgPrice: effectiveAvg,
          feeUsd: feeUsd > 0 ? feeUsd : null,
          status: finalStatus,
          remoteId: report.remoteId,
          ackAt: t,
          error: null,
        }, t);
        if (!isZero(finalSaved.deltaQty) && effectiveAvg) {
          lastAvg = weightedAvg(totalDelta, lastAvg, finalSaved.deltaQty, effectiveAvg);
          totalDelta = add(totalDelta, finalSaved.deltaQty);
        }
        return { settled: true, filledQty: finalSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: effectiveAvg ?? lastAvg, feeUsd, reason: null };
      } catch (error) {
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeFlashLoopError(error)}`);
      }
    }

    return {
      settled: false,
      filledQty: current.filledQty,
      deltaQty: totalDelta,
      avgPrice: lastAvg,
      feeUsd: current.feeUsd ?? 0,
      reason: `Binance 委托 ${current.clientOrderId} 有界核查未达终态${sawWorkingOrder ? '（曾观测到活动挂单）' : ''}，请人工核对`,
    };
  }

  private async verifyZeroImpactOnAccount(
    clientOrderId: string,
    positionId: string,
    signal: AbortSignal,
  ): Promise<{ confirmedUncreated: boolean; reason: string | null }> {
    if (!this.binance || !this.binding) {
      return { confirmedUncreated: false, reason: 'Binance 连接器不可用' };
    }
    const otherUnsettled = this.store.listUnsettledHedges().filter(h => h.clientOrderId !== clientOrderId && h.mode === 'live');
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}）` };
    }
    const activePositions = this.store.listActivePositions('live');
    if (activePositions.some(p => p.id !== positionId && p.status === 'attention')) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的循环贷持仓，拒绝按账户净仓推定未创建' };
    }
    let snap;
    try {
      snap = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    } catch (error) {
      return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeFlashLoopError(error)}` };
    }
    const openForSym = snap.openOrders.filter(o => o.symbol === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单` };
    }
    const longRow = snap.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'long');
    if (longRow && !isZero(longRow.quantity)) {
      return { confirmedUncreated: false, reason: `Binance 账户存在未预期 STRCUSDT 多头 ${longRow.quantity}` };
    }
    const shortRow = snap.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'short');
    const remoteShort = shortRow ? shortRow.quantity : '0';
    let localNetShort = '0';
    for (const p of activePositions) {
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') > 0) localNetShort = add(localNetShort, net);
    }
    if (cmp(remoteShort, localNetShort) !== 0) {
      return {
        confirmedUncreated: false,
        reason: `Binance STRCUSDT 实际空仓（${remoteShort}）与本地循环贷净空仓（${localNetShort}）不一致`,
      };
    }
    return { confirmedUncreated: true, reason: null };
  }

  private escalateAttention(positionId: string, reason: string): void {
    this.store.tx(() => {
      const pos = this.store.getPosition(positionId);
      if (pos && pos.status !== 'closed') {
        this.store.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: reason,
          updatedAt: this.now(),
        });
      }
    });
    this.onHaltNeeded?.(reason);
    this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 对冲异常】持仓 ${positionId.slice(0, 8)} 已转人工核对并触发停机：${reason}`);
  }
}

export class ApyxFlashLoopEngine {
  readonly store: ApyxFlashLoopStore;
  private readonly dataDir: string;
  private readonly getMonitorSnapshot: () => ApyxSnapshotView;
  private readonly binance?: VenueConnector;
  private readonly binanceBinding?: AccountBinding;
  private readonly otherWallets: () => readonly string[];
  private readonly readLocalL205?: () => ReadonlyMap<string, string>;
  private readonly peerBusySymbols?: () => ReadonlySet<string>;
  private readonly makeRpc: (url: string, signal: AbortSignal) => RpcClient;
  private readonly fetchImpl?: FetchLike;
  private readonly WebSocketImpl?: WebSocketConstructor;
  private readonly directQuote?: DirectQuoteProvider;
  private readonly paraswapBaseUrl?: string;
  private readonly pendleBaseUrl?: string;
  private readonly getEthPriceUsd?: () => number | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onWakeFeed?: () => void;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly log: (line: string) => void;
  private readonly autoResumeMaxAttempts: number;
  private readonly autoResumeMaxWaitMs: number;
  private readonly autoResumeBackoffMs: readonly number[];
  private readonly hedger: FlashLoopStrcHedger;

  private configState: FlashLoopConfigState;
  private mode: FlashLoopMode = 'observe';
  private status: FlashLoopStatus = 'stopped';
  private sessionId: string | null = null;
  private sessionSeq = 0;
  private controlEpoch = 0;
  private walletEpoch = 0;

  private haltReason: string | null = null;
  private lastError: string | null = null;
  private lastBlockNumber: number | null = null;
  private lastTickAt: number | null = null;
  private lastExecAt = 0;
  private cooldownUntil: number | null = null;
  private simConsecutiveReverts = 0;

  private bootRecovered = false;
  private bootRecoveryError: string | null = null;
  private bootRecoveryPromise: Promise<void> | null = null;

  private wallet: FlashLoopWalletFile | null = null;
  private walletError: string | null = null;
  private onchainStatus: FlashLoopOnchainStatus | null = null;
  private onchainError: string | null = null;
  private lastWalletPollAt = 0;
  private readonly vaultSeenHeight = new Map<string, number>();

  private l205BlockedReason: string | null = null;
  private lastL205CheckAt = 0;
  private lastUnlockRefreshAt = 0;
  private strcSamples: Array<{ at: number; price: number }> = [];
  private latestQuote: FlashLoopQuoteSnapshot | null = null;
  private confirmedBinanceAccountKey: string | null = null;
  private pendingAutoResume: {
    intent: FlashLoopRuntimeIntent;
    createdAt: number;
    attempts: number;
    nextAttemptAt: number;
    lastError: string | null;
    canceled?: boolean;
  } | null = null;
  private autoResumeView: ApyxAutoResumeView = idleAutoResumeView();

  private watcher: BlockHeadWatcher | null = null;
  private watcherStatus: BlockHeadWatcherStatus = idleWatcherStatus(false);

  private blockEvalInFlight: Promise<void> | null = null;
  private pendingBlockNumber: number | null = null;
  private tickInFlight: Promise<void> | null = null;
  private lifecycleQueue: Promise<unknown> = Promise.resolve();
  private txExecQueue: Promise<unknown> = Promise.resolve();
  private reconcileQueue: Promise<void> = Promise.resolve();
  private inFlightCommands = new Map<string, { subject: string; operation: string; payloadHash: string; promise: Promise<unknown> }>();
  private pendingHalts = new Set<Promise<void>>();

  private readonly loopStopCtrl = new AbortController();
  private readonly ioStopCtrl = new AbortController();
  private autoResumeAttemptCtrl: AbortController | null = null;
  private draining = false;
  private drained = false;
  private drainPromise: Promise<void> | null = null;
  private closed = false;

  constructor(deps: ApyxFlashLoopEngineDeps) {
    this.dataDir = deps.dataDir;
    this.getMonitorSnapshot = deps.getMonitorSnapshot;
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding;
    this.otherWallets = deps.otherWallets ?? (() => []);
    this.readLocalL205 = deps.readLocalL205;
    this.peerBusySymbols = deps.peerBusySymbols;
    this.fetchImpl = deps.fetchImpl;
    this.WebSocketImpl = deps.WebSocketImpl;
    this.directQuote = deps.directQuote;
    this.paraswapBaseUrl = deps.paraswapBaseUrl;
    this.pendleBaseUrl = deps.pendleBaseUrl;
    this.getEthPriceUsd = deps.getEthPriceUsd;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onWakeFeed = deps.onWakeFeed;
    this.onAlert = deps.onAlert;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-flash-loop] ${line}\n`));
    this.autoResumeMaxAttempts = deps.autoResumeMaxAttempts ?? AUTO_RESUME_MAX_ATTEMPTS;
    this.autoResumeMaxWaitMs = deps.autoResumeMaxWaitMs ?? AUTO_RESUME_MAX_WAIT_MS;
    this.autoResumeBackoffMs = deps.autoResumeBackoffMs && deps.autoResumeBackoffMs.length > 0
      ? deps.autoResumeBackoffMs
      : AUTO_RESUME_BACKOFF_MS;
    this.makeRpc = deps.createRpcClient ?? ((url, signal) => createEthMainnetRpc(url, { fetchImpl: deps.fetchImpl, signal }));

    this.store = ApyxFlashLoopStore.openInDir(this.dataDir);
    this.configState = this.store.loadConfig(this.now);
    this.haltReason = this.store.getMeta('halt_reason');

    this.hedger = new FlashLoopStrcHedger({
      store: this.store,
      binance: this.binance,
      binanceBinding: this.binanceBinding,
      now: this.now,
      sleep: this.sleep,
      onAlert: this.onAlert,
      onHaltNeeded: reason => { this.scheduleHalt(reason); },
      log: this.log,
    });

    this.reloadWalletFromDisk();
    this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
    this.initAutoResumeFromDisk();
  }

  private currentWalletFingerprint(): FlashLoopWalletFingerprint | null {
    if (!this.wallet) return null;
    return {
      vaultAddress: flashLoopVaultAddress(this.wallet),
      operatorAddress: flashLoopOperatorAddress(this.wallet),
      expectedOwner: flashLoopExpectedOwner(this.wallet),
      expectedCodeHash: flashLoopExpectedCodeHash(this.wallet),
      marketId: flashLoopMarketId(this.wallet),
    };
  }

  private walletFingerprintMatches(expected: FlashLoopWalletFingerprint | null): boolean {
    const actual = this.currentWalletFingerprint();
    if (!expected || !actual) return false;
    return expected.vaultAddress === actual.vaultAddress
      && expected.operatorAddress === actual.operatorAddress
      && expected.expectedOwner === actual.expectedOwner
      && expected.expectedCodeHash === actual.expectedCodeHash
      && expected.marketId === actual.marketId;
  }

  private persistRuntimeIntent(desiredStatus: 'running' | 'paused'): void {
    const isLive = this.mode === 'live';
    const fp = isLive ? this.currentWalletFingerprint() : null;
    if (isLive && !fp) return;
    const hedgeEnabledAndConfirmed = isLive
      && this.configState.config.enableBinanceHedge
      && this.confirmedBinanceAccountKey !== null;
    const intent: FlashLoopRuntimeIntent = {
      version: 1,
      desiredStatus,
      mode: this.mode,
      configRevision: this.configState.revision,
      walletFingerprint: fp,
      enableBinanceHedge: isLive ? hedgeEnabledAndConfirmed : this.configState.config.enableBinanceHedge,
      binanceAccountKey: hedgeEnabledAndConfirmed ? this.confirmedBinanceAccountKey : null,
      updatedAt: this.now(),
    };
    this.store.saveRuntimeIntent(intent);
  }

  private clearPendingAutoResumeAndIntent(resetView = true): void {
    this.pendingAutoResume = null;
    this.store.clearRuntimeIntent();
    if (resetView) this.autoResumeView = idleAutoResumeView();
  }

  private clearLiveAutoResumeIfAny(): void {
    if (this.pendingAutoResume?.intent.mode === 'live') {
      this.pendingAutoResume = null;
      this.autoResumeView = idleAutoResumeView();
    }
    const raw = this.store.getRuntimeIntentRaw();
    if (raw) {
      const parsed = parseFlashLoopRuntimeIntent(raw);
      if (!parsed.ok || parsed.intent.mode === 'live') {
        this.store.clearRuntimeIntent();
      }
    }
  }

  private blockAutoResume(intent: FlashLoopRuntimeIntent | null, reason: string, attempts = 0): void {
    this.pendingAutoResume = null;
    try {
      this.store.clearRuntimeIntent();
    } catch (err) {
      this.log(`清除循环贷 runtime_intent 失败：${sanitizeFlashLoopError(err)}`);
    }
    this.autoResumeView = {
      state: 'blocked',
      targetStatus: intent?.desiredStatus ?? null,
      targetMode: intent?.mode ?? null,
      message: reason,
      at: this.now(),
      attempts,
      lastError: reason,
    };
    this.log(`循环贷自动恢复已阻止：${reason}`);
    this.onAlert?.('apyx-fault', `【Apyx 循环贷自动恢复已阻止】${reason}`);
  }

  private initAutoResumeFromDisk(): void {
    const raw = this.store.getRuntimeIntentRaw();
    if (!raw) return;
    const parsed = parseFlashLoopRuntimeIntent(raw);
    if (!parsed.ok) {
      this.blockAutoResume(null, `循环贷持久化运行意图损坏（${parsed.error}），已清空并保持停止`);
      return;
    }
    const intent = parsed.intent;
    if (this.haltReason !== null) {
      this.blockAutoResume(intent, `存在未清除的循环贷熔断停机原因，已拒绝自动恢复：${this.haltReason}`);
      return;
    }
    if (intent.configRevision !== this.configState.revision) {
      this.blockAutoResume(intent, `循环贷参数版本已变更（重启前 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
      return;
    }
    if (intent.mode === 'live') {
      if (this.walletError || !this.wallet) {
        this.blockAutoResume(intent, `磁盘循环贷热钱包不可用或已移除（${this.walletError ?? '未配置'}），已拒绝自动恢复实盘`);
        return;
      }
      if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
        this.blockAutoResume(intent, '循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
        return;
      }
      if (this.configState.config.enableBinanceHedge) {
        if (!intent.enableBinanceHedge || !intent.binanceAccountKey) {
          this.blockAutoResume(intent, '当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
          return;
        }
        if (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== intent.binanceAccountKey) {
          this.blockAutoResume(intent, 'Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
          return;
        }
      }
    }
    const at = this.now();
    this.pendingAutoResume = {
      intent,
      createdAt: at,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
    };
    this.autoResumeView = {
      state: 'pending',
      targetStatus: intent.desiredStatus,
      targetMode: intent.mode,
      message: `服务重启后正在核验并自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`,
      at,
      attempts: 0,
      lastError: null,
    };
  }

  private scheduleHalt(reason: string): void {
    const p = this.triggerHalt(reason).catch(err => {
      this.log(`异步触发循环贷熔断异常：${sanitizeFlashLoopError(err)}`);
    }).finally(() => {
      this.pendingHalts.delete(p);
    });
    this.pendingHalts.add(p);
  }

  private async triggerHalt(reason: string): Promise<void> {
    this.controlEpoch++;
    this.stopBlockWatcher();
    const hadPending = this.pendingAutoResume;
    this.pendingAutoResume = null;
    this.confirmedBinanceAccountKey = null;
    if (hadPending || this.autoResumeView.state === 'pending') {
      this.autoResumeView = {
        state: 'blocked',
        targetStatus: hadPending?.intent.desiredStatus ?? this.autoResumeView.targetStatus,
        targetMode: hadPending?.intent.mode ?? this.autoResumeView.targetMode,
        message: `触发循环贷熔断停机，已终止自动恢复：${reason}`,
        at: this.now(),
        attempts: (hadPending?.attempts ?? this.autoResumeView.attempts) + 1,
        lastError: reason,
      };
    }
    if (this.status === 'halted' && this.haltReason === reason) return;
    this.status = 'halted';
    this.haltReason = reason;
    this.lastError = reason;
    try {
      this.store.tx(() => {
        this.store.setMeta('halt_reason', reason);
        this.store.clearRuntimeIntent();
      });
    } catch (err) {
      this.log(`落盘 halt_reason 失败：${sanitizeFlashLoopError(err)}`);
    }
    this.onAlert?.('apyx-fault', `【Apyx 循环贷熔断停机】${reason}`);
  }

  private resolveEthPriceUsd(): number {
    try {
      const val = this.getEthPriceUsd?.();
      if (typeof val === 'number' && Number.isFinite(val) && val > 100 && val < 1_000_000) {
        return val;
      }
    } catch {
      // ignore provider failure and fall back to conservative estimate
    }
    return DEFAULT_ETH_PRICE_USD;
  }

  private resolveEffectiveWsUrl(): string | null {
    return resolveFlashLoopWsRpcUrl(this.wallet);
  }

  operatorAddress(): string | null {
    return this.wallet ? flashLoopOperatorAddress(this.wallet) : null;
  }

  vaultAddress(): string | null {
    return this.wallet ? flashLoopVaultAddress(this.wallet) : null;
  }

  walletAddresses(): string[] {
    const out = new Set<string>();
    const op = this.operatorAddress();
    const vault = this.vaultAddress();
    if (op) out.add(op);
    if (vault) out.add(vault);
    return [...out];
  }

  isHighFreqNeeded(): boolean {
    if (this.status === 'running') return true;
    if (this.pendingAutoResume !== null) return true;
    if (this.store.listActivePositions().length > 0) return true;
    if (this.store.listPendingTxs().length > 0) return true;
    return false;
  }

  /** 供 oil 开关及 L205 跨模块隔离使用。 */
  busy(): string[] {
    const reasons: string[] = [];
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      reasons.push('Apyx apyUSD 循环贷处于实盘运行/暂停态，请先在循环贷页签停止实盘');
    } else if (this.pendingAutoResume?.intent.mode === 'live') {
      reasons.push('Apyx apyUSD 循环贷正在等待重启自动恢复实盘，请等待恢复完成或取消自动恢复');
    }
    const livePositions = this.store.listActivePositions('live');
    if (livePositions.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${livePositions.length} 笔未平仓实盘持仓`);
    }
    const pendingTxs = this.store.listPendingExecTxs('live');
    if (pendingTxs.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${pendingTxs.length} 笔在途链上交易`);
    }
    const unsettledHedges = this.store.listUnsettledHedges().filter(h => h.mode === 'live');
    if (unsettledHedges.length > 0) {
      reasons.push(`Apyx 循环贷仍有 ${unsettledHedges.length} 笔未结清实盘 STRC 对冲单`);
    }
    return reasons;
  }

  /** 供 CoW ApyxExecEngine、native-spread 与 aster-wick L205 双向防撞使用（P1-5 加固）。 */
  busySymbols(): ReadonlySet<string> {
    const cfg = this.configState.config;
    if (this.busy().length > 0 && cfg.enableBinanceHedge) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    const activeLive = this.store.listActivePositions('live');
    const hasHedgeExposureOrPending = activeLive.some(p =>
      cmp(sub(p.hedgeQty, p.unwoundHedgeQty), '0') > 0
      || p.status === 'hedging'
      || p.status === 'attention',
    );
    if (hasHedgeExposureOrPending) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    if (this.store.listUnsettledHedges().some(h => h.mode === 'live')) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    const pendingOpensWithHedge = this.store.listPendingExecTxs('live').some(tx => {
      if (tx.kind !== 'open' || !tx.contextJson) return false;
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<OpenTxContext>;
        return ctx.enableBinanceHedge === true;
      } catch {
        return false;
      }
    });
    if (pendingOpensWithHedge) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    return new Set();
  }

  command(requestId: string, subject: string): FlashLoopCommandRecord | null {
    return this.store.getCommand(requestId, subject);
  }

  private purgeRevokedWalletMemory(reason: string): void {
    this.wallet = null;
    this.onchainStatus = null;
    this.onchainError = reason;
    this.latestQuote = null;
    this.lastWalletPollAt = 0;
    this.vaultSeenHeight.clear();
    this.walletEpoch++;
    if (this.pendingAutoResume?.intent.mode === 'live') {
      const pending = this.pendingAutoResume;
      this.blockAutoResume(pending.intent, reason, pending.attempts + 1);
    }
    this.log(reason);
    if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
      this.scheduleHalt('磁盘循环贷热钱包凭据已被移除或篡改（L207）');
    }
  }

  /** L207：读写或签名前核对 apyx-flash-loop-wallet.json 仍在磁盘且 5 元组身份未变，被删除或篡改则立即吊销内存私钥。 */
  private ensureWalletOnDisk(expected: FlashLoopWalletFile): FlashLoopWalletFile | null {
    let disk: FlashLoopWalletFile | null = null;
    try {
      disk = readFlashLoopWallet(this.dataDir);
    } catch {
      disk = null;
    }
    if (
      !disk
      || disk.operatorPrivateKey !== expected.operatorPrivateKey
      || lower(disk.vaultAddress) !== lower(expected.vaultAddress)
      || lower(disk.expectedOwner) !== lower(expected.expectedOwner)
      || disk.expectedCodeHash.toLowerCase() !== expected.expectedCodeHash.toLowerCase()
      || disk.marketId.toLowerCase() !== expected.marketId.toLowerCase()
    ) {
      this.purgeRevokedWalletMemory('磁盘上的 apyx-flash-loop-wallet.json 已被移除或更换，热钱包已立即吊销');
      return null;
    }
    return disk;
  }

  private reloadWalletFromDisk(): void {
    cleanFlashLoopWalletTemps(this.dataDir);
    this.wallet = null;
    this.walletError = null;
    this.onchainStatus = null;
    this.onchainError = null;

    try {
      const loaded = readFlashLoopWallet(this.dataDir);
      if (loaded) {
        const opAddr = flashLoopOperatorAddress(loaded);
        const vaultAddr = flashLoopVaultAddress(loaded);
        const others = this.otherWallets();
        if (others.some(o => isAddress(o) && (lower(o) === opAddr || lower(o) === vaultAddr))) {
          this.walletError = '已录入循环贷钱包与平台其他模块（ASTER / MEV / CoW / Aster 接针）共用地址，已拒绝采用';
          this.log(this.walletError);
        } else {
          this.wallet = loaded;
        }
      }
    } catch (error) {
      this.walletError = sanitizeFlashLoopError(error);
      this.log(`读取循环贷钱包失败：${this.walletError}`);
    }
  }

  private enqueueLifecycle<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  private enqueueTxWork<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.txExecQueue.then(fn, fn);
    this.txExecQueue = next.catch(() => undefined);
    return next;
  }

  private async runIdempotent<T>(
    operation: string,
    requestId: string,
    subject: string,
    payload: unknown,
    referenceKind: string,
    execute: (markDispatched: () => void) => Promise<{ referenceId: string; value: T }>,
  ): Promise<T> {
    const payloadHash = hashPayload(operation, payload);
    const existing = this.store.getCommand(requestId, subject);
    if (existing) {
      if (existing.operation !== operation || existing.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
      }
      if (existing.state === 'rejected') {
        const errBody = (() => { try { return JSON.parse(existing.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
        throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
      }
      return JSON.parse(existing.responseJson) as T;
    }

    const flightKey = `${subject}\0${requestId}`;
    const running = this.inFlightCommands.get(flightKey);
    if (running) {
      if (running.operation !== operation || running.payloadHash !== payloadHash) {
        throw new ContractError(409, 'request_reused', '该 requestId 正在用于不同操作或不同参数');
      }
      return running.promise as Promise<T>;
    }

    const task = this.enqueueLifecycle(async () => {
      const recheck = this.store.getCommand(requestId, subject);
      if (recheck) {
        if (recheck.operation !== operation || recheck.payloadHash !== payloadHash) {
          throw new ContractError(409, 'request_reused', '该 requestId 已被用于不同操作或不同参数');
        }
        if (recheck.state === 'rejected') {
          const errBody = (() => { try { return JSON.parse(recheck.responseJson) as { code?: string; message?: string; status?: number }; } catch { return {}; } })();
          throw new ContractError(errBody.status ?? 409, errBody.code ?? 'rejected', errBody.message ?? '原请求已被拒绝');
        }
        return JSON.parse(recheck.responseJson) as T;
      }

      let dispatched = false;
      const markDispatched = () => { dispatched = true; };
      try {
        const { referenceId, value } = await execute(markDispatched);
        this.store.saveCommand({
          requestId,
          subject,
          operation,
          state: 'accepted',
          rejectionCode: null,
          referenceKind,
          referenceId,
          payloadHash,
          responseJson: JSON.stringify(value),
          acceptedAt: this.now(),
        });
        return value;
      } catch (error) {
        const isPreflightDefinitive = !dispatched
          && error instanceof ContractError
          && ((error.status >= 400 && error.status < 500) || error.status === 502 || error.status === 503);
        if (isPreflightDefinitive) {
          this.store.saveCommand({
            requestId,
            subject,
            operation,
            state: 'rejected',
            rejectionCode: rejectionCodeOf(error),
            referenceKind,
            referenceId: 'rejected',
            payloadHash,
            responseJson: JSON.stringify({ status: error.status, code: error.code, message: error.message }),
            acceptedAt: this.now(),
          });
        }
        throw error;
      }
    }).finally(() => {
      this.inFlightCommands.delete(flightKey);
    });

    this.inFlightCommands.set(flightKey, { subject, operation, payloadHash, promise: task });
    return task;
  }

  // ---- Block Head Watcher ----

  private stopBlockWatcher(): void {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
    this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
  }

  private startBlockWatcher(): void {
    this.stopBlockWatcher();
    if (this.closed || this.draining || this.status !== 'running') return;
    const wsUrl = this.resolveEffectiveWsUrl();
    const watcher = createBlockHeadWatcher({
      wsUrl,
      httpPollFallbackMs: 2_500,
      readLatestBlock: async signal => {
        const snap = this.getMonitorSnapshot();
        if (!this.wallet) return snap.blockNumber;
        try {
          const rpc = this.makeRpc(resolveFlashLoopRpcUrl(this.wallet), signal ?? this.ioStopCtrl.signal);
          const replies = await rpc.batch([{ method: 'eth_blockNumber', params: [] }]);
          if (replies[0]?.ok) {
            const num = parseHexBigInt(replies[0].result);
            if (num !== null && num > 0n && num <= BigInt(Number.MAX_SAFE_INTEGER)) {
              return Number(num);
            }
          }
        } catch {
          // fallback to monitor snapshot block
        }
        return snap.blockNumber;
      },
      onNewBlock: (blockNumber, _receivedAt, _source) => {
        this.onBlockHead(blockNumber);
      },
      onStatusChange: status => {
        this.watcherStatus = status;
      },
      log: (level, message) => {
        if (level === 'error' || level === 'warn') this.log(`[watcher:${level}] ${message}`);
      },
      WebSocketImpl: this.WebSocketImpl,
      now: this.now,
    });
    this.watcher = watcher;
    watcher.start();
    this.watcherStatus = watcher.getStatus();
  }

  /** 单飞处理区块头推进：新块到达立即调度块 N+1 评估，并发到达时合并至最新块号绝不重叠。 */
  private onBlockHead(blockNumber: number): void {
    if (this.closed || this.draining) return;
    if (this.lastBlockNumber === null || blockNumber > this.lastBlockNumber) {
      this.lastBlockNumber = blockNumber;
    }
    if (this.blockEvalInFlight) {
      this.pendingBlockNumber = Math.max(this.pendingBlockNumber ?? 0, blockNumber);
      return;
    }
    const run = async (initialBlock: number): Promise<void> => {
      let currentBlock: number | null = initialBlock;
      while (currentBlock !== null && !this.closed && !this.draining && this.status === 'running') {
        const blockToEval = currentBlock;
        this.pendingBlockNumber = null;
        try {
          await this.evaluateBlock(blockToEval, this.ioStopCtrl.signal);
        } catch (error) {
          this.lastError = sanitizeFlashLoopError(error);
          this.log(`区块 #${blockToEval} 评估异常：${this.lastError}`);
        }
        currentBlock = this.pendingBlockNumber;
      }
    };
    const p = run(blockNumber).finally(() => {
      if (this.blockEvalInFlight === p) this.blockEvalInFlight = null;
    });
    this.blockEvalInFlight = p;
  }

  // ---- Boot Recovery & Onchain Sync ----

  async recoverOnBoot(signal: AbortSignal): Promise<void> {
    if (this.bootRecoveryPromise) return this.bootRecoveryPromise;
    const p = this.runBootRecovery(signal).finally(() => {
      if (this.bootRecoveryPromise === p) this.bootRecoveryPromise = null;
    });
    this.bootRecoveryPromise = p;
    return p;
  }

  private async runBootRecovery(signal: AbortSignal): Promise<void> {
    const epoch = this.walletEpoch;
    try {
      if (this.wallet) {
        await this.refreshWalletOnchainState(signal, true);
        if (epoch !== this.walletEpoch) return;
      }
      await this.reconcilePendingTxs(signal);
      if (epoch !== this.walletEpoch) return;

      const hedgeRecov = await this.hedger.recoverUnsettledHedges(signal);
      if (epoch !== this.walletEpoch) return;
      if (hedgeRecov.attentionIds.length > 0) {
        this.log(`冷启动恢复发现 ${hedgeRecov.attentionIds.length} 笔需人工核对的 STRC 对冲仓`);
      }

      // 恢复在途对冲/平仓持仓（实盘已确认开仓但崩溃前未完成对冲时立即补对冲；崩溃遗留 unwinding 且无在途 deloop 时补平剩余空单，P0-3）
      const activeLive = this.store.listActivePositions('live');
      const pendingDeloops = this.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
      for (const pos of activeLive) {
        if (signal.aborted || this.closed) break;
        if (pos.status === 'hedging' && this.configState.config.enableBinanceHedge) {
          const outcome = await this.hedger.hedgePosition(pos.id, this.configState.config, signal);
          if (outcome.ok) {
            const fresh = this.store.getPosition(pos.id);
            if (fresh && fresh.status === 'hedging') {
              this.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: this.now() });
            }
          }
        } else if (pos.status === 'unwinding') {
          const hasPendingDeloop = pendingDeloops.some(tx => this.deloopTxTargetsPosition(tx, pos.id));
          if (!hasPendingDeloop) {
            const posCol = BigInt(pos.collateralApyRaw);
            const closedCol = BigInt(pos.closedCollateralApyRaw);
            const remCol = posCol > closedCol ? posCol - closedCol : 0n;
            const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
            const targetRemShort = (remCol === 0n || posCol <= 0n)
              ? '0'
              : fromUnits((units(pos.hedgeQty) * remCol) / posCol);
            const excessShort = cmp(netShort, targetRemShort) > 0 ? sub(netShort, targetRemShort) : '0';
            let unwindOk = true;
            if (cmp(excessShort, '0') > 0) {
              const unwindRes = await this.hedger.unwindShort(pos.id, excessShort, this.configState.config, signal);
              unwindOk = unwindRes.ok;
            }
            if (unwindOk && !signal.aborted) {
              this.tryFinalizePosition(pos.id, false);
              const after = this.store.getPosition(pos.id);
              if (after && after.status === 'unwinding' && remCol > 0n) {
                this.store.updatePosition({ ...after, status: 'hedged', updatedAt: this.now() });
              }
            }
          }
        }
      }

      if (signal.aborted || this.closed) {
        this.bootRecovered = false;
        this.bootRecoveryError = '冷启动核对被中止';
        return;
      }

      this.bootRecovered = true;
      this.bootRecoveryError = null;
    } catch (error) {
      if (epoch !== this.walletEpoch) return;
      this.bootRecovered = false;
      this.bootRecoveryError = sanitizeFlashLoopError(error);
    }
  }

  private vaultHeightKey(wallet: FlashLoopWalletFile): string {
    return [
      flashLoopVaultAddress(wallet),
      flashLoopExpectedOwner(wallet),
      flashLoopExpectedCodeHash(wallet),
      flashLoopMarketId(wallet),
    ].join('|');
  }

  private findForeignLiveState(targetVaultLower: string): {
    foreignPosCount: number;
    foreignTxCount: number;
    foreignHedgeCount: number;
  } {
    const activeLive = this.store.listActivePositions('live');
    const foreignPos = activeLive.filter(p => !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower);
    const foreignTxs = this.store.listPendingExecTxs('live').filter(t => !t.walletAddress || lower(t.walletAddress) !== targetVaultLower);
    const foreignHedges = this.store.listUnsettledHedges().filter(h => {
      if (h.mode !== 'live') return false;
      const p = this.store.getPosition(h.positionId);
      return !p || !p.vaultAddress || lower(p.vaultAddress) !== targetVaultLower;
    });
    return {
      foreignPosCount: foreignPos.length,
      foreignTxCount: foreignTxs.length,
      foreignHedgeCount: foreignHedges.length,
    };
  }

  private async readBoundFlashLoopVault(
    rpc: RpcClient,
    wallet: FlashLoopWalletFile,
    recordHeight = true,
  ): Promise<FlashLoopOnchainStatus> {
    const live = await readFlashLoopOnchainState(
      rpc,
      flashLoopVaultAddress(wallet),
      flashLoopOperatorAddress(wallet),
      flashLoopExpectedCodeHash(wallet),
      flashLoopMarketId(wallet),
      this.now,
    );
    const key = this.vaultHeightKey(wallet);
    const seenHeight = this.vaultSeenHeight.get(key) ?? 0;
    const currentHead = vaultHeadIsCurrent(live.blockNumber, live.blockTimestamp, this.now(), seenHeight);
    if (live.codeVerified && !live.error && !currentHead) {
      live.error = '节点最新区块滞后、超前或低于已核实的金库区块';
    }
    if (recordHeight && currentHead && live.codeVerified) {
      this.vaultSeenHeight.set(key, Math.max(seenHeight, live.blockNumber));
    }
    return live;
  }

  private async refreshWalletOnchainState(signal: AbortSignal, force = false, minBlockNumber?: number): Promise<boolean> {
    if (!this.wallet || this.closed || signal.aborted) return false;
    const t = this.now();
    if (!force && minBlockNumber === undefined && t - this.lastWalletPollAt < WALLET_STATE_POLL_MS) {
      return Boolean(this.onchainStatus?.positionState && !this.onchainError && !this.onchainStatus.error);
    }
    const wallet = this.ensureWalletOnDisk(this.wallet);
    if (!wallet) return false;
    const epoch = this.walletEpoch;
    const rpc = this.makeRpc(resolveFlashLoopRpcUrl(wallet), signal);
    const retryDelaysMs = minBlockNumber !== undefined ? [0, 250, 500, 1_000] : [0];
    let updated = false;
    for (let i = 0; i < retryDelaysMs.length; i++) {
      const delay = retryDelaysMs[i]!;
      if (delay > 0) await this.sleep(delay, signal);
      if (epoch !== this.walletEpoch || this.closed || signal.aborted) return false;
      try {
        const next = await this.readBoundFlashLoopVault(rpc, wallet);
        if (epoch !== this.walletEpoch || this.closed) return false;
        this.onchainStatus = next;
        this.onchainError = next.error;
        this.lastWalletPollAt = this.now();
        updated = true;
        if (this.lastBlockNumber === null || next.blockNumber > this.lastBlockNumber) {
          this.lastBlockNumber = next.blockNumber;
        }
        if (minBlockNumber === undefined || next.blockNumber >= minBlockNumber) {
          return Boolean(next.positionState && !next.error);
        }
      } catch (error) {
        if (epoch !== this.walletEpoch) return false;
        this.onchainError = sanitizeFlashLoopError(error);
        if (minBlockNumber === undefined || i === retryDelaysMs.length - 1) return false;
      }
    }
    return updated && Boolean(this.onchainStatus?.positionState && !this.onchainError && !this.onchainStatus.error);
  }

  private async refreshL205Status(signal: AbortSignal, force = false): Promise<void> {
    if (!this.configState.config.enableBinanceHedge) {
      this.l205BlockedReason = null;
      return;
    }
    if (!this.binance || !this.binanceBinding) {
      this.l205BlockedReason = '未配置 Binance 执行账户（需先启用 oil 的 Binance 账户）';
      return;
    }
    const t = this.now();
    if (!force && t - this.lastL205CheckAt < L205_REFRESH_MS) return;
    this.lastL205CheckAt = t;

    try {
      if (this.readLocalL205) {
        const local = this.readLocalL205();
        const hit = local.get(APYX_HEDGE_SYMBOL);
        if (hit) {
          this.l205BlockedReason = `L205 本地冲突：${hit}`;
          return;
        }
      }
      if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        this.l205BlockedReason = `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`;
        return;
      }
      const activeLive = this.store.listActivePositions('live');
      let ownNetShort = '0';
      for (const p of activeLive) {
        const net = sub(p.hedgeQty, p.unwoundHedgeQty);
        if (cmp(net, '0') > 0) ownNetShort = add(ownNetShort, net);
      }
      if (this.binance.nativePositions) {
        const posSnap = await this.binance.nativePositions(this.binanceBinding, { symbols: [APYX_HEDGE_SYMBOL], signal });
        let remoteShort = '0';
        for (const row of posSnap.positions) {
          if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
          if (row.side === 'long' && !isZero(row.quantity)) {
            this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
            return;
          }
          if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
        }
        if (this.hedger.activeInFlightCount() === 0 && cmp(remoteShort, ownNetShort) !== 0) {
          this.l205BlockedReason = `L205 冲突：Binance ${APYX_HEDGE_SYMBOL} 实际空仓（${remoteShort}）与本模块账本（${ownNetShort}）不一致`;
          return;
        }
      }
      if (this.binance.allOpenOrderSymbols && this.hedger.activeInFlightCount() === 0) {
        const openSyms = await this.binance.allOpenOrderSymbols(this.binanceBinding, { signal });
        if (openSyms.some(s => s.toUpperCase() === APYX_HEDGE_SYMBOL)) {
          this.l205BlockedReason = `L205 冲突：Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 挂单或条件单`;
          return;
        }
      }
      this.l205BlockedReason = null;
    } catch (error) {
      this.l205BlockedReason = `L205 隔离核验读取失败（fail-closed）：${sanitizeFlashLoopError(error)}`;
    }
  }

  private async sampleStrcPrice(snap: ApyxSnapshotView, signal: AbortSignal): Promise<{ price: number | null; fresh: boolean }> {
    const t = this.now();
    let price: number | null = null;
    let updatedAt: number | null = null;
    if (this.hedger.configured()) {
      try {
        const book = await this.hedger.readBook(signal, STRC_MAX_STALE_MS);
        price = (Number(book.bid) + Number(book.ask)) / 2;
        updatedAt = book.receivedAt;
      } catch {
        if (this.mode === 'observe' && snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
          price = snap.strc.markPrice;
          updatedAt = snap.sources.strc.at;
        }
      }
    } else if (snap.strc.markPrice !== null && snap.sources.strc.ok && snap.sources.strc.at !== null) {
      price = snap.strc.markPrice;
      updatedAt = snap.sources.strc.at;
    }

    const fresh = price !== null && updatedAt !== null && Math.max(0, t - updatedAt) <= STRC_MAX_STALE_MS;
    if (fresh && price !== null) {
      this.strcSamples.push({ at: t, price });
      const cutoff = t - STRC_HISTORY_WINDOW_MS;
      while (this.strcSamples.length > 0 && this.strcSamples[0]!.at < cutoff) {
        this.strcSamples.shift();
      }
    }
    return { price: fresh ? price : null, fresh };
  }

  private computeStrcDrop5mPct(): number | null {
    if (this.strcSamples.length < 2) return null;
    const latest = this.strcSamples[this.strcSamples.length - 1]!;
    let high5m = latest.price;
    for (const s of this.strcSamples) {
      if (latest.at - s.at <= 300_000 && s.price > high5m) high5m = s.price;
    }
    return high5m > 0 ? Math.round(((high5m - latest.price) / high5m) * 10000) / 100 : null;
  }

  // ---- Market & Anchor Derivation ----

  private deriveMarketContext(snap: ApyxSnapshotView, strcOverride?: number | null): {
    morphoMarket: ApyxSnapshotView['morpho']['markets'][number] | null;
    availableUsdc6: bigint | null;
    availableUsdc: number | null;
    utilization: number | null;
    borrowApy: number | null;
    oraclePrice24: bigint | null;
    oraclePrice: number | null;
    vaultRate18: bigint | null;
    vaultRate: number | null;
    cappedCr: number | null;
    liveEstimatedCr: number | null;
    effectiveAnchorCr: number | null;
    anchorOk: boolean;
    anchorReason: string | null;
    offHours: boolean;
    apxSpotBuyPrice: number | null;
    apxSpotSellPrice: number | null;
    apySpotBuyPrice: number | null;
    discountPct: number | null;
    realAnchorLtvCapBps: number | null;
  } {
    const cfg = this.configState.config;
    const market = snap.morpho.markets.find(m => lower(m.marketId) === MORPHO_MARKET_ID_LOWER) ?? null;
    const oc = this.onchainStatus;
    const ps = oc?.positionState ?? null;
    const vs = oc?.vaultState ?? null;

    const availableUsdc6 = ps
      ? ps.morphoAvailableLoan
      : (market?.liquidityAssets !== null && market?.liquidityAssets !== undefined && Number.isFinite(market.liquidityAssets)
        ? BigInt(Math.max(0, Math.round(market.liquidityAssets * 1e6)))
        : null);
    const availableUsdc = availableUsdc6 !== null ? scaleBigInt(availableUsdc6, APYX_DECIMALS.usdc, 2) : null;

    const oraclePrice24 = ps && ps.oraclePrice > 0n
      ? ps.oraclePrice
      : (market?.oraclePrice !== null && market?.oraclePrice !== undefined && Number.isFinite(market.oraclePrice) && market.oraclePrice > 0
        ? BigInt(Math.round(market.oraclePrice * 1e8)) * 10n ** 16n
        : null);
    const oraclePrice = oraclePrice24 !== null ? scaleBigInt(oraclePrice24, 24, 6) : null;

    const vaultRate18 = oc?.vaultRate18 && BigInt(oc.vaultRate18) > 0n
      ? BigInt(oc.vaultRate18)
      : (snap.protocol.apyVaultRate !== null && Number.isFinite(snap.protocol.apyVaultRate) && snap.protocol.apyVaultRate > 0
        ? BigInt(Math.round(snap.protocol.apyVaultRate * 1e8)) * 10n ** 10n
        : null);
    const vaultRate = vaultRate18 !== null ? scaleBigInt(vaultRate18, 18, 6) : null;

    const cappedCr = oc?.cappedCr1e8 && BigInt(oc.cappedCr1e8) > 0n
      ? scaleBigInt(BigInt(oc.cappedCr1e8), 8, 6)
      : snap.protocol.cappedCr;
    const offHours = snap.protocol.cappedCrOffHours;
    const book = this.hedger.lastBook();
    const bookFresh = book && this.now() - book.receivedAt <= STRC_MAX_STALE_MS ? book : null;
    const strcLiveUsd = strcOverride !== undefined
      ? strcOverride
      : (bookFresh
        ? (Number(bookFresh.bid) + Number(bookFresh.ask)) / 2
        : (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')
          ? null
          : (snap.sources.strc.ok ? snap.strc.markPrice : null)));
    const minCappedCr = DEFAULT_MIN_CAPPED_CR;
    // 基准价属于快照那一轮 CR；钱包自读的 CR 已换轮次时不能再配旧基准。
    // 按喂价更新时间比较：两边对 CR 的小数位处理不同，数值不能直接比。
    const walletCrUsed = Boolean(oc?.cappedCr1e8 && BigInt(oc.cappedCr1e8) > 0n);
    const sameCrRound = !walletCrUsed
      || (oc!.cappedCrUpdatedAtMs !== null && oc!.cappedCrUpdatedAtMs === snap.protocol.cappedCrUpdatedAt);
    const anchor = computeConservativeAnchor({
      cappedCr,
      cappedCrOffHours: offHours,
      strcRefUsd: sameCrRound ? anchorStrcRef(snap.protocol, strcOverride !== undefined || Boolean(bookFresh)) : null,
      strcLiveUsd,
      minCappedCr,
    });

    const apxSpotBuyPrice = snap.curves.apxUsdc.spotBuyPrice ?? snap.curves.apxUsdc.spotMidPrice;
    const apxSpotSellPrice = snap.curves.apxUsdc.spotSellPrice ?? snap.curves.apxUsdc.spotMidPrice;
    const apyInApx = snap.curves.apyApx.spotBuyPrice ?? snap.curves.apyApx.spotMidPrice ?? vaultRate;
    const apySpotBuyPrice = apxSpotBuyPrice !== null && apyInApx !== null
      ? Math.round(apxSpotBuyPrice * apyInApx * 1e6) / 1e6
      : snap.ratios.apyImpliedUsd;

    const effectiveAnchorCr = anchor.ok ? anchor.anchorCr : null;
    const discountPct = effectiveAnchorCr !== null && effectiveAnchorCr > 0 && apxSpotBuyPrice !== null
      ? Math.round(((effectiveAnchorCr - apxSpotBuyPrice) / effectiveAnchorCr) * 10000) / 100
      : null;

    const vaultMaxLtvBps = vs ? vs.maxLtvBps : MORPHO_APY_USDC_LLTV_BPS - 400;
    const realAnchorLtvCapBps = cappedCr !== null && effectiveAnchorCr !== null
      ? computeRealAnchorLtvCapBps(Math.round(cfg.targetSafeLtvPct * 100), cappedCr, effectiveAnchorCr, vaultMaxLtvBps)
      : null;

    return {
      morphoMarket: market,
      availableUsdc6,
      availableUsdc,
      utilization: market?.utilization ?? null,
      borrowApy: market?.borrowApy ?? null,
      oraclePrice24,
      oraclePrice,
      vaultRate18,
      vaultRate,
      cappedCr,
      liveEstimatedCr: anchor.liveEstimatedCr,
      effectiveAnchorCr,
      anchorOk: anchor.ok,
      anchorReason: anchor.reason,
      offHours,
      apxSpotBuyPrice,
      apxSpotSellPrice,
      apySpotBuyPrice,
      discountPct,
      realAnchorLtvCapBps,
    };
  }

  // ---- Block N+1 Evaluation & Execution ----

  private async evaluateBlock(blockNumber: number, signal: AbortSignal): Promise<void> {
    if (this.closed || this.draining || this.status !== 'running' || signal.aborted) return;
    const tickEpoch = this.controlEpoch;
    const tickSessionId = this.sessionId;
    const cfg = this.configState.config;
    const t = this.now();
    this.lastTickAt = t;

    // 1) 首要结清在途链上交易（使块 N+1 刚确认即立刻触发对冲或平仓）
    await this.reconcilePendingTxs(signal);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 2) 刷新链上金库状态（实盘每块/按需刷新，验证 L207 凭据仍在磁盘）
    if (this.wallet) {
      await this.refreshWalletOnchainState(signal, this.mode === 'live');
      if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;
    }

    const snap = this.getMonitorSnapshot();
    const strc = await this.sampleStrcPrice(snap, signal);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    if (this.mode === 'live' && cfg.enableBinanceHedge) {
      await this.refreshL205Status(signal, false);
      if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;
    }

    // 3) 检查 STRC 急跌熔断
    const drop5m = this.computeStrcDrop5mPct();
    if (drop5m !== null && drop5m >= cfg.maxStrcDropPct) {
      this.cooldownUntil = t + cfg.cooldownSec * 1000;
      this.lastError = `STRC 5 分钟急跌 ${drop5m.toFixed(2)}%（>= ${cfg.maxStrcDropPct}%），冷却 ${cfg.cooldownSec}s 暂停新开循环贷`;
      this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 急跌熔断】${this.lastError}`);
    }

    const ctx = this.deriveMarketContext(snap, strc.price);

    // 4) 检查已对冲持仓的自动回归退出与紧急 LTV 减仓（即使处于开仓冷却或 Morpho 100% 利用率也照常允许平仓！）
    await this.evaluateActivePositionExits(blockNumber, ctx, signal, tickEpoch, tickSessionId);
    if (this.controlEpoch !== tickEpoch || this.status !== 'running' || signal.aborted) return;

    // 5) 开仓门禁检查
    if (!this.canOpenNewLoop(snap, strc.fresh, ctx, t)) return;

    // 6) 执行开仓规划、三路并行比价与（观察演练 / 实盘块 N+1 提交）
    await this.executeOpenLoop({
      blockNumber,
      snap,
      ctx,
      routerPreference: cfg.routerPreference,
      equityUsdc: cfg.equityPerTradeUsdc,
      expectedEpoch: tickEpoch,
      expectedSessionId: tickSessionId,
      signal,
      manual: false,
    });
  }

  private async readFreshLatestBlockNumber(rpc: RpcClient, fallback: number): Promise<number> {
    try {
      const replies = await rpc.batch([{ method: 'eth_blockNumber', params: [] }]);
      if (replies[0]?.ok) {
        const n = parseHexBigInt(replies[0].result);
        if (n !== null && n > 0n && n <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const num = Number(n);
          if (this.lastBlockNumber === null || num > this.lastBlockNumber) {
            this.lastBlockNumber = num;
          }
          return num;
        }
      }
    } catch {
      // fall back to caller-known blockNumber
    }
    return fallback;
  }

  /** P1-6：自动开仓与人工单块触发共享的实盘安全门禁；仅 manual 时豁免 minDiscountPct 与 cooldownSec。 */
  private checkOpenSafetyGates(
    snap: ApyxSnapshotView,
    strcFresh: boolean,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    nowMs: number,
    options: { checkOpportunity: boolean },
  ): { ok: true } | { ok: false; code: string; message: string; halt?: boolean; silent?: boolean } {
    const cfg = this.configState.config;
    if (this.store.listPendingExecTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) {
      return { ok: false, code: 'tx_pending', message: '已有在途循环贷链上交易尚未结清', silent: true };
    }
    if (this.store.listActivePositions(this.mode).some(p => p.status === 'attention')) {
      return { ok: false, code: 'attention_position', message: '存在待人工核对的异常循环贷持仓', halt: true };
    }

    const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
    if (Math.max(canonicalReverts, this.simConsecutiveReverts) >= cfg.maxConsecutiveReverts) {
      return {
        ok: false,
        code: 'consecutive_reverts_limit',
        message: `连续链上/模拟失败已达阈值（${cfg.maxConsecutiveReverts} 次），触发熔断停机`,
        halt: true,
      };
    }

    if (options.checkOpportunity) {
      if (this.cooldownUntil !== null && nowMs < this.cooldownUntil) {
        return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
      }
      if (this.lastExecAt > 0 && nowMs - this.lastExecAt < cfg.cooldownSec * 1000) {
        return { ok: false, code: 'cooldown', message: '冷却中', silent: true };
      }
    }

    const rpcAgeMs = snap.sources.rpc.at !== null ? nowMs - snap.sources.rpc.at : Infinity;
    if (!snap.sources.rpc.ok || rpcAgeMs > RPC_SNAP_MAX_STALE_MS) {
      return { ok: false, code: 'snapshot_stale', message: '主网监控快照陈旧或不可用，跳过新开仓' };
    }

    if (!ctx.anchorOk || ctx.effectiveAnchorCr === null || ctx.cappedCr === null) {
      return { ok: false, code: 'anchor_unavailable', message: ctx.anchorReason ?? '保守锚不可用（美股休市缺新鲜 STRC 或 CR 异常）' };
    }
    if (ctx.apxSpotBuyPrice === null || ctx.discountPct === null) {
      return { ok: false, code: 'price_unavailable', message: '缺少有效的 apxUSD 现货买价，跳过新开仓' };
    }
    if (options.checkOpportunity && ctx.discountPct < cfg.minDiscountPct) {
      return { ok: false, code: 'discount_below_min', message: '当前折价未达开仓阈值', silent: true };
    }

    if (ctx.availableUsdc === null || ctx.availableUsdc < cfg.minMorphoAvailableUsdc) {
      return {
        ok: false,
        code: 'morpho_liquidity_low',
        message: `Morpho 可用 USDC（$${ctx.availableUsdc?.toFixed(0) ?? '未知'}）低于最低准入门槛 $${cfg.minMorphoAvailableUsdc}`,
      };
    }
    if (ctx.borrowApy !== null && ctx.borrowApy * 100 > cfg.maxMorphoBorrowApyPct) {
      return {
        ok: false,
        code: 'morpho_apy_high',
        message: `Morpho 借款 APY（${(ctx.borrowApy * 100).toFixed(2)}%）高于上限 ${cfg.maxMorphoBorrowApyPct}%`,
      };
    }
    if (this.mode === 'live' && ctx.borrowApy === null) {
      return { ok: false, code: 'morpho_apy_missing', message: '实盘缺少 Morpho 实时借款 APY 数据（fail-closed）' };
    }

    if (this.mode === 'live') {
      if (!this.wallet || !this.onchainStatus || this.onchainError) {
        return { ok: false, code: 'onchain_missing', message: this.onchainError ?? '未读到循环贷金库链上状态' };
      }
      const oc = this.onchainStatus;
      if (oc.codeHashMismatch || oc.codeMissing || !oc.codeVerified || oc.stateReadUnauthorized || !oc.marketMatches || !oc.operatorMatches || !oc.ownerSeparationOk) {
        return { ok: false, code: 'vault_verification_failed', message: oc.error ?? '循环贷金库链上代码指纹、市场参数或冷热分权校验失败', halt: true };
      }
      if (oc.error) {
        return { ok: false, code: 'onchain_error', message: oc.error };
      }
      const vs = oc.vaultState;
      const ps = oc.positionState;
      if (!vs || !ps) {
        return { ok: false, code: 'onchain_incomplete', message: '循环贷金库链上状态读取不完整' };
      }
      const expOwner = flashLoopExpectedOwner(this.wallet);
      if (lower(vs.owner) !== expOwner) {
        return {
          ok: false,
          code: 'owner_mismatch',
          message: `链上金库 Owner（${vs.owner}）与期望冷钱包（${expOwner}）不一致`,
          halt: true,
        };
      }
      if (lower(vs.pendingOwner) !== ZERO_ADDR_LOWER) {
        return { ok: false, code: 'pending_owner', message: '金库存在未清零的待接管 pendingOwner，暂停自动执行', halt: true };
      }
      if (vs.paused) {
        return { ok: false, code: 'vault_paused', message: '循环贷金库处于链上暂停状态（paused=true）', halt: true };
      }
      if (oc.paraswapAllowed !== true && oc.pendleAllowed !== true) {
        return { ok: false, code: 'no_router_allowed', message: '金库链上尚未启用 ParaSwap V6.2 或 Pendle V4 路由器白名单，请由冷钱包调用 setRouter' };
      }
      if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单' };
      }
      if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
        return { ok: false, code: 'router_not_allowed', message: '策略路由偏好为 Pendle V4，但金库链上未将其加入白名单' };
      }
      if (ctx.cappedCr === null || ctx.cappedCr < DEFAULT_MIN_CAPPED_CR || ctx.cappedCr > 1.05) {
        return { ok: false, code: 'cr_invalid', message: 'Chainlink Capped CR 当前无效或超出安全区间' };
      }
      const eth = scaleBigInt(BigInt(this.onchainStatus.operatorEthWei), 18, 6);
      if (eth < cfg.minEthGas) {
        return { ok: false, code: 'low_eth_gas', message: `Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH` };
      }
      if (cfg.enableBinanceHedge) {
        if (!this.confirmedBinanceAccountKey || !this.binanceBinding || this.confirmedBinanceAccountKey !== hedgeAccountKey(this.binanceBinding)) {
          return { ok: false, code: 'binance_unconfirmed', message: '运行中新开启了 Binance 对冲或账户已变更，请先停机并通过账户二次确认重启实盘' };
        }
        if (!strcFresh) {
          return { ok: false, code: 'strc_stale', message: 'Binance STRCUSDT 盘口陈旧，暂停实盘开仓' };
        }
        if (this.l205BlockedReason) {
          return { ok: false, code: 'l205_blocked', message: this.l205BlockedReason };
        }
        if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
          return { ok: false, code: 'l205_blocked', message: `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被兄弟模块占用` };
        }
      }
    }
    return { ok: true };
  }

  private canOpenNewLoop(
    snap: ApyxSnapshotView,
    strcFresh: boolean,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    nowMs: number,
  ): boolean {
    const gate = this.checkOpenSafetyGates(snap, strcFresh, ctx, nowMs, { checkOpportunity: true });
    if (gate.ok) return true;
    if (gate.halt) {
      this.scheduleHalt(gate.message);
    } else if (!gate.silent) {
      this.lastError = gate.message;
    }
    return false;
  }

  private async evaluateActivePositionExits(
    blockNumber: number,
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>,
    signal: AbortSignal,
    expectedEpoch: number,
    expectedSessionId: string | null,
  ): Promise<void> {
    if (this.store.listPendingExecTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) return;
    const cfg = this.configState.config;
    const hedgedPositions = this.store.listActivePositions(this.mode).filter(p => p.status === 'hedged');
    if (hedgedPositions.length === 0) return;

    const ps = this.onchainStatus?.positionState ?? null;
    const currentLtvPct = ps && ps.debt > 0n
      ? Number(ps.ltvBps) / 100
      : null;
    const emergencyByLtv = currentLtvPct !== null && currentLtvPct >= cfg.emergencyDeLoopLtvPct;

    const crRatioPct = ctx.effectiveAnchorCr !== null && ctx.effectiveAnchorCr > 0 && ctx.apxSpotSellPrice !== null
      ? (ctx.apxSpotSellPrice / ctx.effectiveAnchorCr) * 100
      : null;
    const exitByReversion = crRatioPct !== null && crRatioPct >= cfg.targetExitCrRatioPct;

    if (!emergencyByLtv && !exitByReversion) return;

    const targetPos = hedgedPositions[0]!;
    const reason = emergencyByLtv
      ? `Morpho 实时 LTV（${currentLtvPct!.toFixed(2)}%）触及紧急减仓线 ${cfg.emergencyDeLoopLtvPct}%`
      : `apxUSD / 实时锚比率（${crRatioPct!.toFixed(2)}%）触及回归退出目标 ${cfg.targetExitCrRatioPct}%`;

    this.log(`自动触发单块平仓 executeDeLoop（持仓 ${targetPos.id.slice(0, 8)}）：${reason}`);
    await this.executeDeLoopInternal({
      blockNumber,
      positionId: targetPos.id,
      closeAll: emergencyByLtv,
      routerPreference: 'auto', // 平仓始终允许并行比价让 Pendle V4 胜出
      signal,
      reason,
      throwOnError: false,
      manual: false,
      expectedEpoch,
      expectedSessionId,
    });
  }

  private async executeOpenLoop(params: {
    blockNumber: number;
    snap: ApyxSnapshotView;
    ctx: ReturnType<ApyxFlashLoopEngine['deriveMarketContext']>;
    routerPreference: FlashLoopRouterPreference;
    equityUsdc: number;
    expectedEpoch: number;
    expectedSessionId: string | null;
    signal: AbortSignal;
    manual: boolean;
    markDispatched?: () => void;
  }): Promise<{ tx: FlashLoopTxRecord; position: FlashLoopPositionRecord | null }> {
    return this.enqueueTxWork(async () => {
      const { blockNumber, ctx, routerPreference, equityUsdc, signal, manual, markDispatched } = params;
      const cfg = this.configState.config;
      const configRevAtStart = this.configState.revision;
      const walletEpochAtStart = this.walletEpoch;

      if (!manual && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
        throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次开仓');
      }
      if (this.store.listPendingExecTxs(this.mode, this.vaultAddress(), this.operatorAddress()).length > 0) {
        throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
      }

      const equityUsdc6 = BigInt(Math.round(equityUsdc * 1e6));
      if (ctx.effectiveAnchorCr === null || ctx.cappedCr === null || ctx.oraclePrice24 === null || ctx.vaultRate18 === null || ctx.apySpotBuyPrice === null || ctx.availableUsdc6 === null) {
        throw new ContractError(409, 'market_not_ready', '缺少计算单块循环贷规模所需的预言机、汇率或 Morpho 流动性数据');
      }

      const oc = this.onchainStatus;
      const ps = oc?.positionState ?? null;
      const vs = oc?.vaultState ?? null;
      const vaultCurrentDebt6 = this.mode === 'live' && ps ? ps.debt : this.sumObserveDebt6();
      const vaultCurrentCol18 = this.mode === 'live' && ps ? ps.collateral : this.sumObserveCol18();
      const cfgMaxDebt6 = BigInt(Math.round(cfg.maxTotalDebtUsdc * 1e6));
      const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
      const vaultMaxLtvBps = vs ? vs.maxLtvBps : MORPHO_APY_USDC_LLTV_BPS - 400;

      if (this.mode === 'live' && ps && ps.loanBalance < equityUsdc6) {
        throw new ContractError(409, 'insufficient_vault_usdc', `金库可用 USDC 余额不足本笔自有本金 $${equityUsdc}`);
      }

      const sizing = planFlashLoopSizing({
        equityUsdc6,
        effectiveAnchorCr: ctx.effectiveAnchorCr,
        cappedCr: ctx.cappedCr,
        vaultRate18: ctx.vaultRate18,
        morphoOraclePrice24: ctx.oraclePrice24,
        spotApyPriceUsdc: ctx.apySpotBuyPrice,
        targetSafeLtvBps: Math.round(cfg.targetSafeLtvPct * 100),
        vaultMaxLtvBps,
        vaultCurrentDebtUsdc6: vaultCurrentDebt6,
        vaultMaxTotalDebtUsdc6: vaultMaxDebt6,
        morphoAvailableUsdc6: ctx.availableUsdc6,
        morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
        minMorphoAvailableUsdc6: BigInt(Math.round(cfg.minMorphoAvailableUsdc * 1e6)),
        vaultCurrentCollateralApy18: vaultCurrentCol18,
      });

      if (!sizing.ok) {
        this.lastError = sizing.reason ?? '循环贷动态缩量规划未通过';
        throw new ContractError(409, 'sizing_rejected', this.lastError);
      }

      const vaultAddr = this.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
      const opAddr = this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
      const rpc = this.makeRpc(resolveFlashLoopRpcUrl(this.wallet), signal);
      const gasPriceWei = oc ? BigInt(oc.baseFeePerGasWei) : undefined;

      const route = await quoteBestFlashLoopRoute({
        direction: 'open',
        amountInRaw: sizing.totalUsdc6,
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        maxSlippageBps: cfg.maxSlippageBps,
        routerPreference,
        allowParaswap: this.mode === 'live' ? oc?.paraswapAllowed === true : (oc?.paraswapAllowed ?? true),
        allowPendle: this.mode === 'live' ? oc?.pendleAllowed === true : (oc?.pendleAllowed ?? true),
        directQuote: this.directQuote,
        rpcClient: rpc,
        gasPriceWei,
        ethPriceUsd: this.resolveEthPriceUsd(),
        apyPriceUsd: ctx.apySpotBuyPrice,
        fetchImpl: this.fetchImpl,
        paraswapBaseUrl: this.paraswapBaseUrl,
        pendleBaseUrl: this.pendleBaseUrl,
        signal,
        now: this.now,
      });

      if (this.walletEpoch === walletEpochAtStart) {
        this.latestQuote = {
          ok: route.ok,
          direction: 'open',
          inputAmountRaw: sizing.totalUsdc6.toString(),
          selected: route.selected ? serializeCandidate(route.selected) : null,
          candidates: route.candidates.map(serializeCandidate),
          sizing: serializeSizing(sizing),
          reason: route.reason,
          quotedAt: this.now(),
        };
      }

      if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
        this.lastError = `白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`;
        throw new ContractError(502, 'route_unavailable', this.lastError);
      }
      const selected = route.selected;
      const selectedRouterAddress = selected.routerAddress!;

      // 观察模式：全流程链上读 + 真实三路比价 + 模拟落盘，绝不签发实盘交易或调用 Binance 下单
      if (this.mode === 'observe') {
        const nowMs = this.now();
        const txId = randomUUID();
        const posId = randomUUID();
        const simTxHash = `0x${createHash('sha256').update(`obs-open-${txId}-${nowMs}`).digest('hex')}`;
        const apyOutNum = scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6);
        const equityNum = scaleBigInt(sizing.equityUsdc6, APYX_DECIMALS.usdc, 2);
        const debtNum = scaleBigInt(sizing.flashAmountUsdc6, APYX_DECIMALS.usdc, 2);
        const entryPriceUsdc = apyOutNum > 0 ? Math.round(((equityNum + debtNum) / apyOutNum) * 1e6) / 1e6 : ctx.apySpotBuyPrice;

        const pos: FlashLoopPositionRecord = {
          id: posId,
          mode: 'observe',
          status: cfg.enableBinanceHedge ? 'hedging' : 'hedged',
          vaultAddress: this.vaultAddress(),
          equityUsdc: equityNum,
          debtUsdc: debtNum,
          collateralApy: apyOutNum,
          equityUsdcRaw: sizing.equityUsdc6.toString(),
          debtUsdcRaw: sizing.flashAmountUsdc6.toString(),
          collateralApyRaw: selected.expectedOutRaw.toString(),
          borrowSharesRaw: sizing.flashAmountUsdc6.toString(),
          closedCollateralApyRaw: '0',
          repaidDebtUsdcRaw: '0',
          entryPriceUsdc,
          entryAnchorCr: ctx.effectiveAnchorCr,
          entryVaultRate: ctx.vaultRate ?? 1,
          entryVaultRate18: ctx.vaultRate18.toString(),
          routerUsed: selected.routerMode,
          openTxHash: simTxHash,
          closeTxHash: null,
          hedgeSymbol: APYX_HEDGE_SYMBOL,
          hedgeRatio: cfg.hedgeRatio,
          targetHedgeQty: '0',
          hedgeQty: '0',
          unwoundHedgeQty: '0',
          hedgeAvgPrice: null,
          unwindAvgPrice: null,
          hedgeFeeUsdc: 0,
          realizedPnlUsdc: null,
          attentionReason: null,
          createdAt: nowMs,
          updatedAt: nowMs,
          closedAt: null,
        };
        const txRec: FlashLoopTxRecord = {
          id: txId,
          kind: 'open',
          mode: 'observe',
          positionId: posId,
          status: 'confirmed',
          txHash: simTxHash,
          nonce: 0,
          targetBlock: blockNumber + 1,
          blockNumber: blockNumber + 1,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: selected.routerMode,
          builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
          gasUsed: selected.estimatedGas?.toString() ?? '650000',
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: equityNum,
          debtDeltaUsdc: debtNum,
          apyDelta: apyOutNum,
          walletAddress: this.vaultAddress(),
          operatorAddress: this.operatorAddress(),
          deadlineBlock: blockNumber + cfg.blockDeadlineOffset,
          contextJson: null,
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };
        this.store.tx(() => {
          this.store.insertPosition(pos);
          this.store.insertTx(txRec);
        });
        if (cfg.enableBinanceHedge) {
          await this.hedger.hedgePosition(posId, cfg, signal, params.snap.strc.markPrice);
        }
        const refreshed = this.store.getPosition(posId);
        if (refreshed && refreshed.status === 'hedging') {
          this.store.updatePosition({ ...refreshed, status: 'hedged', updatedAt: this.now() });
        }
        this.lastExecAt = this.now();
        this.lastError = null;
        return { tx: txRec, position: this.store.getPosition(posId) };
      }

      // ---- 实盘执行路径 ----
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
      if (!manual && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
        throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次实盘开仓');
      }

      if (cfg.enableBinanceHedge) {
        if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL) || this.l205BlockedReason) {
          throw new ContractError(409, 'l205_blocked', this.l205BlockedReason ?? 'L205 隔离阻断');
        }
        const rules = await this.hedger.readRules(signal);
        const book = await this.hedger.readBook(signal, STRC_MAX_STALE_MS);
        const chk = this.hedger.checkApyHedgeable({
          apyQty18: selected.minOutRaw,
          vaultRate18: ctx.vaultRate18,
          effectiveAnchorCr: ctx.effectiveAnchorCr,
          hedgeRatio: cfg.hedgeRatio,
          strcRefPrice: book.bid,
          rules,
        });
        if (!chk.ok) {
          throw new ContractError(409, 'hedge_not_viable', chk.reason ?? '预计对冲量不满足 Binance 最小下单约束');
        }
      }

      const liveRpc = this.makeRpc(resolveFlashLoopRpcUrl(liveWallet), signal);
      // P1-4：三路比价耗时后重读最新块高，确保 targetBlock = freshLatest + 1 且 deadlineBlock >= targetBlock
      const freshLatest = await this.readFreshLatestBlockNumber(liveRpc, blockNumber);
      const initialTargetBlock = freshLatest + 1;
      const deadlineBlock = BigInt(initialTargetBlock + cfg.blockDeadlineOffset - 1);
      let plan;
      try {
        plan = await planFlashLoopOperatorTx(
          liveRpc,
          flashLoopVaultAddress(liveWallet),
          flashLoopOperatorAddress(liveWallet),
          flashLoopExpectedCodeHash(liveWallet),
          {
            kind: 'execute_flash_loop',
            params: {
              equityLoan: sizing.equityUsdc6,
              flashAmountLoan: sizing.flashAmountUsdc6,
              minColOut: selected.minOutRaw,
              router: selectedRouterAddress,
              routerData: selected.routerData,
              deadlineBlock,
            },
          },
          {
            maxGasGwei: cfg.maxGasGwei,
            priorityFeeGwei: cfg.priorityFeeGwei,
            simulate: true,
          },
        );
      } catch (error) {
        if (error instanceof ContractError && error.code === 'simulation_reverted') {
          this.simConsecutiveReverts++;
          if (this.simConsecutiveReverts >= cfg.maxConsecutiveReverts) {
            this.scheduleHalt(`连续 eth_call 模拟回滚达到 ${this.simConsecutiveReverts} 次：${error.message}`);
          }
        }
        this.lastError = sanitizeFlashLoopError(error);
        throw error;
      }

      if (plan.blockNumber >= Number(deadlineBlock)) {
        const msg = `开仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`;
        this.lastError = msg;
        throw new ContractError(409, 'block_advanced', msg);
      }

      // P0-1（L207 / L202 / L089）：跨多次网络 await 后、签名落盘广播前同步复核磁盘热钱包、会话控制态与参数修订
      if (this.closed || this.draining || signal.aborted) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘开仓签名');
      }
      if (!this.wallet || this.walletEpoch !== walletEpochAtStart || !this.ensureWalletOnDisk(this.wallet)) {
        throw new ContractError(409, 'wallet_revoked', '开仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
      }
      if (this.configState.revision !== configRevAtStart) {
        throw new ContractError(409, 'config_changed', '开仓规划期间风控参数已修订（L089），已取消本次签名');
      }
      if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
        throw new ContractError(409, 'session_changed', '开仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
      }

      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      const nowMs = this.now();
      const txId = randomUUID();
      const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
      const bundleSpan = cfg.submitMode === 'bundle'
        ? Math.max(1, Math.min(2, Number(deadlineBlock) - targetBlock + 1))
        : 1;
      const txContext: OpenTxContext = {
        kind: 'open',
        equityUsdcRaw: sizing.equityUsdc6.toString(),
        flashAmountUsdcRaw: sizing.flashAmountUsdc6.toString(),
        minApyOutRaw: selected.minOutRaw.toString(),
        routerMode: selected.routerMode,
        entryAnchorCr: ctx.effectiveAnchorCr,
        entryVaultRate: ctx.vaultRate ?? 1,
        entryVaultRate18: ctx.vaultRate18.toString(),
        hedgeRatio: cfg.hedgeRatio,
        enableBinanceHedge: cfg.enableBinanceHedge,
        preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
        preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
        preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
        preLoanBalanceRaw: (ps?.loanBalance ?? 0n).toString(),
      };
      const txRec: FlashLoopTxRecord = {
        id: txId,
        kind: 'open',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlock,
        blockNumber: null,
        blockHash: null,
        submitMode: cfg.submitMode,
        routerMode: selected.routerMode,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: scaleBigInt(sizing.equityUsdc6, APYX_DECIMALS.usdc, 2),
        debtDeltaUsdc: scaleBigInt(sizing.flashAmountUsdc6, APYX_DECIMALS.usdc, 2),
        apyDelta: scaleBigInt(selected.expectedOutRaw, APYX_DECIMALS.apyUsd, 6),
        walletAddress: flashLoopVaultAddress(liveWallet),
        operatorAddress: flashLoopOperatorAddress(liveWallet),
        deadlineBlock: Number(deadlineBlock),
        contextJson: JSON.stringify(txContext),
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      // L095 / L212：先同步落库 inflight，落库失败绝不发往 Builder/RPC
      this.store.tx(() => {
        this.store.insertTx(txRec);
      });
      markDispatched?.();

      const submitRes = await submitFlashLoopTransaction({
        rawTx: signed.raw,
        txHash: signed.hash,
        targetBlockNumber: targetBlock,
        submitMode: cfg.submitMode,
        builderEndpoints: cfg.builderEndpoints,
        identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
        fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
        blockSpan: bundleSpan,
        fetchImpl: this.fetchImpl,
        signal,
        now: this.now,
      });

      const outcome = this.recordSubmitOutcome({
        txRec,
        submitRes,
        rejectedErrorFallback: '所有提交通道均确定性拒绝（未滑落公开内存池）',
        unknownErrorFallback: '部分提交通道超时或返回不确定状态，已保留在途状态等待链上权威对账',
        revertDeloopTargets: false,
      });
      if (outcome.rejected) {
        this.lastError = outcome.finalTx.error;
        this.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递被全部通道拒绝（严守不滑落公开池）：${outcome.finalTx.error}`);
        throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '私有通道全部拒绝');
      }
      if (outcome.alreadySettled) {
        this.lastExecAt = this.now();
        this.lastError = null;
        this.log(`开仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
        return { tx: outcome.finalTx, position: outcome.finalTx.positionId ? this.store.getPosition(outcome.finalTx.positionId) : null };
      }
      if (!submitRes.ok) {
        this.lastExecAt = this.now();
        this.lastError = outcome.finalTx.error;
        this.log(`开仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 等链上权威对账）：${outcome.finalTx.error}`);
        this.onAlert?.('apyx-fault', `【Apyx 循环贷开仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途并等待链上回执/Nonce 结清：${outcome.finalTx.error}`);
        return { tx: outcome.finalTx, position: null };
      }

      this.lastExecAt = this.now();
      this.lastError = null;
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷开仓已投递】目标块 #${targetBlock}，路由 ${selected.routerMode}，自有 $${txRec.equityUsdc} / 借入 $${txRec.debtDeltaUsdc}，已受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
      );
      return { tx: outcome.finalTx, position: null };
    });
  }

  private async executeDeLoopInternal(params: {
    blockNumber: number;
    positionId: string | null;
    closeAll: boolean;
    repaySharesOverride?: bigint;
    withdrawApyOverride?: bigint;
    routerPreference: FlashLoopRouterPreference;
    signal: AbortSignal;
    reason: string;
    throwOnError: boolean;
    allowedMode?: FlashLoopMode;
    manual?: boolean;
    expectedEpoch?: number;
    expectedSessionId?: string | null;
    markDispatched?: () => void;
  }): Promise<FlashLoopTxRecord | null> {
    return this.enqueueTxWork(async () => {
      try {
        const cfg = this.configState.config;
        const configRevAtStart = this.configState.revision;
        const deLoopWalletEpoch = this.walletEpoch;
        if (params.manual === false && (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running')) {
          throw new ContractError(409, 'session_changed', '会话状态已变更，取消本次自动平仓');
        }
        const pos = params.positionId ? this.store.getPosition(params.positionId) : null;
        if (params.positionId && !pos) throw new ContractError(404, 'not_found', '指定持仓记录不存在');
        if (pos && pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        const oc = this.onchainStatus;
        const ps = oc?.positionState ?? null;
        const vs = oc?.vaultState ?? null;
        if (!pos && this.wallet && !ps && params.allowedMode === 'observe') {
          throw new ContractError(409, 'onchain_state_unknown', '尚未读到金库链上仓位，无法确认无链上抵押，拒绝以观察模式执行平仓');
        }
        const hasLivePosOrOnchain = this.store.listActivePositions('live').length > 0
          || Boolean(this.wallet && ps && ps.collateral > 0n);
        const effectiveMode: FlashLoopMode = pos
          ? pos.mode
          : (this.mode === 'live' || hasLivePosOrOnchain ? 'live' : 'observe');
        // P0 跨端硬锁：严禁 confirmWallet='observe' 在任何竞态下升级执行实盘平仓
        if (effectiveMode === 'live' && params.allowedMode === 'observe') {
          throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
        }
        const livePs = effectiveMode === 'live' ? ps : null;
        if (this.store.listPendingExecTxs(effectiveMode, this.vaultAddress(), this.operatorAddress()).length > 0) {
          throw new ContractError(409, 'tx_pending', '已有在途循环贷链上交易尚未结清');
        }

        const activeInMode = this.store.listActivePositions(effectiveMode);
        const effectiveCloseAll = params.closeAll || (!pos && params.repaySharesOverride === undefined && params.withdrawApyOverride === undefined);
        const targetPositions: FlashLoopPositionRecord[] = effectiveCloseAll
          ? activeInMode
          : (pos ? [pos] : activeInMode);

        let repayShares: bigint;
        let withdrawApy: bigint;
        if (params.repaySharesOverride !== undefined && params.withdrawApyOverride !== undefined) {
          repayShares = params.repaySharesOverride;
          withdrawApy = params.withdrawApyOverride;
        } else if (effectiveCloseAll && livePs && livePs.collateral > 0n) {
          repayShares = livePs.borrowShares;
          withdrawApy = livePs.collateral;
        } else if (effectiveCloseAll && targetPositions.length > 0) {
          let sumCol = 0n;
          let sumShares = 0n;
          for (const tp of targetPositions) {
            const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
            if (rem > 0n) sumCol += rem;
            sumShares += BigInt(tp.borrowSharesRaw);
          }
          withdrawApy = sumCol;
          repayShares = sumShares;
        } else if (pos) {
          const remCol = BigInt(pos.collateralApyRaw) - BigInt(pos.closedCollateralApyRaw);
          const posShares = BigInt(pos.borrowSharesRaw);
          withdrawApy = livePs ? (remCol > livePs.collateral ? livePs.collateral : remCol) : remCol;
          repayShares = livePs ? (posShares > livePs.borrowShares ? livePs.borrowShares : posShares) : posShares;
          // 仅剩最后一笔活跃仓时按全额 borrowShares 结清，避免 1-2 wei 利息尘埃残留
          if (livePs && activeInMode.length <= 1) {
            repayShares = livePs.borrowShares;
            withdrawApy = livePs.collateral;
          }
        } else if (livePs && livePs.collateral > 0n) {
          repayShares = livePs.borrowShares;
          withdrawApy = livePs.collateral;
        } else {
          throw new ContractError(409, 'no_position', '当前无可平仓的循环贷抵押仓位');
        }

        if (withdrawApy <= 0n) {
          throw new ContractError(409, 'zero_collateral', '可撤回的 apyUSD 抵押品数量为零');
        }

        const vaultAddr = this.vaultAddress() ?? PREVIEW_DUMMY_VAULT;
        const opAddr = this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR;
        const rpc = this.makeRpc(resolveFlashLoopRpcUrl(this.wallet), params.signal);
        const gasPriceWei = oc ? BigInt(oc.baseFeePerGasWei) : undefined;

        const route = await quoteBestFlashLoopRoute({
          direction: 'close',
          amountInRaw: withdrawApy,
          vaultAddress: vaultAddr,
          operatorAddress: opAddr,
          maxSlippageBps: cfg.maxSlippageBps,
          routerPreference: params.routerPreference,
          allowParaswap: effectiveMode === 'live' ? oc?.paraswapAllowed === true : (oc?.paraswapAllowed ?? true),
          allowPendle: effectiveMode === 'live' ? oc?.pendleAllowed === true : (oc?.pendleAllowed ?? true),
          directQuote: this.directQuote,
          rpcClient: rpc,
          gasPriceWei,
          ethPriceUsd: this.resolveEthPriceUsd(),
          fetchImpl: this.fetchImpl,
          paraswapBaseUrl: this.paraswapBaseUrl,
          pendleBaseUrl: this.pendleBaseUrl,
          signal: params.signal,
          now: this.now,
        });

        if (this.walletEpoch === deLoopWalletEpoch) {
          this.latestQuote = {
            ok: route.ok,
            direction: 'close',
            inputAmountRaw: withdrawApy.toString(),
            selected: route.selected ? serializeCandidate(route.selected) : null,
            candidates: route.candidates.map(serializeCandidate),
            sizing: null,
            reason: route.reason,
            quotedAt: this.now(),
          };
        }

        if (!route.ok || !route.selected || !route.selected.executable || !route.selected.routerAddress) {
          throw new ContractError(502, 'route_unavailable', `平仓白名单路由比价全部失败：${route.reason ?? '无可用白名单路由'}`);
        }
        const selected = route.selected;
        const selectedRouterAddress = selected.routerAddress!;

        if (effectiveMode === 'observe') {
          const nowMs = this.now();
          const txId = randomUUID();
          const simTxHash = `0x${createHash('sha256').update(`obs-deloop-${txId}-${nowMs}`).digest('hex')}`;
          const apyOutNum = scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6);
          const totalTargetDebt = targetPositions.reduce((sum, tp) => sum + tp.debtUsdc, 0);
          const txRec: FlashLoopTxRecord = {
            id: txId,
            kind: 'deloop',
            mode: 'observe',
            positionId: effectiveCloseAll ? null : (pos?.id ?? null),
            status: 'confirmed',
            txHash: simTxHash,
            nonce: 0,
            targetBlock: params.blockNumber + 1,
            blockNumber: params.blockNumber + 1,
            blockHash: null,
            submitMode: cfg.submitMode,
            routerMode: selected.routerMode,
            builderSummaryJson: JSON.stringify([{ endpointLabel: 'observe-sim', accepted: true, route: selected.routerMode }]),
            gasUsed: selected.estimatedGas?.toString() ?? '700000',
            effectiveGasPriceWei: null,
            feeEth: null,
            equityUsdc: null,
            debtDeltaUsdc: targetPositions.length > 0 ? -Math.round(totalTargetDebt * 100) / 100 : null,
            apyDelta: -apyOutNum,
            walletAddress: this.vaultAddress(),
            operatorAddress: this.operatorAddress(),
            deadlineBlock: params.blockNumber + cfg.blockDeadlineOffset,
            contextJson: null,
            error: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };
          this.store.insertTx(txRec);
          const remCols = targetPositions.map(tp => {
            const rem = BigInt(tp.collateralApyRaw) - BigInt(tp.closedCollateralApyRaw);
            return rem > 0n ? rem : 0n;
          });
          const totalRemCol = remCols.reduce((a, b) => a + b, 0n);
          let usedSwap = 0n;
          for (let i = 0; i < targetPositions.length; i++) {
            const tp = targetPositions[i]!;
            const allocSwap = i === targetPositions.length - 1
              ? selected.expectedOutRaw - usedSwap
              : (totalRemCol > 0n ? (selected.expectedOutRaw * remCols[i]!) / totalRemCol : selected.expectedOutRaw / BigInt(targetPositions.length));
            usedSwap += allocSwap;
            const netShort = sub(tp.hedgeQty, tp.unwoundHedgeQty);
            if (cmp(netShort, '0') > 0) {
              await this.hedger.unwindShort(tp.id, netShort, cfg, params.signal, this.getMonitorSnapshot().strc.markPrice);
            }
            const latest = this.store.getPosition(tp.id)!;
            const usdcOutNum = scaleBigInt(allocSwap, APYX_DECIMALS.usdc, 2);
            const onchainPnl = usdcOutNum - latest.debtUsdc - latest.equityUsdc;
            const hedgePnl = this.computeHedgePnlUsdc(latest);
            this.store.updatePosition({
              ...latest,
              status: 'closed',
              closedCollateralApyRaw: latest.collateralApyRaw,
              repaidDebtUsdcRaw: latest.debtUsdcRaw,
              closeTxHash: simTxHash,
              realizedPnlUsdc: Math.round((onchainPnl + hedgePnl - latest.hedgeFeeUsdc) * 100) / 100,
              closedAt: this.now(),
              updatedAt: this.now(),
            });
          }
          return txRec;
        }

        // 实盘单块 executeDeLoop（Morpho onMorphoRepay 零闪电贷，100% 利用率也可平仓）
        if (!this.wallet) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库热钱包');
        const liveWallet = this.ensureWalletOnDisk(this.wallet);
        if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包文件已吊销（L207）');
        if (vs && !vs.allowOperatorDeLoop) {
          throw new ContractError(409, 'operator_deloop_disabled', '金库链上已关闭 allowOperatorDeLoop，请改用冷钱包 ownerDeLoop');
        }
        if (vs?.paused) {
          throw new ContractError(409, 'vault_paused', '金库链上处于暂停状态，Operator 无法平仓，请改用冷钱包 ownerDeLoop');
        }

        const liveRpc = this.makeRpc(resolveFlashLoopRpcUrl(liveWallet), params.signal);
        const freshLatest = await this.readFreshLatestBlockNumber(liveRpc, params.blockNumber);
        const initialTargetBlock = freshLatest + 1;
        const deadlineBlock = BigInt(initialTargetBlock + cfg.blockDeadlineOffset - 1);
        const plan = await planFlashLoopOperatorTx(
          liveRpc,
          flashLoopVaultAddress(liveWallet),
          flashLoopOperatorAddress(liveWallet),
          flashLoopExpectedCodeHash(liveWallet),
          {
            kind: 'execute_de_loop',
            params: {
              repayShares,
              withdrawCollateral: withdrawApy,
              minLoanOut: selected.minOutRaw,
              router: selectedRouterAddress,
              routerData: selected.routerData,
              deadlineBlock,
            },
          },
          {
            maxGasGwei: cfg.maxGasGwei,
            priorityFeeGwei: cfg.priorityFeeGwei,
            simulate: true,
          },
        );
        if (plan.blockNumber >= Number(deadlineBlock)) {
          throw new ContractError(409, 'block_advanced', `平仓规划期间区块已推进至 #${plan.blockNumber}，已达截止块 #${deadlineBlock}，中止防无效打包`);
        }

        // P0-1 / P1-B（L207 / L202 / L089）：平仓规划网络 await 完成后、签名前同步复核磁盘热钱包、会话控制态与参数修订
        if (this.closed || this.draining || params.signal.aborted) {
          throw new ContractError(409, 'engine_stopped', '服务正在停机或请求已中止，取消本次实盘平仓签名');
        }
        if (!this.wallet || this.walletEpoch !== deLoopWalletEpoch || !this.ensureWalletOnDisk(this.wallet)) {
          throw new ContractError(409, 'wallet_revoked', '平仓规划期间磁盘热钱包已吊销或更换（L207），已拦截签名');
        }
        if (params.manual === false) {
          if (this.configState.revision !== configRevAtStart) {
            throw new ContractError(409, 'config_changed', '自动平仓规划期间风控参数已修订（L089），已取消本次签名');
          }
          if (this.controlEpoch !== params.expectedEpoch || this.sessionId !== params.expectedSessionId || this.status !== 'running' || this.mode !== 'live') {
            throw new ContractError(409, 'session_changed', '自动平仓规划期间会话状态已变更或已停机（L202），已取消本次签名');
          }
        }

        const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
        const nowMs = this.now();
        const txId = randomUUID();
        const targetBlock = Math.max(initialTargetBlock, plan.blockNumber + 1);
        const bundleSpan = cfg.submitMode === 'bundle'
          ? Math.max(1, Math.min(2, Number(deadlineBlock) - targetBlock + 1))
          : 1;
        const targetIds = targetPositions.map(p => p.id);
        const txCtx: DeLoopTxContext = {
          kind: 'deloop',
          positionId: effectiveCloseAll ? null : (pos?.id ?? null),
          targetPositionIds: targetIds,
          closeAll: effectiveCloseAll,
          repaySharesRaw: repayShares.toString(),
          withdrawApyRaw: withdrawApy.toString(),
          minUsdcOutRaw: selected.minOutRaw.toString(),
          routerMode: selected.routerMode,
          enableBinanceHedge: cfg.enableBinanceHedge,
          preCollateralApyRaw: (ps?.collateral ?? 0n).toString(),
          preDebtUsdcRaw: (ps?.debt ?? 0n).toString(),
          preBorrowSharesRaw: (ps?.borrowShares ?? 0n).toString(),
        };
        const txRec: FlashLoopTxRecord = {
          id: txId,
          kind: 'deloop',
          mode: 'live',
          positionId: effectiveCloseAll ? null : (pos?.id ?? null),
          status: 'inflight',
          txHash: signed.hash,
          nonce: signed.nonce,
          targetBlock,
          blockNumber: null,
          blockHash: null,
          submitMode: cfg.submitMode,
          routerMode: selected.routerMode,
          builderSummaryJson: null,
          gasUsed: null,
          effectiveGasPriceWei: null,
          feeEth: null,
          equityUsdc: null,
          debtDeltaUsdc: null,
          apyDelta: -scaleBigInt(withdrawApy, APYX_DECIMALS.apyUsd, 6),
          walletAddress: flashLoopVaultAddress(liveWallet),
          operatorAddress: flashLoopOperatorAddress(liveWallet),
          deadlineBlock: Number(deadlineBlock),
          contextJson: JSON.stringify(txCtx),
          error: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        // L095 / L212 + P0-2：发单前同步落盘并将全部目标仓位原子切入 unwinding
        this.store.tx(() => {
          this.store.insertTx(txRec);
          for (const tp of targetPositions) {
            if (tp.status === 'hedged') {
              this.store.updatePosition({ ...tp, status: 'unwinding', updatedAt: nowMs });
            }
          }
        });
        params.markDispatched?.();

        const submitRes = await submitFlashLoopTransaction({
          rawTx: signed.raw,
          txHash: signed.hash,
          targetBlockNumber: targetBlock,
          submitMode: cfg.submitMode,
          builderEndpoints: cfg.builderEndpoints,
          identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
          fallbackRpc: cfg.submitMode === 'public_rpc' ? liveRpc : undefined,
          blockSpan: bundleSpan,
          fetchImpl: this.fetchImpl,
          signal: params.signal,
          now: this.now,
        });

        const outcome = this.recordSubmitOutcome({
          txRec,
          submitRes,
          rejectedErrorFallback: '所有提交通道均确定性拒绝平仓交易（未滑落公开内存池）',
          unknownErrorFallback: '平仓投递通道超时或结果不确定，已保留在途状态等待链上权威对账',
          revertDeloopTargets: true,
        });
        if (outcome.rejected) {
          this.lastError = outcome.finalTx.error;
          throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '平仓通道全部拒绝');
        }
        if (outcome.alreadySettled) {
          this.log(`平仓交易 ${signed.hash.slice(0, 12)} 在投递返回前已由链上对账结清为 ${outcome.finalTx.status}，仅补记通道摘要（L089）`);
          return outcome.finalTx;
        }
        if (!submitRes.ok) {
          this.lastError = outcome.finalTx.error;
          this.log(`平仓交易 ${signed.hash.slice(0, 12)} 投递结果不确定（保留 inflight 与 unwinding）：${outcome.finalTx.error}`);
          this.onAlert?.('apyx-fault', `【Apyx 循环贷平仓投递结果不确定】交易 ${signed.hash.slice(0, 12)} 已保留在途等待链上核对：${outcome.finalTx.error}`);
          return outcome.finalTx;
        }

        this.onAlert?.(
          'apyx-progress',
          `【Apyx 循环贷平仓已投递】${params.reason}，路由 ${selected.routerMode}，撤押 ${scaleBigInt(withdrawApy, 18, 4)} apyUSD，受理通道 ${submitRes.acceptedCount}/${submitRes.attemptedCount}`,
        );
        return outcome.finalTx;
      } catch (error) {
        this.lastError = sanitizeFlashLoopError(error);
        if (params.throwOnError) throw error;
        this.log(`自动平仓失败：${this.lastError}`);
        return null;
      }
    });
  }

  // ---- Canonical Receipt Reconciliation (L054 / L089 / L095 / L212 / L213) ----

  /**
   * P0-1 (L089)：发单后事务重读 fl_txs，绝不拿发单前旧快照覆写已被并发对账结清的交易状态或回执字段；
   * 仅当库内仍为 inflight/prepared 且全部通道确定性拒收（或零发送）时才回退 rejected 并回滚 unwinding 目标仓。
   */
  private recordSubmitOutcome(params: {
    txRec: FlashLoopTxRecord;
    submitRes: SubmitFlashLoopTxResult;
    rejectedErrorFallback: string;
    unknownErrorFallback: string;
    revertDeloopTargets: boolean;
  }): { finalTx: FlashLoopTxRecord; rejected: boolean; alreadySettled: boolean } {
    const { txRec, submitRes, rejectedErrorFallback, unknownErrorFallback, revertDeloopTargets } = params;
    const summaryJson = JSON.stringify(submitRes.results);
    const nowMs = this.now();
    return this.store.tx(() => {
      const fresh = this.store.getTx(txRec.id);
      if (!fresh) {
        return { finalTx: txRec, rejected: false, alreadySettled: true };
      }
      if (fresh.status !== 'inflight' && fresh.status !== 'prepared') {
        const merged: FlashLoopTxRecord = {
          ...fresh,
          builderSummaryJson: summaryJson,
          updatedAt: nowMs,
        };
        this.store.updateTx(merged);
        return { finalTx: merged, rejected: false, alreadySettled: true };
      }
      if (submitRes.ok) {
        const sent: FlashLoopTxRecord = {
          ...fresh,
          builderSummaryJson: summaryJson,
          updatedAt: nowMs,
        };
        this.store.updateTx(sent);
        return { finalTx: sent, rejected: false, alreadySettled: false };
      }
      const canSafelyReject = submitRes.allDeterministicRejected || submitRes.notSent || submitRes.attemptedCount === 0;
      if (canSafelyReject) {
        const failed: FlashLoopTxRecord = {
          ...fresh,
          status: 'rejected',
          builderSummaryJson: summaryJson,
          error: submitRes.error ?? rejectedErrorFallback,
          updatedAt: nowMs,
        };
        this.store.updateTx(failed);
        if (revertDeloopTargets) {
          this.revertUnwindingTargets(failed, nowMs);
        }
        return { finalTx: failed, rejected: true, alreadySettled: false };
      }
      const uncertain: FlashLoopTxRecord = {
        ...fresh,
        status: 'inflight',
        builderSummaryJson: summaryJson,
        error: submitRes.error ?? unknownErrorFallback,
        updatedAt: nowMs,
      };
      this.store.updateTx(uncertain);
      return { finalTx: uncertain, rejected: false, alreadySettled: false };
    });
  }

  private deloopTxTargetsPosition(tx: FlashLoopTxRecord, positionId: string): boolean {
    if (tx.kind !== 'deloop') return false;
    if (tx.positionId === positionId || tx.positionId === null) return true;
    if (tx.contextJson) {
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
        if (ctx.closeAll || ctx.targetPositionIds?.includes(positionId)) return true;
      } catch {
        // ignore malformed legacy contextJson
      }
    }
    return false;
  }

  private revertUnwindingTargets(tx: FlashLoopTxRecord, nowMs: number): void {
    if (tx.kind !== 'deloop') return;
    const ids = new Set<string>();
    if (tx.positionId) ids.add(tx.positionId);
    if (tx.contextJson) {
      try {
        const ctx = JSON.parse(tx.contextJson) as Partial<DeLoopTxContext>;
        if (Array.isArray(ctx.targetPositionIds)) {
          for (const pid of ctx.targetPositionIds) {
            if (typeof pid === 'string' && pid) ids.add(pid);
          }
        }
        if (ctx.closeAll && ids.size === 0) {
          for (const p of this.store.listActivePositions('live')) {
            if (p.status === 'unwinding') ids.add(p.id);
          }
        }
      } catch {
        // ignore
      }
    }
    for (const pid of ids) {
      const pos = this.store.getPosition(pid);
      if (pos && pos.status === 'unwinding') {
        this.store.updatePosition({ ...pos, status: 'hedged', updatedAt: nowMs });
      }
    }
  }

  private clearBundleNullCounter(txId: string): void {
    try {
      this.store.setMeta(`bundle_null:${txId}`, null);
    } catch {
      // ignore
    }
  }

  private async readMorphoBorrowSharesForAssets(rpc: RpcClient, debtAssets6: bigint): Promise<bigint> {
    if (debtAssets6 <= 0n) return 0n;
    try {
      const callData = encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(MORPHO_MARKET_ID_LOWER)]);
      const replies = await rpc.batch([
        { method: 'eth_call', params: [{ to: MORPHO_BLUE_LOWER, data: callData }, 'latest'] },
      ]);
      if (replies[0]?.ok && typeof replies[0].result === 'string' && replies[0].result.length >= 2 + 6 * 64) {
        const market = decodeMorphoMarket(replies[0].result);
        return (debtAssets6 * (market.totalBorrowShares + MORPHO_VIRTUAL_SHARES) + market.totalBorrowAssets)
          / (market.totalBorrowAssets + MORPHO_VIRTUAL_ASSETS);
      }
    } catch {
      // fall back to virtual offset scale
    }
    return debtAssets6 * MORPHO_VIRTUAL_SHARES;
  }

  /** P0-3：串行单飞收编所有并发触发（newHeads / maintenanceTick / recoverOnBoot）的链上对账。 */
  private reconcilePendingTxs(signal: AbortSignal): Promise<void> {
    const next = this.reconcileQueue.then(
      () => this.runReconcilePendingTxs(signal),
      () => this.runReconcilePendingTxs(signal),
    );
    this.reconcileQueue = next.catch(() => undefined);
    return next;
  }

  private async runReconcilePendingTxs(signal: AbortSignal): Promise<void> {
    if (!this.wallet || this.closed || signal.aborted) return;
    const wallet = this.ensureWalletOnDisk(this.wallet);
    if (!wallet) return;
    const vaultAddr = flashLoopVaultAddress(wallet);
    const opAddr = flashLoopOperatorAddress(wallet);
    const pending = this.store.listPendingExecTxs('live').filter(
      tx => (!tx.walletAddress || lower(tx.walletAddress) === vaultAddr)
        && (!tx.operatorAddress || lower(tx.operatorAddress) === opAddr),
    );
    if (pending.length === 0) return;
    const rpc = this.makeRpc(resolveFlashLoopRpcUrl(wallet), signal);

    for (const tx of pending) {
      if (signal.aborted || this.closed) break;
      try {
        const currentCheck = this.store.getTx(tx.id);
        if (!currentCheck || (currentCheck.status !== 'inflight' && currentCheck.status !== 'prepared')) {
          this.clearBundleNullCounter(tx.id);
          continue;
        }
        const replies = await rpc.batch([
          { method: 'eth_getTransactionReceipt', params: [tx.txHash] },
          { method: 'eth_getTransactionCount', params: [tx.operatorAddress ?? opAddr, 'latest'] },
          { method: 'eth_getBlockByNumber', params: ['latest', false] },
        ]);
        const rReceipt = replies[0]!;
        const rNonce = replies[1]!;
        const rBlock = replies[2]!;
        if (!rReceipt.ok || !rNonce.ok || !rBlock.ok) continue;

        const latestNonce = Number(parseHexBigInt(rNonce.result) ?? 0n);
        const latestBlockObj = rBlock.result as { number?: unknown } | null;
        const latestBlockNum = Number(parseHexBigInt(latestBlockObj?.number) ?? 0n);
        if (latestBlockNum > 0 && (this.lastBlockNumber === null || latestBlockNum > this.lastBlockNumber)) {
          this.lastBlockNumber = latestBlockNum;
        }

        const receipt = rReceipt.result as RpcTxReceipt | null;
        if (receipt && typeof receipt === 'object') {
          const recBlockNumBig = parseHexBigInt(receipt.blockNumber);
          const recBlockHash = typeof receipt.blockHash === 'string' ? receipt.blockHash.toLowerCase() : null;
          if (recBlockNumBig === null || !recBlockHash) continue;

          // L213：按规范区块校验 blockHash，防短重组误结算
          const canonReplies = await rpc.batch([
            { method: 'eth_getBlockByNumber', params: [toQuantity(recBlockNumBig), false] },
          ]);
          if (!canonReplies[0]?.ok) continue;
          const canonBlock = canonReplies[0].result as { hash?: unknown } | null;
          if (!canonBlock || typeof canonBlock.hash !== 'string' || canonBlock.hash.toLowerCase() !== recBlockHash) {
            this.log(`交易 ${tx.txHash.slice(0, 12)} 回执块哈希尚未与规范链一致，等待下轮复核（L213）`);
            continue;
          }

          const gasUsedBig = parseHexBigInt(receipt.gasUsed);
          const effGasBig = parseHexBigInt(receipt.effectiveGasPrice);
          const feeEth = gasUsedBig !== null && effGasBig !== null
            ? scaleBigInt(gasUsedBig * effGasBig, 18, 6)
            : null;
          const blockNum = Number(recBlockNumBig);
          const okStatus = receipt.status === '0x1' || receipt.status === '0x01';

          if (!okStatus) {
            let transitioned = false;
            this.store.tx(() => {
              const freshTx = this.store.getTx(tx.id);
              if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
              const nowMs = this.now();
              const reverted: FlashLoopTxRecord = {
                ...freshTx,
                status: 'reverted',
                blockNumber: blockNum,
                blockHash: recBlockHash,
                gasUsed: gasUsedBig?.toString() ?? null,
                effectiveGasPriceWei: effGasBig?.toString() ?? null,
                feeEth,
                error: '链上交易执行回滚（status=0x0）',
                updatedAt: nowMs,
              };
              this.store.updateTx(reverted);
              this.store.setMeta(`bundle_null:${freshTx.id}`, null);
              this.revertUnwindingTargets(reverted, nowMs);
              transitioned = true;
            });
            if (transitioned) {
              const revCount = this.store.countCanonicalConsecutiveReverts(tx.walletAddress, tx.operatorAddress);
              if (revCount >= this.configState.config.maxConsecutiveReverts) {
                await this.triggerHalt(`链上按原 Nonce 顺序连续回滚 ${revCount} 次，触发熔断停机（L213）`);
              }
            }
            continue;
          }

          // Confirmed (0x1)
          this.simConsecutiveReverts = 0;
          this.clearBundleNullCounter(tx.id);
          await this.handleConfirmedTx(tx, receipt, blockNum, recBlockHash, gasUsedBig, effGasBig, feeEth, rpc, signal);
          continue;
        }

        // Receipt is null: check nonce replacement or deadline drop
        if (latestNonce > tx.nonce) {
          // 二次确认回执（防恰好同块落链竞态）
          const recheck = await rpc.batch([{ method: 'eth_getTransactionReceipt', params: [tx.txHash] }]);
          if (recheck[0]?.ok && recheck[0].result) continue;
          this.store.tx(() => {
            const freshTx = this.store.getTx(tx.id);
            if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
            const nowMs = this.now();
            const replaced: FlashLoopTxRecord = {
              ...freshTx,
              status: 'replaced',
              error: `原 Nonce #${freshTx.nonce} 已被其他交易消耗（链上 Nonce=${latestNonce}）`,
              updatedAt: nowMs,
            };
            this.store.updateTx(replaced);
            this.store.setMeta(`bundle_null:${freshTx.id}`, null);
            this.revertUnwindingTargets(replaced, nowMs);
          });
          continue;
        }

        if (latestNonce === tx.nonce) {
          if (tx.submitMode === 'bundle') {
            // P1-4：私有 Bundle 须过 deadlineBlock + 2 且连续 2 轮独立空回执（且 nonce 未推进）后方可标 dropped
            const bundleExpireBlock = tx.deadlineBlock ?? (tx.targetBlock !== null ? tx.targetBlock + 1 : null);
            if (bundleExpireBlock !== null && latestBlockNum > bundleExpireBlock + 2) {
              const nullKey = `bundle_null:${tx.id}`;
              const prevCount = Number(this.store.getMeta(nullKey) ?? '0');
              const nextCount = Number.isFinite(prevCount) ? prevCount + 1 : 1;
              if (nextCount < 2) {
                this.store.setMeta(nullKey, String(nextCount));
                continue;
              }
              this.store.tx(() => {
                const freshTx = this.store.getTx(tx.id);
                if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                const nowMs = this.now();
                const dropped: FlashLoopTxRecord = {
                  ...freshTx,
                  status: 'dropped',
                  error: freshTx.deadlineBlock !== null
                    ? `私有 Bundle 未在截止块 #${freshTx.deadlineBlock} 前入选（零 Gas 损耗）`
                    : `私有 Bundle 未在目标块窗口入选（零 Gas 损耗）`,
                  updatedAt: nowMs,
                };
                this.store.updateTx(dropped);
                this.store.setMeta(nullKey, null);
                this.revertUnwindingTargets(dropped, nowMs);
              });
            }
          } else {
            const nonBundleExpireBlock = tx.deadlineBlock ?? tx.targetBlock;
            if (nonBundleExpireBlock !== null && latestBlockNum > nonBundleExpireBlock + 25) {
              const txCheck = await rpc.batch([{ method: 'eth_getTransactionByHash', params: [tx.txHash] }]);
              if (txCheck[0]?.ok && txCheck[0].result === null) {
                this.store.tx(() => {
                  const freshTx = this.store.getTx(tx.id);
                  if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
                  const nowMs = this.now();
                  const dropped: FlashLoopTxRecord = {
                    ...freshTx,
                    status: 'dropped',
                    error: freshTx.deadlineBlock !== null
                      ? `交易已过截止块 #${freshTx.deadlineBlock} 且不在节点内存池`
                      : `交易已过目标块窗口且不在节点内存池`,
                    updatedAt: nowMs,
                  };
                  this.store.updateTx(dropped);
                  this.store.setMeta(`bundle_null:${freshTx.id}`, null);
                  this.revertUnwindingTargets(dropped, nowMs);
                });
              }
            }
          }
        }
      } catch (error) {
        this.log(`核查在途交易 ${tx.txHash.slice(0, 12)} 失败：${sanitizeFlashLoopError(error)}`);
      }
    }
  }

  private async handleConfirmedTx(
    tx: FlashLoopTxRecord,
    receipt: RpcTxReceipt,
    blockNumber: number,
    blockHash: string,
    gasUsed: bigint | null,
    effectiveGasPrice: bigint | null,
    feeEth: number | null,
    rpc: RpcClient,
    signal: AbortSignal,
  ): Promise<void> {
    const nowMs = this.now();
    // L054 + P1-1：确认后强制重读链上真实仓位，若读节点落后于确认块号则短重试对齐
    await this.refreshWalletOnchainState(signal, true, blockNumber);
    const postPosFresh = Boolean(this.onchainStatus && this.onchainStatus.blockNumber >= blockNumber && this.onchainStatus.positionState);
    const postPos = this.onchainStatus?.positionState ?? null;
    const vaultAddr = tx.walletAddress ?? this.vaultAddress() ?? '';

    if (tx.kind === 'open') {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as OpenTxContext : null;
      const evt = vaultAddr ? parseReceiptFlashLoopEvent(receipt.logs, vaultAddr) : null;
      const borrowEvt = vaultAddr ? parseReceiptMorphoBorrowEvent(receipt.logs, vaultAddr) : null;
      const preCol = ctx ? BigInt(ctx.preCollateralApyRaw) : 0n;
      const preDebt = ctx ? BigInt(ctx.preDebtUsdcRaw) : 0n;
      const preShares = ctx ? BigInt(ctx.preBorrowSharesRaw) : 0n;
      const preLoanBal = ctx?.preLoanBalanceRaw ? BigInt(ctx.preLoanBalanceRaw) : null;

      const equityRaw = (postPosFresh && postPos && preLoanBal !== null && preLoanBal > postPos.loanBalance)
        ? (preLoanBal - postPos.loanBalance)
        : (ctx ? BigInt(ctx.equityUsdcRaw) : 0n);
      const colDelta = evt?.collateralAdded
        ?? (postPosFresh && postPos && postPos.collateral > preCol ? postPos.collateral - preCol : (ctx ? BigInt(ctx.minApyOutRaw) : 0n));
      const debtDelta = evt?.debtAdded
        ?? (borrowEvt?.assets && borrowEvt.assets > 0n ? borrowEvt.assets : null)
        ?? (postPosFresh && postPos && postPos.debt > preDebt ? postPos.debt - preDebt : (ctx ? BigInt(ctx.flashAmountUsdcRaw) : 0n));

      // P1-1：优先从 Morpho Borrow 日志精确解析 borrowShares，其次对齐块后的链上差值，再次调用 market() 按 SharesMathLib 换算，绝不用 6d 原始 USDC 充当 shares
      let sharesDelta: bigint;
      if (borrowEvt && borrowEvt.shares > 0n) {
        sharesDelta = borrowEvt.shares;
      } else if (postPosFresh && postPos && postPos.borrowShares > preShares) {
        sharesDelta = postPos.borrowShares - preShares;
      } else if (debtDelta > 0n) {
        sharesDelta = await this.readMorphoBorrowSharesForAssets(rpc, debtDelta);
      } else {
        sharesDelta = 0n;
      }

      const equityNum = scaleBigInt(equityRaw, APYX_DECIMALS.usdc, 2);
      const debtNum = scaleBigInt(debtDelta, APYX_DECIMALS.usdc, 2);
      const colNum = scaleBigInt(colDelta, APYX_DECIMALS.apyUsd, 6);
      const entryPriceUsdc = colNum > 0 ? Math.round(((equityNum + debtNum) / colNum) * 1e6) / 1e6 : 0;
      const enableHedge = ctx ? ctx.enableBinanceHedge : this.configState.config.enableBinanceHedge;
      const onchainVaultRate18 = this.onchainStatus?.vaultRate18 && BigInt(this.onchainStatus.vaultRate18) > 0n
        ? this.onchainStatus.vaultRate18
        : null;
      const entryVaultRate18 = ctx?.entryVaultRate18 ?? onchainVaultRate18 ?? '1000000000000000000';
      const fallbackCr = this.onchainStatus?.cappedCr1e8 && BigInt(this.onchainStatus.cappedCr1e8) > 0n
        ? scaleBigInt(BigInt(this.onchainStatus.cappedCr1e8), 8, 6)
        : 1;
      const fallbackVaultRate = onchainVaultRate18 ? scaleBigInt(BigInt(onchainVaultRate18), 18, 6) : 1;

      let pos: FlashLoopPositionRecord | null = null;
      let settledNow = false;
      this.store.tx(() => {
        const freshTx = this.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
          return;
        }
        const existingPos = this.store.getPositionByOpenTxHash(freshTx.txHash);
        if (existingPos) {
          pos = existingPos;
        } else {
          const newPos: FlashLoopPositionRecord = {
            id: randomUUID(),
            mode: 'live',
            status: enableHedge ? 'hedging' : 'hedged',
            vaultAddress: vaultAddr || null,
            equityUsdc: equityNum,
            debtUsdc: debtNum,
            collateralApy: colNum,
            equityUsdcRaw: equityRaw.toString(),
            debtUsdcRaw: debtDelta.toString(),
            collateralApyRaw: colDelta.toString(),
            borrowSharesRaw: sharesDelta.toString(),
            closedCollateralApyRaw: '0',
            repaidDebtUsdcRaw: '0',
            entryPriceUsdc,
            entryAnchorCr: ctx?.entryAnchorCr ?? fallbackCr,
            entryVaultRate: ctx?.entryVaultRate ?? fallbackVaultRate,
            entryVaultRate18,
            routerUsed: ctx?.routerMode ?? freshTx.routerMode ?? 'paraswap',
            openTxHash: freshTx.txHash.toLowerCase(),
            closeTxHash: null,
            hedgeSymbol: APYX_HEDGE_SYMBOL,
            hedgeRatio: ctx?.hedgeRatio ?? this.configState.config.hedgeRatio,
            targetHedgeQty: '0',
            hedgeQty: '0',
            unwoundHedgeQty: '0',
            hedgeAvgPrice: null,
            unwindAvgPrice: null,
            hedgeFeeUsdc: 0,
            realizedPnlUsdc: null,
            attentionReason: null,
            createdAt: nowMs,
            updatedAt: nowMs,
            closedAt: null,
          };
          this.store.insertPosition(newPos);
          pos = newPos;
        }
        this.store.updateTx({
          ...freshTx,
          positionId: pos.id,
          status: 'confirmed',
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          equityUsdc: equityNum,
          debtDeltaUsdc: debtNum,
          apyDelta: colNum,
          error: null,
          updatedAt: nowMs,
        });
        settledNow = true;
      });

      if (!settledNow) return;
      const createdPos = pos as FlashLoopPositionRecord | null;
      if (createdPos && createdPos.status === 'hedging' && enableHedge) {
        const hedgeRes = await this.hedger.hedgePosition(createdPos.id, this.configState.config, signal);
        if (hedgeRes.ok) {
          const fresh = this.store.getPosition(createdPos.id);
          if (fresh && fresh.status === 'hedging') {
            this.store.updatePosition({ ...fresh, status: 'hedged', updatedAt: this.now() });
          }
          this.onAlert?.(
            'apyx-progress',
            `【Apyx 循环贷开仓与对冲完成】块 #${blockNumber}，抵押 +${colNum.toFixed(2)} apyUSD / 借入 $${debtNum.toFixed(2)}，已空 STRCUSDT ${hedgeRes.filledQty} @ ${hedgeRes.avgPrice ?? '-'}`,
          );
        }
      }
      return;
    }

    if (tx.kind === 'deloop') {
      const ctx = tx.contextJson ? JSON.parse(tx.contextJson) as DeLoopTxContext : null;
      const evt = vaultAddr ? parseReceiptDeLoopEvent(receipt.logs, vaultAddr) : null;
      const repayEvt = vaultAddr ? parseReceiptMorphoRepayEvent(receipt.logs, vaultAddr) : null;
      const withdrawColEvt = vaultAddr ? parseReceiptMorphoWithdrawCollateralEvent(receipt.logs, vaultAddr) : null;
      const preCol = ctx ? BigInt(ctx.preCollateralApyRaw) : 0n;
      const preDebt = ctx ? BigInt(ctx.preDebtUsdcRaw) : 0n;
      const preShares = ctx ? BigInt(ctx.preBorrowSharesRaw) : 0n;

      const withdrawnApy = withdrawColEvt
        ?? (postPosFresh && postPos && preCol > postPos.collateral ? preCol - postPos.collateral : (ctx ? BigInt(ctx.withdrawApyRaw) : 0n));
      const repaidUsdc = evt?.repayAssets
        ?? repayEvt?.assets
        ?? (postPosFresh && postPos && preDebt > postPos.debt ? preDebt - postPos.debt : 0n);
      const repaidShares = repayEvt?.shares
        ?? (postPosFresh && postPos && preShares > postPos.borrowShares
          ? preShares - postPos.borrowShares
          : (ctx ? BigInt(ctx.repaySharesRaw) : 0n));
      const usdcFromSwap = evt?.loanFromSwap ?? (ctx ? BigInt(ctx.minUsdcOutRaw) : repaidUsdc);

      const isVaultEmptied = Boolean(postPosFresh && postPos && postPos.collateral === 0n);
      const plannedUnwinds: Array<{ positionId: string; unwindQty: string; fullOnchainClosed: boolean }> = [];
      let settledNow = false;

      // P0-2 + P0-3 + P1-2 + P2-1：单事务原子确认 fl_txs 并按纯 BigInt 比例守恒分摊撤押/还债/份额/兑换 USDC，严禁覆写 attention 态
      this.store.tx(() => {
        const freshTx = this.store.getTx(tx.id);
        if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) {
          return;
        }
        this.store.updateTx({
          ...freshTx,
          status: 'confirmed',
          blockNumber,
          blockHash,
          gasUsed: gasUsed?.toString() ?? null,
          effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
          feeEth,
          debtDeltaUsdc: -scaleBigInt(repaidUsdc, APYX_DECIMALS.usdc, 2),
          apyDelta: -scaleBigInt(withdrawnApy, APYX_DECIMALS.apyUsd, 6),
          error: null,
          updatedAt: nowMs,
        });
        settledNow = true;

        const targetIdSet = new Set<string>();
        if (ctx?.closeAll || isVaultEmptied) {
          for (const p of this.store.listActivePositions('live')) targetIdSet.add(p.id);
          if (Array.isArray(ctx?.targetPositionIds)) {
            for (const pid of ctx.targetPositionIds) targetIdSet.add(pid);
          }
        } else if (freshTx.positionId) {
          targetIdSet.add(freshTx.positionId);
        } else if (Array.isArray(ctx?.targetPositionIds) && ctx.targetPositionIds.length > 0) {
          for (const pid of ctx.targetPositionIds) targetIdSet.add(pid);
        } else {
          for (const p of this.store.listActivePositions('live')) targetIdSet.add(p.id);
        }

        const targets: FlashLoopPositionRecord[] = [];
        for (const pid of targetIdSet) {
          const p = this.store.getPosition(pid);
          if (p && p.status !== 'closed') targets.push(p);
        }
        if (targets.length === 0) return;

        const remCols = targets.map(p => {
          const posCol = BigInt(p.collateralApyRaw);
          const prevClosed = BigInt(p.closedCollateralApyRaw);
          return posCol > prevClosed ? posCol - prevClosed : 0n;
        });
        const totalRemCol = remCols.reduce((a, b) => a + b, 0n);

        const posSharesList = targets.map(p => {
          const s = BigInt(p.borrowSharesRaw);
          return s > 0n ? s : 0n;
        });
        const totalPosShares = posSharesList.reduce((a, b) => a + b, 0n);

        let usedWithdrawn = 0n;
        let usedRepaid = 0n;
        let usedShares = 0n;
        let usedSwap = 0n;
        const countBig = BigInt(targets.length);

        for (let i = 0; i < targets.length; i++) {
          const pos = targets[i]!;
          const isLast = i === targets.length - 1;
          const remCol = remCols[i]!;
          const prevShares = posSharesList[i]!;
          const allocWithdrawn = isLast
            ? withdrawnApy - usedWithdrawn
            : (totalRemCol > 0n ? (withdrawnApy * remCol) / totalRemCol : withdrawnApy / countBig);
          const allocRepaid = isLast
            ? repaidUsdc - usedRepaid
            : (totalRemCol > 0n ? (repaidUsdc * remCol) / totalRemCol : repaidUsdc / countBig);
          const allocShares = isLast
            ? repaidShares - usedShares
            : (totalPosShares > 0n
              ? (repaidShares * prevShares) / totalPosShares
              : (totalRemCol > 0n ? (repaidShares * remCol) / totalRemCol : repaidShares / countBig));
          const allocSwap = isLast
            ? usdcFromSwap - usedSwap
            : (totalRemCol > 0n ? (usdcFromSwap * remCol) / totalRemCol : usdcFromSwap / countBig);
          usedWithdrawn += allocWithdrawn;
          usedRepaid += allocRepaid;
          usedShares += allocShares;
          usedSwap += allocSwap;

          const posCol = BigInt(pos.collateralApyRaw);
          const prevClosed = BigInt(pos.closedCollateralApyRaw);
          const nextClosed = (ctx?.closeAll || isVaultEmptied)
            ? posCol
            : (prevClosed + allocWithdrawn > posCol ? posCol : prevClosed + allocWithdrawn);
          const nextRepaid = BigInt(pos.repaidDebtUsdcRaw) + allocRepaid;
          const fullOnchainClosed = nextClosed >= posCol;
          const nextBorrowShares = (ctx?.closeAll || isVaultEmptied || fullOnchainClosed)
            ? 0n
            : (prevShares > allocShares ? prevShares - allocShares : 0n);

          const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
          let unwindQty = '0';
          if (cmp(netShort, '0') > 0) {
            if (fullOnchainClosed || posCol <= 0n) {
              unwindQty = netShort;
            } else {
              const remColAfter = posCol > nextClosed ? posCol - nextClosed : 0n;
              const targetRemShortUnits = (units(pos.hedgeQty) * remColAfter) / posCol;
              const netShortUnits = units(netShort);
              if (netShortUnits > targetRemShortUnits) {
                unwindQty = fromUnits(netShortUnits - targetRemShortUnits);
              }
            }
          }

          const swapUsdcNum = scaleBigInt(allocSwap, APYX_DECIMALS.usdc, 2);
          const repaidNum = scaleBigInt(allocRepaid, APYX_DECIMALS.usdc, 2);

          // P1-2：绝不覆写 attention 仓位状态，确保人工核实归档前不可被 deloop 洗白
          const nextStatus = pos.status === 'attention' ? 'attention' : 'unwinding';
          this.store.updatePosition({
            ...pos,
            status: nextStatus,
            borrowSharesRaw: nextBorrowShares.toString(),
            closedCollateralApyRaw: nextClosed.toString(),
            repaidDebtUsdcRaw: nextRepaid.toString(),
            closeTxHash: freshTx.txHash.toLowerCase(),
            realizedPnlUsdc: Math.round(((pos.realizedPnlUsdc ?? 0) + (swapUsdcNum - repaidNum)) * 100) / 100,
            updatedAt: nowMs,
          });
          plannedUnwinds.push({ positionId: pos.id, unwindQty, fullOnchainClosed });
        }
      });

      if (!settledNow) return;
      // P0-2：只要该仓存在待平 STRC 既有空单即无条件执行平空（绝不受当前 enableBinanceHedge 开关门控）
      for (const item of plannedUnwinds) {
        if (signal.aborted) break;
        let unwindOk = true;
        if (cmp(item.unwindQty, '0') > 0) {
          const unwindRes = await this.hedger.unwindShort(item.positionId, item.unwindQty, this.configState.config, signal);
          unwindOk = unwindRes.ok;
        }
        if (unwindOk && !signal.aborted) {
          this.tryFinalizePosition(item.positionId, false);
          if (!item.fullOnchainClosed) {
            const afterPartial = this.store.getPosition(item.positionId);
            if (afterPartial && afterPartial.status === 'unwinding') {
              this.store.updatePosition({ ...afterPartial, status: 'hedged', updatedAt: this.now() });
            }
          }
        }
      }
      return;
    }

    // emergency_pause or deploy
    this.store.tx(() => {
      const freshTx = this.store.getTx(tx.id);
      if (!freshTx || (freshTx.status !== 'inflight' && freshTx.status !== 'prepared')) return;
      this.store.updateTx({
        ...freshTx,
        status: 'confirmed',
        blockNumber,
        blockHash,
        gasUsed: gasUsed?.toString() ?? null,
        effectiveGasPriceWei: effectiveGasPrice?.toString() ?? null,
        feeEth,
        error: null,
        updatedAt: nowMs,
      });
    });
  }

  private computeHedgePnlUsdc(pos: FlashLoopPositionRecord): number {
    if (!pos.hedgeAvgPrice || !pos.unwindAvgPrice || isZero(pos.unwoundHedgeQty)) return 0;
    const entry = Number(pos.hedgeAvgPrice);
    const exit = Number(pos.unwindAvgPrice);
    const qty = Number(pos.unwoundHedgeQty);
    if (!Number.isFinite(entry) || !Number.isFinite(exit) || !Number.isFinite(qty)) return 0;
    // 空单盈亏 = (开空均价 - 平空均价) * 数量
    return (entry - exit) * qty;
  }

  private tryFinalizePosition(positionId: string, forceShortOnly: boolean): void {
    const pos = this.store.getPosition(positionId);
    if (!pos || pos.status === 'closed' || pos.status === 'attention') return;
    const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
    const shortClosed = isZero(netShort) || cmp(netShort, '0.0001') <= 0;
    const onchainClosed = forceShortOnly || BigInt(pos.closedCollateralApyRaw) >= BigInt(pos.collateralApyRaw);
    if (shortClosed && onchainClosed) {
      const hedgePnl = this.computeHedgePnlUsdc(pos);
      const basePnl = pos.realizedPnlUsdc ?? 0;
      const finalPnl = forceShortOnly
        ? Math.round((hedgePnl - pos.hedgeFeeUsdc) * 100) / 100
        : Math.round((basePnl - pos.equityUsdc + hedgePnl - pos.hedgeFeeUsdc) * 100) / 100;
      const at = this.now();
      this.store.updatePosition({
        ...pos,
        status: 'closed',
        realizedPnlUsdc: finalPnl,
        closedAt: at,
        updatedAt: at,
      });
    }
  }

  private sumObserveDebt6(): bigint {
    let total = 0n;
    for (const p of this.store.listActivePositions('observe')) {
      const rem = BigInt(p.debtUsdcRaw) - BigInt(p.repaidDebtUsdcRaw);
      if (rem > 0n) total += rem;
    }
    return total;
  }

  private sumObserveCol18(): bigint {
    let total = 0n;
    for (const p of this.store.listActivePositions('observe')) {
      const rem = BigInt(p.collateralApyRaw) - BigInt(p.closedCollateralApyRaw);
      if (rem > 0n) total += rem;
    }
    return total;
  }

  // ---- Write Control APIs (Numbered Idempotent Commands) ----

  saveConfig(input: { requestId: string; expectedRevision: unknown; config: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent(
      'fl-config',
      input.requestId,
      subject,
      { expectedRevision: input.expectedRevision, config: input.config },
      'apyx-fl-config',
      async () => {
        if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
          throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
        }
        const validated = validateFlashLoopConfig(input.config);
        try {
          this.configState = this.store.saveConfig(validated, input.expectedRevision, this.now());
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('revision_mismatch:')) {
            throw new ContractError(409, 'config_changed', '循环贷参数已被其他页面修改，请先刷新再保存');
          }
          throw error;
        }
        if (this.status === 'running' || this.status === 'paused') {
          if (this.mode === 'live' && !validated.enableBinanceHedge) {
            this.confirmedBinanceAccountKey = null;
          }
          this.persistRuntimeIntent(this.status);
        } else if (this.pendingAutoResume !== null) {
          this.blockAutoResume(
            this.pendingAutoResume.intent,
            '等待重启自动恢复期间循环贷参数已修改，请核对最新参数后手动启动',
            this.pendingAutoResume.attempts,
          );
        }
        return { referenceId: `fl-rev-${this.configState.revision}`, value: this.stateView() };
      },
    );
  }

  start(input: {
    requestId: string;
    mode: unknown;
    expectedRevision: unknown;
    confirmWallet?: string | null;
    confirmBinanceAccount?: string | null;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-start', input.requestId, subject, input, 'apyx-fl-session', async () => {
      if (this.closed || this.draining || this.loopStopCtrl.signal.aborted) {
        throw new ContractError(503, 'stopping', '服务正在停止，禁止启动循环贷');
      }
      if (input.mode !== 'observe' && input.mode !== 'live') {
        throw new ContractError(400, 'invalid_mode', 'mode 须为 observe 或 live');
      }
      if (typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
        throw new ContractError(400, 'invalid_revision', 'expectedRevision 须为正整数');
      }
      if (input.expectedRevision !== this.configState.revision) {
        throw new ContractError(409, 'config_changed', '页面所见参数版本已过期，请刷新后重新确认');
      }
      if (this.status === 'running' && this.mode === input.mode) {
        return { referenceId: this.sessionId ?? 'running', value: this.stateView() };
      }
      if (this.status === 'running' && this.mode !== input.mode) {
        throw new ContractError(409, 'mode_conflict', '请先停止当前循环贷会话再切换观察/实盘模式');
      }

      if (input.mode === 'live') {
        if (!this.bootRecovered) {
          await this.recoverOnBoot(this.ioStopCtrl.signal);
        }
        if (!this.bootRecovered) {
          throw new ContractError(409, 'recovery_incomplete', `冷启动恢复尚未完成：${this.bootRecoveryError ?? '未知原因'}`);
        }
        if (!this.wallet) {
          throw new ContractError(409, 'wallet_missing', '请先绑定通用循环贷金库（MorphoLoopVault）');
        }
        const liveWallet = this.ensureWalletOnDisk(this.wallet);
        if (!liveWallet) {
          throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已移除（L207）');
        }
        const vaultAddr = flashLoopVaultAddress(liveWallet);
        if (!input.confirmWallet || lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '二次确认的循环贷金库地址与当前服务端地址不一致');
        }
        if (this.configState.config.enableBinanceHedge) {
          if (!this.hedger.configured() || !this.binanceBinding) {
            throw new ContractError(409, 'binance_missing', '已启用 Binance 对冲但未配置 oil 的 Binance 执行账户');
          }
          const confirmedAcc = typeof input.confirmBinanceAccount === 'string' ? input.confirmBinanceAccount.trim() : '';
          if (!confirmedAcc || confirmedAcc !== this.binanceBinding.accountId) {
            throw new ContractError(409, 'binance_mismatch', '启用 Binance 对冲启动实盘时，必须二次确认当前 Binance 执行账户编号');
          }
          try {
            await this.hedger.readRules(this.ioStopCtrl.signal, true);
            await this.hedger.readBook(this.ioStopCtrl.signal, STRC_MAX_STALE_MS);
          } catch (error) {
            throw new ContractError(502, 'binance_unavailable', `Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
          }
          await this.refreshL205Status(this.ioStopCtrl.signal, true);
          if (this.l205BlockedReason) {
            throw new ContractError(409, 'l205_blocked', this.l205BlockedReason);
          }
        }
        const prevOnchain = this.onchainStatus;
        await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
        if (!this.onchainStatus || this.onchainStatus === prevOnchain || this.onchainError) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库链上状态：${this.onchainError ?? '节点不可用'}`);
        }
        const blockers = this.computeLiveBlockers();
        if (blockers.length > 0) {
          throw new ContractError(409, 'live_not_ready', blockers[0]!);
        }
        // L091/L207：全部异步预检完成后、提交切态前最后同步复核磁盘热钱包未被吊销
        if (!this.wallet || !this.ensureWalletOnDisk(this.wallet)) {
          throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已被移除或变更（L207）');
        }
      }

      this.mode = input.mode;
      this.status = 'running';
      this.sessionSeq++;
      this.sessionId = `fl-s-${this.now()}-${this.sessionSeq}`;
      this.controlEpoch++;
      this.haltReason = null;
      this.lastError = null;
      this.cooldownUntil = null;
      this.simConsecutiveReverts = 0;
      this.pendingAutoResume = null;
      this.autoResumeView = idleAutoResumeView();
      this.confirmedBinanceAccountKey = input.mode === 'live' && this.configState.config.enableBinanceHedge
        ? hedgeAccountKey(this.binanceBinding)
        : null;
      this.store.tx(() => {
        this.store.setMeta('halt_reason', null);
        this.persistRuntimeIntent('running');
      });
      this.startBlockWatcher();
      this.onWakeFeed?.();
      this.onAlert?.(
        'apyx-progress',
        `【Apyx 循环贷已启动】模式：${input.mode === 'live' ? '实盘' : '观察'}，折价 >=${this.configState.config.minDiscountPct}%，单笔自有 $${this.configState.config.equityPerTradeUsdc}，安全 LTV ${this.configState.config.targetSafeLtvPct}%，提交通道 ${this.configState.config.submitMode}`,
      );
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  pause(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-pause', input.requestId, subject, input, 'apyx-fl-session', async () => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status === 'halted') {
        throw new ContractError(409, 'halted', '当前处于熔断停机状态，请排查后重新启动');
      }
      if (!this.sessionId || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
      }
      if (this.status === 'running') {
        this.controlEpoch++;
        this.status = 'paused';
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.persistRuntimeIntent('paused');
        this.stopBlockWatcher();
      }
      return { referenceId: this.sessionId, value: this.stateView() };
    });
  }

  stop(input: { requestId: string; expectedSessionId: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-stop', input.requestId, subject, input, 'apyx-fl-session', async () => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷会话编号已变更，请刷新页面核对');
      }
      this.controlEpoch++;
      this.stopBlockWatcher();
      this.confirmedBinanceAccountKey = null;
      this.clearPendingAutoResumeAndIntent(true);
      if (this.status !== 'halted') {
        this.status = 'stopped';
        this.sessionId = null;
      }
      return { referenceId: expectedSessionId, value: this.stateView() };
    });
  }

  cancelAutoResume(): Promise<FlashLoopStateView> {
    if (this.pendingAutoResume !== null && this.status === 'stopped') {
      this.pendingAutoResume.canceled = true;
      this.controlEpoch++;
      this.autoResumeAttemptCtrl?.abort();
    }
    return this.enqueueLifecycle(async () => {
      if (this.pendingAutoResume !== null) {
        this.controlEpoch++;
        this.confirmedBinanceAccountKey = null;
        this.clearPendingAutoResumeAndIntent(true);
        return this.stateView();
      }
      if (this.status === 'running' || this.status === 'paused') {
        throw new ContractError(409, 'already_resumed', '循环贷自动恢复已完成，引擎当前处于运行/暂停态，如需停机请点击停止会话');
      }
      if (this.autoResumeView.state !== 'idle') {
        this.autoResumeView = idleAutoResumeView();
      }
      return this.stateView();
    });
  }

  manualTrigger(input: {
    requestId: string;
    expectedSessionId: unknown;
    confirmWallet: unknown;
    routerPreference?: unknown;
    equityUsdc?: unknown;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-trigger', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      const expectedSessionId = requireSessionIdToken(input.expectedSessionId);
      if (this.status !== 'running' || this.sessionId !== expectedSessionId) {
        throw new ContractError(409, 'session_mismatch', '循环贷未在匹配会话中运行，请刷新核对');
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      const vaultAddr = this.vaultAddress();
      if (this.mode === 'live') {
        if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
        if (lower(input.confirmWallet.trim()) !== vaultAddr) {
          throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
        }
      } else if (vaultAddr && lower(input.confirmWallet.trim()) !== vaultAddr && lower(input.confirmWallet.trim()) !== 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }

      let routerPreference = this.configState.config.routerPreference;
      if (input.routerPreference !== undefined) {
        if (input.routerPreference !== 'auto' && input.routerPreference !== 'paraswap' && input.routerPreference !== 'pendle') {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }
      let equityUsdc = this.configState.config.equityPerTradeUsdc;
      if (input.equityUsdc !== undefined) {
        const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
        if (typeof input.equityUsdc !== 'number' || !Number.isFinite(input.equityUsdc) || input.equityUsdc < B.min || input.equityUsdc > B.max) {
          throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
        }
        equityUsdc = input.equityUsdc;
      }

      if (this.wallet) {
        const refreshed = await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
        if (this.mode === 'live' && (!refreshed || this.onchainError || !this.onchainStatus || this.onchainStatus.error)) {
          throw new ContractError(502, 'rpc_unavailable', `无法核对循环贷金库最新链上状态：${this.onchainError ?? this.onchainStatus?.error ?? '节点不可用'}`);
        }
      }
      if (this.mode === 'live' && this.configState.config.enableBinanceHedge) {
        await this.refreshL205Status(this.ioStopCtrl.signal, true);
      }
      const snap = this.getMonitorSnapshot();
      const strc = await this.sampleStrcPrice(snap, this.ioStopCtrl.signal);
      const ctx = this.deriveMarketContext(snap, strc.price);
      // P1-6：复用统一实盘安全门禁，仅豁免 minDiscountPct 与 cooldownSec
      const gate = this.checkOpenSafetyGates(snap, strc.fresh, ctx, this.now(), { checkOpportunity: false });
      if (!gate.ok) {
        if (gate.halt) this.scheduleHalt(gate.message);
        throw new ContractError(409, gate.code, gate.message);
      }

      const blockNum = this.lastBlockNumber ?? this.onchainStatus?.blockNumber ?? snap.blockNumber ?? 0;
      const res = await this.executeOpenLoop({
        blockNumber: blockNum,
        snap,
        ctx,
        routerPreference,
        equityUsdc,
        expectedEpoch: this.controlEpoch,
        expectedSessionId: this.sessionId,
        signal: this.ioStopCtrl.signal,
        manual: true,
        markDispatched,
      });
      return { referenceId: res.tx.txHash, value: this.stateView() };
    });
  }

  manualDeLoop(input: {
    requestId: string;
    confirmWallet: unknown;
    expectedSessionId?: unknown;
    positionId?: unknown;
    closeAll?: unknown;
    repayShares?: unknown;
    withdrawApy?: unknown;
    routerPreference?: unknown;
    forceCloseShortOnly?: unknown;
  }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-deloop', input.requestId, subject, input, 'apyx-fl-deloop', async markDispatched => {
      if (input.expectedSessionId !== undefined && input.expectedSessionId !== null) {
        const sid = requireSessionIdToken(input.expectedSessionId);
        if (this.sessionId && sid !== this.sessionId) {
          throw new ContractError(409, 'session_mismatch', '会话编号已变更，请刷新核对');
        }
      }
      if (typeof input.confirmWallet !== 'string' || !input.confirmWallet.trim()) {
        throw new ContractError(400, 'invalid_confirm', '缺少 confirmWallet 确认地址');
      }
      if (input.forceCloseShortOnly !== undefined && typeof input.forceCloseShortOnly !== 'boolean') {
        throw new ContractError(400, 'invalid_field', 'forceCloseShortOnly 须为布尔值');
      }
      const confirmNorm = lower(input.confirmWallet.trim());
      const posId = typeof input.positionId === 'string' && input.positionId.trim() ? input.positionId.trim() : null;
      const targetPos = posId ? this.store.getPosition(posId) : null;
      if (posId && !targetPos) throw new ContractError(404, 'not_found', '持仓记录不存在');

      if (input.forceCloseShortOnly === true) {
        const pos = targetPos ?? this.store.listActivePositions()[0] ?? null;
        if (!pos) throw new ContractError(404, 'not_found', '无活跃循环贷持仓可平空单');
        if (pos.status === 'closed') throw new ContractError(409, 'already_closed', '该持仓已平仓结清');
        const vaultAddr = this.vaultAddress();
        if (pos.mode === 'live') {
          if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
          if (confirmNorm !== vaultAddr) {
            throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
          }
          const pendingDeloops = this.store.listPendingExecTxs('live').filter(tx => tx.kind === 'deloop');
          if (pendingDeloops.some(tx => this.deloopTxTargetsPosition(tx, pos.id))) {
            throw new ContractError(409, 'deloop_tx_pending', '该持仓存在在途链上平仓交易尚未结清，禁止提前仅平空单防并发双平');
          }
        } else if (vaultAddr && confirmNorm !== vaultAddr && confirmNorm !== 'observe') {
          throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
        }
        const netShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
        if (cmp(netShort, '0') > 0) {
          if (pos.mode === 'live' && !this.hedger.configured()) {
            throw new ContractError(409, 'binance_missing', '未配置 Binance 执行账户，无法平清 STRC 空单');
          }
          markDispatched();
          await this.hedger.unwindShort(pos.id, netShort, this.configState.config, this.ioStopCtrl.signal, this.getMonitorSnapshot().strc.markPrice);
        }
        this.tryFinalizePosition(pos.id, true);
        return { referenceId: pos.id, value: this.stateView() };
      }

      let routerPreference: FlashLoopRouterPreference = 'auto';
      if (input.routerPreference !== undefined) {
        if (input.routerPreference !== 'auto' && input.routerPreference !== 'paraswap' && input.routerPreference !== 'pendle') {
          throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle（仅执行白名单路由器）');
        }
        routerPreference = input.routerPreference;
      }
      const closeAll = input.closeAll === true;
      let repaySharesOverride: bigint | undefined;
      let withdrawApyOverride: bigint | undefined;
      if (input.repayShares !== undefined || input.withdrawApy !== undefined) {
        repaySharesOverride = parseOptionalRawUint(input.repayShares, 'repayShares', true);
        withdrawApyOverride = parseOptionalRawUint(input.withdrawApy, 'withdrawApy', false);
        if (repaySharesOverride === undefined || withdrawApyOverride === undefined) {
          throw new ContractError(400, 'invalid_amount', '自定义平仓须同时传入有效 repayShares 与 withdrawApy');
        }
      }

      // L091：先强制刷新链上仓位，再用最新现场计算 hasLiveToClose 与 confirmWallet 授权模式
      const freshOnchainOk = this.wallet
        ? await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true)
        : true;
      const vaultAddr = this.vaultAddress();
      const confirmedLiveWallet = Boolean(vaultAddr && confirmNorm === vaultAddr);
      if (!targetPos && this.wallet && (!freshOnchainOk || !this.onchainStatus?.positionState) && !confirmedLiveWallet) {
        throw new ContractError(409, 'onchain_state_unknown', '尚未读到最新循环贷金库链上仓位，无法确认当前无链上抵押，拒绝以观察模式放行');
      }

      const hasLiveToClose = this.store.listActivePositions('live').length > 0
        || Boolean(this.wallet && this.onchainStatus?.positionState && this.onchainStatus.positionState.collateral > 0n);
      const isLiveOp = targetPos ? targetPos.mode === 'live' : (this.mode === 'live' || hasLiveToClose);
      if (isLiveOp) {
        if (!vaultAddr) throw new ContractError(409, 'wallet_missing', '未配置循环贷金库');
        if (!confirmedLiveWallet) {
          throw new ContractError(409, 'wallet_mismatch', '检测到实盘仓位或链上抵押，拒绝以观察模式执行平仓，请刷新页面按实盘二次确认');
        }
      } else if (vaultAddr && !confirmedLiveWallet && confirmNorm !== 'observe') {
        throw new ContractError(409, 'wallet_mismatch', '确认的金库地址与当前循环贷金库不一致');
      }

      const allowedMode: FlashLoopMode = confirmedLiveWallet ? 'live' : 'observe';
      const blockNum = this.lastBlockNumber ?? this.onchainStatus?.blockNumber ?? this.getMonitorSnapshot().blockNumber ?? 0;
      const tx = await this.executeDeLoopInternal({
        blockNumber: blockNum,
        positionId: posId,
        closeAll,
        repaySharesOverride,
        withdrawApyOverride,
        routerPreference,
        signal: this.ioStopCtrl.signal,
        reason: '人工触发单块 executeDeLoop 平仓',
        throwOnError: true,
        allowedMode,
        markDispatched,
      });
      return { referenceId: tx?.txHash ?? (posId ?? 'deloop'), value: this.stateView() };
    });
  }

  dismissPosition(input: { requestId: string; positionId: string; note?: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-dismiss', input.requestId, subject, input, 'apyx-fl-position', async () => {
      if (input.note !== undefined && (typeof input.note !== 'string' || input.note.length > 200)) {
        throw new ContractError(400, 'invalid_note', '备注须为不超过 200 字的字符串');
      }
      // P1-3：禁止在对冲执行器仍有在途网络请求时归档，防并发回写冲突
      if (this.hedger.activeInFlightCount() > 0) {
        throw new ContractError(409, 'hedge_inflight', 'Binance STRC 对冲执行器仍有在途委托请求，请待当前委托落地后再核实归档');
      }
      const at = this.now();
      const note = typeof input.note === 'string' && input.note.trim() ? sanitizeFlashLoopError(input.note, 120) : null;
      // P1-3：单事务同步关闭 attention 仓并结清其名下 inflight/unknown 对冲单（保留已成交审计字段），彻底解除永久死锁
      const dismissedId = this.store.tx(() => {
        const pos = this.store.getPosition(input.positionId);
        if (!pos) throw new ContractError(404, 'not_found', '循环贷持仓记录不存在');
        if (pos.status !== 'attention') throw new ContractError(409, 'not_attention', '仅处于「待人工核对」状态的持仓可执行核实归档');
        this.store.updatePosition({
          ...pos,
          status: 'closed',
          closedAt: at,
          updatedAt: at,
          attentionReason: note ? `人工核实归档：${note}` : '人工核实归档',
        });
        const hedges = this.store.listHedgesByPosition(pos.id);
        for (const h of hedges) {
          if (h.status === 'inflight' || h.status === 'unknown') {
            this.store.updateHedge({
              ...h,
              status: 'canceled',
              ackAt: h.ackAt ?? at,
              error: h.error ? `${h.error}（随持仓人工核实归档）` : '随持仓人工核实归档',
            });
          }
        }
        return pos.id;
      });
      return { referenceId: dismissedId, value: this.stateView() };
    });
  }

  private isFreshCommandRequest(requestId: unknown, subject: string): boolean {
    if (typeof requestId !== 'string' || !requestId.trim()) return false;
    const flightKey = `${subject}\0${requestId}`;
    return !this.inFlightCommands.has(flightKey) && !this.store.getCommand(requestId, subject);
  }

  private preemptAutoResumeForEmergency(reason: string): () => void {
    if (this.pendingAutoResume === null || this.status !== 'stopped') return () => undefined;
    const preempted = this.pendingAutoResume;
    preempted.canceled = true;
    this.controlEpoch++;
    this.autoResumeAttemptCtrl?.abort();
    return () => {
      if (this.pendingAutoResume === preempted) {
        this.blockAutoResume(preempted.intent, reason, preempted.attempts);
      }
    };
  }

  vaultEmergencyPause(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
    const validPrecheck = Boolean(
      this.wallet
      && typeof input.confirmWallet === 'string'
      && lower(input.confirmWallet.trim()) === flashLoopVaultAddress(this.wallet),
    );
    const finalizePreempt = this.isFreshCommandRequest(input.requestId, subject) && validPrecheck
      ? this.preemptAutoResumeForEmergency('人工触发循环贷金库链上急停已中止自动恢复，本次链上提交未能落定，请核对后手动处理')
      : () => undefined;
    try {
      return this.runIdempotent('fl-emergency-pause', input.requestId, subject, input, 'apyx-fl-tx', async markDispatched => {
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      const pauseWalletEpoch = this.walletEpoch;
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
      const vaultAddr = flashLoopVaultAddress(liveWallet);
      const opAddr = flashLoopOperatorAddress(liveWallet);
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
      }

      const rpc = this.makeRpc(resolveFlashLoopRpcUrl(liveWallet), this.ioStopCtrl.signal);
      const cfg = this.configState.config;
      const plan = await planFlashLoopOperatorTx(
        rpc,
        vaultAddr,
        opAddr,
        flashLoopExpectedCodeHash(liveWallet),
        { kind: 'emergency_pause' },
        { maxGasGwei: cfg.maxGasGwei, priorityFeeGwei: cfg.priorityFeeGwei, simulate: true },
      );
      if (this.closed || this.draining || this.ioStopCtrl.signal.aborted) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机，取消 emergencyPause 签名');
      }
      if (!this.wallet || this.walletEpoch !== pauseWalletEpoch || !this.ensureWalletOnDisk(this.wallet)) {
        throw new ContractError(409, 'wallet_revoked', 'emergencyPause 规划期间磁盘热钱包已吊销或更换（L207）');
      }
      const signed = signFlashLoopOperatorTx(plan, liveWallet.operatorPrivateKey);
      const nowMs = this.now();
      const txRec: FlashLoopTxRecord = {
        id: randomUUID(),
        kind: 'emergency_pause',
        mode: 'live',
        positionId: null,
        status: 'inflight',
        txHash: signed.hash,
        nonce: signed.nonce,
        targetBlock: plan.blockNumber + 1,
        blockNumber: null,
        blockHash: null,
        submitMode: cfg.submitMode,
        routerMode: null,
        builderSummaryJson: null,
        gasUsed: null,
        effectiveGasPriceWei: null,
        feeEth: null,
        equityUsdc: null,
        debtDeltaUsdc: null,
        apyDelta: null,
        walletAddress: vaultAddr,
        operatorAddress: opAddr,
        deadlineBlock: null,
        contextJson: null,
        error: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      this.store.tx(() => {
        this.store.insertTx(txRec);
      });
      markDispatched();

      const submitRes = await submitFlashLoopTransaction({
        rawTx: signed.raw,
        txHash: signed.hash,
        targetBlockNumber: plan.blockNumber + 1,
        submitMode: cfg.submitMode,
        builderEndpoints: cfg.builderEndpoints,
        identityPrivateKey: flashLoopIdentityPrivateKey(liveWallet),
        fallbackRpc: cfg.submitMode === 'public_rpc' ? rpc : undefined,
        fetchImpl: this.fetchImpl,
        signal: this.ioStopCtrl.signal,
        now: this.now,
      });

      const outcome = this.recordSubmitOutcome({
        txRec,
        submitRes,
        rejectedErrorFallback: '应急暂停交易被所有通道确定性拒绝',
        unknownErrorFallback: '应急暂停交易投递结果不确定，已保留在途状态等待链上核对',
        revertDeloopTargets: false,
      });
      if (outcome.rejected) {
        throw new ContractError(502, 'builder_rejected', outcome.finalTx.error ?? '应急暂停交易被通道拒绝');
      }
      await this.triggerHalt(
        !submitRes.ok && !outcome.alreadySettled
          ? '人工触发循环贷金库链上 emergencyPause()（投递结果待链上核对）'
          : '人工触发循环贷金库链上 emergencyPause()',
      );
      this.autoResumeView = idleAutoResumeView();
      return { referenceId: signed.hash, value: this.stateView() };
      }).finally(finalizePreempt);
    } catch (error) {
      finalizePreempt();
      throw error;
    }
  }

  /** P1-2：人工确认排查链上连续回滚熔断后，按当前已结算最高 Nonce 写入水位以解除熔断阻塞（不删除历史审计记录）。 */
  resetConsecutiveReverts(input: { requestId: string; confirmWallet: unknown }, subject: string): Promise<FlashLoopStateView> {
    return this.runIdempotent('fl-reset-reverts', input.requestId, subject, input, 'apyx-fl-reset-reverts', async () => {
      if (this.closed || this.draining) {
        throw new ContractError(503, 'stopping', '服务正在停止');
      }
      if (!this.wallet) {
        throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      }
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) {
        throw new ContractError(409, 'wallet_revoked', '磁盘循环贷热钱包已吊销（L207）');
      }
      const vaultAddr = flashLoopVaultAddress(liveWallet);
      const opAddr = flashLoopOperatorAddress(liveWallet);
      if (typeof input.confirmWallet !== 'string' || lower(input.confirmWallet.trim()) !== vaultAddr) {
        throw new ContractError(409, 'wallet_mismatch', '确认地址与当前循环贷金库地址不一致');
      }
      const maxSettledNonce = this.store.getMaxSettledNonce(vaultAddr, opAddr);
      const clearIntent = this.status !== 'running' && this.status !== 'paused';
      this.store.tx(() => {
        if (maxSettledNonce !== null) {
          this.store.setRevertResetNonce(vaultAddr, opAddr, maxSettledNonce);
        }
        this.store.setMeta('halt_reason', null);
        if (clearIntent) {
          this.store.clearRuntimeIntent();
        }
      });
      if (clearIntent) {
        this.pendingAutoResume = null;
        this.autoResumeView = idleAutoResumeView();
        this.confirmedBinanceAccountKey = null;
      }
      this.simConsecutiveReverts = 0;
      this.haltReason = null;
      this.lastError = null;
      if (this.status === 'halted') {
        this.controlEpoch++;
        this.status = 'stopped';
        this.sessionId = null;
      }
      const refId = maxSettledNonce !== null ? `revert-reset-${maxSettledNonce}` : 'revert-reset-sim';
      this.onAlert?.('apyx-progress', `【Apyx 循环贷连续回滚已人工重置】${maxSettledNonce !== null ? `已记录重置水位 Nonce <= ${maxSettledNonce}` : '已清零模拟回滚计数'}，熔断已解除，请核实链路后再手动启动实盘`);
      return { referenceId: refId, value: this.stateView() };
    });
  }

  // ---- Real-Time 3-Way Quote Preview ----

  async quotePreview(body: unknown, signal?: AbortSignal): Promise<FlashLoopQuoteSnapshot> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
    }
    const raw = body as Record<string, unknown>;
    const direction = raw.direction;
    if (direction !== 'open' && direction !== 'close') {
      throw new ContractError(400, 'invalid_direction', 'direction 须为 open 或 close');
    }
    let routerPreference: FlashLoopRouterPreference = this.configState.config.routerPreference;
    if (raw.routerPreference !== undefined) {
      if (raw.routerPreference !== 'auto' && raw.routerPreference !== 'paraswap' && raw.routerPreference !== 'pendle') {
        throw new ContractError(400, 'invalid_router', 'routerPreference 须为 auto / paraswap / pendle（Direct 在自动比价中作为只读链上基准展示）');
      }
      routerPreference = raw.routerPreference;
    }

    const cfg = this.configState.config;
    const snap = this.getMonitorSnapshot();
    const ctx = this.deriveMarketContext(snap);
    const oc = this.onchainStatus;
    const ps = oc?.positionState ?? null;
    const vs = oc?.vaultState ?? null;

    let inputAmountRaw: bigint;
    let sizing: FlashLoopSizingPlan | null = null;

    if (direction === 'open') {
      const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
      if (explicitRaw !== undefined) {
        inputAmountRaw = explicitRaw;
      } else {
        const equityUsdc = raw.equityUsdc !== undefined ? Number(raw.equityUsdc) : cfg.equityPerTradeUsdc;
        const B = FLASH_LOOP_CONFIG_BOUNDS.equityPerTradeUsdc;
        if (!Number.isFinite(equityUsdc) || equityUsdc < B.min || equityUsdc > B.max) {
          throw new ContractError(400, 'invalid_amount', `equityUsdc 须介于 ${B.min} 与 ${B.max} 之间`);
        }
        const equityUsdc6 = BigInt(Math.round(equityUsdc * 1e6));
        if (ctx.effectiveAnchorCr !== null && ctx.cappedCr !== null && ctx.oraclePrice24 !== null && ctx.vaultRate18 !== null && ctx.apySpotBuyPrice !== null && ctx.availableUsdc6 !== null) {
          const cfgMaxDebt6 = BigInt(Math.round(cfg.maxTotalDebtUsdc * 1e6));
          const vaultMaxDebt6 = vs && vs.maxTotalDebt < cfgMaxDebt6 ? vs.maxTotalDebt : cfgMaxDebt6;
          sizing = planFlashLoopSizing({
            equityUsdc6,
            effectiveAnchorCr: ctx.effectiveAnchorCr,
            cappedCr: ctx.cappedCr,
            vaultRate18: ctx.vaultRate18,
            morphoOraclePrice24: ctx.oraclePrice24,
            spotApyPriceUsdc: ctx.apySpotBuyPrice,
            targetSafeLtvBps: Math.round(cfg.targetSafeLtvPct * 100),
            vaultMaxLtvBps: vs ? vs.maxLtvBps : MORPHO_APY_USDC_LLTV_BPS - 400,
            vaultCurrentDebtUsdc6: ps ? ps.debt : this.sumObserveDebt6(),
            vaultMaxTotalDebtUsdc6: vaultMaxDebt6,
            morphoAvailableUsdc6: ctx.availableUsdc6,
            morphoLiquidityBufferPct: cfg.morphoLiquidityBufferPct,
            minMorphoAvailableUsdc6: BigInt(Math.round(cfg.minMorphoAvailableUsdc * 1e6)),
            vaultCurrentCollateralApy18: ps ? ps.collateral : this.sumObserveCol18(),
          });
        }
        inputAmountRaw = sizing?.ok ? sizing.totalUsdc6 : equityUsdc6;
      }
    } else {
      const explicitRaw = parseOptionalRawUint(raw.amountRaw, 'amountRaw', false);
      const explicitWithdraw = parseOptionalApyAmount(raw.withdrawApy);
      if (explicitRaw !== undefined) {
        inputAmountRaw = explicitRaw;
      } else if (explicitWithdraw !== undefined) {
        inputAmountRaw = explicitWithdraw;
      } else if (ps && ps.collateral > 0n) {
        inputAmountRaw = ps.collateral;
      } else {
        inputAmountRaw = 10_000n * 10n ** 18n;
      }
    }

    const reqSignal = anySignal([signal, this.ioStopCtrl.signal], 15_000);
    const quoteWalletEpoch = this.walletEpoch;
    const rpc = this.makeRpc(resolveFlashLoopRpcUrl(this.wallet), reqSignal);
    const route = await quoteBestFlashLoopRoute({
      direction,
      amountInRaw: inputAmountRaw,
      vaultAddress: this.vaultAddress() ?? PREVIEW_DUMMY_VAULT,
      operatorAddress: this.operatorAddress() ?? PREVIEW_DUMMY_OPERATOR,
      maxSlippageBps: cfg.maxSlippageBps,
      routerPreference,
      allowParaswap: oc?.paraswapAllowed ?? true,
      allowPendle: oc?.pendleAllowed ?? true,
      includeDirectBenchmark: true,
      directQuote: this.directQuote,
      rpcClient: rpc,
      gasPriceWei: oc ? BigInt(oc.baseFeePerGasWei) : undefined,
      ethPriceUsd: this.resolveEthPriceUsd(),
      apyPriceUsd: ctx.apySpotBuyPrice ?? undefined,
      fetchImpl: this.fetchImpl,
      paraswapBaseUrl: this.paraswapBaseUrl,
      pendleBaseUrl: this.pendleBaseUrl,
      timeoutMs: 6_000,
      signal: reqSignal,
      now: this.now,
    });

    const quoteSnapshot: FlashLoopQuoteSnapshot = {
      ok: route.ok,
      direction,
      inputAmountRaw: inputAmountRaw.toString(),
      selected: route.selected ? serializeCandidate(route.selected) : null,
      candidates: route.candidates.map(serializeCandidate),
      sizing: serializeSizing(sizing),
      reason: route.reason,
      quotedAt: this.now(),
    };
    if (this.walletEpoch === quoteWalletEpoch) {
      this.latestQuote = quoteSnapshot;
    }
    return quoteSnapshot;
  }

  // ---- Wallet Setup & Owner Calldata ----

  async setupWallet(body: unknown): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && this.status === 'running') {
        throw new ContractError(409, 'live_running', '循环贷实盘运行中禁止更换热钱包，请先停止实盘');
      }
      if (this.wallet) {
        throw new ContractError(409, 'wallet_exists', '已配置循环贷金库，如需更换请先移除当前配置');
      }
      const parsed = parseFlashLoopWalletSetup(body, this.otherWallets());
      const targetVaultLower = lower(parsed.vaultAddress);
      const foreign = this.findForeignLiveState(targetVaultLower);
      if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
        throw new ContractError(409, 'active_live_state', '数据库存在归属其他循环贷金库的未平仓实盘持仓、在途交易或未结清对冲单，禁止直接绑定新金库或覆盖磁盘旧钱包文件');
      }

      const rpc = this.makeRpc(resolveFlashLoopRpcUrl(parsed.wallet), this.ioStopCtrl.signal);
      let preOnchain: FlashLoopOnchainStatus | null = null;
      let preError: string | null = null;
      try {
        preOnchain = await this.readBoundFlashLoopVault(rpc, parsed.wallet, false);
      } catch (error) {
        preError = sanitizeFlashLoopError(error);
      }
      if (this.closed || this.draining) {
        throw new ContractError(409, 'engine_stopped', '服务正在停机，已中止循环贷金库绑定');
      }

      if (!preOnchain) {
        throw new ContractError(502, 'rpc_unavailable', `绑定通用循环贷金库须先核对链上指纹与角色：${preError ?? 'RPC 读取失败'}`);
      }
      if (preOnchain.codeMissing) {
        throw new ContractError(409, 'vault_code_missing', preOnchain.error ?? '目标地址尚未部署合约代码');
      }
      if (preOnchain.codeHashMismatch || !preOnchain.codeVerified) {
        throw new ContractError(409, 'vault_code_mismatch', preOnchain.error ?? '金库链上合约代码指纹与 expectedCodeHash 不一致');
      }
      if (preOnchain.stateReadUnauthorized) {
        throw new ContractError(409, 'operator_mismatch', preOnchain.error ?? '金库拒绝当前 Operator 读取 getState()，请核对 Operator 私钥');
      }
      if (!preOnchain.vaultState) {
        throw new ContractError(502, 'rpc_incomplete', preOnchain.error ?? '未能完整读取循环贷金库链上状态');
      }
      if (!preOnchain.marketMatches) {
        throw new ContractError(409, 'market_mismatch', preOnchain.error ?? '金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致');
      }
      if (lower(preOnchain.vaultState.owner) !== parsed.expectedOwner) {
        throw new ContractError(409, 'owner_mismatch', `链上金库 Owner（${preOnchain.vaultState.owner}）与期望冷钱包（${parsed.expectedOwner}）不一致`);
      }
      if (!preOnchain.operatorMatches) {
        throw new ContractError(409, 'operator_mismatch', `链上金库 Operator（${preOnchain.vaultState.operator}）与当前热钱包（${parsed.operatorAddress}）不一致`);
      }
      if (!preOnchain.ownerSeparationOk) {
        throw new ContractError(409, 'wallet_confusion', '冷热分权拦截：链上金库 Owner 与 Operator 或 Vault 重合');
      }
      if (lower(preOnchain.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
        throw new ContractError(409, 'pending_owner', '金库存在未清零的待接管 pendingOwner，拒绝绑定');
      }
      if (preOnchain.error) {
        throw new ContractError(502, 'rpc_incomplete', preOnchain.error);
      }

      writeFlashLoopWallet(this.dataDir, parsed.wallet);
      this.vaultSeenHeight.set(this.vaultHeightKey(parsed.wallet), preOnchain.blockNumber);
      this.walletEpoch++;
      this.wallet = parsed.wallet;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.onchainStatus = preOnchain;
      this.onchainError = preOnchain.error;
      this.latestQuote = null;
      this.lastWalletPollAt = this.now();
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.bootRecoveryPromise = null;
      this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      this.onAlert?.('apyx-progress', `【Apyx 循环贷金库已绑定】金库 ${parsed.vaultAddress.slice(0, 6)}…${parsed.vaultAddress.slice(-4)} / Operator ${parsed.operatorAddress.slice(0, 6)}…${parsed.operatorAddress.slice(-4)}`);
      return this.stateView();
    });
  }

  async updateWalletRpc(body: unknown): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '尚未配置循环贷金库');
      const liveWallet = this.ensureWalletOnDisk(this.wallet);
      if (!liveWallet) throw new ContractError(409, 'wallet_revoked', '磁盘热钱包已吊销（L207）');
      const parsed = parseFlashLoopWalletRpc(body);
      const nextWallet: FlashLoopWalletFile = {
        operatorPrivateKey: liveWallet.operatorPrivateKey,
        vaultAddress: liveWallet.vaultAddress,
        expectedOwner: liveWallet.expectedOwner,
        expectedCodeHash: liveWallet.expectedCodeHash,
        marketId: liveWallet.marketId,
        ...(liveWallet.flashbotsIdentityKey ? { flashbotsIdentityKey: liveWallet.flashbotsIdentityKey } : {}),
        ...(parsed.hasRpcUrl ? (parsed.rpcUrl ? { rpcUrl: parsed.rpcUrl } : {}) : (liveWallet.rpcUrl ? { rpcUrl: liveWallet.rpcUrl } : {})),
        ...(parsed.hasWsRpcUrl ? (parsed.wsRpcUrl ? { wsRpcUrl: parsed.wsRpcUrl } : {}) : (liveWallet.wsRpcUrl ? { wsRpcUrl: liveWallet.wsRpcUrl } : {})),
      };
      writeFlashLoopWallet(this.dataDir, nextWallet);
      this.wallet = nextWallet;
      this.walletEpoch++;
      await this.refreshWalletOnchainState(this.ioStopCtrl.signal, true);
      if (this.status === 'running') {
        this.startBlockWatcher();
      } else {
        this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      }
      return this.stateView();
    });
  }

  async resetWallet(body: unknown): Promise<FlashLoopStateView> {
    return this.enqueueLifecycle(async () => {
      if (this.mode === 'live' && (this.status === 'running' || this.status === 'paused')) {
        throw new ContractError(409, 'live_running', '请先停止循环贷实盘再移除金库配置');
      }
      if (
        this.store.listActivePositions('live').length > 0
        || this.store.listPendingExecTxs('live').length > 0
        || this.store.listUnsettledHedges().some(h => h.mode === 'live')
      ) {
        throw new ContractError(409, 'active_live_state', '存在未平仓实盘持仓、在途链上交易或未结清实盘 STRC 对冲单，禁止移除钱包配置');
      }
      if (!this.wallet) throw new ContractError(409, 'wallet_missing', '当前未配置循环贷金库');
      const vaultAddr = flashLoopVaultAddress(this.wallet);
      const opAddr = flashLoopOperatorAddress(this.wallet);
      const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
      const confirm = typeof raw.confirm === 'string' ? lower(raw.confirm.trim()) : '';
      if (confirm !== vaultAddr && confirm !== opAddr) {
        throw new ContractError(400, 'confirm_mismatch', '确认地址须为当前循环贷金库地址或 Operator 地址');
      }
      removeFlashLoopWallet(this.dataDir);
      this.wallet = null;
      this.clearLiveAutoResumeIfAny();
      this.walletError = null;
      this.onchainStatus = null;
      this.onchainError = null;
      this.latestQuote = null;
      this.vaultSeenHeight.clear();
      this.lastWalletPollAt = 0;
      this.walletEpoch++;
      this.bootRecovered = false;
      this.bootRecoveryError = null;
      this.watcherStatus = idleWatcherStatus(this.resolveEffectiveWsUrl() !== null);
      return this.stateView();
    });
  }

  async ownerCalldata(body: unknown): Promise<FlashLoopOwnerCalldataReply> {
    const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
    const wallet = this.wallet;
    if (!wallet) throw new ContractError(409, 'wallet_missing', '请先绑定循环贷金库');
    const vaultAddr = flashLoopVaultAddress(wallet);
    if (raw?.vaultAddress !== undefined && (typeof raw.vaultAddress !== 'string' || lower(raw.vaultAddress.trim()) !== vaultAddr)) {
      throw new ContractError(409, 'vault_mismatch', '交易目标与当前绑定循环贷金库不一致');
    }
    const rpc = this.makeRpc(resolveFlashLoopRpcUrl(wallet), this.ioStopCtrl.signal);
    const live = await this.readBoundFlashLoopVault(rpc, wallet);
    if (this.closed || this.wallet !== wallet) throw new ContractError(409, 'wallet_changed', '核验期间钱包已更换');
    if (!live.codeVerified) {
      throw new ContractError(409, 'vault_code_mismatch', live.error ?? '无法核实循环贷金库字节码指纹');
    }
    const reply = buildFlashLoopOwnerCalldata(body, {
      vaultAddress: vaultAddr,
      operatorAddress: flashLoopOperatorAddress(wallet),
      marketLltv: live.vaultState?.lltv,
    });
    const recovery = isFlashLoopRecoveryAction({ action: reply.action, newOperator: raw?.newOperator, allowed: raw?.allowed });
    if (recovery) {
      if (!live.stateReadUnauthorized) {
        if (!live.marketMatches) {
          throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
        }
        if (!live.ownerSeparationOk) {
          throw new ContractError(409, 'wallet_confusion', '金库冷热所有权尚未核实');
        }
      }
      return reply;
    }
    if (live.stateReadUnauthorized || !live.operatorMatches) {
      throw new ContractError(409, 'operator_mismatch', live.error ?? '链上金库 Operator 与当前热钱包不一致');
    }
    if (!live.vaultState) {
      throw new ContractError(502, 'rpc_incomplete', live.error ?? '未能读取完整金库状态');
    }
    if (!live.marketMatches) {
      throw new ContractError(409, 'market_mismatch', live.error ?? '金库链上 Morpho 市场参数与预期不一致');
    }
    if (lower(live.vaultState.owner) !== flashLoopExpectedOwner(wallet)) {
      throw new ContractError(409, 'owner_mismatch', '链上金库 Owner 与预期冷钱包不一致');
    }
    if (!live.ownerSeparationOk) {
      throw new ContractError(409, 'wallet_confusion', '金库冷热角色冲突');
    }
    if (lower(live.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
      throw new ContractError(409, 'pending_owner', '金库待接管地址须先清零');
    }
    if (live.error) {
      throw new ContractError(502, 'rpc_incomplete', live.error);
    }
    if (live.vaultState.paused && reply.action === 'depositUsdc') {
      throw new ContractError(409, 'vault_paused', '暂停期间停止向金库转入 USDC');
    }
    return reply;
  }

  // ---- UnlockReceipt Tracking ----

  async trackUnlockReceipt(body: unknown, signal?: AbortSignal): Promise<FlashLoopStateView> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
    }
    const raw = body as Record<string, unknown>;
    const tokenIdBig = parseOptionalRawUint(raw.tokenId, 'tokenId', true);
    if (tokenIdBig === undefined) {
      throw new ContractError(400, 'invalid_token_id', 'tokenId 须为非负整数');
    }
    const tokenId = tokenIdBig.toString();
    const apyShares = parseOptionalRawUint(raw.apyShares, 'apyShares', true)?.toString() ?? '0';
    const claimTxHash = typeof raw.claimTxHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw.claimTxHash.trim())
      ? raw.claimTxHash.trim().toLowerCase()
      : null;

    const reqSignal = anySignal([signal, this.ioStopCtrl.signal], 15_000);
    await this.queryAndUpsertUnlock(tokenId, apyShares, claimTxHash, reqSignal, true);
    return this.stateView();
  }

  private async queryAndUpsertUnlock(
    tokenId: string,
    apyShares: string,
    claimTxHash: string | null,
    signal: AbortSignal,
    throwOnError: boolean,
  ): Promise<FlashLoopUnlockRecord | null> {
    const rpc = this.makeRpc(resolveFlashLoopRpcUrl(this.wallet), signal);
    const idWord = encodeUint256(BigInt(tokenId));
    try {
      const replies = await rpc.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_GET_RECEIPT_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_PREVIEW_CLAIM_SEL, [idWord]) }, 'latest'] },
        { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_IS_CLAIMABLE_SEL, [idWord]) }, 'latest'] },
      ]);
      const rChain = replies[0]!;
      const rOwner = replies[1]!;
      const rReceipt = replies[2]!;
      const rPreview = replies[3]!;
      const rClaimable = replies[4]!;
      if (!rChain.ok) throw rChain.error;
      const chainId = parseHexBigInt(rChain.result);
      if (chainId !== ETH_MAINNET_CHAIN_ID) {
        throw new ContractError(409, 'wrong_chain', '非以太坊主网节点，拒绝查询 UnlockReceipt');
      }

      const existing = this.store.getUnlock(tokenId);
      const nowMs = this.now();

      // P2-4：严格区分合约确定性 revert（凭证已销毁）与瞬态节点 RPC 错误（限流/超时/5xx/剪枝），防误标 claimed
      if (!rOwner.ok) {
        if (!isDeterministicContractRevert(rOwner.error)) {
          throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 所有权节点异常：${sanitizeFlashLoopError(rOwner.error)}`);
        }
        if (!existing) {
          throw new ContractError(404, 'unlock_not_found', `未找到有效的 UnlockReceipt #${tokenId}（不存在或已提取）`);
        }
        const receiptAlsoReverted = !rReceipt.ok && isDeterministicContractRevert(rReceipt.error);
        let confirmedRevert = receiptAlsoReverted;
        if (!confirmedRevert) {
          const confirmReplies = await rpc.batch([
            { method: 'eth_call', params: [{ to: UNLOCK_RECEIPT_LOWER, data: encodeCall(UNLOCK_OWNER_OF_SEL, [idWord]) }, 'latest'] },
          ]);
          const rConfirm = confirmReplies[0];
          confirmedRevert = Boolean(rConfirm && !rConfirm.ok && isDeterministicContractRevert(rConfirm.error));
        }
        if (!confirmedRevert) {
          throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} 所有权二次复核未确认销毁，暂保留原状态`);
        }
        return this.store.upsertUnlock({
          ...existing,
          isClaimable: false,
          status: 'claimed',
          claimTxHash: claimTxHash ?? existing.claimTxHash,
          updatedAt: nowMs,
        });
      }
      if (typeof rOwner.result !== 'string' || rOwner.result.length < 66) {
        throw new ContractError(502, 'rpc_failed', `UnlockReceipt #${tokenId} ownerOf 返回数据异常`);
      }

      const ownerAddr = decodeAddress(rOwner.result, 0);
      const allowedOwners = new Set<string>();
      const configuredVault = this.vaultAddress();
      if (configuredVault) allowedOwners.add(configuredVault);
      if (this.wallet) allowedOwners.add(flashLoopExpectedOwner(this.wallet));
      if (existing?.vaultAddress) allowedOwners.add(lower(existing.vaultAddress));
      if (allowedOwners.size > 0 && !allowedOwners.has(ownerAddr)) {
        throw new ContractError(409, 'unlock_owner_mismatch', `UnlockReceipt #${tokenId} 归属 ${ownerAddr}，不属于当前冷钱包 Owner 或循环贷金库`);
      }

      if (!rReceipt.ok || typeof rReceipt.result !== 'string' || rReceipt.result.length < 2 + 4 * 64) {
        throw new ContractError(502, 'rpc_failed', `读取 UnlockReceipt #${tokenId} 详情失败`);
      }
      const netApxAssets = decodeUint256(rReceipt.result, 0).toString();
      const feeInAssets = decodeUint256(rReceipt.result, 1).toString();
      const createdAtSec = Number(decodeUint256(rReceipt.result, 2));
      const claimableAtSec = Number(decodeUint256(rReceipt.result, 3));
      const previewClaimAssets = rPreview.ok && typeof rPreview.result === 'string' && rPreview.result.length >= 66
        ? decodeUint256(rPreview.result, 0).toString()
        : netApxAssets;
      const isClaimable = rClaimable.ok && typeof rClaimable.result === 'string' && rClaimable.result.length >= 66
        ? decodeUint256(rClaimable.result, 0) !== 0n
        : nowMs >= claimableAtSec * 1000;
      const status: FlashLoopUnlockStatus = isClaimable ? 'claimable' : 'locked';

      return this.store.upsertUnlock({
        tokenId,
        vaultAddress: ownerAddr,
        apyShares: apyShares !== '0' ? apyShares : (existing?.apyShares ?? '0'),
        netApxAssets,
        feeInAssets,
        previewClaimAssets,
        createdAt: createdAtSec * 1000,
        claimableAt: claimableAtSec * 1000,
        isClaimable,
        status,
        claimTxHash: claimTxHash ?? existing?.claimTxHash ?? null,
        updatedAt: nowMs,
      });
    } catch (error) {
      if (throwOnError) {
        if (error instanceof ContractError) throw error;
        throw new ContractError(502, 'rpc_failed', `查询 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
      }
      this.log(`刷新 UnlockReceipt #${tokenId} 失败：${sanitizeFlashLoopError(error)}`);
      return null;
    }
  }

  private async refreshTrackedUnlocks(signal: AbortSignal): Promise<void> {
    const t = this.now();
    if (t - this.lastUnlockRefreshAt < UNLOCK_REFRESH_MS) return;
    this.lastUnlockRefreshAt = t;
    const list = this.store.listUnlocks().filter(u => u.status === 'locked' || u.status === 'claimable');
    for (const item of list) {
      if (signal.aborted || this.closed) break;
      await this.queryAndUpsertUnlock(item.tokenId, item.apyShares, item.claimTxHash, signal, false);
    }
  }

  // ---- Views & Blockers ----

  private computeLiveBlockers(): string[] {
    const blockers: string[] = [];
    const cfg = this.configState.config;
    if (!this.bootRecovered) blockers.push(this.bootRecoveryError ?? '冷启动恢复尚未完成');
    if (!this.wallet) blockers.push('尚未绑定通用循环贷金库（请通过私有仓导出的 profile.json 绑定）');
    if (this.walletError) blockers.push(this.walletError);

    if (cfg.enableBinanceHedge) {
      if (!this.hedger.configured()) blockers.push('已启用 Binance 对冲，但未配置 oil 的 Binance 执行账户');
      if (this.l205BlockedReason) blockers.push(this.l205BlockedReason);
      else if (this.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
        blockers.push(`L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 Apyx CoW 或其他模块占用`);
      }
    }

    const activeLive = this.store.listActivePositions('live');
    const attention = activeLive.filter(p => p.status === 'attention');
    if (attention.length > 0) blockers.push(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓`);

    const boundVaultLower = this.wallet ? flashLoopVaultAddress(this.wallet) : null;
    if (boundVaultLower) {
      const foreign = this.findForeignLiveState(boundVaultLower);
      if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
        blockers.push(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），禁止以当前金库启动实盘`);
      }
    }

    const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
    if (canonicalReverts >= cfg.maxConsecutiveReverts) {
      blockers.push(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次）`);
    }

    const snap = this.getMonitorSnapshot();
    const ctx = this.deriveMarketContext(snap);

    if (this.wallet) {
      const oc = this.onchainStatus;
      if (!oc) {
        blockers.push(this.onchainError ?? '尚未读到循环贷金库链上状态');
      } else {
        if (this.onchainError && this.onchainError !== oc.error) blockers.push(this.onchainError);
        if (oc.codeMissing) blockers.push('循环贷金库地址未检测到已部署合约代码（eth_getCode 为空）');
        else if (oc.codeHashMismatch) blockers.push('循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致');
        else if (!oc.codeVerified) blockers.push(oc.error ?? '循环贷金库字节码指纹未通过核验');
        else if (oc.stateReadUnauthorized) blockers.push('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
        else {
          if (oc.error) blockers.push(oc.error);
          if (!oc.marketMatches) blockers.push('循环贷金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致');
          if (!oc.operatorMatches) blockers.push('链上金库 operator 与当前热钱包不一致');
          if (!oc.ownerSeparationOk) blockers.push('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
          const expOwner = flashLoopExpectedOwner(this.wallet);
          if (oc.vaultState && lower(oc.vaultState.owner) !== expOwner) {
            blockers.push(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
          }
          if (oc.vaultState && lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
            blockers.push('金库待接管地址 pendingOwner 未清零');
          }
          if (oc.vaultState?.paused) blockers.push('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
          if (oc.paraswapAllowed !== true && oc.pendleAllowed !== true) {
            blockers.push('金库链上尚未启用 ParaSwap V6.2 或 Pendle V4 路由器白名单，请由冷钱包调用 setRouter(router, true)');
          } else if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
            blockers.push('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
          } else if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
            blockers.push('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
          }
          if (oc.vaultState && oc.vaultState.maxBuyPrice <= 0n) {
            blockers.push('金库静态买价上限 maxBuyPrice 为 0');
          }
        }
        if (ctx.cappedCr === null || ctx.cappedCr < DEFAULT_MIN_CAPPED_CR || ctx.cappedCr > 1.05) {
          blockers.push('Chainlink Capped CR 当前无效或超出安全区间');
        }
        const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
        if (eth < cfg.minEthGas) blockers.push(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
        if (oc.positionState) {
          const usdc = scaleBigInt(oc.positionState.loanBalance, APYX_DECIMALS.usdc, 2);
          if (usdc < cfg.equityPerTradeUsdc) {
            blockers.push(`金库可用 USDC 余额（$${usdc.toFixed(2)}）低于单笔自有本金 $${cfg.equityPerTradeUsdc}`);
          }
          const morphoAvail = scaleBigInt(oc.positionState.morphoAvailableLoan, APYX_DECIMALS.usdc, 2);
          if (morphoAvail < cfg.minMorphoAvailableUsdc) {
            blockers.push(`Morpho 池可用 USDC（$${morphoAvail.toFixed(0)}）低于最低门槛 $${cfg.minMorphoAvailableUsdc}`);
          }
        }
      }
    }

    const market = snap.morpho.markets.find(m => lower(m.marketId) === MORPHO_MARKET_ID_LOWER);
    if (market && market.borrowApy !== null && market.borrowApy * 100 > cfg.maxMorphoBorrowApyPct) {
      blockers.push(`Morpho 借款年化（${(market.borrowApy * 100).toFixed(2)}%）超过上限 ${cfg.maxMorphoBorrowApyPct}%`);
    }

    return blockers;
  }

  stateView(): FlashLoopStateView {
    const snap = this.getMonitorSnapshot();
    const cfg = this.configState.config;
    const t = this.now();
    const ctx = this.deriveMarketContext(snap);
    const wsUrl = this.resolveEffectiveWsUrl();
    const opAddr = this.operatorAddress();
    const vaultAddr = this.vaultAddress();
    const identityAddr = this.wallet ? lower(addressOf(flashLoopIdentityPrivateKey(this.wallet))) : null;

    return {
      status: this.status,
      mode: this.mode,
      sessionId: this.sessionId,
      revision: this.configState.revision,
      haltReason: this.haltReason,
      lastError: this.lastError,
      lastBlockNumber: this.lastBlockNumber ?? snap.blockNumber,
      lastTickAt: this.lastTickAt,
      updatedAt: this.lastTickAt ?? t,
      config: cfg,
      watcher: this.watcher ? this.watcher.getStatus() : this.watcherStatus,
      wallet: {
        configured: Boolean(this.wallet),
        vaultAddress: vaultAddr,
        operatorAddress: opAddr,
        expectedOwner: this.wallet ? flashLoopExpectedOwner(this.wallet) : null,
        expectedCodeHash: this.wallet ? flashLoopExpectedCodeHash(this.wallet) : null,
        marketId: this.wallet ? flashLoopMarketId(this.wallet) : null,
        rpcHost: flashLoopRpcHost(this.wallet?.rpcUrl),
        wsRpcHost: wsUrl ? sanitizeEndpointLabel(wsUrl) : null,
        flashbotsIdentityAddress: identityAddr,
        onchain: serializeOnchainStatus(this.onchainStatus),
        lastError: this.walletError ?? this.onchainError,
      },
      binance: {
        configured: this.hedger.configured(),
        account: this.hedger.accountId(),
        symbol: APYX_HEDGE_SYMBOL,
        externalConflict: this.l205BlockedReason,
      },
      morpho: {
        availableUsdc: ctx.availableUsdc,
        utilization: ctx.utilization,
        borrowApy: ctx.borrowApy,
        oraclePrice: ctx.oraclePrice,
        vaultRate: ctx.vaultRate,
      },
      anchor: {
        cappedCr: ctx.cappedCr,
        liveEstimatedCr: ctx.liveEstimatedCr,
        effectiveAnchorCr: ctx.effectiveAnchorCr,
        offHours: ctx.offHours,
        apxSpotPrice: ctx.apxSpotBuyPrice,
        apySpotPrice: ctx.apySpotBuyPrice,
        discountPct: ctx.discountPct,
        realAnchorLtvCapBps: ctx.realAnchorLtvCapBps,
      },
      latestQuote: this.latestQuote,
      activePositions: this.store.listActivePositions(),
      recentTxs: this.store.listRecentTxs(30),
      unlocks: this.store.listUnlocks(),
      stats: this.store.stats(vaultAddr, opAddr),
      blockers: this.computeLiveBlockers(),
      autoResume: { ...this.autoResumeView },
    };
  }

  historyView(options: { before: PageCursor | null; limit: number; mode: FlashLoopMode | 'all' }): FlashLoopHistoryView {
    const page = this.store.listClosedPositions(options);
    const txs = this.store.listRecentTxs(options.limit, options.mode);
    return {
      items: page.items,
      txs,
      nextCursor: page.nextCursor,
    };
  }

  // ---- Background Maintenance Loop & Graceful Shutdown ----

  async loop(context: FlashLoopLoopContext): Promise<void> {
    if (!this.bootRecovered && !this.closed && !context.stopped()) {
      await this.recoverOnBoot(this.ioStopCtrl.signal).catch(() => undefined);
    }
    while (!context.stopped() && !this.closed && !this.loopStopCtrl.signal.aborted) {
      const task = this.maintenanceTick(this.ioStopCtrl.signal).catch(err => {
        this.log(`后台巡检异常：${sanitizeFlashLoopError(err)}`);
      });
      this.tickInFlight = task;
      await task;
      if (this.tickInFlight === task) this.tickInFlight = null;
      if (context.stopped() || this.closed || this.loopStopCtrl.signal.aborted) break;
      await context.pause(this.isHighFreqNeeded() ? ACTIVE_TICK_MS : IDLE_TICK_MS);
    }
  }

  /** 执行单次巡检（供后台循环与确定性测试复用）。 */
  async maintenanceTick(signal: AbortSignal = this.ioStopCtrl.signal): Promise<void> {
    if (this.closed || signal.aborted) return;
    if (!this.bootRecovered) {
      await this.recoverOnBoot(signal);
    }
    if (this.wallet) {
      await this.refreshWalletOnchainState(signal, false);
      await this.reconcilePendingTxs(signal);
    }
    if (this.configState.config.enableBinanceHedge) {
      await this.refreshL205Status(signal, false);
    }
    if (this.pendingAutoResume && !this.draining && !this.closed && !signal.aborted) {
      await this.tryAutoResume(signal);
    }
    if (this.store.listUnlocks().length > 0) {
      await this.refreshTrackedUnlocks(signal);
    }
    this.lastTickAt = this.now();
  }

  private async tryAutoResume(parentSignal: AbortSignal): Promise<void> {
    const initial = this.pendingAutoResume;
    if (!initial || initial.canceled || this.closed || this.draining || this.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
    if (this.now() < initial.nextAttemptAt) return;

    await this.enqueueLifecycle(async () => {
      const pending = this.pendingAutoResume;
      if (!pending || pending.canceled || this.closed || this.draining || this.loopStopCtrl.signal.aborted || parentSignal.aborted) return;
      if (this.now() < pending.nextAttemptAt) return;
      if (this.status !== 'stopped') {
        this.pendingAutoResume = null;
        return;
      }

      const attemptEpoch = this.controlEpoch;
      const attemptWalletEpoch = this.walletEpoch;
      const intent = pending.intent;
      const stillValid = (): boolean => !this.closed
        && !this.draining
        && !this.loopStopCtrl.signal.aborted
        && !parentSignal.aborted
        && this.pendingAutoResume === pending
        && !pending.canceled
        && this.status === 'stopped'
        && this.controlEpoch === attemptEpoch
        && this.walletEpoch === attemptWalletEpoch;

      const failDeterministic = (reason: string): void => {
        if (!stillValid()) return;
        this.blockAutoResume(intent, reason, pending.attempts + 1);
      };

      const deferTransient = (reason: string): void => {
        if (!stillValid()) return;
        pending.attempts += 1;
        pending.lastError = reason;
        const nowMs = this.now();
        if (pending.attempts >= this.autoResumeMaxAttempts || nowMs - pending.createdAt >= this.autoResumeMaxWaitMs) {
          this.blockAutoResume(intent, `循环贷自动恢复重试超限（已重试 ${pending.attempts} 次）：${reason}`, pending.attempts);
          return;
        }
        const delay = this.autoResumeBackoffMs[Math.min(pending.attempts - 1, this.autoResumeBackoffMs.length - 1)]!;
        pending.nextAttemptAt = nowMs + delay;
        this.autoResumeView = {
          state: 'pending',
          targetStatus: intent.desiredStatus,
          targetMode: intent.mode,
          message: `等待重启自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}（第 ${pending.attempts} 次核验未就绪，稍后自动重试）`,
          at: nowMs,
          attempts: pending.attempts,
          lastError: reason,
        };
      };

      if (this.haltReason !== null) {
        failDeterministic(`存在未清除的循环贷熔断停机原因：${this.haltReason}`);
        return;
      }
      if (intent.configRevision !== this.configState.revision) {
        failDeterministic(`等待恢复期间循环贷参数版本已变更（原 v${intent.configRevision}，当前 v${this.configState.revision}），请核对后手动启动`);
        return;
      }

      const cfg = this.configState.config;

      if (intent.mode === 'live') {
        const attemptCtrl = new AbortController();
        this.autoResumeAttemptCtrl = attemptCtrl;
        try {
          const bootSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
          const preflightSignal = anySignal([parentSignal, this.ioStopCtrl.signal, this.loopStopCtrl.signal, attemptCtrl.signal], AUTO_RESUME_ATTEMPT_TIMEOUT_MS);
          if (!this.bootRecovered) {
            await this.recoverOnBoot(bootSignal);
            if (this.haltReason !== null) return;
            if (!stillValid()) return;
            if (!this.bootRecovered) {
              deferTransient(this.bootRecoveryError ?? '循环贷冷启动核对尚未完成');
              return;
            }
          }

          if (!this.wallet || this.walletError) {
            failDeterministic(`循环贷热钱包不可用或已移除：${this.walletError ?? '未配置'}`);
            return;
          }
          const liveWallet = this.ensureWalletOnDisk(this.wallet);
          if (!liveWallet) {
            if (this.autoResumeView.state !== 'blocked') {
              this.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
            }
            return;
          }
          if (!this.walletFingerprintMatches(intent.walletFingerprint)) {
            failDeterministic('循环贷金库或 Operator 身份已变更，已拒绝自动恢复实盘');
            return;
          }

          const boundVaultLower = flashLoopVaultAddress(liveWallet);
          const activeLivePos = this.store.listActivePositions('live');
          const foreign = this.findForeignLiveState(boundVaultLower);
          if (foreign.foreignPosCount > 0 || foreign.foreignTxCount > 0 || foreign.foreignHedgeCount > 0) {
            failDeterministic(`存在归属其他循环贷金库的未结实盘持仓（${foreign.foreignPosCount}）、在途交易（${foreign.foreignTxCount}）或未结清对冲单（${foreign.foreignHedgeCount}），已拒绝自动恢复实盘`);
            return;
          }
          const hasActiveLivePos = activeLivePos.length > 0;
          const attention = activeLivePos.filter(p => p.status === 'attention');
          if (attention.length > 0) {
            failDeterministic(`存在 ${attention.length} 笔待人工核对的循环贷异常持仓，已拒绝自动恢复实盘`);
            return;
          }
          const canonicalReverts = this.store.countCanonicalConsecutiveReverts(this.vaultAddress(), this.operatorAddress());
          if (canonicalReverts >= cfg.maxConsecutiveReverts) {
            failDeterministic(`链上连续回滚已达 ${canonicalReverts} 次（上限 ${cfg.maxConsecutiveReverts} 次），已拒绝自动恢复实盘`);
            return;
          }

        if (cfg.enableBinanceHedge) {
          if (!intent.enableBinanceHedge || !intent.binanceAccountKey) {
            failDeterministic('当前已开启 Binance 对冲但重启前未完成对冲账户二次确认，已拒绝自动恢复实盘');
            return;
          }
          if (!this.hedger.configured() || !this.binanceBinding || hedgeAccountKey(this.binanceBinding) !== intent.binanceAccountKey) {
            failDeterministic('Binance STRCUSDT 执行账户缺失或已变更，已拒绝自动恢复实盘');
            return;
          }
          try {
            await this.hedger.readRules(preflightSignal, true);
            await this.hedger.readBook(preflightSignal, STRC_MAX_STALE_MS);
          } catch (error) {
            if (!stillValid()) return;
            deferTransient(`Binance STRCUSDT 预检失败：${sanitizeFlashLoopError(error)}`);
            return;
          }
          if (!stillValid()) return;
          await this.refreshL205Status(preflightSignal, true);
          if (!stillValid()) return;
          if (this.l205BlockedReason) {
            if (this.l205BlockedReason.startsWith('L205 隔离核验读取失败')) {
              deferTransient(this.l205BlockedReason);
            } else {
              failDeterministic(this.l205BlockedReason);
            }
            return;
          }
        }

        const prevOnchainStatus = this.onchainStatus;
        await this.refreshWalletOnchainState(preflightSignal, true);
        if (this.haltReason !== null) return;
        if (!stillValid()) return;
        const oc = this.onchainStatus;
        if (!oc || oc === prevOnchainStatus) {
          deferTransient(`无法核对循环贷金库链上状态：${this.onchainError ?? '节点不可用'}`);
          return;
        }
        if (!oc.codeVerified) {
          if (oc.codeMissing || oc.codeHashMismatch || !oc.error) {
            failDeterministic(
              oc.codeHashMismatch
                ? '循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致'
                : '循环贷金库地址未检测到已部署合约代码',
            );
          } else {
            deferTransient(oc.error);
          }
          return;
        }
        if (oc.stateReadUnauthorized) {
          failDeterministic('循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换权限）');
          return;
        }
        if (oc.vaultState) {
          if (!oc.marketMatches) {
            failDeterministic('循环贷金库链上 Morpho 市场参数与 apyUSD/USDC 预期不一致');
            return;
          }
          if (!oc.operatorMatches) {
            failDeterministic('链上金库 operator 与当前热钱包不一致');
            return;
          }
          if (!oc.ownerSeparationOk) {
            failDeterministic('链上金库 owner 与 operator/vault 重合（违反冷热分权）');
            return;
          }
          const expOwner = flashLoopExpectedOwner(liveWallet);
          if (lower(oc.vaultState.owner) !== expOwner) {
            failDeterministic(`链上 Owner（${oc.vaultState.owner}）与期望冷钱包（${expOwner}）不一致`);
            return;
          }
          if (lower(oc.vaultState.pendingOwner) !== ZERO_ADDR_LOWER) {
            failDeterministic('金库待接管地址 pendingOwner 未清零，已拒绝自动恢复实盘');
            return;
          }
          if (oc.vaultState.paused) {
            failDeterministic('循环贷金库处于链上暂停状态（paused=true），需冷钱包 unpause');
            return;
          }
        }
        if (oc.error) {
          deferTransient(oc.error);
          return;
        }
        if (!oc.vaultState) {
          deferTransient('未能完整读取循环贷金库链上状态');
          return;
        }
          if (oc.paraswapAllowed !== true && oc.pendleAllowed !== true) {
            failDeterministic('金库链上尚未启用 ParaSwap V6.2 或 Pendle V4 路由器白名单，请由冷钱包调用 setRouter');
            return;
          }
          if (cfg.routerPreference === 'paraswap' && oc.paraswapAllowed !== true) {
            failDeterministic('策略路由偏好为 ParaSwap V6.2，但金库链上未将其加入白名单');
            return;
          }
          if (cfg.routerPreference === 'pendle' && oc.pendleAllowed !== true) {
            failDeterministic('策略路由偏好为 Pendle V4，但金库链上未将其加入白名单');
            return;
          }

        // P1-1：存在活跃实盘杠杆仓时允许恢复 running（保障 BlockHeadWatcher 与紧急 LTV 减仓防强平保护，新开仓仍由运行时风控拦截）；
        // 无活跃实盘仓时，确定性资金/ETH 缺口走阻断，瞬态预言机/Morpho 流动性或利率波动走有界退避重试。
        if (intent.desiredStatus === 'running' && !hasActiveLivePos) {
          const eth = scaleBigInt(BigInt(oc.operatorEthWei), 18, 6);
          if (eth < cfg.minEthGas) {
            failDeterministic(`Operator ETH 余额（${eth.toFixed(4)}）低于警戒线 ${cfg.minEthGas} ETH`);
            return;
          }
          if (oc.positionState) {
            const usdc = scaleBigInt(oc.positionState.loanBalance, APYX_DECIMALS.usdc, 2);
            if (usdc < cfg.equityPerTradeUsdc) {
              failDeterministic(`金库可用 USDC 余额（$${usdc.toFixed(2)}）低于单笔自有本金 $${cfg.equityPerTradeUsdc}`);
              return;
            }
            const morphoAvail = scaleBigInt(oc.positionState.morphoAvailableLoan, APYX_DECIMALS.usdc, 2);
            if (morphoAvail < cfg.minMorphoAvailableUsdc) {
              deferTransient(`Morpho 池可用 USDC（$${morphoAvail.toFixed(0)}）低于最低门槛 $${cfg.minMorphoAvailableUsdc}，稍后重试恢复`);
              return;
            }
          }
          const snap = this.getMonitorSnapshot();
          const ctx = this.deriveMarketContext(snap);
          if (ctx.cappedCr === null || ctx.cappedCr < DEFAULT_MIN_CAPPED_CR || ctx.cappedCr > 1.05) {
            deferTransient('Chainlink Capped CR 当前无效或超界，稍后重试恢复');
            return;
          }
          const market = snap.morpho.markets.find(m => lower(m.marketId) === MORPHO_MARKET_ID_LOWER);
          if (market && market.borrowApy !== null && market.borrowApy * 100 > cfg.maxMorphoBorrowApyPct) {
            deferTransient(`Morpho 借款年化（${(market.borrowApy * 100).toFixed(2)}%）高于上限 ${cfg.maxMorphoBorrowApyPct}%，稍后重试恢复`);
            return;
          }
        }

          // P2-2（L091/L207）：全部网络 await 结束、切态落盘前同步复核磁盘热钱包未被吊销
          if (!this.wallet || !this.ensureWalletOnDisk(this.wallet)) {
            if (this.autoResumeView.state !== 'blocked') {
              this.blockAutoResume(intent, '磁盘循环贷热钱包已被移除或变更（L207）', pending.attempts + 1);
            }
            return;
          }
        } finally {
          attemptCtrl.abort();
          if (this.autoResumeAttemptCtrl === attemptCtrl) this.autoResumeAttemptCtrl = null;
        }
      }

      if (!stillValid()) return;
      this.mode = intent.mode;
      this.status = intent.desiredStatus;
      this.sessionSeq++;
      this.sessionId = `fl-s-${this.now()}-${this.sessionSeq}`;
      this.controlEpoch++;
      this.haltReason = null;
      this.lastError = null;
      this.cooldownUntil = null;
      this.simConsecutiveReverts = 0;
      this.pendingAutoResume = null;
      this.confirmedBinanceAccountKey = intent.mode === 'live' && cfg.enableBinanceHedge && intent.enableBinanceHedge
        ? intent.binanceAccountKey
        : null;
      const msg = `服务更新/重启核验通过，已自动恢复循环贷${intent.mode === 'live' ? '实盘' : '观察'}${intent.desiredStatus === 'paused' ? '暂停态' : '运行'}`;
      this.autoResumeView = {
        state: 'resumed',
        targetStatus: intent.desiredStatus,
        targetMode: intent.mode,
        message: msg,
        at: this.now(),
        attempts: pending.attempts + 1,
        lastError: null,
      };
      this.persistRuntimeIntent(intent.desiredStatus);
      if (intent.desiredStatus === 'running') {
        this.startBlockWatcher();
      }
      this.onWakeFeed?.();
      this.onAlert?.('apyx-progress', `【Apyx 循环贷已自动恢复】${msg}`);
    });
  }

  /** 单次巡检便捷别名（兼容离线预览脚本与外部驱动）。 */
  tick(signal?: AbortSignal): Promise<void> {
    return this.maintenanceTick(signal);
  }

  shutdown(): void {
    this.draining = true;
    this.controlEpoch++;
    this.stopBlockWatcher();
    if (!this.loopStopCtrl.signal.aborted) {
      this.loopStopCtrl.abort(new DOMException('Apyx 循环贷执行循环正在停止', 'AbortError'));
    }
  }

  drain(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    this.drainPromise = (async () => {
      if (this.drained) return;
      this.drained = true;
      this.shutdown();
      try {
        await Promise.race([
          Promise.allSettled([
            this.tickInFlight ?? Promise.resolve(),
            this.blockEvalInFlight ?? Promise.resolve(),
            this.lifecycleQueue,
            this.txExecQueue,
            this.reconcileQueue,
            ...this.pendingHalts,
            this.hedger.waitIdle(DRAIN_WAIT_MS),
          ]),
          this.sleep(DRAIN_WAIT_MS),
        ]);
      } finally {
        if (!this.ioStopCtrl.signal.aborted) {
          this.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已停机', 'AbortError'));
        }
        this.close();
      }
    })();
    return this.drainPromise;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shutdown();
    if (!this.ioStopCtrl.signal.aborted) {
      this.ioStopCtrl.abort(new DOMException('Apyx 循环贷执行服务已关闭', 'AbortError'));
    }
    this.store.close();
  }
}

function parseOptionalRawUint(value: unknown, label: string, allowZero: boolean): bigint | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  let n: bigint | null = null;
  if (typeof value === 'bigint') n = value;
  else if (typeof value === 'string' && /^\d{1,128}$/.test(value.trim())) n = BigInt(value.trim());
  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) n = BigInt(value);
  if (n === null || n < 0n || (!allowZero && n === 0n)) {
    throw new ContractError(400, 'invalid_amount', `${label} 须为${allowZero ? '非负' : '正'}整数`);
  }
  return n;
}

function parseOptionalApyAmount(value: unknown): bigint | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零');
    return BigInt(Math.round(value * 1e6)) * 10n ** 12n;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^\d+\.\d+$/.test(s)) {
      const raw = parseDecimalToRaw(s, APYX_DECIMALS.apyUsd);
      if (raw <= 0n) throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零');
      return raw;
    }
    if (/^\d{1,128}$/.test(s)) {
      const n = BigInt(s);
      if (n <= 0n) throw new ContractError(400, 'invalid_amount', 'withdrawApy 须大于零');
      // 低于 1e12 视为人类可读枚数（如 "10000"），否则视为 18d 原始最小单位
      return n < 10n ** 12n ? n * 10n ** 18n : n;
    }
  }
  throw new ContractError(400, 'invalid_amount', 'withdrawApy 格式无效');
}

export type { BuilderEndpointResult };
