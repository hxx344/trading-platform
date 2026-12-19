// 页面启用与独立 Builder 身份密钥管理（docs/mev.md）：
// - 本机托管模式下热钱包私钥存在数据目录 mev-wallet.json（0600 原子替换）；
// - 独立零余额 Flashbots Builder 身份私钥存在 mev-builder-id.json（0600 原子替换，绝不复用交易热钱包私钥）；
// - 部署交易使用纯以太坊 L1 EIP-1559 估费（无 OP Stack GasPriceOracle）。
import { closeSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { keccak256 } from '../aster/eip712.ts';
import { UUID } from '../contracts.ts';
import { addressOf, bytesOf, hexOf, isAddress, lower, minimalBytes, quantity, rlpEncode, signTransaction, type Eip1559Transaction } from './codec.ts';
import { deploymentData } from './deploy-data.ts';
import { MevError } from './engine.ts';
import type { RpcClient } from './rpc.ts';
import { validRpcUrl } from '../service/mev-config.ts';

export const WALLET_FILE = 'mev-wallet.json';
export const BUILDER_ID_FILE = 'mev-builder-id.json';
/** 没填节点地址时的以太坊主网公共只读节点（有限速，仅够启用与观察；实盘请换自建 Reth 节点或专用主网 RPC）。 */
export const DEFAULT_RPC_URL = 'https://ethereum-rpc.publicnode.com';
export const REDEPLOY_AFTER_MS = 5 * 60_000;
const DEPLOY_MIN_TIP_WEI = 1_000_000_000n; // 1 gwei

interface DeployTransaction { nonce: number; hash: string; maxFeePerGas: string; maxPriorityFeePerGas: string; at: number; requestId?: string }
export interface PendingDeploy extends DeployTransaction { previous?: DeployTransaction }
export interface DeploymentSendEvidence { requestId: string; hash: string; sendStatus: 'acknowledged' | 'rejected' }
export interface DeploymentCheck {
  nonce: number;
  owner: string;
  contractStatus: 'ready' | 'nonce-spent';
  outcomes: Record<string, 'mined-success' | 'mined-reverted'>;
}
export interface MevWallet {
  privateKey: string;
  owner: string;
  rpcUrl?: string;
  wsUrl?: string;
  ipcPath?: string;
  executor?: string;
  deploy?: PendingDeploy;
  stagedDeploy?: PendingDeploy;
  deploymentChecks?: DeploymentCheck[];
  deploymentSend?: DeploymentSendEvidence;
}

const validTransaction = (value: unknown): boolean => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const tx = value as Record<string, unknown>;
  return Number.isSafeInteger(tx.nonce) && (tx.nonce as number) >= 0
    && typeof tx.hash === 'string' && /^0x[0-9a-f]{64}$/i.test(tx.hash)
    && typeof tx.maxFeePerGas === 'string' && /^\d+$/.test(tx.maxFeePerGas)
    && typeof tx.maxPriorityFeePerGas === 'string' && /^\d+$/.test(tx.maxPriorityFeePerGas)
    && typeof tx.at === 'number' && Number.isFinite(tx.at)
    && (tx.requestId === undefined || (typeof tx.requestId === 'string' && UUID.test(tx.requestId)));
};
export const validPendingDeploy = (value: unknown): value is PendingDeploy => {
  if (!validTransaction(value)) return false;
  const { previous, nonce } = value as PendingDeploy;
  return previous === undefined || (validTransaction(previous) && previous.nonce === nonce);
};
export const validDeploymentSend = (value: unknown): value is DeploymentSendEvidence => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const evidence = value as Record<string, unknown>;
  return typeof evidence.requestId === 'string' && UUID.test(evidence.requestId)
    && typeof evidence.hash === 'string' && /^0x[0-9a-f]{64}$/i.test(evidence.hash)
    && (evidence.sendStatus === 'acknowledged' || evidence.sendStatus === 'rejected');
};
export const validDeploymentCheck = (value: unknown): value is DeploymentCheck => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const check = value as Record<string, unknown>;
  return Number.isSafeInteger(check.nonce) && (check.nonce as number) >= 0 && isAddress(check.owner)
    && ['ready', 'nonce-spent'].includes(String(check.contractStatus))
    && !!check.outcomes && typeof check.outcomes === 'object' && !Array.isArray(check.outcomes)
    && Object.entries(check.outcomes).every(([hash, outcome]) => /^0x[0-9a-f]{64}$/i.test(hash) && (outcome === 'mined-success' || outcome === 'mined-reverted'));
};

const validWallet = (value: unknown): value is MevWallet => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return typeof raw.privateKey === 'string' && /^0x[0-9a-fA-F]{64}$/.test(raw.privateKey) && isAddress(raw.owner)
    && (raw.rpcUrl === undefined || validRpcUrl(raw.rpcUrl)) && (raw.executor === undefined || isAddress(raw.executor))
    && (raw.deploy === undefined || validPendingDeploy(raw.deploy))
    && (raw.stagedDeploy === undefined || validPendingDeploy(raw.stagedDeploy))
    && (raw.deploymentSend === undefined || validDeploymentSend(raw.deploymentSend))
    && (raw.deploymentChecks === undefined || (Array.isArray(raw.deploymentChecks) && raw.deploymentChecks.every(validDeploymentCheck)));
};

export function readWallet(dir: string): MevWallet | null {
  let text: string;
  try { text = readFileSync(join(dir, WALLET_FILE), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`读不到 ${WALLET_FILE}`);
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${WALLET_FILE} 不是有效的 JSON`); }
  if (!validWallet(value)) throw new Error(`${WALLET_FILE} 的内容无效`);
  return value;
}

export function cleanWalletTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if ((name.startsWith(`${WALLET_FILE}.`) || name.startsWith(`${BUILDER_ID_FILE}.`)) && name.endsWith('.tmp')) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function writeSecretAtomic(file: string, content: string): void {
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const handle = openSync(temp, 'wx', 0o600);
    try { writeSync(handle, content); fsyncSync(handle); } finally { closeSync(handle); }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`写不了密钥文件：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
}

export function writeWallet(dir: string, wallet: MevWallet): void {
  writeSecretAtomic(join(dir, WALLET_FILE), `${JSON.stringify(wallet)}\n`);
}

export function removeWallet(dir: string): void { rmSync(join(dir, WALLET_FILE), { force: true }); cleanWalletTemps(dir); }

/** 读取或原子生成独立零余额 Flashbots Builder 身份私钥（严禁与 operator 热钱包相同）。 */
export function ensureBuilderIdentityKey(dir: string, operatorAddress?: string): string {
  const file = join(dir, BUILDER_ID_FILE);
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { privateKey?: unknown };
    if (typeof parsed?.privateKey === 'string' && /^0x[0-9a-fA-F]{64}$/.test(parsed.privateKey)) {
      const addr = addressOf(parsed.privateKey);
      if (!operatorAddress || addr !== lower(operatorAddress)) return parsed.privateKey;
    }
  } catch { /* 生成新身份密钥 */ }
  for (let i = 0; i < 8; i++) {
    const candidate = '0x' + randomBytes(32).toString('hex');
    try {
      const addr = addressOf(candidate);
      if (!operatorAddress || addr !== lower(operatorAddress)) {
        try { writeSecretAtomic(file, `${JSON.stringify({ privateKey: candidate })}\n`); } catch { /* 只读或临时目录退回内存密钥 */ }
        return candidate;
      }
    } catch { /* 重试 */ }
  }
  throw new Error('生成 Flashbots Builder 身份私钥失败');
}

export const KNOWN_FILE = 'mev-contract.json';
export interface KnownContract { operator: string; owner: string; executor: string }
export function readKnown(dir: string): KnownContract | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, KNOWN_FILE), 'utf8')) as Record<string, unknown>;
    return isAddress(value.operator) && isAddress(value.owner) && isAddress(value.executor)
      ? { operator: lower(value.operator), owner: lower(value.owner), executor: lower(value.executor) }
      : null;
  } catch { return null; }
}
export function writeKnown(dir: string, known: KnownContract): void {
  try { writeFileSync(join(dir, KNOWN_FILE), `${JSON.stringify(known)}\n`, { mode: 0o600 }); } catch { /* 忽略 */ }
}

export function contractAddress(sender: string, nonce: number): string {
  return hexOf(keccak256(rlpEncode([bytesOf(lower(sender)), minimalBytes(BigInt(nonce))])).subarray(12));
}

export interface SetupInput { privateKey: string; owner: string; rpcUrl?: string }

export function parseSetup(body: unknown, others: readonly string[]): SetupInput {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const key = typeof raw.privateKey === 'string' ? raw.privateKey.trim() : '';
  const privateKey = /^[0-9a-fA-F]{64}$/.test(key) ? `0x${key}` : key;
  let operator: string;
  try {
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('format');
    operator = addressOf(privateKey);
  } catch { throw new MevError(400, 'invalid_key', '私钥格式无效：须为 64 位十六进制（可带 0x）'); }
  const owner = typeof raw.owner === 'string' ? raw.owner.trim() : '';
  if (!isAddress(owner) || /^0x0{40}$/.test(owner)) throw new MevError(400, 'invalid_owner', '收款地址须为 0x 开头的 40 位十六进制地址');
  if (lower(owner) === operator) throw new MevError(400, 'same_wallet', '收款地址不能是热钱包自己：利润要转到另一个由你保管的地址');
  if (others.some(address => lower(address) === operator)) throw new MevError(400, 'shared_wallet', '这把私钥已在本平台的其他账户上使用；热钱包必须专用');
  const rpcUrl = parseRpcUrl(raw.rpcUrl);
  return { privateKey, owner: lower(owner), ...(rpcUrl ? { rpcUrl } : {}) };
}

export function parseRpcUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return undefined;
  const text = typeof value === 'string' ? value.trim() : value;
  if (!validRpcUrl(text)) throw new MevError(400, 'invalid_rpc', '节点地址须为 https 地址（本机或内网自建节点可用 http）');
  return text;
}

export const rpcHost = (url: string): string => { try { return new URL(url).host; } catch { return '—'; } };

export interface DeployPlan { tx: Eip1559Transaction; costWei: bigint; balance: bigint; nonce: number }

/** 以太坊主网纯 L1 部署交易测算（无 OP Stack L1 数据费）。 */
export async function planDeployment(rpc: RpcClient, wallet: MevWallet, chainId: bigint, floor?: PendingDeploy): Promise<DeployPlan> {
  const operator = addressOf(wallet.privateKey), data = deploymentData(wallet.owner, operator);
  const first = await rpc.batch([
    { method: 'eth_getBlockByNumber', params: ['latest', false] },
    { method: 'eth_getTransactionCount', params: [operator, 'latest'] },
    { method: 'eth_getBalance', params: [operator, 'latest'] },
    { method: 'eth_estimateGas', params: [{ from: operator, data }] },
  ]);
  const value = (index: number): unknown => {
    const entry = first[index]!;
    if (!entry.ok) throw new MevError(502, 'rpc', index === 3 ? '节点估不出部署的 gas（余额可能不足）' : '读取链上状态失败');
    return entry.result;
  };
  const block = value(0) as { baseFeePerGas?: unknown } | null;
  if (!block || typeof block !== 'object') throw new MevError(502, 'rpc', '节点没有返回最新区块');
  const baseFee = quantity(block.baseFeePerGas), nonce = Number(quantity(value(1))), balance = quantity(value(2));
  const bump = (text: string): bigint => BigInt(text) * 5n / 4n + 1n;
  let maxPriorityFeePerGas = DEPLOY_MIN_TIP_WEI;
  let maxFeePerGas = baseFee * 2n + maxPriorityFeePerGas + 2_000_000_000n;
  if (floor && floor.nonce === nonce) {
    if (maxPriorityFeePerGas < bump(floor.maxPriorityFeePerGas)) maxPriorityFeePerGas = bump(floor.maxPriorityFeePerGas);
    if (maxFeePerGas < bump(floor.maxFeePerGas)) maxFeePerGas = bump(floor.maxFeePerGas);
  }
  const tx: Eip1559Transaction = {
    chainId,
    nonce: BigInt(nonce),
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit: quantity(value(3)) * 12n / 10n,
    to: null,
    value: 0n,
    data,
  };
  return { tx, costWei: tx.gasLimit * maxFeePerGas, balance, nonce };
}

export const signDeployment = (plan: DeployPlan, privateKey: string): { raw: string; hash: string } => signTransaction(plan.tx, privateKey);
