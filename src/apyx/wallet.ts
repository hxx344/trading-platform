// Apyx 专用以太坊主网热钱包管理、余额/授权读取与受限 ERC-20 approve 交易发送（docs/apyx.md 第 6.3 节）。
// 强安全边界：
// 1) 热钱包私钥与可选自定义 RPC 存在数据目录 apyx-wallet.json（0o600 原子替换，启动与移除自动清理 .tmp）；
// 2) 与本平台全部 ASTER 账户/签名地址及 MEV 热钱包双向动态互斥；
// 3) 链上交易白名单硬锁：仅 chainId=1、value=0、to∈{USDC, apxUSD}、data=approve(GPv2VaultRelayer, boundedAmount)；
// 4) 任何返回值、报错、日志绝不带私钥或完整自定义 RPC URL。
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { addressOf, isAddress, lower, quantity, signTransaction, toQuantity, type Eip1559Transaction, type Hex } from '../mev/codec.ts';
import { createRpc, RpcError, unwrap, type FetchLike, type RpcClient } from '../mev/rpc.ts';
import { ABI_SELECTORS, decodeUint256, encodeAddress, encodeCall, encodeUint256 } from './abi.ts';
import {
  APYX_CONTRACTS,
  APYX_DECIMALS,
  APYX_WALLET_FILE,
  COW_CONTRACTS,
  DEFAULT_ETH_RPC_URLS,
  ETH_MAINNET_CHAIN_ID,
  validEthRpcUrl,
} from './contracts.ts';
import { encodeCowFilledAmountCall } from './cow-eip712.ts';

export type ApyxApproveToken = 'USDC' | 'apxUSD';

/** 有界授权硬上限：绝不自动签发 uint256.max 无限授权。 */
export const MAX_APPROVE_USDC_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.usdc);
export const MAX_APPROVE_APX_RAW = 1_000_000n * 10n ** BigInt(APYX_DECIMALS.apxUsd);
/** 单笔 approve 交易允许的最大 Gas 费用上限（0.02 ETH），防止主网 Gas 飙升烧钱。 */
export const MAX_APPROVE_FEE_WEI = 20_000_000_000_000_000n;
export const MAX_APPROVE_GAS_LIMIT = 120_000n;
export const DEFAULT_APPROVE_PRIORITY_FEE_WEI = 1_500_000_000n; // 1.5 gwei

export interface ApyxWalletFile {
  privateKey: string;
  rpcUrl?: string;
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
  blockNumber: number | null;
  blockHash: string | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
}

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/i;
const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const RELAYER_LOWER = lower(COW_CONTRACTS.vaultRelayer);
const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);

function validWalletObject(value: unknown): value is ApyxWalletFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.some(k => k !== 'privateKey' && k !== 'rpcUrl')) return false;
  if (typeof raw.privateKey !== 'string' || !PRIVATE_KEY_RE.test(raw.privateKey)) return false;
  try { addressOf(raw.privateKey); } catch { return false; }
  if (raw.rpcUrl !== undefined && !validEthRpcUrl(raw.rpcUrl)) return false;
  return true;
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

/** 仅返回脱敏后的 RPC 主机名（绝不泄露服务商路径密钥）。 */
export function walletRpcHost(rpcUrl: string | undefined): string {
  if (!rpcUrl) return '默认公共以太坊节点';
  try { return new URL(rpcUrl).hostname; } catch { return '自定义以太坊节点'; }
}

export function resolveWalletRpcUrl(wallet: ApyxWalletFile | null): string {
  if (wallet?.rpcUrl && validEthRpcUrl(wallet.rpcUrl)) return wallet.rpcUrl;
  const envUrl = process.env.APYX_ETH_RPC_URL?.trim();
  if (envUrl && validEthRpcUrl(envUrl)) return envUrl;
  return DEFAULT_ETH_RPC_URLS[0];
}

/** 校验页面录入热钱包表单，并强制拒绝与 ASTER / MEV 等其他模块钱包重复。 */
export function parseApyxWalletSetup(body: unknown, otherWallets: readonly string[]): { wallet: ApyxWalletFile; address: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ContractError(400, 'invalid_body', '请求体须为 JSON 对象');
  }
  const raw = body as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (k !== 'privateKey' && k !== 'rpcUrl') {
      throw new ContractError(400, 'unknown_field', '请求体包含不支持的字段');
    }
  }
  const keyInput = typeof raw.privateKey === 'string' ? raw.privateKey.trim() : '';
  const privateKey = /^[0-9a-fA-F]{64}$/.test(keyInput) ? `0x${keyInput}` : keyInput;
  if (!PRIVATE_KEY_RE.test(privateKey)) {
    throw new ContractError(400, 'invalid_key', '私钥格式无效：须为 64 位十六进制字符串（可带 0x 前缀）');
  }
  let address: string;
  try {
    address = lower(addressOf(privateKey));
  } catch {
    throw new ContractError(400, 'invalid_key', '私钥超出 secp256k1 有效范围');
  }
  if (otherWallets.some(addr => isAddress(addr) && lower(addr) === address)) {
    throw new ContractError(409, 'wallet_shared', '该热钱包地址已被本平台其他模块（ASTER 或 MEV）占用，Apyx 执行必须使用独立专用热钱包');
  }
  let rpcUrl: string | undefined;
  if (raw.rpcUrl !== undefined && raw.rpcUrl !== null && raw.rpcUrl !== '') {
    if (typeof raw.rpcUrl !== 'string' || !validEthRpcUrl(raw.rpcUrl.trim())) {
      throw new ContractError(400, 'invalid_rpc', '以太坊主网 RPC 地址须为 https://（本机或内网自建节点允许 http://），且不可含账号密码');
    }
    rpcUrl = raw.rpcUrl.trim();
  }
  return { wallet: { privateKey, ...(rpcUrl ? { rpcUrl } : {}) }, address };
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

/** 读取热钱包以太坊主网链上状态（强制校验 chainId === 1），单次 JSON-RPC batch 完成。 */
export async function readOnchainWalletState(
  rpc: RpcClient,
  address: string,
  now = Date.now,
): Promise<ApyxOnchainWalletState> {
  const owner = lower(address);
  const balCall = encodeCall(ABI_SELECTORS.balanceOf, [encodeAddress(owner)]);
  const allowCall = encodeCall(ABI_SELECTORS.allowance, [encodeAddress(owner), encodeAddress(RELAYER_LOWER)]);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getBalance', params: [owner, 'latest'] },
    { method: 'eth_getTransactionCount', params: [owner, 'latest'] },
    { method: 'eth_call', params: [{ to: USDC_LOWER, data: balCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: APX_LOWER, data: balCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: USDC_LOWER, data: allowCall }, 'latest'] },
    { method: 'eth_call', params: [{ to: APX_LOWER, data: allowCall }, 'latest'] },
  ]);
  const results = unwrap(replies);
  const chainId = parseHexQuantity(results[0], 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），已拒绝操作`);
  }
  const block = results[1] as { number?: unknown; timestamp?: unknown } | null;
  if (!block || typeof block !== 'object') throw new Error('eth_getBlockByNumber 返回空区块');
  const blockNumber = Number(parseHexQuantity(block.number, 'block.number'));
  const blockTimestamp = Number(parseHexQuantity(block.timestamp, 'block.timestamp')) * 1000;
  const ethWei = parseHexQuantity(results[2], 'eth_getBalance');
  const nonce = Number(parseHexQuantity(results[3], 'eth_getTransactionCount'));
  const usdcBalanceRaw = decodeUintHex(results[4], 'USDC.balanceOf');
  const apxBalanceRaw = decodeUintHex(results[5], 'apxUSD.balanceOf');
  const usdcAllowanceRaw = decodeUintHex(results[6], 'USDC.allowance');
  const apxAllowanceRaw = decodeUintHex(results[7], 'apxUSD.allowance');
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

/** 链上只读查询 GPv2Settlement.filledAmount(orderUid)，CoW API 不可用时的权威兜底。 */
export async function readOnchainCowFilledAmount(rpc: RpcClient, orderUid: string): Promise<bigint> {
  const data = encodeCowFilledAmountCall(orderUid);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_call', params: [{ to: SETTLEMENT_LOWER, data }, 'latest'] },
  ]);
  const results = unwrap(replies);
  const chainId = parseHexQuantity(results[0], 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，非以太坊主网`);
  }
  return decodeUintHex(results[1], 'GPv2Settlement.filledAmount');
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

  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [owner, 'latest'] },
    { method: 'eth_getBalance', params: [owner, 'latest'] },
    { method: 'eth_maxPriorityFeePerGas', params: [] },
    { method: 'eth_estimateGas', params: [{ from: owner, to: meta.address, value: '0x0', data }] },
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
  if (priorityFee > 10_000_000_000n) priorityFee = 10_000_000_000n; // 封顶 10 gwei priority fee

  const estGas = parseHexQuantity(r5.result, 'eth_estimateGas');
  const gasLimit = (estGas * 125n + 99n) / 100n;
  if (gasLimit > MAX_APPROVE_GAS_LIMIT) {
    throw new ContractError(409, 'gas_too_high', `授权交易估算 Gas（${gasLimit.toString()}）超出安全上限 ${MAX_APPROVE_GAS_LIMIT.toString()}`);
  }
  const maxFeePerGas = baseFee * 2n + priorityFee;
  const worstFeeWei = gasLimit * maxFeePerGas;
  if (worstFeeWei > MAX_APPROVE_FEE_WEI) {
    throw new ContractError(409, 'fee_too_high', `主网当前最坏授权 Gas 费超过 0.02 ETH 上限，请等 Gas 回落后再授权`);
  }
  if (ethWei < worstFeeWei) {
    throw new ContractError(409, 'low_eth_gas', '热钱包 ETH 余额不足以支付授权 Gas，请先转入少量 ETH');
  }

  const tx: Eip1559Transaction = {
    chainId: ETH_MAINNET_CHAIN_ID,
    nonce: BigInt(nonce),
    maxPriorityFeePerGas: priorityFee,
    maxFeePerGas,
    gasLimit,
    to: meta.address,
    value: 0n,
    data,
  };
  return {
    token,
    tokenAddress: meta.address,
    spender: RELAYER_LOWER,
    amountRaw: amountRaw.toString(),
    nonce,
    gasLimit: gasLimit.toString(),
    maxFeePerGas: maxFeePerGas.toString(),
    maxPriorityFeePerGas: priorityFee.toString(),
    worstFeeWei: worstFeeWei.toString(),
    tx,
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

const APPROVE_REPLACED_FALLBACK_AGE_MS = 180_000;

/** 核对单笔 approve 交易在规范链上的状态（遵守 L213：校验主网 chainId、规范块哈希，且仅 finalized 确认过 nonce 或超长龄期才判 replaced）。 */
export async function checkApproveReceipt(
  rpc: RpcClient,
  ownerAddress: string,
  txHash: string,
  nonce: number,
  options: { submittedAt?: number; now?: () => number } = {},
): Promise<ApproveReceiptStatus> {
  const owner = lower(ownerAddress);
  const replies = await rpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_getTransactionReceipt', params: [txHash.toLowerCase()] },
    { method: 'eth_getTransactionCount', params: [owner, 'latest'] },
    { method: 'eth_getTransactionCount', params: [owner, 'finalized'] },
  ]);
  const r0 = replies[0]!, r1 = replies[1]!, r2 = replies[2]!, r3 = replies[3]!;
  if (!r0.ok) throw r0.error;
  if (!r1.ok) throw r1.error;
  if (!r2.ok) throw r2.error;
  const chainId = parseHexQuantity(r0.result, 'eth_chainId');
  if (chainId !== ETH_MAINNET_CHAIN_ID) {
    throw new Error(`RPC 链编号为 ${chainId.toString()}，并非以太坊主网（1），拒绝采信回执`);
  }
  const latestNonce = Number(parseHexQuantity(r2.result, 'eth_getTransactionCount(latest)'));
  let finalizedNonce: number | null = null;
  if (r3.ok) {
    try {
      finalizedNonce = Number(parseHexQuantity(r3.result, 'eth_getTransactionCount(finalized)'));
    } catch {
      finalizedNonce = null;
    }
  }
  const receipt = r1.result as Record<string, unknown> | null;
  if (receipt && typeof receipt === 'object') {
    const rHash = String(receipt.transactionHash ?? '').toLowerCase();
    const rFrom = String(receipt.from ?? '').toLowerCase();
    const blockHex = typeof receipt.blockNumber === 'string' ? receipt.blockNumber : '';
    const blockHash = typeof receipt.blockHash === 'string' ? receipt.blockHash.toLowerCase() : '';
    if (rHash === txHash.toLowerCase() && rFrom === owner && /^0x[0-9a-f]+$/i.test(blockHex) && HASH_RE.test(blockHash)) {
      const canonicalBlock = await rpc.request('eth_getBlockByNumber', [blockHex, false]) as { hash?: unknown } | null;
      if (canonicalBlock && typeof canonicalBlock === 'object' && String(canonicalBlock.hash ?? '').toLowerCase() === blockHash) {
        const blockNumber = Number(parseHexQuantity(blockHex, 'receipt.blockNumber'));
        const gasUsed = typeof receipt.gasUsed === 'string' ? parseHexQuantity(receipt.gasUsed, 'gasUsed').toString() : null;
        const effectiveGasPrice = typeof receipt.effectiveGasPrice === 'string' ? parseHexQuantity(receipt.effectiveGasPrice, 'effectiveGasPrice').toString() : null;
        if (receipt.status === '0x1') {
          return { state: 'confirmed', blockNumber, blockHash, gasUsed, effectiveGasPrice };
        }
        if (receipt.status === '0x0') {
          return { state: 'reverted', blockNumber, blockHash, gasUsed, effectiveGasPrice };
        }
      }
    }
  }
  if (finalizedNonce !== null && finalizedNonce > nonce) {
    return { state: 'replaced', blockNumber: null, blockHash: null, gasUsed: null, effectiveGasPrice: null };
  }
  if (finalizedNonce === null && latestNonce > nonce && options.submittedAt !== undefined) {
    const nowFn = options.now ?? Date.now;
    if (nowFn() - options.submittedAt >= APPROVE_REPLACED_FALLBACK_AGE_MS) {
      return { state: 'replaced', blockNumber: null, blockHash: null, gasUsed: null, effectiveGasPrice: null };
    }
  }
  return { state: 'pending', blockNumber: null, blockHash: null, gasUsed: null, effectiveGasPrice: null };
}

/** 广播已签名交易，区分节点明确拒收与网络不确定错误。 */
export async function broadcastSignedTransaction(rpc: RpcClient, rawTx: Hex): Promise<{ outcome: 'sent'; hash: string } | { outcome: 'rejected'; reason: string }> {
  try {
    const hash = await rpc.request('eth_sendRawTransaction', [rawTx], 12_000);
    if (typeof hash !== 'string' || !HASH_RE.test(hash)) {
      throw new Error('eth_sendRawTransaction 返回了非哈希结果');
    }
    return { outcome: 'sent', hash: hash.toLowerCase() };
  } catch (error) {
    if (error instanceof RpcError) {
      const explicit = error.code === -32601 || error.code === -32602
        || /^(?:insufficient funds|intrinsic gas too low|invalid sender|nonce too low|max fee per gas less than block base fee)\b/i.test(error.message);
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
