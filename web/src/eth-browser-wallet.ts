// 以太坊浏览器钱包适配器（EIP-6963 多钱包发现 + window.ethereum 回退）。
// 安全与 CSP 约束：
// 1) 严禁将 EIP-6963 的 info.icon（data:/外链）渲染为 <img>（站内 CSP 锁死 img-src 'self'），仅展示纯文本名称与本地图标；
// 2) 每次发起 eth_sendTransaction 前实时重读 eth_chainId（须为以太坊主网 0x1）与 eth_accounts（校验地址匹配/防切号防切链）；
// 3) 仅经由浏览器插件标准接口发交易，前端与服务端均永不接触用户冷钱包私钥。

import { normalizedApyxAddress, sameApyxAddress } from './apyx-address.ts';

export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] }): Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  isMetaMask?: boolean;
  isRabby?: boolean;
  isOkxWallet?: boolean;
  isCoinbaseWallet?: boolean;
  providers?: readonly Eip1193Provider[];
}

export interface DiscoveredBrowserWallet {
  id: string;
  name: string;
  rdns: string;
  provider: Eip1193Provider;
}

export interface BrowserWalletConnection {
  address: string;
  chainIdHex: string;
  isMainnet: boolean;
}

export interface BrowserTxReceipt {
  txHash: string;
  status: 'confirmed' | 'reverted';
  blockNumber: number | null;
  contractAddress: string | null;
}

export interface PendingBrowserTxRecord {
  txHash: string | null;
  kind: 'deploy' | 'owner_action';
  label: string;
  from: string | null;
  startedAt: number;
  operatorAddress?: string;
  vaultAddress?: string;
  contractAddress?: string;
  expectedNonce?: string;
  setupId?: string;
  releasedLegacy?: true;
  creationOwner?: string;
  historical?: true;
  deploymentDigest?: string;
  retryAt?: number;
  conflict?: string;
  candidateHash?: string;
  operation?: 'operator' | 'reset';
  requestId?: string;
  previousHash?: string;
  revision?: string;
  walletRequestId?: string;
  archived?: true;
  finalizedRevert?: true;
}

export interface PendingBrowserTxScope {
  kind?: 'deploy' | 'owner_action';
  operatorAddress?: string;
  vaultAddress?: string;
}

export interface InspectedVaultSource {
  hash: string;
  contractAddress: string;
  owner: string;
  operator: string;
  legacy: boolean;
}

export function canDiscardBrowserDeployment(record: PendingBrowserTxRecord | null): boolean {
  return Boolean(record?.conflict && (record.historical || record.finalizedRevert));
}

export function trackedDeploymentHash(record: PendingBrowserTxRecord | null) {
  return record?.candidateHash ?? record?.txHash ?? null;
}

/** 钱包替换交易只能沿用此次确认的发送人、nonce、CREATE 地址和完整构造意图。 */
export function sameBrowserDeployment(a: PendingBrowserTxRecord | null, b: PendingBrowserTxRecord): boolean {
  return !!a && !!a.expectedNonce && !!a.contractAddress && !!a.deploymentDigest && a.kind === 'deploy' && b.kind === 'deploy'
    && sameApyxAddress(a.operatorAddress, b.operatorAddress) && sameApyxAddress(a.from, b.from) && a.startedAt === b.startedAt
    && a.setupId === b.setupId && a.expectedNonce === b.expectedNonce && sameApyxAddress(a.contractAddress, b.contractAddress) && a.deploymentDigest === b.deploymentDigest;
}

const validEthAddress = (input: unknown) => normalizedApyxAddress(input) !== null;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const RPC_NONCE_RE = /^0x(?:0|[1-9a-f][0-9a-f]{0,15})$/i;
export const ETH_MAINNET_CHAIN_HEX = '0x1';
const PENDING_TX_STORAGE_KEY = 'tp:apyx:pending-browser-tx:v1';
const pendingDeployKey = (operator: string) => `tp:apyx:deploy:${operator.toLowerCase()}:v1`;

interface Eip6963AnnounceDetail {
  info?: { uuid?: unknown; name?: unknown; rdns?: unknown };
  provider?: unknown;
}

function isProvider(value: unknown): value is Eip1193Provider {
  return Boolean(value && typeof value === 'object' && typeof (value as Eip1193Provider).request === 'function');
}

export function normalizeChainIdHex(raw: unknown): string {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return `0x${raw.toString(16)}`;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (/^0x[0-9a-f]+$/.test(trimmed)) return `0x${BigInt(trimmed).toString(16)}`;
    if (/^\d+$/.test(trimmed)) return `0x${BigInt(trimmed).toString(16)}`;
  }
  return '0x0';
}

export function chainIdLabel(chainIdHex: string): string {
  const norm = normalizeChainIdHex(chainIdHex);
  if (norm === '0x1') return '以太坊主网 (Ethereum Mainnet)';
  if (norm === '0x2105') return 'Base (8453)';
  if (norm === '0xa4b1') return 'Arbitrum One (42161)';
  if (norm === '0xa') return 'OP Mainnet (10)';
  if (norm === '0xaa36a7') return 'Sepolia 测试网 (11155111)';
  try {
    return `非主网 (chainId ${BigInt(norm).toString()})`;
  } catch {
    return '未知网络';
  }
}

export function formatBrowserWalletError(error: unknown, fallback = '浏览器钱包操作失败'): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' && error.trim() ? error.trim() : fallback;
  const err = error as { code?: unknown; message?: unknown; shortMessage?: unknown };
  const code = typeof err.code === 'number' ? err.code : Number(err.code);
  const rawMsg = typeof err.shortMessage === 'string' && err.shortMessage.trim()
    ? err.shortMessage.trim()
    : (typeof err.message === 'string' ? err.message.trim() : '');
  if (code === 4001 || /user rejected|user denied|rejected the request/i.test(rawMsg)) {
    return '已在浏览器钱包中取消签名或连接请求';
  }
  if (code === -32002) {
    return '浏览器钱包已有待确认的弹窗请求，请先打开钱包插件处理';
  }
  if (code === 4902) {
    return '当前钱包尚未添加以太坊主网，请在钱包插件中手动切换至 Ethereum Mainnet';
  }
  if (/insufficient funds/i.test(rawMsg)) {
    return '当前钱包 ETH 余额不足以支付主网 Gas 费';
  }
  if (rawMsg) return rawMsg.slice(0, 220);
  return fallback;
}

function legacyProviderName(provider: Eip1193Provider, idx: number): string {
  if (provider.isRabby) return 'Rabby Wallet';
  if (provider.isOkxWallet) return 'OKX Wallet';
  if (provider.isCoinbaseWallet) return 'Coinbase Wallet';
  if (provider.isMetaMask) return 'MetaMask';
  return idx === 0 ? '浏览器注入钱包' : `浏览器钱包 #${idx + 1}`;
}

interface BrowserWindowLike {
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  dispatchEvent(event: Event): boolean;
  ethereum?: unknown;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserWindow(): BrowserWindowLike | null {
  const w = (globalThis as unknown as { window?: BrowserWindowLike }).window;
  return w && typeof w.addEventListener === 'function' ? w : null;
}

/** 订阅发现浏览器钱包（EIP-6963 优先 + window.ethereum 兜底），卸载时返回清理函数。 */
export function discoverBrowserWallets(onChange: (wallets: DiscoveredBrowserWallet[]) => void): () => void {
  const win = browserWindow();
  if (!win) {
    onChange([]);
    return () => {};
  }
  const byId = new Map<string, DiscoveredBrowserWallet>();
  const providersSeen = new Set<Eip1193Provider>();

  const emit = () => onChange([...byId.values()]);

  const register = (wallet: DiscoveredBrowserWallet) => {
    if (providersSeen.has(wallet.provider)) return;
    providersSeen.add(wallet.provider);
    byId.set(wallet.id, wallet);
    emit();
  };

  const handleAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<Eip6963AnnounceDetail>).detail;
    if (!detail || !isProvider(detail.provider)) return;
    const rawName = typeof detail.info?.name === 'string' && detail.info.name.trim()
      ? detail.info.name.trim().slice(0, 48)
      : '浏览器钱包';
    const rawRdns = typeof detail.info?.rdns === 'string' ? detail.info.rdns.trim().slice(0, 64) : '';
    const id = typeof detail.info?.uuid === 'string' && detail.info.uuid.trim()
      ? detail.info.uuid.trim()
      : `${rawRdns || rawName}-${byId.size}`;
    register({ id, name: rawName, rdns: rawRdns, provider: detail.provider });
  };

  win.addEventListener('eip6963:announceProvider', handleAnnounce);
  try {
    win.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch { /* ignore */ }

  // 兜底检查 window.ethereum（同步与微任务后各扫一次，避免覆盖 EIP-6963 提供的精准名称）
  const scanLegacy = () => {
    const eth = win.ethereum;
    if (!isProvider(eth)) return;
    const list = Array.isArray(eth.providers) && eth.providers.length > 0
      ? eth.providers.filter(isProvider)
      : [eth];
    list.forEach((prov, idx) => {
      register({
        id: `legacy-${idx}-${legacyProviderName(prov, idx)}`,
        name: legacyProviderName(prov, idx),
        rdns: '',
        provider: prov,
      });
    });
  };

  scanLegacy();
  const timer = globalThis.setTimeout(scanLegacy, 60);
  emit();

  return () => {
    globalThis.clearTimeout(timer);
    win.removeEventListener('eip6963:announceProvider', handleAnnounce);
  };
}

/** 被动读取已授权账号与链号（不弹钱包授权窗口）。 */
export async function readBrowserWalletState(provider: Eip1193Provider): Promise<BrowserWalletConnection | null> {
  const [accountsRaw, chainRaw] = await Promise.all([
    provider.request({ method: 'eth_accounts' }),
    provider.request({ method: 'eth_chainId' }),
  ]);
  const first = Array.isArray(accountsRaw) ? accountsRaw[0] : null;
  if (typeof first !== 'string' || !validEthAddress(first)) return null;
  const chainIdHex = normalizeChainIdHex(chainRaw);
  return {
    address: first.toLowerCase(),
    chainIdHex,
    isMainnet: chainIdHex === ETH_MAINNET_CHAIN_HEX,
  };
}

/** 主动唤起浏览器钱包授权连接，返回当前账号与网络状态。 */
export async function connectBrowserWallet(provider: Eip1193Provider): Promise<BrowserWalletConnection> {
  const accountsRaw = await provider.request({ method: 'eth_requestAccounts' });
  const first = Array.isArray(accountsRaw) ? accountsRaw[0] : null;
  if (typeof first !== 'string' || !validEthAddress(first)) {
    throw new Error('浏览器钱包未返回有效的以太坊地址');
  }
  const chainRaw = await provider.request({ method: 'eth_chainId' });
  const chainIdHex = normalizeChainIdHex(chainRaw);
  return {
    address: first.toLowerCase(),
    chainIdHex,
    isMainnet: chainIdHex === ETH_MAINNET_CHAIN_HEX,
  };
}

/** 引导浏览器钱包切换至以太坊主网（0x1）。 */
export async function switchToEthereumMainnet(provider: Eip1193Provider): Promise<string> {
  await provider.request({
    method: 'wallet_switchEthereumChain',
    params: [{ chainId: ETH_MAINNET_CHAIN_HEX }],
  });
  const chainRaw = await provider.request({ method: 'eth_chainId' });
  const next = normalizeChainIdHex(chainRaw);
  if (next !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error(`切换网络后仍为 ${chainIdLabel(next)}，请在钱包插件中手动切换至以太坊主网`);
  }
  return next;
}

/**
 * 经浏览器钱包签署并广播以太坊主网交易：
 * 发送前实时重查 eth_chainId === 0x1 与 eth_accounts[0]，防止弹窗前用户切链或切号造成误签。
 */
export async function sendBrowserTx(
  provider: Eip1193Provider,
  params: {
    expectedFrom: string | null;
    rejectFrom?: string | null | readonly (string | null | undefined)[];
    to: string | null;
    data: string;
    valueHex?: string;
    expectedNonce?: string;
    onWalletRequest?: () => void;
  },
): Promise<{ txHash: string; from: string }> {
  const [chainRaw, accountsRaw, nonceRaw] = await Promise.all([
    provider.request({ method: 'eth_chainId' }),
    provider.request({ method: 'eth_accounts' }),
    params.expectedNonce === undefined ? undefined : provider.request({ method: 'eth_getTransactionCount', params: [params.expectedFrom, 'pending'] }),
  ]);
  const chainIdHex = normalizeChainIdHex(chainRaw);
  if (chainIdHex !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error(`当前钱包网络为 ${chainIdLabel(chainIdHex)}，请先切换至以太坊主网（chainId = 1）`);
  }
  const active = Array.isArray(accountsRaw) ? accountsRaw[0] : null;
  if (typeof active !== 'string' || !validEthAddress(active)) {
    throw new Error('浏览器钱包连接已断开，请重新点击「连接钱包」');
  }
  const activeLower = active.toLowerCase();
  if (params.expectedFrom && !sameApyxAddress(activeLower, params.expectedFrom)) {
    throw new Error(`当前钱包账号（${activeLower}）与要求地址（${params.expectedFrom.toLowerCase()}）不一致，请在钱包内切换账号后重试`);
  }
  const rejectedList = Array.isArray(params.rejectFrom)
    ? params.rejectFrom
    : (params.rejectFrom ? [params.rejectFrom] : []);
  if (rejectedList.some(addr => {
    const trimmed = typeof addr === 'string' ? addr.trim() : '';
    return Boolean(trimmed && validEthAddress(trimmed) && activeLower === trimmed.toLowerCase());
  })) {
    throw new Error('冷热分权拦截：当前连接的浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包或独立部署钱包');
  }
  if (params.to !== null && (!validEthAddress(params.to) || params.to.toLowerCase() === ZERO_ADDR)) {
    throw new Error('目标合约地址格式无效');
  }
  if (!/^0x[0-9a-fA-F]+$/.test(params.data) || params.data.length % 2 !== 0) {
    throw new Error('交易 calldata 格式无效');
  }

  const txObject: Record<string, string> = {
    from: activeLower,
    data: params.data,
    value: params.valueHex ?? '0x0',
  };
  if (params.to !== null) {
    txObject.to = params.to.toLowerCase();
  }
  if (params.expectedNonce !== undefined) {
    if (params.to !== null || !RPC_NONCE_RE.test(params.expectedNonce) || typeof nonceRaw !== 'string'
      || nonceRaw.toLowerCase() !== params.expectedNonce.toLowerCase()) throw new Error('钱包部署 nonce 已变更，请重新核对收款金库地址');
    txObject.nonce = params.expectedNonce;
    txObject.chainId = ETH_MAINNET_CHAIN_HEX;
  }

  params.onWalletRequest?.();
  const txHashRaw = await provider.request({
    method: 'eth_sendTransaction',
    params: [txObject],
  });
  if (typeof txHashRaw !== 'string' || !TX_HASH_RE.test(txHashRaw)) {
    throw new Error('浏览器钱包未返回有效的交易哈希');
  }
  return { txHash: txHashRaw.toLowerCase(), from: activeLower };
}

function parseRawReceipt(txHash: string, raw: unknown): BrowserTxReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  const receipt = raw as Record<string, unknown>;
  const status = receipt.status === '0x1' || receipt.status === 1
    ? 'confirmed'
    : (receipt.status === '0x0' || receipt.status === 0 ? 'reverted' : null);
  if (!status) return null;
  let blockNumber: number | null = null;
  if (typeof receipt.blockNumber === 'string' && /^0x[0-9a-f]+$/i.test(receipt.blockNumber)) {
    blockNumber = Number(BigInt(receipt.blockNumber));
  }
  const rawContract = normalizedApyxAddress(receipt.contractAddress);
  const contractAddress = rawContract && rawContract !== ZERO_ADDR
    ? rawContract
    : null;
  return { txHash: txHash.toLowerCase(), status, blockNumber, contractAddress };
}

export function raceWithTimeoutAndSignal<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error('已取消交易状态轮询'));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('已取消交易状态轮询'));
    };
    const timer = globalThis.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('浏览器钱包 RPC 查询单次超时'));
    }, Math.max(50, timeoutMs));
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      err => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/** 单次有界查询以太坊主网交易回执（先校验主网链号且在已中止信号时立即早退，防错链误判与 unhandledrejection）。 */
export async function fetchBrowserTxReceiptOnce(
  provider: Eip1193Provider,
  txHash: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BrowserTxReceipt | null> {
  if (options.signal?.aborted) throw new Error('已取消交易状态轮询');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const startedAt = Date.now();
  const chainRaw = await raceWithTimeoutAndSignal(
    provider.request({ method: 'eth_chainId' }),
    timeoutMs,
    options.signal,
  );
  const chainIdHex = normalizeChainIdHex(chainRaw);
  if (chainIdHex !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error(`当前浏览器钱包网络为 ${chainIdLabel(chainIdHex)}，请先切换至以太坊主网（chainId = 1）后再核对交易回执`);
  }
  if (options.signal?.aborted) throw new Error('已取消交易状态轮询');
  const remaining = Math.max(50, timeoutMs - (Date.now() - startedAt));
  const raw = await raceWithTimeoutAndSignal(
    provider.request({ method: 'eth_getTransactionReceipt', params: [txHash] }),
    remaining,
    options.signal,
  );
  return parseRawReceipt(txHash, raw);
}

/** 轮询浏览器钱包节点等待交易回执（单次与总时限双有界，支持 AbortSignal 卸载清理）。 */
export async function waitForBrowserTxReceipt(
  provider: Eip1193Provider,
  txHash: string,
  options: { timeoutMs?: number; intervalMs?: number; requestTimeoutMs?: number; signal?: AbortSignal } = {},
): Promise<BrowserTxReceipt> {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const intervalMs = options.intervalMs ?? 3_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (options.signal?.aborted) throw new Error('已取消交易状态轮询');
    const remaining = Math.max(50, deadline - Date.now());
    try {
      const receipt = await fetchBrowserTxReceiptOnce(provider, txHash, {
        timeoutMs: Math.min(requestTimeoutMs, remaining),
        signal: options.signal,
      });
      if (receipt) return receipt;
    } catch {
      if (options.signal?.aborted) throw new Error('已取消交易状态轮询');
      // 单次 RPC 瞬态异常或单次超时，继续直至总截止时间
    }

    const sleepMs = Math.min(intervalMs, deadline - Date.now());
    if (sleepMs <= 0) break;
    await new Promise<void>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error('已取消交易状态轮询'));
        return;
      }
      const onAbort = () => {
        globalThis.clearTimeout(timer);
        reject(new Error('已取消交易状态轮询'));
      };
      const timer = globalThis.setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort);
        resolve();
      }, sleepMs);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  throw new Error('等待主网上链确认超时（超过 3 分钟），交易可能仍在打包，请稍后点击刷新或在 Etherscan 查看');
}

function browserSessionStorage(): StorageLike | null {
  try {
    const s = (globalThis as unknown as { sessionStorage?: StorageLike }).sessionStorage;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

function pendingTxStorageKey(namespace?: string): string {
  const clean = typeof namespace === 'string' ? namespace.trim().replace(/[^a-zA-Z0-9_-]/g, '') : '';
  return clean ? `${PENDING_TX_STORAGE_KEY}:${clean}` : PENDING_TX_STORAGE_KEY;
}

export function savePendingBrowserTx(record: PendingBrowserTxRecord, namespace?: string): void {
  try {
    const store = browserSessionStorage();
    const normalized: PendingBrowserTxRecord = {
      txHash: record.txHash?.toLowerCase() ?? null,
      kind: record.kind,
      label: record.label,
      from: record.from?.toLowerCase() ?? null,
      startedAt: record.startedAt,
      ...(record.historical ? { historical: true } : {}),
      ...(record.deploymentDigest ? { deploymentDigest: record.deploymentDigest } : {}),
      ...(record.expectedNonce && RPC_NONCE_RE.test(record.expectedNonce) ? { expectedNonce: record.expectedNonce } : {}),
      ...(record.setupId ? { setupId: record.setupId } : {}),
      ...(record.releasedLegacy ? { releasedLegacy: true } : {}),
      ...(record.creationOwner ? { creationOwner: record.creationOwner } : {}),
      ...(record.retryAt !== undefined ? { retryAt: record.retryAt } : {}),
      ...(record.conflict ? { conflict: record.conflict } : {}),
      ...(record.candidateHash && TX_HASH_RE.test(record.candidateHash) ? { candidateHash: record.candidateHash.toLowerCase() } : {}),
      ...(record.operation ? { operation: record.operation } : {}),
      ...(record.requestId ? { requestId: record.requestId } : {}),
      ...(record.previousHash ? { previousHash: record.previousHash } : {}),
      ...(record.revision ? { revision: record.revision } : {}),
      ...(record.finalizedRevert ? { finalizedRevert: true } : {}),
      ...(record.operatorAddress && validEthAddress(record.operatorAddress) ? { operatorAddress: record.operatorAddress.toLowerCase() } : {}),
      ...(record.vaultAddress && validEthAddress(record.vaultAddress) ? { vaultAddress: record.vaultAddress.toLowerCase() } : {}),
      ...(record.contractAddress && validEthAddress(record.contractAddress) && record.contractAddress.toLowerCase() !== ZERO_ADDR
        ? { contractAddress: record.contractAddress.toLowerCase() }
        : {}),
    };
    const text = JSON.stringify(normalized);
    const key = pendingTxStorageKey(namespace);
    if (!namespace && record.kind === 'deploy' && normalized.operatorAddress) {
      globalThis.localStorage?.setItem(pendingDeployKey(normalized.operatorAddress), text);
    }
    store?.setItem(key, text);
  } catch { /* ignore */ }
}

export type DeploymentLock = (key: string, write: () => void) => Promise<void>;
const deploymentLock = (key: string, write: () => void, fallback: DeploymentLock) =>
  globalThis.navigator?.locks ? navigator.locks.request(key, write) : fallback(key, write);

/** 初次回调只补原哈希。后续钱包请求用独立请求标识，常规链上复查不会使慢签失效。 */
export async function recordWalletDeploymentHash(intent: PendingBrowserTxRecord, hash: string, revision: string, databaseLock: DeploymentLock, retryRequestId?: string): Promise<PendingBrowserTxRecord | null> {
  const operator = intent.operatorAddress!, key = pendingDeployKey(operator);
  let next: PendingBrowserTxRecord | null = null;
  await deploymentLock(key, () => {
    const current = readPendingBrowserTx({ kind: 'deploy', operatorAddress: operator });
    if (!current || current.finalizedRevert || !TX_HASH_RE.test(hash) || !sameBrowserDeployment(current, intent)) return;
    const observed = hash.toLowerCase();
    if (retryRequestId !== undefined) {
      if (current.walletRequestId !== retryRequestId || current.txHash === observed || current.candidateHash === observed) return;
      next = { ...current, candidateHash: observed, conflict: undefined, retryAt: undefined, revision };
    } else {
      if (current.txHash) return;
      next = { ...current, txHash: observed, revision };
    }
    globalThis.localStorage.setItem(key, JSON.stringify(next));
  }, databaseLock);
  return next;
}

/** 同源所有部署入口共用一个 Operator 记录。异步返回只可更新当时读到的版本。 */
export async function replacePendingDeployment(operator: string, expected: PendingBrowserTxRecord | null, next: PendingBrowserTxRecord | null, databaseLock: DeploymentLock, archive = false): Promise<boolean> {
  const key = pendingDeployKey(operator);
  let changed = false;
  const write = () => {
    const saved = readPendingBrowserTx({ kind: 'deploy', operatorAddress: operator });
    if (!expected && (saved || globalThis.localStorage.getItem(key) !== null)) return;
    if (expected && (!saved || (saved.revision || expected.revision ? saved.revision !== expected.revision
      : saved.startedAt !== expected.startedAt || trackedDeploymentHash(saved) !== trackedDeploymentHash(expected) || saved.contractAddress !== expected.contractAddress))) return;
    if (next) {
      if (next.kind !== 'deploy' || !sameApyxAddress(next.operatorAddress, operator) || !next.revision) throw new Error('部署预留缺少身份或版本');
      globalThis.localStorage.setItem(key, JSON.stringify(next));
    } else {
      if (archive) {
        if (!saved?.txHash || saved.setupId || saved.operation || saved.historical) return;
        const historyKey = `tp:apyx:released:${saved.txHash}`, entry = JSON.stringify({ ...saved, archived: true });
        globalThis.localStorage.setItem(historyKey, entry);
        if (globalThis.localStorage.getItem(historyKey) !== entry) throw new Error('本机未能保存旧交易历史');
      }
      globalThis.localStorage.removeItem(key);
      const session = browserSessionStorage();
      const old = session?.getItem(PENDING_TX_STORAGE_KEY);
      if (old) {
        try { if (JSON.parse(old).operatorAddress?.toLowerCase() === operator.toLowerCase()) session?.removeItem(PENDING_TX_STORAGE_KEY); } catch { /* 旧的无效会话不影响共享记录。 */ }
      }
    }
    changed = true;
  };
  await deploymentLock(key, write, databaseLock);
  return changed;
}

export function readArchivedDeployments(): PendingBrowserTxRecord[] {
  try {
    const entries: PendingBrowserTxRecord[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith('tp:apyx:released:')) continue;
      const old = JSON.parse(localStorage.getItem(key)!) as PendingBrowserTxRecord;
      if (old.archived && old.kind === 'deploy' && !old.setupId && !old.operation && old.txHash && TX_HASH_RE.test(old.txHash)
        && key === `tp:apyx:released:${old.txHash}` && validEthAddress(old.from) && validEthAddress(old.operatorAddress)) entries.push(old);
    }
    return entries;
  } catch { return []; }
}

export function readReleasedBrowserDeployment(): PendingBrowserTxRecord | null {
  const session = readPendingBrowserTx({ kind: 'deploy' });
  const saved = session?.operatorAddress ? readPendingBrowserTx({ kind: 'deploy', operatorAddress: session.operatorAddress }) : null;
  return saved?.txHash && !saved.setupId && !saved.operation ? saved : null;
}

export function readPendingBrowserTx(scope?: PendingBrowserTxScope, namespace?: string): PendingBrowserTxRecord | null {
  try {
    const store = browserSessionStorage();
    const key = pendingTxStorageKey(namespace);
    let raw = store?.getItem(key) ?? null;
    if (!namespace && scope?.kind === 'deploy' && scope.operatorAddress) {
      try {
        const durable = globalThis.localStorage;
        if (durable) {
          const shared = durable.getItem(pendingDeployKey(scope.operatorAddress));
          // 其他标签页已处理的共享记录不能被本标签页的会话副本恢复。兼容旧版只放入会话的哈希。
          if (shared === null && raw) {
            const session = JSON.parse(raw) as Partial<PendingBrowserTxRecord>;
            if (session.deploymentDigest || (session.txHash && TX_HASH_RE.test(session.txHash)
              && durable.getItem(`tp:apyx:released:${session.txHash.toLowerCase()}`))) return null;
          }
          raw = shared ?? raw;
        }
      } catch { /* 保留会话中的旧记录。 */ }
    }
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      ((typeof parsed.txHash === 'string' && TX_HASH_RE.test(parsed.txHash)) || (parsed.txHash === null && parsed.kind === 'deploy'
        && typeof parsed.deploymentDigest === 'string' && TX_HASH_RE.test(parsed.deploymentDigest)))
      && (parsed.kind === 'deploy' || parsed.kind === 'owner_action')
      && typeof parsed.label === 'string'
      && ((typeof parsed.from === 'string' && validEthAddress(parsed.from)) || (parsed.historical === true && parsed.kind === 'deploy' && parsed.from === null))
      && typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
    ) {
      // 部署哈希须保留到 finalized 核验成功，等待时长可能超过普通交易的显示期限。
      if (parsed.kind === 'owner_action' && Date.now() - parsed.startedAt > 30 * 60_000) {
        store?.removeItem(key);
        return null;
      }
      const operatorAddress = typeof parsed.operatorAddress === 'string' && validEthAddress(parsed.operatorAddress)
        ? parsed.operatorAddress.toLowerCase()
        : undefined;
      const vaultAddress = typeof parsed.vaultAddress === 'string' && validEthAddress(parsed.vaultAddress)
        ? parsed.vaultAddress.toLowerCase()
        : undefined;
      const contractAddress = typeof parsed.contractAddress === 'string'
        && validEthAddress(parsed.contractAddress)
        && parsed.contractAddress.toLowerCase() !== ZERO_ADDR
        ? parsed.contractAddress.toLowerCase()
        : undefined;
      if (scope?.kind && parsed.kind !== scope.kind) return null;
      if (scope?.operatorAddress && !sameApyxAddress(operatorAddress, scope.operatorAddress)) return null;
      if (scope?.vaultAddress && !sameApyxAddress(vaultAddress, scope.vaultAddress)) return null;
      return {
        txHash: typeof parsed.txHash === 'string' ? parsed.txHash.toLowerCase() : null,
        kind: parsed.kind,
        label: parsed.label,
        from: typeof parsed.from === 'string' ? parsed.from.toLowerCase() : null,
        startedAt: parsed.startedAt,
        ...(parsed.historical === true ? { historical: true as const } : {}),
        ...(typeof parsed.deploymentDigest === 'string' && TX_HASH_RE.test(parsed.deploymentDigest) ? { deploymentDigest: parsed.deploymentDigest } : {}),
        ...(typeof parsed.expectedNonce === 'string' && RPC_NONCE_RE.test(parsed.expectedNonce) ? { expectedNonce: parsed.expectedNonce } : {}),
        ...(typeof parsed.setupId === 'string' && parsed.setupId ? { setupId: parsed.setupId } : {}),
        ...(parsed.releasedLegacy === true ? { releasedLegacy: true as const } : {}),
        ...(typeof parsed.creationOwner === 'string' && validEthAddress(parsed.creationOwner) ? { creationOwner: parsed.creationOwner } : {}),
        ...(typeof parsed.retryAt === 'number' && Number.isSafeInteger(parsed.retryAt) ? { retryAt: parsed.retryAt } : {}),
        ...(typeof parsed.conflict === 'string' && parsed.conflict ? { conflict: parsed.conflict } : {}),
        ...(typeof parsed.candidateHash === 'string' && TX_HASH_RE.test(parsed.candidateHash) ? { candidateHash: parsed.candidateHash.toLowerCase() } : {}),
        ...(parsed.operation === 'operator' || parsed.operation === 'reset' ? { operation: parsed.operation } : {}),
        ...(typeof parsed.requestId === 'string' && parsed.requestId ? { requestId: parsed.requestId } : {}),
        ...(typeof parsed.previousHash === 'string' && TX_HASH_RE.test(parsed.previousHash) ? { previousHash: parsed.previousHash } : {}),
        ...(typeof parsed.revision === 'string' && parsed.revision ? { revision: parsed.revision } : {}),
        ...(typeof parsed.walletRequestId === 'string' && parsed.walletRequestId ? { walletRequestId: parsed.walletRequestId } : {}),
        ...(parsed.finalizedRevert === true ? { finalizedRevert: true as const } : {}),
        ...(operatorAddress ? { operatorAddress } : {}),
        ...(vaultAddress ? { vaultAddress } : {}),
        ...(contractAddress ? { contractAddress } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPendingBrowserTx(deployOperatorOrNamespace?: string, namespace?: string): void {
  try {
    if (deployOperatorOrNamespace && validEthAddress(deployOperatorOrNamespace)) {
      browserSessionStorage()?.removeItem(pendingTxStorageKey(namespace));
      globalThis.localStorage?.removeItem(pendingDeployKey(deployOperatorOrNamespace));
      return;
    }
    const ns = namespace ?? deployOperatorOrNamespace;
    browserSessionStorage()?.removeItem(pendingTxStorageKey(ns));
  } catch { /* ignore */ }
}
