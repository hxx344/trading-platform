// 零外部依赖的以太坊浏览器钱包适配器（EIP-6963 多钱包发现 + window.ethereum 回退）。
// 安全与 CSP 约束：
// 1) 严禁将 EIP-6963 的 info.icon（data:/外链）渲染为 <img>（站内 CSP 锁死 img-src 'self'），仅展示纯文本名称与本地图标；
// 2) 每次发起 eth_sendTransaction 前实时重读 eth_chainId（须为以太坊主网 0x1）与 eth_accounts（校验地址匹配/防切号防切链）；
// 3) 仅经由浏览器插件标准接口发交易，前端与服务端均永不接触用户冷钱包私钥。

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
  txHash: string;
  kind: 'deploy' | 'owner_action';
  label: string;
  from: string;
  startedAt: number;
  operatorAddress?: string;
  vaultAddress?: string;
  contractAddress?: string;
}

export interface PendingBrowserTxScope {
  kind?: 'deploy' | 'owner_action';
  operatorAddress?: string;
  vaultAddress?: string;
}

const ETH_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
export const ETH_MAINNET_CHAIN_HEX = '0x1';
const PENDING_TX_STORAGE_KEY = 'tp:apyx:pending-browser-tx:v1';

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
  if (typeof first !== 'string' || !ETH_ADDR_RE.test(first)) return null;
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
  if (typeof first !== 'string' || !ETH_ADDR_RE.test(first)) {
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
  },
): Promise<{ txHash: string; from: string }> {
  const [chainRaw, accountsRaw] = await Promise.all([
    provider.request({ method: 'eth_chainId' }),
    provider.request({ method: 'eth_accounts' }),
  ]);
  const chainIdHex = normalizeChainIdHex(chainRaw);
  if (chainIdHex !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error(`当前钱包网络为 ${chainIdLabel(chainIdHex)}，请先切换至以太坊主网（chainId = 1）`);
  }
  const active = Array.isArray(accountsRaw) ? accountsRaw[0] : null;
  if (typeof active !== 'string' || !ETH_ADDR_RE.test(active)) {
    throw new Error('浏览器钱包连接已断开，请重新点击「连接钱包」');
  }
  const activeLower = active.toLowerCase();
  if (params.expectedFrom && activeLower !== params.expectedFrom.toLowerCase()) {
    throw new Error(`当前钱包账号（${activeLower}）与要求地址（${params.expectedFrom.toLowerCase()}）不一致，请在钱包内切换账号后重试`);
  }
  const rejectedList = Array.isArray(params.rejectFrom)
    ? params.rejectFrom
    : (params.rejectFrom ? [params.rejectFrom] : []);
  if (rejectedList.some(addr => {
    const trimmed = typeof addr === 'string' ? addr.trim() : '';
    return Boolean(trimmed && ETH_ADDR_RE.test(trimmed) && activeLower === trimmed.toLowerCase());
  })) {
    throw new Error('冷热分权拦截：当前连接的浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包或独立部署钱包');
  }
  if (params.to !== null && (!ETH_ADDR_RE.test(params.to) || params.to.toLowerCase() === ZERO_ADDR)) {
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
  const rawContract = typeof receipt.contractAddress === 'string' ? receipt.contractAddress.toLowerCase() : null;
  const contractAddress = rawContract && ETH_ADDR_RE.test(rawContract) && rawContract !== ZERO_ADDR
    ? rawContract
    : null;
  return { txHash: txHash.toLowerCase(), status, blockNumber, contractAddress };
}

function raceWithTimeoutAndSignal<T>(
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

export function savePendingBrowserTx(record: PendingBrowserTxRecord): void {
  try {
    const store = browserSessionStorage();
    if (!store) return;
    const normalized: PendingBrowserTxRecord = {
      txHash: record.txHash.toLowerCase(),
      kind: record.kind,
      label: record.label,
      from: record.from.toLowerCase(),
      startedAt: record.startedAt,
      ...(record.operatorAddress && ETH_ADDR_RE.test(record.operatorAddress) ? { operatorAddress: record.operatorAddress.toLowerCase() } : {}),
      ...(record.vaultAddress && ETH_ADDR_RE.test(record.vaultAddress) ? { vaultAddress: record.vaultAddress.toLowerCase() } : {}),
      ...(record.contractAddress && ETH_ADDR_RE.test(record.contractAddress) && record.contractAddress.toLowerCase() !== ZERO_ADDR
        ? { contractAddress: record.contractAddress.toLowerCase() }
        : {}),
    };
    store.setItem(PENDING_TX_STORAGE_KEY, JSON.stringify(normalized));
  } catch { /* ignore */ }
}

export function readPendingBrowserTx(scope?: PendingBrowserTxScope): PendingBrowserTxRecord | null {
  try {
    const store = browserSessionStorage();
    if (!store) return null;
    const raw = store.getItem(PENDING_TX_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.txHash === 'string' && TX_HASH_RE.test(parsed.txHash)
      && (parsed.kind === 'deploy' || parsed.kind === 'owner_action')
      && typeof parsed.label === 'string'
      && typeof parsed.from === 'string' && ETH_ADDR_RE.test(parsed.from)
      && typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
    ) {
      // 超过 30 分钟的旧记录自动失效，避免页面长期残留陈旧跟踪条
      if (Date.now() - parsed.startedAt > 30 * 60_000) {
        store.removeItem(PENDING_TX_STORAGE_KEY);
        return null;
      }
      const operatorAddress = typeof parsed.operatorAddress === 'string' && ETH_ADDR_RE.test(parsed.operatorAddress)
        ? parsed.operatorAddress.toLowerCase()
        : undefined;
      const vaultAddress = typeof parsed.vaultAddress === 'string' && ETH_ADDR_RE.test(parsed.vaultAddress)
        ? parsed.vaultAddress.toLowerCase()
        : undefined;
      const contractAddress = typeof parsed.contractAddress === 'string'
        && ETH_ADDR_RE.test(parsed.contractAddress)
        && parsed.contractAddress.toLowerCase() !== ZERO_ADDR
        ? parsed.contractAddress.toLowerCase()
        : undefined;
      if (scope?.kind && parsed.kind !== scope.kind) return null;
      if (scope?.operatorAddress && (!operatorAddress || operatorAddress !== scope.operatorAddress.toLowerCase())) return null;
      if (scope?.vaultAddress && (!vaultAddress || vaultAddress !== scope.vaultAddress.toLowerCase())) return null;
      return {
        txHash: parsed.txHash.toLowerCase(),
        kind: parsed.kind,
        label: parsed.label,
        from: parsed.from.toLowerCase(),
        startedAt: parsed.startedAt,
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

export function clearPendingBrowserTx(): void {
  try {
    browserSessionStorage()?.removeItem(PENDING_TX_STORAGE_KEY);
  } catch { /* ignore */ }
}
