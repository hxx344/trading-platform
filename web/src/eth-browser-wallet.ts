// 以太坊浏览器钱包适配器（EIP-6963 多钱包发现 + window.ethereum 回退）。
// 安全与 CSP 约束：
// 1) 严禁将 EIP-6963 的 info.icon（data:/外链）渲染为 <img>（站内 CSP 锁死 img-src 'self'），仅展示纯文本名称与本地图标；
// 2) 每次发起 eth_sendTransaction 前实时重读 eth_chainId（须为以太坊主网 0x1）与 eth_accounts（校验地址匹配/防切号防切链）；
// 3) 仅经由浏览器插件标准接口发交易，前端与服务端均永不接触用户冷钱包私钥。

import { DEFAULT_ETH_RPC_URLS, validEthRpcUrl } from '../../src/apyx/contracts.ts';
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
  txHash: string;
  kind: 'owner_action';
  label: string;
  from: string;
  startedAt: number;
  vaultAddress?: string;
}

export interface PendingBrowserTxScope {
  kind?: 'owner_action';
  vaultAddress?: string;
}

export const READONLY_MAINNET_RPC_PRESETS: readonly { label: string; url: string }[] = [
  { label: 'PublicNode', url: DEFAULT_ETH_RPC_URLS[0] },
  { label: 'LlamaRPC', url: DEFAULT_ETH_RPC_URLS[1] },
  { label: '1RPC', url: DEFAULT_ETH_RPC_URLS[2] },
  { label: 'dRPC', url: DEFAULT_ETH_RPC_URLS[3] },
];

/** 与 src/http-public.ts APP_HEADERS connect-src 精确同步的只读主网公开 RPC 源站白名单（无通配符）。 */
export const READONLY_MAINNET_RPC_ALLOWLIST_ORIGINS: ReadonlySet<string> = new Set(
  READONLY_MAINNET_RPC_PRESETS.map(p => new URL(p.url).origin),
);

const READONLY_RPC_ALLOWED_METHODS = new Set([
  'eth_chainId',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_call',
  'eth_getBalance',
  'eth_getTransactionReceipt',
]);

export function isValidReadOnlyRpcUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!validEthRpcUrl(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && READONLY_MAINNET_RPC_ALLOWLIST_ORIGINS.has(parsed.origin);
  } catch {
    return false;
  }
}

/**
 * 构造浏览器端独立只读以太坊 JSON-RPC 提供者（用于纯 Safe 无插件模式 L216 独立链上核验）。
 * 严格限定页面 CSP connect-src 精确白名单源站与只读方法，拒绝任何签名/发交易请求；credentials='omit'、redirect='error'、单次有界超时。
 */
export function createReadOnlyJsonRpcProvider(
  rpcUrl: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Eip1193Provider {
  const url = rpcUrl.trim();
  if (!isValidReadOnlyRpcUrl(url)) {
    throw new Error('纯 Safe 浏览器直连仅允许页面 CSP 白名单预设主网只读 RPC（PublicNode / LlamaRPC / 1RPC / dRPC）；如需使用自定义节点，请改用浏览器钱包插件（EIP-1193）');
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('当前运行环境不支持 fetch，无法连接独立只读 RPC');
  }
  const timeoutMs = Math.max(500, options.timeoutMs ?? 12_000);
  let seq = 0;

  return {
    async request({ method, params = [] }) {
      if (!READONLY_RPC_ALLOWED_METHODS.has(method)) {
        throw new Error(`独立只读 RPC 拒绝非只读方法：${method}`);
      }
      const id = ++seq;
      const ctrl = new AbortController();
      const timer = globalThis.setTimeout(() => ctrl.abort(), timeoutMs);
      let res: Response;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params: [...params] }),
          credentials: 'omit',
          redirect: 'error',
          signal: ctrl.signal,
        });
      } catch (err) {
        globalThis.clearTimeout(timer);
        if (ctrl.signal.aborted) {
          throw new Error('独立只读主网 RPC 请求超时，请切换其他预设节点或改用浏览器钱包插件核验');
        }
        throw new Error(
          `无法直连独立只读主网 RPC（节点不可达或受网络/CORS 限制）：请切换其他预设只读节点或连接浏览器钱包插件（EIP-1193）核验（${err instanceof Error ? err.message.slice(0, 80) : 'network error'}）`,
        );
      }
      try {
        if (!res.ok) {
          throw new Error(`独立只读主网 RPC 返回 HTTP ${res.status}`);
        }
        const json = await res.json() as {
          jsonrpc?: unknown;
          id?: unknown;
          result?: unknown;
          error?: { code?: unknown; message?: unknown };
        };
        if (!json || typeof json !== 'object' || json.jsonrpc !== '2.0' || json.id !== id) {
          throw new Error('独立只读主网 RPC 返回格式异常');
        }
        if (json.error) {
          const msg = typeof json.error.message === 'string' && json.error.message.trim()
            ? json.error.message.trim().slice(0, 160)
            : `RPC 错误 (${String(json.error.code ?? 'unknown')})`;
          throw new Error(msg);
        }
        return json.result;
      } finally {
        globalThis.clearTimeout(timer);
      }
    },
  };
}

const validEthAddress = (input: unknown) => normalizedApyxAddress(input) !== null;
const RAW_ETH_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const UINT256_MAX = (1n << 256n) - 1n;
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
export const ETH_MAINNET_CHAIN_HEX = '0x1';

class WrongNetworkReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WrongNetworkReceiptError';
  }
}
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

function isBrowserWindowLike(value: unknown): value is BrowserWindowLike {
  return typeof value === 'object' && value !== null && 'addEventListener' in value
    && typeof (value as { addEventListener?: unknown }).addEventListener === 'function';
}

function browserWindow(): BrowserWindowLike | null {
  const w: unknown = 'window' in globalThis ? Reflect.get(globalThis, 'window') : undefined;
  return isBrowserWindowLike(w) ? w : null;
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
  const legacyIdByProvider = new Map<Eip1193Provider, string>();

  const emit = () => onChange([...byId.values()]);

  const uniqueWalletId = (candidate: string): string => {
    if (!byId.has(candidate)) return candidate;
    let suffix = 1;
    while (byId.has(`${candidate}-${suffix}`)) suffix++;
    return `${candidate}-${suffix}`;
  };

  const register = (wallet: DiscoveredBrowserWallet, isLegacy = false) => {
    if (providersSeen.has(wallet.provider)) {
      // EIP-6963 异步广播到达时升级此前由 window.ethereum 同步兜底注册的占位项，保留精确钱包名称、uuid 与 rdns
      if (!isLegacy) {
        const legacyId = legacyIdByProvider.get(wallet.provider);
        if (legacyId !== undefined) {
          legacyIdByProvider.delete(wallet.provider);
          byId.delete(legacyId);
          const id = uniqueWalletId(wallet.id);
          byId.set(id, { ...wallet, id });
          emit();
        }
      }
      return;
    }
    providersSeen.add(wallet.provider);
    const id = uniqueWalletId(wallet.id);
    if (isLegacy) legacyIdByProvider.set(wallet.provider, id);
    byId.set(id, { ...wallet, id });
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
    register({ id, name: rawName, rdns: rawRdns, provider: detail.provider }, false);
  };

  win.addEventListener('eip6963:announceProvider', handleAnnounce);
  try {
    win.dispatchEvent(new Event('eip6963:requestProvider'));
  } catch { /* ignore */ }

  // 兜底检查 window.ethereum（同步与微任务后各扫一次，若后续 EIP-6963 异步到达则自动原地升级为精准名称与 rdns）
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
      }, true);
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
 * 发送前实时重查 eth_chainId === 0x1 与 eth_accounts[0]，显式写入 chainId: '0x1'，防止弹窗前用户切链或切号造成误签。
 */
async function assertBrowserSender(
  provider: Eip1193Provider,
  expectedFrom: string | null,
  rejectFrom: string | null | undefined | readonly (string | null | undefined)[],
): Promise<string> {
  const [chainRaw, accountsRaw] = await Promise.all([
    provider.request({ method: 'eth_chainId' }),
    provider.request({ method: 'eth_accounts' }),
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
  if (expectedFrom && !sameApyxAddress(activeLower, expectedFrom)) {
    throw new Error(`当前钱包账号（${activeLower}）与要求地址（${expectedFrom.toLowerCase()}）不一致，请在钱包内切换账号后重试`);
  }
  const rejectedList = Array.isArray(rejectFrom)
    ? rejectFrom
    : (rejectFrom ? [rejectFrom] : []);
  if (rejectedList.some(addr => {
    const trimmed = typeof addr === 'string' ? addr.trim() : '';
    return Boolean(trimmed && RAW_ETH_ADDR_RE.test(trimmed) && activeLower === trimmed.toLowerCase());
  })) {
    throw new Error('冷热分权拦截：当前连接的浏览器钱包地址与服务器 Operator 热钱包相同，请切换至冷钱包或独立钱包');
  }
  return activeLower;
}

function assertCalldataHex(data: string): void {
  if (!/^0x[0-9a-fA-F]+$/.test(data) || data.length % 2 !== 0) {
    throw new Error('交易 calldata 格式无效');
  }
}

async function requestBrowserTxHash(provider: Eip1193Provider, txObject: Record<string, string>): Promise<string> {
  const txHashRaw = await provider.request({
    method: 'eth_sendTransaction',
    params: [txObject],
  });
  if (typeof txHashRaw !== 'string' || !TX_HASH_RE.test(txHashRaw)) {
    throw new Error('浏览器钱包未返回有效的交易哈希');
  }
  return txHashRaw.toLowerCase();
}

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
  const activeLower = await assertBrowserSender(provider, params.expectedFrom, params.rejectFrom);
  if (typeof params.to !== 'string' || !validEthAddress(params.to) || params.to.toLowerCase() === ZERO_ADDR) {
    throw new Error('目标合约地址格式无效');
  }
  assertCalldataHex(params.data);
  let normalizedValue = '0x0';
  if (params.valueHex !== undefined) {
    const rawVal = typeof params.valueHex === 'string' ? params.valueHex.trim() : '';
    if (!/^0x[0-9a-fA-F]+$/.test(rawVal) || BigInt(rawVal) > UINT256_MAX) {
      throw new Error('交易附带 ETH 金额 valueHex 格式无效');
    }
    normalizedValue = `0x${BigInt(rawVal).toString(16)}`;
  }

  const txHash = await requestBrowserTxHash(provider, {
    from: activeLower,
    to: params.to.toLowerCase(),
    data: params.data,
    value: normalizedValue,
    chainId: ETH_MAINNET_CHAIN_HEX,
  });
  return { txHash, from: activeLower };
}

/** 读取账户在 pending 视图下的下一个 nonce（部署前用于预测 CREATE 地址）。 */
export async function readBrowserPendingNonce(provider: Eip1193Provider, address: string): Promise<number> {
  return readBrowserNonce(provider, address, 'pending');
}

/** 已上链（latest）的 nonce：大于某笔交易的 nonce 即说明该 nonce 已被某笔交易占用。 */
export async function readBrowserLatestNonce(provider: Eip1193Provider, address: string): Promise<number> {
  return readBrowserNonce(provider, address, 'latest');
}

async function readBrowserNonce(provider: Eip1193Provider, address: string, tag: 'pending' | 'latest'): Promise<number> {
  const target = normalizedApyxAddress(address);
  if (!target) throw new Error('地址格式无效');
  const raw = await provider.request({ method: 'eth_getTransactionCount', params: [target, tag] });
  if (typeof raw !== 'string' || !/^0x[0-9a-f]+$/i.test(raw)) throw new Error('钱包节点返回的 nonce 格式无效');
  const nonce = Number(BigInt(raw));
  if (!Number.isSafeInteger(nonce)) throw new Error('钱包节点返回的 nonce 超出范围');
  return nonce;
}

/** 读取已广播交易的发送方与 nonce（钱包可能自行改 nonce，以链上交易为准）。 */
export async function readBrowserTxSenderNonce(
  provider: Eip1193Provider,
  txHash: string,
): Promise<{ from: string; nonce: number } | null> {
  const raw = await provider.request({ method: 'eth_getTransactionByHash', params: [txHash] });
  if (!raw || typeof raw !== 'object') return null;
  const tx = raw as Record<string, unknown>;
  const from = normalizedApyxAddress(tx.from);
  if (!from || typeof tx.nonce !== 'string' || !/^0x[0-9a-f]+$/i.test(tx.nonce)) return null;
  const nonce = Number(BigInt(tx.nonce));
  return Number.isSafeInteger(nonce) ? { from, nonce } : null;
}

/** 经浏览器钱包发合约创建交易（无 to 字段、value = 0），校验链号、账号与冷热分权。 */
export async function sendBrowserDeployTx(
  provider: Eip1193Provider,
  params: {
    expectedFrom: string;
    rejectFrom?: readonly (string | null | undefined)[];
    data: string;
    /** 全部本地校验通过、即将调用 eth_sendTransaction 前回调（用于先落「意图记录」，结果未知时不重发）。 */
    onBeforeSend?: (from: string) => void;
  },
): Promise<{ txHash: string; from: string }> {
  const activeLower = await assertBrowserSender(provider, params.expectedFrom, params.rejectFrom);
  assertCalldataHex(params.data);
  params.onBeforeSend?.(activeLower);
  const txHash = await requestBrowserTxHash(provider, {
    from: activeLower,
    data: params.data,
    value: '0x0',
    chainId: ETH_MAINNET_CHAIN_HEX,
  });
  return { txHash, from: activeLower };
}

/** 经浏览器钱包节点读取合约运行码（必须为以太坊主网）。 */
export async function readBrowserCode(
  provider: Eip1193Provider,
  address: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const target = normalizedApyxAddress(address);
  if (!target) throw new Error('地址格式无效');
  const timeoutMs = options.timeoutMs ?? 15_000;
  const [chainRaw, codeRaw] = await Promise.all([
    raceWithTimeoutAndSignal(provider.request({ method: 'eth_chainId' }), timeoutMs, options.signal),
    raceWithTimeoutAndSignal(provider.request({ method: 'eth_getCode', params: [target, 'latest'] }), timeoutMs, options.signal),
  ]);
  if (normalizeChainIdHex(chainRaw) !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error('钱包节点须为以太坊主网（chainId = 1）');
  }
  if (typeof codeRaw !== 'string' || !/^0x([0-9a-f]{2})*$/i.test(codeRaw)) {
    throw new Error('钱包节点返回的合约代码格式无效');
  }
  return codeRaw.toLowerCase();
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
    const parsedBlock = Number(BigInt(receipt.blockNumber));
    if (Number.isSafeInteger(parsedBlock) && parsedBlock >= 0) blockNumber = parsedBlock;
  } else if (typeof receipt.blockNumber === 'number' && Number.isSafeInteger(receipt.blockNumber) && receipt.blockNumber >= 0) {
    blockNumber = receipt.blockNumber;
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
    throw new WrongNetworkReceiptError(`当前浏览器钱包网络为 ${chainIdLabel(chainIdHex)}，请先切换至以太坊主网（chainId = 1）后再核对交易回执`);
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
    } catch (err) {
      if (options.signal?.aborted) throw new Error('已取消交易状态轮询');
      if (err instanceof WrongNetworkReceiptError) throw err;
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

function isStorageLike(value: unknown): value is StorageLike {
  return typeof value === 'object' && value !== null && 'getItem' in value
    && typeof (value as { getItem?: unknown }).getItem === 'function';
}

function browserSessionStorage(): StorageLike | null {
  try {
    const s: unknown = 'sessionStorage' in globalThis ? Reflect.get(globalThis, 'sessionStorage') : undefined;
    return isStorageLike(s) ? s : null;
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
    if (!TX_HASH_RE.test(record.txHash) || !validEthAddress(record.from)) return;
    const normalized: PendingBrowserTxRecord = {
      txHash: record.txHash.toLowerCase(),
      kind: 'owner_action',
      label: record.label,
      from: record.from.toLowerCase(),
      startedAt: record.startedAt,
      ...(record.vaultAddress && validEthAddress(record.vaultAddress) ? { vaultAddress: record.vaultAddress.toLowerCase() } : {}),
    };
    const key = pendingTxStorageKey(namespace);
    store?.setItem(key, JSON.stringify(normalized));
  } catch { /* ignore */ }
}

export function readPendingBrowserTx(scope?: PendingBrowserTxScope, namespace?: string): PendingBrowserTxRecord | null {
  try {
    const store = browserSessionStorage();
    const key = pendingTxStorageKey(namespace);
    const raw = store?.getItem(key) ?? null;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      typeof parsed.txHash === 'string' && TX_HASH_RE.test(parsed.txHash)
      && parsed.kind === 'owner_action'
      && typeof parsed.label === 'string'
      && typeof parsed.from === 'string' && validEthAddress(parsed.from)
      && typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
    ) {
      if (Date.now() - parsed.startedAt > 30 * 60_000) {
        store?.removeItem(key);
        return null;
      }
      const vaultAddress = typeof parsed.vaultAddress === 'string' && validEthAddress(parsed.vaultAddress)
        ? parsed.vaultAddress.toLowerCase()
        : undefined;
      if (scope?.kind && parsed.kind !== scope.kind) return null;
      if (scope?.vaultAddress && !sameApyxAddress(vaultAddress, scope.vaultAddress)) return null;
      return {
        txHash: parsed.txHash.toLowerCase(),
        kind: 'owner_action',
        label: parsed.label,
        from: parsed.from.toLowerCase(),
        startedAt: parsed.startedAt,
        ...(vaultAddress ? { vaultAddress } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearPendingBrowserTx(namespace?: string): void {
  try {
    browserSessionStorage()?.removeItem(pendingTxStorageKey(namespace));
  } catch { /* ignore */ }
}

/** 经浏览器钱包或独立只读主网 RPC 实时读取金库主网原生 ETH 余额（wei），不信任服务端回报值。 */
export async function readOnchainEthBalanceWei(
  provider: Eip1193Provider,
  address: string,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const target = normalizedApyxAddress(address);
  if (!target) throw new Error('地址格式无效');
  const timeoutMs = options.timeoutMs ?? 12_000;
  const [chainRaw, balanceRaw] = await Promise.all([
    raceWithTimeoutAndSignal(provider.request({ method: 'eth_chainId' }), timeoutMs, options.signal),
    raceWithTimeoutAndSignal(provider.request({ method: 'eth_getBalance', params: [target, 'latest'] }), timeoutMs, options.signal),
  ]);
  if (normalizeChainIdHex(chainRaw) !== ETH_MAINNET_CHAIN_HEX) {
    throw new Error('节点须为以太坊主网（chainId = 1）');
  }
  if (typeof balanceRaw !== 'string' || !/^0x[0-9a-f]+$/i.test(balanceRaw)) {
    throw new Error('主网节点返回的 ETH 余额格式无效');
  }
  return BigInt(balanceRaw).toString();
}
