// Apyx 专用以太坊主网钱包管理（EOA 兼容模式与 ERC-1271 Vault 冷热分权模式）、余额/授权读取与严格白名单交易发送（docs/apyx.md 第 6.3 节）。
// 强安全边界：
// 1) 热钱包私钥（eoa.privateKey 或 vault.operatorPrivateKey）与可选自定义 RPC 存在数据目录 apyx-wallet.json（0o600 原子替换，启动与移除自动清理 .tmp）；
// 2) 与本平台全部 ASTER 账户/签名地址及 MEV 热钱包双向动态互斥；Vault 模式下严禁 operator == vault 或 operator == owner 或 vault == owner；
// 3) 链上交易白名单硬锁：
//    - EOA 模式仅允许 chainId=1、value=0、to∈{USDC, apxUSD}、data=approve(GPv2VaultRelayer, boundedAmount)；
//    - Vault 模式严禁服务器签发 ERC-20 approve/提币/改参，仅允许 operator 调用 vaultAddress 的 invalidateCowOrders / bumpOrderEpoch / emergencyPause；
// 4) 任何返回值、报错、日志绝不带私钥或完整自定义 RPC URL。
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import {
  checkedBlockNumber as receiptBlockHeight, FinalityProofPending as ReceiptAncestryPending,
  parseFinalityBlockHeader as parseApyxBlockHeader, resolveFinalizedAncestor, type FinalityBlockHeader as ReceiptBlock, type FinalityCursor,
} from '../chain-finality.ts';
import { validTradeRequestId } from '../trade-request.ts';
import {
  abiEncode,
  addressOf,
  eventTopic,
  isAddress,
  lower,
  quantity,
  selector,
  signTransaction,
  toQuantity,
  type Eip1559Transaction,
  type Hex,
} from '../mev/codec.ts';
import { COW_TRADE_BLOCK_LOOKBACK, cowSettlementBlock, cowTradeBlockHash, type CowProofProgress } from './cow-finality.ts';
import { createRpc, RpcError, unwrap, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeRoundData,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeCall,
  encodeUint256,
  type Multicall3Call,
  type Multicall3Result,
} from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  APYX_VAULT_KNOWN_FILE,
  APYX_VAULT_SETUP_FILE,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  validEthRpcUrl,
} from './contracts.ts';
import { encodeCowFilledAmountCall, unpackCowOrderUid } from './cow-eip712.ts';
import type { ApyxApproveTxRecord, ApyxVaultTxKind, ApyxVaultTxRecord, ApyxWalletMode } from './exec-types.ts';
import { VAULT_RUNTIME_CODE } from './vault-artifact.ts';
import { rebuildLegacyVaultDeploymentData } from './legacy-vault-deploy.ts';
import { computeCreateAddress } from './vault-proof.ts';
export { computeCreateAddress } from './vault-proof.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  VAULT_MAX_APX_APPROVAL,
  VAULT_MAX_INVALIDATE_BATCH,
  VAULT_MAX_USDC_APPROVAL,
  VAULT_REASON_LABELS,
  classifyVaultRuntime,
  decodeVaultState,
  encodeAcceptOwnershipCall,
  encodeApproveRelayerCall,
  encodeBumpOrderEpochCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeGetVaultStateCall,
  encodeInspectOrderCall,
  encodeInvalidateCowOrdersCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeRevokeRelayerApprovalsCall,
  encodeSetGuardConfigCall,
  encodeSetOperatorCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeVaultDeploymentData,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  validateGuardConfig,
  vaultDeploymentDigest,
  type VaultGuardConfig,
} from './vault-deploy.ts';

export type ApyxApproveToken = 'USDC' | 'apxUSD';

/** 有界授权硬上限：绝不自动签发 uint256.max 无限授权。 */
export const MAX_APPROVE_USDC_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.usdc);
export const MAX_APPROVE_APX_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.apxUsd);
/** 单笔简单合约交易（approve / bumpOrderEpoch / emergencyPause）允许的最大 Gas 费上限（0.02 ETH）。 */
export const MAX_APPROVE_FEE_WEI = 20_000_000_000_000_000n;
export const MAX_APPROVE_GAS_LIMIT = 120_000n;
export const MAX_VAULT_SIMPLE_GAS_LIMIT = 150_000n;
export const MAX_VAULT_INVALIDATE_BASE_GAS = 120_000n;
export const MAX_VAULT_INVALIDATE_PER_ORDER_GAS = 65_000n;
export const MAX_VAULT_OP_FEE_WEI = 50_000_000_000_000_000n;
export const DEFAULT_APPROVE_PRIORITY_FEE_WEI = 1_500_000_000n; // 1.5 gwei
/** ApyxCowVault 主网合约部署硬上限（运行字节码 ~15.1KB，实测消耗 ~3.5M Gas；最坏费用硬顶 0.25 ETH）。 */
export const MAX_VAULT_DEPLOY_GAS_LIMIT = 5_500_000n;
export const MAX_VAULT_DEPLOY_FEE_WEI = 250_000_000_000_000_000n;
export const EST_VAULT_DEPLOY_GAS_FALLBACK = 3_600_000n;
export const VAULT_DEPLOY_REDEPLOY_AFTER_MS = 5 * 60_000;
export const VAULT_DEPLOY_MISSING_LIMIT = 3;
export const VAULT_ADOPT_SCAN = 16;
export const VAULT_ADOPT_BATCH = 4;

export interface SerializedVaultGuardConfig {
  minOracleCr: string;
  maxOracleCr: string;
  maxOracleStaleSec: number;
  ownerMaxBuyPrice: string;
  minBuyDiscountBps: number;
  maxOrderDuration: number;
  allowSellOrders: boolean;
  ownerMinSellPrice: string;
  minSellCrRatioBps: number;
}

export interface ApyxPendingVaultDeployTx {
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

export interface ApyxPendingVaultDeploy extends ApyxPendingVaultDeployTx {
  previous?: ApyxPendingVaultDeployTx;
  earlierHashes?: string[];
}

/** 未完成部署前的独立暂存文件（apyx-vault-setup.json，0o600）；转正后写标准 apyx-wallet.json 并删除本文件，保证无损回滚 v0.194.0。 */
export interface ApyxVaultSetupFile {
  setupId: string;
  operatorPrivateKey: string;
  expectedOwner: string;
  guardConfig: SerializedVaultGuardConfig;
  rpcUrl?: string;
  deploy?: ApyxPendingVaultDeploy;
  createdAt: number;
}

type StoredVaultSetup = Omit<ApyxVaultSetupFile, 'setupId'> & { setupId?: string };
const SETUP_ID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|legacy-[0-9a-f]{64})$/;

/** 已知金库线索（apyx-vault-known.json，不含私钥）：同一 Operator + Owner 重录时直接沿用历史金库，避免重复花部署 Gas。 */
interface VaultIdentity {
  operator: string;
  owner: string;
  vaultAddress: string;
}

interface VaultDeploymentHint extends VaultIdentity {
  hashes: string[];
}

export interface ApyxVaultKnownFile extends VaultIdentity {
  creationTxHash?: string;
  updatedAt: number;
  pendingDeployments?: VaultDeploymentHint[];
}

export interface ApyxVaultSetupOnchainStatus {
  chainId: number;
  blockNumber: number;
  ethWei: string;
  nonce: number;
  estDeployGas: string;
  estDeployFeeWei: string;
  gasEstimated: boolean;
  checkedAt: number;
}

export interface PlannedVaultDeployTx {
  operatorAddress: string;
  expectedOwner: string;
  expectedVaultAddress: string;
  guardConfig: VaultGuardConfig;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  balanceWei: string;
  tx: Eip1559Transaction;
}

export interface SignedVaultDeployTx extends PlannedVaultDeployTx {
  hash: Hex;
  raw: Hex;
}

export interface ApyxEoaWalletFile {
  mode?: 'eoa';
  privateKey: string;
  rpcUrl?: string;
}

export interface ApyxVaultWalletFile {
  mode: 'vault';
  operatorPrivateKey: string;
  vaultAddress: string;
  expectedOwner?: string;
  creationTxHash?: string;
  rpcUrl?: string;
}

export type ApyxWalletFile = ApyxEoaWalletFile | ApyxVaultWalletFile;

export interface ApyxOnchainVaultState {
  vaultAddress: string;
  codeVerified: boolean;
  creationVerified: boolean;
  creationHeight: number | null;
  legacy: boolean;
  codeHashMismatch: boolean;
  owner: string | null;
  pendingOwner: string | null;
  operator: string | null;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paused: boolean | null;
  orderEpoch: string | null;
  minOracleCrRaw: string | null;
  maxOracleCrRaw: string | null;
  maxOracleStaleSec: number | null;
  ownerMaxBuyPriceRaw: string | null;
  minBuyDiscountBps: number | null;
  maxOrderDuration: number | null;
  allowSellOrders: boolean | null;
  ownerMinSellPriceRaw: string | null;
  minSellCrRatioBps: number | null;
  oracleCrRaw: string | null;
  oracleUpdatedAtSec: number | null;
  oracleValid: boolean | null;
  vaultEthWei: string | null;
  checkedAt: number;
  error: string | null;
}

export interface ApyxOnchainWalletState {
  address: string;
  chainId: number;
  blockNumber: number;
  blockTimestamp: number;
  nonce: number;
  ethWei: string;
  usdcBalanceRaw: string;
  apxBalanceRaw: string;
  usdcAllowanceRaw: string;
  apxAllowanceRaw: string;
  checkedAt: number;
}

export type VaultOperatorTxAction =
  | { kind: 'invalidate_orders'; orderUids: readonly string[] }
  | { kind: 'bump_epoch' }
  | { kind: 'emergency_pause' };

export interface PlannedVaultOperatorTx {
  kind: ApyxVaultTxKind;
  vaultAddress: string;
  operatorAddress: string;
  orderUids: string[];
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  maxFeeWeiCap: string;
  maxGasLimitCap: string;
  tx: Eip1559Transaction;
}

export interface SignedVaultOperatorTx extends PlannedVaultOperatorTx {
  hash: Hex;
  raw: Hex;
}

export interface PlannedApproveTx {
  token: ApyxApproveToken;
  tokenAddress: string;
  spender: string;
  amountRaw: string;
  nonce: number;
  gasLimit: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  worstFeeWei: string;
  tx: Eip1559Transaction;
}

export interface SignedApproveTx extends PlannedApproveTx {
  hash: Hex;
  raw: Hex;
}

export interface ApproveReceiptStatus {
  state: 'pending' | 'confirmed' | 'reverted' | 'replaced';
  detail?: string;
  blockNumber: number | null;
  blockHash: string | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
}

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDR_RE = /^0x0{40}$/i;
const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const RELAYER_LOWER = lower(COW_CONTRACTS.vaultRelayer);
const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);
const CR_ORACLE_LOWER = lower(APYX_CONTRACTS.crOracle);
const MULTICALL3_LOWER = lower(APYX_CONTRACTS.multicall3);

export function walletModeOf(wallet: ApyxWalletFile): ApyxWalletMode {
  return wallet.mode === 'vault' ? 'vault' : 'eoa';
}

export function walletOperatorPrivateKey(wallet: ApyxWalletFile): string {
  return wallet.mode === 'vault' ? wallet.operatorPrivateKey : wallet.privateKey;
}

export function walletOperatorAddress(wallet: ApyxWalletFile): string {
  return lower(addressOf(walletOperatorPrivateKey(wallet)));
}

export function walletTradingAddress(wallet: ApyxWalletFile): string {
  return wallet.mode === 'vault' ? lower(wallet.vaultAddress) : walletOperatorAddress(wallet);
}

export function walletVaultAddress(wallet: ApyxWalletFile): string | null {
  return wallet.mode === 'vault' ? lower(wallet.vaultAddress) : null;
}

export function walletExpectedOwner(wallet: ApyxWalletFile): string | null {
  return wallet.mode === 'vault' && wallet.expectedOwner ? lower(wallet.expectedOwner) : null;
}

function isNonZeroAddress(addr: unknown): addr is string {
  return isAddress(addr) && !ZERO_ADDR_RE.test(addr);
}

function validWalletObject(value: unknown): value is ApyxWalletFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;

  if (raw.mode === undefined || raw.mode === 'eoa') {
    if (keys.some(k => k !== 'mode' && k !== 'privateKey' && k !== 'rpcUrl')) return false;
    if (typeof raw.privateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.privateKey)) return false;
    try { addressOf(raw.privateKey); } catch { return false; }
    return true;
  }

  if (raw.mode === 'vault') {
    if (keys.some(k => !['mode', 'operatorPrivateKey', 'vaultAddress', 'expectedOwner', 'creationTxHash', 'rpcUrl'].includes(k))) return false;
    if (raw.creationTxHash !== undefined && (typeof raw.creationTxHash !== 'string' || !HASH_RE.test(raw.creationTxHash))) return false;
    if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
    if (!isNonZeroAddress(raw.vaultAddress)) return false;
    let opAddr: string;
    try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
    if (opAddr === lower(raw.vaultAddress)) return false;
    if (raw.expectedOwner !== undefined) {
      if (!isNonZeroAddress(raw.expectedOwner)) return false;
      const expOwner = lower(raw.expectedOwner);
      if (expOwner === opAddr || expOwner === lower(raw.vaultAddress)) return false;
    }
    return true;
  }

  return false;
}

/** 清理写入钱包文件时可能残留的临时文件。 */
export function cleanApyxWalletTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (name.startsWith(`${APYX_WALLET_FILE}.`) && name.endsWith('.tmp')) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

/** 读取数据目录中的 apyx-wallet.json；不存在返回 null，损坏则抛不含内容的安全错。 */
export function readApyxWallet(dir: string): ApyxWalletFile | null {
  let text: string;
  try { text = readFileSync(join(dir, APYX_WALLET_FILE), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`无法读取 ${APYX_WALLET_FILE}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${APYX_WALLET_FILE} 不是有效的 JSON`); }
  if (!validWalletObject(parsed)) throw new Error(`${APYX_WALLET_FILE} 格式无效`);
  return parsed;
}

/** 以 0o600 权限先写临时文件并 fsync，再原子 rename 覆盖目标文件。 */
export function writeApyxWallet(dir: string, wallet: ApyxWalletFile): void {
  if (!validWalletObject(wallet)) throw new Error('无效的热钱包数据');
  const file = join(dir, APYX_WALLET_FILE);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(wallet)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`无法写入 ${APYX_WALLET_FILE}：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
}

export function removeApyxWallet(dir: string): void {
  rmSync(join(dir, APYX_WALLET_FILE), { force: true });
  cleanApyxWalletTemps(dir);
}

export function serializeVaultGuardConfig(cfg: VaultGuardConfig): SerializedVaultGuardConfig {
  const valid = validateGuardConfig(cfg);
  return {
    minOracleCr: valid.minOracleCr.toString(),
    maxOracleCr: valid.maxOracleCr.toString(),
    maxOracleStaleSec: valid.maxOracleStaleSec,
    ownerMaxBuyPrice: valid.ownerMaxBuyPrice.toString(),
    minBuyDiscountBps: valid.minBuyDiscountBps,
    maxOrderDuration: valid.maxOrderDuration,
    allowSellOrders: valid.allowSellOrders,
    ownerMinSellPrice: valid.ownerMinSellPrice.toString(),
    minSellCrRatioBps: valid.minSellCrRatioBps,
  };
}

export function deserializeVaultGuardConfig(raw: SerializedVaultGuardConfig): VaultGuardConfig {
  return parseGuardConfigInput(raw);
}

/** 部署意图只取构造 calldata，允许同一部署按原 nonce 提高 Gas 费用。 */
export function vaultDeployIntentHash(operator: string, expectedOwner: string, guardConfig: SerializedVaultGuardConfig): Hex {
  const data = encodeVaultDeploymentData(lower(expectedOwner), lower(operator), deserializeVaultGuardConfig(guardConfig));
  return vaultDeploymentDigest(data);
}

/** 只在本地核对既有部署哈希。原暂存早于 SQLite 记录时，仍能验证该私钥、Owner 和构造参数的归属。 */
function matchesStoredVaultData(previous: ApyxPendingVaultDeployTx, operatorKey: string, operator: string, data: Hex): boolean {
  const gasLimit = BigInt(previous.gasLimit), maxFeePerGas = BigInt(previous.maxFeePerGas);
  const maxPriorityFeePerGas = BigInt(previous.maxPriorityFeePerGas);
  if (lower(previous.expectedVaultAddress) !== computeCreateAddress(operator, previous.nonce) || gasLimit <= 0n ||
      gasLimit > MAX_VAULT_DEPLOY_GAS_LIMIT || maxFeePerGas <= 0n || gasLimit * maxFeePerGas > MAX_VAULT_DEPLOY_FEE_WEI ||
      maxPriorityFeePerGas < 0n || maxPriorityFeePerGas > maxFeePerGas) return false;
  const original = { chainId: ETH_MAINNET_CHAIN_ID, to: null, value: 0n, nonce: BigInt(previous.nonce),
    gasLimit, maxFeePerGas, maxPriorityFeePerGas, data };
  return signTransaction(original, operatorKey).hash === lower(previous.hash);
}

/** 加价须保持当前创建数据，不能将旧合约部署替换成新版。 */
export function matchesStoredVaultDeployment(previous: ApyxPendingVaultDeployTx, operatorKey: string, owner: string, guard: VaultGuardConfig): boolean {
  const operator = lower(addressOf(operatorKey));
  return matchesStoredVaultData(previous, operatorKey, operator, encodeVaultDeploymentData(owner, operator, guard));
}

/** 恢复占号时保存实际签过的版本和参数的摘要，供后续与新签发意图逐字节区分。 */
export function storedVaultDeploymentIntentHash(previous: ApyxPendingVaultDeployTx, operatorKey: string, owner: string, guard: VaultGuardConfig): Hex | null {
  const operator = lower(addressOf(operatorKey));
  const current = encodeVaultDeploymentData(owner, operator, guard);
  if (matchesStoredVaultData(previous, operatorKey, operator, current)) return vaultDeploymentDigest(current);
  const legacy = rebuildLegacyVaultDeploymentData(owner, operator, guard);
  return matchesStoredVaultData(previous, operatorKey, operator, legacy) ? vaultDeploymentDigest(legacy) : null;
}

function validPendingDeployTx(value: unknown, operatorAddr: string): value is ApyxPendingVaultDeployTx {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const tx = value as Record<string, unknown>;
  const allowedKeys = new Set([
    'nonce',
    'hash',
    'expectedVaultAddress',
    'gasLimit',
    'maxFeePerGas',
    'maxPriorityFeePerGas',
    'at',
    'requestId',
    'subject',
    'payloadHash',
    'previous',
    'earlierHashes',
  ]);
  if (Object.keys(tx).some(k => !allowedKeys.has(k))) return false;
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

function validVaultSetupObject(value: unknown): value is StoredVaultSetup {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const allowedKeys = new Set(['setupId', 'operatorPrivateKey', 'expectedOwner', 'guardConfig', 'rpcUrl', 'deploy', 'createdAt']);
  if (Object.keys(raw).some(k => !allowedKeys.has(k))) return false;
  if (raw.setupId !== undefined && (typeof raw.setupId !== 'string' || !SETUP_ID_RE.test(raw.setupId))) return false;
  if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
  let opAddr: string;
  try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
  if (!isNonZeroAddress(raw.expectedOwner)) return false;
  if (lower(raw.expectedOwner) === opAddr) return false;
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt <= 0) return false;
  try { parseGuardConfigInput(raw.guardConfig); } catch { return false; }
  if (raw.deploy !== undefined) {
    if (!validPendingDeployTx(raw.deploy, opAddr)) return false;
    const earlier = (raw.deploy as ApyxPendingVaultDeploy).earlierHashes;
    if (earlier !== undefined && (!Array.isArray(earlier) || !earlier.every(h => typeof h === 'string' && HASH_RE.test(h)))) return false;
    const prev = (raw.deploy as ApyxPendingVaultDeploy).previous;
    if (prev !== undefined) {
      if (!validPendingDeployTx(prev, opAddr)) return false;
      if (prev.nonce !== (raw.deploy as ApyxPendingVaultDeploy).nonce) return false;
      if ('previous' in prev && (prev as Record<string, unknown>).previous !== undefined) return false;
    }
  }
  return true;
}

export function hasApyxWalletFile(dir: string): boolean {
  return existsSync(join(dir, APYX_WALLET_FILE));
}

export function hasApyxVaultSetupFile(dir: string): boolean {
  return existsSync(join(dir, APYX_VAULT_SETUP_FILE));
}

export function cleanApyxVaultSetupTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (
      (name.startsWith(`${APYX_VAULT_SETUP_FILE}.`) || name.startsWith(`${APYX_VAULT_KNOWN_FILE}.`))
      && name.endsWith('.tmp')
    ) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function normalizePendingDeployTx(tx: ApyxPendingVaultDeployTx): ApyxPendingVaultDeployTx {
  return {
    ...tx,
    hash: tx.hash.toLowerCase(),
    expectedVaultAddress: lower(tx.expectedVaultAddress),
  };
}

export function readApyxVaultSetup(dir: string): ApyxVaultSetupFile | null {
  let text: string;
  try { text = readFileSync(join(dir, APYX_VAULT_SETUP_FILE), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`无法读取 ${APYX_VAULT_SETUP_FILE}`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error(`${APYX_VAULT_SETUP_FILE} 不是有效的 JSON`); }
  if (!validVaultSetupObject(parsed)) throw new Error(`${APYX_VAULT_SETUP_FILE} 格式无效`);
  // 旧暂存没有代次。仅从不随 RPC 或广播变化的公开字段派生，重启和后续写盘沿用同一标识。
  const setupId = parsed.setupId ?? 'legacy-' + createHash('sha256').update(JSON.stringify([
    parsed.createdAt, lower(addressOf(parsed.operatorPrivateKey)), lower(parsed.expectedOwner),
    serializeVaultGuardConfig(deserializeVaultGuardConfig(parsed.guardConfig)),
  ])).digest('hex');
  const normalizedDeploy: ApyxPendingVaultDeploy | undefined = parsed.deploy
    ? {
      ...normalizePendingDeployTx(parsed.deploy),
      ...(parsed.deploy.previous ? { previous: normalizePendingDeployTx(parsed.deploy.previous) } : {}),
    }
    : undefined;
  return {
    ...parsed,
    setupId,
    expectedOwner: lower(parsed.expectedOwner),
    ...(normalizedDeploy ? { deploy: normalizedDeploy } : {}),
  };
}

export function writeApyxVaultSetup(dir: string, setup: ApyxVaultSetupFile): void {
  if (!validVaultSetupObject(setup) || !setup.setupId) throw new Error('无效的金库部署暂存数据');
  const file = join(dir, APYX_VAULT_SETUP_FILE);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(setup)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`无法写入 ${APYX_VAULT_SETUP_FILE}：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
}

export function removeApyxVaultSetup(dir: string): void {
  rmSync(join(dir, APYX_VAULT_SETUP_FILE), { force: true });
  cleanApyxVaultSetupTemps(dir);
}

function vaultIdentity(value: unknown): VaultIdentity {
  const raw = value as Partial<VaultIdentity> | null;
  if (!raw || !isNonZeroAddress(raw.operator) || !isNonZeroAddress(raw.owner) || !isNonZeroAddress(raw.vaultAddress)) {
    throw new Error('金库线索的地址无效');
  }
  const operator = lower(raw.operator), owner = lower(raw.owner), vaultAddress = lower(raw.vaultAddress);
  if (operator === owner || operator === vaultAddress || owner === vaultAddress) throw new Error('金库线索的角色重合');
  return { operator, owner, vaultAddress };
}

export function readApyxVaultKnown(dir: string): ApyxVaultKnownFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(dir, APYX_VAULT_KNOWN_FILE), 'utf8')) as Record<string, unknown>;
    const identity = vaultIdentity(raw);
    if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)
        || (raw.creationTxHash !== undefined && (typeof raw.creationTxHash !== 'string' || !HASH_RE.test(raw.creationTxHash)))
        || (raw.pendingDeployments !== undefined && !Array.isArray(raw.pendingDeployments))) {
      throw new Error('金库线索格式无效');
    }
    const pendingDeployments = (raw.pendingDeployments ?? []).map((entry: VaultDeploymentHint) => {
      const ids = vaultIdentity(entry);
      if (!Array.isArray(entry.hashes) || !entry.hashes.every(h => typeof h === 'string' && HASH_RE.test(h))) throw new Error('金库创建哈希无效');
      return { ...ids, hashes: [...new Set(entry.hashes.map(lower))] };
    });
    return {
      ...identity, updatedAt: raw.updatedAt,
      ...(raw.creationTxHash ? { creationTxHash: lower(raw.creationTxHash) } : {}),
      ...(pendingDeployments.length ? { pendingDeployments } : {}),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ContractError(500, 'vault_history_unreadable', '无法读取已有金库线索，请核对线索文件后再试');
  }
}

export function pendingVaultHashes(deploy: ApyxPendingVaultDeploy): string[] {
  return [...new Set([deploy.hash, ...(deploy.previous ? [deploy.previous.hash] : []), ...(deploy.earlierHashes ?? [])].map(lower))];
}

function deploymentHints(known: ApyxVaultKnownFile | null): VaultDeploymentHint[] {
  if (!known) return [];
  return [{ ...vaultIdentity(known), hashes: known.creationTxHash ? [known.creationTxHash] : [] }, ...(known.pendingDeployments ?? [])];
}

/** 旧版顶层字段保留最近的可信绑定。以后备线索记录其他地址及其全部替换哈希，核验后才提升为主绑定。 */
export function writeApyxVaultKnown(dir: string, known: ApyxVaultKnownFile, pendingHashes?: readonly string[]): void {
  let old: ApyxVaultKnownFile | null;
  try { old = readApyxVaultKnown(dir); } catch (error) {
    if (pendingHashes) throw error;
    return; // 已绑定钱包也保存创建哈希。不可读的历史线索保持原样。
  }
  const incoming = { ...vaultIdentity(known), updatedAt: known.updatedAt, creationTxHash: known.creationTxHash && lower(known.creationTxHash) };
  const primary = !incoming.creationTxHash && old?.creationTxHash ? old : incoming;
  const hints = new Map<string, VaultDeploymentHint>();
  for (const item of [...deploymentHints(old), { ...vaultIdentity(incoming), hashes: pendingHashes ?? (incoming.creationTxHash ? [incoming.creationTxHash] : []) }]) {
    if (item.vaultAddress === primary.vaultAddress && (primary.creationTxHash || !item.hashes.length)) continue;
    const key = [item.operator, item.owner, item.vaultAddress].join('/');
    hints.set(key, { ...vaultIdentity(item), hashes: [...new Set([...(hints.get(key)?.hashes ?? []), ...item.hashes.map(lower)])] });
  }
  const saved = { ...vaultIdentity(primary), updatedAt: primary.updatedAt, creationTxHash: primary.creationTxHash,
    ...(hints.size ? { pendingDeployments: [...hints.values()] } : {}) };
  const file = join(dir, APYX_VAULT_KNOWN_FILE);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(temp, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(saved)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
    if (pendingHashes) throw new ContractError(500, 'vault_history_write_failed', '无法原子保存金库部署线索，已保留向导和原记录');
  }
}

/** 仅返回脱敏后的 RPC 主机名（绝不泄露服务商路径密钥）。 */
export function walletRpcHost(rpcUrl: string | undefined): string {
  if (!rpcUrl) return '默认公共以太坊节点';
  try { return new URL(rpcUrl).hostname; } catch { return '自定义以太坊节点'; }
}

export function resolveWalletRpcUrl(wallet: { rpcUrl?: string } | null): string {
  if (wallet?.rpcUrl && validEthRpcUrl(wallet.rpcUrl)) return wallet.rpcUrl;
  const envUrl = process.env.APYX_ETH_RPC_URL?.trim();
  if (envUrl && validEthRpcUrl(envUrl)) return envUrl;
  return DEFAULT_ETH_RPC_URLS[0];
}

export interface ParsedApyxWalletSetup {
  wallet: ApyxWalletFile;
  mode: ApyxWalletMode;
  address: string;
  operatorAddress: string;
  tradingAddress: string;
  vaultAddress: string | null;
  expectedOwner: string | null;
}

function parseOptionalRpcUrlField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !validEthRpcUrl(raw.trim())) {
    throw new ContractError(400, 'invalid_rpc', '以太坊主网 RPC 地址须为 https://（本机或内网自建节点允许 http://），且不可含账号密码');
  }
  return raw.trim();
}

function normalizePrivateKeyInput(rawKey: unknown, label = '私钥'): { privateKey: string; address: string } {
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

/** 校验页面录入热钱包/金库配置，并强制拒绝与 ASTER / MEV 等模块或 Owner/Vault 地址混用。 */
export function parseApyxWalletSetup(body: unknown, otherWallets: readonly string[]): ParsedApyxWalletSetup {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const modeInput = raw.mode;
  if (modeInput !== undefined && modeInput !== 'eoa' && modeInput !== 'vault') {
    throw new ContractError(400, 'invalid_wallet_mode', '钱包模式须为 eoa 或 vault');
  }
  const mode: ApyxWalletMode = modeInput === 'vault' ? 'vault' : 'eoa';
  const rpcUrl = parseOptionalRpcUrlField(raw.rpcUrl);

  if (mode === 'eoa') {
    for (const k of Object.keys(raw)) {
      if (k !== 'mode' && k !== 'privateKey' && k !== 'rpcUrl') {
        throw new ContractError(400, 'unknown_field', `EOA 钱包配置包含不支持的字段：${k}`);
      }
    }
    const { privateKey, address } = normalizePrivateKeyInput(raw.privateKey, '热钱包私钥');
    if (otherWallets.some(addr => isAddress(addr) && lower(addr) === address)) {
      throw new ContractError(409, 'wallet_shared', '该热钱包地址已被本平台其他模块（ASTER 或 MEV）占用，Apyx 执行必须使用独立专用热钱包');
    }
    const wallet: ApyxEoaWalletFile = { ...(modeInput === 'eoa' ? { mode: 'eoa' } : {}), privateKey, ...(rpcUrl ? { rpcUrl } : {}) };
    return {
      wallet,
      mode: 'eoa',
      address,
      operatorAddress: address,
      tradingAddress: address,
      vaultAddress: null,
      expectedOwner: null,
    };
  }

  for (const k of Object.keys(raw)) {
    if (!['mode', 'operatorPrivateKey', 'vaultAddress', 'expectedOwner', 'creationTxHash', 'rpcUrl'].includes(k)) {
      throw new ContractError(400, 'unknown_field', `Vault 配置包含不支持的字段：${k}`);
    }
  }
  const { privateKey: operatorPrivateKey, address: operatorAddress } = normalizePrivateKeyInput(raw.operatorPrivateKey, 'Operator 热钱包私钥');
  if (typeof raw.vaultAddress !== 'string' || !isNonZeroAddress(raw.vaultAddress.trim())) {
    throw new ContractError(400, 'invalid_vault_address', '金库合约地址须为有效的非零以太坊地址');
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
      throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Owner 冷钱包地址不能与 Operator 或 Vault 金库地址重合');
    }
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === operatorAddress)) {
    throw new ContractError(409, 'wallet_shared', '该 Operator 热钱包地址已被本平台其他模块（ASTER 或 MEV）占用，Apyx 执行必须使用独立专用热钱包');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === vaultAddress)) {
    throw new ContractError(409, 'wallet_shared', 'Vault 金库地址不能与本平台其他模块地址冲突');
  }
  if (!expectedOwner) throw new ContractError(400, 'invalid_owner_address', '绑定金库必须填写预期冷钱包地址 expectedOwner');
  const creationTxHash = typeof raw.creationTxHash === 'string' ? raw.creationTxHash.trim().toLowerCase() : undefined;
  if (raw.creationTxHash !== undefined && (!creationTxHash || !HASH_RE.test(creationTxHash))) {
    throw new ContractError(400, 'invalid_creation_hash', '请输入有效的金库创建交易哈希');
  }
  const wallet: ApyxVaultWalletFile = {
    mode: 'vault',
    operatorPrivateKey,
    vaultAddress,
    expectedOwner,
    ...(creationTxHash ? { creationTxHash } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
  };
  return {
    wallet,
    mode: 'vault',
    address: vaultAddress,
    operatorAddress,
    tradingAddress: vaultAddress,
    vaultAddress,
    expectedOwner,
  };
}

export function parseApyxWalletRpc(body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (k !== 'rpcUrl') throw new ContractError(400, 'unknown_field', '请求体包含不支持的字段');
  }
  if (raw.rpcUrl === null || raw.rpcUrl === undefined || raw.rpcUrl === '') return undefined;
  if (typeof raw.rpcUrl !== 'string' || !validEthRpcUrl(raw.rpcUrl.trim())) {
    throw new ContractError(400, 'invalid_rpc', '以太坊主网 RPC 地址须为 https://（本机或内网自建节点允许 http://），且不可含账号密码');
  }
  return raw.rpcUrl.trim();
}

/** 校验「一键部署新金库」第 1 步表单：冷钱包 Owner 地址 + 专用 Operator 代理热私钥 + 可选护栏与自定义主网 RPC。 */
export function parseVaultStageSetup(
  body: unknown,
  otherWallets: readonly string[],
  now: () => number = Date.now,
): { setup: ApyxVaultSetupFile; operatorAddress: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (k !== 'operatorPrivateKey' && k !== 'expectedOwner' && k !== 'guardConfig' && k !== 'rpcUrl') {
      throw new ContractError(400, 'invalid_body', `一键部署暂存包含未知字段：${k}`);
    }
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
    throw new ContractError(409, 'shared_wallet', '该 Operator 私钥已在本平台 ASTER / MEV / Aster 接针中使用，请使用专用热钱包');
  }
  const guardConfig = serializeVaultGuardConfig(parseGuardConfigInput(raw.guardConfig));
  const rpcUrl = parseOptionalRpcUrlField(raw.rpcUrl);
  return {
    operatorAddress,
    setup: {
      setupId: randomUUID(),
      operatorPrivateKey,
      expectedOwner,
      guardConfig,
      ...(rpcUrl ? { rpcUrl } : {}),
      createdAt: now(),
    },
  };
}

export function tokenContractFor(token: ApyxApproveToken): { address: string; decimals: number; maxApproveRaw: bigint } {
  if (token === 'USDC') {
    return { address: USDC_LOWER, decimals: APYX_DECIMALS.usdc, maxApproveRaw: MAX_APPROVE_USDC_RAW };
  }
  if (token === 'apxUSD') {
    return { address: APX_LOWER, decimals: APYX_DECIMALS.apxUsd, maxApproveRaw: MAX_APPROVE_APX_RAW };
  }
  throw new ContractError(400, 'invalid_token', '仅支持授权 USDC 或 apxUSD');
}

export function createEthMainnetRpc(url: string, options: { fetchImpl?: FetchLike; timeoutMs?: number; signal?: AbortSignal } = {}): RpcClient {
  return createRpc({
    url,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 8_000,
    signal: options.signal,
  });
}

function parseHexQuantity(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} 返回非十六进制数值`);
  }
  return quantity(value);
}

function decodeUintHex(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(value)) {
    throw new Error(`${label} 返回 ABI 数据无效`);
  }
  return decodeUint256(value, 0);
}

function decodeMcReply(value: unknown, expectedCount: number): Multicall3Result[] {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error('Multicall3 返回结果格式无效');
  }
  const results = decodeAggregate3(value);
  if (results.length !== expectedCount) {
    throw new Error(`Multicall3 返回条数不匹配（期望 ${expectedCount}，实际 ${results.length}）`);
  }
  return results;
}

function decodeMcUint(res: Multicall3Result | undefined, label: string): bigint {
  if (!res || !res.success) {
    throw new Error(`${label} Multicall 子调用失败`);
  }
  return decodeUintHex(res.returnData, label);
}

function decodeMcBlockHeader(
  blockRes: Multicall3Result | undefined,
  tsRes: Multicall3Result | undefined,
): { blockNumber: number; blockTimestamp: number } {
  const blockNumber = Number(decodeMcUint(blockRes, 'Multicall3.getBlockNumber'));
  const blockTsSec = Number(decodeMcUint(tsRes, 'Multicall3.getCurrentBlockTimestamp'));
  if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) {
    throw new Error('区块号超出安全整数范围');
  }
  if (!Number.isSafeInteger(blockTsSec) || blockTsSec <= 0 || !Number.isSafeInteger(blockTsSec * 1000)) {
    throw new Error('区块时间戳超出安全整数范围');
  }
  return { blockNumber, blockTimestamp: blockTsSec * 1000 };
}

/** 读取 EOA 热钱包以太坊主网链上状态（强制校验 chainId === 1），用 Multicall3.aggregate3 同块原子合并为 3 条 JSON-RPC batch。 */
export async function readOnchainWalletState(
  rpc: RpcClient,
  address: string,
  now = Date.now,
): Promise<ApyxOnchainWalletState> {
  const owner = lower(address);
  const ownerWord = encodeAddress(owner);
  const balCall = encodeCall(ABI_SELECTORS.balanceOf, [ownerWord]);
  const allowCall = encodeCall(ABI_SELECTORS.allowance, [ownerWord, encodeAddress(RELAYER_LOWER)]);
  const mcCalls: Multicall3Call[] = [
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getEthBalance, [ownerWord]) },
    { target: USDC_LOWER, allowFailure: false, callData: balCall },
    { target: APX_LOWER, allowFailure: false, callData: balCall },
    { target: USDC_LOWER, allowFailure: false, callData: allowCall },
    { target: APX_LOWER, allowFailure: false, callData: allowCall },
  ];
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getTransactionCount', params: [owner, 'latest'] },
    { method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: encodeAggregate3(mcCalls) }, 'latest'] },
  ]);
  const chainReply = replies[0]!;
  if (!chainReply.ok) throw chainReply.error;
  const chainId = parseHexQuantity(chainReply.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
  }
  const core = unwrap(replies.slice(1, 3));
  const nonce = Number(parseHexQuantity(core[0], 'eth_getTransactionCount'));
  const mc = decodeMcReply(core[1], mcCalls.length);
  const { blockNumber, blockTimestamp } = decodeMcBlockHeader(mc[0], mc[1]);
  const ethWei = decodeMcUint(mc[2], 'Multicall3.getEthBalance');
  const usdcBalanceRaw = decodeMcUint(mc[3], 'USDC.balanceOf');
  const apxBalanceRaw = decodeMcUint(mc[4], 'apxUSD.balanceOf');
  const usdcAllowanceRaw = decodeMcUint(mc[5], 'USDC.allowance');
  const apxAllowanceRaw = decodeMcUint(mc[6], 'apxUSD.allowance');
  return {
    address: owner,
    chainId: Number(chainId),
    blockNumber,
    blockTimestamp,
    nonce,
    ethWei: ethWei.toString(),
    usdcBalanceRaw: usdcBalanceRaw.toString(),
    apxBalanceRaw: apxBalanceRaw.toString(),
    usdcAllowanceRaw: usdcAllowanceRaw.toString(),
    apxAllowanceRaw: apxAllowanceRaw.toString(),
    checkedAt: now(),
  };
}

/** 四条 RPC：先由 Multicall3 返回同块余额、角色与高度，再在该高度核对代码和 Operator nonce。 */
export async function readOnchainVaultWalletState(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  now = Date.now,
): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState }> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  const vaultWord = encodeAddress(vault);
  const operatorWord = encodeAddress(operator);
  const balCall = encodeCall(ABI_SELECTORS.balanceOf, [vaultWord]);
  const allowCall = encodeCall(ABI_SELECTORS.allowance, [vaultWord, encodeAddress(RELAYER_LOWER)]);
  const vaultStateCall = encodeGetVaultStateCall();
  const crCall = encodeCall(ABI_SELECTORS.latestRoundData);

  const mcCalls: Multicall3Call[] = [
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getEthBalance, [operatorWord]) },
    { target: USDC_LOWER, allowFailure: false, callData: balCall },
    { target: APX_LOWER, allowFailure: false, callData: balCall },
    { target: USDC_LOWER, allowFailure: false, callData: allowCall },
    { target: APX_LOWER, allowFailure: false, callData: allowCall },
    { target: vault, allowFailure: true, callData: vaultStateCall },
    { target: MULTICALL3_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getEthBalance, [vaultWord]) },
    { target: CR_ORACLE_LOWER, allowFailure: true, callData: crCall },
  ];

  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: encodeAggregate3(mcCalls) }, 'latest'] },
  ]);

  const chainReply = replies[0]!;
  if (!chainReply.ok) throw chainReply.error;
  const chainId = parseHexQuantity(chainReply.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
  }
  const mc = decodeMcReply(unwrap(replies.slice(1))[0], mcCalls.length);
  const { blockNumber, blockTimestamp } = decodeMcBlockHeader(mc[0], mc[1]);
  const blockTag = toQuantity(BigInt(blockNumber));
  const [nonceReply, codeReply] = await rpc.batch([
    { method: 'eth_getTransactionCount', params: [operator, blockTag] },
    { method: 'eth_getCode', params: [vault, blockTag] },
  ]);
  if (!nonceReply?.ok) throw nonceReply?.error ?? new Error('主网节点未返回 Operator nonce');
  if (!codeReply) throw new Error('主网节点未返回金库运行代码');
  const nonce = Number(parseHexQuantity(nonceReply.result, 'operator.eth_getTransactionCount'));
  const ethWei = decodeMcUint(mc[2], 'operator.getEthBalance');
  const usdcBalanceRaw = decodeMcUint(mc[3], 'USDC.balanceOf(vault)');
  const apxBalanceRaw = decodeMcUint(mc[4], 'apxUSD.balanceOf(vault)');
  const usdcAllowanceRaw = decodeMcUint(mc[5], 'USDC.allowance(vault)');
  const apxAllowanceRaw = decodeMcUint(mc[6], 'apxUSD.allowance(vault)');
  const checkedAt = now();

  const stateMc = mc[7]!;
  const vaultEthMc = mc[8]!;
  const crMc = mc[9]!;

  let codeVerified = false;
  let legacy = false;
  let codeHashMismatch = false;
  let vaultError: string | null = null;
  if (!codeReply.ok) {
    vaultError = `读取金库合约代码失败：${codeReply.error.message}`;
  } else if (typeof codeReply.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(codeReply.result)) {
    vaultError = '读取金库合约代码失败：节点返回非法 eth_getCode 结果';
  } else if (codeReply.result.length <= 2) {
    vaultError = '金库地址尚未部署合约代码（eth_getCode 为空）';
  } else {
    const version = classifyVaultRuntime(codeReply.result);
    legacy = version === 'legacy';
    codeVerified = version === 'current';
    codeHashMismatch = version === 'unknown';
    if (codeHashMismatch) vaultError = '金库地址合约字节码与当前 ApyxCowVault 编译产物不一致';
  }

  let decoded: ReturnType<typeof decodeVaultState> | null = null;
  if (stateMc.success && /^0x[0-9a-fA-F]+$/.test(stateMc.returnData) && stateMc.returnData.length > 2) {
    try {
      decoded = decodeVaultState(stateMc.returnData);
    } catch (err) {
      if (!vaultError) vaultError = `解码金库状态失败：${err instanceof Error ? err.message : '未知格式'}`;
    }
  } else if (!vaultError) {
    vaultError = stateMc.success ? '金库 getVaultState() 返回为空' : '读取金库状态失败：合约调用回滚';
  }

  let vaultEthWei: string | null = null;
  if (vaultEthMc.success && /^0x[0-9a-fA-F]{64,}$/.test(vaultEthMc.returnData)) {
    try { vaultEthWei = decodeUint256(vaultEthMc.returnData, 0).toString(); } catch { vaultEthWei = null; }
  }

  let oracleCrRaw: string | null = null;
  let oracleUpdatedAtSec: number | null = null;
  let oracleValid = false;
  if (crMc.success && /^0x[0-9a-fA-F]{320,}$/.test(crMc.returnData)) {
    try {
      const rd = decodeRoundData(crMc.returnData);
      const blockSec = Math.floor(blockTimestamp / 1000);
      oracleCrRaw = rd.answer > 0n ? rd.answer.toString() : null;
      oracleUpdatedAtSec = rd.updatedAt > 0n ? Number(rd.updatedAt) : null;
      const staleOk = decoded ? (blockSec - Number(rd.updatedAt) <= decoded.maxOracleStaleSec) : false;
      const boundsOk = decoded ? (rd.answer >= decoded.minOracleCr && rd.answer <= decoded.maxOracleCr) : false;
      oracleValid = Boolean(
        decoded
        && rd.roundId > 0n
        && rd.answeredInRound >= rd.roundId
        && rd.answer > 0n
        && rd.updatedAt > 0n
        && Number(rd.updatedAt) <= blockSec
        && staleOk
        && boundsOk,
      );
    } catch {
      oracleValid = false;
    }
  }

  const owner = decoded ? lower(decoded.owner) : null;
  const pendingOwner = decoded ? lower(decoded.pendingOwner) : null;
  const onchainOp = decoded ? lower(decoded.operator) : null;
  const operatorMatches = Boolean(onchainOp && !ZERO_ADDR_RE.test(onchainOp) && onchainOp === operator);
  const ownerSeparationOk = Boolean(
    owner && !ZERO_ADDR_RE.test(owner)
    && owner !== operator
    && owner !== vault
    && (!pendingOwner || (pendingOwner !== operator && pendingOwner !== vault)),
  );

  return {
    onchain: {
      address: vault,
      chainId: Number(chainId),
      blockNumber,
      blockTimestamp,
      nonce,
      ethWei: ethWei.toString(),
      usdcBalanceRaw: usdcBalanceRaw.toString(),
      apxBalanceRaw: apxBalanceRaw.toString(),
      usdcAllowanceRaw: usdcAllowanceRaw.toString(),
      apxAllowanceRaw: apxAllowanceRaw.toString(),
      checkedAt,
    },
    vault: {
      vaultAddress: vault,
      codeVerified,
      legacy,
      creationVerified: false,
      creationHeight: null,
      codeHashMismatch,
      owner,
      pendingOwner,
      operator: onchainOp,
      operatorMatches,
      ownerSeparationOk,
      paused: decoded ? decoded.paused : null,
      orderEpoch: decoded ? decoded.orderEpoch.toString() : null,
      minOracleCrRaw: decoded ? decoded.minOracleCr.toString() : null,
      maxOracleCrRaw: decoded ? decoded.maxOracleCr.toString() : null,
      maxOracleStaleSec: decoded ? decoded.maxOracleStaleSec : null,
      ownerMaxBuyPriceRaw: decoded ? decoded.ownerMaxBuyPrice.toString() : null,
      minBuyDiscountBps: decoded ? decoded.minBuyDiscountBps : null,
      maxOrderDuration: decoded ? decoded.maxOrderDuration : null,
      allowSellOrders: decoded ? decoded.allowSellOrders : null,
      ownerMinSellPriceRaw: decoded ? decoded.ownerMinSellPrice.toString() : null,
      minSellCrRatioBps: decoded ? decoded.minSellCrRatioBps : null,
      oracleCrRaw,
      oracleUpdatedAtSec,
      oracleValid,
      vaultEthWei,
      checkedAt,
      error: vaultError,
    },
  };
}

/** 链上只读查询 ApyxCowVault.inspectOrder(orderDigest, signature) 用于排查签名拒收原因。 */
export async function inspectOnchainVaultSignature(
  rpc: RpcClient,
  vaultAddress: string,
  orderDigest: string,
  signatureHex: string,
): Promise<{ valid: boolean; reasonCode: number; reasonLabel: string } | null> {
  try {
    const data = encodeInspectOrderCall(orderDigest, signatureHex);
    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: lower(vaultAddress), data }, 'latest'] },
    ]);
    const results = unwrap(replies);
    if (parseHexQuantity(results[0], 'eth_chainId') !== ETH_MAINNET_CHAIN_ID) return null;
    if (typeof results[1] !== 'string' || !/^0x[0-9a-fA-F]{128,}$/.test(results[1])) return null;
    const valid = decodeUint256(results[1], 0) !== 0n;
    const reasonCode = Number(decodeUint256(results[1], 1));
    return { valid, reasonCode, reasonLabel: VAULT_REASON_LABELS[reasonCode] ?? `CODE_${reasonCode}` };
  } catch {
    return null;
  }
}

function cowFilledAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error('GPv2Settlement.filledAmount 不是 uint256');
  return BigInt(value);
}

export interface CowFinalizedFill extends ReceiptBlock {
  orderUid: string;
  amount: bigint;
  coversExpiry: boolean;
  anchorHash: string;
}

/** 过期后的 storage 可能被清空；先证明最后有效块，再按其规范哈希读数。 */
export async function readOnchainCowFilledAmount(rpc: RpcClient, orderUid: string, progress: CowProofProgress): Promise<CowFinalizedFill> {
  const [chain, head] = unwrap(await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['finalized', false] },
  ]));
  const chainId = parseHexQuantity(chain, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) throw new Error(`RPC 链编号为 ${chainId}，非以太坊主网`);
  const { validTo } = unpackCowOrderUid(orderUid);
  const { block, anchorHash, coversExpiry } = await cowSettlementBlock(rpc, validTo, parseApyxBlockHeader(head), progress);
  const call = { to: SETTLEMENT_LOWER, data: encodeCowFilledAmountCall(orderUid) };
  const amount = cowFilledAmount(await rpc.request('eth_call', [call, { blockHash: block.hash, requireCanonical: true }]));
  return { ...block, orderUid, amount, anchorHash, coversExpiry };
}

/** 恢复孤儿单只在同一规范区块验公钥与 Vault 代次，使用主网 ecrecover 预编译。 */
export async function verifyCowOrphanApproval(
  rpc: RpcClient, hash: string, approval: { digest: string; sig: string; epoch: bigint | null }, owner: string, operator: string,
): Promise<{ recognized: boolean; current: boolean }> {
  const { digest, sig, epoch } = approval;
  const v = BigInt('0x' + sig.slice(-2));
  const s = BigInt('0x' + sig.slice(66, 130));
  if ((v !== 27n && v !== 28n) || s === 0n || s > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n) return { recognized: false, current: false };
  const data = digest + encodeUint256(v) + sig.slice(2, 130);
  const block = { blockHash: hash, requireCanonical: true };
  const calls = [{ method: 'eth_call', params: [{ to: '0x0000000000000000000000000000000000000001', data }, block] }];
  if (epoch !== null) calls.push({ method: 'eth_call', params: [{ to: owner, data: encodeGetVaultStateCall() }, block] });
  const [address, rawVault] = unwrap(await rpc.batch(calls));
  if (typeof address !== 'string' || !/^0x0{24}[0-9a-f]{40}$/i.test(address)) return { recognized: false, current: false };
  const signer = '0x' + address.slice(-40).toLowerCase();
  if (epoch === null) return { recognized: signer === owner, current: signer === owner };
  const vault = decodeVaultState(String(rawVault));
  return { recognized: epoch <= vault.orderEpoch && (signer === vault.operator || signer === operator),
    current: epoch === vault.orderEpoch && signer === vault.operator && signer === operator };
}

const COW_TRADE_TOPIC = eventTopic('Trade(address,address,address,uint256,uint256,uint256,bytes)');

/** FOK 在有效期内最多一个 Trade。由最终头或最后有效块反查，单次 getLogs 至多 32 块。 */
export async function matchesFinalizedCowTrade(
  rpc: RpcClient, block: CowFinalizedFill, order: { orderUid: string; owner: string; sellToken: string; buyToken: string },
  sold: bigint, bought: bigint, progress: CowProofProgress,
): Promise<boolean> {
  if (block.orderUid !== order.orderUid || unpackCowOrderUid(order.orderUid).owner !== order.owner.toLowerCase()) {
    throw new Error('GPv2 Trade 查询与已核验的 UID 或所有者不一致');
  }
  const chainId = parseHexQuantity(await rpc.request('eth_chainId', []), 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('GPv2 Trade 查询不是以太坊主网');
  const ownerTopic = abiEncode(['address'], [order.owner]);
  const tradeData = (sell: bigint, buy: bigint) => abiEncode(['address', 'address', 'uint', 'uint', 'uint', 'bytes'],
    [order.sellToken, order.buyToken, sell, buy, 0n, order.orderUid]);
  const expected = tradeData(sold, bought);
  const filter = { address: SETTLEMENT_LOWER, topics: [COW_TRADE_TOPIC, ownerTopic] };
  const logsAt = async (where: { fromBlock: string; toBlock: string } | { blockHash: string }) => {
    const logs = await rpc.request('eth_getLogs', [{ ...filter, ...where }]);
    if (!Array.isArray(logs) || logs.length > 4096) throw new Error('GPv2 Trade 日志响应异常');
    return logs.filter(log => {
      if (log?.removed !== false || log.address?.toLowerCase() !== SETTLEMENT_LOWER || log.topics?.length !== 2
          || log.topics[0]?.toLowerCase() !== COW_TRADE_TOPIC || log.topics[1]?.toLowerCase() !== ownerTopic
          || typeof log.data !== 'string' || log.data.length !== expected.length) return false;
      const data = log.data.toLowerCase();
      return data === tradeData(decodeUint256(data, 2), decodeUint256(data, 3));
    });
  };
  const first = Math.max(0, block.number - COW_TRADE_BLOCK_LOOKBACK);
  let pending: Error | undefined;
  const defer = (reason: unknown) => { pending ??= reason instanceof Error ? reason : new Error('等待 GPv2 Trade 查询完成'); };
  let sawOtherBranch = false;
  const provenAmounts = new Set<string>();
  const provenBlocks = new Set<string>();
  for (let to = block.number; to >= first; to -= 32) {
    const from = Math.max(first, to - 31);
    let logs;
    try { logs = await logsAt({ fromBlock: toQuantity(from), toBlock: toQuantity(to) }); }
    catch (error) { defer(error); continue; }
    const heights = new Map<number, typeof logs>();
    for (const log of logs) {
      try {
        const height = receiptBlockHeight(log.blockNumber);
        if (height < from || height > to || typeof log.blockHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(log.blockHash)) {
          throw new Error('GPv2 Trade 日志缺少有效区块哈希或高度超出查询区间');
        }
        const rows = heights.get(height);
        if (rows) rows.push(log);
        else heights.set(height, [log]);
      } catch (error) { defer(error); }
    }
    for (const [height, rows] of heights) {
      try {
        const hash = await cowTradeBlockHash(rpc, height, block, progress);
        const canonical = rows.filter(row => row.blockHash.toLowerCase() === hash);
        if (!canonical.length) {
          sawOtherBranch = true;
          continue;
        }
        const pinned = await logsAt({ blockHash: hash });
        const amounts = new Set<string>(pinned.filter(row => row.blockHash?.toLowerCase() === hash && receiptBlockHeight(row.blockNumber) === height)
          .map(row => row.data.toLowerCase()));
        for (const data of amounts) provenAmounts.add(data);
        if (amounts.size) provenBlocks.add(hash);
        for (const row of canonical) {
          if (!amounts.has(row.data.toLowerCase())) throw new Error('尚未按最终祖先的区块哈希读到相同 GPv2 Trade');
        }
      } catch (error) { defer(error); }
    }
  }
  // FOK 只结算一次。重复投递可合并，规范块或实际收付互斥时保留待核。
  if (provenAmounts.size > 1 || provenBlocks.size > 1) throw new Error('同一 UID 的最终 GPv2 Trade 出现互斥收付或不同结算块，等待一致证据');
  if (pending) throw pending;
  if (provenAmounts.size === 1) return provenAmounts.has(expected);
  if (sawOtherBranch) throw new Error('GPv2 Trade 区块哈希均不属于最终祖先，等待规范成交日志');
  throw new Error('尚未定位到该 UID 的 GPv2 Trade，等待日志索引可读');
}

async function estimateEip1559Plan(
  rpc: RpcClient,
  opts: {
    from: string;
    to: string;
    data: Hex;
    maxGasLimit: bigint;
    maxFeeWei: bigint;
    gasLimitLabel: string;
    feeLimitLabel: string;
    lowEthLabel: string;
  },
): Promise<{
  nonce: number;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  priorityFee: bigint;
  worstFeeWei: bigint;
  tx: Eip1559Transaction;
}> {
  const from = lower(opts.from);
  const to = lower(opts.to);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [from, 'latest'] },
    { method: 'eth_getBalance', params: [from, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
    { method: 'eth_estimateGas', params: [{ from, to, value: '0x0', data: opts.data }] },
  ]);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  if (!r5.ok) throw r5.error;
  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒签`);
  }
  const block = r1.result as { baseFeePerGas?: unknown } | null;
  const baseFee = parseHexQuantity(block?.baseFeePerGas, 'baseFeePerGas');
  const nonce = Number(parseHexQuantity(r2.result, 'nonce'));
  const ethWei = parseHexQuantity(r3.result, 'balance');
  let priorityFee = DEFAULT_APPROVE_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = tip;
    } catch { /* fallback to default */ }
  }
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n;

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > opts.maxGasLimit) {
    throw new ContractError(409, 'gas_too_high', `${opts.gasLimitLabel}（${gasLimit.toString()}）超出安全上限 ${opts.maxGasLimit.toString()}`);
  }
  const maxFeePerGas = baseFee * 2n + priorityFee;
  const worstFeeWei = gasLimit * maxFeePerGas;
  if (worstFeeWei > opts.maxFeeWei) {
    throw new ContractError(409, 'fee_too_high', opts.feeLimitLabel);
  }
  if (ethWei < worstFeeWei) {
    throw new ContractError(409, 'low_eth_gas', opts.lowEthLabel);
  }
  return {
    nonce,
    gasLimit,
    maxFeePerGas,
    priorityFee,
    worstFeeWei,
    tx: {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce: BigInt(nonce),
      maxPriorityFeePerGas: priorityFee,
      maxFeePerGas,
      gasLimit,
      to,
      value: 0n,
      data: opts.data,
    },
  };
}

/** 规划并估算一笔严格受白名单保护的 ERC-20 approve(GPv2VaultRelayer, boundedAmount) EIP-1559 交易。 */
export async function planApproveTransaction(
  rpc: RpcClient,
  ownerAddress: string,
  token: ApyxApproveToken,
  amountRaw: bigint,
): Promise<PlannedApproveTx> {
  const owner = lower(ownerAddress);
  const meta = tokenContractFor(token);
  if (amountRaw < 0n || amountRaw > meta.maxApproveRaw) {
    throw new ContractError(400, 'invalid_approve_amount', `${token} 授权额度须介于 0 与上限之间（禁止无限授权）`);
  }
  const data = encodeCall(ABI_SELECTORS.approve, [encodeAddress(RELAYER_LOWER), encodeUint256(amountRaw)]) as Hex;
  const planned = await estimateEip1559Plan(rpc, {
    from: owner,
    to: meta.address,
    data,
    maxGasLimit: MAX_APPROVE_GAS_LIMIT,
    maxFeeWei: MAX_APPROVE_FEE_WEI,
    gasLimitLabel: '授权交易估算 Gas',
    feeLimitLabel: '主网当前最坏授权 Gas 费超过 0.02 ETH 上限，请等 Gas 回落后再授权',
    lowEthLabel: '热钱包 ETH 余额不足以支付授权 Gas，请先转入少量 ETH',
  });
  return {
    token,
    tokenAddress: meta.address,
    spender: RELAYER_LOWER,
    amountRaw: amountRaw.toString(),
    nonce: planned.nonce,
    gasLimit: planned.gasLimit.toString(),
    maxFeePerGas: planned.maxFeePerGas.toString(),
    maxPriorityFeePerGas: planned.priorityFee.toString(),
    worstFeeWei: planned.worstFeeWei.toString(),
    tx: planned.tx,
  };
}

/** 对通过白名单硬锁检验的 approve 交易签名。 */
export function signApproveTransaction(plan: PlannedApproveTx, privateKey: string): SignedApproveTx {
  // 二次硬断言，防止任何绕过 planApproveTransaction 的非法交易被签名
  const meta = tokenContractFor(plan.token);
  const expectedData = encodeCall(ABI_SELECTORS.approve, [encodeAddress(RELAYER_LOWER), encodeUint256(BigInt(plan.amountRaw))]);
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许以太坊主网交易');
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：授权交易 value 必须为 0');
  if (!plan.tx.to || lower(plan.tx.to) !== meta.address) throw new Error('白名单拦截：目标合约必须是 USDC 或 apxUSD');
  if (plan.tx.data.toLowerCase() !== expectedData.toLowerCase()) throw new Error('白名单拦截：仅允许 approve(GPv2VaultRelayer, amount)');
  if (BigInt(plan.amountRaw) < 0n || BigInt(plan.amountRaw) > meta.maxApproveRaw) throw new Error('白名单拦截：授权额度超过安全硬上限');
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > MAX_APPROVE_GAS_LIMIT) throw new Error('白名单拦截：授权交易 Gas 上限超界');
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > MAX_APPROVE_FEE_WEI) {
    throw new Error('白名单拦截：授权交易最坏费用超过 0.02 ETH 硬上限');
  }

  const signed = signTransaction(plan.tx, privateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

function buildVaultOperatorCalldata(
  vaultAddress: string,
  action: VaultOperatorTxAction,
): { data: Hex; orderUids: string[]; maxGasLimit: bigint; maxFeeWei: bigint } {
  if (!isNonZeroAddress(vaultAddress)) throw new ContractError(400, 'invalid_vault_address', '金库地址无效');
  const vault = lower(vaultAddress);
  if (action.kind === 'invalidate_orders') {
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const raw of action.orderUids) {
      const uid = raw.toLowerCase();
      const unpacked = unpackCowOrderUid(uid);
      if (unpacked.owner !== vault) {
        throw new ContractError(403, 'vault_uid_mismatch', '白名单拦截：链上作废列表包含不属于当前金库的 orderUid');
      }
      if (!seen.has(uid)) {
        seen.add(uid);
        normalized.push(uid);
      }
    }
    if (normalized.length === 0) throw new ContractError(400, 'empty_order_uids', '作废订单列表不能为空');
    if (normalized.length > VAULT_MAX_INVALIDATE_BATCH) {
      throw new ContractError(400, 'batch_too_large', `单批链上作废订单数不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
    }
    return {
      data: encodeInvalidateCowOrdersCall(normalized),
      orderUids: normalized,
      maxGasLimit: MAX_VAULT_INVALIDATE_BASE_GAS + MAX_VAULT_INVALIDATE_PER_ORDER_GAS * BigInt(normalized.length),
      maxFeeWei: MAX_VAULT_OP_FEE_WEI,
    };
  }
  if (action.kind === 'bump_epoch') {
    return {
      data: encodeBumpOrderEpochCall(),
      orderUids: [],
      maxGasLimit: MAX_VAULT_SIMPLE_GAS_LIMIT,
      maxFeeWei: MAX_APPROVE_FEE_WEI,
    };
  }
  return {
    data: encodeEmergencyPauseCall(),
    orderUids: [],
    maxGasLimit: MAX_VAULT_SIMPLE_GAS_LIMIT,
    maxFeeWei: MAX_APPROVE_FEE_WEI,
  };
}

/** 规划受白名单锁死的 Vault Operator 交易（仅 invalidateCowOrders / bumpOrderEpoch / emergencyPause）。 */
export async function planVaultOperatorTx(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  action: VaultOperatorTxAction,
): Promise<PlannedVaultOperatorTx> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  if (vault === operator) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与 Vault 地址不能相同');
  }
  const built = buildVaultOperatorCalldata(vault, action);
  const planned = await estimateEip1559Plan(rpc, {
    from: operator,
    to: vault,
    data: built.data,
    maxGasLimit: built.maxGasLimit,
    maxFeeWei: built.maxFeeWei,
    gasLimitLabel: '金库风控交易估算 Gas',
    feeLimitLabel: `主网当前最坏 Gas 费超过 ${(Number(built.maxFeeWei) / 1e18).toFixed(2)} ETH 上限`,
    lowEthLabel: 'Operator 热钱包 ETH 余额不足以支付链上风控/作废交易 Gas',
  });
  return {
    kind: action.kind,
    vaultAddress: vault,
    operatorAddress: operator,
    orderUids: built.orderUids,
    nonce: planned.nonce,
    gasLimit: planned.gasLimit.toString(),
    maxFeePerGas: planned.maxFeePerGas.toString(),
    maxPriorityFeePerGas: planned.priorityFee.toString(),
    worstFeeWei: planned.worstFeeWei.toString(),
    maxFeeWeiCap: built.maxFeeWei.toString(),
    maxGasLimitCap: built.maxGasLimit.toString(),
    tx: planned.tx,
  };
}

/** 对通过白名单硬锁检验的 Vault Operator 交易签名（严禁任何提币/授权/改参 calldata）。 */
export function signVaultOperatorTx(plan: PlannedVaultOperatorTx, operatorPrivateKey: string): SignedVaultOperatorTx {
  const signerAddr = lower(addressOf(operatorPrivateKey));
  if (signerAddr !== lower(plan.operatorAddress)) {
    throw new Error('白名单拦截：签名私钥与计划的 Operator 地址不一致');
  }
  if (signerAddr === lower(plan.vaultAddress)) {
    throw new Error('白名单拦截：Operator 与 Vault 地址不能相同');
  }
  const action: VaultOperatorTxAction = plan.kind === 'invalidate_orders'
    ? { kind: 'invalidate_orders', orderUids: plan.orderUids }
    : { kind: plan.kind };
  const expected = buildVaultOperatorCalldata(plan.vaultAddress, action);
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许以太坊主网交易');
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：金库风控交易 value 必须为 0');
  if (!plan.tx.to || lower(plan.tx.to) !== lower(plan.vaultAddress)) throw new Error('白名单拦截：目标地址必须严格等于 Vault 合约');
  if (plan.tx.data.toLowerCase() !== expected.data.toLowerCase()) {
    throw new Error('白名单拦截：仅允许调用 invalidateCowOrders / bumpOrderEpoch / emergencyPause');
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > expected.maxGasLimit) {
    throw new Error('白名单拦截：金库风控交易 Gas 上限超界');
  }
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > expected.maxFeeWei) {
    throw new Error('白名单拦截：金库风控交易最坏费用超过安全上限');
  }

  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

/** 读取暂存 Operator 的主网余额、Nonce 与预估部署 Gas（余额为 0 估算失败时用保守经验值展示，标 gasEstimated=false）。 */
export async function readVaultSetupOnchainStatus(
  rpc: RpcClient,
  setup: ApyxVaultSetupFile,
  now = Date.now,
): Promise<ApyxVaultSetupOnchainStatus> {
  const operator = lower(addressOf(setup.operatorPrivateKey));
  const guardCfg = deserializeVaultGuardConfig(setup.guardConfig);
  const deployData = encodeVaultDeploymentData(setup.expectedOwner, operator, guardCfg);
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
  let priorityFee = DEFAULT_APPROVE_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = tip;
    } catch { /* fallback */ }
  }
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n;

  let estGas = EST_VAULT_DEPLOY_GAS_FALLBACK;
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
  const estDeployFeeWei = estGas * maxFeePerGas;
  return {
    chainId: Number(chainId),
    blockNumber,
    ethWei: ethWei.toString(),
    nonce,
    estDeployGas: estGas.toString(),
    estDeployFeeWei: estDeployFeeWei.toString(),
    gasEstimated,
    checkedAt: now(),
  };
}

/** 规划受白名单锁死的 ApyxCowVault 主网部署交易（支持 5 分钟后同 Nonce 加价 >= 25% 替换重发）。 */
export async function planVaultDeployment(
  rpc: RpcClient,
  setup: ApyxVaultSetupFile,
  floor?: ApyxPendingVaultDeploy,
): Promise<PlannedVaultDeployTx> {
  const operator = lower(addressOf(setup.operatorPrivateKey));
  const expectedOwner = lower(setup.expectedOwner);
  if (operator === expectedOwner) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与冷钱包 Owner 不能相同');
  }
  const guardConfig = deserializeVaultGuardConfig(setup.guardConfig);
  const deployData = encodeVaultDeploymentData(expectedOwner, operator, guardConfig) as Hex;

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
    if (nonce > floor.nonce) {
      throw new ContractError(409, 'deploy_nonce_advanced', '原部署 Nonce 已被消耗，系统正在核对链上部署结果，请稍候');
    }
    if (nonce < floor.nonce) {
      throw new ContractError(409, 'node_behind', '节点返回的 Nonce 落后于原部署交易，请稍后重试或更换 RPC 节点');
    }
  }

  let priorityFee = DEFAULT_APPROVE_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = tip;
    } catch { /* fallback */ }
  }
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n;

  if (!r5.ok) {
    const roughFloor = EST_VAULT_DEPLOY_GAS_FALLBACK * (baseFee * 2n + priorityFee);
    if (balanceWei === 0n || balanceWei < roughFloor || /insufficient funds/i.test(r5.error.message)) {
      throw new ContractError(409, 'low_eth_gas', 'Operator 热钱包 ETH 余额不足以估算并支付主网部署 Gas，请先转入少量 ETH');
    }
    throw r5.error;
  }

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  if (estGas <= 0n) throw new ContractError(502, 'rpc_failed', '节点估算部署 Gas 返回 0');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > MAX_VAULT_DEPLOY_GAS_LIMIT) {
    throw new ContractError(409, 'gas_too_high', `金库部署估算 Gas（${gasLimit.toString()}）超出安全上限 ${MAX_VAULT_DEPLOY_GAS_LIMIT.toString()}`);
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
  if (worstFeeWei > MAX_VAULT_DEPLOY_FEE_WEI) {
    throw new ContractError(409, 'fee_too_high', '主网当前最坏部署 Gas 费超过 0.25 ETH 硬上限，请待主网 Gas 回落后再部署');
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

/** 二次白名单硬断言并签名 ApyxCowVault 部署交易（严禁任何非 ApyxCowVault 构造字节码或带 ETH 交易）。 */
export function signVaultDeployment(
  plan: PlannedVaultDeployTx,
  operatorPrivateKey: string,
  expectedOwner: string,
  guardConfig: VaultGuardConfig,
  previous?: ApyxPendingVaultDeployTx,
): SignedVaultDeployTx {
  const signerAddr = lower(addressOf(operatorPrivateKey));
  const ownerLower = lower(expectedOwner);
  if (!isNonZeroAddress(ownerLower)) throw new Error('白名单拦截：冷钱包 Owner 不能为零地址');
  if (signerAddr !== lower(plan.operatorAddress)) throw new Error('白名单拦截：签名私钥与计划 Operator 地址不一致');
  if (ownerLower !== lower(plan.expectedOwner)) throw new Error('白名单拦截：部署计划 Owner 与配置不一致');
  if (signerAddr === ownerLower) throw new Error('白名单拦截：Operator 与 Owner 不能为同一地址');
  const expectedData = encodeVaultDeploymentData(ownerLower, signerAddr, guardConfig);
  const expectedAddr = computeCreateAddress(signerAddr, plan.nonce);
  if (expectedAddr !== lower(plan.expectedVaultAddress)) {
    throw new Error('白名单拦截：预计部署地址与 CREATE(operator, nonce) 不一致');
  }
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许在以太坊主网（1）部署金库');
  if (plan.tx.to !== null) throw new Error('白名单拦截：金库部署交易 to 必须为 null');
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：金库部署交易 value 必须为 0');
  if (plan.tx.nonce !== BigInt(plan.nonce)) throw new Error('白名单拦截：部署交易 Nonce 不一致');
  if (plan.tx.data.toLowerCase() !== expectedData.toLowerCase()) {
    throw new Error('白名单拦截：部署数据与当前 ApyxCowVault 字节码及参数不一致');
  }
  if (
    plan.tx.gasLimit !== BigInt(plan.gasLimit)
    || plan.tx.maxFeePerGas !== BigInt(plan.maxFeePerGas)
    || plan.tx.maxPriorityFeePerGas !== BigInt(plan.maxPriorityFeePerGas)
  ) {
    throw new Error('白名单拦截：部署计划费用字段与交易字段不一致');
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > MAX_VAULT_DEPLOY_GAS_LIMIT) {
    throw new Error('白名单拦截：金库部署 Gas 上限超界');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：金库部署优先费超出 maxFeePerGas 范围');
  }
  if (plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > MAX_VAULT_DEPLOY_FEE_WEI) {
    throw new Error('白名单拦截：金库部署最坏费用超过 0.25 ETH 安全上限');
  }
  if (previous && (previous.nonce !== plan.nonce || !matchesStoredVaultDeployment(previous, operatorPrivateKey, expectedOwner, guardConfig))) {
    throw new ContractError(409, 'wallet_tx_unverified', '原部署哈希与当前 Owner、Operator 或护栏不一致，无法加价重发');
  }
  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
}

export interface ExistingVaultCandidates { addresses: string[]; complete: boolean }

/** 扫描本地线索与最近 16 个 nonce。候选仍须核验来源、当前角色和护栏；扫描不完整时不允许另建。 */
export async function findExistingVaultContracts(
  rpc: RpcClient,
  dir: string,
  operatorAddress: string,
  expectedOwner: string,
  nonce: number,
): Promise<ExistingVaultCandidates | null | undefined> {
  const op = lower(operatorAddress);
  const owner = lower(expectedOwner);
  const known = readApyxVaultKnown(dir);
  const scanCount = Math.min(Math.max(0, nonce), VAULT_ADOPT_SCAN);
  const candidates = [...new Set([
    ...deploymentHints(known).filter(hint => hint.operator === op && hint.owner === owner).map(hint => hint.vaultAddress),
    ...Array.from({ length: scanCount }, (_, i) => computeCreateAddress(op, nonce - 1 - i)),
  ])];
  if (candidates.length === 0) return null;

  const expectedCode = lower(VAULT_RUNTIME_CODE);
  const stateCall = encodeGetVaultStateCall();
  let complete = true;
  const matches: string[] = [];

  for (let start = 0; start < candidates.length; start += VAULT_ADOPT_BATCH) {
    const part = candidates.slice(start, start + VAULT_ADOPT_BATCH);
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
      if (lower(codeReply.result) !== expectedCode) {
        continue;
      }
      if (!stateReply.ok || typeof stateReply.result !== 'string' || stateReply.result.length <= 2) {
        complete = false;
        continue;
      }
      try {
        const decoded = decodeVaultState(stateReply.result);
        const onOwner = lower(decoded.owner);
        const onOp = lower(decoded.operator);
        const onPending = lower(decoded.pendingOwner);
        const separationOk = onOwner !== op && onOwner !== target
          && (!onPending || ZERO_ADDR_RE.test(onPending) || (onPending !== op && onPending !== target));
        if (onOwner === owner && onOp === op && separationOk) {
          matches.push(target);
        }
      } catch {
        complete = false;
      }
    }
  }
  return matches.length ? { addresses: matches, complete } : complete ? null : undefined;
}

export async function findExistingVaultContract(...args: Parameters<typeof findExistingVaultContracts>): Promise<string | null | undefined> {
  const matches = await findExistingVaultContracts(...args);
  return matches ? matches.addresses[0] : matches;
}

export function historicalVaultHashes(known: ApyxVaultKnownFile | null, address: string): string[] {
  return [...new Set(deploymentHints(known).filter(hint => hint.vaultAddress === lower(address)).flatMap(hint => hint.hashes))];
}

/** 只有同一最终区块已经消耗 nonce 且目标地址确实无代码，才允许清掉在途部署。 */
export async function finalizedVaultAbsent(rpc: RpcClient, sender: string, nonce: number | bigint, target: string): Promise<boolean> {
  const head = await rpc.request('eth_getBlockByNumber', ['finalized', false]) as { number?: unknown; hash?: unknown } | null;
  if (!head || typeof head.hash !== 'string' || !HASH_RE.test(head.hash)) return false;
  const height = toQuantity(quantity(head.number));
  const readAt = (block: unknown) => rpc.batch([
    { method: 'eth_getTransactionCount', params: [sender, block] }, { method: 'eth_getCode', params: [target, block] },
  ]);
  let result = await readAt({ blockHash: head.hash, requireCanonical: true });
  if (result.some(item => !item.ok && (item.error.code === -32602 || /unsupported|invalid argument|cannot unmarshal/i.test(item.error.message)))) {
    result = await readAt(height);
  }
  const [count, code] = unwrap(result);
  if (quantity(count) <= BigInt(nonce) || code !== '0x') return false;
  const canonical = await rpc.request('eth_getBlockByNumber', [height, false]) as { number?: unknown; hash?: unknown } | null;
  return !!canonical && quantity(canonical.number) === quantity(head.number) && typeof canonical.hash === 'string' && lower(canonical.hash) === lower(head.hash);
}

/** 仅按存档和同一把钱包密钥复原原始字节，签名须通过同一白名单且逐字匹配已有交易哈希。 */
export function recoverOriginalWalletTx(row: ApyxApproveTxRecord | ApyxVaultTxRecord, wallet: ApyxWalletFile, now = Date.now()): Hex {
  if (row.status === 'prepared') throw new Error('准备中的交易仍可能因未广播或节点明确拒收而释放 nonce，仅可查询公开字段');
  if (!['sent', 'unverified'].includes(row.status) || !HASH_RE.test(row.txHash) || !Number.isSafeInteger(row.nonce) || row.nonce < 0) {
    throw new Error('仅能恢复身份完整的在途或旧版待核交易');
  }
  const sender = walletOperatorAddress(wallet), key = walletOperatorPrivateKey(wallet);
  const tx: Eip1559Transaction = { chainId: ETH_MAINNET_CHAIN_ID, nonce: BigInt(row.nonce), value: 0n, data: '0x', to: null,
    gasLimit: BigInt(row.gasLimit), maxFeePerGas: BigInt(row.maxFeePerGas), maxPriorityFeePerGas: BigInt(row.maxPriorityFeePerGas) };
  if (tx.maxPriorityFeePerGas < 0n || tx.maxPriorityFeePerGas > tx.maxFeePerGas) throw new Error('原交易费用不完整');
  let signed: { raw: Hex; hash: Hex };
  if ('token' in row) {
    if (walletModeOf(wallet) !== 'eoa' || lower(row.owner) !== sender || lower(row.spender) !== RELAYER_LOWER) throw new Error('原授权交易与当前 EOA 或授权地址不符');
    const token = tokenContractFor(row.token);
    tx.to = token.address;
    tx.data = encodeCall(ABI_SELECTORS.approve, [encodeAddress(RELAYER_LOWER), encodeUint256(BigInt(row.amountRaw))]) as Hex;
    signed = signApproveTransaction({ ...row, tokenAddress: token.address, tx }, key);
  } else {
    if (walletVaultAddress(wallet) !== lower(row.vaultAddress) || lower(row.operatorAddress) !== sender) throw new Error('原交易所属 Vault 或 Operator 不符');
    if (!['invalidate_orders', 'bump_epoch', 'emergency_pause'].includes(row.kind)) throw new Error('未识别的原 Vault 操作');
    const action: VaultOperatorTxAction = row.kind === 'invalidate_orders' ? { kind: row.kind, orderUids: row.orderUids } : { kind: row.kind };
    const built = buildVaultOperatorCalldata(row.vaultAddress, action);
    if (row.orderUids.some(uid => unpackCowOrderUid(uid).validTo * 1000 <= now)) throw new Error('原作废操作包含已过期 UID，请核对最终结算与当前风险');
    tx.to = lower(row.vaultAddress);
    tx.data = built.data;
    signed = signVaultOperatorTx({ ...row, maxFeeWeiCap: built.maxFeeWei.toString(), maxGasLimitCap: built.maxGasLimit.toString(), tx }, key);
  }
  if (signed.hash !== lower(row.txHash)) throw new Error('重建结果与原交易哈希不符，无法导出；请按链上发送者、nonce 和最终交易核实');
  return signed.raw;
}

export interface VaultOwnerCalldataReply {
  action: string;
  to: string | null;
  value: '0';
  data: Hex;
  method: string;
  description: string;
  warnings: string[];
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
  'maxOrderDuration',
  'allowSellOrders',
  'ownerMinSellPrice',
  'ownerMinSellPriceRaw',
  'minSellCrRatioBps',
]);

function parseGuardConfigInput(rawCfg: unknown): VaultGuardConfig {
  if (rawCfg === undefined || rawCfg === null) return { ...DEFAULT_VAULT_GUARD_CONFIG };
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
  const allowSell = obj.allowSellOrders === undefined ? DEFAULT_VAULT_GUARD_CONFIG.allowSellOrders : obj.allowSellOrders;
  if (typeof allowSell !== 'boolean') throw new ContractError(400, 'invalid_guard_config', 'allowSellOrders 须为布尔值');
  try {
    return validateGuardConfig({
      minOracleCr: uBig(obj.minOracleCrRaw ?? obj.minOracleCr, DEFAULT_VAULT_GUARD_CONFIG.minOracleCr, 'minOracleCr'),
      maxOracleCr: uBig(obj.maxOracleCrRaw ?? obj.maxOracleCr, DEFAULT_VAULT_GUARD_CONFIG.maxOracleCr, 'maxOracleCr'),
      maxOracleStaleSec: uInt(obj.maxOracleStaleSec, DEFAULT_VAULT_GUARD_CONFIG.maxOracleStaleSec, 'maxOracleStaleSec'),
      ownerMaxBuyPrice: uBig(obj.ownerMaxBuyPriceRaw ?? obj.ownerMaxBuyPrice, DEFAULT_VAULT_GUARD_CONFIG.ownerMaxBuyPrice, 'ownerMaxBuyPrice'),
      minBuyDiscountBps: uInt(obj.minBuyDiscountBps, DEFAULT_VAULT_GUARD_CONFIG.minBuyDiscountBps, 'minBuyDiscountBps'),
      maxOrderDuration: uInt(obj.maxOrderDuration, DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration, 'maxOrderDuration'),
      allowSellOrders: allowSell,
      ownerMinSellPrice: uBig(obj.ownerMinSellPriceRaw ?? obj.ownerMinSellPrice, DEFAULT_VAULT_GUARD_CONFIG.ownerMinSellPrice, 'ownerMinSellPrice'),
      minSellCrRatioBps: uInt(obj.minSellCrRatioBps, DEFAULT_VAULT_GUARD_CONFIG.minSellCrRatioBps, 'minSellCrRatioBps'),
    });
  } catch (error) {
    throw new ContractError(400, 'invalid_guard_config', error instanceof Error ? error.message : 'GuardConfig 参数超界');
  }
}

/** 纯只读构造供冷钱包 Owner / Safe 多签执行的 ApyxCowVault 部署或管理 calldata（绝不碰私钥或广播）。 */
export function buildVaultOwnerCalldata(
  body: unknown,
  context: { vaultAddress?: string | null; operatorAddress?: string | null; legacy?: boolean } = {},
): VaultOwnerCalldataReply {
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
      throw new ContractError(400, 'invalid_vault_address', '缺少有效的 Vault 金库合约地址');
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
      warnings.push('operator 为零地址，部署后需由 Owner 调用 setOperator(...) 方可启用服务器签名');
    }
    const cfg = parseGuardConfigInput(raw.guardConfig);
    return {
      action,
      to: null,
      value: '0',
      data: encodeVaultDeploymentData(owner, operator, cfg),
      method: 'constructor(address,address,GuardConfig)',
      description: `部署 ApyxCowVault（Owner ${owner}，Operator ${operator}，最小买单折价 ${(cfg.minBuyDiscountBps / 100).toFixed(2)}%，${cfg.allowSellOrders ? '允许卖单' : '默认禁卖单'}）`,
      warnings,
    };
  }

  const vault = resolveVault();

  if (action === 'approveRelayer') {
    if (raw.token !== 'USDC' && raw.token !== 'apxUSD') {
      throw new ContractError(400, 'invalid_token', 'token 须为 USDC 或 apxUSD');
    }
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为非负十进制数字字符串');
    }
    const token = raw.token as ApyxApproveToken;
    const meta = tokenContractFor(token);
    const amountRaw = parseDecimalToRaw(raw.amount.trim(), meta.decimals);
    const cap = token === 'USDC' ? VAULT_MAX_USDC_APPROVAL : VAULT_MAX_APX_APPROVAL;
    if (amountRaw > cap) {
      throw new ContractError(400, 'invalid_approve_amount', `${token} 授权额度超过合约硬上限`);
    }
    if (context.legacy && amountRaw !== 0n) throw new ContractError(409, 'legacy_vault', '旧版金库仅支持撤销授权');
    if (amountRaw > 0n && (typeof raw.expectedAllowanceRaw !== 'string' || !/^\d{1,78}$/.test(raw.expectedAllowanceRaw))) {
      throw new ContractError(400, 'expected_allowance_required', '更新授权须提供确认时的剩余额度 expectedAllowanceRaw');
    }
    const expectedAllowance = amountRaw === 0n ? 0n : BigInt(raw.expectedAllowanceRaw as string);
    if (expectedAllowance > cap) throw new ContractError(400, 'invalid_allowance', '预期剩余额度超过合约上限');
    return {
      action,
      to: vault,
      value: '0',
      data: context.legacy
        ? encodeCall(selector('approveRelayer(address,uint256)'), [encodeAddress(meta.address), encodeUint256(0n)]) as Hex
        : encodeApproveRelayerCall(token, expectedAllowance, amountRaw),
      method: context.legacy ? 'approveRelayer(address,uint256)' : 'approveRelayer(address,uint256,uint256)',
      description: amountRaw === 0n
        ? `撤销金库对 GPv2VaultRelayer 的 ${token} 授权（归零）`
        : `授权金库 ${raw.amount.trim()} ${token} 给官方 GPv2VaultRelayer (${COW_CONTRACTS.vaultRelayer})`,
      warnings,
    };
  }

  if (action === 'revokeRelayerApprovals') {
    return {
      action,
      to: vault,
      value: '0',
      data: encodeRevokeRelayerApprovalsCall(),
      method: 'revokeRelayerApprovals()',
      description: '一键撤销金库对 GPv2VaultRelayer 的全部 USDC 与 apxUSD 授权',
      warnings,
    };
  }

  if (action === 'pause') {
    return { action, to: vault, value: '0', data: encodePauseCall(), method: 'pause()', description: '暂停金库所有 CoW 订单 ERC-1271 签名', warnings };
  }
  if (action === 'unpause') {
    return { action, to: vault, value: '0', data: encodeUnpauseCall(), method: 'unpause()', description: '恢复金库 CoW 订单 ERC-1271 签名', warnings };
  }
  if (action === 'emergencyPause') {
    return { action, to: vault, value: '0', data: encodeEmergencyPauseCall(), method: 'emergencyPause()', description: '紧急暂停金库', warnings };
  }
  if (action === 'bumpOrderEpoch') {
    return { action, to: vault, value: '0', data: encodeBumpOrderEpochCall(), method: 'bumpOrderEpoch()', description: '递增金库 orderEpoch，O(1) 作废全部旧代次在途 CoW 挂单', warnings };
  }
  if (action === 'setOperator') {
    const newOp = requireAddr(raw.newOperator, 'newOperator', true);
    if (newOp === vault) throw new ContractError(400, 'wallet_confusion', 'operator 不能等于金库地址');
    if (ZERO_ADDR_RE.test(newOp)) warnings.push('将 operator 设为零地址会立即吊销热钱包签单权限');
    return { action, to: vault, value: '0', data: encodeSetOperatorCall(newOp), method: 'setOperator(address)', description: `将金库 Operator 更新为 ${newOp}`, warnings };
  }
  if (action === 'setGuardConfig') {
    const cfg = parseGuardConfigInput(raw.guardConfig);
    return { action, to: vault, value: '0', data: encodeSetGuardConfigCall(cfg), method: 'setGuardConfig(GuardConfig)', description: '更新金库链上风控与价格护栏参数', warnings };
  }
  if (action === 'invalidateCowOrders') {
    if (!Array.isArray(raw.orderUids) || raw.orderUids.length === 0 || raw.orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
      throw new ContractError(400, 'invalid_order_uids', `orderUids 须包含 1–${VAULT_MAX_INVALIDATE_BATCH} 条有效 orderUid`);
    }
    const uids = raw.orderUids.map(u => {
      if (typeof u !== 'string' || !u.trim()) throw new ContractError(400, 'invalid_order_uids', 'orderUid 须为非空字符串');
      const clean = u.trim().toLowerCase();
      let unpacked;
      try {
        unpacked = unpackCowOrderUid(clean);
      } catch {
        throw new ContractError(400, 'invalid_order_uids', 'orderUid 格式无效，须为 56 字节十六进制');
      }
      if (unpacked.owner !== vault) throw new ContractError(400, 'vault_uid_mismatch', 'orderUid 不属于该金库地址');
      return clean;
    });
    return { action, to: vault, value: '0', data: encodeInvalidateCowOrdersCall(uids), method: 'invalidateCowOrders(bytes[])', description: `在 GPv2Settlement 链上作废 ${uids.length} 笔 CoW 挂单`, warnings };
  }
  if (action === 'transferOwnership') {
    const newOwner = requireAddr(raw.newOwner, 'newOwner');
    if (newOwner === vault) throw new ContractError(400, 'wallet_confusion', 'newOwner 不能等于金库地址');
    return { action, to: vault, value: '0', data: encodeTransferOwnershipCall(newOwner), method: 'transferOwnership(address)', description: `发起两步所有权转移至 ${newOwner}（须新 Owner 调 acceptOwnership 生效）`, warnings };
  }
  if (action === 'cancelOwnershipTransfer') {
    return { action, to: vault, value: '0', data: encodeCancelOwnershipTransferCall(), method: 'cancelOwnershipTransfer()', description: '取消待接收的所有权转移', warnings };
  }
  if (action === 'acceptOwnership') {
    return { action, to: vault, value: '0', data: encodeAcceptOwnershipCall(), method: 'acceptOwnership()', description: '新 Owner 接受金库所有权', warnings };
  }
  if (action === 'depositUsdc') {
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为正的 USDC 十进制数量');
    }
    const amtText = raw.amount.trim();
    const amountRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.usdc);
    if (amountRaw <= 0n || amountRaw > VAULT_MAX_USDC_APPROVAL) {
      throw new ContractError(400, 'invalid_amount', 'USDC 转入数量须大于 0 且不超过单次上限');
    }
    return {
      action,
      to: USDC_LOWER,
      value: '0',
      data: encodeCall(ABI_SELECTORS.transfer, [encodeAddress(vault), encodeUint256(amountRaw)]) as Hex,
      method: 'USDC.transfer(address,uint256)',
      description: `向金库合约 ${vault} 转入 ${amtText} USDC`,
      warnings,
    };
  }
  if (action === 'withdrawToken') {
    const tokenAddress = requireAddr(raw.tokenAddress, 'tokenAddress');
    const to = requireAddr(raw.to, 'to');
    if (raw.amountRaw !== undefined && raw.amountRaw !== null && typeof raw.amountRaw !== 'string') {
      throw new ContractError(400, 'invalid_amount', 'amountRaw 须为字符串');
    }
    if (raw.amount !== undefined && raw.amount !== null && typeof raw.amount !== 'string') {
      throw new ContractError(400, 'invalid_amount', 'amount 须为字符串');
    }
    const hasRaw = typeof raw.amountRaw === 'string' && raw.amountRaw.trim().length > 0;
    const hasHuman = typeof raw.amount === 'string' && raw.amount.trim().length > 0;
    if (hasRaw && hasHuman) {
      throw new ContractError(400, 'invalid_amount', 'amount 与 amountRaw 不能同时传入');
    }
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
      } else {
        throw new ContractError(400, 'invalid_amount', '非 USDC / apxUSD 代币请传入最小单位整数 amountRaw');
      }
    } else if (hasRaw) {
      const rawStr = (raw.amountRaw as string).trim();
      amtRaw = /^\d{1,128}$/.test(rawStr) ? BigInt(rawStr) : 0n;
    }
    if (amtRaw <= 0n || amtRaw > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取数量须为大于 0 且不超过 uint256 上限的有效数额');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeWithdrawTokenCall(tokenAddress, to, amtRaw),
      method: 'withdrawToken(address,address,uint256)',
      description: humanLabel
        ? `从金库提取 ${humanLabel} 至 ${to}`
        : `从金库提取代币 ${tokenAddress}（最小单位 ${amtRaw.toString()}）至 ${to}`,
      warnings,
    };
  }
  if (action === 'rescueERC20') {
    const tokenAddress = requireAddr(raw.tokenAddress, 'tokenAddress');
    const to = requireAddr(raw.to, 'to');
    return { action, to: vault, value: '0', data: encodeRescueErc20Call(tokenAddress, to), method: 'rescueERC20(address,address)', description: `提取金库中全部 ${tokenAddress} 余额至 ${to}`, warnings };
  }
  if (action === 'withdrawETH') {
    const to = requireAddr(raw.to, 'to');
    if (raw.amountWei !== undefined && raw.amountWei !== null && typeof raw.amountWei !== 'string') {
      throw new ContractError(400, 'invalid_amount', 'amountWei 须为字符串');
    }
    if (raw.amountEth !== undefined && raw.amountEth !== null && typeof raw.amountEth !== 'string') {
      throw new ContractError(400, 'invalid_amount', 'amountEth 须为字符串');
    }
    const hasWei = typeof raw.amountWei === 'string' && raw.amountWei.trim().length > 0;
    const hasEth = typeof raw.amountEth === 'string' && raw.amountEth.trim().length > 0;
    if (hasWei && hasEth) {
      throw new ContractError(400, 'invalid_amount', 'amountEth 与 amountWei 不能同时传入');
    }
    let amtWei = 0n;
    let ethLabel: string | null = null;
    if (hasEth) {
      const ethText = (raw.amountEth as string).trim();
      amtWei = parseDecimalToRaw(ethText, 18);
      ethLabel = `${ethText} ETH`;
    } else if (hasWei) {
      const rawStr = (raw.amountWei as string).trim();
      amtWei = /^\d{1,128}$/.test(rawStr) ? BigInt(rawStr) : 0n;
    }
    if (amtWei <= 0n || amtWei > UINT256_MAX) throw new ContractError(400, 'invalid_amount', '提取 ETH 数量须大于 0 且不超过 uint256 上限');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeWithdrawEthCall(to, amtWei),
      method: 'withdrawETH(address,uint256)',
      description: ethLabel
        ? `提取金库滞留的 ${ethLabel} 至 ${to}`
        : `提取金库意外滞留 ETH（${amtWei.toString()} wei）至 ${to}`,
      warnings,
    };
  }

  throw new ContractError(400, 'unsupported_action', `不支持的 Owner 操作：${action}`);
}

const UINT256_MAX = (1n << 256n) - 1n;
type NonceRange = { low: number; high: number };
type ReceiptProofSource = 'indexed' | 'recorded' | 'nonce';
export interface ApyxReceiptSearch {
  range?: NonceRange;
  paths?: NonNullable<FinalityCursor['ancestry']>[];
  nextProof?: ReceiptProofSource;
  retryAt?: number;
}
export type ApyxReceiptSearches = Map<string, ApyxReceiptSearch>;

export { parseApyxBlockHeader };

export async function checkLegacyNonceBeforeSigning(rpc: RpcClient, sender: string, highest: number | null, planned: number): Promise<number | null> {
  if (highest === null) return null;
  if (highest < planned) {
    try {
      const [chain, raw] = unwrap(await rpc.batch([
        { method: 'eth_chainId', params: [] }, { method: 'eth_getBlockByNumber', params: ['finalized', false] },
      ]));
      const final = parseApyxBlockHeader(raw);
      if (quantity(chain) === ETH_MAINNET_CHAIN_ID) {
        const next = quantity(await rpc.request('eth_getTransactionCount', [sender, { blockHash: final.hash, requireCanonical: true }]));
        if (next > BigInt(highest) && next <= BigInt(planned)) return Number(next - 1n);
      }
    } catch { /* 缺最终账户证据时保持签名阻断。 */ }
  }
  throw new ContractError(409, 'wallet_tx_unverified', `此发送者存在尚可能生效的历史交易（nonce ${highest}），请先核实原哈希。Vault 可用冷 Owner 的独立账户执行链上 pause`);
}

function pendingReceipt(detail?: string): ApproveReceiptStatus {
  return { state: 'pending', blockNumber: null, blockHash: null, gasUsed: null, effectiveGasPrice: null, detail };
}

const ETH_HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';

/** 索引回执、旧块线索和 nonce 最多提出三个高度。每轮推进一个深度证明，同高度共用结果。 */
function receiptBlockProof(rpc: RpcClient, final: ReceiptBlock, search: ApyxReceiptSearch, targets: Record<ReceiptProofSource, number | undefined>) {
  const sources: ReceiptProofSource[] = ['indexed', 'recorded', 'nonce'];
  const start = sources.indexOf(search.nextProof ?? 'indexed');
  const order = [...sources.slice(start), ...sources.slice(0, start)];
  const source = order.find(key => targets[key] !== undefined && targets[key]! < final.number);
  let selected = source && targets[source];
  let proof: Promise<ReceiptBlock> | undefined;
  return (height: number) => {
    if (height === final.number) return Promise.resolve(final);
    // nonce 区间可能在本轮才定位到唯一高度。
    selected ??= height;
    if (selected !== height) return undefined;
    if (!proof) {
      search.nextProof = sources[(sources.indexOf(source ?? 'nonce') + 1) % sources.length];
      const cursor: FinalityCursor = { ancestry: search.paths?.find(path => path.target === height) };
      proof = resolveFinalizedAncestor(rpc, height, final, cursor, ETH_HISTORY_STORAGE).finally(() => {
        const paths = (search.paths ?? []).filter(path => path.target !== height);
        if (cursor.ancestry) paths.push(cursor.ancestry);
        search.paths = paths.slice(-3);
      });
    }
    return proof;
  };
}

function originalReceipt(raw: unknown, hash: string, sender: string) {
  const row = raw as Record<string, unknown> | null;
  if (typeof row?.transactionHash !== 'string' || lower(row.transactionHash) !== hash ||
      typeof row.from !== 'string' || lower(row.from) !== sender || typeof row.blockHash !== 'string' || !HASH_RE.test(row.blockHash)) return null;
  if (row.status !== '0x1' && row.status !== '0x0') return null;
  return {
    state: row.status === '0x1' ? 'confirmed' as const : 'reverted' as const,
    blockNumber: receiptBlockHeight(row.blockNumber), blockHash: lower(row.blockHash),
    gasUsed: row.gasUsed == null ? null : quantity(row.gasUsed).toString(),
    effectiveGasPrice: row.effectiveGasPrice == null ? null : quantity(row.effectiveGasPrice).toString(),
  };
}

/** 账户历史 nonce 只用来定位候选高度。单次轮询最多两批，各七个小查询，区间跨轮次保留。 */
async function narrowNonceRange(rpc: RpcClient, sender: string, nonce: bigint, range: NonceRange) {
  for (let round = 0; range.low < range.high && round < 2; round++) {
    const size = range.high - range.low + 1;
    const parts = Math.min(size, 8);
    const heights = Array.from({ length: parts - 1 }, (_, i) => range.low + Math.floor(size / parts * (i + 1)) - 1);
    const counts = unwrap(await rpc.batch(heights.map(height => ({ method: 'eth_getTransactionCount', params: [sender, toQuantity(height)] })))).map(quantity);
    let low = range.low;
    let high = range.high;
    for (const [i, count] of counts.entries()) {
      if (i > 0 && count < counts[i - 1]!) throw new Error('历史账户 nonce 倒退');
      if (count <= nonce) low = heights[i]! + 1;
      else high = Math.min(high, heights[i]!);
    }
    range.low = low;
    range.high = high;
  }
}

async function finalizedNonceTransaction(rpc: RpcClient, canonical: ReceiptBlock, sender: string, nonce: bigint) {
  const height = canonical.number;
  const raw = await rpc.request('eth_getBlockByNumber', [toQuantity(height), true]) as { transactions?: unknown } | null;
  const block = parseApyxBlockHeader(raw);
  if (block.number !== height || block.hash !== canonical.hash || !Array.isArray(raw?.transactions)) throw new Error('缺少规范区块的完整交易');
  let found: string | null = null;
  for (const tx of raw.transactions) {
    if (!isAddress(tx?.from) || typeof tx.hash !== 'string' || !HASH_RE.test(tx.hash)) throw new Error('区块交易缺少身份');
    if (lower(tx.from) !== sender || quantity(tx.nonce) !== nonce) continue;
    if (found || (tx.blockHash != null && String(tx.blockHash).toLowerCase() !== block.hash) ||
        (tx.blockNumber != null && quantity(tx.blockNumber) !== BigInt(height))) throw new Error('区块中同 nonce 的交易身份冲突');
    found = lower(tx.hash);
  }
  if (!found) throw new Error('未找到占用该 nonce 的最终交易');
  return { hash: found, block };
}

/** 原始交易须有最终规范回执。另一笔交易须在最终规范块正文中证明发送者、nonce 和交易哈希。 */
export async function checkApproveReceipt(
  rpc: RpcClient, ownerAddress: string, txHash: string, nonce: number,
  options: { submittedAt?: number; now?: () => number; searches?: ApyxReceiptSearches; knownBlock?: { number: number; hash: string } } = {},
): Promise<ApproveReceiptStatus> {
  if (!isAddress(ownerAddress) || !HASH_RE.test(txHash) || !Number.isSafeInteger(nonce) || nonce < 0) throw new Error('无法核对本地交易身份');
  const owner = lower(ownerAddress), hash = lower(txHash), target = BigInt(nonce);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['finalized', false] },
    { method: 'eth_getTransactionReceipt', params: [hash] },
  ]).catch(() => null);
  if (!replies) return pendingReceipt('RPC 未能提供交易回执与最终区块。请暂停实盘，在钱包设置切换以太坊主网 RPC，系统将继续核对原哈希');
  const [chain, header, receipt] = replies;
  if (!chain?.ok) throw chain?.error ?? new Error('RPC 缺少链编号');
  const chainId = quantity(chain.result);
  if (chainId !== ETH_MAINNET_CHAIN_ID) throw new Error(`RPC 链编号为 ${chainId}，并非以太坊主网（1），拒绝采信回执`);
  let final: ReceiptBlock;
  try {
    if (!header?.ok) throw new Error();
    final = parseApyxBlockHeader(header.result);
  } catch {
    return pendingReceipt('无法核实最终区块。请暂停实盘，在钱包设置切换支持 finalized 的以太坊主网 RPC，系统将继续核对原哈希');
  }

  const search = options.searches?.get(hash) ?? {};
  options.searches?.set(hash, search);
  let indexed: ReturnType<typeof originalReceipt> = null;
  try {
    if (receipt?.ok && receipt.result != null) indexed = originalReceipt(receipt.result, hash, owner);
  } catch { /* 解析失败仍可使用最终块中的原回执或同 nonce 的完整交易。 */ }
  const known = options.knownBlock;
  const knownHeight = known && Number.isSafeInteger(known.number) && known.number >= 0 &&
    known.number <= final.number && HASH_RE.test(known.hash) ? known.number : undefined;
  const nonceHeight = search.range?.low === search.range?.high ? search.range?.low : undefined;
  const proveBlock = receiptBlockProof(rpc, final, search, { indexed: indexed?.blockNumber, recorded: knownHeight, nonce: nonceHeight });
  let pendingProof: string | undefined;
  if (indexed && indexed.blockNumber <= final.number) {
    try {
      const canonical = await proveBlock(indexed.blockNumber);
      if (canonical?.hash === indexed.blockHash) {
        options.searches?.delete(hash);
        return indexed;
      }
    } catch (error) {
      if (error instanceof ReceiptAncestryPending) pendingProof = error.message;
    }
  }

  if (known && knownHeight !== undefined) {
    try {
      const block = await proveBlock(knownHeight);
      if (block?.hash === lower(known.hash)) {
        const result = await originalReceiptInBlock(rpc, block, hash, owner);
        if (result) { options.searches?.delete(hash); return result; }
      }
    } catch (error) {
      if (error instanceof ReceiptAncestryPending) pendingProof = error.message;
    }
  }

  const now = (options.now ?? Date.now)();
  if (search.retryAt && now < search.retryAt) return pendingReceipt(pendingProof);
  try {
    if (!search.range || search.range.high > final.number) {
      const recent = Math.max(0, final.number - 32);
      const countAt = (height: number) => ({ method: 'eth_getTransactionCount', params: [owner, toQuantity(height)] });
      const [last, earlier] = await rpc.batch([countAt(final.number), countAt(recent)]);
      if (!last?.ok) throw new Error('缺少最终账户 nonce');
      const lastCount = quantity(last.result);
      if (lastCount <= target) {
        delete search.range;
        if (pendingProof) return pendingReceipt(pendingProof);
        if (indexed && indexed.blockNumber > final.number) return pendingReceipt('已收到链尖回执，等待最终区块确认');
        const delayed = options.submittedAt !== undefined && now - options.submittedAt >= 120_000;
        return pendingReceipt(delayed ? '最终区块尚未使用该 nonce，继续按原哈希核对。可暂停实盘后更换主网 RPC 核验' : undefined);
      }
      search.range = { low: 0, high: final.number };
      if (earlier?.ok) {
        const earlierCount = quantity(earlier.result);
        if (earlierCount > lastCount || (recent === final.number && earlierCount !== lastCount)) throw new Error('最终区块的账户 nonce 互相矛盾');
        if (earlierCount <= target) search.range.low = recent + 1;
        else search.range.high = recent;
      }
    }
    await narrowNonceRange(rpc, owner, target, search.range);
    if (search.range.low !== search.range.high) return pendingReceipt('最终 nonce 已被使用，正在定位实际入块的交易');
    const block = await proveBlock(search.range.low);
    if (!block) return pendingReceipt(pendingProof ?? '正在分批核实同 nonce 交易的最终规范块');
    const tx = await finalizedNonceTransaction(rpc, block, owner, target);
    if (tx.hash !== hash) {
      options.searches?.delete(hash);
      return { state: 'replaced', blockNumber: tx.block.number, blockHash: tx.block.hash,
        gasUsed: null, effectiveGasPrice: null, detail: `同 nonce 的最终交易为 ${tx.hash}` };
    }
    // 原号已最终入块，即使单笔哈希索引失效，也只能用该原号、区块和发送者吻合的回执判定成功或回滚。
    const result = await originalReceiptInBlock(rpc, tx.block, hash, owner);
    if (result) {
      options.searches?.delete(hash);
      return result;
    }
  } catch (error) {
    if (error instanceof ReceiptAncestryPending) return pendingReceipt(error.message);
  }
  delete search.range;
  search.retryAt = now + 60_000;
  return pendingReceipt(pendingProof ?? '缺少可核实的最终交易或回执。请暂停实盘，在钱包设置切换支持历史账户 nonce、区块完整交易和回执的以太坊主网 RPC，系统将继续核对');
}

async function originalReceiptInBlock(rpc: RpcClient, block: ReceiptBlock, hash: string, owner: string) {
  const receipts = await rpc.request('eth_getBlockReceipts', [toQuantity(block.number)]);
  if (!Array.isArray(receipts)) return null;
  const matches = receipts.filter(r => typeof r?.transactionHash === 'string' && lower(r.transactionHash) === hash);
  const result = matches.length === 1 ? originalReceipt(matches[0], hash, owner) : null;
  return result?.blockNumber === block.number && result.blockHash === block.hash ? result : null;
}

/** 广播已签名交易，区分节点明确拒收与网络不确定错误。 */
export async function broadcastSignedTransaction(rpc: RpcClient, signed: { raw: Hex; hash: string }): Promise<{ outcome: 'sent'; hash: string } | { outcome: 'rejected'; reason: string }> {
  try {
    const hash = await rpc.request('eth_sendRawTransaction', [signed.raw], 12_000);
    if (typeof hash !== 'string' || !HASH_RE.test(hash) || hash.toLowerCase() !== signed.hash) {
      throw new Error('节点回显的交易哈希不符，继续按原哈希核对');
    }
    return { outcome: 'sent', hash: hash.toLowerCase() };
  } catch (error) {
    if (error instanceof RpcError) {
      const explicit = error.code === -32601 || error.code === -32602
        || /^(?:insufficient funds|intrinsic gas too low|invalid sender|max fee per gas less than block base fee)\b/i.test(error.message);
      if (explicit) return { outcome: 'rejected', reason: error.message.slice(0, 160) };
    }
    throw error;
  }
}

export function formatRawUnits(raw: string | bigint, decimals: number, fracDigits = 4): string {
  const n = typeof raw === 'bigint' ? raw : BigInt(raw);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rem = abs % base;
  const fracStr = rem.toString().padStart(decimals, '0').slice(0, fracDigits).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole.toString()}${fracStr ? `.${fracStr}` : ''}`;
}

export function parseDecimalToRaw(value: string | number, decimals: number): bigint {
  const str = typeof value === 'number' ? value.toFixed(decimals) : value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(str)) throw new ContractError(400, 'invalid_amount', '金额须为非负十进制数字');
  const [whole, frac = ''] = str.split('.');
  if (frac.length > decimals) throw new ContractError(400, 'invalid_amount', `小数位数不能超过 ${decimals} 位`);
  return BigInt(whole!) * (10n ** BigInt(decimals)) + BigInt(frac.padEnd(decimals, '0') || '0');
}

export { toQuantity };
