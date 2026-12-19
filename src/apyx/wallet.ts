// Apyx 专用以太坊主网钱包管理（EOA 兼容模式与 ERC-1271 Vault 冷热分权模式）、余额/授权读取与严格白名单交易发送（docs/apyx.md 第 6.3 节）。
// 强安全边界：
// 1) 热钱包私钥（eoa.privateKey 或 vault.operatorPrivateKey）与可选自定义 RPC 存在数据目录 apyx-wallet.json（0o600 原子替换，启动与移除自动清理 .tmp）；
// 2) 与本平台全部 ASTER 账户/签名地址及 MEV 热钱包双向动态互斥；Vault 模式下严禁 operator == vault 或 operator == owner 或 vault == owner；
// 3) 链上交易白名单硬锁：
//    - EOA 模式仅允许 chainId=1、value=0、to∈{USDC, apxUSD}、data=approve(GPv2VaultRelayer, boundedAmount)；
//    - Vault 模式严禁服务器签发 ERC-20 approve/提币/改参，仅允许 operator 调用 vaultAddress 的 invalidateOrders / bumpOrderEpoch / emergencyPause；
// 4) 任何返回值、报错、日志绝不带私钥或完整自定义 RPC URL。
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import {
  checkedBlockNumber as receiptBlockHeight, FinalityProofPending as ReceiptAncestryPending,
  parseFinalityBlockHeader as parseApyxBlockHeader, resolveCurrentFinalizedAncestor,
  type CurrentFinalityCursor, type FinalityBlockHeader as ReceiptBlock, type FinalityCursor,
} from '../chain-finality.ts';
import { keccak256, recoverDigestAddress } from '../aster/eip712.ts';
import {
  abiEncode,
  addressOf,
  bytesOf,
  encodeSignedTransaction,
  eventTopic,
  hexOf,
  isAddress,
  lower,
  minimalBytes,
  quantity,
  rlpEncode,
  signTransaction,
  toQuantity,
  unsignedTransaction,
  type Eip1559Transaction,
  type Hex,
} from '../mev/codec.ts';
import { cowSettlementBlock, cowTradeBlockHash, resolveCowTradeBlockLookback, type CowProofProgress } from './cow-finality.ts';
import { createRpc, RpcError, RpcTransportError, unwrap, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import {
  ABI_SELECTORS,
  decodeAggregate3,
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
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
  MAX_RPC_HEAD_JUMP_BLOCKS,
  validEthRpcUrl,
  vaultHeadIsCurrent,
} from './contracts.ts';
import { COW_MAINNET_DOMAIN_SEPARATOR_HEX, encodeCowFilledAmountCall, unpackCowOrderUid } from './cow-eip712.ts';
import { sanitizeExecError, type ApyxApproveTxRecord, type ApyxVaultTxKind, type ApyxVaultTxRecord, type ApyxWalletMode } from './exec-types.ts';
import { createKeepAliveFetch } from './http-pool.ts';
import { hashKyberOrderStruct, computeKyberOrderDigest, type KyberDsloOrder } from './kyber-eip712.ts';
import {
  DEFAULT_VAULT_GUARD_CONFIG,
  DEFAULT_VAULT_GUARD_CONFIG_V3,
  EMPTY_BYTECODE_HASH,
  VAULT_MAX_APX_APPROVAL,
  VAULT_MAX_INVALIDATE_BATCH,
  VAULT_MAX_USDC_APPROVAL,
  ZERO_BYTES32,
  computeRuntimeCodeHash,
  computeVaultDomainSeparator,
  decodeVaultState,
  encodeAcceptOwnershipCall,
  encodeAdvanceProtocolNonceCall,
  encodeApproveRelayerCall,
  encodeApproveSpenderCall,
  encodeBumpOrderEpochCall,
  encodeCancelOwnershipTransferCall,
  encodeCancelProtocolOrdersCall,
  encodeEmergencyPauseCall,
  encodeGetStateCall,
  encodeInvalidateOrdersCall,
  encodeIsValidSignatureCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeRevokeAllSpenderApprovalsCall,
  encodeRevokeRelayerApprovalsCall,
  encodeSetGuardConfigCall,
  encodeSetGuardConfigV3Call,
  encodeSetOperatorCall,
  encodeTransferOwnershipCall,
  encodeUnpauseCall,
  encodeWithdrawEthCall,
  encodeWithdrawTokenCall,
  isValidVaultDomainName,
  isValidVaultDomainVersion,
  validateGuardConfig,
  validateGuardConfigV3,
  type VaultDomainIdentity,
  type VaultGuardConfig,
  type VaultGuardConfigV3,
  type VaultLimitOrderStruct,
} from './vault-codec.ts';

export type ApyxApproveToken = 'USDC' | 'apxUSD';
export type ApyxVaultApproveToken = 'USDC' | 'apxUSD' | 'apyUSD';

/** 有界授权硬上限：绝不自动签发 uint256.max 无限授权。 */
export const MAX_APPROVE_USDC_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.usdc);
export const MAX_APPROVE_APX_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.apxUsd);
/** 单笔简单合约交易（approve / bumpOrderEpoch / emergencyPause）允许的最大 Gas 费上限（0.02 ETH）。 */
export const MAX_APPROVE_FEE_WEI = 20_000_000_000_000_000n;
export const MAX_APPROVE_GAS_LIMIT = 120_000n;
export const VAULT_DEPLOY_REDEPLOY_AFTER_MS = 5 * 60_000;
export const VAULT_DEPLOY_MISSING_LIMIT = 3;

/** 同 nonce 替换交易的 EVM CREATE 合约地址（供循环贷等需要浏览器/热钱包部署的模块复用）。 */
export function computeCreateAddress(sender: string, nonce: number | bigint): string {
  if (!isAddress(sender)) throw new TypeError('无效的部署者以太坊地址');
  if (typeof nonce === 'bigint') {
    if (nonce < 0n || nonce > 0xffff_ffff_ffff_ffffn) throw new RangeError('nonce 超出 uint64 范围');
  } else if (!Number.isSafeInteger(nonce) || nonce < 0) {
    throw new RangeError('nonce 须为非负安全整数');
  }
  return hexOf(keccak256(rlpEncode([bytesOf(lower(sender)), minimalBytes(BigInt(nonce))])).subarray(12));
}
export const MAX_VAULT_SIMPLE_GAS_LIMIT = 150_000n;
export const MAX_VAULT_INVALIDATE_BASE_GAS = 120_000n;
export const MAX_VAULT_INVALIDATE_PER_ORDER_GAS = 65_000n;
export const MAX_VAULT_OP_FEE_WEI = 50_000_000_000_000_000n;
/** L084：金库紧急撤单 / bumpOrderEpoch / emergencyPause 独立高 Gas 预算上限，避免牛市/拥堵高 Gas 时阻断减险。 */
export const MAX_VAULT_URGENT_SIMPLE_FEE_WEI = 250_000_000_000_000_000n;
export const MAX_VAULT_URGENT_OP_FEE_WEI = 500_000_000_000_000_000n;
export const NORMAL_PRIORITY_FEE_CAP_WEI = 10_000_000_000n; // 10 gwei
export const URGENT_PRIORITY_FEE_CAP_WEI = 150_000_000_000n; // 150 gwei
export const MIN_URGENT_PRIORITY_FEE_WEI = 3_000_000_000n; // 3 gwei
export const DEFAULT_APPROVE_PRIORITY_FEE_WEI = 1_500_000_000n; // 1.5 gwei
export const MAX_WALLET_RPC_URLS = 8;

export interface ApyxEoaWalletFile {
  mode?: 'eoa';
  privateKey: string;
  rpcUrl?: string;
  rpcUrls?: string[];
}

export interface ApyxVaultWalletFile {
  mode: 'vault';
  operatorPrivateKey: string;
  vaultAddress: string;
  expectedCodeHash: string;
  domainName: string;
  domainVersion: string;
  expectedOwner?: string;
  rpcUrl?: string;
  rpcUrls?: string[];
}

export type ApyxWalletFile = ApyxEoaWalletFile | ApyxVaultWalletFile;

export interface ApyxOnchainVaultState {
  vaultAddress: string;
  expectedCodeHash: string;
  codeHashActual: string | null;
  codeVerified: boolean;
  codeHashMismatch: boolean;
  codeMissing: boolean;
  stateReadUnauthorized: boolean;
  owner: string | null;
  pendingOwner: string | null;
  operator: string | null;
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paused: boolean | null;
  orderEpoch: string | null;
  settlement: string | null;
  vaultRelayer: string | null;
  quoteToken: string | null;
  baseToken: string | null;
  protocolMatches: boolean;
  pairMatches: boolean;
  domainMatches: boolean;
  maxBuyPriceRaw: string | null;
  minSellPriceRaw: string | null;
  maxOrderDuration: number | null;
  allowSellOrders: boolean | null;
  vaultEthWei: string | null;
  /** v3 多协议与双标的金库字段（v2 金库自动回退为 2 / null / false）。 */
  vaultVersion?: 2 | 3;
  limitOrderProtocol?: string | null;
  limitOrderDomainSeparator?: string | null;
  protocolFeeRecipient?: string | null;
  maxProtocolFeeUnits?: number | null;
  secondaryBaseToken?: string | null;
  secondaryBaseDecimals?: number | null;
  secondaryMaxBuyPriceRaw?: string | null;
  secondaryMinSellPriceRaw?: string | null;
  allowSecondarySellOrders?: boolean | null;
  protocolNonce?: string | null;
  kyberProtocolMatches?: boolean;
  secondaryBaseMatches?: boolean;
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
  apyBalanceRaw?: string;
  usdcAllowanceRaw: string;
  apxAllowanceRaw: string;
  apyAllowanceRaw?: string;
  kyberUsdcAllowanceRaw?: string;
  kyberApxAllowanceRaw?: string;
  kyberApyAllowanceRaw?: string;
  checkedAt: number;
}

export type VaultOperatorTxAction =
  | { kind: 'invalidate_orders'; orderUids: readonly string[] }
  | { kind: 'bump_epoch' }
  | { kind: 'emergency_pause' }
  | { kind: 'cancel_kyber_orders'; orders: readonly KyberDsloOrder[] }
  | { kind: 'advance_kyber_nonce' };

export interface PlannedVaultOperatorTx {
  kind: ApyxVaultTxKind;
  vaultAddress: string;
  operatorAddress: string;
  orderUids: string[];
  kyberOrdersJson?: string | null;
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
  replacementTxHash?: string | null;
}

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const ZERO_ADDR_RE = /^0x0{40}$/i;
const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const RELAYER_LOWER = lower(COW_CONTRACTS.vaultRelayer);
const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);
const KYBER_DSLO_LOWER = lower(KYBER_DSLO_CONTRACTS.protocol);
const KYBER_FEE_RECIPIENT_LOWER = lower(KYBER_DSLO_CONTRACTS.feeRecipient);
const MULTICALL3_LOWER = lower(APYX_CONTRACTS.multicall3);
const ERC1271_MAGIC_WORD = '0x1626ba7e' + '0'.repeat(56);

function isValidExpectedCodeHash(value: unknown): value is string {
  if (typeof value !== 'string' || !HASH_RE.test(value)) return false;
  const low = value.toLowerCase();
  return low !== ZERO_BYTES32 && low !== EMPTY_BYTECODE_HASH;
}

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

export function walletExpectedCodeHash(wallet: ApyxWalletFile): string | null {
  return wallet.mode === 'vault' ? wallet.expectedCodeHash.toLowerCase() : null;
}

export function walletVaultDomain(wallet: ApyxWalletFile): VaultDomainIdentity | null {
  return wallet.mode === 'vault'
    ? { domainName: wallet.domainName, domainVersion: wallet.domainVersion }
    : null;
}

function isNonZeroAddress(addr: unknown): addr is string {
  return isAddress(addr) && !ZERO_ADDR_RE.test(addr);
}

function validRpcUrlsArray(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_WALLET_RPC_URLS) return false;
  return value.every(item => typeof item === 'string' && validEthRpcUrl(item));
}

function validWalletObject(value: unknown): value is ApyxWalletFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (raw.rpcUrls !== undefined && !validRpcUrlsArray(raw.rpcUrls)) return false;

  if (raw.mode === undefined || raw.mode === 'eoa') {
    if (keys.some(k => k !== 'mode' && k !== 'privateKey' && k !== 'rpcUrl' && k !== 'rpcUrls')) return false;
    if (typeof raw.privateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.privateKey)) return false;
    try { addressOf(raw.privateKey); } catch { return false; }
    return true;
  }

  if (raw.mode === 'vault') {
    const allowed = new Set([
      'mode',
      'operatorPrivateKey',
      'vaultAddress',
      'expectedCodeHash',
      'domainName',
      'domainVersion',
      'expectedOwner',
      'rpcUrl',
      'rpcUrls',
    ]);
    if (keys.some(k => !allowed.has(k))) return false;
    if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
    if (!isNonZeroAddress(raw.vaultAddress)) return false;
    if (!isValidExpectedCodeHash(raw.expectedCodeHash)) return false;
    if (!isValidVaultDomainName(raw.domainName)) return false;
    if (!isValidVaultDomainVersion(raw.domainVersion)) return false;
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

/** 清理磁盘上无法加载（旧版或损坏）的 apyx-wallet.json 时前端必须显式传入的确认口令。 */
export const APYX_REMOVE_INVALID_WALLET_CONFIRM = 'REMOVE_INVALID_WALLET';

/** 纯结构诊断：仅检查字段名与 mode，绝不读取或回显任何私钥、地址或 RPC URL 内容。 */
function diagnoseInvalidWalletObject(parsed: unknown): string {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const raw = parsed as Record<string, unknown>;
    if (raw.mode === 'vault') {
      const hasLegacyCreationTx = Object.prototype.hasOwnProperty.call(raw, 'creationTxHash');
      const missingGenericFields = !Object.prototype.hasOwnProperty.call(raw, 'expectedCodeHash')
        || !Object.prototype.hasOwnProperty.call(raw, 'domainName')
        || !Object.prototype.hasOwnProperty.call(raw, 'domainVersion');
      if (hasLegacyCreationTx || missingGenericFields) {
        return `检测到旧版 Apyx Vault 钱包配置（${APYX_WALLET_FILE} 缺少 expectedCodeHash / EIP-712 域配置，已按安全策略拒绝加载）；请先清除旧钱包配置后再重新绑定通用金库`;
      }
    }
  }
  return `${APYX_WALLET_FILE} 格式无效`;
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
  if (!validWalletObject(parsed)) throw new Error(diagnoseInvalidWalletObject(parsed));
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

export function hasApyxWalletFile(dir: string): boolean {
  return existsSync(join(dir, APYX_WALLET_FILE));
}

/** 仅返回脱敏后的 RPC 主机名（绝不泄露服务商路径密钥）。 */
export function walletRpcHost(rpcUrl: string | undefined): string {
  if (!rpcUrl) return '默认公共以太坊节点';
  try { return new URL(rpcUrl).hostname; } catch { return '自定义以太坊节点'; }
}

export function resolveWalletRpcUrls(wallet: { rpcUrl?: string; rpcUrls?: readonly string[] } | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | undefined): void => {
    const trimmed = candidate?.trim();
    if (!trimmed || !validEthRpcUrl(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  push(wallet?.rpcUrl);
  if (wallet?.rpcUrls) {
    for (const u of wallet.rpcUrls) push(u);
  }
  push(process.env.APYX_ETH_RPC_URL);
  const envMulti = process.env.APYX_ETH_RPC_URLS?.trim();
  if (envMulti) {
    for (const item of envMulti.split(/[\s,]+/)) push(item);
  }
  if (out.length === 0) {
    for (const fallback of DEFAULT_ETH_RPC_URLS) push(fallback);
  }
  return out.length > 0 ? out : [DEFAULT_ETH_RPC_URLS[0]];
}

export function resolveWalletRpcUrl(wallet: { rpcUrl?: string; rpcUrls?: readonly string[] } | null): string {
  return resolveWalletRpcUrls(wallet)[0]!;
}

export interface ParsedApyxWalletSetup {
  wallet: ApyxWalletFile;
  mode: ApyxWalletMode;
  address: string;
  operatorAddress: string;
  tradingAddress: string;
  vaultAddress: string | null;
  expectedCodeHash: string | null;
  domain: VaultDomainIdentity | null;
  expectedOwner: string | null;
}

function parseOptionalRpcUrlField(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !validEthRpcUrl(raw.trim())) {
    throw new ContractError(400, 'invalid_rpc', '以太坊主网 RPC 地址须为 https://（本机或内网自建节点允许 http://），且不可含账号密码');
  }
  return raw.trim();
}

function parseOptionalRpcUrlsField(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_rpc', 'rpcUrls 须为以太坊主网 RPC 地址数组');
  }
  if (raw.length === 0) return undefined;
  if (raw.length > MAX_WALLET_RPC_URLS) {
    throw new ContractError(400, 'invalid_rpc', `备选以太坊主网 RPC 最多支持 ${MAX_WALLET_RPC_URLS} 个`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !validEthRpcUrl(item.trim())) {
      throw new ContractError(400, 'invalid_rpc', 'rpcUrls 中每一项须为有效的 https://（本机或内网允许 http://）且不含账号密码');
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out.length > 0 ? out : undefined;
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

/** 换钥请求只确认原绑定，并提供新私钥。身份、RPC 与其他秘密一律取自已复核的原文件。 */
export function walletWithRotatedOperator<T extends { vaultAddress: string; operatorPrivateKey: string }>(disk: T, body: unknown): T {
  const raw = exactSecretKeys(body, ['confirmVault', 'previousOperator', 'operatorPrivateKey']);
  const previous = lower(addressOf(disk.operatorPrivateKey));
  if (typeof raw.confirmVault !== 'string' || lower(raw.confirmVault.trim()) !== lower(disk.vaultAddress)
      || typeof raw.previousOperator !== 'string' || lower(raw.previousOperator.trim()) !== previous) {
    throw new ContractError(409, 'wallet_changed', '金库或原 Operator 已变化，请重新核对当前绑定');
  }
  const key = normalizePrivateKeyInput(raw.operatorPrivateKey, '新 Operator 私钥');
  if (key.address === previous) throw new ContractError(400, 'operator_unchanged', '新 Operator 与原 Operator 相同');
  return { ...disk, operatorPrivateKey: key.privateKey };
}

/** 旧 Operator 可能已经通过另一节点发送交易，须等交易计数到达最终区块。 */
export async function checkRotationNonce(rpc: RpcClient, previousOperator: string): Promise<number> {
  const replies = await rpc.batch(['finalized', 'latest', 'pending'].map(tag => ({
    method: 'eth_getTransactionCount', params: [previousOperator, tag],
  })));
  const counts = replies.map(r => r.ok && typeof r.result === 'string' && /^0x[0-9a-f]+$/i.test(r.result) ? BigInt(r.result) : null);
  const final = counts[0];
  if (counts.length !== 3 || final == null || final > BigInt(Number.MAX_SAFE_INTEGER) || counts.includes(null)) {
    throw new ContractError(502, 'rpc_incomplete', '无法核实原 Operator 的主网交易计数');
  }
  if (counts.some(count => count !== final)) {
    throw new ContractError(409, 'operator_nonce_pending', '原 Operator 尚有未终局交易，请等待最终确认后再换钥');
  }
  return Number(final);
}

/** 校验页面录入热钱包/通用金库配置，并强制拒绝与 ASTER / MEV 等模块或 Owner/Vault 地址混用。 */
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
  const rpcUrls = parseOptionalRpcUrlsField(raw.rpcUrls);

  if (mode === 'eoa') {
    for (const k of Object.keys(raw)) {
      if (k !== 'mode' && k !== 'privateKey' && k !== 'rpcUrl' && k !== 'rpcUrls') {
        throw new ContractError(400, 'unknown_field', `EOA 钱包配置包含不支持的字段：${k}`);
      }
    }
    const { privateKey, address } = normalizePrivateKeyInput(raw.privateKey, '热钱包私钥');
    if (otherWallets.some(addr => isAddress(addr) && lower(addr) === address)) {
      throw new ContractError(409, 'wallet_shared', '该热钱包地址已被本平台其他模块（ASTER 或 MEV）占用，Apyx 执行必须使用独立专用热钱包');
    }
    const wallet: ApyxEoaWalletFile = {
      ...(modeInput === 'eoa' ? { mode: 'eoa' } : {}),
      privateKey,
      ...(rpcUrl ? { rpcUrl } : {}),
      ...(rpcUrls ? { rpcUrls } : {}),
    };
    return {
      wallet,
      mode: 'eoa',
      address,
      operatorAddress: address,
      tradingAddress: address,
      vaultAddress: null,
      expectedCodeHash: null,
      domain: null,
      expectedOwner: null,
    };
  }

  const allowedVaultFields = new Set([
    'mode',
    'operatorPrivateKey',
    'vaultAddress',
    'expectedCodeHash',
    'domainName',
    'domainVersion',
    'expectedOwner',
    'rpcUrl',
    'rpcUrls',
  ]);
  for (const k of Object.keys(raw)) {
    if (!allowedVaultFields.has(k)) {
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
  const expectedCodeHashRaw = typeof raw.expectedCodeHash === 'string' ? raw.expectedCodeHash.trim().toLowerCase() : '';
  if (!isValidExpectedCodeHash(expectedCodeHashRaw)) {
    throw new ContractError(400, 'invalid_code_hash', 'expectedCodeHash 须为有效的非零、非空字节码 keccak256 哈希（0x + 64 位十六进制）');
  }
  const domainName = typeof raw.domainName === 'string' ? raw.domainName.trim() : '';
  if (!isValidVaultDomainName(domainName)) {
    throw new ContractError(400, 'invalid_domain_name', 'domainName 须为 1–64 个可见字符（与私有部署时传入的 EIP-712 名称一致）');
  }
  const domainVersion = typeof raw.domainVersion === 'string' ? raw.domainVersion.trim() : '';
  if (!isValidVaultDomainVersion(domainVersion)) {
    throw new ContractError(400, 'invalid_domain_version', 'domainVersion 须为 1–32 个可见字符（与私有部署时传入的 EIP-712 版本一致）');
  }
  if (typeof raw.expectedOwner !== 'string' || !isNonZeroAddress(raw.expectedOwner.trim())) {
    throw new ContractError(400, 'invalid_owner_address', '绑定通用金库必须提供有效的非零冷钱包 expectedOwner 地址');
  }
  const expectedOwner = lower(raw.expectedOwner.trim());
  if (expectedOwner === operatorAddress || expectedOwner === vaultAddress) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Owner 冷钱包地址不能与 Operator 或 Vault 金库地址重合');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === operatorAddress)) {
    throw new ContractError(409, 'wallet_shared', '该 Operator 热钱包地址已被本平台其他模块（ASTER 或 MEV）占用，Apyx 执行必须使用独立专用热钱包');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === vaultAddress)) {
    throw new ContractError(409, 'wallet_shared', 'Vault 金库地址不能与本平台其他模块地址冲突');
  }
  const wallet: ApyxVaultWalletFile = {
    mode: 'vault',
    operatorPrivateKey,
    vaultAddress,
    expectedCodeHash: expectedCodeHashRaw,
    domainName,
    domainVersion,
    ...(expectedOwner ? { expectedOwner } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(rpcUrls ? { rpcUrls } : {}),
  };
  return {
    wallet,
    mode: 'vault',
    address: vaultAddress,
    operatorAddress,
    tradingAddress: vaultAddress,
    vaultAddress,
    expectedCodeHash: expectedCodeHashRaw,
    domain: { domainName, domainVersion },
    expectedOwner,
  };
}

export function parseApyxWalletRpcConfig(body: unknown): { rpcUrl?: string; rpcUrls?: string[] } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (k !== 'rpcUrl' && k !== 'rpcUrls') throw new ContractError(400, 'unknown_field', '请求体包含不支持的字段');
  }
  const rpcUrl = parseOptionalRpcUrlField(raw.rpcUrl);
  const rpcUrls = parseOptionalRpcUrlsField(raw.rpcUrls);
  return {
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(rpcUrls ? { rpcUrls } : {}),
  };
}

export function parseApyxWalletRpc(body: unknown): string | undefined {
  return parseApyxWalletRpcConfig(body).rpcUrl;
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
  const fetchImpl = options.fetchImpl ?? (createKeepAliveFetch() as unknown as FetchLike);
  return createRpc({
    url,
    fetchImpl,
    timeoutMs: options.timeoutMs ?? 8_000,
    signal: options.signal,
  });
}

export type RpcBroadcastDisposition = 'sent' | 'rejected' | 'unknown';

export interface RpcBroadcastAttempt {
  endpointLabel: string;
  disposition: RpcBroadcastDisposition;
  txHash: string | null;
  error: string | null;
  rpcCode: number | null;
  latencyMs: number;
}

export interface FailoverBroadcastResult {
  outcome: RpcBroadcastDisposition;
  hash: string;
  txHash: string;
  attempts: RpcBroadcastAttempt[];
  error: string | null;
}

/**
 * 多 RPC 故障转移广播失败时抛出的结构化错误（P1 #1 / L213）：
 * 完整保留全部已尝试端点的结果，绝不让后续节点的明确拒收覆盖先前节点的超时/不确定状态。
 */
export class FailoverBroadcastError extends Error {
  readonly disposition: 'rejected' | 'unknown';
  readonly hasUnknownOutcome: boolean;
  readonly allDeterministicRejected: boolean;
  readonly attempts: readonly RpcBroadcastAttempt[];
  readonly causeError: unknown;
  constructor(
    message: string,
    info: {
      disposition: 'rejected' | 'unknown';
      hasUnknownOutcome: boolean;
      allDeterministicRejected: boolean;
      attempts: readonly RpcBroadcastAttempt[];
      causeError?: unknown;
    },
  ) {
    super(message);
    this.name = 'FailoverBroadcastError';
    this.disposition = info.disposition;
    this.hasUnknownOutcome = info.hasUnknownOutcome;
    this.allDeterministicRejected = info.allDeterministicRejected;
    this.attempts = info.attempts;
    this.causeError = info.causeError;
  }
}

export type BroadcastSignedTxResult =
  | {
      outcome: 'sent';
      hash: string;
      txHash: string;
      nonce: number | null;
      attempts: RpcBroadcastAttempt[];
    }
  | {
      outcome: 'rejected';
      hash: string;
      txHash: string;
      nonce: number | null;
      reason: string;
      attempts: RpcBroadcastAttempt[];
    }
  | {
      outcome: 'unknown';
      hash: string;
      txHash: string;
      nonce: number | null;
      reason: string;
      hasUnknownOutcome: true;
      allDeterministicRejected: false;
      attempts: RpcBroadcastAttempt[];
    };

export interface FailoverRpcHeadState {
  highestBlock: number;
  highestObservedAt?: number;
  highestSourceUrl?: string | null;
  corroboratedUrls?: Set<string>;
  lastPeerProbeAt: number;
  endpointHeights: Map<string, { blockNumber: number; observedAt: number; hasFreshTs?: boolean }>;
  singleNodeRecoveryCandidate?: { url: string; blockNumber: number; blockTimestampMs: number; observedAt: number } | null;
}

export interface FailoverEthMainnetRpc extends RpcClient {
  getHighWatermark(): number;
  getHeadConsensus(): { highestBlock: number; corroboratedCount: number; observedAt: number };
  recordHighWatermark(blockNumber: number): void;
  broadcastRawTransaction(rawTx: Hex, expectedHash: string, timeoutMs?: number): Promise<FailoverBroadcastResult>;
}

const DEFAULT_FAILOVER_MAX_BLOCK_LAG = 2;
const DEFAULT_FAILOVER_MAX_BLOCK_AGE_MS = 120_000;
const DEFAULT_FAILOVER_HEAD_PROBE_INTERVAL_MS = 30_000;
const DEFAULT_FAILOVER_HEAD_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_FAILOVER_POISON_RESET_STALE_MS = 120_000;
const FAILOVER_HEAD_STATE_BY_COOLDOWNS = new WeakMap<Map<string, number>, FailoverRpcHeadState>();

/** 清除故障转移 RPC 的历史最高区块水位与端点高度缓存（更换 RPC/钱包/重置时调用，防止旧节点水位误污染新节点）。 */
export function resetFailoverHeadState(target: Map<string, number> | FailoverRpcHeadState): void {
  if (target instanceof Map) {
    FAILOVER_HEAD_STATE_BY_COOLDOWNS.delete(target);
    return;
  }
  target.highestBlock = 0;
  target.highestObservedAt = 0;
  target.highestSourceUrl = null;
  target.corroboratedUrls?.clear();
  target.lastPeerProbeAt = 0;
  target.endpointHeights.clear();
  target.singleNodeRecoveryCandidate = null;
}

const UNCERTAIN_BROADCAST_ERR_RE = /\b(nonce too low|replacement (?:transaction )?underpriced|already known|known transaction|already imported|already exists|timeout|timed out|context deadline exceeded|deadline exceeded|eof|connection reset|rate.?limit|too many requests|internal error|service unavailable|temporarily unavailable|try again|busy|429|5\d\d)\b/i;

const EXPLICIT_BROADCAST_REJECT_RE = /\b(insufficient funds|intrinsic gas too low|gas too low|exceeds block gas limit|invalid sender|invalid signature|bad signature|max fee per gas less than block base fee|fee cap less than block base fee|max priority fee per gas higher than max fee per gas|nonce too high|invalid transaction|invalid raw transaction|tx type not supported|chain id mismatch|invalid chain id|oversized data|execution reverted|simulation reverted|transaction reverted|evm revert)\b|\brlp:/i;

/**
 * 保守白名单判明确未入池拒收（严守 L213）：
 * 仅明确未入池的 JSON-RPC 拒收返回 true；nonce too low / replacement underpriced / already known / 限流 / 5xx / 超时 / 传输异常一律返回 false（unknown）。
 */
export function isExplicitBroadcastRpcReject(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const msg = error.message ?? '';
  if (error.code === -32603 || error.code === -32005 || error.code === 408 || error.code === 429 || (error.code >= 500 && error.code < 600)) {
    return false;
  }
  if (UNCERTAIN_BROADCAST_ERR_RE.test(msg)) return false;
  if (error.code === -32600 || error.code === -32601 || error.code === -32602) return true;
  return EXPLICIT_BROADCAST_REJECT_RE.test(msg);
}

function sanitizeRpcEndpointLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || 'rpc';
  } catch {
    return 'rpc';
  }
}

function getOrCreateFailoverHeadState(
  cooldownMap: Map<string, number>,
  explicit?: FailoverRpcHeadState,
  initialHighWatermark?: number,
  nowMs?: number,
): FailoverRpcHeadState {
  const initHw = Number.isSafeInteger(initialHighWatermark) && (initialHighWatermark ?? 0) > 0
    ? Math.floor(initialHighWatermark!)
    : 0;
  if (explicit) {
    explicit.corroboratedUrls ??= new Set();
    if (initHw > explicit.highestBlock) {
      explicit.highestBlock = initHw;
      if (nowMs !== undefined) explicit.highestObservedAt = nowMs;
    }
    return explicit;
  }
  let state = FAILOVER_HEAD_STATE_BY_COOLDOWNS.get(cooldownMap);
  if (!state) {
    state = {
      highestBlock: initHw,
      highestObservedAt: initHw > 0 && nowMs !== undefined ? nowMs : 0,
      highestSourceUrl: null,
      corroboratedUrls: new Set(),
      lastPeerProbeAt: 0,
      endpointHeights: new Map(),
      singleNodeRecoveryCandidate: null,
    };
    FAILOVER_HEAD_STATE_BY_COOLDOWNS.set(cooldownMap, state);
  } else {
    state.corroboratedUrls ??= new Set();
    if (initHw > state.highestBlock) {
      state.highestBlock = initHw;
      if (nowMs !== undefined) state.highestObservedAt = nowMs;
    }
  }
  return state;
}

interface ObservedRpcHead {
  blockNumber: number;
  blockTimestampMs: number | null;
}

function extractObservedHead(method: string, params: readonly unknown[], result: unknown): ObservedRpcHead | null {
  if (method === 'eth_blockNumber') {
    if (typeof result === 'string' && /^0x[0-9a-fA-F]+$/.test(result)) {
      const n = Number(quantity(result));
      if (Number.isSafeInteger(n) && n > 0) return { blockNumber: n, blockTimestampMs: null };
    }
    return null;
  }
  if (method === 'eth_getBlockByNumber' && params[0] === 'latest') {
    if (!result || typeof result !== 'object') return null;
    const obj = result as { number?: unknown; timestamp?: unknown };
    if (typeof obj.number !== 'string' || !/^0x[0-9a-fA-F]+$/.test(obj.number)) return null;
    const n = Number(quantity(obj.number));
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    let tsMs: number | null = null;
    if (typeof obj.timestamp === 'string' && /^0x[0-9a-fA-F]+$/.test(obj.timestamp)) {
      const sec = Number(quantity(obj.timestamp));
      if (Number.isSafeInteger(sec) && sec > 0 && Number.isSafeInteger(sec * 1000)) {
        tsMs = sec * 1000;
      }
    }
    return { blockNumber: n, blockTimestampMs: tsMs };
  }
  if (method === 'eth_call' && params[1] === 'latest' && typeof result === 'string' && /^0x[0-9a-fA-F]{128,}$/.test(result)) {
    const callObj = params[0] as { to?: unknown; data?: unknown } | undefined;
    if (
      callObj
      && typeof callObj.to === 'string'
      && callObj.to.toLowerCase() === MULTICALL3_LOWER
      && typeof callObj.data === 'string'
    ) {
      const dataLower = callObj.data.toLowerCase();
      if (
        dataLower.startsWith(ABI_SELECTORS.aggregate3)
        && dataLower.includes(ABI_SELECTORS.getBlockNumber.slice(2))
        && dataLower.includes(ABI_SELECTORS.getCurrentBlockTimestamp.slice(2))
      ) {
        try {
          const decoded = decodeAggregate3(result);
          if (decoded.length >= 2 && decoded[0]?.success && decoded[1]?.success) {
            const { blockNumber, blockTimestamp } = decodeMcBlockHeader(decoded[0], decoded[1]);
            if (blockNumber > 0 && blockTimestamp >= 1_000_000_000_000) {
              return { blockNumber, blockTimestampMs: blockTimestamp };
            }
          }
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function isFailoverRpcError(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (error.code === 3 || /execution reverted|revert|NotAuthorized|0xea8e4eb5/i.test(error.message)) return false;
    // JSON-RPC 参数/方法错误不盲目重试，除非明确限流/超时/服务端错误
    if (error.code === -32602 && !/timeout|rate|limit|busy|unavailable|429|5\d\d/i.test(error.message)) return false;
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    return true;
  }
  return true;
}

/**
 * 执行端多 RPC 故障转移客户端（P1-12 / P1 #1 / P2 滞后节点检测）：
 * 1) 主 RPC 发生网络/429/5xx/节点级报错时冷却并自动切至备用 RPC；确定性合约 revert 不触发误切；
 * 2) 持续追踪并比对各端点区块高度与区块时间戳，自动识别并降级返回 HTTP 200 但落后于链头的滞后节点；
 * 3) 对 eth_sendRawTransaction 完整记录每个端点的投递结果：仅当全部已尝试节点均明确拒收且零超时/不确定时判 rejected，
 *    任一节点超时/不确定时保留原结果与逐节点诊断（绝不被后续节点的明确拒收覆盖）。
 */
export function createFailoverEthMainnetRpc(
  urls: readonly string[],
  options: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    signal?: AbortSignal;
    cooldownMs?: number;
    cooldowns?: Map<string, number>;
    headState?: FailoverRpcHeadState;
    initialHighWatermark?: number;
    maxBlockLag?: number;
    maxBlockAgeMs?: number;
    maxHeadJumpBlocks?: number;
    poisonResetStaleMs?: number;
    headCompareIntervalMs?: number;
    probePeerHeads?: boolean;
    onWatermarkHealed?: (newHeight: number, observedAtMs: number, corroboratedCount?: number) => void;
    now?: () => number;
    createClient?: (url: string) => RpcClient;
  } = {},
): FailoverEthMainnetRpc {
  const uniqueUrls: string[] = [];
  const seen = new Set<string>();
  for (const u of urls) {
    const clean = u.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      uniqueUrls.push(clean);
    }
  }
  if (uniqueUrls.length === 0) uniqueUrls.push(DEFAULT_ETH_RPC_URLS[0]);

  const nowFn = options.now ?? Date.now;
  const cooldownMs = Math.max(1_000, Math.trunc(options.cooldownMs ?? 30_000));
  const cooldownMap = options.cooldowns ?? new Map<string, number>();
  const headState = getOrCreateFailoverHeadState(cooldownMap, options.headState, options.initialHighWatermark, nowFn());
  const maxBlockLag = Math.max(0, Math.trunc(options.maxBlockLag ?? DEFAULT_FAILOVER_MAX_BLOCK_LAG));
  const maxBlockAgeMs = Math.max(5_000, Math.trunc(options.maxBlockAgeMs ?? DEFAULT_FAILOVER_MAX_BLOCK_AGE_MS));
  const maxHeadJumpBlocks = Math.max(8, Math.trunc(options.maxHeadJumpBlocks ?? MAX_RPC_HEAD_JUMP_BLOCKS));
  const poisonResetStaleMs = Math.max(10_000, Math.trunc(options.poisonResetStaleMs ?? DEFAULT_FAILOVER_POISON_RESET_STALE_MS));
  const headCompareIntervalMs = Math.max(1_000, Math.trunc(options.headCompareIntervalMs ?? DEFAULT_FAILOVER_HEAD_PROBE_INTERVAL_MS));
  const probePeerHeads = options.probePeerHeads !== false;
  const peerProbeTimeoutMs = Math.min(options.timeoutMs ?? 8_000, DEFAULT_FAILOVER_HEAD_PROBE_TIMEOUT_MS);

  const endpoints = uniqueUrls.map(url => ({
    url,
    label: sanitizeRpcEndpointLabel(url),
    client: options.createClient ? options.createClient(url) : createEthMainnetRpc(url, options),
  }));

  function orderedEndpoints() {
    const t = nowFn();
    const healthy = endpoints.filter(ep => (cooldownMap.get(ep.url) ?? 0) <= t);
    if (healthy.length > 0) return healthy;
    return [...endpoints].sort((a, b) => (cooldownMap.get(a.url) ?? 0) - (cooldownMap.get(b.url) ?? 0));
  }

  function maxAllowedBlockAt(nowMs: number): number | null {
    if (headState.highestBlock <= 0) return null;
    const obsAt = headState.highestObservedAt ?? 0;
    const elapsedBlocks = obsAt > 0 ? Math.ceil(Math.max(0, nowMs - obsAt) / 12_000) : 0;
    return headState.highestBlock + elapsedBlocks + maxHeadJumpBlocks;
  }

  function recordHighWatermark(blockNumber: number, sourceUrl?: string, observedAt = nowFn()): void {
    if (!Number.isSafeInteger(blockNumber) || blockNumber <= 0) return;
    const corroborated = (headState.corroboratedUrls ??= new Set<string>());
    if (headState.highestBlock <= 0) {
      headState.highestBlock = blockNumber;
      headState.highestObservedAt = observedAt;
      headState.highestSourceUrl = sourceUrl ?? null;
      corroborated.clear();
      if (sourceUrl) corroborated.add(sourceUrl);
      headState.singleNodeRecoveryCandidate = null;
      return;
    }
    if (blockNumber > headState.highestBlock) {
      const delta = blockNumber - headState.highestBlock;
      if (delta > maxBlockLag) {
        corroborated.clear();
        for (const [url, rec] of headState.endpointHeights.entries()) {
          if (observedAt - rec.observedAt <= 30_000 && Math.abs(blockNumber - rec.blockNumber) <= maxBlockLag) {
            corroborated.add(url);
          }
        }
        if (sourceUrl) corroborated.add(sourceUrl);
      } else if (sourceUrl) {
        if (headState.highestSourceUrl && headState.highestSourceUrl !== sourceUrl) {
          corroborated.add(headState.highestSourceUrl);
        }
        corroborated.add(sourceUrl);
      }
      headState.highestBlock = blockNumber;
      headState.highestObservedAt = observedAt;
      if (sourceUrl) headState.highestSourceUrl = sourceUrl;
      headState.singleNodeRecoveryCandidate = null;
    } else if (sourceUrl && headState.highestBlock - blockNumber <= maxBlockLag) {
      corroborated.add(sourceUrl);
    }
  }

  async function maybeProbePeerHeads(currentUrl: string, currentHeight: number, currentHasFreshTs: boolean): Promise<void> {
    if (!probePeerHeads || endpoints.length <= 1 || options.signal?.aborted) return;
    const t = nowFn();
    if (headState.lastPeerProbeAt > 0 && t - headState.lastPeerProbeAt < headCompareIntervalMs) return;
    const peers = endpoints.filter(ep => ep.url !== currentUrl && (cooldownMap.get(ep.url) ?? 0) <= t);
    if (peers.length === 0) return;
    headState.lastPeerProbeAt = t;

    const rawProbed: Array<{ ep: typeof endpoints[number]; height: number; observedAt: number }> = [];
    await Promise.all(peers.map(async peer => {
      try {
        const [chainReply, blockReply] = await peer.client.batch([
          { method: 'eth_chainId', params: [] },
          { method: 'eth_getBlockByNumber', params: ['latest', false] },
        ], peerProbeTimeoutMs);
        if (
          !chainReply?.ok
          || typeof chainReply.result !== 'string'
          || chainReply.result.trim().toLowerCase() !== '0x1'
          || !blockReply?.ok
        ) {
          return;
        }
        const head = extractObservedHead('eth_getBlockByNumber', ['latest', false], blockReply.result);
        if (!head || head.blockTimestampMs === null) return;
        const observedAt = nowFn();
        const ageMs = observedAt - head.blockTimestampMs;
        if (ageMs > maxBlockAgeMs || ageMs < -30_000 || !vaultHeadIsCurrent(head.blockNumber, head.blockTimestampMs, observedAt, 0)) {
          return;
        }
        rawProbed.push({ ep: peer, height: head.blockNumber, observedAt });
      } catch {
        // 备用探测失败不打断当前健康节点；待真正切换时按正常故障逻辑冷却
      }
    }));

    // 交叉校验隔离异常高块离群节点，严禁单个恶意 peer 虚高块号毒化 highestBlock
    const probeNow = nowFn();
    const ceiling = maxAllowedBlockAt(probeNow);
    const allHeights = [currentHeight, ...rawProbed.map(p => p.height)].sort((a, b) => a - b);
    const medianHeight = allHeights.length >= 3 ? allHeights[Math.floor(allHeights.length / 2)]! : null;

    const acceptedProbed: Array<{ ep: typeof endpoints[number]; height: number; observedAt: number }> = [];
    for (const item of rawProbed) {
      const exceedsKnownCeiling = ceiling !== null && item.height > ceiling;
      const exceedsMedian = medianHeight !== null && item.height > medianHeight + maxHeadJumpBlocks;
      const exceedsFreshCurrent = medianHeight === null
        && ceiling === null
        && currentHasFreshTs
        && item.height > currentHeight + maxHeadJumpBlocks;
      if (exceedsKnownCeiling || exceedsMedian || exceedsFreshCurrent) {
        cooldownMap.set(item.ep.url, probeNow + cooldownMs);
        continue;
      }
      headState.endpointHeights.set(item.ep.url, { blockNumber: item.height, observedAt: item.observedAt, hasFreshTs: true });
      acceptedProbed.push(item);
    }

    const currentStillWithinCeiling = ceiling === null || currentHeight <= ceiling;
    const currentStillWithinMedian = medianHeight === null || currentHeight <= medianHeight + maxHeadJumpBlocks;
    if (currentStillWithinCeiling && currentStillWithinMedian) {
      recordHighWatermark(currentHeight, currentUrl, probeNow);
    }
    for (const item of acceptedProbed) {
      recordHighWatermark(item.height, item.ep.url, item.observedAt);
    }
    for (const item of acceptedProbed) {
      if (headState.highestBlock > 0 && item.height + maxBlockLag < headState.highestBlock) {
        cooldownMap.set(item.ep.url, nowFn() + cooldownMs);
      }
    }
  }

  function tryHealSingleSourcePoisonedWatermark(
    ep: typeof endpoints[number],
    head: ObservedRpcHead,
    nowMs: number,
  ): boolean {
    if (head.blockTimestampMs === null || headState.highestBlock <= 0) return false;
    const corroboratedCount = headState.corroboratedUrls?.size ?? 0;
    if (corroboratedCount > 1) return false;
    if (headState.highestBlock - head.blockNumber <= maxHeadJumpBlocks) return false;

    // 1) 多节点共识自愈：>=2 个携带新鲜时间戳的不同节点在 maxBlockLag 内一致认同该高度带
    const agreeing: Array<{ url: string; blockNumber: number }> = [{ url: ep.url, blockNumber: head.blockNumber }];
    for (const [url, rec] of headState.endpointHeights.entries()) {
      if (url === ep.url) continue;
      if (nowMs - rec.observedAt > 30_000) continue;
      if (rec.hasFreshTs === false) continue;
      if (Math.abs(rec.blockNumber - head.blockNumber) <= maxBlockLag) {
        agreeing.push({ url, blockNumber: rec.blockNumber });
      }
    }
    if (agreeing.length >= 2) {
      const healedHeight = Math.max(...agreeing.map(a => a.blockNumber));
      headState.highestBlock = healedHeight;
      headState.highestObservedAt = nowMs;
      headState.highestSourceUrl = ep.url;
      headState.corroboratedUrls = new Set(agreeing.map(a => a.url));
      headState.singleNodeRecoveryCandidate = null;
      // P2-29（L223）：多节点共识自愈下调高水位后，立即解除健康背书节点的滞后冷却
      for (const a of agreeing) cooldownMap.delete(a.url);
      try { options.onWatermarkHealed?.(healedHeight, nowMs, agreeing.length); } catch { /* ignore */ }
      return true;
    }

    // 2) 单节点自愈：单源旧高水位陈旧超过 poisonResetStaleMs 且当前节点连续两拍产出严格递增的新鲜区块
    const obsAt = headState.highestObservedAt ?? 0;
    if (obsAt > 0 && nowMs - obsAt >= poisonResetStaleMs) {
      const prev = headState.singleNodeRecoveryCandidate;
      if (
        prev
        && prev.url === ep.url
        && head.blockNumber > prev.blockNumber
        && head.blockNumber - prev.blockNumber <= maxHeadJumpBlocks
        && head.blockTimestampMs > prev.blockTimestampMs
      ) {
        headState.highestBlock = head.blockNumber;
        headState.highestObservedAt = nowMs;
        headState.highestSourceUrl = ep.url;
        headState.corroboratedUrls = new Set([ep.url]);
        headState.singleNodeRecoveryCandidate = null;
        cooldownMap.delete(ep.url);
        try { options.onWatermarkHealed?.(head.blockNumber, nowMs, 1); } catch { /* ignore */ }
        return true;
      }
      headState.singleNodeRecoveryCandidate = {
        url: ep.url,
        blockNumber: head.blockNumber,
        blockTimestampMs: head.blockTimestampMs,
        observedAt: nowMs,
      };
    }
    return false;
  }

  async function checkObservedHead(ep: typeof endpoints[number], head: ObservedRpcHead): Promise<RpcTransportError | null> {
    const t = nowFn();
    if (head.blockTimestampMs !== null) {
      const ageMs = t - head.blockTimestampMs;
      if (ageMs > maxBlockAgeMs || ageMs < -30_000 || !vaultHeadIsCurrent(head.blockNumber, head.blockTimestampMs, t, 0)) {
        return new RpcTransportError(`节点 ${ep.label} 区块时间滞后或超前（#${head.blockNumber}，age=${Math.round(ageMs / 1000)}s）`);
      }
    }
    const ceiling = maxAllowedBlockAt(t);
    if (ceiling !== null && head.blockNumber > ceiling) {
      return new RpcTransportError(
        `节点 ${ep.label} 区块高度异常跳变（#${head.blockNumber} > 允许上限 #${ceiling}，基准 #${headState.highestBlock}）`,
      );
    }
    headState.endpointHeights.set(ep.url, {
      blockNumber: head.blockNumber,
      observedAt: t,
      hasFreshTs: head.blockTimestampMs !== null,
    });
    await maybeProbePeerHeads(ep.url, head.blockNumber, head.blockTimestampMs !== null);
    const postProbeNow = nowFn();
    const postProbeCeiling = maxAllowedBlockAt(postProbeNow);
    if (postProbeCeiling !== null && head.blockNumber > postProbeCeiling) {
      headState.endpointHeights.delete(ep.url);
      return new RpcTransportError(
        `节点 ${ep.label} 区块高度相对同伴节点共识异常偏高（#${head.blockNumber} > 允许上限 #${postProbeCeiling}，基准 #${headState.highestBlock}）`,
      );
    }
    if (headState.highestBlock > 0 && head.blockNumber + maxBlockLag < headState.highestBlock) {
      if (tryHealSingleSourcePoisonedWatermark(ep, head, postProbeNow)) {
        return null;
      }
      return new RpcTransportError(
        `节点 ${ep.label} 区块高度滞后（#${head.blockNumber} < 最高观测 #${headState.highestBlock}，落后 ${headState.highestBlock - head.blockNumber} 块）`,
      );
    }
    recordHighWatermark(head.blockNumber, ep.url, postProbeNow);
    return null;
  }

  async function broadcastRawTransaction(
    rawTx: Hex,
    expectedHash: string,
    timeoutMs?: number,
  ): Promise<FailoverBroadcastResult> {
    const normalizedExpected = HASH_RE.test(expectedHash) ? expectedHash.toLowerCase() : null;
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('RPC 请求已中止');
    }
    const order = orderedEndpoints();
    const attempts: RpcBroadcastAttempt[] = [];
    let causeError: unknown = null;

    for (let i = 0; i < order.length; i++) {
      const ep = order[i]!;
      const startedAt = nowFn();
      try {
        const res = await ep.client.request('eth_sendRawTransaction', [rawTx], timeoutMs);
        const latencyMs = Math.max(0, nowFn() - startedAt);
        const echoed = typeof res === 'string' && HASH_RE.test(res.trim()) ? res.trim().toLowerCase() : null;
        if (echoed && (normalizedExpected === null || echoed === normalizedExpected)) {
          cooldownMap.delete(ep.url);
          attempts.push({
            endpointLabel: ep.label,
            disposition: 'sent',
            txHash: echoed,
            error: null,
            rpcCode: null,
            latencyMs,
          });
          return { outcome: 'sent', hash: echoed, txHash: echoed, attempts, error: null };
        }
        const msg = '节点回显的交易哈希不符，继续按原哈希核对';
        attempts.push({
          endpointLabel: ep.label,
          disposition: 'unknown',
          txHash: echoed,
          error: msg,
          rpcCode: null,
          latencyMs,
        });
        causeError = new Error(msg);
        cooldownMap.set(ep.url, nowFn() + cooldownMs);
      } catch (err) {
        const latencyMs = Math.max(0, nowFn() - startedAt);
        causeError = err;
        if (options.signal?.aborted) {
          attempts.push({
            endpointLabel: ep.label,
            disposition: 'unknown',
            txHash: null,
            error: sanitizeExecError(err),
            rpcCode: err instanceof RpcError ? err.code : null,
            latencyMs,
          });
          break;
        }
        const explicitReject = isExplicitBroadcastRpcReject(err);
        attempts.push({
          endpointLabel: ep.label,
          disposition: explicitReject ? 'rejected' : 'unknown',
          txHash: null,
          error: sanitizeExecError(err),
          rpcCode: err instanceof RpcError ? err.code : null,
          latencyMs,
        });
        const shouldContinue = i < order.length - 1 && (!explicitReject || isFailoverRpcError(err));
        if (shouldContinue) {
          cooldownMap.set(ep.url, nowFn() + cooldownMs);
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
          ? `多节点广播结果不一致（${firstUnknown?.endpointLabel ?? 'rpc'} 结果不确定：${firstUnknown?.error ?? '未知错误'}，不可按后续节点拒收判未发送）`
          : (firstUnknown?.error ?? (causeError ? sanitizeExecError(causeError) : '交易广播结果不确定')))
      : (attempts[attempts.length - 1]?.error ?? '全部以太坊节点明确拒绝交易');

    return {
      outcome,
      hash: normalizedExpected ?? '',
      txHash: normalizedExpected ?? '',
      attempts,
      error: summaryMsg,
    };
  }

  async function runWithFailover<T>(
    invoke: (client: RpcClient) => Promise<T>,
    inspectResult?: (ep: typeof endpoints[number], result: T) => Promise<{ error: unknown; throwIfExhausted?: boolean } | null>,
  ): Promise<T> {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('RPC 请求已中止');
    }
    const order = orderedEndpoints();
    let lastError: unknown = null;
    for (let i = 0; i < order.length; i++) {
      const ep = order[i]!;
      try {
        const res = await invoke(ep.client);
        const soft = inspectResult ? await inspectResult(ep, res) : null;
        if (soft !== null) {
          cooldownMap.set(ep.url, nowFn() + cooldownMs);
          lastError = soft.error;
          if (i < order.length - 1 && !options.signal?.aborted) continue;
          if (soft.throwIfExhausted) {
            throw soft.error instanceof Error ? soft.error : new Error(sanitizeExecError(soft.error));
          }
          return res;
        }
        cooldownMap.delete(ep.url);
        return res;
      } catch (err) {
        if (options.signal?.aborted) throw err;
        lastError = err;
        if (!isFailoverRpcError(err) || i === order.length - 1) throw err;
        cooldownMap.set(ep.url, nowFn() + cooldownMs);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(sanitizeExecError(lastError));
  }

  return {
    getHighWatermark: () => headState.highestBlock,
    getHeadConsensus: () => ({
      highestBlock: headState.highestBlock,
      corroboratedCount: headState.corroboratedUrls?.size ?? 0,
      observedAt: headState.highestObservedAt ?? 0,
    }),
    recordHighWatermark,
    broadcastRawTransaction,
    async request(method, params, timeoutMs) {
      if (method === 'eth_sendRawTransaction') {
        const rawTx = typeof params[0] === 'string' ? params[0] : '';
        // P2-30（L213）：从已签原始交易派生期望哈希，防节点回显伪造或错号
        const expectedHash = /^0x[0-9a-fA-F]{2,}$/.test(rawTx) && rawTx.length % 2 === 0
          ? hexOf(keccak256(bytesOf(rawTx)))
          : '';
        const br = await broadcastRawTransaction(rawTx as Hex, expectedHash, timeoutMs);
        if (br.outcome === 'sent') return br.hash;
        const hasUnknownOutcome = br.attempts.some(a => a.disposition === 'unknown');
        const allDeterministicRejected = br.attempts.length > 0 && !hasUnknownOutcome && br.attempts.every(a => a.disposition === 'rejected');
        throw new FailoverBroadcastError(br.error ?? '交易广播失败', {
          disposition: allDeterministicRejected ? 'rejected' : 'unknown',
          hasUnknownOutcome,
          allDeterministicRejected,
          attempts: br.attempts,
        });
      }
      return runWithFailover(
        client => client.request(method, params, timeoutMs),
        async (ep, res) => {
          const head = extractObservedHead(method, params, res);
          if (!head) return null;
          const headErr = await checkObservedHead(ep, head);
          return headErr ? { error: headErr, throwIfExhausted: true } : null;
        },
      );
    },
    batch(calls, timeoutMs) {
      return runWithFailover(
        client => client.batch(calls, timeoutMs),
        async (ep, replies) => {
          // P1-D1（L220/L223/L084）：HTTP 200 批内任一非可选调用命中可重试 JSON-RPC 错即冷却并切备用，禁止因 eth_chainId 成功而清冷却
          const retryable = replies.find(
            (r, idx) => !r.ok && calls[idx]?.method !== 'eth_feeHistory' && isFailoverRpcError(r.error),
          ) ?? (replies.length > 0 && replies.every(r => !r.ok && isFailoverRpcError(r.error)) ? replies[0] : undefined);
          if (retryable && !retryable.ok) {
            return { error: retryable.error, throwIfExhausted: false };
          }
          for (let idx = 0; idx < calls.length && idx < replies.length; idx++) {
            const reply = replies[idx]!;
            if (!reply.ok) continue;
            const call = calls[idx]!;
            const head = extractObservedHead(call.method, call.params, reply.result);
            if (head) {
              const headErr = await checkObservedHead(ep, head);
              if (headErr) return { error: headErr, throwIfExhausted: true };
            }
          }
          return null;
        },
      );
    },
  };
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

function isDeterministicCallRevert(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  const msg = error instanceof Error ? error.message : String(error);
  const data = (error as { data?: unknown }).data;
  const dataStr = typeof data === 'string' ? data : '';
  return code === 3 || /revert|NotAuthorized|0xea8e4eb5/i.test(msg) || /revert|NotAuthorized|0xea8e4eb5/i.test(dataStr);
}

/**
 * 两批共 5 条同块锁定 JSON-RPC（Batch 1：eth_chainId + Multicall3.aggregate3 取得同块高度/余额/授权；
 * Batch 2：按同一 blockTag 并行核验 Operator nonce、eth_getCode 指纹与带 from=operator 的隐私 getState()）。
 * 注：CowSignerVault.getState() 启用了 onlyOwnerOrOperator 隐私门禁，不能放入 Multicall3（msg.sender 会变为 Multicall3）。
 */
export async function readOnchainVaultWalletState(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
  domain: VaultDomainIdentity,
  now = Date.now,
): Promise<{ onchain: ApyxOnchainWalletState; vault: ApyxOnchainVaultState }> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  const expectedHashNorm = expectedCodeHash.toLowerCase();
  const vaultWord = encodeAddress(vault);
  const operatorWord = encodeAddress(operator);
  const balCall = encodeCall(ABI_SELECTORS.balanceOf, [vaultWord]);
  const allowCall = encodeCall(ABI_SELECTORS.allowance, [vaultWord, encodeAddress(RELAYER_LOWER)]);
  const kyberAllowCall = encodeCall(ABI_SELECTORS.allowance, [vaultWord, encodeAddress(KYBER_DSLO_LOWER)]);
  const vaultStateCall = encodeGetStateCall();

  const mcCalls: Multicall3Call[] = [
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getBlockNumber) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getCurrentBlockTimestamp) },
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getEthBalance, [operatorWord]) },
    { target: USDC_LOWER, allowFailure: false, callData: balCall },
    { target: APX_LOWER, allowFailure: false, callData: balCall },
    { target: USDC_LOWER, allowFailure: false, callData: allowCall },
    { target: APX_LOWER, allowFailure: false, callData: allowCall },
    { target: MULTICALL3_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getEthBalance, [vaultWord]) },
    { target: APY_LOWER, allowFailure: true, callData: balCall },
    { target: APY_LOWER, allowFailure: true, callData: allowCall },
    { target: USDC_LOWER, allowFailure: true, callData: kyberAllowCall },
    { target: APX_LOWER, allowFailure: true, callData: kyberAllowCall },
    { target: APY_LOWER, allowFailure: true, callData: kyberAllowCall },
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
  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;
  const [nonceReply, codeReply, stateReply] = await rpc.batch([
    { method: 'eth_getTransactionCount', params: [operator, blockTag] },
    { method: 'eth_getCode', params: [vault, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: vaultStateCall }, blockTag] },
  ]);
  if (!nonceReply?.ok) throw nonceReply?.error ?? new Error('主网节点未返回 Operator nonce');
  if (!codeReply) throw new Error('主网节点未返回金库运行代码');
  if (!stateReply) throw new Error('主网节点未返回金库状态');

  const nonce = Number(parseHexQuantity(nonceReply.result, 'operator.eth_getTransactionCount'));
  const ethWei = decodeMcUint(mc[2], 'operator.getEthBalance');
  const usdcBalanceRaw = decodeMcUint(mc[3], 'USDC.balanceOf(vault)');
  const apxBalanceRaw = decodeMcUint(mc[4], 'apxUSD.balanceOf(vault)');
  const usdcAllowanceRaw = decodeMcUint(mc[5], 'USDC.allowance(vault)');
  const apxAllowanceRaw = decodeMcUint(mc[6], 'apxUSD.allowance(vault)');
  const checkedAt = now();

  const vaultEthMc = mc[7]!;
  const decodeOptionalMcUint = (entry: Multicall3Result | undefined): string => {
    if (!entry || !entry.success || !/^0x[0-9a-fA-F]{64,}$/.test(entry.returnData)) return '0';
    try { return decodeUint256(entry.returnData, 0).toString(); } catch { return '0'; }
  };
  const apyBalanceRaw = decodeOptionalMcUint(mc[8]);
  const apyAllowanceRaw = decodeOptionalMcUint(mc[9]);
  const kyberUsdcAllowanceRaw = decodeOptionalMcUint(mc[10]);
  const kyberApxAllowanceRaw = decodeOptionalMcUint(mc[11]);
  const kyberApyAllowanceRaw = decodeOptionalMcUint(mc[12]);

  let codeVerified = false;
  let codeHashMismatch = false;
  let codeMissing = false;
  let codeHashActual: string | null = null;
  let vaultError: string | null = null;
  if (!codeReply.ok) {
    vaultError = `读取金库合约代码失败：${sanitizeExecError(codeReply.error)}`;
  } else if (typeof codeReply.result !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(codeReply.result)) {
    vaultError = '读取金库合约代码失败：节点返回非法 eth_getCode 结果';
  } else if (codeReply.result.length <= 2) {
    codeMissing = true;
    vaultError = '金库地址尚未部署合约代码（eth_getCode 为空）';
  } else {
    codeHashActual = computeRuntimeCodeHash(codeReply.result);
    if (!isValidExpectedCodeHash(expectedHashNorm) || codeHashActual !== expectedHashNorm) {
      codeHashMismatch = true;
      vaultError = '金库合约代码指纹（keccak256）与录入的 expectedCodeHash 不一致';
    } else {
      codeVerified = true;
    }
  }

  let stateReadUnauthorized = false;
  let decoded: ReturnType<typeof decodeVaultState> | null = null;
  if (stateReply.ok && typeof stateReply.result === 'string' && /^0x[0-9a-fA-F]+$/.test(stateReply.result) && stateReply.result.length > 2) {
    try {
      decoded = decodeVaultState(stateReply.result);
    } catch (err) {
      if (!vaultError) vaultError = `解码金库状态失败：${sanitizeExecError(err)}`;
    }
  } else if (!vaultError) {
    if (codeVerified && ((stateReply.ok && stateReply.result === '0x') || (!stateReply.ok && isDeterministicCallRevert(stateReply.error)))) {
      stateReadUnauthorized = true;
      vaultError = '金库拒绝当前 Operator 读取 getState()（可能已被冷钱包撤销或轮换 Operator 权限）';
    } else {
      vaultError = stateReply.ok
        ? '金库 getState() 返回为空'
        : `读取金库状态失败（已按 from=operator 调用，确认 Operator 未被撤销）：${sanitizeExecError(stateReply.error)}`;
    }
  }

  let vaultEthWei: string | null = null;
  if (vaultEthMc.success && /^0x[0-9a-fA-F]{64,}$/.test(vaultEthMc.returnData)) {
    try { vaultEthWei = decodeUint256(vaultEthMc.returnData, 0).toString(); } catch { vaultEthWei = null; }
  }

  const owner = decoded ? lower(decoded.owner) : null;
  const pendingOwner = decoded ? lower(decoded.pendingOwner) : null;
  const onchainOp = decoded ? lower(decoded.operator) : null;
  const settlement = decoded ? lower(decoded.settlement) : null;
  const vaultRelayer = decoded ? lower(decoded.vaultRelayer) : null;
  const quoteToken = decoded ? lower(decoded.quoteToken) : null;
  const baseToken = decoded ? lower(decoded.baseToken) : null;

  const operatorMatches = Boolean(onchainOp && !ZERO_ADDR_RE.test(onchainOp) && onchainOp === operator);
  const ownerSeparationOk = Boolean(
    owner && !ZERO_ADDR_RE.test(owner)
    && owner !== operator
    && owner !== vault
    && (!pendingOwner || ZERO_ADDR_RE.test(pendingOwner) || (pendingOwner !== operator && pendingOwner !== vault)),
  );
  const protocolMatches = Boolean(
    decoded
    && settlement === SETTLEMENT_LOWER
    && vaultRelayer === RELAYER_LOWER
    && decoded.cowDomainSeparator.toLowerCase() === COW_MAINNET_DOMAIN_SEPARATOR_HEX.toLowerCase(),
  );
  const pairMatches = Boolean(
    decoded
    && quoteToken === USDC_LOWER
    && baseToken === APX_LOWER
    && decoded.quoteDecimals === APYX_DECIMALS.usdc
    && decoded.baseDecimals === APYX_DECIMALS.apxUsd,
  );
  let domainMatches = false;
  if (decoded) {
    try {
      const expectedDomainSep = hexOf(computeVaultDomainSeparator(vault, domain.domainName, domain.domainVersion)).toLowerCase();
      domainMatches = decoded.domainSeparator.toLowerCase() === expectedDomainSep;
    } catch {
      domainMatches = false;
    }
  }

  const limitOrderProtocol = decoded?.limitOrderProtocol ? lower(decoded.limitOrderProtocol) : null;
  const limitOrderDomainSeparator = decoded?.limitOrderDomainSeparator ? decoded.limitOrderDomainSeparator.toLowerCase() : null;
  const protocolFeeRecipient = decoded?.protocolFeeRecipient ? lower(decoded.protocolFeeRecipient) : null;
  const secondaryBaseToken = decoded?.secondaryBaseToken ? lower(decoded.secondaryBaseToken) : null;
  const kyberProtocolMatches = Boolean(
    decoded
    && decoded.vaultVersion === 3
    && limitOrderProtocol === KYBER_DSLO_LOWER
    && limitOrderDomainSeparator === KYBER_DSLO_DOMAIN_SEPARATOR_HEX.toLowerCase()
    && protocolFeeRecipient === KYBER_FEE_RECIPIENT_LOWER
    && decoded.maxProtocolFeeUnits >= 100,
  );
  const secondaryBaseMatches = Boolean(
    decoded
    && decoded.vaultVersion === 3
    && secondaryBaseToken === APY_LOWER
    && decoded.secondaryBaseDecimals === APYX_DECIMALS.apyUsd,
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
      apyBalanceRaw,
      usdcAllowanceRaw: usdcAllowanceRaw.toString(),
      apxAllowanceRaw: apxAllowanceRaw.toString(),
      apyAllowanceRaw,
      kyberUsdcAllowanceRaw,
      kyberApxAllowanceRaw,
      kyberApyAllowanceRaw,
      checkedAt,
    },
    vault: {
      vaultAddress: vault,
      expectedCodeHash: expectedHashNorm,
      codeHashActual,
      codeVerified,
      codeHashMismatch,
      codeMissing,
      stateReadUnauthorized,
      owner,
      pendingOwner,
      operator: onchainOp,
      operatorMatches,
      ownerSeparationOk,
      paused: decoded ? decoded.paused : null,
      orderEpoch: decoded ? decoded.orderEpoch.toString() : null,
      settlement,
      vaultRelayer,
      quoteToken,
      baseToken,
      protocolMatches,
      pairMatches,
      domainMatches,
      maxBuyPriceRaw: decoded ? decoded.maxBuyPrice.toString() : null,
      minSellPriceRaw: decoded ? decoded.minSellPrice.toString() : null,
      maxOrderDuration: decoded ? decoded.maxOrderDuration : null,
      allowSellOrders: decoded ? decoded.allowSellOrders : null,
      vaultEthWei,
      vaultVersion: decoded ? decoded.vaultVersion : 2,
      limitOrderProtocol,
      limitOrderDomainSeparator,
      protocolFeeRecipient,
      maxProtocolFeeUnits: decoded ? decoded.maxProtocolFeeUnits : null,
      secondaryBaseToken,
      secondaryBaseDecimals: decoded ? decoded.secondaryBaseDecimals : null,
      secondaryMaxBuyPriceRaw: decoded ? decoded.secondaryMaxBuyPrice.toString() : null,
      secondaryMinSellPriceRaw: decoded ? decoded.secondaryMinSellPrice.toString() : null,
      allowSecondarySellOrders: decoded ? decoded.allowSecondarySellOrders : null,
      protocolNonce: decoded ? decoded.protocolNonce.toString() : null,
      kyberProtocolMatches,
      secondaryBaseMatches,
      checkedAt,
      error: vaultError,
    },
  };
}

/** 链上只读模拟 ERC-1271 isValidSignature(orderDigest, signature)（通过 from=operator 避免外部探针特征）。 */
export async function inspectOnchainVaultSignature(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  orderDigest: string,
  signatureHex: string,
): Promise<{ valid: boolean } | null> {
  try {
    const data = encodeIsValidSignatureCall(orderDigest, signatureHex);
    const replies = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ from: lower(operatorAddress), to: lower(vaultAddress), data }, 'latest'] },
    ]);
    const results = unwrap(replies);
    if (parseHexQuantity(results[0], 'eth_chainId') !== ETH_MAINNET_CHAIN_ID) return null;
    if (typeof results[1] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(results[1])) return { valid: false };
    return { valid: results[1].toLowerCase() === ERC1271_MAGIC_WORD };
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

/** 恢复孤儿单只在同一规范区块验公钥与 Vault 代次，使用主网 ecrecover 预编译；历史块早于 Operator 轮换时回退以冷钱包 Owner 身份读取 getState()。 */
export async function verifyCowOrphanApproval(
  rpc: RpcClient,
  hash: string,
  approval: { digest: string; sig: string; epoch: bigint | null },
  owner: string,
  operator: string,
  vaultOwner?: string | null,
): Promise<{ recognized: boolean; current: boolean }> {
  const { digest, sig, epoch } = approval;
  const v = BigInt('0x' + sig.slice(-2));
  const s = BigInt('0x' + sig.slice(66, 130));
  if ((v !== 27n && v !== 28n) || s === 0n || s > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n) return { recognized: false, current: false };
  const data = digest + encodeUint256(v) + sig.slice(2, 130);
  const block = { blockHash: hash, requireCanonical: true };
  const calls: { method: string; params: unknown[] }[] = [
    { method: 'eth_call', params: [{ to: '0x0000000000000000000000000000000000000001', data }, block] },
  ];
  if (epoch !== null) calls.push({ method: 'eth_call', params: [{ from: lower(operator), to: owner, data: encodeGetStateCall() }, block] });
  const replies = await rpc.batch(calls);
  if (!replies[0]?.ok) throw replies[0]?.error ?? new Error('ecrecover RPC 调用失败');
  const address = replies[0].result;
  if (typeof address !== 'string' || !/^0x0{24}[0-9a-f]{40}$/i.test(address)) return { recognized: false, current: false };
  const signer = '0x' + address.slice(-40).toLowerCase();
  if (epoch === null) return { recognized: signer === owner, current: signer === owner };
  const stateReply = replies[1];
  let rawVault: unknown;
  if (stateReply?.ok && typeof stateReply.result === 'string' && stateReply.result !== '0x') {
    rawVault = stateReply.result;
  } else if (
    vaultOwner
    && isAddress(vaultOwner)
    && lower(vaultOwner) !== lower(operator)
    && ((stateReply?.ok && stateReply.result === '0x') || (stateReply && !stateReply.ok && isDeterministicCallRevert(stateReply.error)))
  ) {
    rawVault = await rpc.request('eth_call', [{ from: lower(vaultOwner), to: owner, data: encodeGetStateCall() }, block]);
  } else {
    if (stateReply && !stateReply.ok) throw stateReply.error;
    rawVault = stateReply?.result;
  }
  const vault = decodeVaultState(String(rawVault));
  return { recognized: epoch <= vault.orderEpoch && (signer === vault.operator || signer === operator),
    current: epoch === vault.orderEpoch && signer === vault.operator && signer === operator };
}

const COW_TRADE_TOPIC = eventTopic('Trade(address,address,address,uint256,uint256,uint256,bytes)');

/** FOK 在有效期内最多一个 Trade。由最终头或最后有效块反查，返回该 UID 在规范块的实际收付。 */
export async function readFinalizedCowTrade(
  rpc: RpcClient, block: CowFinalizedFill, order: { orderUid: string; owner: string; sellToken: string; buyToken: string; createdAt?: number },
  progress: CowProofProgress,
): Promise<{ sold: bigint; bought: bigint }> {
  if (block.orderUid !== order.orderUid || unpackCowOrderUid(order.orderUid).owner !== order.owner.toLowerCase()) {
    throw new Error('GPv2 Trade 查询与已核验的 UID 或所有者不一致');
  }
  const chainId = parseHexQuantity(await rpc.request('eth_chainId', []), 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('GPv2 Trade 查询不是以太坊主网');
  const ownerTopic = abiEncode(['address'], [order.owner]);
  const tradeData = (sell: bigint, buy: bigint) => abiEncode(['address', 'address', 'uint', 'uint', 'uint', 'bytes'],
    [order.sellToken, order.buyToken, sell, buy, 0n, order.orderUid]);
  const expectedLength = tradeData(0n, 0n).length;
  const filter = { address: SETTLEMENT_LOWER, topics: [COW_TRADE_TOPIC, ownerTopic] };
  const logsAt = async (where: { fromBlock: string; toBlock: string } | { blockHash: string }) => {
    const logs = await rpc.request('eth_getLogs', [{ ...filter, ...where }]);
    if (!Array.isArray(logs) || logs.length > 4096) throw new Error('GPv2 Trade 日志响应异常');
    return logs.filter(log => {
      if (log?.removed !== false || log.address?.toLowerCase() !== SETTLEMENT_LOWER || log.topics?.length !== 2
          || log.topics[0]?.toLowerCase() !== COW_TRADE_TOPIC || log.topics[1]?.toLowerCase() !== ownerTopic
          || typeof log.data !== 'string' || log.data.length !== expectedLength) return false;
      const data = log.data.toLowerCase();
      return data === tradeData(decodeUint256(data, 2), decodeUint256(data, 3));
    });
  };
  const lookback = resolveCowTradeBlockLookback(block.timestamp, order.createdAt);
  const first = Math.max(0, block.number - lookback);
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
  const [data] = provenAmounts;
  if (data) return { sold: decodeUint256(data, 2), bought: decodeUint256(data, 3) };
  if (sawOtherBranch) throw new Error('GPv2 Trade 区块哈希均不属于最终祖先，等待规范成交日志');
  throw new Error('尚未定位到该 UID 的 GPv2 Trade，等待日志索引可读');
}

export async function matchesFinalizedCowTrade(
  rpc: RpcClient, block: CowFinalizedFill, order: { orderUid: string; owner: string; sellToken: string; buyToken: string; createdAt?: number },
  sold: bigint, bought: bigint, progress: CowProofProgress,
): Promise<boolean> {
  const trade = await readFinalizedCowTrade(rpc, block, order, progress);
  return trade.sold === sold && trade.bought === bought;
}

export interface CowProvisionalFill {
  orderUid: string;
  blockNumber: number;
  blockHash: string;
  confirmations: number;
  latestBlockNumber: number;
  sold: string;
  bought: string;
}

/**
 * 红线 #2 专用：CoW 成交 2 确认快轨预对冲链上校验（仅用于触发预对冲，绝不释放买单预算槽位或终结账本）。
 * 核实：(1) chainId===1；(2) latest.number - tradeBlock >= minConfirmations；
 * (3) 交易所在块为当前规范链块且按 blockHash 锁定的 Trade 日志与 GPv2Settlement.filledAmount(uid) 均与 sold/bought 一致；
 * (4) 最新规范块上 filledAmount(uid) 仍等于 sold。
 */
export async function readOnchainCowProvisionalFill(
  rpc: RpcClient,
  order: { orderUid: string; owner: string; sellToken: string; buyToken: string; createdAt?: number },
  sold: bigint,
  bought: bigint,
  minConfirmations = 2,
): Promise<CowProvisionalFill | null> {
  if (sold <= 0n || bought <= 0n) return null;
  if (unpackCowOrderUid(order.orderUid).owner !== order.owner.toLowerCase()) {
    throw new Error('GPv2 预确认查询与订单 UID 所有者不一致');
  }
  const reqConf = Math.max(2, Math.trunc(minConfirmations));
  const [chainReply, latestReply] = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
  ]);
  if (!chainReply?.ok) throw chainReply?.error ?? new Error('缺少 eth_chainId 响应');
  if (parseHexQuantity(chainReply.result, 'eth_chainId') !== ETH_MAINNET_CHAIN_ID) {
    throw new Error('GPv2 预确认查询不是以太坊主网');
  }
  if (!latestReply?.ok) throw latestReply?.error ?? new Error('缺少 latest 区块头');
  const latest = parseApyxBlockHeader(latestReply.result);

  const ownerTopic = abiEncode(['address'], [order.owner]);
  const expected = abiEncode(
    ['address', 'address', 'uint', 'uint', 'uint', 'bytes'],
    [order.sellToken, order.buyToken, sold, bought, 0n, order.orderUid],
  ).toLowerCase();
  const filter = { address: SETTLEMENT_LOWER, topics: [COW_TRADE_TOPIC, ownerTopic] };

  const lookback = resolveCowTradeBlockLookback(latest.timestamp, order.createdAt);
  const first = Math.max(0, latest.number - lookback);
  for (let to = latest.number; to >= first; to -= 32) {
    const from = Math.max(first, to - 31);
    let logs: unknown;
    try {
      logs = await rpc.request('eth_getLogs', [{ ...filter, fromBlock: toQuantity(from), toBlock: toQuantity(to) }]);
    } catch {
      continue;
    }
    if (!Array.isArray(logs) || logs.length > 4096) continue;
    for (const log of logs) {
      if (
        log?.removed !== false
        || log.address?.toLowerCase() !== SETTLEMENT_LOWER
        || log.topics?.length !== 2
        || log.topics[0]?.toLowerCase() !== COW_TRADE_TOPIC
        || log.topics[1]?.toLowerCase() !== ownerTopic
        || typeof log.data !== 'string'
        || log.data.toLowerCase() !== expected
        || typeof log.blockHash !== 'string'
        || !HASH_RE.test(log.blockHash)
      ) {
        continue;
      }
      let logHeight: number;
      try {
        logHeight = receiptBlockHeight(log.blockNumber);
      } catch {
        continue;
      }
      const confirmations = latest.number - logHeight;
      if (confirmations < reqConf) return null;
      const logHash = lower(log.blockHash);
      const fillCall = { to: SETTLEMENT_LOWER, data: encodeCowFilledAmountCall(order.orderUid) };
      const [canonBlockReply, pinnedLogsReply, filledAtTradeReply, filledAtLatestReply] = await rpc.batch([
        { method: 'eth_getBlockByNumber', params: [toQuantity(logHeight), false] },
        { method: 'eth_getLogs', params: [{ ...filter, blockHash: logHash }] },
        { method: 'eth_call', params: [fillCall, { blockHash: logHash, requireCanonical: true }] },
        { method: 'eth_call', params: [fillCall, { blockHash: latest.hash, requireCanonical: true }] },
      ]);
      if (!canonBlockReply?.ok || !pinnedLogsReply?.ok || !filledAtTradeReply?.ok || !filledAtLatestReply?.ok) {
        continue;
      }
      const canonBlock = parseApyxBlockHeader(canonBlockReply.result);
      if (canonBlock.number !== logHeight || canonBlock.hash !== logHash) continue;
      if (!Array.isArray(pinnedLogsReply.result)) continue;
      const hasExactPinned = pinnedLogsReply.result.some(
        (row: Record<string, unknown>) =>
          row?.removed === false
          && typeof row.blockHash === 'string'
          && lower(row.blockHash) === logHash
          && typeof row.data === 'string'
          && row.data.toLowerCase() === expected,
      );
      if (!hasExactPinned) continue;
      const filledAtTrade = cowFilledAmount(filledAtTradeReply.result);
      const filledAtLatest = cowFilledAmount(filledAtLatestReply.result);
      if (filledAtTrade !== sold || filledAtLatest !== sold) continue;
      return {
        orderUid: order.orderUid,
        blockNumber: logHeight,
        blockHash: logHash,
        confirmations,
        latestBlockNumber: latest.number,
        sold: sold.toString(),
        bought: bought.toString(),
      };
    }
  }
  return null;
}

/** 核验预确认成交所在区块是否仍处于主网当前规范链（用于 >2 块深重组尽早检测）。 */
export async function checkProvisionalBlockStillCanonical(
  rpc: RpcClient,
  blockNumber: number,
  expectedBlockHash: string,
): Promise<'canonical' | 'reorged' | 'unknown'> {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || !HASH_RE.test(expectedBlockHash)) return 'unknown';
  try {
    const [chainReply, blockReply] = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: [toQuantity(blockNumber), false] },
    ]);
    if (!chainReply?.ok || parseHexQuantity(chainReply.result, 'eth_chainId') !== ETH_MAINNET_CHAIN_ID) return 'unknown';
    if (!blockReply?.ok || blockReply.result == null) return 'unknown';
    const header = parseApyxBlockHeader(blockReply.result);
    return header.hash === lower(expectedBlockHash) ? 'canonical' : 'reorged';
  } catch {
    return 'unknown';
  }
}

/** 读取主网最新规范块 GPv2Settlement.filledAmount(orderUid)，用于在兄弟块重组时区分「交易已重入规范链」与「交易已被彻底否定」。 */
export async function readOnchainCowLatestFilledAmount(
  rpc: RpcClient,
  orderUid: string,
): Promise<bigint | null> {
  try {
    const callData = encodeCowFilledAmountCall(orderUid);
    const [chainReply, fillReply] = await rpc.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: SETTLEMENT_LOWER, data: callData }, 'latest'] },
    ]);
    if (!chainReply?.ok || parseHexQuantity(chainReply.result, 'eth_chainId') !== ETH_MAINNET_CHAIN_ID) return null;
    if (!fillReply?.ok) return null;
    return cowFilledAmount(fillReply.result);
  } catch {
    return null;
  }
}

function parseFeeHistoryP75Tip(value: unknown): bigint | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const reward = (value as { reward?: unknown }).reward;
  if (!Array.isArray(reward) || reward.length === 0) return null;
  const tips: bigint[] = [];
  for (const row of reward) {
    if (!Array.isArray(row) || row.length === 0) continue;
    try {
      const tip = parseHexQuantity(row[0], 'feeHistory.reward');
      if (tip > 0n) tips.push(tip);
    } catch { /* ignore malformed row */ }
  }
  if (tips.length === 0) return null;
  tips.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return tips[Math.floor((tips.length - 1) * 0.75)]!;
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
    verifyTargetCodeHash?: string;
    urgentGas?: boolean;
    overrideNonce?: number;
    minMaxFeePerGas?: bigint;
    minPriorityFeePerGas?: bigint;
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
  const batchCalls: { method: string; params: unknown[] }[] = [
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [from, 'latest'] },
    { method: 'eth_getBalance', params: [from, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
    { method: 'eth_estimateGas', params: [{ from, to, value: '0x0', data: opts.data }] },
  ];
  let codeReplyIdx = -1;
  if (opts.verifyTargetCodeHash !== undefined) {
    codeReplyIdx = batchCalls.length;
    batchCalls.push({ method: 'eth_getCode', params: [to, 'latest'] });
  }
  let feeHistoryIdx = -1;
  if (opts.urgentGas) {
    feeHistoryIdx = batchCalls.length;
    batchCalls.push({ method: 'eth_feeHistory', params: ['0x4', 'latest', [75]] });
  }
  const replies = await rpc.batch(batchCalls);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!;
  if (!r0.ok) throw r0.error;
  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new ContractError(409, 'wrong_chain', `节点链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒签`);
  }
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  if (opts.verifyTargetCodeHash !== undefined) {
    const expectedHash = opts.verifyTargetCodeHash.toLowerCase();
    if (!isValidExpectedCodeHash(expectedHash)) {
      throw new ContractError(409, 'vault_code_mismatch', '金库 expectedCodeHash 无效，已拒签风控交易');
    }
    const rCode = replies[codeReplyIdx]!;
    if (!rCode.ok) throw rCode.error;
    if (typeof rCode.result !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(rCode.result) || rCode.result.length <= 2) {
      throw new ContractError(409, 'vault_code_mismatch', '金库合约地址无有效代码，已拒签风控交易');
    }
    if (computeRuntimeCodeHash(rCode.result) !== expectedHash) {
      throw new ContractError(409, 'vault_code_mismatch', '金库合约代码指纹与 expectedCodeHash 不一致，已拒签风控交易');
    }
  }
  if (!r5.ok) throw r5.error;
  const block = r1.result as { baseFeePerGas?: unknown } | null;
  const baseFee = parseHexQuantity(block?.baseFeePerGas, 'baseFeePerGas');
  const chainNonce = Number(parseHexQuantity(r2.result, 'nonce'));
  if (!Number.isSafeInteger(chainNonce) || chainNonce < 0) {
    throw new ContractError(502, 'rpc_failed', '链上账户 Nonce 无效');
  }
  if (opts.overrideNonce !== undefined && (!Number.isSafeInteger(opts.overrideNonce) || opts.overrideNonce < chainNonce)) {
    throw new ContractError(
      409,
      'nonce_too_low',
      `指定 Nonce（${opts.overrideNonce}）低于链上已确认 Nonce（${chainNonce}）`,
    );
  }
  const nonce = opts.overrideNonce !== undefined ? opts.overrideNonce : chainNonce;
  const ethWei = parseHexQuantity(r3.result, 'balance');
  let priorityFee = opts.urgentGas ? MIN_URGENT_PRIORITY_FEE_WEI : DEFAULT_APPROVE_PRIORITY_FEE_WEI;
  if (r4.ok) {
    try {
      const tip = parseHexQuantity(r4.result, 'maxPriorityFeePerGas');
      if (tip > 0n) priorityFee = opts.urgentGas && tip < MIN_URGENT_PRIORITY_FEE_WEI ? MIN_URGENT_PRIORITY_FEE_WEI : tip;
    } catch { /* fallback to default */ }
  }
  if (opts.urgentGas && feeHistoryIdx >= 0) {
    const rHist = replies[feeHistoryIdx];
    if (rHist?.ok) {
      const p75 = parseFeeHistoryP75Tip(rHist.result);
      if (p75 !== null && p75 > priorityFee) priorityFee = p75;
    }
  }
  const tipCap = opts.urgentGas ? URGENT_PRIORITY_FEE_CAP_WEI : NORMAL_PRIORITY_FEE_CAP_WEI;
  if (priorityFee > tipCap) priorityFee = tipCap;
  if (opts.minPriorityFeePerGas !== undefined && opts.minPriorityFeePerGas > priorityFee) {
    priorityFee = opts.minPriorityFeePerGas;
  }

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > opts.maxGasLimit) {
    throw new ContractError(409, 'gas_too_high', `${opts.gasLimitLabel}（${gasLimit.toString()}）超出安全上限 ${opts.maxGasLimit.toString()}`);
  }
  const baseFeeMultiplierNum = opts.urgentGas ? 5n : 4n; // urgent: 2.5x baseFee; normal: 2x baseFee
  let maxFeePerGas = (baseFee * baseFeeMultiplierNum) / 2n + priorityFee;
  if (opts.minMaxFeePerGas !== undefined && opts.minMaxFeePerGas > maxFeePerGas) {
    maxFeePerGas = opts.minMaxFeePerGas;
  }
  if (maxFeePerGas < priorityFee) maxFeePerGas = priorityFee;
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

function deserializeKyberOrderJson(raw: unknown): KyberDsloOrder {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('无效的 Kyber 订单 JSON 结构');
  }
  const o = raw as Record<string, unknown>;
  return {
    salt: BigInt(String(o.salt)),
    makerAsset: lower(String(o.makerAsset)),
    takerAsset: lower(String(o.takerAsset)),
    maker: lower(String(o.maker)),
    receiver: lower(String(o.receiver)),
    allowedSender: lower(String(o.allowedSender)),
    makingAmount: BigInt(String(o.makingAmount)),
    takingAmount: BigInt(String(o.takingAmount)),
    feeConfig: BigInt(String(o.feeConfig)),
    makerAssetData: String(o.makerAssetData) as Hex,
    takerAssetData: String(o.takerAssetData) as Hex,
    getMakerAmount: String(o.getMakerAmount) as Hex,
    getTakerAmount: String(o.getTakerAmount) as Hex,
    predicate: String(o.predicate) as Hex,
    interaction: String(o.interaction) as Hex,
  };
}

function serializeKyberOrderJson(ord: KyberDsloOrder): Record<string, string> {
  return {
    salt: ord.salt.toString(),
    makerAsset: lower(ord.makerAsset),
    takerAsset: lower(ord.takerAsset),
    maker: lower(ord.maker),
    receiver: lower(ord.receiver),
    allowedSender: lower(ord.allowedSender),
    makingAmount: ord.makingAmount.toString(),
    takingAmount: ord.takingAmount.toString(),
    feeConfig: ord.feeConfig.toString(),
    makerAssetData: ord.makerAssetData,
    takerAssetData: ord.takerAssetData,
    getMakerAmount: ord.getMakerAmount,
    getTakerAmount: ord.getTakerAmount,
    predicate: ord.predicate,
    interaction: ord.interaction,
  };
}

function toVaultLimitOrderStruct(order: KyberDsloOrder): VaultLimitOrderStruct {
  return {
    salt: BigInt(order.salt),
    makerAsset: lower(order.makerAsset),
    takerAsset: lower(order.takerAsset),
    maker: lower(order.maker),
    receiver: lower(order.receiver),
    allowedSender: lower(order.allowedSender),
    makingAmount: BigInt(order.makingAmount),
    takingAmount: BigInt(order.takingAmount),
    feeConfig: BigInt(order.feeConfig),
    makerAssetData: order.makerAssetData,
    takerAssetData: order.takerAssetData,
    getMakerAmount: order.getMakerAmount,
    getTakerAmount: order.getTakerAmount,
    predicate: order.predicate,
    interaction: order.interaction,
  };
}

function buildVaultOperatorCalldata(
  vaultAddress: string,
  action: VaultOperatorTxAction,
  urgentGas = false,
): { data: Hex; orderUids: string[]; kyberOrdersJson: string | null; maxGasLimit: bigint; maxFeeWei: bigint; hardMaxFeeWei: bigint } {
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
      data: encodeInvalidateOrdersCall(normalized),
      orderUids: normalized,
      kyberOrdersJson: null,
      maxGasLimit: MAX_VAULT_INVALIDATE_BASE_GAS + MAX_VAULT_INVALIDATE_PER_ORDER_GAS * BigInt(normalized.length),
      maxFeeWei: urgentGas ? MAX_VAULT_URGENT_OP_FEE_WEI : MAX_VAULT_OP_FEE_WEI,
      hardMaxFeeWei: MAX_VAULT_URGENT_OP_FEE_WEI,
    };
  }
  if (action.kind === 'cancel_kyber_orders') {
    const deduped: KyberDsloOrder[] = [];
    const hashes: string[] = [];
    const seen = new Set<string>();
    for (const ord of action.orders) {
      if (lower(ord.maker) !== vault) {
        throw new ContractError(403, 'vault_uid_mismatch', '白名单拦截：Kyber 链上撤单包含不属于当前金库的订单');
      }
      const h = computeKyberOrderDigest(ord).toLowerCase();
      if (!seen.has(h)) {
        seen.add(h);
        hashes.push(h);
        deduped.push(ord);
      }
    }
    if (deduped.length === 0) throw new ContractError(400, 'empty_order_uids', 'Kyber 链上撤单列表不能为空');
    if (deduped.length > VAULT_MAX_INVALIDATE_BATCH) {
      throw new ContractError(400, 'batch_too_large', `单批 Kyber 链上撤单数不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
    }
    return {
      data: encodeCancelProtocolOrdersCall(deduped.map(toVaultLimitOrderStruct)),
      orderUids: hashes,
      kyberOrdersJson: JSON.stringify(deduped.map(serializeKyberOrderJson)),
      maxGasLimit: MAX_VAULT_INVALIDATE_BASE_GAS + 90_000n * BigInt(deduped.length),
      maxFeeWei: urgentGas ? MAX_VAULT_URGENT_OP_FEE_WEI : MAX_VAULT_OP_FEE_WEI,
      hardMaxFeeWei: MAX_VAULT_URGENT_OP_FEE_WEI,
    };
  }
  if (action.kind === 'advance_kyber_nonce') {
    return {
      data: encodeAdvanceProtocolNonceCall(),
      orderUids: [],
      kyberOrdersJson: null,
      maxGasLimit: MAX_VAULT_SIMPLE_GAS_LIMIT,
      maxFeeWei: urgentGas ? MAX_VAULT_URGENT_SIMPLE_FEE_WEI : MAX_APPROVE_FEE_WEI,
      hardMaxFeeWei: MAX_VAULT_URGENT_SIMPLE_FEE_WEI,
    };
  }
  if (action.kind === 'bump_epoch') {
    return {
      data: encodeBumpOrderEpochCall(),
      orderUids: [],
      kyberOrdersJson: null,
      maxGasLimit: MAX_VAULT_SIMPLE_GAS_LIMIT,
      maxFeeWei: urgentGas ? MAX_VAULT_URGENT_SIMPLE_FEE_WEI : MAX_APPROVE_FEE_WEI,
      hardMaxFeeWei: MAX_VAULT_URGENT_SIMPLE_FEE_WEI,
    };
  }
  return {
    data: encodeEmergencyPauseCall(),
    orderUids: [],
    kyberOrdersJson: null,
    maxGasLimit: MAX_VAULT_SIMPLE_GAS_LIMIT,
    maxFeeWei: urgentGas ? MAX_VAULT_URGENT_SIMPLE_FEE_WEI : MAX_APPROVE_FEE_WEI,
    hardMaxFeeWei: MAX_VAULT_URGENT_SIMPLE_FEE_WEI,
  };
}

/** 规划受白名单锁死的 Vault Operator 交易（仅 invalidateOrders / bumpOrderEpoch / emergencyPause），同批强核验目标合约代码指纹。 */
export async function planVaultOperatorTx(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
  action: VaultOperatorTxAction,
  options: {
    urgentGas?: boolean;
    overrideNonce?: number;
    minMaxFeePerGas?: bigint;
    minPriorityFeePerGas?: bigint;
  } = {},
): Promise<PlannedVaultOperatorTx> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  if (vault === operator) {
    throw new ContractError(400, 'wallet_confusion', '冷热分权拦截：Operator 与 Vault 地址不能相同');
  }
  // L084：emergency_pause 始终启用高 Gas 减险预算；invalidate_orders/bump_epoch 可由调用方按风控级别开启 urgentGas。
  const urgentGas = options.urgentGas ?? (action.kind === 'emergency_pause');
  const built = buildVaultOperatorCalldata(vault, action, urgentGas);
  const planned = await estimateEip1559Plan(rpc, {
    from: operator,
    to: vault,
    data: built.data,
    maxGasLimit: built.maxGasLimit,
    maxFeeWei: built.maxFeeWei,
    gasLimitLabel: '金库风控交易估算 Gas',
    feeLimitLabel: `主网当前最坏 Gas 费超过 ${(Number(built.maxFeeWei) / 1e18).toFixed(2)} ETH 上限`,
    lowEthLabel: 'Operator 热钱包 ETH 余额不足以支付链上风控/作废交易 Gas',
    verifyTargetCodeHash: expectedCodeHash,
    urgentGas,
    overrideNonce: options.overrideNonce,
    minMaxFeePerGas: options.minMaxFeePerGas,
    minPriorityFeePerGas: options.minPriorityFeePerGas,
  });
  return {
    kind: action.kind,
    vaultAddress: vault,
    operatorAddress: operator,
    orderUids: built.orderUids,
    kyberOrdersJson: built.kyberOrdersJson,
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
  let action: VaultOperatorTxAction;
  if (plan.kind === 'invalidate_orders') {
    action = { kind: 'invalidate_orders', orderUids: plan.orderUids };
  } else if (plan.kind === 'cancel_kyber_orders') {
    if (!plan.kyberOrdersJson) throw new Error('白名单拦截：cancel_kyber_orders 缺少原始订单结构');
    const rawList = JSON.parse(plan.kyberOrdersJson) as unknown[];
    if (!Array.isArray(rawList) || rawList.length === 0) {
      throw new Error('白名单拦截：cancel_kyber_orders 订单列表无效');
    }
    action = { kind: 'cancel_kyber_orders', orders: rawList.map(deserializeKyberOrderJson) };
  } else {
    action = { kind: plan.kind };
  }
  const expected = buildVaultOperatorCalldata(plan.vaultAddress, action, false);
  if (plan.tx.chainId !== ETH_MAINNET_CHAIN_ID) throw new Error('白名单拦截：仅允许以太坊主网交易');
  if (plan.tx.value !== 0n) throw new Error('白名单拦截：金库风控交易 value 必须为 0');
  if (!plan.tx.to || lower(plan.tx.to) !== lower(plan.vaultAddress)) throw new Error('白名单拦截：目标地址必须严格等于 Vault 合约');
  if (plan.tx.data.toLowerCase() !== expected.data.toLowerCase()) {
    throw new Error('白名单拦截：仅允许调用 invalidateOrders / bumpOrderEpoch / emergencyPause / cancelProtocolOrders / advanceProtocolNonce');
  }
  if (plan.tx.gasLimit <= 0n || plan.tx.gasLimit > expected.maxGasLimit) {
    throw new Error('白名单拦截：金库风控交易 Gas 上限超界');
  }
  if (plan.tx.maxPriorityFeePerGas < 0n || plan.tx.maxPriorityFeePerGas > plan.tx.maxFeePerGas) {
    throw new Error('白名单拦截：金库风控交易优先费超出 maxFeePerGas 范围');
  }
  const planFeeCap = /^\d+$/.test(plan.maxFeeWeiCap) ? BigInt(plan.maxFeeWeiCap) : expected.maxFeeWei;
  const effectiveFeeCap = planFeeCap > expected.hardMaxFeeWei ? expected.hardMaxFeeWei : planFeeCap;
  if (effectiveFeeCap <= 0n || plan.tx.maxFeePerGas <= 0n || plan.tx.gasLimit * plan.tx.maxFeePerGas > effectiveFeeCap) {
    throw new Error('白名单拦截：金库风控交易最坏费用超过安全上限');
  }

  const signed = signTransaction(plan.tx, operatorPrivateKey);
  return { ...plan, hash: signed.hash, raw: signed.raw };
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
    if (!['invalidate_orders', 'bump_epoch', 'emergency_pause', 'cancel_kyber_orders', 'advance_kyber_nonce'].includes(row.kind)) {
      throw new Error('未识别的原 Vault 操作');
    }
    let action: VaultOperatorTxAction;
    if (row.kind === 'invalidate_orders') {
      if (row.orderUids.some(uid => unpackCowOrderUid(uid).validTo * 1000 <= now)) {
        throw new Error('原作废操作包含已过期 UID，请核对最终结算与当前风险');
      }
      action = { kind: row.kind, orderUids: row.orderUids };
    } else if (row.kind === 'cancel_kyber_orders') {
      if (!row.kyberOrdersJson) throw new Error('原 Kyber 链上撤单缺少原始订单载荷，无法重建原始字节');
      const rawList = JSON.parse(row.kyberOrdersJson) as unknown[];
      action = { kind: 'cancel_kyber_orders', orders: rawList.map(deserializeKyberOrderJson) };
    } else {
      action = { kind: row.kind };
    }
    const built = buildVaultOperatorCalldata(row.vaultAddress, action, true);
    tx.to = lower(row.vaultAddress);
    tx.data = built.data;
    signed = signVaultOperatorTx({ ...row, maxFeeWeiCap: built.hardMaxFeeWei.toString(), maxGasLimitCap: built.maxGasLimit.toString(), tx }, key);
  }
  if (signed.hash !== lower(row.txHash)) throw new Error('重建结果与原交易哈希不符，无法导出；请按链上发送者、nonce 和最终交易核实');
  return signed.raw;
}

export interface SerializedVaultGuardConfig {
  maxBuyPrice: string;
  minSellPrice: string;
  maxOrderDuration: number;
  allowSellOrders: boolean;
  secondaryMaxBuyPrice?: string;
  secondaryMinSellPrice?: string;
  allowSecondarySellOrders?: boolean;
  maxProtocolFeeUnits?: number;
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
  'maxBuyPrice',
  'maxBuyPriceRaw',
  'minSellPrice',
  'minSellPriceRaw',
  'maxOrderDuration',
  'allowSellOrders',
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
  if (obj.maxBuyPrice !== undefined && obj.maxBuyPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'maxBuyPrice 与 maxBuyPriceRaw 不能同时传入');
  }
  if (obj.minSellPrice !== undefined && obj.minSellPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'minSellPrice 与 minSellPriceRaw 不能同时传入');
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
      maxBuyPrice: uBig(obj.maxBuyPriceRaw ?? obj.maxBuyPrice, DEFAULT_VAULT_GUARD_CONFIG.maxBuyPrice, 'maxBuyPrice'),
      minSellPrice: uBig(obj.minSellPriceRaw ?? obj.minSellPrice, DEFAULT_VAULT_GUARD_CONFIG.minSellPrice, 'minSellPrice'),
      maxOrderDuration: uInt(obj.maxOrderDuration, DEFAULT_VAULT_GUARD_CONFIG.maxOrderDuration, 'maxOrderDuration'),
      allowSellOrders: allowSell,
    });
  } catch (error) {
    throw new ContractError(400, 'invalid_guard_config', error instanceof Error ? error.message : 'GuardConfig 参数超界');
  }
}

const GUARD_CONFIG_V3_ALLOWED_KEYS = new Set([
  ...GUARD_CONFIG_ALLOWED_KEYS,
  'secondaryMaxBuyPrice',
  'secondaryMaxBuyPriceRaw',
  'secondaryMinSellPrice',
  'secondaryMinSellPriceRaw',
  'allowSecondarySellOrders',
  'maxProtocolFeeUnits',
]);

function parseGuardConfigV3Input(rawCfg: unknown): VaultGuardConfigV3 {
  if (rawCfg === undefined || rawCfg === null) return { ...DEFAULT_VAULT_GUARD_CONFIG_V3 };
  if (typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
    throw new ContractError(400, 'invalid_guard_config', 'guardConfig 须为 JSON 对象');
  }
  const obj = rawCfg as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!GUARD_CONFIG_V3_ALLOWED_KEYS.has(key)) {
      throw new ContractError(400, 'invalid_guard_config', `guardConfig 包含未支持字段：${key}`);
    }
  }
  if (obj.maxBuyPrice !== undefined && obj.maxBuyPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'maxBuyPrice 与 maxBuyPriceRaw 不能同时传入');
  }
  if (obj.minSellPrice !== undefined && obj.minSellPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'minSellPrice 与 minSellPriceRaw 不能同时传入');
  }
  if (obj.secondaryMaxBuyPrice !== undefined && obj.secondaryMaxBuyPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'secondaryMaxBuyPrice 与 secondaryMaxBuyPriceRaw 不能同时传入');
  }
  if (obj.secondaryMinSellPrice !== undefined && obj.secondaryMinSellPriceRaw !== undefined) {
    throw new ContractError(400, 'invalid_guard_config', 'secondaryMinSellPrice 与 secondaryMinSellPriceRaw 不能同时传入');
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
  const allowSell = obj.allowSellOrders === undefined ? DEFAULT_VAULT_GUARD_CONFIG_V3.allowSellOrders : obj.allowSellOrders;
  if (typeof allowSell !== 'boolean') throw new ContractError(400, 'invalid_guard_config', 'allowSellOrders 须为布尔值');
  const hasAnySecondaryInput = obj.secondaryMaxBuyPriceRaw !== undefined
    || obj.secondaryMaxBuyPrice !== undefined
    || obj.secondaryMinSellPriceRaw !== undefined
    || obj.secondaryMinSellPrice !== undefined
    || obj.allowSecondarySellOrders !== undefined;
  const allowSecondarySell = obj.allowSecondarySellOrders === undefined
    ? (hasAnySecondaryInput ? DEFAULT_VAULT_GUARD_CONFIG_V3.allowSecondarySellOrders : false)
    : obj.allowSecondarySellOrders;
  if (typeof allowSecondarySell !== 'boolean') {
    throw new ContractError(400, 'invalid_guard_config', 'allowSecondarySellOrders 须为布尔值');
  }
  const secondaryMaxBuyPrice = uBig(
    obj.secondaryMaxBuyPriceRaw ?? obj.secondaryMaxBuyPrice,
    hasAnySecondaryInput ? DEFAULT_VAULT_GUARD_CONFIG_V3.secondaryMaxBuyPrice : 0n,
    'secondaryMaxBuyPrice',
  );
  const secondaryMinSellPrice = uBig(
    obj.secondaryMinSellPriceRaw ?? obj.secondaryMinSellPrice,
    hasAnySecondaryInput ? DEFAULT_VAULT_GUARD_CONFIG_V3.secondaryMinSellPrice : 0n,
    'secondaryMinSellPrice',
  );
  const maxProtocolFeeUnits = uInt(obj.maxProtocolFeeUnits, DEFAULT_VAULT_GUARD_CONFIG_V3.maxProtocolFeeUnits, 'maxProtocolFeeUnits');
  try {
    return validateGuardConfigV3({
      maxBuyPrice: uBig(obj.maxBuyPriceRaw ?? obj.maxBuyPrice, DEFAULT_VAULT_GUARD_CONFIG_V3.maxBuyPrice, 'maxBuyPrice'),
      minSellPrice: uBig(obj.minSellPriceRaw ?? obj.minSellPrice, DEFAULT_VAULT_GUARD_CONFIG_V3.minSellPrice, 'minSellPrice'),
      maxOrderDuration: uInt(obj.maxOrderDuration, DEFAULT_VAULT_GUARD_CONFIG_V3.maxOrderDuration, 'maxOrderDuration'),
      allowSellOrders: allowSell,
      secondaryMaxBuyPrice,
      secondaryMinSellPrice,
      allowSecondarySellOrders: allowSecondarySell,
      maxProtocolFeeUnits,
    }, {
      hasSecondaryBase: secondaryMaxBuyPrice > 0n || secondaryMinSellPrice > 0n || allowSecondarySell,
      hasLimitOrderProtocol: maxProtocolFeeUnits > 0,
    });
  } catch (error) {
    throw new ContractError(400, 'invalid_guard_config', error instanceof Error ? error.message : 'GuardConfig v3 参数超界');
  }
}

function vaultApproveTokenMeta(token: unknown): { token: ApyxVaultApproveToken; decimals: number; cap: bigint } {
  if (token === 'USDC') return { token: 'USDC', decimals: APYX_DECIMALS.usdc, cap: VAULT_MAX_USDC_APPROVAL };
  if (token === 'apxUSD') return { token: 'apxUSD', decimals: APYX_DECIMALS.apxUsd, cap: VAULT_MAX_APX_APPROVAL };
  if (token === 'apyUSD') return { token: 'apyUSD', decimals: APYX_DECIMALS.apyUsd, cap: VAULT_MAX_APX_APPROVAL };
  throw new ContractError(400, 'invalid_token', 'token 须为 USDC、apxUSD 或 apyUSD');
}

/** 纯只读构造供冷钱包 Owner / Safe 多签执行的通用金库管理 calldata（不含部署、绝不碰私钥或广播）。 */
export function buildVaultOwnerCalldata(
  body: unknown,
  context: { vaultAddress?: string | null; operatorAddress?: string | null } = {},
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

  const vault = resolveVault();

  if (action === 'approveRelayer') {
    const meta = vaultApproveTokenMeta(raw.token);
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为非负十进制数字字符串');
    }
    const amountRaw = parseDecimalToRaw(raw.amount.trim(), meta.decimals);
    if (amountRaw > meta.cap) {
      throw new ContractError(400, 'invalid_approve_amount', `${meta.token} 授权额度超过合约硬上限`);
    }
    if (amountRaw > 0n && (typeof raw.expectedAllowanceRaw !== 'string' || !/^\d{1,78}$/.test(raw.expectedAllowanceRaw))) {
      throw new ContractError(400, 'expected_allowance_required', '更新授权须提供确认时的剩余额度 expectedAllowanceRaw');
    }
    const expectedAllowance = amountRaw === 0n ? 0n : BigInt(raw.expectedAllowanceRaw as string);
    if (expectedAllowance >= 1n << 256n) {
      throw new ContractError(400, 'invalid_allowance', '预期剩余额度超出 uint256 上限');
    }
    return {
      action,
      to: vault,
      value: '0',
      data: encodeApproveRelayerCall(meta.token, expectedAllowance, amountRaw),
      method: 'approveRelayer(address,uint256,uint256)',
      description: amountRaw === 0n
        ? `撤销金库对 GPv2VaultRelayer 的 ${meta.token} 授权（归零）`
        : `授权金库 ${raw.amount.trim()} ${meta.token} 给官方 GPv2VaultRelayer (${COW_CONTRACTS.vaultRelayer})`,
      warnings,
    };
  }

  if (action === 'approveSpender') {
    const spender = requireAddr(raw.spender, 'spender');
    if (spender !== RELAYER_LOWER && spender !== KYBER_DSLO_LOWER) {
      throw new ContractError(400, 'invalid_spender', 'v3 金库仅允许向官方 GPv2VaultRelayer 或 KyberSwap DSLO 合约授权');
    }
    const meta = vaultApproveTokenMeta(raw.token);
    if (typeof raw.amount !== 'string' || !raw.amount.trim()) {
      throw new ContractError(400, 'invalid_amount', 'amount 须为非负十进制数字字符串');
    }
    const amountRaw = parseDecimalToRaw(raw.amount.trim(), meta.decimals);
    if (amountRaw > meta.cap) {
      throw new ContractError(400, 'invalid_approve_amount', `${meta.token} 授权额度超过合约硬上限`);
    }
    if (amountRaw > 0n && (typeof raw.expectedAllowanceRaw !== 'string' || !/^\d{1,78}$/.test(raw.expectedAllowanceRaw))) {
      throw new ContractError(400, 'expected_allowance_required', '更新授权须提供确认时的剩余额度 expectedAllowanceRaw');
    }
    const expectedAllowance = amountRaw === 0n ? 0n : BigInt(raw.expectedAllowanceRaw as string);
    if (expectedAllowance >= 1n << 256n) {
      throw new ContractError(400, 'invalid_allowance', '预期剩余额度超出 uint256 上限');
    }
    const spenderLabel = spender === KYBER_DSLO_LOWER ? 'KyberSwap DSLO' : 'GPv2VaultRelayer';
    return {
      action,
      to: vault,
      value: '0',
      data: encodeApproveSpenderCall(spender, meta.token, expectedAllowance, amountRaw),
      method: 'approveSpender(address,address,uint256,uint256)',
      description: amountRaw === 0n
        ? `撤销金库对 ${spenderLabel} 的 ${meta.token} 授权（归零）`
        : `授权金库 ${raw.amount.trim()} ${meta.token} 给 ${spenderLabel} (${spender})`,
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
      description: '一键撤销金库对 GPv2VaultRelayer 的全部 USDC、apxUSD 与 apyUSD 授权',
      warnings,
    };
  }

  if (action === 'revokeAllSpenderApprovals') {
    return {
      action,
      to: vault,
      value: '0',
      data: encodeRevokeAllSpenderApprovalsCall(),
      method: 'revokeAllSpenderApprovals()',
      description: '一键撤销金库对 CoW GPv2VaultRelayer 与 KyberSwap DSLO 的全部代币授权',
      warnings,
    };
  }

  if (action === 'advanceProtocolNonce') {
    return {
      action,
      to: vault,
      value: '0',
      data: encodeAdvanceProtocolNonceCall(),
      method: 'advanceProtocolNonce()',
      description: '在 KyberSwap DSLO 合约上 O(1) 递增金库 protocolNonce，即时硬作废全部在途 Kyber 限价单',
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
    const useV3 = raw.vaultVersion === 3 || (
      raw.guardConfig !== null
      && typeof raw.guardConfig === 'object'
      && !Array.isArray(raw.guardConfig)
      && (
        'secondaryMaxBuyPrice' in (raw.guardConfig as Record<string, unknown>)
        || 'secondaryMaxBuyPriceRaw' in (raw.guardConfig as Record<string, unknown>)
        || 'secondaryMinSellPrice' in (raw.guardConfig as Record<string, unknown>)
        || 'secondaryMinSellPriceRaw' in (raw.guardConfig as Record<string, unknown>)
        || 'allowSecondarySellOrders' in (raw.guardConfig as Record<string, unknown>)
        || 'maxProtocolFeeUnits' in (raw.guardConfig as Record<string, unknown>)
      )
    );
    if (useV3) {
      const cfgV3 = parseGuardConfigV3Input(raw.guardConfig);
      return {
        action,
        to: vault,
        value: '0',
        data: encodeSetGuardConfigV3Call(cfgV3, {
          hasSecondaryBase: cfgV3.secondaryMaxBuyPrice > 0n || cfgV3.secondaryMinSellPrice > 0n || cfgV3.allowSecondarySellOrders,
          hasLimitOrderProtocol: cfgV3.maxProtocolFeeUnits > 0,
        }),
        method: 'setGuardConfig((uint256,uint256,uint16,bool,uint256,uint256,bool,uint32))',
        description: '更新 v3 金库链上双标的静态价格、有效期与协议费率护栏参数',
        warnings,
      };
    }
    const cfg = parseGuardConfigInput(raw.guardConfig);
    return { action, to: vault, value: '0', data: encodeSetGuardConfigCall(cfg), method: 'setGuardConfig((uint256,uint256,uint16,bool))', description: '更新金库链上静态价格与有效期护栏参数', warnings };
  }
  if (action === 'invalidateOrders') {
    if (!Array.isArray(raw.orderUids) || raw.orderUids.length === 0 || raw.orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
      throw new ContractError(400, 'invalid_order_uids', `orderUids 须包含 1–${VAULT_MAX_INVALIDATE_BATCH} 条有效 orderUid`);
    }
    const uids: string[] = [];
    const seen = new Set<string>();
    for (const u of raw.orderUids) {
      if (typeof u !== 'string' || !u.trim()) throw new ContractError(400, 'invalid_order_uids', 'orderUid 须为非空字符串');
      const clean = u.trim().toLowerCase();
      let unpacked;
      try {
        unpacked = unpackCowOrderUid(clean);
      } catch {
        throw new ContractError(400, 'invalid_order_uids', 'orderUid 格式无效，须为 56 字节十六进制');
      }
      if (unpacked.owner !== vault) throw new ContractError(400, 'vault_uid_mismatch', 'orderUid 不属于该金库地址');
      if (!seen.has(clean)) {
        seen.add(clean);
        uids.push(clean);
      }
    }
    if (uids.length > VAULT_MAX_INVALIDATE_BATCH) {
      throw new ContractError(400, 'invalid_order_uids', `orderUids 去重后不能超过 ${VAULT_MAX_INVALIDATE_BATCH} 条`);
    }
    return { action, to: vault, value: '0', data: encodeInvalidateOrdersCall(uids), method: 'invalidateOrders(bytes[])', description: `在 GPv2Settlement 链上作废 ${uids.length} 笔 CoW 挂单`, warnings };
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
      } else if (tokenAddress === APY_LOWER) {
        amtRaw = parseDecimalToRaw(amtText, APYX_DECIMALS.apyUsd);
        humanLabel = `${amtText} apyUSD`;
      } else {
        throw new ContractError(400, 'invalid_amount', '非 USDC / apxUSD / apyUSD 代币请传入最小单位整数 amountRaw');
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
  currentPaths?: NonNullable<CurrentFinalityCursor['work']>[];
  nextProof?: ReceiptProofSource;
  retryAt?: number;
}
export type ApyxReceiptSearches = Map<string, ApyxReceiptSearch>;

export { parseApyxBlockHeader };

const LEGACY_DEPLOY_MAX_GAS = 5_500_000n;
const LEGACY_DEPLOY_MAX_FEE_WEI = 250_000_000_000_000_000n;

function uint256Quantity(value: unknown): bigint {
  if (typeof value !== 'string' || value.length > 66) throw new RangeError('无效的 uint256 数量');
  return quantity(value);
}

function signatureScalar(value: unknown): bigint {
  // 节点可将 r/s 表示为整 32 字节的 DATA，也可表示为无前导零的 QUANTITY。
  if (typeof value === 'string' && value.length === 66 && HASH_RE.test(value)) return BigInt(value);
  return uint256Quantity(value);
}

/**
 * 从主网 eth_getTransactionByHash 响应按 EIP-1559 原始签名交易密码学重建哈希并恢复签名人，
 * 严禁盲信未验签的 RPC 明文字段，且不依赖任何旧合约字节码。
 */
export function readLegacyDeployIdentity(
  value: unknown,
  expectedHash: string,
): { sender: string; nonce: number; intentHash: string } | null {
  if (typeof expectedHash !== 'string' || expectedHash.length !== 66 || !HASH_RE.test(expectedHash)) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const tx = value as Record<string, unknown>;
  const hash = expectedHash.toLowerCase();
  try {
    if (typeof tx.hash !== 'string' || tx.hash.length !== 66 || !HASH_RE.test(tx.hash) || tx.hash.toLowerCase() !== hash) return null;
    if (tx.type !== '0x2' || tx.chainId !== '0x1' || tx.to !== null || tx.value !== '0x0') return null;
    if (tx.accessList !== undefined && (!Array.isArray(tx.accessList) || tx.accessList.length !== 0)) return null;
    if (!isAddress(tx.from) || ZERO_ADDR_RE.test(tx.from)) return null;
    const from = lower(tx.from);
    if (typeof tx.input !== 'string' || tx.input.length < 4 || tx.input.length % 2 !== 0 || !/^0x[0-9a-fA-F]+$/.test(tx.input)) return null;
    const input = tx.input.toLowerCase();

    const nonce = uint256Quantity(tx.nonce);
    const gasLimit = uint256Quantity(tx.gas);
    const maxFeePerGas = uint256Quantity(tx.maxFeePerGas);
    const maxPriorityFeePerGas = uint256Quantity(tx.maxPriorityFeePerGas);
    if (nonce > BigInt(Number.MAX_SAFE_INTEGER) || gasLimit === 0n || gasLimit > LEGACY_DEPLOY_MAX_GAS) return null;
    if (maxFeePerGas === 0n || maxPriorityFeePerGas > maxFeePerGas || gasLimit * maxFeePerGas > LEGACY_DEPLOY_MAX_FEE_WEI) return null;

    const yParity = uint256Quantity(tx.yParity === undefined ? tx.v : tx.yParity);
    if (tx.v !== undefined && uint256Quantity(tx.v) !== yParity) return null;
    const transaction: Eip1559Transaction = {
      chainId: ETH_MAINNET_CHAIN_ID,
      nonce,
      maxPriorityFeePerGas,
      maxFeePerGas,
      gasLimit,
      to: null,
      value: 0n,
      data: input,
    };
    const r = signatureScalar(tx.r);
    const s = signatureScalar(tx.s);
    const raw = encodeSignedTransaction(transaction, yParity, r, s);
    if (hexOf(keccak256(raw)) !== hash) return null;
    const sender = recoverDigestAddress(keccak256(unsignedTransaction(transaction)), yParity, r, s);
    if (!isAddress(sender) || ZERO_ADDR_RE.test(sender) || sender !== from) return null;
    return { sender, nonce: Number(nonce), intentHash: hexOf(keccak256(bytesOf(input))) };
  } catch {
    return null;
  }
}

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
      let existingWork = search.currentPaths?.find(work => work.target === height);
      if (!existingWork) {
        const legacy = search.paths?.find(path => path.target === height);
        // 仅当旧单游标锚定与本轮完全一致的 finalized 块头时平滑升级，防止跨 RPC 分裂采信未证锚点（P2-28）
        if (legacy && legacy.root === final.number && legacy.rootHash === final.hash) {
          existingWork = { target: height, anchor: final, ancestry: { ...legacy } };
        }
      }
      const cursor: CurrentFinalityCursor = { work: existingWork };
      proof = resolveCurrentFinalizedAncestor(rpc, height, final, cursor, ETH_HISTORY_STORAGE).finally(() => {
        const currentPaths = (search.currentPaths ?? []).filter(work => work.target !== height);
        if (cursor.work) currentPaths.push(cursor.work);
        search.currentPaths = currentPaths.length ? currentPaths.slice(-3) : undefined;
        const paths = (search.paths ?? []).filter(path => path.target !== height);
        const activeAncestry = cursor.work?.ancestry;
        if (activeAncestry) paths.push(activeAncestry);
        search.paths = paths.length ? paths.slice(-3) : undefined;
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
        gasUsed: null, effectiveGasPrice: null, replacementTxHash: tx.hash, detail: `同 nonce 的最终交易为 ${tx.hash}` };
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

/**
 * 广播已签名交易，严格区分确认发送（sent）、全部节点确定性未入池拒收（rejected）与存在不确定结果（unknown，P1 #1 / L213）。
 * 仅当所有已尝试节点均明确拒收且零超时/断连/5xx/错号时返回 rejected；
 * 任一节点结果不确定时返回 unknown（保留 txHash、nonce 与逐节点诊断），调用方必须按原哈希与 nonce 走链上权威对账。
 */
export async function broadcastSignedTransaction(
  rpc: RpcClient,
  signed: { raw: Hex; hash: string; nonce?: number },
): Promise<BroadcastSignedTxResult> {
  const expectedHash = signed.hash.toLowerCase();
  const nonce = typeof signed.nonce === 'number' && Number.isSafeInteger(signed.nonce) ? signed.nonce : null;
  const failoverClient = rpc as Partial<FailoverEthMainnetRpc>;
  if (typeof failoverClient.broadcastRawTransaction === 'function') {
    const res = await failoverClient.broadcastRawTransaction(signed.raw, expectedHash, 12_000);
    if (res.outcome === 'sent') {
      return { outcome: 'sent', hash: expectedHash, txHash: expectedHash, nonce, attempts: res.attempts };
    }
    if (res.outcome === 'rejected' && res.attempts.length > 0 && res.attempts.every(a => a.disposition === 'rejected')) {
      return {
        outcome: 'rejected',
        hash: expectedHash,
        txHash: expectedHash,
        nonce,
        reason: sanitizeExecError(res.error ?? '以太坊节点明确拒绝交易', 160),
        attempts: res.attempts,
      };
    }
    return {
      outcome: 'unknown',
      hash: expectedHash,
      txHash: expectedHash,
      nonce,
      reason: sanitizeExecError(res.error ?? '广播结果不确定，继续按原哈希与 nonce 核对', 160),
      hasUnknownOutcome: true,
      allDeterministicRejected: false,
      attempts: res.attempts,
    };
  }

  const startedAt = Date.now();
  try {
    const echoed = await rpc.request('eth_sendRawTransaction', [signed.raw], 12_000);
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (typeof echoed !== 'string' || !HASH_RE.test(echoed) || echoed.toLowerCase() !== expectedHash) {
      const msg = '节点回显的交易哈希不符，继续按原哈希核对';
      return {
        outcome: 'unknown',
        hash: expectedHash,
        txHash: expectedHash,
        nonce,
        reason: msg,
        hasUnknownOutcome: true,
        allDeterministicRejected: false,
        attempts: [{
          endpointLabel: 'rpc',
          disposition: 'unknown',
          txHash: typeof echoed === 'string' && HASH_RE.test(echoed) ? echoed.toLowerCase() : null,
          error: msg,
          rpcCode: null,
          latencyMs,
        }],
      };
    }
    return {
      outcome: 'sent',
      hash: expectedHash,
      txHash: expectedHash,
      nonce,
      attempts: [{
        endpointLabel: 'rpc',
        disposition: 'sent',
        txHash: expectedHash,
        error: null,
        rpcCode: null,
        latencyMs,
      }],
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (error instanceof FailoverBroadcastError) {
      if (error.allDeterministicRejected && !error.hasUnknownOutcome) {
        return {
          outcome: 'rejected',
          hash: expectedHash,
          txHash: expectedHash,
          nonce,
          reason: sanitizeExecError(error.message, 160),
          attempts: [...error.attempts],
        };
      }
      return {
        outcome: 'unknown',
        hash: expectedHash,
        txHash: expectedHash,
        nonce,
        reason: sanitizeExecError(error.message, 160),
        hasUnknownOutcome: true,
        allDeterministicRejected: false,
        attempts: [...error.attempts],
      };
    }
    const reason = sanitizeExecError(error, 160);
    if (isExplicitBroadcastRpcReject(error)) {
      return {
        outcome: 'rejected',
        hash: expectedHash,
        txHash: expectedHash,
        nonce,
        reason,
        attempts: [{
          endpointLabel: 'rpc',
          disposition: 'rejected',
          txHash: null,
          error: reason,
          rpcCode: error instanceof RpcError ? error.code : null,
          latencyMs,
        }],
      };
    }
    return {
      outcome: 'unknown',
      hash: expectedHash,
      txHash: expectedHash,
      nonce,
      reason,
      hasUnknownOutcome: true,
      allDeterministicRejected: false,
      attempts: [{
        endpointLabel: 'rpc',
        disposition: 'unknown',
        txHash: null,
        error: reason,
        rpcCode: error instanceof RpcError ? error.code : null,
        latencyMs,
      }],
    };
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
