// Apyx apyUSD 单块原子循环贷专用冷热分权金库钱包管理、链上状态核验、白名单交易签名与冷钱包 Owner Calldata 构造器（R3）。
// 强安全边界：
// 1) 仅支持 ApyxFlashLoopVault 冷热分权模式（严禁裸 EOA 循环贷）；私钥与配置落在 apyx-flash-loop-wallet.json（0o600 原子写盘 + fsync + 清理 .tmp）；
// 2) 与平台全部其他热钱包（ASTER / MEV / ApyxCowVault）双向互斥，且严格隔离 operator != vault != owner；
// 3) Operator 交易白名单硬锁：仅允许 chainId=1、value=0、to=vaultAddress 且方法属于 {executeFlashLoop, executeDeLoop, emergencyPause}，
//    严禁服务器签发提币、授权、改参、更换 Operator、ownerDeLoop 或解锁提领等冷钱包专属方法；
// 4) 所有返回值、报错与日志绝不泄露私钥或完整自定义 RPC / WS URL。
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { validTradeRequestId } from '../trade-request.ts';
import {
  addressOf,
  isAddress,
  lower,
  quantity,
  signTransaction,
  type Eip1559Transaction,
  type Hex,
} from '../mev/codec.ts';
import { unwrap, type RpcClient } from '../mev/rpc.ts';
import { ABI_SELECTORS, encodeAddress, encodeCall, encodeUint256 } from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  validEthRpcUrl,
} from './contracts.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  FLASH_LOOP_RUNTIME_CODE,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  encodeAcceptOwnershipCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeFlashLoopDeployData,
  encodeGetPositionStateCall,
  encodeGetVaultStateCall,
  encodeOwnerClaimUnlockCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerStartUnlockCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeSetRouterEnabledCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  normalizeFlashLoopRouterMode,
  validateFlashLoopGuardConfig,
  type ExecuteDeLoopParams,
  type ExecuteFlashLoopParams,
  type FlashLoopGuardConfig,
  type FlashLoopPositionOnchainState,
  type FlashLoopVaultOnchainState,
} from './flash-loop-deploy.ts';
import {
  FLASH_LOOP_KNOWN_FILE,
  FLASH_LOOP_SETUP_FILE,
  FLASH_LOOP_WALLET_FILE,
  sanitizeFlashLoopError,
  validWsRpcUrl,
} from './flash-loop-types.ts';
import {
  computeCreateAddress,
  formatRawUnits,
  parseDecimalToRaw,
} from './wallet.ts';

/** ApyxFlashLoopVault 主网部署硬上限（运行字节码 ~22.6KB，保守最坏费用顶 0.35 ETH）。 */
export const MAX_FLASH_LOOP_DEPLOY_GAS_LIMIT = 7_500_000n;
export const EST_FLASH_LOOP_DEPLOY_GAS_FALLBACK = 5_500_000n;
export const MAX_FLASH_LOOP_DEPLOY_FEE_WEI = 350_000_000_000_000_000n;

/** Operator 交易白名单硬上限：循环贷开平仓 <= 2.2M Gas / 0.15 ETH；应急暂停 <= 150k Gas / 0.02 ETH。 */
export const MAX_FLASH_LOOP_EXEC_GAS_LIMIT = 2_200_000n;
export const MAX_FLASH_LOOP_EXEC_FEE_WEI = 150_000_000_000_000_000n;
export const MAX_FLASH_LOOP_PAUSE_GAS_LIMIT = 150_000n;
export const MAX_FLASH_LOOP_PAUSE_FEE_WEI = 20_000_000_000_000_000n;
export const DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI = 2_000_000_000n; // 2 gwei
export const FLASH_LOOP_ADOPT_SCAN = 16;
export const FLASH_LOOP_ADOPT_BATCH = 4;

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDR_RE = /^0x0{40}$/i;
const UINT256_MAX = (1n << 256n) - 1n;
const MAX_DEPOSIT_USDC_RAW = 10_000_000n * 1_000_000n;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);

export interface SerializedFlashLoopGuardConfig {
  minOracleCr: string;
  maxOracleCr: string;
  maxOracleStaleSec: number;
  ownerMaxBuyPrice: string;
  minBuyDiscountBps: number;
  ownerMaxLtvBps: number;
  ownerMaxTotalDebtUsdc: string;
  maxEquityPerTxUsdc: string;
  allowOperatorDeLoop: boolean;
  ownerMinSellPrice: string;
  minSellCrRatioBps: number;
  maxEquityTopUpPerTxUsdc: string;
  allowParaswapRouter: boolean;
  allowPendleRouter: boolean;
  maxVaultRate: string;
}

export interface FlashLoopPendingDeployTx {
  nonce: number;
  hash: string;
  expectedVaultAddress: string;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  at: number;
  requestId?: string;
  subject?: string;
  payloadHash?: string;
}

export interface FlashLoopPendingDeploy extends FlashLoopPendingDeployTx {
  previous?: FlashLoopPendingDeployTx;
}

/** 正式运行钱包文件（apyx-flash-loop-wallet.json，0o600，仅 Vault 冷热分权模式）。 */
export interface FlashLoopWalletFile {
  operatorPrivateKey: string;
  vaultAddress: string;
  expectedOwner?: string;
  /** 独立 Flashbots/Builder 签名身份私钥（与交易签名热钱包分离，自动生成持久化）。 */
  flashbotsIdentityKey?: string;
  rpcUrl?: string;
  wsRpcUrl?: string;
}

/** 未完成部署前的暂存文件（apyx-flash-loop-setup.json，0o600）。 */
export interface FlashLoopSetupFile {
  operatorPrivateKey: string;
  expectedOwner: string;
  guardConfig: SerializedFlashLoopGuardConfig;
  flashbotsIdentityKey?: string;
  rpcUrl?: string;
  wsRpcUrl?: string;
  deploy?: FlashLoopPendingDeploy;
  createdAt: number;
}

/** 已知金库线索（apyx-flash-loop-known.json，不含私钥）。 */
export interface FlashLoopKnownFile {
  operator: string;
  owner: string;
  vaultAddress: string;
  updatedAt: number;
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
  codeVerified: boolean;
  codeHashMismatch: boolean;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  vaultEthWei: string | null;
  vaultState: FlashLoopVaultOnchainState | null;
  positionState: FlashLoopPositionOnchainState | null;
  checkedAt: number;
  error: string | null;
}

export interface FlashLoopSetupOnchainStatus {
  chainId: number;
  blockNumber: number;
  ethWei: string;
  nonce: number;
  estDeployGas: string;
  estDeployFeeWei: string;
  gasEstimated: boolean;
  checkedAt: number;
}

export interface PlannedFlashLoopDeployTx {
  operatorAddress: string;
  expectedOwner: string;
  expectedVaultAddress: string;
  guardConfig: FlashLoopGuardConfig;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  balanceWei: string;
  tx: Eip1559Transaction;
}

export interface SignedFlashLoopDeployTx extends PlannedFlashLoopDeployTx {
  hash: Hex;
  raw: Hex;
}

export type FlashLoopOperatorAction =
  | { kind: 'execute_flash_loop'; params: ExecuteFlashLoopParams }
  | { kind: 'execute_de_loop'; params: ExecuteDeLoopParams }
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
  to: string | null;
  value: '0';
  data: Hex;
  method: string;
  description: string;
  warnings: string[];
}

function isNonZeroAddress(addr: unknown): addr is string {
  return isAddress(addr) && !ZERO_ADDR_RE.test(addr);
}

function generateIdentityPrivateKey(): string {
  for (;;) {
    const key = `0x${randomBytes(32).toString('hex')}`;
    try {
      addressOf(key);
      return key;
    } catch {
      // retry on negligible out-of-range scalar
    }
  }
}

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

export function flashLoopExpectedOwner(wallet: Pick<FlashLoopWalletFile, 'expectedOwner'>): string | null {
  return wallet.expectedOwner ? lower(wallet.expectedOwner) : null;
}

export function flashLoopIdentityPrivateKey(wallet: Pick<FlashLoopWalletFile, 'operatorPrivateKey' | 'flashbotsIdentityKey'>): string {
  return wallet.flashbotsIdentityKey ?? wallet.operatorPrivateKey;
}

export function flashLoopRpcHost(rpcUrl: string | undefined): string {
  if (!rpcUrl) return '默认公共以太坊节点';
  try { return new URL(rpcUrl).hostname; } catch { return '自定义以太坊节点'; }
}

export function resolveFlashLoopRpcUrl(wallet: { rpcUrl?: string } | null): string {
  if (wallet?.rpcUrl && validEthRpcUrl(wallet.rpcUrl)) return wallet.rpcUrl;
  const envUrl = process.env.APYX_ETH_RPC_URL?.trim();
  if (envUrl && validEthRpcUrl(envUrl)) return envUrl;
  return DEFAULT_ETH_RPC_URLS[0];
}

export function resolveFlashLoopWsRpcUrl(wallet: { wsRpcUrl?: string } | null): string | null {
  if (wallet?.wsRpcUrl && validWsRpcUrl(wallet.wsRpcUrl)) return wallet.wsRpcUrl;
  return null;
}

const GUARD_CONFIG_ALLOWED_KEYS = new Set([
  'minOracleCr',
  'minOracleCrRaw',
  'maxOracleCr',
  'maxOracleCrRaw',
  'maxOracleStaleSec',
  'ownerMaxBuyPrice',
  'ownerMaxBuyPriceRaw',
  'minBuyDiscountBps',
  'ownerMaxLtvBps',
  'ownerMaxTotalDebtUsdc',
  'ownerMaxTotalDebtUsdcRaw',
  'maxEquityPerTxUsdc',
  'maxEquityPerTxUsdcRaw',
  'allowOperatorDeLoop',
  'ownerMinSellPrice',
  'ownerMinSellPriceRaw',
  'minSellCrRatioBps',
  'maxEquityTopUpPerTxUsdc',
  'maxEquityTopUpPerTxUsdcRaw',
  'allowParaswapRouter',
  'allowPendleRouter',
  'maxVaultRate',
  'maxVaultRateRaw',
]);

export function parseFlashLoopGuardConfigInput(rawCfg: unknown): FlashLoopGuardConfig {
  if (rawCfg === undefined || rawCfg === null) return { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG };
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

  const D = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  try {
    return validateFlashLoopGuardConfig({
      minOracleCr: uBig(obj.minOracleCrRaw ?? obj.minOracleCr, D.minOracleCr, 'minOracleCr'),
      maxOracleCr: uBig(obj.maxOracleCrRaw ?? obj.maxOracleCr, D.maxOracleCr, 'maxOracleCr'),
      maxOracleStaleSec: uInt(obj.maxOracleStaleSec, D.maxOracleStaleSec, 'maxOracleStaleSec'),
      ownerMaxBuyPrice: uBig(obj.ownerMaxBuyPriceRaw ?? obj.ownerMaxBuyPrice, D.ownerMaxBuyPrice, 'ownerMaxBuyPrice'),
      minBuyDiscountBps: uInt(obj.minBuyDiscountBps, D.minBuyDiscountBps, 'minBuyDiscountBps'),
      ownerMaxLtvBps: uInt(obj.ownerMaxLtvBps, D.ownerMaxLtvBps, 'ownerMaxLtvBps'),
      ownerMaxTotalDebtUsdc: uBig(obj.ownerMaxTotalDebtUsdcRaw ?? obj.ownerMaxTotalDebtUsdc, D.ownerMaxTotalDebtUsdc, 'ownerMaxTotalDebtUsdc'),
      maxEquityPerTxUsdc: uBig(obj.maxEquityPerTxUsdcRaw ?? obj.maxEquityPerTxUsdc, D.maxEquityPerTxUsdc, 'maxEquityPerTxUsdc'),
      allowOperatorDeLoop: uBool(obj.allowOperatorDeLoop, D.allowOperatorDeLoop, 'allowOperatorDeLoop'),
      ownerMinSellPrice: uBig(obj.ownerMinSellPriceRaw ?? obj.ownerMinSellPrice, D.ownerMinSellPrice, 'ownerMinSellPrice'),
      minSellCrRatioBps: uInt(obj.minSellCrRatioBps, D.minSellCrRatioBps, 'minSellCrRatioBps'),
      maxEquityTopUpPerTxUsdc: uBig(obj.maxEquityTopUpPerTxUsdcRaw ?? obj.maxEquityTopUpPerTxUsdc, D.maxEquityTopUpPerTxUsdc, 'maxEquityTopUpPerTxUsdc'),
      allowParaswapRouter: uBool(obj.allowParaswapRouter, D.allowParaswapRouter, 'allowParaswapRouter'),
      allowPendleRouter: uBool(obj.allowPendleRouter, D.allowPendleRouter, 'allowPendleRouter'),
      maxVaultRate: uBig(obj.maxVaultRateRaw ?? obj.maxVaultRate, D.maxVaultRate, 'maxVaultRate'),
    });
  } catch (error) {
    throw new ContractError(400, 'invalid_guard_config', error instanceof Error ? error.message : 'GuardConfig 参数超界');
  }
}

export function serializeFlashLoopGuardConfig(cfg: FlashLoopGuardConfig): SerializedFlashLoopGuardConfig {
  const valid = validateFlashLoopGuardConfig(cfg);
  return {
    minOracleCr: valid.minOracleCr.toString(),
    maxOracleCr: valid.maxOracleCr.toString(),
    maxOracleStaleSec: valid.maxOracleStaleSec,
    ownerMaxBuyPrice: valid.ownerMaxBuyPrice.toString(),
    minBuyDiscountBps: valid.minBuyDiscountBps,
    ownerMaxLtvBps: valid.ownerMaxLtvBps,
    ownerMaxTotalDebtUsdc: valid.ownerMaxTotalDebtUsdc.toString(),
    maxEquityPerTxUsdc: valid.maxEquityPerTxUsdc.toString(),
    allowOperatorDeLoop: valid.allowOperatorDeLoop,
    ownerMinSellPrice: valid.ownerMinSellPrice.toString(),
    minSellCrRatioBps: valid.minSellCrRatioBps,
    maxEquityTopUpPerTxUsdc: valid.maxEquityTopUpPerTxUsdc.toString(),
    allowParaswapRouter: valid.allowParaswapRouter,
    allowPendleRouter: valid.allowPendleRouter,
    maxVaultRate: valid.maxVaultRate.toString(),
  };
}

export function deserializeFlashLoopGuardConfig(raw: SerializedFlashLoopGuardConfig): FlashLoopGuardConfig {
  return parseFlashLoopGuardConfigInput(raw);
}

function validWalletObject(value: unknown): value is FlashLoopWalletFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['operatorPrivateKey', 'vaultAddress', 'expectedOwner', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl']);
  if (Object.keys(raw).some(k => !allowed.has(k))) return false;
  if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
  if (!isNonZeroAddress(raw.vaultAddress)) return false;
  let opAddr: string;
  try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
  const vaultAddr = lower(raw.vaultAddress);
  if (opAddr === vaultAddr) return false;
  if (raw.expectedOwner !== undefined) {
    if (!isNonZeroAddress(raw.expectedOwner)) return false;
    const owner = lower(raw.expectedOwner);
    if (owner === opAddr || owner === vaultAddr) return false;
  }
  if (raw.flashbotsIdentityKey !== undefined) {
    if (typeof raw.flashbotsIdentityKey !== 'string' || !PRIVATE_KEY_RE.test(raw.flashbotsIdentityKey)) return false;
    try { addressOf(raw.flashbotsIdentityKey); } catch { return false; }
  }
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (raw.wsRpcUrl !== undefined && !validWsRpcUrl(raw.wsRpcUrl)) return false;
  return true;
}

function validPendingDeployTx(value: unknown, operatorAddr: string): value is FlashLoopPendingDeployTx {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const tx = value as Record<string, unknown>;
  const allowed = new Set([
    'nonce', 'hash', 'expectedVaultAddress', 'gasLimit', 'maxFeePerGas', 'maxPriorityFeePerGas',
    'at', 'requestId', 'subject', 'payloadHash', 'previous',
  ]);
  if (Object.keys(tx).some(k => !allowed.has(k))) return false;
  if (typeof tx.nonce !== 'number' || !Number.isSafeInteger(tx.nonce) || tx.nonce < 0) return false;
  if (typeof tx.hash !== 'string' || !HASH_RE.test(tx.hash)) return false;
  if (!isNonZeroAddress(tx.expectedVaultAddress)) return false;
  if (lower(tx.expectedVaultAddress) !== computeCreateAddress(operatorAddr, tx.nonce)) return false;
  if (typeof tx.gasLimit !== 'string' || !/^\d+$/.test(tx.gasLimit) || BigInt(tx.gasLimit) <= 0n) return false;
  if (typeof tx.maxFeePerGas !== 'string' || !/^\d+$/.test(tx.maxFeePerGas) || BigInt(tx.maxFeePerGas) <= 0n) return false;
  if (typeof tx.maxPriorityFeePerGas !== 'string' || !/^\d+$/.test(tx.maxPriorityFeePerGas) || BigInt(tx.maxPriorityFeePerGas) < 0n) return false;
  if (typeof tx.at !== 'number' || !Number.isFinite(tx.at) || tx.at <= 0) return false;
  if (tx.requestId !== undefined && (typeof tx.requestId !== 'string' || !validTradeRequestId(tx.requestId))) return false;
  if (tx.subject !== undefined && (typeof tx.subject !== 'string' || tx.subject.length === 0 || tx.subject.length > 128)) return false;
  if (tx.payloadHash !== undefined && (typeof tx.payloadHash !== 'string' || !/^[0-9a-f]{64}$/.test(tx.payloadHash))) return false;
  return true;
}

function validSetupObject(value: unknown): value is FlashLoopSetupFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['operatorPrivateKey', 'expectedOwner', 'guardConfig', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl', 'deploy', 'createdAt']);
  if (Object.keys(raw).some(k => !allowed.has(k))) return false;
  if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
  let opAddr: string;
  try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
  if (!isNonZeroAddress(raw.expectedOwner) || lower(raw.expectedOwner) === opAddr) return false;
  if (raw.flashbotsIdentityKey !== undefined) {
    if (typeof raw.flashbotsIdentityKey !== 'string' || !PRIVATE_KEY_RE.test(raw.flashbotsIdentityKey)) return false;
    try { addressOf(raw.flashbotsIdentityKey); } catch { return false; }
  }
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (raw.wsRpcUrl !== undefined && !validWsRpcUrl(raw.wsRpcUrl)) return false;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt <= 0) return false;
  try { parseFlashLoopGuardConfigInput(raw.guardConfig); } catch { return false; }
  if (raw.deploy !== undefined) {
    if (!validPendingDeployTx(raw.deploy, opAddr)) return false;
    const prev = (raw.deploy as FlashLoopPendingDeploy).previous;
    if (prev !== undefined) {
      if (!validPendingDeployTx(prev, opAddr)) return false;
      if (prev.nonce !== (raw.deploy as FlashLoopPendingDeploy).nonce) return false;
      if ('previous' in prev && (prev as Record<string, unknown>).previous !== undefined) return false;
    }
  }
  return true;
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

export function hasFlashLoopSetupFile(dir: string): boolean {
  return existsSync(join(dir, FLASH_LOOP_SETUP_FILE));
}

export function cleanFlashLoopWalletTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (
      (name.startsWith(`${FLASH_LOOP_WALLET_FILE}.`)
        || name.startsWith(`${FLASH_LOOP_SETUP_FILE}.`)
        || name.startsWith(`${FLASH_LOOP_KNOWN_FILE}.`))
      && name.endsWith('.tmp')
    ) {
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
  if (!validWalletObject(parsed)) throw new Error(`${FLASH_LOOP_WALLET_FILE} 格式无效`);
  return {
    ...parsed,
    vaultAddress: lower(parsed.vaultAddress),
    ...(parsed.expectedOwner ? { expectedOwner: lower(parsed.expectedOwner) } : {}),
  };
}

export function writeFlashLoopWallet(dir: string, wallet: FlashLoopWalletFile): void {
  if (!validWalletObject(wallet)) throw new Error('无效的循环贷金库钱包数据');
  atomicWriteJson0600(dir, FLASH_LOOP_WALLET_FILE, {
    ...wallet,
    vaultAddress: lower(wallet.vaultAddress),
    ...(wallet.expectedOwner ? { expectedOwner: lower(wallet.expectedOwner) } : {}),
  });
}

export function removeFlashLoopWallet(dir: string): void {
  rmSync(join(dir, FLASH_LOOP_WALLET_FILE), { force: true });
  cleanFlashLoopWalletTemps(dir);
}

export function readFlashLoopSetup(dir: string): FlashLoopSetupFile | null {
  let text: string;
  try { text = readFileSync(join(dir, FLASH_LOOP_SETUP_FILE), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`无法读取 ${FLASH_LOOP_SETUP_FILE}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${FLASH_LOOP_SETUP_FILE} 不是有效的 JSON`); }
  if (!validSetupObject(parsed)) throw new Error(`${FLASH_LOOP_SETUP_FILE} 格式无效`);
  return {
    ...parsed,
    expectedOwner: lower(parsed.expectedOwner),
  };
}

export function writeFlashLoopSetup(dir: string, setup: FlashLoopSetupFile): void {
  if (!validSetupObject(setup)) throw new Error('无效的循环贷部署暂存数据');
  atomicWriteJson0600(dir, FLASH_LOOP_SETUP_FILE, {
    ...setup,
    expectedOwner: lower(setup.expectedOwner),
  });
}

export function removeFlashLoopSetup(dir: string): void {
  rmSync(join(dir, FLASH_LOOP_SETUP_FILE), { force: true });
  cleanFlashLoopWalletTemps(dir);
}

export function readFlashLoopKnown(dir: string): FlashLoopKnownFile | null {
  let text: string;
  try { text = readFileSync(join(dir, FLASH_LOOP_KNOWN_FILE), 'utf8'); } catch { return null; }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (
      isNonZeroAddress(raw.operator)
      && isNonZeroAddress(raw.owner)
      && isNonZeroAddress(raw.vaultAddress)
      && typeof raw.updatedAt === 'number'
      && Number.isFinite(raw.updatedAt)
    ) {
      const operator = lower(raw.operator);
      const owner = lower(raw.owner);
      const vaultAddress = lower(raw.vaultAddress);
      if (operator === owner || operator === vaultAddress || owner === vaultAddress) return null;
      return { operator, owner, vaultAddress, updatedAt: raw.updatedAt };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeFlashLoopKnown(dir: string, known: FlashLoopKnownFile): void {
  const operator = lower(known.operator);
  const owner = lower(known.owner);
  const vaultAddress = lower(known.vaultAddress);
  if (!isNonZeroAddress(operator) || !isNonZeroAddress(owner) || !isNonZeroAddress(vaultAddress)) return;
  if (operator === owner || operator === vaultAddress || owner === vaultAddress) return;
  try {
    atomicWriteJson0600(dir, FLASH_LOOP_KNOWN_FILE, { operator, owner, vaultAddress, updatedAt: known.updatedAt });
  } catch {
    // 线索写入失败不阻断主流程
  }
}

export interface ParsedFlashLoopWalletSetup {
  wallet: FlashLoopWalletFile;
  operatorAddress: string;
  vaultAddress: string;
  expectedOwner: string | null;
  identityAddress: string;
}

/** 校验并规范化已部署 ApyxFlashLoopVault 的绑定输入，强制与平台其他热钱包及冷热角色互斥。 */
export function parseFlashLoopWalletSetup(
  body: unknown,
  otherWallets: readonly string[],
): ParsedFlashLoopWalletSetup {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const allowed = new Set(['operatorPrivateKey', 'vaultAddress', 'expectedOwner', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl']);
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
  let expectedOwner: string | null = null;
  if (raw.expectedOwner !== undefined && raw.expectedOwner !== null && raw.expectedOwner !== '') {
    if (typeof raw.expectedOwner !== 'string' || !isNonZeroAddress(raw.expectedOwner.trim())) {
      throw new ContractError(400, 'invalid_owner_address', 'expectedOwner 须为有效的非零以太坊地址');
    }
    expectedOwner = lower(raw.expectedOwner.trim());
    if (expectedOwner === operatorAddress || expectedOwner === vaultAddress) {
      throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Owner 冷钱包地址不能与 Operator 或 Vault 重合');
    }
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === operatorAddress)) {
    throw new ContractError(409, 'wallet_shared', '该 Operator 热钱包地址已被本平台其他模块（ASTER / MEV / CoW）占用，循环贷须使用独立专用热钱包');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === vaultAddress)) {
    throw new ContractError(409, 'wallet_shared', 'Vault 金库地址与本平台其他模块地址冲突');
  }

  let flashbotsIdentityKey: string;
  if (raw.flashbotsIdentityKey !== undefined && raw.flashbotsIdentityKey !== null && raw.flashbotsIdentityKey !== '') {
    flashbotsIdentityKey = normalizePrivateKeyInput(raw.flashbotsIdentityKey, 'Flashbots 身份签名私钥').privateKey;
  } else {
    flashbotsIdentityKey = generateIdentityPrivateKey();
  }
  const rpcUrl = parseOptionalEthRpcField(raw.rpcUrl);
  const wsRpcUrl = parseOptionalWsRpcField(raw.wsRpcUrl);

  const wallet: FlashLoopWalletFile = {
    operatorPrivateKey,
    vaultAddress,
    flashbotsIdentityKey,
    ...(expectedOwner ? { expectedOwner } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(wsRpcUrl ? { wsRpcUrl } : {}),
  };
  return {
    wallet,
    operatorAddress,
    vaultAddress,
    expectedOwner,
    identityAddress: lower(addressOf(flashbotsIdentityKey)),
  };
}

/** 校验一键部署新 ApyxFlashLoopVault 暂存表单。 */
export function parseFlashLoopStageSetup(
  body: unknown,
  otherWallets: readonly string[],
  now: () => number = Date.now,
): { setup: FlashLoopSetupFile; operatorAddress: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const allowed = new Set(['operatorPrivateKey', 'expectedOwner', 'guardConfig', 'flashbotsIdentityKey', 'rpcUrl', 'wsRpcUrl']);
  for (const k of Object.keys(raw)) {
    if (!allowed.has(k)) throw new ContractError(400, 'invalid_body', `部署暂存包含未知字段：${k}`);
  }
  const { privateKey: operatorPrivateKey, address: operatorAddress } = normalizePrivateKeyInput(
    raw.operatorPrivateKey,
    'Operator 代理热私钥',
  );
  const ownerInput = typeof raw.expectedOwner === 'string' ? raw.expectedOwner.trim() : '';
  if (!isNonZeroAddress(ownerInput)) {
    throw new ContractError(400, 'invalid_owner', '冷钱包 Owner 地址须为有效的非零以太坊地址');
  }
  const expectedOwner = lower(ownerInput);
  if (expectedOwner === operatorAddress) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：冷钱包 Owner 不能与 Operator 热钱包为同一地址');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === operatorAddress)) {
    throw new ContractError(409, 'shared_wallet', '该 Operator 私钥已被本平台其他模块占用，请使用专用热钱包');
  }
  const guardConfig = serializeFlashLoopGuardConfig(parseFlashLoopGuardConfigInput(raw.guardConfig));
  const flashbotsIdentityKey = raw.flashbotsIdentityKey !== undefined && raw.flashbotsIdentityKey !== null && raw.flashbotsIdentityKey !== ''
    ? normalizePrivateKeyInput(raw.flashbotsIdentityKey, 'Flashbots 身份签名私钥').privateKey
    : generateIdentityPrivateKey();
  const rpcUrl = parseOptionalEthRpcField(raw.rpcUrl);
  const wsRpcUrl = parseOptionalWsRpcField(raw.wsRpcUrl);

  return {
    operatorAddress,
    setup: {
      operatorPrivateKey,
      expectedOwner,
      guardConfig,
      flashbotsIdentityKey,
      ...(rpcUrl ? { rpcUrl } : {}),
      ...(wsRpcUrl ? { wsRpcUrl } : {}),
      createdAt: now(),
    },
  };
}

export function parseFlashLoopWalletRpc(body: unknown): { rpcUrl?: string; wsRpcUrl?: string; hasRpcUrl: boolean; hasWsRpcUrl: boolean } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (k !== 'rpcUrl' && k !== 'wsRpcUrl') throw new ContractError(400, 'unknown_field', '请求体包含不支持的字段');
  }
  const hasRpcUrl = Object.hasOwn(raw, 'rpcUrl');
  const hasWsRpcUrl = Object.hasOwn(raw, 'wsRpcUrl');
  return {
    hasRpcUrl,
    hasWsRpcUrl,
    rpcUrl: hasRpcUrl ? parseOptionalEthRpcField(raw.rpcUrl) : undefined,
    wsRpcUrl: hasWsRpcUrl ? parseOptionalWsRpcField(raw.wsRpcUrl) : undefined,
  };
}

function parseHexQuantity(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} 返回非十六进制数值`);
  }
  return quantity(value);
}

/** 单次 JSON-RPC batch 读取 ApyxFlashLoopVault 字节码校验、VaultState、PositionState 及 Operator Gas/Nonce。 */
export async function readFlashLoopOnchainState(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  now = Date.now,
): Promise<FlashLoopOnchainStatus> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getCode', params: [vault, 'latest'] },
    { method: 'eth_call', params: [{ to: vault, data: encodeGetVaultStateCall() }, 'latest'] },
    { method: 'eth_call', params: [{ to: vault, data: encodeGetPositionStateCall() }, 'latest'] },
    { method: 'eth_getBalance', params: [vault, 'latest'] },
  ]);

  const core = unwrap(replies.slice(0, 4));
  const chainId = parseHexQuantity(core[0], 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
  }
  const block = core[1] as { number?: unknown; timestamp?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const blockTimestamp = Number(parseHexQuantity(block.timestamp, 'block.timestamp')) * 1000;
  const baseFeePerGas = block.baseFeePerGas !== undefined ? parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas') : 0n;
  const operatorEthWei = parseHexQuantity(core[2], 'operator.eth_getBalance');
  const operatorNonce = Number(parseHexQuantity(core[3], 'operator.eth_getTransactionCount'));
  const checkedAt = now();

  const codeReply = replies[4]!;
  const stateReply = replies[5]!;
  const posReply = replies[6]!;
  const vaultEthReply = replies[7]!;

  let codeVerified = false;
  let codeHashMismatch = false;
  let vaultError: string | null = null;
  if (!codeReply.ok) {
    vaultError = `读取金库合约代码失败：${sanitizeFlashLoopError(codeReply.error.message)}`;
  } else if (typeof codeReply.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(codeReply.result)) {
    vaultError = '读取金库合约代码失败：节点返回非法 eth_getCode 结果';
  } else if (codeReply.result.length <= 2) {
    vaultError = '循环贷金库地址尚未部署合约代码（eth_getCode 为空）';
  } else if (lower(codeReply.result) !== lower(FLASH_LOOP_RUNTIME_CODE)) {
    codeHashMismatch = true;
    vaultError = '金库地址合约字节码与当前 ApyxFlashLoopVault 编译产物不一致';
  } else {
    codeVerified = true;
  }

  let vaultState: FlashLoopVaultOnchainState | null = null;
  if (stateReply.ok && typeof stateReply.result === 'string' && stateReply.result.length > 2) {
    try {
      vaultState = decodeFlashLoopVaultState(stateReply.result);
    } catch (err) {
      if (!vaultError) vaultError = `解码金库状态失败：${sanitizeFlashLoopError(err)}`;
    }
  } else if (!vaultError) {
    vaultError = stateReply.ok ? 'getVaultState() 返回为空' : `读取金库状态失败：${sanitizeFlashLoopError(stateReply.error.message)}`;
  }

  let positionState: FlashLoopPositionOnchainState | null = null;
  if (posReply.ok && typeof posReply.result === 'string' && posReply.result.length > 2) {
    try {
      positionState = decodeFlashLoopPositionState(posReply.result);
    } catch (err) {
      if (!vaultError) vaultError = `解码仓位状态失败：${sanitizeFlashLoopError(err)}`;
    }
  } else if (!vaultError) {
    vaultError = posReply.ok ? 'getPositionState() 返回为空' : `读取仓位状态失败：${sanitizeFlashLoopError(posReply.error.message)}`;
  }

  let vaultEthWei: string | null = null;
  if (vaultEthReply.ok) {
    try { vaultEthWei = parseHexQuantity(vaultEthReply.result, 'vault.eth_getBalance').toString(); } catch { vaultEthWei = null; }
  }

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

  return {
    chainId: Number(chainId),
    blockNumber,
    blockTimestamp,
    baseFeePerGasWei: baseFeePerGas.toString(),
    operatorAddress: operator,
    operatorNonce,
    operatorEthWei: operatorEthWei.toString(),
    vaultAddress: vault,
    codeVerified,
    codeHashMismatch,
    operatorMatches,
    ownerSeparationOk,
    vaultEthWei,
    vaultState,
    positionState,
    checkedAt,
    error: vaultError,
  };
}

function buildOperatorActionCalldata(action: FlashLoopOperatorAction): {
  data: Hex;
  maxGasLimit: bigint;
  maxFeeWei: bigint;
} {
  if (action.kind === 'execute_flash_loop') {
    return {
      data: encodeExecuteFlashLoopCall(action.params),
      maxGasLimit: MAX_FLASH_LOOP_EXEC_GAS_LIMIT,
      maxFeeWei: MAX_FLASH_LOOP_EXEC_FEE_WEI,
    };
  }
  if (action.kind === 'execute_de_loop') {
    return {
      data: encodeExecuteDeLoopCall(action.params),
      maxGasLimit: MAX_FLASH_LOOP_EXEC_GAS_LIMIT,
      maxFeeWei: MAX_FLASH_LOOP_EXEC_FEE_WEI,
    };
  }
  return {
    data: encodeEmergencyPauseCall(),
    maxGasLimit: MAX_FLASH_LOOP_PAUSE_GAS_LIMIT,
    maxFeeWei: MAX_FLASH_LOOP_PAUSE_FEE_WEI,
  };
}

function gweiToWei(gwei: number): bigint {
  if (!Number.isFinite(gwei) || gwei < 0) throw new ContractError(400, 'invalid_gas', 'Gas 参数无效');
  return BigInt(Math.round(gwei * 1_000_000)) * 1_000n;
}

/**
 * 规划受白名单硬锁保护的 Operator 交易（仅允许 executeFlashLoop / executeDeLoop / emergencyPause）：
 * 1) 强制校对主网 chainId === 1 且 operator != vault；
 * 2) 默认先做 eth_call 预模拟（simulate !== false），提前截断会 revert 的单块循环贷；
 * 3) 按配置 maxGasGwei / priorityFeeGwei 与硬顶约束 EIP-1559 费用并校验 ETH 余额。
 */
export async function planFlashLoopOperatorTx(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  action: FlashLoopOperatorAction,
  options: {
    maxGasGwei?: number;
    priorityFeeGwei?: number;
    simulate?: boolean;
    nonceOverride?: number;
  } = {},
): Promise<PlannedFlashLoopOperatorTx> {
  if (!isNonZeroAddress(vaultAddress)) throw new ContractError(400, 'invalid_vault_address', '金库地址无效');
  if (!isNonZeroAddress(operatorAddress)) throw new ContractError(400, 'invalid_operator_address', 'Operator 地址无效');
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  if (vault === operator) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与 Vault 地址不能相同');
  }

  const built = buildOperatorActionCalldata(action);
  const simulate = options.simulate !== false;

  const calls = [
    { method: 'eth_chainId', params: [] as unknown[] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] as unknown[] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] as unknown[] },
    { method: 'eth_getBalance', params: [operator, 'latest'] as unknown[] },
    { method: 'eth_maxPriorityFeePerGas', params: [] as unknown[] },
    { method: 'eth_estimateGas', params: [{ from: operator, to: vault, value: '0x0', data: built.data }] as unknown[] },
    ...(simulate ? [{ method: 'eth_call', params: [{ from: operator, to: vault, value: '0x0', data: built.data }, 'latest'] as unknown[] }] : []),
  ];

  const replies = await rpc.batch(calls);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  if (simulate && replies[6] && !replies[6].ok) {
    throw new ContractError(409, 'simulation_reverted', `链上预模拟回滚：${sanitizeFlashLoopError(replies[6].error.message)}`);
  }
  if (!r5.ok) {
    throw new ContractError(409, 'estimate_gas_failed', `Gas 估算失败：${sanitizeFlashLoopError(r5.error.message)}`);
  }

  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒签`);
  }
  const block = r1.result as { number?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new ContractError(502, 'rpc_failed', '节点未返回最新区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const baseFee = parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas');
  const chainNonce = Number(parseHexQuantity(r2.result, 'nonce'));
  const nonce = options.nonceOverride !== undefined ? options.nonceOverride : chainNonce;
  if (!Number.isSafeInteger(nonce) || nonce < chainNonce) {
    throw new ContractError(409, 'nonce_too_low', '指定 Nonce 低于链上已确认 Nonce');
  }
  const ethWei = parseHexQuantity(r3.result, 'balance');

  let priorityFee = options.priorityFeeGwei !== undefined
    ? gweiToWei(options.priorityFeeGwei)
    : DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI;
  if (options.priorityFeeGwei === undefined && r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > priorityFee) priorityFee = tip;
    } catch { /* fallback */ }
  }

  const maxGasWeiCap = options.maxGasGwei !== undefined ? gweiToWei(options.maxGasGwei) : null;
  if (maxGasWeiCap !== null && priorityFee > maxGasWeiCap) {
    throw new ContractError(409, 'gas_too_high', '优先费高于配置的 maxGasGwei 上限');
  }

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  if (estGas <= 0n) throw new ContractError(502, 'rpc_failed', 'Gas 估算返回 0');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > built.maxGasLimit) {
    throw new ContractError(409, 'gas_too_high', `估算 Gas（${gasLimit.toString()}）超出硬上限 ${built.maxGasLimit.toString()}`);
  }

  let maxFeePerGas = baseFee * 2n + priorityFee;
  if (maxGasWeiCap !== null) {
    if (baseFee + priorityFee > maxGasWeiCap) {
      throw new ContractError(409, 'gas_too_high', `当前主网 baseFee + 小费已超出 maxGasGwei（${options.maxGasGwei} gwei）上限`);
    }
    if (maxFeePerGas > maxGasWeiCap) maxFeePerGas = maxGasWeiCap;
  }
  const worstFeeWei = gasLimit * maxFeePerGas;
  if (worstFeeWei > built.maxFeeWei) {
    throw new ContractError(409, 'fee_too_high', `最坏 Gas 费超过硬上限 ${(Number(built.maxFeeWei) / 1e18).toFixed(2)} ETH`);
  }
  if (ethWei < worstFeeWei) {
    throw new ContractError(409, 'low_eth_gas', `Operator 热钱包 ETH 余额不足（当前 ${formatRawUnits(ethWei, 18, 5)} ETH，最坏需 ${formatRawUnits(worstFeeWei, 18, 5)} ETH）`);
  }

  return {
    kind: action.kind,
    action,
    vaultAddress: vault,
    operatorAddress: operator,
    nonce,
    blockNumber,
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    worstFeeWei: worstFeeWei.toString(),
    maxFeeWeiCap: built.maxFeeWei.toString(),
    maxGasLimitCap: built.maxGasLimit.toString(),
    tx: {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce: BigInt(nonce),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit,
      to: vault,
      value: 0n,
      data: built.data,
    },
  };
}

/** 二次白名单硬断言并签名 Operator 交易（严禁任何提币、改参、授权或 owner 专属 calldata 混入）。 */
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
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：循环贷 Operator 交易 value 必须为 0');
  if (!plan.tx.to || lower(plan.tx.to) !== lower(plan.vaultAddress)) {
    throw new Error('白名单拦截：目标合约必须严格等于绑定的 ApyxFlashLoopVault');
  }
  if (plan.tx.data.toLowerCase() !== expected.data.toLowerCase()) {
    throw new Error('白名单拦截：仅允许调用 executeFlashLoop / executeDeLoop / emergencyPause');
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > expected.maxGasLimit) {
    throw new Error('白名单拦截：Operator 交易 Gas 上限超界');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：优先费超出 maxFeePerGas 范围');
  }
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > expected.maxFeeWei) {
    throw new Error('白名单拦截：Operator 交易最坏费用超过安全硬上限');
  }

  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

/** 读取部署暂存 Operator 的主网余额、Nonce 与预估部署 Gas。 */
export async function readFlashLoopSetupOnchainStatus(
  rpc: RpcClient,
  setup: FlashLoopSetupFile,
  now = Date.now,
): Promise<FlashLoopSetupOnchainStatus> {
  const operator = lower(addressOf(setup.operatorPrivateKey));
  const guardCfg = deserializeFlashLoopGuardConfig(setup.guardConfig);
  const deployData = encodeFlashLoopDeployData(setup.expectedOwner, operator, guardCfg);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
    { method: 'eth_estimateGas', params: [{ from: operator, data: deployData }] },
  ]);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝采信`);
  }
  const block = r1.result as { number?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const baseFee = parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas');
  const ethWei = parseHexQuantity(r2.result, 'operator.eth_getBalance');
  const nonce = Number(parseHexQuantity(r3.result, 'operator.eth_getTransactionCount'));
  let priorityFee = DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = tip;
    } catch { /* fallback */ }
  }
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n;

  let estGas = EST_FLASH_LOOP_DEPLOY_GAS_FALLBACK;
  let gasEstimated = false;
  if (r5.ok) {
    try {
      const rawEst = parseHexQuantity(r5.result, 'eth_estimateGas');
      if (rawEst > 0n) {
        estGas = (rawEst * 125n + 99n) / 100n;
        gasEstimated = true;
      }
    } catch { /* fallback */ }
  }
  const maxFeePerGas = baseFee * 2n + priorityFee;
  return {
    chainId: Number(chainId),
    blockNumber,
    ethWei: ethWei.toString(),
    nonce,
    estDeployGas: estGas.toString(),
    estDeployFeeWei: (estGas * maxFeePerGas).toString(),
    gasEstimated,
    checkedAt: now(),
  };
}

/** 规划受白名单锁死的 ApyxFlashLoopVault 主网部署交易（支持同 Nonce >=25% 加价替换）。 */
export async function planFlashLoopVaultDeployment(
  rpc: RpcClient,
  setup: FlashLoopSetupFile,
  floor?: FlashLoopPendingDeploy,
): Promise<PlannedFlashLoopDeployTx> {
  const operator = lower(addressOf(setup.operatorPrivateKey));
  const expectedOwner = lower(setup.expectedOwner);
  if (operator === expectedOwner) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与冷钱包 Owner 不能相同');
  }
  const guardConfig = deserializeFlashLoopGuardConfig(setup.guardConfig);
  const deployData = encodeFlashLoopDeployData(expectedOwner, operator, guardConfig);

  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
    { method: 'eth_estimateGas', params: [{ from: operator, data: deployData }] },
  ]);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;

  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝部署`);
  }
  const block = r1.result as { baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new ContractError(502, 'rpc_failed', '节点未返回最新区块');
  const baseFee = parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas');
  const nonce = Number(parseHexQuantity(r2.result, 'nonce'));
  const balanceWei = parseHexQuantity(r3.result, 'balance');

  if (floor) {
    if (nonce > floor.nonce) throw new ContractError(409, 'deploy_nonce_advanced', '原部署 Nonce 已被消耗，请核对链上部署结果');
    if (nonce < floor.nonce) throw new ContractError(409, 'node_behind', '节点返回 Nonce 落后于原部署交易');
  }

  let priorityFee = DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = tip;
    } catch { /* fallback */ }
  }
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n;

  if (!r5.ok) {
    const roughFloor = EST_FLASH_LOOP_DEPLOY_GAS_FALLBACK * (baseFee * 2n + priorityFee);
    if (balanceWei === 0n || balanceWei < roughFloor || /insufficient funds/i.test(r5.error.message)) {
      throw new ContractError(409, 'low_eth_gas', 'Operator 热钱包 ETH 余额不足以支付循环贷金库主网部署 Gas');
    }
    throw r5.error;
  }

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  if (estGas <= 0n) throw new ContractError(502, 'rpc_failed', '节点估算部署 Gas 返回 0');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > MAX_FLASH_LOOP_DEPLOY_GAS_LIMIT) {
    throw new ContractError(409, 'gas_too_high', `金库部署估算 Gas（${gasLimit.toString()}）超出安全上限 ${MAX_FLASH_LOOP_DEPLOY_GAS_LIMIT.toString()}`);
  }

  let maxFeePerGas = baseFee * 2n + priorityFee;
  if (floor && floor.nonce === nonce) {
    const bump = (rawWei: string): bigint => (BigInt(rawWei) * 5n) / 4n + 1n;
    const minTip = bump(floor.maxPriorityFeePerGas);
    const minFee = bump(floor.maxFeePerGas);
    if (priorityFee < minTip) priorityFee = minTip;
    if (maxFeePerGas < baseFee * 2n + priorityFee) maxFeePerGas = baseFee * 2n + priorityFee;
    if (maxFeePerGas < minFee) maxFeePerGas = minFee;
    if (maxFeePerGas < priorityFee) maxFeePerGas = priorityFee;
  }

  const worstFeeWei = gasLimit * maxFeePerGas;
  if (worstFeeWei > MAX_FLASH_LOOP_DEPLOY_FEE_WEI) {
    throw new ContractError(409, 'fee_too_high', '主网当前最坏部署 Gas 费超过 0.35 ETH 硬上限');
  }
  if (balanceWei < worstFeeWei) {
    throw new ContractError(
      409,
      'low_eth_gas',
      `Operator 热钱包 ETH 余额不足：当前 ${formatRawUnits(balanceWei, 18, 5)} ETH，最坏需约 ${formatRawUnits(worstFeeWei, 18, 5)} ETH`,
    );
  }

  const expectedVaultAddress = computeCreateAddress(operator, nonce);
  return {
    operatorAddress: operator,
    expectedOwner,
    expectedVaultAddress,
    guardConfig,
    nonce,
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    worstFeeWei: worstFeeWei.toString(),
    balanceWei: balanceWei.toString(),
    tx: {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce: BigInt(nonce),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit,
      to: null,
      value: 0n,
      data: deployData,
    },
  };
}

/** 二次白名单硬断言并签名 ApyxFlashLoopVault 部署交易。 */
export function signFlashLoopVaultDeployment(
  plan: PlannedFlashLoopDeployTx,
  operatorPrivateKey: string,
  expectedOwner: string,
  guardConfig: FlashLoopGuardConfig,
): SignedFlashLoopDeployTx {
  const signerAddr = lower(addressOf(operatorPrivateKey));
  const ownerLower = lower(expectedOwner);
  if (!isNonZeroAddress(ownerLower)) throw new Error('白名单拦截：冷钱包 Owner 不能为零地址');
  if (signerAddr !== lower(plan.operatorAddress)) throw new Error('白名单拦截：签名私钥与计划 Operator 地址不一致');
  if (ownerLower !== lower(plan.expectedOwner)) throw new Error('白名单拦截：部署计划 Owner 与配置不一致');
  if (signerAddr === ownerLower) throw new Error('白名单拦截：Operator 与 Owner 不能为同一地址');
  const expectedData = encodeFlashLoopDeployData(ownerLower, signerAddr, guardConfig);
  const expectedAddr = computeCreateAddress(signerAddr, plan.nonce);
  if (expectedAddr !== lower(plan.expectedVaultAddress)) {
    throw new Error('白名单拦截：预计部署地址与 CREATE(operator, nonce) 不一致');
  }
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许在以太坊主网（1）部署金库');
  if (plan.tx.to !== null) throw new Error('白名单拦截：金库部署交易 to 必须为 null');
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：金库部署交易 value 必须为 0');
  if (plan.tx.nonce !== BigInt(plan.nonce)) throw new Error('白名单拦截：部署交易 Nonce 不一致');
  if (plan.tx.data.toLowerCase() !== expectedData.toLowerCase()) {
    throw new Error('白名单拦截：部署数据与当前 ApyxFlashLoopVault 字节码及参数不一致');
  }
  if (
    plan.tx.gasLimit !== BigInt(plan.gasLimit)
    || plan.tx.maxFeePerGas !== BigInt(plan.maxFeePerGas)
    || plan.tx.maxPriorityFeePerGas !== BigInt(plan.maxPriorityFeePerGas)
  ) {
    throw new Error('白名单拦截：部署计划费用字段与交易字段不一致');
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > MAX_FLASH_LOOP_DEPLOY_GAS_LIMIT) {
    throw new Error('白名单拦截：金库部署 Gas 上限超界');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：金库部署优先费超出 maxFeePerGas 范围');
  }
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > MAX_FLASH_LOOP_DEPLOY_FEE_WEI) {
    throw new Error('白名单拦截：金库部署最坏费用超过 0.35 ETH 安全上限');
  }
  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

/** 扫描同一 Operator 为同一 Owner 已部署过的标准 ApyxFlashLoopVault（防重复烧部署 Gas）。 */
export async function findExistingFlashLoopVault(
  rpc: RpcClient,
  dir: string,
  operatorAddress: string,
  expectedOwner: string,
  nonce: number,
): Promise<string | null | undefined> {
  const op = lower(operatorAddress);
  const owner = lower(expectedOwner);
  const known = readFlashLoopKnown(dir);
  const scanCount = Math.min(Math.max(0, nonce), FLASH_LOOP_ADOPT_SCAN);
  const candidates = [...new Set([
    ...(known && known.operator === op && known.owner === owner ? [known.vaultAddress] : []),
    ...Array.from({ length: scanCount }, (_, i) => computeCreateAddress(op, nonce - 1 - i)),
  ])];
  if (candidates.length === 0) return null;

  const expectedCode = lower(FLASH_LOOP_RUNTIME_CODE);
  const stateCall = encodeGetVaultStateCall();
  let complete = true;

  for (let start = 0; start < candidates.length; start += FLASH_LOOP_ADOPT_BATCH) {
    const part = candidates.slice(start, start + FLASH_LOOP_ADOPT_BATCH);
    const replies = await rpc.batch([
      ...part.flatMap(target => [
        { method: 'eth_getCode', params: [target, 'latest'] },
        { method: 'eth_call', params: [{ to: target, data: stateCall }, 'latest'] },
      ]),
      { method: 'eth_getTransactionCount', params: [op, 'latest'] },
    ]);
    const nonceReply = replies[part.length * 2]!;
    if (!nonceReply.ok) return undefined;
    try {
      if (Number(parseHexQuantity(nonceReply.result, 'nonce')) !== nonce) return undefined;
    } catch {
      return undefined;
    }

    for (let i = 0; i < part.length; i++) {
      const target = part[i]!;
      const codeReply = replies[i * 2]!;
      const stateReply = replies[i * 2 + 1]!;
      if (!codeReply.ok || typeof codeReply.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(codeReply.result)) {
        complete = false;
        continue;
      }
      if (lower(codeReply.result) !== expectedCode) continue;
      if (!stateReply.ok || typeof stateReply.result !== 'string' || stateReply.result.length <= 2) {
        complete = false;
        continue;
      }
      try {
        const decoded = decodeFlashLoopVaultState(stateReply.result);
        const onOwner = lower(decoded.owner);
        const onOp = lower(decoded.operator);
        const onPending = lower(decoded.pendingOwner);
        const separationOk = onOwner !== op && onOwner !== target
          && (!onPending || ZERO_ADDR_RE.test(onPending) || (onPending !== op && onPending !== target));
        if (onOwner === owner && onOp === op && separationOk) return target;
      } catch {
        complete = false;
      }
    }
  }
  return complete ? null : undefined;
}

function parseRawUintInput(value: unknown, label: string, allowZero = false): bigint {
  let parsed: bigint | null = null;
  if (typeof value === 'bigint') parsed = value;
  else if (typeof value === 'string' && /^\d{1,128}$/.test(value.trim())) parsed = BigInt(value.trim());
  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) parsed = BigInt(value);
  if (parsed === null || parsed < 0n || parsed > UINT256_MAX || (!allowZero && parsed === 0n)) {
    throw new ContractError(400, 'invalid_amount', `${label} 须为${allowZero ? '非负' : '正'} uint256 整数`);
  }
  return parsed;
}

/**
 * 纯只读构造供冷钱包 Owner / Safe 多签执行的 ApyxFlashLoopVault 部署、应急逃生、解锁与治理 calldata（绝不碰私钥或广播）。
 */
export function buildFlashLoopOwnerCalldata(
  body: unknown,
  context: { vaultAddress?: string | null; operatorAddress?: string | null } = {},
): FlashLoopOwnerCalldataReply {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!action) throw new ContractError(400, 'invalid_action', '缺少 action 字段');

  const warnings: string[] = [];
  const resolveVault = (): string => {
    const candidate = typeof raw.vaultAddress === 'string' && raw.vaultAddress.trim()
      ? raw.vaultAddress.trim()
      : (context.vaultAddress ?? '');
    if (!isNonZeroAddress(candidate)) {
      throw new ContractError(400, 'invalid_vault_address', '缺少有效的 ApyxFlashLoopVault 合约地址');
    }
    return lower(candidate);
  };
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

  if (action === 'deploy') {
    const owner = requireAddr(raw.owner, 'owner');
    const opRaw = typeof raw.operator === 'string' && raw.operator.trim()
      ? raw.operator.trim()
      : (context.operatorAddress ?? '');
    if (!isAddress(opRaw)) throw new ContractError(400, 'invalid_address', '缺少有效的 operator 地址');
    const operator = lower(opRaw);
    if (operator === owner) {
      throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：owner 与 operator 不能为同一个地址');
    }
    if (ZERO_ADDR_RE.test(operator)) {
      warnings.push('operator 为零地址，部署后需由 Owner 调用 setOperator(...) 方可启用服务器自动执行');
    }
    const cfg = parseFlashLoopGuardConfigInput(raw.guardConfig);
    return {
      action,
      to: null,
      value: '0',
      data: encodeFlashLoopDeployData(owner, operator, cfg),
      method: 'constructor(address,address,GuardConfig)',
      description: `部署 ApyxFlashLoopVault（Owner=${owner}，Operator=${operator}，LTV硬顶=${(cfg.ownerMaxLtvBps / 100).toFixed(2)}%）`,
      warnings,
    };
  }

  const vault = resolveVault();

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

  if (action === 'setGuardConfig') {
    const cfg = parseFlashLoopGuardConfigInput(raw.guardConfig);
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetGuardConfigCall(cfg),
      method: 'setGuardConfig(GuardConfig)',
      description: `更新循环贷金库护栏（买折价>=${(cfg.minBuyDiscountBps / 100).toFixed(2)}%，LTV<=${(cfg.ownerMaxLtvBps / 100).toFixed(2)}%，总债上限=${formatRawUnits(cfg.ownerMaxTotalDebtUsdc, 6, 2)} USDC）`,
      warnings,
    };
  }

  if (action === 'setRouterEnabled') {
    if (typeof raw.allowParaswap !== 'boolean' || typeof raw.allowPendle !== 'boolean') {
      throw new ContractError(400, 'invalid_body', 'allowParaswap 与 allowPendle 均须为布尔值');
    }
    if (raw.allowPendle) {
      warnings.push('Pendle Router V4 为可升级 Diamond 代理合约，可随时由 Owner 关闭 allowPendle 熔断');
    }
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetRouterEnabledCall(raw.allowParaswap, raw.allowPendle),
      method: 'setRouterEnabled(bool,bool)',
      description: `设置外部路由器白名单开关（ParaSwap=${raw.allowParaswap}，Pendle=${raw.allowPendle}）`,
      warnings,
    };
  }

  if (action === 'setOperator') {
    const newOperator = requireAddr(raw.newOperator, 'newOperator', true);
    if (newOperator === vault) throw new ContractError(400, 'wallet_confusion', 'newOperator 不能与金库地址相同');
    if (ZERO_ADDR_RE.test(newOperator)) warnings.push('将 operator 设为零地址会立即撤销服务器自动执行权限');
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
    const withdrawCollateralApy = parseRawUintInput(raw.withdrawCollateralApy, 'withdrawCollateralApy', false);
    const minUsdcOut = parseRawUintInput(raw.minUsdcOut, 'minUsdcOut', true);
    const deadlineBlock = parseRawUintInput(raw.deadlineBlock, 'deadlineBlock', false);
    let routerCode;
    try {
      routerCode = normalizeFlashLoopRouterMode(raw.routerMode as 0 | 1 | 2 | 'direct' | 'paraswap' | 'pendle');
    } catch {
      throw new ContractError(400, 'invalid_router', 'routerMode 须为 direct / paraswap / pendle（或 0 / 1 / 2）');
    }
    const routerData = (typeof raw.routerData === 'string' && raw.routerData.trim() ? raw.routerData.trim() : '0x') as Hex;
    warnings.push('ownerDeLoop 将绕过 paused、CR 与最低卖价护栏，仅守 minUsdcOut，请核对滑点与截止块高');
    try {
      return {
        action,
        to: vault,
        value: '0',
        data: encodeOwnerDeLoopCall({
          repayShares,
          withdrawCollateralApy,
          minUsdcOut,
          routerMode: routerCode,
          routerData,
          deadlineBlock,
        }),
        method: 'ownerDeLoop(uint256,uint256,uint256,uint8,bytes,uint256)',
        description: `冷钱包应急单块平仓解杠杆（撤押 ${formatRawUnits(withdrawCollateralApy, 18, 4)} apyUSD，最低收回 ${formatRawUnits(minUsdcOut, 6, 2)} USDC）`,
        warnings,
      };
    } catch (error) {
      throw new ContractError(400, 'invalid_body', error instanceof Error ? error.message : 'ownerDeLoop 参数无效');
    }
  }

  if (action === 'ownerRepay') {
    const assets = raw.assets !== undefined ? parseRawUintInput(raw.assets, 'assets', true) : 0n;
    const shares = raw.shares !== undefined ? parseRawUintInput(raw.shares, 'shares', true) : 0n;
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
        ? `用金库余额向 Morpho 直接还债 ${formatRawUnits(assets, 6, 4)} USDC`
        : `用金库余额向 Morpho 直接偿还 ${shares.toString()} borrowShares`,
      warnings,
    };
  }

  if (action === 'ownerWithdrawCollateral') {
    const to = requireAddr(raw.to, 'to');
    const assets = raw.amount !== undefined && typeof raw.amount === 'string' && raw.amount.trim()
      ? parseDecimalToRaw(raw.amount.trim(), APYX_DECIMALS.apyUsd)
      : parseRawUintInput(raw.assets ?? raw.amountRaw, 'assets', false);
    if (assets <= 0n || assets > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取抵押品数量无效');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeOwnerWithdrawCollateralCall(assets, to),
      method: 'ownerWithdrawCollateral(uint256,address)',
      description: `从 Morpho 提取 ${formatRawUnits(assets, 18, 4)} apyUSD 抵押品至 ${to}`,
      warnings,
    };
  }

  if (action === 'ownerStartUnlock') {
    const apyShares = raw.amount !== undefined && typeof raw.amount === 'string' && raw.amount.trim()
      ? parseDecimalToRaw(raw.amount.trim(), APYX_DECIMALS.apyUsd)
      : parseRawUintInput(raw.apyShares ?? raw.amountRaw, 'apyShares', false);
    if (apyShares <= 0n || apyShares > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '解锁 apyUSD 份额无效');
    warnings.push('apyUSD 解锁会立即扣除 0.10% 不可退预付费并铸造灵魂绑定 ERC-721 UnlockReceipt（无 cancel，硬锁 3 天，Day3 费率 2.60% -> Day20 降至 0.10%）');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeOwnerStartUnlockCall(apyShares),
      method: 'ownerStartUnlock(uint256)',
      description: `发起 ${formatRawUnits(apyShares, 18, 4)} apyUSD 链上赎回解锁（铸造 UnlockReceipt 至金库托管）`,
      warnings,
    };
  }

  if (action === 'ownerClaimUnlock') {
    const tokenId = parseRawUintInput(raw.tokenId, 'tokenId', true);
    const receiver = requireAddr(raw.receiver, 'receiver');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeOwnerClaimUnlockCall(tokenId, receiver),
      method: 'ownerClaimUnlock(uint256,address)',
      description: `提取 UnlockReceipt #${tokenId.toString()} 对应的净 apxUSD 至 ${receiver}`,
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
    return { action, to: vault, value: '0', data: encodeAcceptOwnershipCall(), method: 'acceptOwnership()', description: '新冷钱包确认接管 ApyxFlashLoopVault 所有权', warnings };
  }
  if (action === 'cancelOwnershipTransfer') {
    return { action, to: vault, value: '0', data: encodeCancelOwnershipTransferCall(), method: 'cancelOwnershipTransfer()', description: '取消待确认的所有权转移', warnings };
  }

  throw new ContractError(400, 'unsupported_action', `不支持的循环贷金库 Owner 操作：${action}`);
}
