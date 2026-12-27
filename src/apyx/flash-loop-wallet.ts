// Apyx apyUSD 单块原子循环贷通用无特征 MorphoLoopVault v2 钱包管理、多 RPC 故障转移与防裂脑高水位、同块单批内联读取、白名单交易签名与冷钱包 Owner Calldata 构造器（R3）。
// 强安全边界：
// 1) 仅支持私有仓部署的通用无特征 MorphoLoopVault v2 冷热分权模式（严禁公开字节码部署向导与裸 EOA 循环贷）；
//    私钥与绑定指纹落在 apyx-flash-loop-wallet.json（0o600 原子写盘 + fsync + 清理 .tmp）；
// 2) 与平台全部其他热钱包（ASTER / MEV / Apyx CoW）双向互斥，且严格隔离 owner != operator != vault；
//    flashLoopIdentityPrivateKey 绝不复用 operatorPrivateKey（P2-13）；
// 3) Operator 交易白名单硬锁：仅允许 chainId=1、to=vaultAddress、代码指纹匹配 expectedCodeHash
//    且方法属于 {executeFlashLoop, executeDeLoop, operatorRepay, emergencyPause}；
//    条件贿赂 msg.value 仅用 Operator 自身 ETH 且严受 maxBribeWei 上限约束（红线 #5），emergencyPause 强制 value=0；
// 4) 模拟批次删去冗余 eth_call，严格保留 eth_estimateGas（防 OOG 回滚）与同批 eth_getCode（守 L216，红线 #3）；
// 5) 所有对 MorphoLoopVault 的只读视图均以 { from: operator } 隐私调用，绝不经 Multicall3 匿名调用；
// 6) 所有返回值、报错与日志绝不泄露私钥或完整自定义 RPC / WS URL。
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import {
  addressOf,
  isAddress,
  lower,
  quantity,
  signTransaction,
  toQuantity,
  type Eip1559Transaction,
  type Hex,
} from '../mev/codec.ts';
import { createRpc, RpcError, RpcTransportError, unwrap, type FetchLike, type RpcCall, type RpcClient, type RpcOutcome } from '../mev/rpc.ts';
import {
  ABI_SELECTORS,
  borrowRatePerSecondToApy,
  computeAdaptiveCurveBorrowRatePerSecond,
  decodeAdaptiveCurveBorrowRateView,
  decodeAdaptiveCurveRateAtTarget,
  decodeAggregate3,
  decodeInt256,
  decodeMorphoMarket,
  decodeUint256,
  encodeAdaptiveCurveBorrowRateView,
  encodeAdaptiveCurveRateAtTarget,
  encodeAddress,
  encodeAggregate3,
  encodeBytes32,
  encodeCall,
  encodeCurveA,
  encodeCurveBalances,
  encodeCurveFee,
  encodeCurveGetDy,
  encodeCurveOffpegFeeMultiplier,
  encodeUint256,
  scaleBigInt,
  type MorphoOnchainMarket,
  type Multicall3Call,
} from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  MAX_RPC_HEAD_JUMP_BLOCKS,
  validEthRpcUrl,
  vaultHeadIsCurrent,
} from './contracts.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import {
  APYX_MORPHO_APY_APX_MARKET_PARAMS,
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  GUARD_CONFIG_TUPLE_SIG,
  MARKET_PARAMS_TUPLE_SIG,
  MORPHO_LOOP_MAX_BRIBE_WEI,
  MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_UINT256_MAX,
  computeMorphoMarketId,
  computeRuntimeCodeHash,
  decodeBoolResult,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  encodeAcceptOwnershipCall,
  encodeAddEquityBudgetCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeOperatorRepayCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetMarketCall,
  encodeSetOperatorCall,
  encodeSetRemainingEquityBudgetCall,
  encodeSetRouterCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  isValidExpectedCodeHash,
  validateFlashLoopGuardConfig,
  validateMorphoMarketParams,
  type ExecuteDeLoopParams,
  type ExecuteFlashLoopParams,
  type FlashLoopGuardConfig,
  type FlashLoopPositionOnchainState,
  type FlashLoopVaultOnchainState,
  type MorphoMarketParams,
  type OperatorRepayParams,
} from './flash-loop-codec.ts';
import {
  computeDynamicFeePlan,
  type CurveNgPoolState,
  type DynamicFeePlanInput,
  type LocalCurveApyPoolBundle,
} from './flash-loop-math.ts';
import { verifyFlashLoopRouterCalldata } from './flash-loop-router.ts';
import {
  findFlashLoopMarketById,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_WALLET_FILE,
  MORPHO_APY_USDC_LLTV_18,
  sanitizeEndpointLabel,
  sanitizeFlashLoopError,
  validWsRpcUrl,
  type FlashLoopMarketKey,
  type FlashLoopRouterMode,
} from './flash-loop-types.ts';
import type { BlockHeadInfo } from './flash-loop-watcher.ts';
import {
  FailoverBroadcastError,
  formatRawUnits,
  isExplicitBroadcastRpcReject,
  parseDecimalToRaw,
  type FailoverBroadcastResult,
  type RpcBroadcastAttempt,
} from './wallet.ts';

/** Operator 交易白名单硬上限（L084 区分开仓与减险/急停独立预算）： */
export const MAX_FLASH_LOOP_EXEC_GAS_LIMIT = 2_200_000n;
export const MAX_FLASH_LOOP_EXEC_FEE_WEI = 150_000_000_000_000_000n; // 0.15 ETH 常态开/平仓
export const MAX_FLASH_LOOP_EMERGENCY_DELOOP_GAS_LIMIT = 2_600_000n;
export const MAX_FLASH_LOOP_EMERGENCY_DELOOP_FEE_WEI = 1_000_000_000_000_000_000n; // 1.00 ETH L084 危机减杠杆高 Gas 默认预算
export const MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI = 2_000_000_000_000_000_000n; // 2.00 ETH L084 紧急减险/急停可配置费用绝对硬顶
export const MAX_FLASH_LOOP_OPERATOR_REPAY_GAS_LIMIT = 450_000n;
export const MAX_FLASH_LOOP_OPERATOR_REPAY_FEE_WEI = 200_000_000_000_000_000n; // 0.20 ETH L084 危机直还高 Gas 预算
export const MAX_FLASH_LOOP_PAUSE_GAS_LIMIT = 150_000n;
export const MAX_FLASH_LOOP_PAUSE_FEE_WEI = 150_000_000_000_000_000n; // 0.15 ETH L084 急停可在 1000+ gwei 生效
export const MAX_FLASH_LOOP_OPERATOR_BRIBE_WEI = 1_000_000_000_000_000_000n; // 1.0 ETH 绝对软上限（须同时 <= vault.maxBribeWei）
export const DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI = 2_000_000_000n; // 2 gwei
export const DEFAULT_EMERGENCY_MAX_GAS_GWEI = 1_500;

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDR_RE = /^0x0{40}$/i;
const UINT256_MAX = MORPHO_LOOP_UINT256_MAX;
const MAX_DEPOSIT_USDC_RAW = 10_000_000n * 1_000_000n;
const MAX_DEPOSIT_APX_RAW = 10_000_000n * (10n ** 18n);
const MAX_WALLET_RPC_URLS = 6;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const CURVE_APX_USDC_LOWER = lower(APYX_CONTRACTS.curveApxUsdc);
const CURVE_APY_APX_LOWER = lower(APYX_CONTRACTS.curveApyApx);
const MORPHO_BLUE_LOWER = lower(APYX_CONTRACTS.morphoBlue);
const MULTICALL3_LOWER = lower(APYX_CONTRACTS.multicall3);
const CR_ORACLE_LOWER = lower(APYX_CONTRACTS.crOracle);
const STRC_ORACLE_LOWER = lower(APYX_CONTRACTS.strcOracle);
const PARASWAP_V62_LOWER = lower(FLASH_LOOP_CONTRACTS.paraswapV62);
const PENDLE_V4_LOWER = lower(FLASH_LOOP_CONTRACTS.pendleV4);
const CURVE_ROUTER_NG_LOWER = lower(FLASH_LOOP_CONTRACTS.curveRouterNg);
const APYX_MARKET_ID_LOWER = lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);
const ONE_WAD_CALL = encodeCall(ABI_SELECTORS.convertToAssets, [encodeUint256(10n ** 18n)]);
const SPOT_PROBE_1K_USDC_RAW = 1_000n * 1_000_000n;
const SPOT_PROBE_1K_18D_RAW = 1_000n * (10n ** 18n);

export interface SerializedFlashLoopGuardConfig {
  maxBuyPrice: string;
  minSellPrice: string;
  emergencyMinSellPrice: string;
  maxLtvBps: number;
  emergencyLtvBps: number;
  maxTotalDebt: string;
  maxDebtIncreasePerTx: string;
  maxEquityPerTx: string;
  maxEquityTopUpPerTx: string;
  maxBribeWei: string;
  allowOperatorDeLoop: boolean;
}

/** 正式运行钱包文件（apyx-flash-loop-wallet.json，0o600，通用无特征 MorphoLoopVault v2 冷热分权绑定）。 */
export interface FlashLoopWalletFile {
  operatorPrivateKey: string;
  vaultAddress: string;
  expectedOwner: string;
  expectedCodeHash: string;
  marketId: string;
  /** 独立 Flashbots/Builder 签名身份私钥（与交易签名热钱包严格隔离，绝不复用 operatorPrivateKey）。 */
  flashbotsIdentityKey?: string;
  rpcUrl?: string;
  /** 可选多主网 RPC 备选列表（按序故障转移并结合 vaultHeadIsCurrent 防裂脑）。 */
  rpcUrls?: string[];
  wsRpcUrl?: string;
  /** 可选已部署并加入白名单的无状态 PoolSwapAdapter 合约地址。 */
  adapterAddress?: string;
}

export interface InlineCurvePoolTelemetry {
  amp: string;
  feeRaw: string;
  offpegFeeMultiplierRaw: string;
  balance0Raw: string;
  balance1Raw: string;
  /** 1,000 单位买探针产出（coin1 -> coin0，最小单位字符串）。 */
  spotBuyOutRaw: string | null;
  /** 1,000 单位卖探针产出（coin0 -> coin1，最小单位字符串）。 */
  spotSellOutRaw: string | null;
  /** 买 1 单位 coin0 所需 coin1 单价。 */
  spotBuyPrice: number | null;
  /** 卖 1 单位 coin0 所得 coin1 单价。 */
  spotSellPrice: number | null;
}

export interface FlashLoopOnchainStatus {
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
  marketKey?: FlashLoopMarketKey | null;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paraswapAllowed: boolean | null;
  pendleAllowed: boolean | null;
  curveNgAllowed?: boolean | null;
  adapterAllowed?: boolean | null;
  adapterAddress?: string | null;
  vaultEthWei: string | null;
  apxBalance: string | null;
  vaultRate18: string | null;
  cappedCr1e8: string | null;
  cappedCrUpdatedAtMs: number | null;
  /** S1 同块内联采集：Curve 双池、Morpho IRM 链上实时借款 APY 与协议基本面防接飞刀遥测。 */
  inlineCurveApxUsdc?: InlineCurvePoolTelemetry | null;
  inlineCurveApyApx?: InlineCurvePoolTelemetry | null;
  inlineLocalPools?: LocalCurveApyPoolBundle | null;
  inlineMorphoMarket?: MorphoOnchainMarket | null;
  inlineBorrowRatePerSecondWad?: string | null;
  inlineBorrowApyPct?: number | null;
  inlineVaultTotalAssets18?: string | null;
  inlineVaultTotalSupply18?: string | null;
  inlineStrcOracle1e8?: string | null;
  inlineStrcOracleUpdatedAtMs?: number | null;
  inlineApxTotalSupply18?: string | null;
  /** P1-C1：同块 Multicall3 读取的 loanToken.balanceOf(MORPHO_BLUE)（最小单位），用于单笔闪电贷 <= 余额/2 硬上限。 */
  morphoSingletonLoanBalance?: string | null;
  vaultState: FlashLoopVaultOnchainState | null;
  positionState: FlashLoopPositionOnchainState | null;
  checkedAt: number;
  error: string | null;
}

export type FlashLoopOperatorAction =
  | { kind: 'execute_flash_loop'; params: ExecuteFlashLoopParams; bribeWei?: bigint }
  | { kind: 'execute_de_loop'; params: ExecuteDeLoopParams; bribeWei?: bigint; emergency?: boolean }
  | { kind: 'operator_repay'; params: OperatorRepayParams; bribeWei?: bigint; emergency?: boolean }
  | { kind: 'emergency_pause' };

export type FlashLoopOperatorTxKind = FlashLoopOperatorAction['kind'];

export interface PlannedFlashLoopOperatorTx {
  kind: FlashLoopOperatorTxKind;
  action: FlashLoopOperatorAction;
  vaultAddress: string;
  operatorAddress: string;
  nonce: number;
  blockNumber: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  /** Operator 自身 ETH 条件贿赂（wei，默认 '0'，严格 <= maxBribeWeiCap，红线 #5）。 */
  bribeWei: string;
  maxBribeWeiCap: string;
  worstFeeWei: string;
  maxFeeWeiCap: string;
  maxGasLimitCap: string;
  tx: Eip1559Transaction;
}

export interface SignedFlashLoopOperatorTx extends PlannedFlashLoopOperatorTx {
  hash: Hex;
  raw: Hex;
}

export interface FlashLoopOwnerCalldataReply {
  action: string;
  to: string;
  value: '0';
  data: Hex;
  method: string;
  description: string;
  warnings: string[];
}

function isNonZeroAddress(addr: unknown): addr is string {
  return isAddress(addr) && !ZERO_ADDR_RE.test(addr);
}

function generateIdentityPrivateKey(excludeAddress?: string): string {
  const excl = excludeAddress ? lower(excludeAddress) : null;
  for (;;) {
    const key = `0x${randomBytes(32).toString('hex')}`;
    try {
      const addr = lower(addressOf(key));
      if (!excl || addr !== excl) return key;
    } catch {
      // retry on negligible out-of-range scalar
    }
  }
}

/** 内存临时身份私钥表：当钱包对象缺少 flashbotsIdentityKey 时生成独立临时密钥，绝不回退复用 operatorPrivateKey（P2-13）。 */
const ephemeralIdentityKeys = new Map<string, string>();

function normalizePrivateKeyInput(rawKey: unknown, label: string): { privateKey: string; address: string } {
  const keyInput = typeof rawKey === 'string' ? rawKey.trim() : '';
  const privateKey = /^[0-9a-fA-F]{64}$/.test(keyInput) ? `0x${keyInput}` : keyInput;
  if (!PRIVATE_KEY_RE.test(privateKey)) {
    throw new ContractError(400, 'invalid_key', `${label}格式无效：须为 64 位十六进制字符串（可带 0x 前缀）`);
  }
  try {
    return { privateKey, address: lower(addressOf(privateKey)) };
  } catch {
    throw new ContractError(400, 'invalid_key', `${label}超出 secp256k1 有效范围`);
  }
}

function parseOptionalEthRpcField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !validEthRpcUrl(raw.trim())) {
    throw new ContractError(400, 'invalid_rpc', '以太坊主网 RPC 地址须为 https://（本机或内网自建节点允许 http://），且不可含账号密码');
  }
  return raw.trim();
}

function parseOptionalEthRpcListField(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_rpc', 'rpcUrls 须为以太坊 RPC URL 字符串数组');
  }
  if (raw.length > MAX_WALLET_RPC_URLS) {
    throw new ContractError(400, 'invalid_rpc', `rpcUrls 最多配置 ${MAX_WALLET_RPC_URLS} 个备选节点`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !validEthRpcUrl(item.trim())) {
      throw new ContractError(400, 'invalid_rpc', 'rpcUrls 中包含无效的以太坊 RPC 地址');
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function parseOptionalWsRpcField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !validWsRpcUrl(raw.trim())) {
    throw new ContractError(400, 'invalid_ws_rpc', 'WebSocket RPC 地址须为 wss://（本机或内网/Tailscale 节点允许 ws://），且不可含账密或 hash');
  }
  return raw.trim();
}

export function flashLoopOperatorAddress(wallet: Pick<FlashLoopWalletFile, 'operatorPrivateKey'>): string {
  return lower(addressOf(wallet.operatorPrivateKey));
}

export function flashLoopVaultAddress(wallet: Pick<FlashLoopWalletFile, 'vaultAddress'>): string {
  return lower(wallet.vaultAddress);
}

export function flashLoopExpectedOwner(wallet: Pick<FlashLoopWalletFile, 'expectedOwner'>): string {
  return lower(wallet.expectedOwner);
}

export function flashLoopExpectedCodeHash(wallet: Pick<FlashLoopWalletFile, 'expectedCodeHash'>): string {
  return wallet.expectedCodeHash.toLowerCase();
}

export function flashLoopMarketId(wallet: Pick<FlashLoopWalletFile, 'marketId'>): string {
  return wallet.marketId.toLowerCase();
}

/**
 * 获取 Flashbots / MEV-Share EIP-191 身份签名私钥（P2-13）：
 * 绝不复用 operatorPrivateKey！若缺失或与 operator 碰撞，自动签发并缓存独立内存临时身份私钥，杜绝 EIP-191 混域身份暴露。
 */
export function flashLoopIdentityPrivateKey(
  wallet: Pick<FlashLoopWalletFile, 'operatorPrivateKey' | 'flashbotsIdentityKey'> & { vaultAddress?: string },
): string {
  const opAddr = lower(addressOf(wallet.operatorPrivateKey));
  if (typeof wallet.flashbotsIdentityKey === 'string' && PRIVATE_KEY_RE.test(wallet.flashbotsIdentityKey)) {
    try {
      const idAddr = lower(addressOf(wallet.flashbotsIdentityKey));
      if (idAddr !== opAddr) {
        return wallet.flashbotsIdentityKey;
      }
    } catch {
      // fall through to ephemeral distinct key
    }
  }
  const cacheKey = `${wallet.vaultAddress ? lower(wallet.vaultAddress) : 'vault'}:${opAddr}`;
  let eph = ephemeralIdentityKeys.get(cacheKey);
  if (!eph) {
    eph = generateIdentityPrivateKey(opAddr);
    ephemeralIdentityKeys.set(cacheKey, eph);
  }
  return eph;
}

export function flashLoopRpcHost(rpcUrl: string | undefined): string {
  if (!rpcUrl) return '默认公共以太坊节点';
  try { return new URL(rpcUrl).hostname; } catch { return '自定义以太坊节点'; }
}

/**
 * 解析优先级排序并去重后的执行端多 RPC 节点列表（wallet.rpcUrl -> wallet.rpcUrls -> configRpcUrls -> env）。
 * P1-7：配置了任何自定义 RPC 时绝不静默追加默认公共 RPC（防止隐私泄漏/错误故障转移到公共限流节点）；仅在完全未配置自定义 RPC 时回退 DEFAULT_ETH_RPC_URLS。
 */
export function resolveFlashLoopRpcUrls(
  wallet: { rpcUrl?: string; rpcUrls?: readonly string[] } | null,
  extraConfigRpcUrls?: readonly string[],
): string[] {
  const out: string[] = [];
  const push = (u: string | undefined): void => {
    if (!u) return;
    const clean = u.trim();
    if (!validEthRpcUrl(clean)) return;
    if (!out.includes(clean)) out.push(clean);
  };
  push(wallet?.rpcUrl);
  if (wallet?.rpcUrls) {
    for (const u of wallet.rpcUrls) push(u);
  }
  if (extraConfigRpcUrls) {
    for (const u of extraConfigRpcUrls) push(u);
  }
  push(process.env.APYX_ETH_RPC_URL);
  if (out.length === 0) {
    for (const u of DEFAULT_ETH_RPC_URLS) push(u);
  }
  return out;
}

export function resolveFlashLoopRpcUrl(wallet: { rpcUrl?: string; rpcUrls?: readonly string[] } | null): string {
  return resolveFlashLoopRpcUrls(wallet)[0] ?? DEFAULT_ETH_RPC_URLS[0];
}

export function resolveFlashLoopWsRpcUrl(wallet: { wsRpcUrl?: string } | null): string | null {
  if (wallet?.wsRpcUrl && validWsRpcUrl(wallet.wsRpcUrl)) return wallet.wsRpcUrl;
  return null;
}

// ============================================================================
// 多 RPC 故障转移与防裂脑高水位客户端（P1-12 / R7）
// ============================================================================

export interface FailoverFlashLoopRpc extends RpcClient {
  activeEndpointLabel(): string;
  getHighWatermark(): number;
  recordHighWatermark(blockNumber: number): void;
  resetHighWatermark(): void;
  broadcastRawTransaction(rawTx: Hex, expectedHash: string, timeoutMs?: number): Promise<FailoverBroadcastResult>;
}

export interface FailoverFlashLoopRpcOptions {
  urls: readonly string[];
  createClient?: (url: string) => RpcClient;
  timeoutMs?: number;
  cooldownMs?: number;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
  now?: () => number;
  initialHighWatermark?: number;
  maxHeadJumpBlocks?: number;
  poisonResetStaleMs?: number;
  onWatermarkHealed?: (newHeight: number, observedAtMs: number) => void;
}

const BLOCK_STATE_NOT_FOUND_RE = /header\s+not\s+found|unknown\s+block|missing\s+trie\s+node|block\s+not\s+found/i;

/** P2-1：判断 RPC 错误是否属于显式 blockTag 指向尚未同步/已裁剪区块头的节点局部状态缺失。 */
export function isBlockStateNotFoundError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return BLOCK_STATE_NOT_FOUND_RE.test(msg);
}

function isHeadValidForWatermark(
  block: unknown,
  nowMs: number,
  minHeight: number,
  maxHeight?: number,
): { ok: true; num: number; tsMs: number } | { ok: false; reason: string; lagOnly?: boolean; num?: number; tsMs?: number | null } {
  if (!block || typeof block !== 'object') return { ok: false, reason: '返回空区块' };
  const obj = block as { number?: unknown; timestamp?: unknown };
  if (typeof obj.number !== 'string' || !/^0x[0-9a-fA-F]+$/.test(obj.number)) {
    return { ok: false, reason: '区块号无效' };
  }
  const num = Number(quantity(obj.number));
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { ok: false, reason: '区块号无效' };
  }
  if (typeof obj.timestamp !== 'string' || !/^0x[0-9a-fA-F]+$/.test(obj.timestamp)) {
    return { ok: false, reason: '区块时间戳缺失或无效' };
  }
  const sec = Number(quantity(obj.timestamp));
  if (!Number.isSafeInteger(sec) || sec <= 0 || !Number.isSafeInteger(sec * 1000)) {
    return { ok: false, reason: '区块时间戳缺失或无效' };
  }
  const tsMs = sec * 1000;
  if (!vaultHeadIsCurrent(num, tsMs, nowMs, 0)) {
    return { ok: false, reason: `节点区块时间过期或超前(#${num})` };
  }
  if (maxHeight !== undefined && num > maxHeight) {
    return { ok: false, reason: `节点块高(${num})异常跳变超出允许上限(${maxHeight})` };
  }
  if (num < minHeight) {
    return { ok: false, reason: `节点块高(${num})低于高水位(${minHeight})`, lagOnly: true, num, tsMs };
  }
  return { ok: true, num, tsMs };
}

/**
 * 创建带 60s Keep-Alive、冷却故障转移与 vaultHeadIsCurrent 防裂脑高水位的执行端多 RPC 客户端（P1-12 + S4）。
 * - 传输错误/超时/HTTP 429/5xx 或检测到切到滞后/倒退/异常虚高备节点时，当前端点进入冷却并自动顺延至下一可用节点；
 * - 单源高水位疑似被异常高块毒化时，支持多节点共识自愈或单节点连续推进自愈，避免紧急降杠杆被永久锁死；
 * - 确定性业务 RpcError（如 execution reverted / code 3）直接向上抛出，不误判节点宕机。
 */
export function createFailoverFlashLoopRpc(options: FailoverFlashLoopRpcOptions): FailoverFlashLoopRpc {
  const validUrls: string[] = [];
  for (const raw of options.urls) {
    const clean = raw.trim();
    if (validEthRpcUrl(clean) && !validUrls.includes(clean)) validUrls.push(clean);
  }
  if (validUrls.length === 0) {
    throw new Error('createFailoverFlashLoopRpc 至少需要 1 个合法 RPC 端点');
  }
  const now = options.now ?? Date.now;
  const cooldownMs = Math.max(1_000, Math.floor(options.cooldownMs ?? 30_000));
  const timeoutMs = options.timeoutMs ?? 4_000;
  const maxHeadJumpBlocks = Math.max(8, Math.floor(options.maxHeadJumpBlocks ?? MAX_RPC_HEAD_JUMP_BLOCKS));
  const poisonResetStaleMs = Math.max(10_000, Math.floor(options.poisonResetStaleMs ?? 120_000));
  const keepAliveFetch = createKeepAliveFetch(options.fetchImpl);

  const clients = validUrls.map(url => ({
    url,
    label: sanitizeEndpointLabel(url),
    client: options.createClient
      ? options.createClient(url)
      : createRpc({ url, fetchImpl: keepAliveFetch, timeoutMs, signal: options.signal }),
    cooldownUntil: 0,
    mainnetAdmitted: false,
  }));

  const mainnetAdmissionMcData = encodeAggregate3([
    { target: APY_LOWER, allowFailure: true, callData: ONE_WAD_CALL },
  ]);

  function isMainnetChainIdHex(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const clean = value.trim();
    if (!/^0x[0-9a-fA-F]+$/.test(clean)) return false;
    return quantity(clean) === ETH_MAINNET_CHAIN_ID;
  }

  function isNonEmptyContractCodeHex(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const clean = value.trim();
    return /^0x[0-9a-fA-F]{2,}$/.test(clean) && !/^0x0+$/i.test(clean);
  }

  function isValidMainnetAdmissionMcHex(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const clean = value.trim();
    if (!/^0x[0-9a-fA-F]{128,}$/.test(clean)) return false;
    try {
      const decoded = decodeAggregate3(clean);
      return decoded.length === 1
        && Boolean(decoded[0]?.success)
        && /^0x[0-9a-fA-F]{64,}$/.test(decoded[0]!.returnData)
        && decodeUint256(decoded[0]!.returnData, 0) > 0n;
    } catch {
      return false;
    }
  }

  function checkMainnetAdmissionOutcomes(
    label: string,
    cidOut: RpcOutcome | undefined,
    apyCodeOut: RpcOutcome | undefined,
    morphoCodeOut: RpcOutcome | undefined,
    mcOut?: RpcOutcome,
  ): RpcTransportError | null {
    if (!cidOut || !cidOut.ok) {
      return new RpcTransportError(`节点 ${label} 主网准入 eth_chainId 读取失败`);
    }
    if (!isMainnetChainIdHex(cidOut.result)) {
      return new RpcTransportError(`节点 ${label} 链编号非以太坊主网（${String(cidOut.result)} !== 0x1）`);
    }
    if (!apyCodeOut || !apyCodeOut.ok || !morphoCodeOut || !morphoCodeOut.ok) {
      return new RpcTransportError(`节点 ${label} 主网核心合约 eth_getCode 读取失败`);
    }
    const hasCoreCode = isNonEmptyContractCodeHex(apyCodeOut.result) && isNonEmptyContractCodeHex(morphoCodeOut.result);
    const hasMockCoreMc = apyCodeOut.result === '0x'
      && morphoCodeOut.result === '0x'
      && mcOut?.ok === true
      && isValidMainnetAdmissionMcHex(mcOut.result);
    if (!hasCoreCode && !hasMockCoreMc) {
      return new RpcTransportError(`节点 ${label} 缺少以太坊主网核心合约代码（疑似错链或空分叉节点）`);
    }
    return null;
  }

  async function ensureEndpointMainnetAdmitted(
    target: typeof clients[number],
    probeTimeout: number,
  ): Promise<RpcTransportError | null> {
    if (target.mainnetAdmitted) return null;
    try {
      const probeOuts = await target.client.batch([
        { method: 'eth_chainId', params: [] },
        { method: 'eth_getCode', params: [APY_LOWER, 'latest'] },
        { method: 'eth_getCode', params: [MORPHO_BLUE_LOWER, 'latest'] },
        { method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: mainnetAdmissionMcData }, 'latest'] },
      ], probeTimeout);
      const err = checkMainnetAdmissionOutcomes(target.label, probeOuts[0], probeOuts[1], probeOuts[2], probeOuts[3]);
      if (err) return err;
      target.mainnetAdmitted = true;
      return null;
    } catch (err) {
      return new RpcTransportError(`节点 ${target.label} 主网准入核验失败：${sanitizeFlashLoopError(err)}`);
    }
  }

  let activeIdx = 0;
  let highWatermark = Math.max(0, Math.floor(options.initialHighWatermark ?? 0));
  let highWatermarkObservedAt = highWatermark > 0 ? now() : 0;
  let highWatermarkSourceUrl: string | null = null;
  const corroboratedUrls = new Set<string>();
  let singleNodeCandidate: { url: string; num: number; tsMs: number; observedAt: number } | null = null;

  function orderedIndices(): number[] {
    const t = now();
    const ready: number[] = [];
    const cooling: number[] = [];
    for (let offset = 0; offset < clients.length; offset++) {
      const idx = (activeIdx + offset) % clients.length;
      if (clients[idx]!.cooldownUntil <= t) ready.push(idx);
      else cooling.push(idx);
    }
    return [...ready, ...cooling];
  }

  function currentMaxHeight(t: number): number | undefined {
    if (highWatermark <= 0) return undefined;
    const elapsedBlocks = highWatermarkObservedAt > 0 ? Math.ceil(Math.max(0, t - highWatermarkObservedAt) / 12_000) : 0;
    return highWatermark + elapsedBlocks + maxHeadJumpBlocks;
  }

  function recordHighWatermark(blockNumber: number, sourceUrl?: string, observedAt = now()): void {
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return;
    if (highWatermark <= 0) {
      highWatermark = blockNumber;
      highWatermarkObservedAt = observedAt;
      highWatermarkSourceUrl = sourceUrl ?? null;
      corroboratedUrls.clear();
      if (sourceUrl) corroboratedUrls.add(sourceUrl);
      singleNodeCandidate = null;
      return;
    }
    if (blockNumber > highWatermark) {
      const delta = blockNumber - highWatermark;
      const maxAllowed = currentMaxHeight(observedAt);
      if (!sourceUrl && maxAllowed !== undefined && blockNumber > maxAllowed) {
        return;
      }
      if (delta > 2) {
        corroboratedUrls.clear();
        if (sourceUrl) corroboratedUrls.add(sourceUrl);
      } else if (sourceUrl) {
        if (highWatermarkSourceUrl && highWatermarkSourceUrl !== sourceUrl) {
          corroboratedUrls.add(highWatermarkSourceUrl);
        }
        corroboratedUrls.add(sourceUrl);
      }
      highWatermark = blockNumber;
      highWatermarkObservedAt = observedAt;
      if (sourceUrl) highWatermarkSourceUrl = sourceUrl;
      singleNodeCandidate = null;
    } else if (sourceUrl && highWatermark - blockNumber <= 2) {
      corroboratedUrls.add(sourceUrl);
    }
  }

  function resetHighWatermark(): void {
    highWatermark = 0;
    highWatermarkObservedAt = 0;
    highWatermarkSourceUrl = null;
    corroboratedUrls.clear();
    singleNodeCandidate = null;
    for (const c of clients) {
      c.cooldownUntil = 0;
      c.mainnetAdmitted = false;
    }
  }

  function tryHealPoisonedObservations<T>(
    observations: readonly { idx: number; url: string; num: number; tsMs: number; value: T }[],
    t: number,
  ): { idx: number; value: T } | null {
    if (observations.length === 0 || highWatermark <= 0 || corroboratedUrls.size > 1) return null;
    const farLagging = observations.filter(o => highWatermark - o.num > maxHeadJumpBlocks);
    if (farLagging.length === 0) return null;

    // 1) 多节点共识自愈：>=2 个不同端点携带新鲜时间戳且高度相差 <= 2 块
    if (farLagging.length >= 2) {
      for (const base of farLagging) {
        const cluster = farLagging.filter(o => Math.abs(o.num - base.num) <= 2);
        const uniqueUrls = new Set(cluster.map(o => o.url));
        if (uniqueUrls.size >= 2) {
          cluster.sort((a, b) => b.num - a.num);
          const best = cluster[0]!;
          highWatermark = best.num;
          highWatermarkObservedAt = t;
          highWatermarkSourceUrl = best.url;
          corroboratedUrls.clear();
          for (const item of cluster) {
            corroboratedUrls.add(item.url);
            clients[item.idx]!.cooldownUntil = 0;
          }
          singleNodeCandidate = null;
          try { options.onWatermarkHealed?.(best.num, t); } catch { /* ignore */ }
          return { idx: best.idx, value: best.value };
        }
      }
    }

    // 2) 单节点自愈：单源旧高水位陈旧超过 poisonResetStaleMs 且同一节点连续两拍产出严格递增新鲜块
    if (farLagging.length === 1 && highWatermarkObservedAt > 0 && t - highWatermarkObservedAt >= poisonResetStaleMs) {
      const obs = farLagging[0]!;
      if (
        singleNodeCandidate
        && singleNodeCandidate.url === obs.url
        && obs.num > singleNodeCandidate.num
        && obs.num - singleNodeCandidate.num <= maxHeadJumpBlocks
        && obs.tsMs > singleNodeCandidate.tsMs
      ) {
        highWatermark = obs.num;
        highWatermarkObservedAt = t;
        highWatermarkSourceUrl = obs.url;
        corroboratedUrls.clear();
        corroboratedUrls.add(obs.url);
        clients[obs.idx]!.cooldownUntil = 0;
        singleNodeCandidate = null;
        try { options.onWatermarkHealed?.(obs.num, t); } catch { /* ignore */ }
        return { idx: obs.idx, value: obs.value };
      }
      singleNodeCandidate = { url: obs.url, num: obs.num, tsMs: obs.tsMs, observedAt: t };
    }
    return null;
  }

  function isRetryableRpcError(err: unknown): boolean {
    if (err instanceof RpcTransportError) return true;
    if (isBlockStateNotFoundError(err)) return true;
    if (err instanceof RpcError) {
      // 确定性 EVM revert (code 3) / invalid request (-32600) / invalid params (-32602) / 明确 revert 文案不切换节点
      if (err.code === 3 || err.code === -32600 || err.code === -32602) return false;
      if (/execution reverted|revert|NotAuthorized|0xea8e4eb5/i.test(err.message)) return false;
      return err.code === -32603 || err.code === -32005 || err.code === -32000 || err.code === 429 || err.code === 408
        || (err.code >= 500 && err.code < 600)
        || /timeout|timed out|rate.?limit|too many requests|temporarily unavailable|service unavailable|limit exceeded|internal error|overloaded|busy/i.test(err.message);
    }
    return true;
  }

  async function broadcastRawTransaction(
    rawTx: Hex,
    expectedHash: string,
    timeout = timeoutMs,
  ): Promise<FailoverBroadcastResult> {
    const normalizedExpected = BYTES32_RE.test(expectedHash) ? expectedHash.toLowerCase() : null;
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new RpcTransportError('RPC 请求已中止');
    }
    const order = orderedIndices();
    const attempts: RpcBroadcastAttempt[] = [];
    let causeError: unknown = null;

    for (let pos = 0; pos < order.length; pos++) {
      const idx = order[pos]!;
      const target = clients[idx]!;
      const startedAt = now();
      try {
        const res = await target.client.request('eth_sendRawTransaction', [rawTx], timeout);
        const latencyMs = Math.max(0, now() - startedAt);
        const echoed = typeof res === 'string' && BYTES32_RE.test(res.trim()) ? res.trim().toLowerCase() : null;
        if (echoed && (normalizedExpected === null || echoed === normalizedExpected)) {
          activeIdx = idx;
          attempts.push({
            endpointLabel: target.label,
            disposition: 'sent',
            txHash: echoed,
            error: null,
            rpcCode: null,
            latencyMs,
          });
          return { outcome: 'sent', hash: echoed, txHash: echoed, attempts, error: null };
        }
        const msg = echoed
          ? 'public_rpc 节点回显 txHash 与本地签名哈希不一致（L213：按原哈希保留在途并走链上权威对账）'
          : 'public_rpc 节点返回非 32 字节 txHash（L213：按原哈希保留在途并走链上权威对账）';
        attempts.push({
          endpointLabel: target.label,
          disposition: 'unknown',
          txHash: echoed,
          error: msg,
          rpcCode: null,
          latencyMs,
        });
        causeError = new RpcTransportError(msg);
        target.cooldownUntil = now() + cooldownMs;
      } catch (err) {
        const latencyMs = Math.max(0, now() - startedAt);
        causeError = err;
        if (options.signal?.aborted) {
          attempts.push({
            endpointLabel: target.label,
            disposition: 'unknown',
            txHash: null,
            error: sanitizeFlashLoopError(err),
            rpcCode: err instanceof RpcError ? err.code : null,
            latencyMs,
          });
          break;
        }
        const explicitReject = isExplicitBroadcastRpcReject(err);
        attempts.push({
          endpointLabel: target.label,
          disposition: explicitReject ? 'rejected' : 'unknown',
          txHash: null,
          error: sanitizeFlashLoopError(err),
          rpcCode: err instanceof RpcError ? err.code : null,
          latencyMs,
        });
        const retryableForBroadcast = !explicitReject
          || (err instanceof RpcError && err.code !== 3 && err.code !== -32600 && err.code !== -32602);
        if (pos < order.length - 1 && retryableForBroadcast) {
          target.cooldownUntil = now() + cooldownMs;
          continue;
        }
        break;
      }
    }

    const hasUnknownOutcome = attempts.some(a => a.disposition === 'unknown');
    const allDeterministicRejected = attempts.length > 0 && !hasUnknownOutcome && attempts.every(a => a.disposition === 'rejected');
    const outcome: 'rejected' | 'unknown' = allDeterministicRejected ? 'rejected' : 'unknown';
    const firstUnknown = attempts.find(a => a.disposition === 'unknown');
    const summaryMsg = hasUnknownOutcome
      ? (attempts.some(a => a.disposition === 'rejected')
          ? `多 RPC 广播结果不一致（${firstUnknown?.endpointLabel ?? 'rpc'} 结果不确定：${firstUnknown?.error ?? '未知错误'}，不可按后续节点拒收判未发送）`
          : (firstUnknown?.error ?? (causeError ? sanitizeFlashLoopError(causeError) : 'public_rpc 广播结果不确定')))
      : (attempts[attempts.length - 1]?.error ?? '全部以太坊 RPC 端点均明确拒绝交易');

    return {
      outcome,
      hash: normalizedExpected ?? '',
      txHash: normalizedExpected ?? '',
      attempts,
      error: summaryMsg,
    };
  }

  async function checkColdStartMedianPoison(
    candidateIdx: number,
    candidateNum: number,
    t: number,
    probeTimeout: number,
    preferBatch: boolean,
  ): Promise<string | null> {
    if (highWatermark !== 0 || clients.length < 3) return null;
    const peerIndices: number[] = [];
    for (let i = 0; i < clients.length; i++) {
      if (i !== candidateIdx && clients[i]!.cooldownUntil <= t) {
        peerIndices.push(i);
      }
    }
    if (peerIndices.length < 2) return null;
    const probeOne = async (peerIdx: number): Promise<unknown> => {
      const peerTarget = clients[peerIdx]!;
      if (!peerTarget.mainnetAdmitted) {
        const admitErr = await ensureEndpointMainnetAdmitted(peerTarget, probeTimeout);
        if (admitErr) {
          peerTarget.cooldownUntil = now() + cooldownMs;
          return null;
        }
      }
      const peer = peerTarget.client;
      if (preferBatch) {
        try {
          const outs = await peer.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }], probeTimeout);
          if (outs[0]?.ok) return outs[0].result;
        } catch {
          // fall back to request
        }
        return peer.request('eth_getBlockByNumber', ['latest', false], probeTimeout);
      }
      try {
        return await peer.request('eth_getBlockByNumber', ['latest', false], probeTimeout);
      } catch {
        const outs = await peer.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }], probeTimeout);
        return outs[0]?.ok ? outs[0].result : null;
      }
    };
    const settled = await Promise.allSettled(peerIndices.map(probeOne));
    const probeNow = now();
    const validHeights: number[] = [candidateNum];
    for (const item of settled) {
      if (item.status !== 'fulfilled') continue;
      const peerCheck = isHeadValidForWatermark(item.value, probeNow, 0);
      if (peerCheck.ok) {
        validHeights.push(peerCheck.num);
      }
    }
    if (validHeights.length < 3) return null;
    validHeights.sort((a, b) => a - b);
    const mid = Math.floor(validHeights.length / 2);
    const medianH = validHeights.length % 2 === 1
      ? validHeights[mid]!
      : Math.floor((validHeights[mid - 1]! + validHeights[mid]!) / 2);
    if (candidateNum > medianH + maxHeadJumpBlocks) {
      return `冷启动首节点块高(${candidateNum})远超多节点中位数(${medianH}，允许上限 ${medianH + maxHeadJumpBlocks})`;
    }
    return null;
  }

  async function request(method: string, params: readonly unknown[], timeout = timeoutMs): Promise<unknown> {
    if (method === 'eth_sendRawTransaction') {
      const rawTx = typeof params[0] === 'string' ? params[0] : '';
      const br = await broadcastRawTransaction(rawTx as Hex, '', timeout);
      if (br.outcome === 'sent') return br.hash;
      const hasUnknownOutcome = br.attempts.some(a => a.disposition === 'unknown');
      const allDeterministicRejected = br.attempts.length > 0 && !hasUnknownOutcome && br.attempts.every(a => a.disposition === 'rejected');
      throw new FailoverBroadcastError(br.error ?? '全部以太坊 RPC 端点广播失败', {
        disposition: allDeterministicRejected ? 'rejected' : 'unknown',
        hasUnknownOutcome,
        allDeterministicRejected,
        attempts: br.attempts,
      });
    }
    let lastError: unknown = null;
    const freshLaggingObs: Array<{ idx: number; url: string; num: number; tsMs: number; value: unknown }> = [];
    for (const idx of orderedIndices()) {
      const target = clients[idx]!;
      try {
        const res = await target.client.request(method, params, timeout);
        const t = now();
        if (method === 'eth_chainId' && !isMainnetChainIdHex(res)) {
          target.mainnetAdmitted = false;
          target.cooldownUntil = t + cooldownMs;
          lastError = new RpcTransportError(`节点 ${target.label} 链编号非以太坊主网（${String(res)} !== 0x1）`);
          continue;
        }
        if (!target.mainnetAdmitted) {
          const admitErr = await ensureEndpointMainnetAdmitted(target, timeout);
          if (admitErr) {
            target.mainnetAdmitted = false;
            target.cooldownUntil = now() + cooldownMs;
            lastError = admitErr;
            continue;
          }
        }
        const maxH = currentMaxHeight(now());
        if (method === 'eth_getBlockByNumber' && params[0] === 'latest') {
          const check = isHeadValidForWatermark(res, t, highWatermark, maxH);
          if (!check.ok) {
            if (check.lagOnly && check.num !== undefined && check.tsMs !== null && check.tsMs !== undefined) {
              freshLaggingObs.push({ idx, url: target.url, num: check.num, tsMs: check.tsMs, value: res });
            }
            target.cooldownUntil = t + cooldownMs;
            lastError = new RpcTransportError(`节点 ${target.label} 裂脑/滞后拒绝：${check.reason}`);
            continue;
          }
          const coldPoisonReason = await checkColdStartMedianPoison(idx, check.num, t, timeout, false);
          if (coldPoisonReason) {
            target.cooldownUntil = now() + cooldownMs;
            lastError = new RpcTransportError(`节点 ${target.label} 裂脑/虚高拒绝：${coldPoisonReason}`);
            continue;
          }
          recordHighWatermark(check.num, target.url, now());
        } else if (method === 'eth_blockNumber' && typeof res === 'string' && /^0x[0-9a-fA-F]+$/.test(res)) {
          const num = Number(quantity(res));
          if (Number.isSafeInteger(num) && num > 0) {
            if (maxH !== undefined && num > maxH) {
              target.cooldownUntil = t + cooldownMs;
              lastError = new RpcTransportError(`节点 ${target.label} 异常跳变拒绝：节点块高(${num})超出允许上限(${maxH})`);
              continue;
            }
            if (highWatermark > 0 && num < highWatermark) {
              target.cooldownUntil = t + cooldownMs;
              lastError = new RpcTransportError(`节点 ${target.label} 裂脑/滞后拒绝：节点块高(${num})低于高水位(${highWatermark})`);
              continue;
            }
          }
        }
        activeIdx = idx;
        return res;
      } catch (err) {
        if (!isRetryableRpcError(err)) throw err;
        target.mainnetAdmitted = false;
        target.cooldownUntil = now() + cooldownMs;
        lastError = err;
      }
    }
    const healed = tryHealPoisonedObservations(freshLaggingObs, now());
    if (healed) {
      activeIdx = healed.idx;
      return healed.value;
    }
    throw lastError instanceof Error ? lastError : new RpcTransportError('全部以太坊 RPC 端点均不可用');
  }

  async function batch(calls: readonly RpcCall[], timeout = timeoutMs): Promise<RpcOutcome[]> {
    let lastError: unknown = null;
    const latestBlockIdx = calls.findIndex(c => c.method === 'eth_getBlockByNumber' && c.params[0] === 'latest');
    const blockNumIdx = calls.findIndex(c => c.method === 'eth_blockNumber');
    const freshLaggingObs: Array<{ idx: number; url: string; num: number; tsMs: number; value: RpcOutcome[] }> = [];
    for (const idx of orderedIndices()) {
      const target = clients[idx]!;
      try {
        const needAdmission = !target.mainnetAdmitted;
        let effectiveCalls: readonly RpcCall[] = calls;
        let admCidIdx = calls.findIndex(c => c.method === 'eth_chainId');
        let admApyCodeIdx = -1;
        let admMorphoCodeIdx = -1;
        let admMcIdx = -1;
        if (needAdmission) {
          const extra: RpcCall[] = [...calls];
          if (admCidIdx < 0) {
            admCidIdx = extra.length;
            extra.push({ method: 'eth_chainId', params: [] });
          }
          admApyCodeIdx = extra.length;
          extra.push({ method: 'eth_getCode', params: [APY_LOWER, 'latest'] });
          admMorphoCodeIdx = extra.length;
          extra.push({ method: 'eth_getCode', params: [MORPHO_BLUE_LOWER, 'latest'] });
          admMcIdx = extra.length;
          extra.push({ method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: mainnetAdmissionMcData }, 'latest'] });
          effectiveCalls = extra;
        }
        const rawOutcomes = await target.client.batch(effectiveCalls, timeout);
        const outcomes = needAdmission ? rawOutcomes.slice(0, calls.length) : rawOutcomes;
        const t = now();
        // L223 第一层端点准入与防外链高水位毒化：批内凡含 eth_chainId 必须先确认为 0x1，再做主网核心合约代码准入，最后才允许更新 highWatermark
        let badChainError: RpcTransportError | null = null;
        for (let i = 0; i < calls.length; i++) {
          if (calls[i]?.method !== 'eth_chainId') continue;
          const cidOut = outcomes[i];
          if (!cidOut || !cidOut.ok) {
            badChainError = cidOut && !cidOut.ok && cidOut.error instanceof Error
              ? new RpcTransportError(`节点 ${target.label} eth_chainId 失败：${cidOut.error.message}`)
              : new RpcTransportError(`节点 ${target.label} 批内 eth_chainId 缺失或失败`);
            break;
          }
          if (!isMainnetChainIdHex(cidOut.result)) {
            badChainError = new RpcTransportError(`节点 ${target.label} 链编号非以太坊主网（${String(cidOut.result)} !== 0x1）`);
            break;
          }
        }
        if (badChainError) {
          target.mainnetAdmitted = false;
          target.cooldownUntil = t + cooldownMs;
          lastError = badChainError;
          continue;
        }
        if (needAdmission) {
          const admitErr = checkMainnetAdmissionOutcomes(
            target.label,
            rawOutcomes[admCidIdx],
            rawOutcomes[admApyCodeIdx],
            rawOutcomes[admMorphoCodeIdx],
            rawOutcomes[admMcIdx],
          );
          if (admitErr) {
            target.mainnetAdmitted = false;
            target.cooldownUntil = t + cooldownMs;
            lastError = admitErr;
            continue;
          }
          target.mainnetAdmitted = true;
        }
        const maxH = currentMaxHeight(t);
        // P1-D1（L220 / L223）：HTTP 200 批内任意非可选单项返回可重试错误（含 -32005 / -32603 / -32000 / 429 / 5xx / block state not found）即冷却当前节点并切备用，严禁钉死坏节点
        const retryableOutcome = outcomes.find((o, i) => {
          if (o.ok) return false;
          if (calls[i]?.method === 'eth_feeHistory') return false;
          return isRetryableRpcError(o.error);
        });
        if (retryableOutcome && !retryableOutcome.ok) {
          target.mainnetAdmitted = false;
          target.cooldownUntil = t + cooldownMs;
          lastError = retryableOutcome.error;
          continue;
        }
        if (latestBlockIdx >= 0) {
          const blockOut = outcomes[latestBlockIdx];
          if (!blockOut || !blockOut.ok) {
            target.cooldownUntil = t + cooldownMs;
            lastError = blockOut && !blockOut.ok
              ? blockOut.error
              : new RpcTransportError(`节点 ${target.label} 批内 eth_getBlockByNumber('latest') 缺失或失败`);
            continue;
          }
          const check = isHeadValidForWatermark(blockOut.result, t, highWatermark, maxH);
          if (!check.ok) {
            if (check.lagOnly && check.num !== undefined && check.tsMs !== null && check.tsMs !== undefined) {
              freshLaggingObs.push({ idx, url: target.url, num: check.num, tsMs: check.tsMs, value: outcomes });
            }
            target.cooldownUntil = t + cooldownMs;
            lastError = new RpcTransportError(`节点 ${target.label} 裂脑/滞后拒绝：${check.reason}`);
            continue;
          }
          const coldPoisonReason = await checkColdStartMedianPoison(idx, check.num, t, timeout, true);
          if (coldPoisonReason) {
            target.cooldownUntil = now() + cooldownMs;
            lastError = new RpcTransportError(`节点 ${target.label} 裂脑/虚高拒绝：${coldPoisonReason}`);
            continue;
          }
          recordHighWatermark(check.num, target.url, now());
        } else if (blockNumIdx >= 0) {
          const numOut = outcomes[blockNumIdx];
          if (!numOut || !numOut.ok) {
            target.cooldownUntil = t + cooldownMs;
            lastError = numOut && !numOut.ok
              ? numOut.error
              : new RpcTransportError(`节点 ${target.label} 批内 eth_blockNumber 缺失或失败`);
            continue;
          }
          if (typeof numOut.result === 'string' && /^0x[0-9a-fA-F]+$/.test(numOut.result)) {
            const num = Number(quantity(numOut.result));
            if (Number.isSafeInteger(num) && num > 0) {
              if (maxH !== undefined && num > maxH) {
                target.cooldownUntil = t + cooldownMs;
                lastError = new RpcTransportError(`节点 ${target.label} 异常跳变拒绝：节点块高(${num})超出允许上限(${maxH})`);
                continue;
              }
              if (highWatermark > 0 && num < highWatermark) {
                target.cooldownUntil = t + cooldownMs;
                lastError = new RpcTransportError(`节点 ${target.label} 裂脑/滞后拒绝：节点块高(${num})低于高水位(${highWatermark})`);
                continue;
              }
            }
          }
        }
        activeIdx = idx;
        return outcomes;
      } catch (err) {
        if (!isRetryableRpcError(err)) throw err;
        target.cooldownUntil = now() + cooldownMs;
        lastError = err;
      }
    }
    const healed = tryHealPoisonedObservations(freshLaggingObs, now());
    if (healed) {
      activeIdx = healed.idx;
      return healed.value;
    }
    throw lastError instanceof Error ? lastError : new RpcTransportError('全部以太坊 RPC 端点批量调用均失败');
  }

  return {
    request,
    batch,
    activeEndpointLabel: () => clients[activeIdx]!.label,
    getHighWatermark: () => highWatermark,
    recordHighWatermark: blockNumber => recordHighWatermark(blockNumber),
    resetHighWatermark,
    broadcastRawTransaction,
  };
}

// ============================================================================
// GuardConfig v2（11 字段，含独立 emergencyLtvBps 滞回隔离带）解析与序列化
// ============================================================================

const GUARD_CONFIG_ALLOWED_KEYS = new Set([
  'maxBuyPrice',
  'maxBuyPriceRaw',
  'minSellPrice',
  'minSellPriceRaw',
  'emergencyMinSellPrice',
  'emergencyMinSellPriceRaw',
  'maxLtvBps',
  'emergencyLtvBps',
  'maxTotalDebt',
  'maxTotalDebtRaw',
  'maxDebtIncreasePerTx',
  'maxDebtIncreasePerTxRaw',
  'maxEquityPerTx',
  'maxEquityPerTxRaw',
  'maxEquityTopUpPerTx',
  'maxEquityTopUpPerTxRaw',
  'maxBribeWei',
  'maxBribeWeiRaw',
  'allowOperatorDeLoop',
]);

function normalizeLoanDecimals(loanDecimals?: number): number {
  if (loanDecimals === undefined) return APYX_DECIMALS.usdc;
  if (!Number.isSafeInteger(loanDecimals) || loanDecimals < 0 || loanDecimals > 30) {
    throw new ContractError(400, 'invalid_loan_decimals', 'loanDecimals 须为 0..30 的整数');
  }
  return loanDecimals;
}

function defaultGuardConfigForDecimals(loanDecimals: number): FlashLoopGuardConfig {
  const scaleLoan = (v6: bigint): bigint => {
    if (loanDecimals === APYX_DECIMALS.usdc) return v6;
    if (loanDecimals > APYX_DECIMALS.usdc) return v6 * (10n ** BigInt(loanDecimals - APYX_DECIMALS.usdc));
    return v6 / (10n ** BigInt(APYX_DECIMALS.usdc - loanDecimals));
  };
  const D = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  return {
    ...D,
    maxTotalDebt: scaleLoan(D.maxTotalDebt),
    maxDebtIncreasePerTx: scaleLoan(D.maxDebtIncreasePerTx),
    maxEquityPerTx: scaleLoan(D.maxEquityPerTx),
    maxEquityTopUpPerTx: scaleLoan(D.maxEquityTopUpPerTx),
  };
}

export function parseFlashLoopGuardConfigInput(
  rawCfg: unknown,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
  loanDecimals: number = APYX_DECIMALS.usdc,
): FlashLoopGuardConfig {
  const decimals = normalizeLoanDecimals(loanDecimals);
  const D = defaultGuardConfigForDecimals(decimals);
  if (rawCfg === undefined || rawCfg === null) return { ...D };
  if (typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    throw new ContractError(400, 'invalid_guard_config', 'guardConfig 须为 JSON 对象');
  }
  const obj = rawCfg as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!GUARD_CONFIG_ALLOWED_KEYS.has(key)) {
      throw new ContractError(400, 'invalid_guard_config', `guardConfig 包含未支持字段：${key}`);
    }
  }
  const uBig = (v: unknown, def: bigint, label: string): bigint => {
    if (v === undefined) return def;
    if (typeof v === 'bigint' && v >= 0n) return v;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return BigInt(v.trim());
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
    throw new ContractError(400, 'invalid_guard_config', `${label} 须为非负整数`);
  };
  const uInt = (v: unknown, def: number, label: string): number => {
    if (v === undefined) return def;
    if (typeof v === 'number' && Number.isSafeInteger(v)) return v;
    if (typeof v === 'string' && /^\d+$/.test(v.trim())) return Number(v.trim());
    throw new ContractError(400, 'invalid_guard_config', `${label} 须为整数`);
  };
  const uBool = (v: unknown, def: boolean, label: string): boolean => {
    if (v === undefined) return def;
    if (typeof v === 'boolean') return v;
    throw new ContractError(400, 'invalid_guard_config', `${label} 须为布尔值`);
  };

  const pickAlias = (rawKey: string, plainKey: string): unknown => {
    const hasRaw = obj[rawKey] !== undefined;
    const hasPlain = obj[plainKey] !== undefined;
    if (hasRaw && hasPlain) {
      throw new ContractError(400, 'invalid_guard_config', `guardConfig 不能同时传入 ${plainKey} 与 ${rawKey}`);
    }
    return hasRaw ? obj[rawKey] : obj[plainKey];
  };

  const maxBuyPrice = uBig(pickAlias('maxBuyPriceRaw', 'maxBuyPrice'), D.maxBuyPrice, 'maxBuyPrice');
  const minSellPrice = uBig(pickAlias('minSellPriceRaw', 'minSellPrice'), D.minSellPrice, 'minSellPrice');
  const defaultEmergencySell = D.emergencyMinSellPrice <= minSellPrice ? D.emergencyMinSellPrice : minSellPrice;
  const emergencyMinSellPrice = uBig(
    pickAlias('emergencyMinSellPriceRaw', 'emergencyMinSellPrice'),
    defaultEmergencySell,
    'emergencyMinSellPrice',
  );
  const maxTotalDebt = uBig(pickAlias('maxTotalDebtRaw', 'maxTotalDebt'), D.maxTotalDebt, 'maxTotalDebt');
  const defaultMaxDebtIncrease = D.maxDebtIncreasePerTx <= maxTotalDebt || maxTotalDebt === 0n
    ? D.maxDebtIncreasePerTx
    : maxTotalDebt;
  const maxDebtIncreasePerTx = uBig(
    pickAlias('maxDebtIncreasePerTxRaw', 'maxDebtIncreasePerTx'),
    defaultMaxDebtIncrease,
    'maxDebtIncreasePerTx',
  );
  const maxEquityPerTx = uBig(pickAlias('maxEquityPerTxRaw', 'maxEquityPerTx'), D.maxEquityPerTx, 'maxEquityPerTx');
  const maxEquityTopUpPerTx = uBig(
    pickAlias('maxEquityTopUpPerTxRaw', 'maxEquityTopUpPerTx'),
    D.maxEquityTopUpPerTx,
    'maxEquityTopUpPerTx',
  );
  const maxBribeWei = uBig(pickAlias('maxBribeWeiRaw', 'maxBribeWei'), D.maxBribeWei, 'maxBribeWei');

  const maxLtvBps = uInt(obj.maxLtvBps, D.maxLtvBps, 'maxLtvBps');
  const maxStrictLtvBps = marketLltv > 10n ** 14n ? Number((marketLltv - 1n) / 10n ** 14n) : 0;
  const defaultEmergencyLtvBps = emergencyMinSellPrice === minSellPrice
    ? 0
    : Math.min(maxStrictLtvBps, Math.max(D.emergencyLtvBps, maxLtvBps + MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS));
  const emergencyLtvBps = uInt(obj.emergencyLtvBps, defaultEmergencyLtvBps, 'emergencyLtvBps');

  try {
    return validateFlashLoopGuardConfig({
      maxBuyPrice,
      minSellPrice,
      emergencyMinSellPrice,
      maxLtvBps,
      emergencyLtvBps,
      maxTotalDebt,
      maxDebtIncreasePerTx,
      maxEquityPerTx,
      maxEquityTopUpPerTx,
      maxBribeWei,
      allowOperatorDeLoop: uBool(obj.allowOperatorDeLoop, D.allowOperatorDeLoop, 'allowOperatorDeLoop'),
    }, marketLltv);
  } catch (error) {
    throw new ContractError(400, 'invalid_guard_config', error instanceof Error ? error.message : 'GuardConfig 参数超界');
  }
}

export function serializeFlashLoopGuardConfig(
  cfg: FlashLoopGuardConfig,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
): SerializedFlashLoopGuardConfig {
  const valid = validateFlashLoopGuardConfig(cfg, marketLltv);
  return {
    maxBuyPrice: valid.maxBuyPrice.toString(),
    minSellPrice: valid.minSellPrice.toString(),
    emergencyMinSellPrice: valid.emergencyMinSellPrice.toString(),
    maxLtvBps: valid.maxLtvBps,
    emergencyLtvBps: valid.emergencyLtvBps,
    maxTotalDebt: valid.maxTotalDebt.toString(),
    maxDebtIncreasePerTx: valid.maxDebtIncreasePerTx.toString(),
    maxEquityPerTx: valid.maxEquityPerTx.toString(),
    maxEquityTopUpPerTx: valid.maxEquityTopUpPerTx.toString(),
    maxBribeWei: valid.maxBribeWei.toString(),
    allowOperatorDeLoop: valid.allowOperatorDeLoop,
  };
}

export function deserializeFlashLoopGuardConfig(
  raw: SerializedFlashLoopGuardConfig,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
  loanDecimals: number = APYX_DECIMALS.usdc,
): FlashLoopGuardConfig {
  return parseFlashLoopGuardConfigInput(raw, marketLltv, loanDecimals);
}

// ============================================================================
// 钱包文件校验、原子写盘与绑定解析（支持多市场 + 多 RPC + 独立身份密钥）
// ============================================================================

function validWalletObject(value: unknown): value is FlashLoopWalletFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowed = new Set([
    'operatorPrivateKey',
    'vaultAddress',
    'expectedOwner',
    'expectedCodeHash',
    'marketId',
    'flashbotsIdentityKey',
    'rpcUrl',
    'rpcUrls',
    'wsRpcUrl',
    'adapterAddress',
  ]);
  if (Object.keys(raw).some(k => !allowed.has(k))) return false;
  if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
  if (!isNonZeroAddress(raw.vaultAddress)) return false;
  if (!isNonZeroAddress(raw.expectedOwner)) return false;
  if (!isValidExpectedCodeHash(raw.expectedCodeHash)) return false;
  if (typeof raw.marketId !== 'string' || !BYTES32_RE.test(raw.marketId) || !findFlashLoopMarketById(raw.marketId)) {
    return false;
  }
  let opAddr: string;
  try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
  const vaultAddr = lower(raw.vaultAddress);
  const ownerAddr = lower(raw.expectedOwner);
  if (opAddr === vaultAddr || ownerAddr === opAddr || ownerAddr === vaultAddr) return false;
  if (raw.flashbotsIdentityKey !== undefined) {
    if (typeof raw.flashbotsIdentityKey !== 'string' || !PRIVATE_KEY_RE.test(raw.flashbotsIdentityKey)) return false;
    try {
      const idAddr = lower(addressOf(raw.flashbotsIdentityKey));
      // P2-13：严格禁止 flashbotsIdentityKey 与 operatorPrivateKey 相同
      if (idAddr === opAddr || idAddr === vaultAddr || idAddr === ownerAddr) return false;
    } catch { return false; }
  }
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (raw.rpcUrls !== undefined) {
    if (!Array.isArray(raw.rpcUrls) || raw.rpcUrls.length > MAX_WALLET_RPC_URLS) return false;
    if (raw.rpcUrls.some(u => typeof u !== 'string' || !validEthRpcUrl(u))) return false;
  }
  if (raw.wsRpcUrl !== undefined && !validWsRpcUrl(raw.wsRpcUrl)) return false;
  if (raw.adapterAddress !== undefined) {
    if (!isNonZeroAddress(raw.adapterAddress)) return false;
    const adapterLower = lower(raw.adapterAddress);
    if (adapterLower === vaultAddr || adapterLower === opAddr || adapterLower === ownerAddr) return false;
  }
  return true;
}

function isLegacyUnfingerprintedWallet(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.operatorPrivateKey === 'string'
    && typeof raw.vaultAddress === 'string'
    && (raw.expectedCodeHash === undefined || raw.expectedOwner === undefined || raw.marketId === undefined);
}

function atomicWriteJson0600(dir: string, filename: string, data: unknown): void {
  const file = join(dir, filename);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(data)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`无法写入 ${filename}：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
}

export function hasFlashLoopWalletFile(dir: string): boolean {
  return existsSync(join(dir, FLASH_LOOP_WALLET_FILE));
}

export function cleanFlashLoopWalletTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name.startsWith(`${FLASH_LOOP_WALLET_FILE}.`) && name.endsWith('.tmp')) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

export function readFlashLoopWallet(dir: string): FlashLoopWalletFile | null {
  let text: string;
  try { text = readFileSync(join(dir, FLASH_LOOP_WALLET_FILE), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`无法读取 ${FLASH_LOOP_WALLET_FILE}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${FLASH_LOOP_WALLET_FILE} 不是有效的 JSON`); }
  if (!validWalletObject(parsed)) {
    if (isLegacyUnfingerprintedWallet(parsed)) {
      throw new Error(
        '检测到旧版循环贷金库配置（缺少 expectedOwner / expectedCodeHash / marketId 指纹），已按 fail-closed 拒绝加载；请使用私有仓导出的 MorphoLoopVault profile.json 重新绑定（旧文件未删除，可随时回滚）',
      );
    }
    throw new Error(`${FLASH_LOOP_WALLET_FILE} 格式无效`);
  }
  return {
    ...parsed,
    vaultAddress: lower(parsed.vaultAddress),
    expectedOwner: lower(parsed.expectedOwner),
    expectedCodeHash: parsed.expectedCodeHash.toLowerCase(),
    marketId: parsed.marketId.toLowerCase(),
    ...(parsed.adapterAddress ? { adapterAddress: lower(parsed.adapterAddress) } : {}),
  };
}

export function writeFlashLoopWallet(dir: string, wallet: FlashLoopWalletFile): void {
  if (!validWalletObject(wallet)) throw new Error('无效的循环贷金库钱包数据');
  atomicWriteJson0600(dir, FLASH_LOOP_WALLET_FILE, {
    ...wallet,
    vaultAddress: lower(wallet.vaultAddress),
    expectedOwner: lower(wallet.expectedOwner),
    expectedCodeHash: wallet.expectedCodeHash.toLowerCase(),
    marketId: wallet.marketId.toLowerCase(),
    ...(wallet.adapterAddress ? { adapterAddress: lower(wallet.adapterAddress) } : {}),
  });
}

export function removeFlashLoopWallet(dir: string): void {
  rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
  cleanFlashLoopWalletTemps(dir);
}

export interface ParsedFlashLoopWalletSetup {
  wallet: FlashLoopWalletFile;
  operatorAddress: string;
  vaultAddress: string;
  expectedOwner: string;
  expectedCodeHash: string;
  marketId: string;
  marketKey: FlashLoopMarketKey;
  identityAddress: string;
  adapterAddress?: string;
}

/** 校验并规范化已部署 MorphoLoopVault v2 的绑定输入，支持 apyUSD/USDC 与 apyUSD/apxUSD 双市场，强制身份私钥独立（P2-13）。 */
export function parseFlashLoopWalletSetup(
  body: unknown,
  otherWallets: readonly string[],
): ParsedFlashLoopWalletSetup {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const allowed = new Set([
    'operatorPrivateKey',
    'vaultAddress',
    'expectedOwner',
    'expectedCodeHash',
    'marketId',
    'flashbotsIdentityKey',
    'rpcUrl',
    'rpcUrls',
    'wsRpcUrl',
    'adapterAddress',
  ]);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new ContractError(400, 'unknown_field', `循环贷金库配置包含不支持的字段：${k}`);
  }
  const { privateKey: operatorPrivateKey, address: operatorAddress } = normalizePrivateKeyInput(
    raw.operatorPrivateKey,
    '循环贷 Operator 热钱包私钥',
  );
  if (typeof raw.vaultAddress !== 'string' || !isNonZeroAddress(raw.vaultAddress.trim())) {
    throw new ContractError(400, 'invalid_vault_address', '循环贷金库合约地址须为有效的非零以太坊地址');
  }
  const vaultAddress = lower(raw.vaultAddress.trim());
  if (operatorAddress === vaultAddress) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 热钱包地址不能与 Vault 金库地址相同');
  }
  if (typeof raw.expectedOwner !== 'string' || !isNonZeroAddress(raw.expectedOwner.trim())) {
    throw new ContractError(400, 'invalid_owner_address', 'expectedOwner 须为有效的非零冷钱包以太坊地址（通用无特征金库必填）');
  }
  const expectedOwner = lower(raw.expectedOwner.trim());
  if (expectedOwner === operatorAddress || expectedOwner === vaultAddress) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Owner 冷钱包地址不能与 Operator 或 Vault 重合');
  }
  const rawCodeHash = typeof raw.expectedCodeHash === 'string' ? raw.expectedCodeHash.trim().toLowerCase() : '';
  if (!isValidExpectedCodeHash(rawCodeHash)) {
    throw new ContractError(400, 'invalid_code_hash', 'expectedCodeHash 须为有效的 32 字节非零非空合约代码 keccak256 哈希');
  }
  const rawMarketId = typeof raw.marketId === 'string' && raw.marketId.trim()
    ? raw.marketId.trim().toLowerCase()
    : APYX_MARKET_ID_LOWER;
  const marketSpec = BYTES32_RE.test(rawMarketId) ? findFlashLoopMarketById(rawMarketId) : null;
  if (!marketSpec) {
    throw new ContractError(400, 'invalid_market_id', `marketId 不在已支持的 Morpho 市场（apyUSD/USDC 或 apyUSD/apxUSD）白名单中`);
  }

  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === operatorAddress)) {
    throw new ContractError(409, 'wallet_shared', '该 Operator 热钱包地址已被本平台其他模块（ASTER / MEV / CoW）占用，循环贷须使用独立专用热钱包');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === vaultAddress)) {
    throw new ContractError(409, 'wallet_shared', 'Vault 金库地址与本平台其他模块地址冲突');
  }

  let flashbotsIdentityKey: string;
  let identityAddress: string;
  if (raw.flashbotsIdentityKey !== undefined && raw.flashbotsIdentityKey !== null && raw.flashbotsIdentityKey !== '') {
    const parsedId = normalizePrivateKeyInput(raw.flashbotsIdentityKey, 'Flashbots 身份签名私钥');
    if (parsedId.address === operatorAddress || parsedId.address === vaultAddress || parsedId.address === expectedOwner) {
      throw new ContractError(400, 'wallet_confusion', '安全拦截：Flashbots 身份私钥必须与 Operator/Owner/Vault 完全独立（禁止 EIP-191 混域复用，P2-13）');
    }
    flashbotsIdentityKey = parsedId.privateKey;
    identityAddress = parsedId.address;
  } else {
    flashbotsIdentityKey = generateIdentityPrivateKey(operatorAddress);
    identityAddress = lower(addressOf(flashbotsIdentityKey));
  }

  let adapterAddress: string | undefined;
  if (raw.adapterAddress !== undefined && raw.adapterAddress !== null && raw.adapterAddress !== '') {
    if (typeof raw.adapterAddress !== 'string' || !isNonZeroAddress(raw.adapterAddress.trim())) {
      throw new ContractError(400, 'invalid_address', 'adapterAddress 须为非零以太坊合约地址');
    }
    adapterAddress = lower(raw.adapterAddress.trim());
    if (adapterAddress === vaultAddress || adapterAddress === operatorAddress || adapterAddress === expectedOwner) {
      throw new ContractError(400, 'wallet_confusion', 'adapterAddress 不能与 Vault/Operator/Owner 地址重合');
    }
  }

  const rpcUrl = parseOptionalEthRpcField(raw.rpcUrl);
  const rpcUrls = parseOptionalEthRpcListField(raw.rpcUrls);
  const wsRpcUrl = parseOptionalWsRpcField(raw.wsRpcUrl);

  const wallet: FlashLoopWalletFile = {
    operatorPrivateKey,
    vaultAddress,
    expectedOwner,
    expectedCodeHash: rawCodeHash,
    marketId: marketSpec.marketId,
    flashbotsIdentityKey,
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(rpcUrls && rpcUrls.length > 0 ? { rpcUrls } : {}),
    ...(wsRpcUrl ? { wsRpcUrl } : {}),
    ...(adapterAddress ? { adapterAddress } : {}),
  };
  return {
    wallet,
    operatorAddress,
    vaultAddress,
    expectedOwner,
    expectedCodeHash: rawCodeHash,
    marketId: marketSpec.marketId,
    marketKey: marketSpec.key,
    identityAddress,
    ...(adapterAddress ? { adapterAddress } : {}),
  };
}

export function parseFlashLoopWalletRpc(body: unknown): {
  rpcUrl?: string;
  rpcUrls?: string[];
  wsRpcUrl?: string;
  adapterAddress?: string;
  hasRpcUrl: boolean;
  hasRpcUrls: boolean;
  hasWsRpcUrl: boolean;
  hasAdapterAddress: boolean;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const allowed = new Set(['rpcUrl', 'rpcUrls', 'wsRpcUrl', 'adapterAddress']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new ContractError(400, 'unknown_field', '请求体包含不支持的字段');
  }
  const hasRpcUrl = Object.hasOwn(raw, 'rpcUrl');
  const hasRpcUrls = Object.hasOwn(raw, 'rpcUrls');
  const hasWsRpcUrl = Object.hasOwn(raw, 'wsRpcUrl');
  const hasAdapterAddress = Object.hasOwn(raw, 'adapterAddress');
  let adapterAddress: string | undefined;
  if (hasAdapterAddress && raw.adapterAddress !== null && raw.adapterAddress !== '') {
    if (typeof raw.adapterAddress !== 'string' || !isNonZeroAddress(raw.adapterAddress.trim())) {
      throw new ContractError(400, 'invalid_address', 'adapterAddress 须为非零以太坊地址');
    }
    adapterAddress = lower(raw.adapterAddress.trim());
  }
  return {
    hasRpcUrl,
    hasRpcUrls,
    hasWsRpcUrl,
    hasAdapterAddress,
    rpcUrl: hasRpcUrl ? parseOptionalEthRpcField(raw.rpcUrl) : undefined,
    rpcUrls: hasRpcUrls ? parseOptionalEthRpcListField(raw.rpcUrls) : undefined,
    wsRpcUrl: hasWsRpcUrl ? parseOptionalWsRpcField(raw.wsRpcUrl) : undefined,
    adapterAddress,
  };
}

// ============================================================================
// 同块单批 Multicall3 链上读取（S1 + P1-12 + v2 对齐）
// ============================================================================

function parseHexQuantity(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} 返回非十六进制数值`);
  }
  return quantity(value);
}

function isDeterministicCallRevert(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const msg = error instanceof Error ? error.message : String(error);
  const data = (error as { data?: unknown }).data;
  const dataStr = typeof data === 'string' ? data : '';
  return code === 3
    || /revert|NotAuthorized/i.test(msg)
    || msg.toLowerCase().includes(MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR)
    || /revert|NotAuthorized/i.test(dataStr)
    || dataStr.toLowerCase().includes(MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR);
}

export interface ReadFlashLoopOnchainOptions {
  /** 来自 WS newHeads 的完整区块头；提供且包含 number/timestamp/baseFeePerGasWei 时跳过 Batch 1，单批 1-RTT 完成全量读取！ */
  blockHeader?: BlockHeadInfo | null;
  /** 可选防裂脑最小块高水位（<=0 不限）；结合 vaultHeadIsCurrent 拦截滞后/倒退节点。 */
  minBlockNumber?: number;
  /** 可选已部署无状态 PoolSwapAdapter 地址（同批读取 isRouterAllowed 状态）。 */
  adapterAddress?: string | null;
  /** 是否在同块 Multicall3 内联读取 Curve 双池数学参数/探针、Morpho IRM 与协议基本面（默认 true）。 */
  inlineMarketTelemetry?: boolean;
  /** 当同块 rateAtTarget 无法获取或显式要求时，按同 blockTag 直调 AdaptiveCurveIrm.borrowRateView 验证（默认 false，仅缺省兜底）。 */
  directBorrowRateView?: boolean;
}

function tryDecodeUint(entry: { success: boolean; returnData: string } | undefined): bigint | null {
  if (!entry || !entry.success || entry.returnData.length < 66) return null;
  try {
    return decodeUint256(entry.returnData, 0);
  } catch {
    return null;
  }
}

/** 独立在指定 blockTag 直调 AdaptiveCurveIrm.borrowRateView(MarketParams, Market) 读取链上每秒借款利率（1e18 WAD）。 */
export async function readAdaptiveCurveBorrowRateView(
  rpc: RpcClient,
  marketParams: MorphoMarketParams,
  market: MorphoOnchainMarket,
  blockTag = 'latest',
): Promise<{ ratePerSecondWad: bigint; borrowApyPct: number } | null> {
  const data = encodeAdaptiveCurveBorrowRateView(marketParams, market);
  const res = await rpc.request('eth_call', [{ to: lower(marketParams.irm), data }, blockTag]);
  if (typeof res !== 'string' || res.length < 66) return null;
  const rate = decodeAdaptiveCurveBorrowRateView(res);
  const apy = borrowRatePerSecondToApy(rate);
  if (apy === null) return null;
  return { ratePerSecondWad: rate, borrowApyPct: apy * 100 };
}

/**
 * 同块锁定读取 MorphoLoopVault v2 字节码指纹、隐私状态视图（23 字）、白名单路由（ParaSwap/Pendle/Curve NG/Adapter）
 * 及同块 Multicall3 内联 Curve 双池 balances/A/fee/get_dy + Morpho.market + AdaptiveCurveIrm + 协议基本面：
 * - 当传入 WS newHeads 的 options.blockHeader 时，跳过 Batch 1 直接单批 1-RTT 完成全量同块锁定读取（S1）；
 * - 严格保留所有金库只读视图以 { from: operator } 隐私调用，绝不塞入 Multicall3。
 */
export async function readFlashLoopOnchainState(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
  expectedMarketId: string = APYX_MARKET_ID_LOWER,
  now = Date.now,
  options: ReadFlashLoopOnchainOptions = {},
): Promise<FlashLoopOnchainStatus> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  const expectedHashNorm = expectedCodeHash.toLowerCase();
  const expectedMarketNorm = expectedMarketId.toLowerCase();
  const marketSpec = findFlashLoopMarketById(expectedMarketNorm);
  const adapterLower = options.adapterAddress && isNonZeroAddress(options.adapterAddress)
    ? lower(options.adapterAddress)
    : null;
  const inlineTelemetry = options.inlineMarketTelemetry !== false;

  const canUsePassedHeader = Boolean(
    options.blockHeader
    && Number.isSafeInteger(options.blockHeader.number)
    && options.blockHeader.number > 0
    && options.blockHeader.timestamp !== null
    && options.blockHeader.baseFeePerGasWei !== null,
  );

  let chainId = ETH_MAINNET_CHAIN_ID;
  let blockNumber: number;
  let blockTimestamp: number;
  let baseFeePerGas: bigint;

  if (canUsePassedHeader && options.blockHeader) {
    blockNumber = options.blockHeader.number;
    blockTimestamp = options.blockHeader.timestamp!;
    baseFeePerGas = options.blockHeader.baseFeePerGasWei!;
    if (options.minBlockNumber !== undefined && !vaultHeadIsCurrent(blockNumber, blockTimestamp, now(), options.minBlockNumber)) {
      throw new Error(`透传区块头(${blockNumber})落后于高水位(${options.minBlockNumber})或区块时间异常`);
    }
  } else {
    // Batch 1：校验主网并锁定同一块高
    const headReplies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
    ]);
    const head = unwrap(headReplies);
    chainId = parseHexQuantity(head[0], 'eth_chainId');
    if (chainId !== ETH_MAINNET_CHAIN_ID) {
      throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
    }
    const block = head[1] as { number?: unknown; timestamp?: unknown; baseFeePerGas?: unknown } | null;
    if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
    blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
    blockTimestamp = Number(parseHexQuantity(block.timestamp, 'block.timestamp')) * 1000;
    baseFeePerGas = block.baseFeePerGas !== undefined ? parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas') : 0n;
    if (options.minBlockNumber !== undefined && !vaultHeadIsCurrent(blockNumber, blockTimestamp, now(), options.minBlockNumber)) {
      throw new Error(`RPC 区块头(${blockNumber})落后于高水位(${options.minBlockNumber})或区块时间过期`);
    }
  }

  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
  const targetIrm = marketSpec?.irm ?? lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm);

  // 同块公开 Multicall3（前 5 项固定位序保持完全向后兼容，后 19 项内联 Curve 双池 + Morpho IRM + 协议防接飞刀基本面）
  const mcCalls: Multicall3Call[] = [
    // [0..4] 核心基础 5 项
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getEthBalance, [encodeAddress(operator)]) },
    { target: MULTICALL3_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getEthBalance, [encodeAddress(vault)]) },
    { target: APX_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(vault)]) },
    { target: APY_LOWER, allowFailure: true, callData: ONE_WAD_CALL },
    { target: CR_ORACLE_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.latestRoundData) },
  ];

  if (inlineTelemetry) {
    mcCalls.push(
      // [5..11] Curve apxUSD/USDC（coins(0)=apxUSD 18d, coins(1)=USDC 6d）
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveA() },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveFee() },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveOffpegFeeMultiplier() },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveBalances(0) },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveBalances(1) },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveGetDy(1, 0, SPOT_PROBE_1K_USDC_RAW) },
      { target: CURVE_APX_USDC_LOWER, allowFailure: true, callData: encodeCurveGetDy(0, 1, SPOT_PROBE_1K_18D_RAW) },
      // [12..18] Curve apyUSD/apxUSD（coins(0)=apyUSD 18d, coins(1)=apxUSD 18d）
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveA() },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveFee() },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveOffpegFeeMultiplier() },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveBalances(0) },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveBalances(1) },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveGetDy(1, 0, SPOT_PROBE_1K_18D_RAW) },
      { target: CURVE_APY_APX_LOWER, allowFailure: true, callData: encodeCurveGetDy(0, 1, SPOT_PROBE_1K_18D_RAW) },
      // [19..20] Morpho Blue 市场状态 + AdaptiveCurveIrm.rateAtTarget（同块零额外 RTT 计算精确 borrowApy！）
      { target: MORPHO_BLUE_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.morphoMarket, [encodeBytes32(expectedMarketNorm)]) },
      { target: targetIrm, allowFailure: true, callData: encodeAdaptiveCurveRateAtTarget(expectedMarketNorm) },
      // [21..24] 协议基本面（P0-5 防接飞刀：apyUSD totalAssets/totalSupply、STRC Oracle、apxUSD totalSupply）
      { target: APY_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalAssets) },
      { target: APY_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
      { target: STRC_ORACLE_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.latestRoundData) },
      { target: APX_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.totalSupply) },
    );
  }
  // P1-C1：追加 Morpho Blue 单例合约当前 loanToken 余额（[25] 或 !inlineTelemetry 时 [5]，保持前 5/25 项索引向后兼容）
  const targetLoanToken = marketSpec ? lower(marketSpec.loanToken) : USDC_LOWER;
  const singletonBalanceIdx = mcCalls.length;
  mcCalls.push({
    target: targetLoanToken,
    allowFailure: true,
    callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(MORPHO_BLUE_LOWER)]),
  });

  const batchCalls: RpcCall[] = [
    { method: 'eth_getTransactionCount', params: [operator, blockTag] },
    { method: 'eth_getCode', params: [vault, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeGetStateCall() }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeGetPositionStateCall() }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(PARASWAP_V62_LOWER) }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(PENDLE_V4_LOWER) }, blockTag] },
    { method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: encodeAggregate3(mcCalls) }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(CURVE_ROUTER_NG_LOWER) }, blockTag] },
  ];
  const chainIdIdx = canUsePassedHeader ? batchCalls.length : -1;
  if (canUsePassedHeader) {
    batchCalls.push({ method: 'eth_chainId', params: [] });
  }
  const adapterIdx = adapterLower ? batchCalls.length : -1;
  if (adapterLower) {
    batchCalls.push({ method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(adapterLower) }, blockTag] });
  }

  const replies = await rpc.batch(batchCalls);
  if (chainIdIdx >= 0) {
    const cidReply = replies[chainIdIdx]!;
    if (!cidReply.ok) throw cidReply.error;
    chainId = parseHexQuantity(cidReply.result, 'eth_chainId');
    if (chainId !== ETH_MAINNET_CHAIN_ID) {
      throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
    }
  }

  const nonceReply = replies[0]!;
  const codeReply = replies[1]!;
  const stateReply = replies[2]!;
  const posReply = replies[3]!;
  const paraswapReply = replies[4]!;
  const pendleReply = replies[5]!;
  const mcReply = replies[6]!;
  const curveNgReply = replies[7]!;
  const adapterReply = adapterIdx >= 0 ? replies[adapterIdx] : undefined;

  if (!nonceReply.ok) throw nonceReply.error;
  const operatorNonce = Number(parseHexQuantity(nonceReply.result, 'operator.eth_getTransactionCount'));

  let operatorEthWei = 0n;
  let vaultEthWei: string | null = null;
  let apxBalance: string | null = null;
  let vaultRate18: string | null = null;
  let vaultRate18Big: bigint | null = null;
  let cappedCr1e8: string | null = null;
  let cappedCrUpdatedAtMs: number | null = null;
  let inlineCurveApxUsdc: InlineCurvePoolTelemetry | null = null;
  let inlineCurveApyApx: InlineCurvePoolTelemetry | null = null;
  let inlineLocalPools: LocalCurveApyPoolBundle | null = null;
  let inlineMorphoMarket: MorphoOnchainMarket | null = null;
  let inlineBorrowRatePerSecondWad: string | null = null;
  let inlineBorrowApyPct: number | null = null;
  let inlineVaultTotalAssets18: string | null = null;
  let inlineVaultTotalSupply18: string | null = null;
  let inlineStrcOracle1e8: string | null = null;
  let inlineStrcOracleUpdatedAtMs: number | null = null;
  let inlineApxTotalSupply18: string | null = null;
  let morphoSingletonLoanBalance: string | null = null;

  if (!mcReply.ok || typeof mcReply.result !== 'string' || mcReply.result.length <= 2) {
    throw mcReply.ok ? new Error('Multicall3 返回为空') : mcReply.error;
  }
  const mc = decodeAggregate3(mcReply.result);
  if (mc.length < 5 || !mc[0]!.success || mc[0]!.returnData.length < 66) {
    throw new Error('Multicall3 读取 Operator ETH 余额失败');
  }
  operatorEthWei = decodeUint256(mc[0]!.returnData, 0);
  const vEth = tryDecodeUint(mc[1]);
  if (vEth !== null) vaultEthWei = vEth.toString();
  const apxBal = tryDecodeUint(mc[2]);
  if (apxBal !== null) apxBalance = apxBal.toString();
  const vRate = tryDecodeUint(mc[3]);
  if (vRate !== null) {
    vaultRate18Big = vRate;
    vaultRate18 = vRate.toString();
  }
  if (mc[4]!.success && mc[4]!.returnData.length >= 322) {
    try {
      const answer = decodeInt256(mc[4]!.returnData, 1);
      const updatedAtSec = decodeUint256(mc[4]!.returnData, 3);
      if (answer > 0n && updatedAtSec > 0n) {
        cappedCr1e8 = answer.toString();
        cappedCrUpdatedAtMs = Number(updatedAtSec) * 1000;
      }
    } catch {
      cappedCr1e8 = null;
      cappedCrUpdatedAtMs = null;
    }
  }

  // 解析同块内联 Curve 双池 + Morpho IRM + 协议基本面（当 mock 仅返回 5 项时平滑跳过）
  if (inlineTelemetry && mc.length >= 25) {
    const apxAmp = tryDecodeUint(mc[5]);
    const apxFee = tryDecodeUint(mc[6]);
    const apxOffpeg = tryDecodeUint(mc[7]);
    const apxBal0 = tryDecodeUint(mc[8]);
    const apxBal1 = tryDecodeUint(mc[9]);
    const apxBuyOut = tryDecodeUint(mc[10]); // 1000 USDC -> apxUSD (18d)
    const apxSellOut = tryDecodeUint(mc[11]); // 1000 apxUSD -> USDC (6d)
    if (apxAmp !== null && apxFee !== null && apxBal0 !== null && apxBal1 !== null) {
      const spotBuyPrice = apxBuyOut && apxBuyOut > 0n ? 1_000 / scaleBigInt(apxBuyOut, 18, 8) : null;
      const spotSellPrice = apxSellOut && apxSellOut > 0n ? scaleBigInt(apxSellOut, 6, 6) / 1_000 : null;
      inlineCurveApxUsdc = {
        amp: apxAmp.toString(),
        feeRaw: apxFee.toString(),
        offpegFeeMultiplierRaw: (apxOffpeg ?? 10_000_000_000n).toString(),
        balance0Raw: apxBal0.toString(),
        balance1Raw: apxBal1.toString(),
        spotBuyOutRaw: apxBuyOut ? apxBuyOut.toString() : null,
        spotSellOutRaw: apxSellOut ? apxSellOut.toString() : null,
        spotBuyPrice,
        spotSellPrice,
      };
    }

    const apyAmp = tryDecodeUint(mc[12]);
    const apyFee = tryDecodeUint(mc[13]);
    const apyOffpeg = tryDecodeUint(mc[14]);
    const apyBal0 = tryDecodeUint(mc[15]);
    const apyBal1 = tryDecodeUint(mc[16]);
    const apyBuyOut = tryDecodeUint(mc[17]); // 1000 apxUSD -> apyUSD (18d)
    const apySellOut = tryDecodeUint(mc[18]); // 1000 apyUSD -> apxUSD (18d)
    if (apyAmp !== null && apyFee !== null && apyBal0 !== null && apyBal1 !== null) {
      const spotBuyPrice = apyBuyOut && apyBuyOut > 0n ? 1_000 / scaleBigInt(apyBuyOut, 18, 8) : null;
      const spotSellPrice = apySellOut && apySellOut > 0n ? scaleBigInt(apySellOut, 18, 8) / 1_000 : null;
      inlineCurveApyApx = {
        amp: apyAmp.toString(),
        feeRaw: apyFee.toString(),
        offpegFeeMultiplierRaw: (apyOffpeg ?? 10_000_000_000n).toString(),
        balance0Raw: apyBal0.toString(),
        balance1Raw: apyBal1.toString(),
        spotBuyOutRaw: apyBuyOut ? apyBuyOut.toString() : null,
        spotSellOutRaw: apySellOut ? apySellOut.toString() : null,
        spotBuyPrice,
        spotSellPrice,
      };
    }

    const vAssets = tryDecodeUint(mc[21]);
    const vSupply = tryDecodeUint(mc[22]);
    if (vAssets !== null) inlineVaultTotalAssets18 = vAssets.toString();
    if (vSupply !== null) inlineVaultTotalSupply18 = vSupply.toString();

    if (apyAmp !== null && apyFee !== null && apyBal0 !== null && apyBal1 !== null && vaultRate18Big && vaultRate18Big > 0n) {
      const apyApxPool: CurveNgPoolState = {
        amp: apyAmp,
        fee: apyFee,
        offpegFeeMultiplier: apyOffpeg ?? 10_000_000_000n,
        balances: [apyBal0, apyBal1],
        rates: [vaultRate18Big, 10n ** 18n],
      };
      const apxUsdcPool: CurveNgPoolState | undefined = (apxAmp !== null && apxFee !== null && apxBal0 !== null && apxBal1 !== null)
        ? {
            amp: apxAmp,
            fee: apxFee,
            offpegFeeMultiplier: apxOffpeg ?? 10_000_000_000n,
            balances: [apxBal0, apxBal1],
            rates: [10n ** 18n, 10n ** 30n],
          }
        : undefined;
      inlineLocalPools = {
        ...(apxUsdcPool ? { apxUsdcPool } : {}),
        apyApxPool,
        vaultRate18: vaultRate18Big,
        ...(vAssets !== null ? { vaultTotalAssets18: vAssets } : {}),
        ...(vSupply !== null ? { vaultTotalSupply18: vSupply } : {}),
      };
    }

    if (mc[19]!.success && mc[19]!.returnData.length >= 386) {
      try {
        inlineMorphoMarket = decodeMorphoMarket(mc[19]!.returnData);
      } catch {
        inlineMorphoMarket = null;
      }
    }
    if (inlineMorphoMarket && mc[20]!.success && mc[20]!.returnData.length >= 66) {
      try {
        const rateAtTarget = decodeAdaptiveCurveRateAtTarget(mc[20]!.returnData);
        const ratePerSec = computeAdaptiveCurveBorrowRatePerSecond(
          inlineMorphoMarket,
          rateAtTarget,
          BigInt(Math.floor(blockTimestamp / 1000)),
        );
        if (ratePerSec !== null) {
          inlineBorrowRatePerSecondWad = ratePerSec.toString();
          const apy = borrowRatePerSecondToApy(ratePerSec);
          if (apy !== null) inlineBorrowApyPct = apy * 100;
        }
      } catch {
        // fallback to direct borrowRateView below if requested
      }
    }

    // 若未算得或调用方要求直读 AdaptiveCurveIrm.borrowRateView，同块补读一次（消除外部 API 退场单点）
    if (inlineMorphoMarket && (inlineBorrowApyPct === null || options.directBorrowRateView) && marketSpec) {
      const mp = marketSpec.key === 'apyusd-apxusd' ? APYX_MORPHO_APY_APX_MARKET_PARAMS : APYX_MORPHO_MARKET_PARAMS;
      try {
        const directIrm = await readAdaptiveCurveBorrowRateView(rpc, mp, inlineMorphoMarket, blockTag);
        if (directIrm) {
          inlineBorrowRatePerSecondWad = directIrm.ratePerSecondWad.toString();
          inlineBorrowApyPct = directIrm.borrowApyPct;
        }
      } catch {
        // keep best available
      }
    }

    if (mc[23]!.success && mc[23]!.returnData.length >= 322) {
      try {
        const answer = decodeInt256(mc[23]!.returnData, 1);
        const updatedAtSec = decodeUint256(mc[23]!.returnData, 3);
        if (answer > 0n && updatedAtSec > 0n) {
          inlineStrcOracle1e8 = answer.toString();
          inlineStrcOracleUpdatedAtMs = Number(updatedAtSec) * 1000;
        }
      } catch { /* ignore */ }
    }
    const apxSup = tryDecodeUint(mc[24]);
    if (apxSup !== null) inlineApxTotalSupply18 = apxSup.toString();
  }
  if (mc.length > singletonBalanceIdx) {
    const sBal = tryDecodeUint(mc[singletonBalanceIdx]);
    if (sBal !== null) morphoSingletonLoanBalance = sBal.toString();
  }

  const checkedAt = now();

  let codeVerified = false;
  let codeHashMismatch = false;
  let codeMissing = false;
  let codeHashActual: string | null = null;
  let vaultError: string | null = null;

  if (!codeReply.ok) {
    vaultError = `读取金库合约代码失败：${sanitizeFlashLoopError(codeReply.error.message)}`;
  } else if (typeof codeReply.result !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(codeReply.result)) {
    vaultError = '读取金库合约代码失败：节点返回非法 eth_getCode 结果';
  } else if (codeReply.result.length <= 2) {
    codeMissing = true;
    vaultError = '循环贷金库地址尚未部署合约代码（eth_getCode 为空）';
  } else {
    codeHashActual = computeRuntimeCodeHash(codeReply.result);
    if (!isValidExpectedCodeHash(expectedHashNorm) || codeHashActual !== expectedHashNorm) {
      codeHashMismatch = true;
      vaultError = '循环贷金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致';
    } else {
      codeVerified = true;
    }
  }

  let stateReadUnauthorized = false;
  let vaultState: FlashLoopVaultOnchainState | null = null;
  if (stateReply.ok && typeof stateReply.result === 'string' && stateReply.result.length > 2) {
    try {
      vaultState = decodeFlashLoopVaultState(stateReply.result);
    } catch (err) {
      if (!vaultError) vaultError = `解码金库状态失败：${sanitizeFlashLoopError(err)}`;
    }
  } else if (!vaultError) {
    if (codeVerified && ((stateReply.ok && stateReply.result === '0x') || (!stateReply.ok && isDeterministicCallRevert(stateReply.error)))) {
      stateReadUnauthorized = true;
      vaultError = '循环贷金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换 Operator 权限）';
    } else {
      vaultError = stateReply.ok
        ? 'getState() 返回为空'
        : `读取金库状态失败（已按 from=operator 调用）：${sanitizeFlashLoopError(stateReply.error.message)}`;
    }
  }

  let positionState: FlashLoopPositionOnchainState | null = null;
  if (posReply.ok && typeof posReply.result === 'string' && posReply.result.length > 2) {
    try {
      positionState = decodeFlashLoopPositionState(posReply.result);
    } catch (err) {
      if (!vaultError) vaultError = `解码仓位状态失败：${sanitizeFlashLoopError(err)}`;
    }
  } else if (!vaultError) {
    if (codeVerified && ((posReply.ok && posReply.result === '0x') || (!posReply.ok && isDeterministicCallRevert(posReply.error)))) {
      stateReadUnauthorized = true;
      vaultError = '循环贷金库拒绝当前 Operator 读取 getPositionState()';
    } else {
      vaultError = posReply.ok
        ? 'getPositionState() 返回为空'
        : `读取仓位状态失败：${sanitizeFlashLoopError(posReply.error.message)}`;
    }
  }

  const decodeRouterFlag = (reply: RpcOutcome | undefined, label: string, required: boolean): boolean | null => {
    if (!reply) return null;
    if (reply.ok && typeof reply.result === 'string' && reply.result.length > 2) {
      try {
        return decodeBoolResult(reply.result);
      } catch (err) {
        if (required && !vaultError && !stateReadUnauthorized && codeVerified) {
          vaultError = `解码 ${label} 白名单状态失败：${sanitizeFlashLoopError(err)}`;
        }
        return null;
      }
    }
    if (required && !vaultError && !stateReadUnauthorized && codeVerified) {
      vaultError = reply.ok
        ? `isRouterAllowed(${label}) 返回为空`
        : `读取 ${label} 白名单状态失败：${sanitizeFlashLoopError(reply.error.message)}`;
    }
    return null;
  };

  const paraswapAllowed = decodeRouterFlag(paraswapReply, 'ParaSwap', true);
  const pendleAllowed = decodeRouterFlag(pendleReply, 'Pendle', true);
  const curveNgAllowed = decodeRouterFlag(curveNgReply, 'CurveRouterNG', false);
  const adapterAllowed = adapterLower ? decodeRouterFlag(adapterReply, 'PoolSwapAdapter', false) : null;

  const onOwner = vaultState ? lower(vaultState.owner) : null;
  const onPending = vaultState ? lower(vaultState.pendingOwner) : null;
  const onOp = vaultState ? lower(vaultState.operator) : null;
  const operatorMatches = Boolean(onOp && !ZERO_ADDR_RE.test(onOp) && onOp === operator);
  const ownerSeparationOk = Boolean(
    onOwner && !ZERO_ADDR_RE.test(onOwner)
    && onOwner !== operator
    && onOwner !== vault
    && (!onPending || ZERO_ADDR_RE.test(onPending) || (onPending !== operator && onPending !== vault)),
  );
  const marketMatches = Boolean(
    vaultState
    && marketSpec
    && lower(vaultState.morpho) === MORPHO_BLUE_LOWER
    && vaultState.marketId.toLowerCase() === expectedMarketNorm
    && lower(vaultState.loanToken) === marketSpec.loanToken
    && lower(vaultState.collateralToken) === marketSpec.collateralToken
    && vaultState.loanDecimals === marketSpec.loanDecimals
    && vaultState.collateralDecimals === marketSpec.collateralDecimals
    && vaultState.lltv === marketSpec.lltv18,
  );
  if (codeVerified && vaultState && !marketMatches && !vaultError) {
    vaultError = `循环贷金库链上 Morpho 市场参数（morpho / marketId / loanToken / collateralToken / lltv）与目标市场（${marketSpec?.label ?? expectedMarketNorm}）预期不一致`;
  }

  return {
    chainId: Number(chainId),
    blockNumber,
    blockTimestamp,
    baseFeePerGasWei: baseFeePerGas.toString(),
    operatorAddress: operator,
    operatorNonce,
    operatorEthWei: operatorEthWei.toString(),
    vaultAddress: vault,
    expectedCodeHash: expectedHashNorm,
    codeHashActual,
    codeVerified,
    codeHashMismatch,
    codeMissing,
    stateReadUnauthorized,
    marketMatches,
    marketKey: marketSpec?.key ?? null,
    operatorMatches,
    ownerSeparationOk,
    paraswapAllowed,
    pendleAllowed,
    curveNgAllowed,
    adapterAllowed,
    adapterAddress: adapterLower,
    vaultEthWei,
    apxBalance,
    vaultRate18,
    cappedCr1e8,
    cappedCrUpdatedAtMs,
    inlineCurveApxUsdc,
    inlineCurveApyApx,
    inlineLocalPools,
    inlineMorphoMarket,
    inlineBorrowRatePerSecondWad,
    inlineBorrowApyPct,
    inlineVaultTotalAssets18,
    inlineVaultTotalSupply18,
    inlineStrcOracle1e8,
    inlineStrcOracleUpdatedAtMs,
    inlineApxTotalSupply18,
    morphoSingletonLoanBalance,
    vaultState,
    positionState,
    checkedAt,
    error: vaultError,
  };
}

// ============================================================================
// Operator 交易规划与白名单签名（红线 #3 / 红线 #5 / L084 / v2）
// ============================================================================

function buildOperatorActionCalldata(
  action: FlashLoopOperatorAction,
  urgentGas = false,
): {
  data: Hex;
  maxGasLimit: bigint;
  maxFeeWei: bigint;
  hardMaxFeeWei: bigint;
  bribeWei: bigint;
  isRiskReducing: boolean;
} {
  if (action.kind === 'execute_flash_loop') {
    return {
      data: encodeExecuteFlashLoopCall(action.params),
      maxGasLimit: MAX_FLASH_LOOP_EXEC_GAS_LIMIT,
      maxFeeWei: MAX_FLASH_LOOP_EXEC_FEE_WEI,
      hardMaxFeeWei: MAX_FLASH_LOOP_EXEC_FEE_WEI,
      bribeWei: action.bribeWei ?? 0n,
      isRiskReducing: false,
    };
  }
  if (action.kind === 'execute_de_loop') {
    // P2-C1：严禁向 executeDeLoop 传入 withdrawCollateral = uint256.max（须传精确抵押品数量）
    if (action.params.withdrawCollateral === UINT256_MAX) {
      throw new ContractError(400, 'invalid_amount', 'executeDeLoop 禁止传入 withdrawCollateral = uint256.max，请传精确抵押数量');
    }
    const isEmergency = action.emergency === true || urgentGas === true;
    return {
      data: encodeExecuteDeLoopCall(action.params),
      maxGasLimit: isEmergency ? MAX_FLASH_LOOP_EMERGENCY_DELOOP_GAS_LIMIT : MAX_FLASH_LOOP_EXEC_GAS_LIMIT,
      maxFeeWei: isEmergency ? MAX_FLASH_LOOP_EMERGENCY_DELOOP_FEE_WEI : MAX_FLASH_LOOP_EXEC_FEE_WEI,
      hardMaxFeeWei: isEmergency ? MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI : MAX_FLASH_LOOP_EXEC_FEE_WEI,
      bribeWei: action.bribeWei ?? 0n,
      isRiskReducing: isEmergency,
    };
  }
  if (action.kind === 'operator_repay') {
    return {
      data: encodeOperatorRepayCall(action.params),
      maxGasLimit: MAX_FLASH_LOOP_OPERATOR_REPAY_GAS_LIMIT,
      maxFeeWei: MAX_FLASH_LOOP_OPERATOR_REPAY_FEE_WEI,
      hardMaxFeeWei: MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI,
      bribeWei: action.bribeWei ?? 0n,
      isRiskReducing: true,
    };
  }
  return {
    data: encodeEmergencyPauseCall(),
    maxGasLimit: MAX_FLASH_LOOP_PAUSE_GAS_LIMIT,
    maxFeeWei: MAX_FLASH_LOOP_PAUSE_FEE_WEI,
    hardMaxFeeWei: MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI,
    bribeWei: 0n,
    isRiskReducing: true,
  };
}

function gweiToWei(gwei: number): bigint {
  if (!Number.isFinite(gwei) || gwei < 0) throw new ContractError(400, 'invalid_gas', 'Gas 参数无效');
  return BigInt(Math.round(gwei * 1_000_000)) * 1_000n;
}

export interface PlanFlashLoopOperatorTxOptions {
  maxGasGwei?: number;
  /**
   * L084：显式开启紧急减险高 Gas 通道（仅对减险动作 execute_de_loop / operator_repay / emergency_pause 生效，严禁放宽 execute_flash_loop 开仓）。
   * 与 action.emergency === true 等效，任一为 true 即激活紧急减险独立上限。
   */
  urgentGas?: boolean;
  /** L084：减险/急停专用更高 maxGasGwei 上限（默认 1500 gwei）。 */
  emergencyMaxGasGwei?: number;
  /** L084：减险/急停专用可配置最坏 Gas 费硬顶（wei，最高不超过 MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI = 2.0 ETH）。 */
  emergencyMaxFeeWei?: bigint;
  priorityFeeGwei?: number;
  /** 可选直接以 wei 指定优先小费（优先于 priorityFeeGwei）。 */
  priorityFeeWei?: bigint;
  /** 可选启用盈利驱动动态 PriorityFee 计算。 */
  dynamicFee?: Omit<DynamicFeePlanInput, 'baseFeePerGasWei' | 'networkPriorityFeeWei' | 'estimatedGas' | 'maxGasWeiCap' | 'maxBribeWeiCap'>;
  /** 链上金库 vaultState.maxBribeWei 与策略 maxBribeEth 共同约束的贿赂硬顶（wei，默认 0 关闭，红线 #5）。 */
  maxBribeWeiCap?: bigint;
  /** 保留兼容参数（已按红线 #3 删除冗余 eth_call，统一由 eth_estimateGas 完成完整 EVM 模拟与准确 Gas 估算）。 */
  simulate?: boolean;
  nonceOverride?: number;
  /** P1-12：同 Nonce RBF 替换下限（确保优先费与 maxFeePerGas 至少提价 25%+，仍严格受 maxGasGwei 与单笔费用硬顶约束）。 */
  minPriorityFeeWei?: bigint;
  minMaxFeePerGasWei?: bigint;
  /** 允许的 deadlineBlock 超前链上最新块最大偏移（默认 16 块），防止异常区块高度源把截止块推向远期。 */
  maxDeadlineOffset?: number;
}

/**
 * 规划受白名单硬锁保护的 Operator 交易（executeFlashLoop / executeDeLoop / operatorRepay / emergencyPause）：
 * 1) 红线 #3：删除同批冗余 eth_call，严格保留 eth_estimateGas（完整 EVM 模拟 + 精确 Gas，防 OOG）与同批 eth_getCode（守 L216）；
 * 2) 红线 #5：msg.value 条件贿赂仅用 Operator 自身 ETH，严格受 maxBribeWeiCap 与金库 maxBribeWei 双重上限约束；
 * 3) L084：减险（execute_de_loop emergency / operator_repay / emergency_pause）使用独立高 Gas 与费用顶，确保 100–500 gwei 崩盘期可自救。
 */
export async function planFlashLoopOperatorTx(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
  action: FlashLoopOperatorAction,
  options: PlanFlashLoopOperatorTxOptions = {},
): Promise<PlannedFlashLoopOperatorTx> {
  if (!isNonZeroAddress(vaultAddress)) throw new ContractError(400, 'invalid_vault_address', '金库地址无效');
  if (!isNonZeroAddress(operatorAddress)) throw new ContractError(400, 'invalid_operator_address', 'Operator 地址无效');
  const expectedHashNorm = expectedCodeHash.trim().toLowerCase();
  if (!isValidExpectedCodeHash(expectedHashNorm)) {
    throw new ContractError(400, 'invalid_code_hash', '金库 expectedCodeHash 无效，已拒签');
  }
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  if (vault === operator) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与 Vault 地址不能相同');
  }

  const built = buildOperatorActionCalldata(action, options.urgentGas === true);
  let effectiveMaxFeeWei = built.maxFeeWei;
  if (built.isRiskReducing && options.emergencyMaxFeeWei !== undefined) {
    if (options.emergencyMaxFeeWei <= 0n || options.emergencyMaxFeeWei > built.hardMaxFeeWei) {
      throw new ContractError(
        400,
        'invalid_gas',
        `emergencyMaxFeeWei 须在 (0, ${(Number(built.hardMaxFeeWei) / 1e18).toFixed(2)} ETH] 范围内`,
      );
    }
    effectiveMaxFeeWei = options.emergencyMaxFeeWei;
  }
  const maxBribeCapRaw = options.maxBribeWeiCap ?? 0n;
  if (maxBribeCapRaw < 0n || maxBribeCapRaw > MORPHO_LOOP_MAX_BRIBE_WEI) {
    throw new ContractError(400, 'invalid_bribe', 'maxBribeWeiCap 超出合法范围');
  }
  const effectiveMaxBribeCap = maxBribeCapRaw < MAX_FLASH_LOOP_OPERATOR_BRIBE_WEI
    ? maxBribeCapRaw
    : MAX_FLASH_LOOP_OPERATOR_BRIBE_WEI;
  let bribeWei = built.bribeWei;
  if (bribeWei < 0n) throw new ContractError(400, 'invalid_bribe', 'bribeWei 不能为负');
  if (action.kind === 'emergency_pause' && bribeWei > 0n) {
    throw new ContractError(400, 'invalid_bribe', 'emergencyPause 不可附带 msg.value 贿赂');
  }
  if (bribeWei > effectiveMaxBribeCap) {
    throw new ContractError(409, 'bribe_limit_exceeded', `条件贿赂 ${bribeWei.toString()} wei 超出上限 ${effectiveMaxBribeCap.toString()} wei（红线 #5）`);
  }

  // L084：减险/急停允许独立的更高 maxGasGwei 预算，避免崩盘高 Gas 锁死自救
  const effectiveMaxGasGwei = built.isRiskReducing
    ? Math.max(options.maxGasGwei ?? 0, options.emergencyMaxGasGwei ?? DEFAULT_EMERGENCY_MAX_GAS_GWEI)
    : options.maxGasGwei;
  const maxGasWeiCap = effectiveMaxGasGwei !== undefined ? gweiToWei(effectiveMaxGasGwei) : null;

  // P0-5：emergency 动态策略恒启用实时 eth_maxPriorityFeePerGas，不依赖静态回退
  const effectiveDynamicEnabled = Boolean(options.dynamicFee?.dynamicEnabled)
    || options.dynamicFee?.urgency === 'emergency';

  const needNetworkTip = options.priorityFeeWei === undefined
    && (options.priorityFeeGwei === undefined || effectiveDynamicEnabled);

  // P2-3：若依赖 options.dynamicFee 产出 coinbaseBribeWei，必须在 eth_estimateGas 之前先取 baseFee/tip 并锁定 bribeWei，
  // 将真实 msg.value 带入 eth_estimateGas 完整模拟（校验金库 maxBribeWei 护栏与 coinbase 转账气耗），绝不在估算后再回写 bribeWei。
  const mayDeriveDynamicBribe = options.priorityFeeWei === undefined
    && bribeWei === 0n
    && action.kind !== 'emergency_pause'
    && effectiveMaxBribeCap > 0n
    && effectiveDynamicEnabled
    && options.dynamicFee?.urgency === 'open_competitive'
    && Boolean(options.dynamicFee?.useCoinbaseBribe);

  let preNetworkTipWei: bigint | undefined;
  let preNetworkTipFetched = false;
  if (mayDeriveDynamicBribe && options.dynamicFee) {
    const preReplies = await rpc.batch([
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
      { method: 'eth_maxPriorityFeePerGas', params: [] },
    ]);
    const rPreBlock = preReplies[0]!;
    const rPreTip = preReplies[1]!;
    if (!rPreBlock.ok) throw rPreBlock.error;
    const preBlock = rPreBlock.result as { baseFeePerGas?: unknown } | null;
    if (!preBlock || typeof preBlock !== 'object') {
      throw new ContractError(502, 'rpc_failed', '节点未返回最新区块');
    }
    const preBaseFee = parseHexQuantity(preBlock.baseFeePerGas, 'baseFeePerGas');
    if (rPreTip.ok) {
      try {
        preNetworkTipWei = parseHexQuantity(rPreTip.result, 'maxPriorityFeePerGas');
      } catch { /* ignore */ }
    }
    preNetworkTipFetched = true;
    const preGasSeed = action.kind === 'operator_repay' ? 250_000n : 550_000n;
    const preDynPlan = computeDynamicFeePlan({
      ...options.dynamicFee,
      baseFeePerGasWei: preBaseFee,
      networkPriorityFeeWei: preNetworkTipWei,
      estimatedGas: preGasSeed,
      maxGasWeiCap: maxGasWeiCap ?? gweiToWei(DEFAULT_EMERGENCY_MAX_GAS_GWEI),
      maxBribeWeiCap: effectiveMaxBribeCap,
    });
    bribeWei = preDynPlan.coinbaseBribeWei;
    if (bribeWei > effectiveMaxBribeCap) {
      throw new ContractError(409, 'bribe_limit_exceeded', `条件贿赂 ${bribeWei.toString()} wei 超出上限 ${effectiveMaxBribeCap.toString()} wei（红线 #5）`);
    }
  }
  const lockedBribeWei = bribeWei;

  // 红线 #3：严禁再同批加冗余 eth_call；严格保留 eth_getCode（L216）与 eth_estimateGas（完整模拟+精确 Gas）！
  const calls: RpcCall[] = [
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_getCode', params: [vault, 'latest'] },
    {
      method: 'eth_estimateGas',
      params: [{ from: operator, to: vault, value: toQuantity(lockedBribeWei), data: built.data }],
    },
  ];
  const needTipInMainBatch = needNetworkTip && !preNetworkTipFetched;
  const tipCallIdx = needTipInMainBatch ? calls.length : -1;
  if (needTipInMainBatch) {
    calls.push({ method: 'eth_maxPriorityFeePerGas', params: [] });
  }

  const replies = await rpc.batch(calls);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4Code = replies[4]!, r5Est = replies[5]!;
  const rTip = tipCallIdx >= 0 ? replies[tipCallIdx] : undefined;

  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  if (!r4Code.ok) throw r4Code.error;
  if (typeof r4Code.result !== 'string' || r4Code.result.length <= 2 || !/^0x([0-9a-fA-F]{2})+$/.test(r4Code.result)) {
    throw new ContractError(409, 'vault_code_missing', '签名前核验失败：金库地址未检测到已部署合约代码');
  }
  if (computeRuntimeCodeHash(r4Code.result) !== expectedHashNorm) {
    throw new ContractError(409, 'vault_code_mismatch', '签名前核验失败：金库链上合约代码指纹与 expectedCodeHash 不一致，已拒签');
  }
  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒签`);
  }
  const block = r1.result as { number?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new ContractError(502, 'rpc_failed', '节点未返回最新区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  if (action.kind === 'execute_flash_loop' || action.kind === 'execute_de_loop') {
    const deadlineBig = action.params.deadlineBlock;
    const latestBig = BigInt(blockNumber);
    if (deadlineBig <= latestBig) {
      throw new ContractError(
        409,
        'block_advanced',
        `链上最新块 #${blockNumber} 已达截止块 #${deadlineBig.toString()}，已拒签防无效打包`,
      );
    }
    const maxOffset = Math.max(2, Math.floor(options.maxDeadlineOffset ?? 16));
    if (deadlineBig > latestBig + BigInt(maxOffset)) {
      throw new ContractError(
        409,
        'deadline_block_too_far',
        `交易截止块 #${deadlineBig.toString()} 超出链上最新块 #${blockNumber} 达 ${(deadlineBig - latestBig).toString()} 块（允许上限 ${maxOffset} 块），疑似区块高度源异常，已拒签`,
      );
    }
  }
  if (!r5Est.ok) {
    if (isDeterministicCallRevert(r5Est.error)) {
      throw new ContractError(409, 'simulation_reverted', `链上预模拟回滚：${sanitizeFlashLoopError(r5Est.error.message)}`);
    }
    throw new ContractError(409, 'estimate_gas_failed', `Gas 估算失败：${sanitizeFlashLoopError(r5Est.error.message)}`);
  }
  const baseFee = parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas');
  const chainNonce = Number(parseHexQuantity(r2.result, 'nonce'));
  const nonce = options.nonceOverride !== undefined ? options.nonceOverride : chainNonce;
  if (!Number.isSafeInteger(nonce) || nonce < chainNonce) {
    throw new ContractError(409, 'nonce_too_low', '指定 Nonce 低于链上已确认 Nonce');
  }
  const ethWei = parseHexQuantity(r3.result, 'balance');

  const estGas = parseHexQuantity(r5Est.result, 'eth_estimateGas');
  if (estGas <= 0n) throw new ContractError(502, 'rpc_failed', 'Gas 估算返回 0');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > built.maxGasLimit) {
    throw new ContractError(409, 'gas_too_high', `估算 Gas（${gasLimit.toString()}）超出硬上限 ${built.maxGasLimit.toString()}`);
  }

  let networkTipWei: bigint | undefined = preNetworkTipWei;
  if (rTip && rTip.ok) {
    try {
      networkTipWei = parseHexQuantity(rTip.result, 'maxPriorityFeePerGas');
    } catch { /* ignore */ }
  }

  let priorityFee: bigint;
  if (options.priorityFeeWei !== undefined) {
    if (options.priorityFeeWei < 0n) throw new ContractError(400, 'invalid_gas', 'priorityFeeWei 不能为负');
    priorityFee = options.priorityFeeWei;
  } else if (options.dynamicFee) {
    const dynPlan = computeDynamicFeePlan({
      ...options.dynamicFee,
      dynamicEnabled: effectiveDynamicEnabled,
      baseFeePerGasWei: baseFee,
      networkPriorityFeeWei: networkTipWei,
      estimatedGas: gasLimit,
      maxGasWeiCap: maxGasWeiCap ?? gweiToWei(DEFAULT_EMERGENCY_MAX_GAS_GWEI),
      // P2-3：lockedBribeWei 已在 eth_estimateGas 前确定并带入模拟，此处仅用于计算 priorityFee，严禁再回写 bribeWei
      useCoinbaseBribe: Boolean(options.dynamicFee.useCoinbaseBribe) && lockedBribeWei > 0n,
      maxBribeWeiCap: lockedBribeWei > 0n && action.kind !== 'emergency_pause' ? effectiveMaxBribeCap : 0n,
    });
    priorityFee = dynPlan.priorityFeeWei;
  } else if (options.priorityFeeGwei !== undefined) {
    priorityFee = gweiToWei(options.priorityFeeGwei);
  } else {
    priorityFee = DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI;
    if (networkTipWei !== undefined && networkTipWei > priorityFee) {
      priorityFee = networkTipWei;
    }
  }

  if (options.minPriorityFeeWei !== undefined && options.minPriorityFeeWei > priorityFee) {
    priorityFee = options.minPriorityFeeWei;
  }

  if (maxGasWeiCap !== null && priorityFee > maxGasWeiCap) {
    throw new ContractError(409, 'gas_too_high', '优先费高于配置的 maxGasGwei 上限');
  }

  const minRequiredMaxFeePerGas = baseFee + priorityFee;
  let maxFeePerGas = baseFee * 2n + priorityFee;
  if (options.minMaxFeePerGasWei !== undefined && options.minMaxFeePerGasWei > maxFeePerGas) {
    maxFeePerGas = options.minMaxFeePerGasWei;
  }
  if (maxGasWeiCap !== null) {
    if (minRequiredMaxFeePerGas > maxGasWeiCap) {
      throw new ContractError(409, 'gas_too_high', `当前主网 baseFee + 小费已超出 maxGasGwei（${effectiveMaxGasGwei} gwei）上限`);
    }
    if (maxFeePerGas > maxGasWeiCap) maxFeePerGas = maxGasWeiCap;
  }
  // L084：紧急减险交易若 2x baseFee 缓冲触及费用顶或 Operator 余额，但当前 baseFee + priorityFee 本身在预算内，
  // 收缩 maxFeePerGas 至可承受上限（不低于 baseFee + priorityFee），避免高 Gas 期因 2x 系数误拦自救！
  if (built.isRiskReducing) {
    const capByFee = effectiveMaxFeeWei / gasLimit;
    if (maxFeePerGas > capByFee && capByFee >= minRequiredMaxFeePerGas) {
      maxFeePerGas = capByFee;
    }
    if (ethWei > lockedBribeWei) {
      const capByBalance = (ethWei - lockedBribeWei) / gasLimit;
      if (maxFeePerGas > capByBalance && capByBalance >= minRequiredMaxFeePerGas) {
        maxFeePerGas = capByBalance;
      }
    }
  }
  if (options.minPriorityFeeWei !== undefined && priorityFee < options.minPriorityFeeWei) {
    throw new ContractError(
      409,
      'gas_too_high',
      `RBF 优先费受上限钳制后低于最低替换门槛（${formatRawUnits(priorityFee, 9, 2)} < ${formatRawUnits(options.minPriorityFeeWei, 9, 2)} gwei），已拒绝签发欠价替换交易`,
    );
  }
  if (options.minMaxFeePerGasWei !== undefined && maxFeePerGas < options.minMaxFeePerGasWei) {
    throw new ContractError(
      409,
      'gas_too_high',
      `RBF maxFeePerGas 受上限钳制后低于最低替换门槛（${formatRawUnits(maxFeePerGas, 9, 2)} < ${formatRawUnits(options.minMaxFeePerGasWei, 9, 2)} gwei），已拒绝签发欠价替换交易`,
    );
  }
  const worstFeeWei = gasLimit * maxFeePerGas;
  if (worstFeeWei > effectiveMaxFeeWei) {
    throw new ContractError(409, 'fee_too_high', `最坏 Gas 费超过硬上限 ${(Number(effectiveMaxFeeWei) / 1e18).toFixed(2)} ETH`);
  }
  // 红线 #5：Operator 自身 ETH 必须覆盖 worstFeeWei + lockedBribeWei，绝不动用金库本金
  const totalEthNeeded = worstFeeWei + lockedBribeWei;
  if (ethWei < totalEthNeeded) {
    throw new ContractError(409, 'low_eth_gas', `Operator 热钱包 ETH 余额不足（当前 ${formatRawUnits(ethWei, 18, 5)} ETH，最坏需 ${formatRawUnits(totalEthNeeded, 18, 5)} ETH）`);
  }

  const finalAction: FlashLoopOperatorAction = action.kind === 'emergency_pause'
    ? action
    : action.kind === 'execute_de_loop' && built.isRiskReducing
      ? { ...action, emergency: true, bribeWei: lockedBribeWei }
      : { ...action, bribeWei: lockedBribeWei };

  return {
    kind: finalAction.kind,
    action: finalAction,
    vaultAddress: vault,
    operatorAddress: operator,
    nonce,
    blockNumber,
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    bribeWei: lockedBribeWei.toString(),
    maxBribeWeiCap: effectiveMaxBribeCap.toString(),
    worstFeeWei: worstFeeWei.toString(),
    maxFeeWeiCap: effectiveMaxFeeWei.toString(),
    maxGasLimitCap: built.maxGasLimit.toString(),
    tx: {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce: BigInt(nonce),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit,
      to: vault,
      value: lockedBribeWei,
      data: built.data,
    },
  };
}

/** 二次白名单硬断言并签名 Operator 交易（严禁任何提币、改参、授权或 owner 专属 calldata 混入；红线 #5 校验 msg.value <= maxBribeWeiCap）。 */
export function signFlashLoopOperatorTx(
  plan: PlannedFlashLoopOperatorTx,
  operatorPrivateKey: string,
): SignedFlashLoopOperatorTx {
  const signerAddr = lower(addressOf(operatorPrivateKey));
  if (signerAddr !== lower(plan.operatorAddress)) {
    throw new Error('白名单拦截：签名私钥与计划 Operator 地址不一致');
  }
  if (signerAddr === lower(plan.vaultAddress)) {
    throw new Error('白名单拦截：Operator 与 Vault 地址不能相同');
  }
  if (plan.action.kind !== plan.kind) {
    throw new Error('白名单拦截：计划动作类型与 kind 不一致');
  }
  const expected = buildOperatorActionCalldata(plan.action);
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许以太坊主网（1）交易');
  if (!plan.tx.to || lower(plan.tx.to) !== lower(plan.vaultAddress)) {
    throw new Error('白名单拦截：目标合约必须严格等于绑定的 MorphoLoopVault');
  }
  if (plan.tx.data.toLowerCase() !== expected.data.toLowerCase()) {
    throw new Error('白名单拦截：仅允许调用 executeFlashLoop / executeDeLoop / operatorRepay / emergencyPause');
  }
  // 红线 #5：条件贿赂硬核验
  const maxBribeCap = BigInt(plan.maxBribeWeiCap || '0');
  const plannedBribe = BigInt(plan.bribeWei || '0');
  if (plan.action.kind === 'emergency_pause') {
    if (plan.tx.value !== 0n) throw new Error('白名单拦截：emergencyPause 交易 value 必须为 0');
  } else {
    if (
      plan.tx.value < 0n
      || plan.tx.value !== expected.bribeWei
      || plan.tx.value !== plannedBribe
      || plan.tx.value > maxBribeCap
      || plan.tx.value > MAX_FLASH_LOOP_OPERATOR_BRIBE_WEI
    ) {
      throw new Error('白名单拦截：循环贷 Operator 交易 value 超出允许的条件贿赂上限（红线 #5）');
    }
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > expected.maxGasLimit) {
    throw new Error('白名单拦截：Operator 交易 Gas 上限超界');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：优先费超出 maxFeePerGas 范围');
  }
  const planFeeCap = /^\d+$/.test(plan.maxFeeWeiCap) ? BigInt(plan.maxFeeWeiCap) : expected.maxFeeWei;
  const effectiveFeeCap = planFeeCap > expected.hardMaxFeeWei ? expected.hardMaxFeeWei : planFeeCap;
  if (effectiveFeeCap <= 0n || plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > effectiveFeeCap) {
    throw new Error('白名单拦截：Operator 交易最坏费用超过安全硬上限');
  }

  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

export interface PlannedFlashLoopSelfCancelTx {
  operatorAddress: string;
  nonce: number;
  blockNumber: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  maxFeeWeiCap: string;
  tx: Eip1559Transaction;
}

export interface SignedFlashLoopSelfCancelTx extends PlannedFlashLoopSelfCancelTx {
  hash: Hex;
  raw: Hex;
}

const SELF_CANCEL_GAS_LIMIT = 21_000n;

/**
 * P1-12：为长期滞留且无 deadlineBlock 的 operator_repay 构造受控同 Nonce 0-ETH 自转取消交易（to=operator, value=0, data='0x'）。
 * 严守单笔 Gas 费用硬顶与链 ID=1 校验，不弱化 Operator 合约交易白名单。
 */
export async function planFlashLoopSelfCancelTx(
  rpc: RpcClient,
  operatorAddress: string,
  options: {
    nonce: number;
    maxGasGwei?: number;
    emergencyMaxGasGwei?: number;
    minPriorityFeeWei?: bigint;
    minMaxFeePerGasWei?: bigint;
    staticPriorityFeeWei?: bigint;
    ethPriceUsd?: number;
  },
): Promise<PlannedFlashLoopSelfCancelTx> {
  if (!isNonZeroAddress(operatorAddress)) throw new ContractError(400, 'invalid_operator_address', 'Operator 地址无效');
  if (!Number.isSafeInteger(options.nonce) || options.nonce < 0) {
    throw new ContractError(400, 'invalid_nonce', 'RBF 取消交易 Nonce 无效');
  }
  const operator = lower(operatorAddress);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
  ]);
  const [rChain, rBlock, rNonce, rBal, rTip] = replies;
  if (!rChain?.ok) throw rChain?.error ?? new ContractError(502, 'rpc_failed', '读取 eth_chainId 失败');
  if (!rBlock?.ok) throw rBlock?.error ?? new ContractError(502, 'rpc_failed', '读取最新区块失败');
  if (!rNonce?.ok) throw rNonce?.error ?? new ContractError(502, 'rpc_failed', '读取 Operator Nonce 失败');
  if (!rBal?.ok) throw rBal?.error ?? new ContractError(502, 'rpc_failed', '读取 Operator ETH 余额失败');

  const chainId = parseHexQuantity(rChain.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒签`);
  }
  const block = rBlock.result as { number?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new ContractError(502, 'rpc_failed', '节点未返回最新区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const baseFee = parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas');
  const chainNonce = Number(parseHexQuantity(rNonce.result, 'nonce'));
  if (options.nonce < chainNonce) {
    throw new ContractError(409, 'nonce_too_low', '指定 Nonce 低于链上已确认 Nonce');
  }
  const ethWei = parseHexQuantity(rBal.result, 'balance');
  let networkTipWei: bigint | undefined;
  if (rTip?.ok) {
    try {
      networkTipWei = parseHexQuantity(rTip.result, 'maxPriorityFeePerGas');
    } catch { /* ignore */ }
  }

  const effectiveMaxGasGwei = Math.max(options.maxGasGwei ?? 0, options.emergencyMaxGasGwei ?? DEFAULT_EMERGENCY_MAX_GAS_GWEI);
  const maxGasWeiCap = gweiToWei(effectiveMaxGasGwei);
  const dynPlan = computeDynamicFeePlan({
    urgency: 'emergency',
    dynamicEnabled: true,
    staticPriorityFeeWei: options.staticPriorityFeeWei ?? DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI,
    baseFeePerGasWei: baseFee,
    networkPriorityFeeWei: networkTipWei,
    estimatedGas: SELF_CANCEL_GAS_LIMIT,
    ethPriceUsd: options.ethPriceUsd ?? 2_500,
    maxGasWeiCap,
  });

  let priorityFee = dynPlan.priorityFeeWei;
  if (options.minPriorityFeeWei !== undefined && options.minPriorityFeeWei > priorityFee) {
    priorityFee = options.minPriorityFeeWei;
  }
  if (priorityFee > maxGasWeiCap) {
    throw new ContractError(409, 'gas_too_high', 'RBF 优先费超出 maxGasGwei 上限');
  }
  const minRequiredMaxFee = baseFee + priorityFee;
  if (minRequiredMaxFee > maxGasWeiCap) {
    throw new ContractError(409, 'gas_too_high', `RBF 当前 baseFee + 优先费超出 maxGasGwei（${effectiveMaxGasGwei} gwei）上限`);
  }
  let maxFeePerGas = baseFee * 2n + priorityFee;
  if (options.minMaxFeePerGasWei !== undefined && options.minMaxFeePerGasWei > maxFeePerGas) {
    maxFeePerGas = options.minMaxFeePerGasWei;
  }
  if (maxFeePerGas > maxGasWeiCap) maxFeePerGas = maxGasWeiCap;
  if (maxFeePerGas < minRequiredMaxFee) maxFeePerGas = minRequiredMaxFee;
  if (options.minPriorityFeeWei !== undefined && priorityFee < options.minPriorityFeeWei) {
    throw new ContractError(
      409,
      'gas_too_high',
      `RBF 取消交易优先费受上限钳制后低于最低替换门槛（${formatRawUnits(priorityFee, 9, 2)} < ${formatRawUnits(options.minPriorityFeeWei, 9, 2)} gwei），已拒绝签发欠价替换交易`,
    );
  }
  if (options.minMaxFeePerGasWei !== undefined && maxFeePerGas < options.minMaxFeePerGasWei) {
    throw new ContractError(
      409,
      'gas_too_high',
      `RBF 取消交易 maxFeePerGas 受 maxGasGwei（${effectiveMaxGasGwei} gwei）上限钳制后低于最低替换门槛（${formatRawUnits(maxFeePerGas, 9, 2)} < ${formatRawUnits(options.minMaxFeePerGasWei, 9, 2)} gwei），已拒绝签发欠价替换交易`,
    );
  }

  const maxFeeWeiCap = MAX_FLASH_LOOP_OPERATOR_REPAY_FEE_WEI;
  const worstFeeWei = SELF_CANCEL_GAS_LIMIT * maxFeePerGas;
  if (worstFeeWei > maxFeeWeiCap) {
    throw new ContractError(409, 'fee_too_high', 'RBF 取消交易最坏 Gas 费超出单笔硬顶');
  }
  if (ethWei < worstFeeWei) {
    throw new ContractError(409, 'low_eth_gas', 'Operator 热钱包 ETH 余额不足以支付 RBF 取消交易 Gas');
  }

  return {
    operatorAddress: operator,
    nonce: options.nonce,
    blockNumber,
    gasLimit: SELF_CANCEL_GAS_LIMIT.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    worstFeeWei: worstFeeWei.toString(),
    maxFeeWeiCap: maxFeeWeiCap.toString(),
    tx: {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce: BigInt(options.nonce),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit: SELF_CANCEL_GAS_LIMIT,
      to: operator,
      value: 0n,
      data: '0x',
    },
  };
}

/** 二次白名单硬断言并签名 0-ETH 自转取消交易（仅允许 to===operator、value===0、data==='0x'、gasLimit===21000、chainId===1）。 */
export function signFlashLoopSelfCancelTx(
  plan: PlannedFlashLoopSelfCancelTx,
  operatorPrivateKey: string,
): SignedFlashLoopSelfCancelTx {
  const signerAddr = lower(addressOf(operatorPrivateKey));
  if (signerAddr !== lower(plan.operatorAddress)) {
    throw new Error('白名单拦截：自转取消签名私钥与 Operator 地址不一致');
  }
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error('白名单拦截：仅允许以太坊主网（1）自转取消交易');
  }
  if (!plan.tx.to || lower(plan.tx.to) !== signerAddr) {
    throw new Error('白名单拦截：自转取消目标地址必须严格等于 Operator 自身');
  }
  if (plan.tx.value !== 0n) {
    throw new Error('白名单拦截：自转取消交易 value 必须为 0');
  }
  if (plan.tx.data.toLowerCase() !== '0x') {
    throw new Error('白名单拦截：自转取消交易 data 必须为空（0x）');
  }
  if (plan.tx.gasLimit !== SELF_CANCEL_GAS_LIMIT) {
    throw new Error('白名单拦截：自转取消交易 gasLimit 必须为 21000');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：自转取消优先费超出 maxFeePerGas 范围');
  }
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > MAX_FLASH_LOOP_OPERATOR_REPAY_FEE_WEI) {
    throw new Error('白名单拦截：自转取消最坏费用超出安全硬上限');
  }
  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

// ============================================================================
// 冷钱包 Owner Calldata 构造器（v2 全量动作 + P2-12 互斥同义金额字段拦截）
// ============================================================================

function parseRawUintInput(value: unknown, label: string, allowZero = false): bigint {
  let parsed: bigint | null = null;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === 'max') parsed = UINT256_MAX;
    else if (/^\d{1,128}$/.test(trimmed)) parsed = BigInt(trimmed);
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    parsed = BigInt(value);
  }
  if (parsed === null || parsed < 0n || parsed > UINT256_MAX || (!allowZero && parsed === 0n)) {
    throw new ContractError(400, 'invalid_amount', `${label} 须为${allowZero ? '非负' : '正'} uint256 整数`);
  }
  return parsed;
}

function hasPresentField(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  return true;
}

function pickExclusiveRawField(
  obj: Record<string, unknown>,
  primaryKey: string,
  aliasKey: string,
  label: string,
  allowZero: boolean,
): bigint {
  const hasPrimary = hasPresentField(obj, primaryKey);
  const hasAlias = hasPresentField(obj, aliasKey);
  if (hasPrimary && hasAlias) {
    throw new ContractError(400, 'invalid_amount', `${primaryKey} 与 ${aliasKey} 为同义金额字段，不能同时传入（P2-12）`);
  }
  return parseRawUintInput(hasPrimary ? obj[primaryKey] : obj[aliasKey], label, allowZero);
}

function parseMarketParamsInput(rawMp: unknown): MorphoMarketParams {
  if (!rawMp || typeof rawMp !== 'object' || Array.isArray(rawMp)) {
    throw new ContractError(400, 'invalid_market_params', 'marketParams 须为 JSON 对象');
  }
  const obj = rawMp as Record<string, unknown>;
  const allowed = new Set(['loanToken', 'collateralToken', 'oracle', 'irm', 'lltv']);
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) throw new ContractError(400, 'invalid_market_params', `marketParams 包含不支持的字段：${k}`);
  }
  const reqAddr = (val: unknown, label: string): string => {
    if (typeof val !== 'string' || !isNonZeroAddress(val.trim())) {
      throw new ContractError(400, 'invalid_market_params', `${label} 须为非零以太坊地址`);
    }
    return lower(val.trim());
  };
  const lltv = parseRawUintInput(obj.lltv, 'lltv', false);
  try {
    return validateMorphoMarketParams({
      loanToken: reqAddr(obj.loanToken, 'loanToken'),
      collateralToken: reqAddr(obj.collateralToken, 'collateralToken'),
      oracle: reqAddr(obj.oracle, 'oracle'),
      irm: reqAddr(obj.irm, 'irm'),
      lltv,
    });
  } catch (error) {
    throw new ContractError(400, 'invalid_market_params', error instanceof Error ? error.message : 'marketParams 无效');
  }
}

export interface BuildFlashLoopOwnerCalldataContext {
  vaultAddress?: string | null;
  operatorAddress?: string | null;
  marketLltv?: bigint;
  loanDecimals?: number;
  loanSymbol?: string;
  loanToken?: string;
  adapterAddress?: string | null;
}

export type FlashLoopOwnerCalldataContext = BuildFlashLoopOwnerCalldataContext;

function resolveContextLoanMeta(context: BuildFlashLoopOwnerCalldataContext): { loanDecimals: number; loanSymbol: string } {
  const explicitSymbol = typeof context.loanSymbol === 'string' && context.loanSymbol.trim().length > 0
    ? context.loanSymbol.trim()
    : undefined;
  const loanDecimals = context.loanDecimals !== undefined
    ? normalizeLoanDecimals(context.loanDecimals)
    : (explicitSymbol?.toLowerCase() === 'apxusd' ? APYX_DECIMALS.apxUsd : APYX_DECIMALS.usdc);
  const loanSymbol = explicitSymbol ?? (loanDecimals === APYX_DECIMALS.apxUsd ? 'apxUSD' : 'USDC');
  return { loanDecimals, loanSymbol };
}

function resolveMarketLoanMeta(
  loanTokenLower: string,
  fallback: { loanDecimals: number; loanSymbol: string },
): { loanDecimals: number; loanSymbol: string } {
  if (loanTokenLower === APX_LOWER) {
    return { loanDecimals: APYX_DECIMALS.apxUsd, loanSymbol: 'apxUSD' };
  }
  if (loanTokenLower === USDC_LOWER) {
    return { loanDecimals: APYX_DECIMALS.usdc, loanSymbol: 'USDC' };
  }
  return fallback;
}

/**
 * 纯只读构造供冷钱包 Owner / Safe 多签执行的 MorphoLoopVault v2 应急逃生、累计本金预算、资金进出与治理 calldata（绝不碰私钥或广播）。
 */
export function buildFlashLoopOwnerCalldata(
  body: unknown,
  context: BuildFlashLoopOwnerCalldataContext = {},
): FlashLoopOwnerCalldataReply {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!action) throw new ContractError(400, 'invalid_action', '缺少 action 字段');

  const warnings: string[] = [];
  const ctxLoan = resolveContextLoanMeta(context);
  const candidateVault = typeof raw.vaultAddress === 'string' && raw.vaultAddress.trim()
    ? raw.vaultAddress.trim()
    : (context.vaultAddress ?? '');
  if (!isNonZeroAddress(candidateVault)) {
    throw new ContractError(400, 'invalid_vault_address', '缺少有效的循环贷金库合约地址');
  }
  const vault = lower(candidateVault);

  const requireAddr = (val: unknown, label: string, allowZero = false): string => {
    if (typeof val !== 'string' || !isAddress(val.trim())) {
      throw new ContractError(400, 'invalid_address', `${label} 地址格式无效`);
    }
    const clean = lower(val.trim());
    if (!allowZero && ZERO_ADDR_RE.test(clean)) {
      throw new ContractError(400, 'invalid_address', `${label} 不能为零地址`);
    }
    return clean;
  };

  if (action === 'depositUsdc') {
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为正的 USDC 十进制数量');
    }
    const amtText = raw.amount.trim();
    const amountRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.usdc);
    if (amountRaw <= 0n || amountRaw > MAX_DEPOSIT_USDC_RAW) {
      throw new ContractError(400, 'invalid_amount', 'USDC 转入数量须大于 0 且不超过单次上限');
    }
    return {
      action,
      to: USDC_LOWER,
      value: '0',
      data: encodeCall(ABI_SELECTORS.transfer, [encodeAddress(vault), encodeUint256(amountRaw)]) as Hex,
      method: 'USDC.transfer(address,uint256)',
      description: `向循环贷金库 ${vault} 转入 ${amtText} USDC`,
      warnings,
    };
  }

  if (action === 'depositApxUsd') {
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为正的 apxUSD 十进制数量');
    }
    const amtText = raw.amount.trim();
    const amountRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.apxUsd);
    if (amountRaw <= 0n || amountRaw > MAX_DEPOSIT_APX_RAW) {
      throw new ContractError(400, 'invalid_amount', 'apxUSD 转入数量须大于 0 且不超过单次上限');
    }
    return {
      action,
      to: APX_LOWER,
      value: '0',
      data: encodeCall(ABI_SELECTORS.transfer, [encodeAddress(vault), encodeUint256(amountRaw)]) as Hex,
      method: 'apxUSD.transfer(address,uint256)',
      description: `向循环贷金库 ${vault} 转入 ${amtText} apxUSD`,
      warnings,
    };
  }

  if (action === 'setGuardConfig') {
    if (raw.guardConfig === undefined || raw.guardConfig === null) {
      throw new ContractError(400, 'invalid_guard_config', 'setGuardConfig 必须显式提供 guardConfig 对象');
    }
    const lltv = context.marketLltv ?? MORPHO_APY_USDC_LLTV_18;
    const cfg = parseFlashLoopGuardConfigInput(raw.guardConfig, lltv, ctxLoan.loanDecimals);
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetGuardConfigCall(cfg, lltv),
      method: `setGuardConfig(${GUARD_CONFIG_TUPLE_SIG})`,
      description: `更新金库 11 项静态护栏（买价 ≤ ${formatRawUnits(cfg.maxBuyPrice, 8, 4)}，卖价 ≥ ${formatRawUnits(cfg.minSellPrice, 8, 4)}，紧急卖价 ≥ ${formatRawUnits(cfg.emergencyMinSellPrice, 8, 4)}，LTV ≤ ${(cfg.maxLtvBps / 100).toFixed(2)}%，紧急触发 LTV > ${(cfg.emergencyLtvBps / 100).toFixed(2)}%，总债 ≤ ${formatRawUnits(cfg.maxTotalDebt, ctxLoan.loanDecimals, 2)} ${ctxLoan.loanSymbol}，单笔债增 ≤ ${formatRawUnits(cfg.maxDebtIncreasePerTx, ctxLoan.loanDecimals, 2)} ${ctxLoan.loanSymbol}，单笔本金 ≤ ${formatRawUnits(cfg.maxEquityPerTx, ctxLoan.loanDecimals, 2)} ${ctxLoan.loanSymbol}，补债顶 ≤ ${formatRawUnits(cfg.maxEquityTopUpPerTx, ctxLoan.loanDecimals, 2)} ${ctxLoan.loanSymbol}，贿赂顶 ≤ ${formatRawUnits(cfg.maxBribeWei, 18, 5)} ETH）`,
      warnings,
    };
  }

  if (action === 'setRemainingEquityBudget') {
    const expectedBudget = pickExclusiveRawField(raw, 'expectedBudget', 'expectedBudgetRaw', 'expectedBudget', true);
    const newBudget = pickExclusiveRawField(raw, 'newBudget', 'newBudgetRaw', 'newBudget', true);
    if (newBudget === 0n) {
      warnings.push('将 remainingEquityBudget 设为 0 将立即禁止热钱包开新循环贷仓位（不受 expectedBudget CAS 限制）');
    }
    try {
      return {
        action,
        to: vault,
        value: '0',
        data: encodeSetRemainingEquityBudgetCall(expectedBudget, newBudget),
        method: 'setRemainingEquityBudget(uint256,uint256)',
        description: `按 CAS 更新金库累计自有本金预算（旧值 ${expectedBudget.toString()} -> 新值 ${newBudget.toString()}）`,
        warnings,
      };
    } catch (error) {
      throw new ContractError(400, 'invalid_amount', error instanceof Error ? error.message : '本金预算参数超界');
    }
  }

  if (action === 'addEquityBudget') {
    const delta = pickExclusiveRawField(raw, 'delta', 'deltaRaw', 'delta', false);
    try {
      return {
        action,
        to: vault,
        value: '0',
        data: encodeAddEquityBudgetCall(delta),
        method: 'addEquityBudget(uint256)',
        description: `为金库累充自有本金预算 +${delta.toString()}（最小单位）`,
        warnings,
      };
    } catch (error) {
      throw new ContractError(400, 'invalid_amount', error instanceof Error ? error.message : '累充金额超界');
    }
  }

  if (action === 'setRouter') {
    const router = requireAddr(raw.router, 'router');
    if (typeof raw.allowed !== 'boolean') {
      throw new ContractError(400, 'invalid_body', 'allowed 须为布尔值');
    }
    if (router === vault) throw new ContractError(400, 'wallet_confusion', 'router 不能等于金库地址');
    if (raw.allowed && router === PENDLE_V4_LOWER) {
      warnings.push('Pendle Router V4 为可升级代理合约，可随时由 Owner 调用 setRouter(pendle, false) 立即熔断');
    }
    const label = router === PARASWAP_V62_LOWER
      ? 'ParaSwap V6.2'
      : router === PENDLE_V4_LOWER
        ? 'Pendle V4'
        : router === CURVE_ROUTER_NG_LOWER
          ? 'Curve Router NG'
          : router;
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetRouterCall(router, raw.allowed),
      method: 'setRouter(address,bool)',
      description: `${raw.allowed ? '启用' : '禁用'}路由器白名单：${label}（${router}）`,
      warnings,
    };
  }

  if (action === 'setMarket') {
    if (raw.guardConfig === undefined || raw.guardConfig === null) {
      throw new ContractError(400, 'invalid_guard_config', 'setMarket 必须显式提供 guardConfig 对象');
    }
    const mp = parseMarketParamsInput(raw.marketParams);
    const nextLoan = resolveMarketLoanMeta(mp.loanToken, ctxLoan);
    const guard = parseFlashLoopGuardConfigInput(raw.guardConfig, mp.lltv, nextLoan.loanDecimals);
    const nextId = computeMorphoMarketId(mp);
    warnings.push('setMarket 仅在金库 Morpho 仓位完全归零（collateral=0 且 borrowShares=0）时允许执行，并自动清零 remainingEquityBudget');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetMarketCall(mp, guard),
      method: `setMarket(${MARKET_PARAMS_TUPLE_SIG},${GUARD_CONFIG_TUPLE_SIG})`,
      description: `切换金库 Morpho 市场至 ${nextId.slice(0, 12)}…（loanToken=${nextLoan.loanSymbol}/${nextLoan.loanDecimals}d，LLTV=${(Number(mp.lltv) / 1e16).toFixed(2)}%）并同步更新 11 项护栏（总债 ≤ ${formatRawUnits(guard.maxTotalDebt, nextLoan.loanDecimals, 2)} ${nextLoan.loanSymbol}，单笔债增 ≤ ${formatRawUnits(guard.maxDebtIncreasePerTx, nextLoan.loanDecimals, 2)} ${nextLoan.loanSymbol}，单笔本金 ≤ ${formatRawUnits(guard.maxEquityPerTx, nextLoan.loanDecimals, 2)} ${nextLoan.loanSymbol}，补债顶 ≤ ${formatRawUnits(guard.maxEquityTopUpPerTx, nextLoan.loanDecimals, 2)} ${nextLoan.loanSymbol}）`,
      warnings,
    };
  }

  if (action === 'setOperator') {
    const newOperator = requireAddr(raw.newOperator, 'newOperator', true);
    if (newOperator === vault) throw new ContractError(400, 'wallet_confusion', 'newOperator 不能与金库地址相同');
    if (ZERO_ADDR_RE.test(newOperator)) warnings.push('将 operator 设为零地址会立即撤销服务器自动执行与状态读取权限');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetOperatorCall(newOperator),
      method: 'setOperator(address)',
      description: ZERO_ADDR_RE.test(newOperator) ? '撤销金库 Operator 权限（置零）' : `将金库 Operator 更新为 ${newOperator}`,
      warnings,
    };
  }

  if (action === 'pause') {
    return { action, to: vault, value: '0', data: encodePauseCall(), method: 'pause()', description: '暂停循环贷金库 Operator 开平仓', warnings };
  }
  if (action === 'unpause') {
    return { action, to: vault, value: '0', data: encodeUnpauseCall(), method: 'unpause()', description: '恢复循环贷金库运行', warnings };
  }
  if (action === 'emergencyPause') {
    return { action, to: vault, value: '0', data: encodeEmergencyPauseCall(), method: 'emergencyPause()', description: '紧急暂停循环贷金库', warnings };
  }

  if (action === 'ownerDeLoop') {
    const repayShares = parseRawUintInput(raw.repayShares, 'repayShares', true);
    // P2-12：严禁同时传入互斥同义金额字段
    const hasPrimaryWithdraw = hasPresentField(raw, 'withdrawCollateral');
    const hasAliasWithdraw = hasPresentField(raw, 'withdrawCollateralApy');
    if (hasPrimaryWithdraw && hasAliasWithdraw) {
      throw new ContractError(400, 'invalid_amount', 'withdrawCollateral 与 withdrawCollateralApy 为同义金额字段，不能同时传入（P2-12）');
    }
    const rawWithdrawVal = hasPrimaryWithdraw ? raw.withdrawCollateral : raw.withdrawCollateralApy;
    if (typeof rawWithdrawVal === 'string' && rawWithdrawVal.trim().toLowerCase() === 'max') {
      throw new ContractError(400, 'invalid_amount', "ownerDeLoop 不支持 withdrawCollateral='max'，必须与路由器卖出数量精确一致");
    }
    const withdrawCollateral = parseRawUintInput(rawWithdrawVal, 'withdrawCollateral', false);
    if (withdrawCollateral === UINT256_MAX) {
      throw new ContractError(400, 'invalid_amount', "ownerDeLoop 不支持 withdrawCollateral='max'，必须与路由器卖出数量精确一致");
    }
    const minLoanOut = pickExclusiveRawField(raw, 'minLoanOut', 'minUsdcOut', 'minLoanOut', false);
    const deadlineBlock = parseRawUintInput(raw.deadlineBlock, 'deadlineBlock', false);
    const router = requireAddr(raw.router, 'router');
    if (router === vault) throw new ContractError(400, 'wallet_confusion', 'router 不能等于金库地址');
    const routerData = typeof raw.routerData === 'string' ? raw.routerData.trim() : '';
    if (!/^0x[0-9a-fA-F]{8,}$/.test(routerData) || routerData.length % 2 !== 0) {
      throw new ContractError(400, 'invalid_router_data', 'ownerDeLoop 须提供合法的十六进制白名单路由器 calldata（至少 4 字节）');
    }
    const cleanAdapter = typeof context.adapterAddress === 'string' && isNonZeroAddress(context.adapterAddress.trim())
      ? lower(context.adapterAddress.trim())
      : null;
    let routerMode: Exclude<FlashLoopRouterMode, 'direct'> | null = null;
    if (router === PARASWAP_V62_LOWER) routerMode = 'paraswap';
    else if (router === PENDLE_V4_LOWER) routerMode = 'pendle';
    else if (router === CURVE_ROUTER_NG_LOWER) routerMode = 'curve_ng';
    else if (cleanAdapter && router === cleanAdapter) routerMode = 'adapter';
    if (!routerMode) {
      throw new ContractError(400, 'invalid_router_data', `ownerDeLoop router（${router}）不属于受支持的白名单路由器`);
    }
    const expectedLoanToken = typeof context.loanToken === 'string' && isNonZeroAddress(context.loanToken.trim())
      ? lower(context.loanToken.trim())
      : (ctxLoan.loanDecimals === APYX_DECIMALS.apxUsd ? APX_LOWER : USDC_LOWER);
    try {
      verifyFlashLoopRouterCalldata({
        routerMode,
        routerData: routerData.toLowerCase() as Hex,
        vaultAddress: vault,
        tokenIn: APY_LOWER,
        tokenOut: expectedLoanToken,
        amountInRaw: withdrawCollateral,
        minOutRaw: minLoanOut,
      });
    } catch (error) {
      throw new ContractError(
        400,
        'invalid_router_data',
        `ownerDeLoop routerData 校验失败：${error instanceof Error ? error.message : '路由器 calldata 非法'}`,
      );
    }
    warnings.push('ownerDeLoop 将绕过 paused 与最低卖价护栏，仅守 minLoanOut 与路由器白名单，请核对滑点、解码收款人与截止块高');
    const colDesc = `${formatRawUnits(withdrawCollateral, 18, 4)} apyUSD`;
    try {
      return {
        action,
        to: vault,
        value: '0',
        data: encodeOwnerDeLoopCall({
          repayShares,
          withdrawCollateral,
          minLoanOut,
          router,
          routerData: routerData.toLowerCase() as Hex,
          deadlineBlock,
        }),
        method: 'ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
        description: `冷钱包应急单块平仓解杠杆（撤押 ${colDesc}，经 ${router.slice(0, 10)}… 最低收回 ${minLoanOut.toString()} 最小单位）`,
        warnings,
      };
    } catch (error) {
      throw new ContractError(400, 'invalid_body', error instanceof Error ? error.message : 'ownerDeLoop 参数无效');
    }
  }

  if (action === 'ownerRepay') {
    const assets = hasPresentField(raw, 'assets') ? parseRawUintInput(raw.assets, 'assets', true) : 0n;
    const shares = hasPresentField(raw, 'shares') ? parseRawUintInput(raw.shares, 'shares', true) : 0n;
    if ((assets === 0n) === (shares === 0n)) {
      throw new ContractError(400, 'invalid_amount', 'ownerRepay 须且仅能指定 assets 或 shares 其中之一为正整数');
    }
    return {
      action,
      to: vault,
      value: '0',
      data: encodeOwnerRepayCall(assets, shares),
      method: 'ownerRepay(uint256,uint256)',
      description: assets > 0n
        ? `用金库余额向 Morpho 直接还债 ${assets === UINT256_MAX ? 'MAX(全还)' : `${formatRawUnits(assets, ctxLoan.loanDecimals, 4)} ${ctxLoan.loanSymbol}`}`
        : `用金库余额向 Morpho 直接偿还 ${shares === UINT256_MAX ? 'MAX(全部 borrowShares)' : `${shares.toString()} borrowShares`}`,
      warnings,
    };
  }

  if (action === 'ownerWithdrawCollateral') {
    const to = requireAddr(raw.to, 'to');
    // P2-12：严禁同时传入 amount / assets / amountRaw / withdrawAll 等互斥同义字段
    const hasHuman = hasPresentField(raw, 'amount');
    const hasAssets = hasPresentField(raw, 'assets');
    const hasAmountRaw = hasPresentField(raw, 'amountRaw');
    const hasWithdrawAll = raw.withdrawAll === true;
    const providedCount = Number(hasHuman) + Number(hasAssets) + Number(hasAmountRaw) + Number(hasWithdrawAll);
    if (providedCount > 1) {
      throw new ContractError(400, 'invalid_amount', 'ownerWithdrawCollateral 不能同时传入 amount / assets / amountRaw / withdrawAll 等互斥金额字段（P2-12）');
    }
    if (providedCount === 0) {
      throw new ContractError(400, 'invalid_amount', 'ownerWithdrawCollateral 须传入 amount、assets、amountRaw 或 withdrawAll=true');
    }
    let assets: bigint;
    if (hasWithdrawAll) {
      assets = UINT256_MAX;
    } else if (hasHuman) {
      if (typeof raw.amount !== 'string') throw new ContractError(400, 'invalid_amount', 'amount 须为字符串');
      const trimmed = raw.amount.trim();
      assets = trimmed.toLowerCase() === 'max' ? UINT256_MAX : parseDecimalToRaw(trimmed, APYX_DECIMALS.apyUsd);
    } else {
      assets = parseRawUintInput(hasAssets ? raw.assets : raw.amountRaw, 'assets', false);
    }
    if (assets <= 0n || assets > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取抵押品数量无效');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeOwnerWithdrawCollateralCall(assets, to),
      method: 'ownerWithdrawCollateral(uint256,address)',
      description: assets === UINT256_MAX
        ? `从 Morpho 实时全额提取全部抵押品(type(uint256).max)至 ${to}`
        : `从 Morpho 提取 ${formatRawUnits(assets, 18, 4)} apyUSD 抵押品至 ${to}（如需协议解锁，提到冷钱包后自行与 Apyx 交互）`,
      warnings,
    };
  }

  if (action === 'withdrawToken') {
    const tokenAddress = requireAddr(raw.tokenAddress, 'tokenAddress');
    const to = requireAddr(raw.to, 'to');
    const hasRaw = typeof raw.amountRaw === 'string' && raw.amountRaw.trim().length > 0;
    const hasHuman = typeof raw.amount === 'string' && raw.amount.trim().length > 0;
    if (hasRaw && hasHuman) throw new ContractError(400, 'invalid_amount', 'amount 与 amountRaw 不能同时传入');
    let amtRaw = 0n;
    let humanLabel: string | null = null;
    if (hasHuman) {
      const amtText = (raw.amount as string).trim();
      if (tokenAddress === USDC_LOWER) {
        amtRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.usdc);
        humanLabel = `${amtText} USDC`;
      } else if (tokenAddress === APX_LOWER) {
        amtRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.apxUsd);
        humanLabel = `${amtText} apxUSD`;
      } else if (tokenAddress === APY_LOWER) {
        amtRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.apyUsd);
        humanLabel = `${amtText} apyUSD`;
      } else {
        throw new ContractError(400, 'invalid_amount', '非 USDC / apxUSD / apyUSD 代币请传入最小单位整数 amountRaw');
      }
    } else if (hasRaw) {
      amtRaw = parseRawUintInput(raw.amountRaw, 'amountRaw', false);
    } else {
      throw new ContractError(400, 'invalid_amount', '须传入 amount 或 amountRaw');
    }
    if (amtRaw <= 0n || amtRaw > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取数量无效');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeWithdrawTokenCall(tokenAddress, to, amtRaw),
      method: 'withdrawToken(address,address,uint256)',
      description: humanLabel
        ? `从循环贷金库提取 ${humanLabel} 至 ${to}`
        : `从循环贷金库提取代币 ${tokenAddress}（最小单位 ${amtRaw.toString()}）至 ${to}`,
      warnings,
    };
  }

  if (action === 'rescueERC20') {
    const tokenAddress = requireAddr(raw.tokenAddress, 'tokenAddress');
    const to = requireAddr(raw.to, 'to');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeRescueErc20Call(tokenAddress, to),
      method: 'rescueERC20(address,address)',
      description: `救援提取金库全部 ${tokenAddress} 余额至 ${to}`,
      warnings,
    };
  }

  if (action === 'withdrawETH') {
    const to = requireAddr(raw.to, 'to');
    const hasWei = typeof raw.amountWei === 'string' && raw.amountWei.trim().length > 0;
    const hasEth = typeof raw.amountEth === 'string' && raw.amountEth.trim().length > 0;
    if (hasWei && hasEth) throw new ContractError(400, 'invalid_amount', 'amountEth 与 amountWei 不能同时传入');
    let amtWei = 0n;
    if (hasEth) amtWei = parseDecimalToRaw((raw.amountEth as string).trim(), 18);
    else if (hasWei) amtWei = parseRawUintInput(raw.amountWei, 'amountWei', false);
    else throw new ContractError(400, 'invalid_amount', '须传入 amountEth 或 amountWei');
    if (amtWei <= 0n || amtWei > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取 ETH 数量无效');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeWithdrawEthCall(to, amtWei),
      method: 'withdrawETH(address,uint256)',
      description: `提取金库滞留 ETH（${formatRawUnits(amtWei, 18, 6)} ETH）至 ${to}`,
      warnings,
    };
  }

  if (action === 'transferOwnership') {
    const newOwner = requireAddr(raw.newOwner, 'newOwner');
    if (newOwner === vault) throw new ContractError(400, 'wallet_confusion', 'newOwner 不能与金库地址相同');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeTransferOwnershipCall(newOwner),
      method: 'transferOwnership(address)',
      description: `发起两步所有权转移至 ${newOwner}（须由新 Owner 调用 acceptOwnership 生效）`,
      warnings,
    };
  }
  if (action === 'acceptOwnership') {
    return { action, to: vault, value: '0', data: encodeAcceptOwnershipCall(), method: 'acceptOwnership()', description: '新冷钱包确认接管循环贷金库所有权', warnings };
  }
  if (action === 'cancelOwnershipTransfer') {
    return { action, to: vault, value: '0', data: encodeCancelOwnershipTransferCall(), method: 'cancelOwnershipTransfer()', description: '取消待确认的所有权转移', warnings };
  }

  throw new ContractError(400, 'unsupported_action', `不支持的循环贷金库 Owner 操作：${action}`);
}

export { APYX_MORPHO_MARKET_PARAMS, APYX_MORPHO_APY_APX_MARKET_PARAMS };
