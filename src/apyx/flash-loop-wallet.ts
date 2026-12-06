// Apyx apyUSD 单块原子循环贷通用无特征 MorphoLoopVault 钱包管理、同块隐私状态核验、白名单交易签名与冷钱包 Owner Calldata 构造器（R3）。
// 强安全边界：
// 1) 仅支持私有仓部署的通用无特征 MorphoLoopVault 冷热分权模式（严禁公开字节码部署向导与裸 EOA 循环贷）；
//    私钥与绑定指纹落在 apyx-flash-loop-wallet.json（0o600 原子写盘 + fsync + 清理 .tmp）；
// 2) 与平台全部其他热钱包（ASTER / MEV / Apyx CoW）双向互斥，且严格隔离 owner != operator != vault；
// 3) Operator 交易白名单硬锁：仅允许 chainId=1、value=0、to=vaultAddress、代码指纹匹配 expectedCodeHash
//    且方法属于 {executeFlashLoop, executeDeLoop, emergencyPause}，严禁服务器签发提币、改参、路由白名单或 owner 专属方法；
// 4) 所有对 MorphoLoopVault 的只读视图均以 { from: operator } 隐私调用，绝不经 Multicall3 匿名调用；
// 5) 所有返回值、报错与日志绝不泄露私钥或完整自定义 RPC / WS URL。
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
  type Eip1559Transaction,
  type Hex,
} from '../mev/codec.ts';
import { unwrap, type RpcClient } from '../mev/rpc.ts';
import {
  ABI_SELECTORS,
  decodeAggregate3,
  decodeInt256,
  decodeUint256,
  encodeAddress,
  encodeAggregate3,
  encodeCall,
  encodeUint256,
  type Multicall3Call,
} from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  validEthRpcUrl,
} from './contracts.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  computeMorphoMarketId,
  computeRuntimeCodeHash,
  decodeBoolResult,
  decodeFlashLoopPositionState,
  decodeFlashLoopVaultState,
  encodeAcceptOwnershipCall,
  encodeCancelOwnershipTransferCall,
  encodeEmergencyPauseCall,
  encodeExecuteDeLoopCall,
  encodeExecuteFlashLoopCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeOwnerDeLoopCall,
  encodeOwnerRepayCall,
  encodeOwnerWithdrawCollateralCall,
  encodePauseCall,
  encodeRescueErc20Call,
  encodeSetGuardConfigCall,
  encodeSetMarketCall,
  encodeSetOperatorCall,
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
} from './flash-loop-codec.ts';
import {
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_WALLET_FILE,
  MORPHO_APY_USDC_LLTV_18,
  sanitizeFlashLoopError,
  validWsRpcUrl,
} from './flash-loop-types.ts';
import {
  formatRawUnits,
  parseDecimalToRaw,
} from './wallet.ts';

/** Operator 交易白名单硬上限：循环贷开平仓 <= 2.2M Gas / 0.15 ETH；应急暂停 <= 150k Gas / 0.02 ETH。 */
export const MAX_FLASH_LOOP_EXEC_GAS_LIMIT = 2_200_000n;
export const MAX_FLASH_LOOP_EXEC_FEE_WEI = 150_000_000_000_000_000n;
export const MAX_FLASH_LOOP_PAUSE_GAS_LIMIT = 150_000n;
export const MAX_FLASH_LOOP_PAUSE_FEE_WEI = 20_000_000_000_000_000n;
export const DEFAULT_FLASH_LOOP_PRIORITY_FEE_WEI = 2_000_000_000n; // 2 gwei

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDR_RE = /^0x0{40}$/i;
const UINT256_MAX = (1n << 256n) - 1n;
const MAX_DEPOSIT_USDC_RAW = 10_000_000n * 1_000_000n;

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const MORPHO_BLUE_LOWER = lower(APYX_CONTRACTS.morphoBlue);
const MULTICALL3_LOWER = lower(APYX_CONTRACTS.multicall3);
const CR_ORACLE_LOWER = lower(APYX_CONTRACTS.crOracle);
const PARASWAP_V62_LOWER = lower(FLASH_LOOP_CONTRACTS.paraswapV62);
const PENDLE_V4_LOWER = lower(FLASH_LOOP_CONTRACTS.pendleV4);
const APYX_MARKET_ID_LOWER = lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId);
const ONE_WAD_CALL = encodeCall(ABI_SELECTORS.convertToAssets, [encodeUint256(10n ** 18n)]);

export interface SerializedFlashLoopGuardConfig {
  maxBuyPrice: string;
  minSellPrice: string;
  maxLtvBps: number;
  maxTotalDebt: string;
  maxEquityPerTx: string;
  maxEquityTopUpPerTx: string;
  allowOperatorDeLoop: boolean;
}

/** 正式运行钱包文件（apyx-flash-loop-wallet.json，0o600，通用无特征 MorphoLoopVault 冷热分权绑定）。 */
export interface FlashLoopWalletFile {
  operatorPrivateKey: string;
  vaultAddress: string;
  expectedOwner: string;
  expectedCodeHash: string;
  marketId: string;
  /** 独立 Flashbots/Builder 签名身份私钥（与交易签名热钱包分离，自动生成持久化）。 */
  flashbotsIdentityKey?: string;
  rpcUrl?: string;
  wsRpcUrl?: string;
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
  operatorMatches: boolean;
  ownerSeparationOk: boolean;
  paraswapAllowed: boolean | null;
  pendleAllowed: boolean | null;
  vaultEthWei: string | null;
  apxBalance: string | null;
  vaultRate18: string | null;
  cappedCr1e8: string | null;
  cappedCrUpdatedAtMs: number | null;
  vaultState: FlashLoopVaultOnchainState | null;
  positionState: FlashLoopPositionOnchainState | null;
  checkedAt: number;
  error: string | null;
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

export function flashLoopExpectedOwner(wallet: Pick<FlashLoopWalletFile, 'expectedOwner'>): string {
  return lower(wallet.expectedOwner);
}

export function flashLoopExpectedCodeHash(wallet: Pick<FlashLoopWalletFile, 'expectedCodeHash'>): string {
  return wallet.expectedCodeHash.toLowerCase();
}

export function flashLoopMarketId(wallet: Pick<FlashLoopWalletFile, 'marketId'>): string {
  return wallet.marketId.toLowerCase();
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
  'maxBuyPrice',
  'maxBuyPriceRaw',
  'minSellPrice',
  'minSellPriceRaw',
  'maxLtvBps',
  'maxTotalDebt',
  'maxTotalDebtRaw',
  'maxEquityPerTx',
  'maxEquityPerTxRaw',
  'maxEquityTopUpPerTx',
  'maxEquityTopUpPerTxRaw',
  'allowOperatorDeLoop',
]);

export function parseFlashLoopGuardConfigInput(
  rawCfg: unknown,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
): FlashLoopGuardConfig {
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

  const pickAlias = (rawKey: string, plainKey: string): unknown => {
    const hasRaw = obj[rawKey] !== undefined;
    const hasPlain = obj[plainKey] !== undefined;
    if (hasRaw && hasPlain) {
      throw new ContractError(400, 'invalid_guard_config', `guardConfig 不能同时传入 ${plainKey} 与 ${rawKey}`);
    }
    return hasRaw ? obj[rawKey] : obj[plainKey];
  };

  const D = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  try {
    return validateFlashLoopGuardConfig({
      maxBuyPrice: uBig(pickAlias('maxBuyPriceRaw', 'maxBuyPrice'), D.maxBuyPrice, 'maxBuyPrice'),
      minSellPrice: uBig(pickAlias('minSellPriceRaw', 'minSellPrice'), D.minSellPrice, 'minSellPrice'),
      maxLtvBps: uInt(obj.maxLtvBps, D.maxLtvBps, 'maxLtvBps'),
      maxTotalDebt: uBig(pickAlias('maxTotalDebtRaw', 'maxTotalDebt'), D.maxTotalDebt, 'maxTotalDebt'),
      maxEquityPerTx: uBig(pickAlias('maxEquityPerTxRaw', 'maxEquityPerTx'), D.maxEquityPerTx, 'maxEquityPerTx'),
      maxEquityTopUpPerTx: uBig(pickAlias('maxEquityTopUpPerTxRaw', 'maxEquityTopUpPerTx'), D.maxEquityTopUpPerTx, 'maxEquityTopUpPerTx'),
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
    maxLtvBps: valid.maxLtvBps,
    maxTotalDebt: valid.maxTotalDebt.toString(),
    maxEquityPerTx: valid.maxEquityPerTx.toString(),
    maxEquityTopUpPerTx: valid.maxEquityTopUpPerTx.toString(),
    allowOperatorDeLoop: valid.allowOperatorDeLoop,
  };
}

export function deserializeFlashLoopGuardConfig(
  raw: SerializedFlashLoopGuardConfig,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
): FlashLoopGuardConfig {
  return parseFlashLoopGuardConfigInput(raw, marketLltv);
}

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
    'wsRpcUrl',
  ]);
  if (Object.keys(raw).some(k => !allowed.has(k))) return false;
  if (typeof raw.operatorPrivateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.operatorPrivateKey)) return false;
  if (!isNonZeroAddress(raw.vaultAddress)) return false;
  if (!isNonZeroAddress(raw.expectedOwner)) return false;
  if (!isValidExpectedCodeHash(raw.expectedCodeHash)) return false;
  if (typeof raw.marketId !== 'string' || !BYTES32_RE.test(raw.marketId) || raw.marketId.toLowerCase() !== APYX_MARKET_ID_LOWER) {
    return false;
  }
  let opAddr: string;
  try { opAddr = lower(addressOf(raw.operatorPrivateKey)); } catch { return false; }
  const vaultAddr = lower(raw.vaultAddress);
  const ownerAddr = lower(raw.expectedOwner);
  if (opAddr === vaultAddr || ownerAddr === opAddr || ownerAddr === vaultAddr) return false;
  if (raw.flashbotsIdentityKey !== undefined) {
    if (typeof raw.flashbotsIdentityKey !== 'string' || !PRIVATE_KEY_RE.test(raw.flashbotsIdentityKey)) return false;
    try { addressOf(raw.flashbotsIdentityKey); } catch { return false; }
  }
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  if (raw.wsRpcUrl !== undefined && !validWsRpcUrl(raw.wsRpcUrl)) return false;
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
  identityAddress: string;
}

/** 校验并规范化已部署 MorphoLoopVault 的绑定输入，强制 expectedOwner / expectedCodeHash / marketId 与冷热互斥。 */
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
    'wsRpcUrl',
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
  if (!BYTES32_RE.test(rawMarketId) || rawMarketId !== APYX_MARKET_ID_LOWER) {
    throw new ContractError(400, 'invalid_market_id', `marketId 与当前 apyUSD / USDC Morpho 市场（${APYX_MARKET_ID_LOWER}）不一致`);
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
    expectedOwner,
    expectedCodeHash: rawCodeHash,
    marketId: rawMarketId,
    flashbotsIdentityKey,
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(wsRpcUrl ? { wsRpcUrl } : {}),
  };
  return {
    wallet,
    operatorAddress,
    vaultAddress,
    expectedOwner,
    expectedCodeHash: rawCodeHash,
    marketId: rawMarketId,
    identityAddress: lower(addressOf(flashbotsIdentityKey)),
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

/**
 * 两批同块锁定 JSON-RPC 读取 MorphoLoopVault 字节码指纹、隐私状态视图、白名单路由及公开同块参考数据：
 * - Batch 1：eth_chainId + eth_getBlockByNumber('latest', false) 锁住主网块高 blockTag；
 * - Batch 2（全部带 blockTag）：eth_getTransactionCount(operator)、eth_getCode(vault)、
 *   { from: operator } getState()、{ from: operator } getPositionState()、
 *   { from: operator } isRouterAllowed(ParaSwap)、{ from: operator } isRouterAllowed(Pendle)、
 *   公开 Multicall3（operator/vault ETH、vault apxUSD、apyUSD.convertToAssets(1e18)、CR Oracle latestRoundData）。
 * 注：MorphoLoopVault 全部只读视图启用了 onlyOwnerOrOperator 隐私门禁，绝不能放入 Multicall3。
 */
export async function readFlashLoopOnchainState(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
  expectedMarketId: string = APYX_MARKET_ID_LOWER,
  now = Date.now,
): Promise<FlashLoopOnchainStatus> {
  const vault = lower(vaultAddress);
  const operator = lower(operatorAddress);
  const expectedHashNorm = expectedCodeHash.toLowerCase();
  const expectedMarketNorm = expectedMarketId.toLowerCase();

  // Batch 1：校验主网并锁定同一块高
  const headReplies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
  ]);
  const head = unwrap(headReplies);
  const chainId = parseHexQuantity(head[0], 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
  }
  const block = head[1] as { number?: unknown; timestamp?: unknown; baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const blockTimestamp = Number(parseHexQuantity(block.timestamp, 'block.timestamp')) * 1000;
  const baseFeePerGas = block.baseFeePerGas !== undefined ? parseHexQuantity(block.baseFeePerGas, 'baseFeePerGas') : 0n;
  const blockTag = `0x${BigInt(blockNumber).toString(16)}`;

  // Batch 2：同块读取 Operator nonce、代码指纹、隐私视图与公开 Multicall3
  const mcCalls: Multicall3Call[] = [
    { target: MULTICALL3_LOWER, allowFailure: false, callData: encodeCall(ABI_SELECTORS.getEthBalance, [encodeAddress(operator)]) },
    { target: MULTICALL3_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.getEthBalance, [encodeAddress(vault)]) },
    { target: APX_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(vault)]) },
    { target: APY_LOWER, allowFailure: true, callData: ONE_WAD_CALL },
    { target: CR_ORACLE_LOWER, allowFailure: true, callData: encodeCall(ABI_SELECTORS.latestRoundData) },
  ];

  const replies = await rpc.batch([
    { method: 'eth_getTransactionCount', params: [operator, blockTag] },
    { method: 'eth_getCode', params: [vault, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeGetStateCall() }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeGetPositionStateCall() }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(PARASWAP_V62_LOWER) }, blockTag] },
    { method: 'eth_call', params: [{ from: operator, to: vault, data: encodeIsRouterAllowedCall(PENDLE_V4_LOWER) }, blockTag] },
    { method: 'eth_call', params: [{ to: MULTICALL3_LOWER, data: encodeAggregate3(mcCalls) }, blockTag] },
  ]);

  const nonceReply = replies[0]!;
  const codeReply = replies[1]!;
  const stateReply = replies[2]!;
  const posReply = replies[3]!;
  const paraswapReply = replies[4]!;
  const pendleReply = replies[5]!;
  const mcReply = replies[6]!;

  if (!nonceReply.ok) throw nonceReply.error;
  const operatorNonce = Number(parseHexQuantity(nonceReply.result, 'operator.eth_getTransactionCount'));

  let operatorEthWei = 0n;
  let vaultEthWei: string | null = null;
  let apxBalance: string | null = null;
  let vaultRate18: string | null = null;
  let cappedCr1e8: string | null = null;
  let cappedCrUpdatedAtMs: number | null = null;

  if (!mcReply.ok || typeof mcReply.result !== 'string' || mcReply.result.length <= 2) {
    throw mcReply.ok ? new Error('Multicall3 返回为空') : mcReply.error;
  }
  const mc = decodeAggregate3(mcReply.result);
  if (mc.length !== mcCalls.length || !mc[0]!.success || mc[0]!.returnData.length < 66) {
    throw new Error('Multicall3 读取 Operator ETH 余额失败');
  }
  operatorEthWei = decodeUint256(mc[0]!.returnData, 0);
  if (mc[1]!.success && mc[1]!.returnData.length >= 66) {
    try { vaultEthWei = decodeUint256(mc[1]!.returnData, 0).toString(); } catch { vaultEthWei = null; }
  }
  if (mc[2]!.success && mc[2]!.returnData.length >= 66) {
    try { apxBalance = decodeUint256(mc[2]!.returnData, 0).toString(); } catch { apxBalance = null; }
  }
  if (mc[3]!.success && mc[3]!.returnData.length >= 66) {
    try { vaultRate18 = decodeUint256(mc[3]!.returnData, 0).toString(); } catch { vaultRate18 = null; }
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

  let paraswapAllowed: boolean | null = null;
  if (paraswapReply.ok && typeof paraswapReply.result === 'string' && paraswapReply.result.length > 2) {
    try {
      paraswapAllowed = decodeBoolResult(paraswapReply.result);
    } catch (err) {
      paraswapAllowed = null;
      if (!vaultError && !stateReadUnauthorized && codeVerified) {
        vaultError = `解码 ParaSwap 白名单状态失败：${sanitizeFlashLoopError(err)}`;
      }
    }
  } else if (!vaultError && !stateReadUnauthorized && codeVerified) {
    vaultError = paraswapReply.ok
      ? 'isRouterAllowed(ParaSwap) 返回为空'
      : `读取 ParaSwap 白名单状态失败：${sanitizeFlashLoopError(paraswapReply.error.message)}`;
  }

  let pendleAllowed: boolean | null = null;
  if (pendleReply.ok && typeof pendleReply.result === 'string' && pendleReply.result.length > 2) {
    try {
      pendleAllowed = decodeBoolResult(pendleReply.result);
    } catch (err) {
      pendleAllowed = null;
      if (!vaultError && !stateReadUnauthorized && codeVerified) {
        vaultError = `解码 Pendle 白名单状态失败：${sanitizeFlashLoopError(err)}`;
      }
    }
  } else if (!vaultError && !stateReadUnauthorized && codeVerified) {
    vaultError = pendleReply.ok
      ? 'isRouterAllowed(Pendle) 返回为空'
      : `读取 Pendle 白名单状态失败：${sanitizeFlashLoopError(pendleReply.error.message)}`;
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
  const marketMatches = Boolean(
    vaultState
    && lower(vaultState.morpho) === MORPHO_BLUE_LOWER
    && vaultState.marketId.toLowerCase() === expectedMarketNorm
    && vaultState.marketId.toLowerCase() === APYX_MARKET_ID_LOWER
    && lower(vaultState.loanToken) === USDC_LOWER
    && lower(vaultState.collateralToken) === APY_LOWER
    && vaultState.loanDecimals === APYX_DECIMALS.usdc
    && vaultState.collateralDecimals === APYX_DECIMALS.apyUsd
    && vaultState.lltv === MORPHO_APY_USDC_LLTV_18,
  );
  if (codeVerified && vaultState && !marketMatches && !vaultError) {
    vaultError = '循环贷金库链上 Morpho 市场参数（morpho / marketId / loanToken / collateralToken / lltv）与 apyUSD/USDC 预期不一致';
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
    operatorMatches,
    ownerSeparationOk,
    paraswapAllowed,
    pendleAllowed,
    vaultEthWei,
    apxBalance,
    vaultRate18,
    cappedCr1e8,
    cappedCrUpdatedAtMs,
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
 * 1) 强制同批校对主网 chainId === 1、keccak256(eth_getCode(vault)) === expectedCodeHash 且 operator != vault；
 * 2) 默认先做 eth_call 预模拟（simulate !== false），提前截断会 revert 的单块循环贷；
 * 3) 按配置 maxGasGwei / priorityFeeGwei 与硬顶约束 EIP-1559 费用并校验 ETH 余额。
 */
export async function planFlashLoopOperatorTx(
  rpc: RpcClient,
  vaultAddress: string,
  operatorAddress: string,
  expectedCodeHash: string,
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
  const expectedHashNorm = expectedCodeHash.trim().toLowerCase();
  if (!isValidExpectedCodeHash(expectedHashNorm)) {
    throw new ContractError(400, 'invalid_code_hash', '金库 expectedCodeHash 无效，已拒签');
  }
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
    { method: 'eth_getCode', params: [vault, 'latest'] as unknown[] },
    { method: 'eth_estimateGas', params: [{ from: operator, to: vault, value: '0x0', data: built.data }] as unknown[] },
    ...(simulate ? [{ method: 'eth_call', params: [{ from: operator, to: vault, value: '0x0', data: built.data }, 'latest'] as unknown[] }] : []),
  ];

  const replies = await rpc.batch(calls);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!, r4 = replies[4]!, r5 = replies[5]!, r6 = replies[6]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  if (!r3.ok) throw r3.error;
  if (!r5.ok) throw r5.error;
  if (typeof r5.result !== 'string' || r5.result.length <= 2 || !/^0x([0-9a-fA-F]{2})+$/.test(r5.result)) {
    throw new ContractError(409, 'vault_code_missing', '签名前核验失败：金库地址未检测到已部署合约代码');
  }
  if (computeRuntimeCodeHash(r5.result) !== expectedHashNorm) {
    throw new ContractError(409, 'vault_code_mismatch', '签名前核验失败：金库链上合约代码指纹与 expectedCodeHash 不一致，已拒签');
  }
  if (simulate && replies[7] && !replies[7].ok) {
    throw new ContractError(409, 'simulation_reverted', `链上预模拟回滚：${sanitizeFlashLoopError(replies[7].error.message)}`);
  }
  if (!r6.ok) {
    throw new ContractError(409, 'estimate_gas_failed', `Gas 估算失败：${sanitizeFlashLoopError(r6.error.message)}`);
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

  const estGas = parseHexQuantity(r6.result, 'eth_estimateGas');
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
    throw new Error('白名单拦截：目标合约必须严格等于绑定的 MorphoLoopVault');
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

/**
 * 纯只读构造供冷钱包 Owner / Safe 多签执行的 MorphoLoopVault 应急逃生、资金进出与治理 calldata（绝不碰私钥或广播）。
 */
export function buildFlashLoopOwnerCalldata(
  body: unknown,
  context: { vaultAddress?: string | null; operatorAddress?: string | null; marketLltv?: bigint } = {},
): FlashLoopOwnerCalldataReply {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  const action = typeof raw.action === 'string' ? raw.action.trim() : '';
  if (!action) throw new ContractError(400, 'invalid_action', '缺少 action 字段');

  const warnings: string[] = [];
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

  if (action === 'setGuardConfig') {
    if (raw.guardConfig === undefined || raw.guardConfig === null) {
      throw new ContractError(400, 'invalid_guard_config', 'setGuardConfig 必须显式提供 guardConfig 对象');
    }
    const lltv = context.marketLltv ?? MORPHO_APY_USDC_LLTV_18;
    const cfg = parseFlashLoopGuardConfigInput(raw.guardConfig, lltv);
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetGuardConfigCall(cfg, lltv),
      method: 'setGuardConfig((uint256,uint256,uint16,uint256,uint256,uint256,bool))',
      description: `更新金库静态护栏（买价 ≤ ${formatRawUnits(cfg.maxBuyPrice, 8, 4)}，卖价 ≥ ${formatRawUnits(cfg.minSellPrice, 8, 4)}，LTV ≤ ${(cfg.maxLtvBps / 100).toFixed(2)}%，总债 ≤ ${formatRawUnits(cfg.maxTotalDebt, 6, 2)} USDC）`,
      warnings,
    };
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
    const guard = parseFlashLoopGuardConfigInput(raw.guardConfig, mp.lltv);
    const nextId = computeMorphoMarketId(mp);
    warnings.push('setMarket 仅在金库 Morpho 仓位完全归零（collateral=0 且 borrowShares=0）时允许执行');
    return {
      action,
      to: vault,
      value: '0',
      data: encodeSetMarketCall(mp, guard),
      method: 'setMarket((address,address,address,address,uint256),(uint256,uint256,uint16,uint256,uint256,uint256,bool))',
      description: `切换金库 Morpho 市场至 ${nextId.slice(0, 12)}…（LLTV=${(Number(mp.lltv) / 1e16).toFixed(2)}%）并同步更新 7 项护栏`,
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
    const withdrawCollateral = parseRawUintInput(raw.withdrawCollateral ?? raw.withdrawCollateralApy, 'withdrawCollateral', false);
    const minLoanOut = parseRawUintInput(raw.minLoanOut ?? raw.minUsdcOut, 'minLoanOut', true);
    const deadlineBlock = parseRawUintInput(raw.deadlineBlock, 'deadlineBlock', false);
    const router = requireAddr(raw.router, 'router');
    if (router === vault) throw new ContractError(400, 'wallet_confusion', 'router 不能等于金库地址');
    const routerData = typeof raw.routerData === 'string' ? raw.routerData.trim() : '';
    if (!/^0x[0-9a-fA-F]{8,}$/.test(routerData) || routerData.length % 2 !== 0) {
      throw new ContractError(400, 'invalid_router_data', 'ownerDeLoop 须提供合法的十六进制白名单路由器 calldata（至少 4 字节）');
    }
    warnings.push('ownerDeLoop 将绕过 paused 与最低卖价护栏，仅守 minLoanOut 与路由器白名单，请核对滑点与截止块高');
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
        description: `冷钱包应急单块平仓解杠杆（撤押 ${formatRawUnits(withdrawCollateral, 18, 4)} apyUSD，经 ${router.slice(0, 10)}… 最低收回 ${formatRawUnits(minLoanOut, 6, 2)} USDC）`,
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
      description: `从 Morpho 提取 ${formatRawUnits(assets, 18, 4)} apyUSD 抵押品至 ${to}（如需协议解锁，提到冷钱包后自行与 Apyx 交互）`,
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

export { APYX_MORPHO_MARKET_PARAMS };
