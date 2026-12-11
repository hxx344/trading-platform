// 币种阶段与见顶见底研判（tokenRegime）常量、链配置、内置 CEX 种子库与安全校验工具（docs/token-regime.md）。
// 零 node:* 依赖，前后端与测试可直接共用。
import { DEFAULT_ETH_RPC_URLS, rpcEndpointLabel } from '../apyx/contracts.ts';

export const TOKEN_REGIME_DB_FILE = 'token-regime.sqlite';
export const TOKEN_REGIME_MAX_WATCHED = 20;

export const TOKEN_REGIME_SUPPORTED_CHAINS = [1, 56, 8453] as const;
export type TokenRegimeChainId = (typeof TOKEN_REGIME_SUPPORTED_CHAINS)[number];

export interface TokenRegimeChainMeta {
  chainId: TokenRegimeChainId;
  name: string;
  short: string;
  dexScreenerChain: 'ethereum' | 'bsc' | 'base';
  llamaChain: 'ethereum' | 'bsc' | 'base';
  defaultBlockscoutUrl: string | null;
  blockTimeSec: number;
}

export const TOKEN_REGIME_CHAIN_META: Readonly<Record<TokenRegimeChainId, TokenRegimeChainMeta>> = {
  1: {
    chainId: 1,
    name: 'Ethereum',
    short: 'ETH',
    dexScreenerChain: 'ethereum',
    llamaChain: 'ethereum',
    defaultBlockscoutUrl: 'https://eth.blockscout.com',
    blockTimeSec: 12,
  },
  56: {
    chainId: 56,
    name: 'BNB Smart Chain',
    short: 'BSC',
    dexScreenerChain: 'bsc',
    llamaChain: 'bsc',
    // BSC 无官方免费 Blockscout 托管实例，默认直接走公共 RPC + Multicall3（用户配置自建实例除外）。
    defaultBlockscoutUrl: null,
    blockTimeSec: 3,
  },
  8453: {
    chainId: 8453,
    name: 'Base',
    short: 'Base',
    dexScreenerChain: 'base',
    llamaChain: 'base',
    defaultBlockscoutUrl: 'https://base.blockscout.com',
    blockTimeSec: 2,
  },
};

export const DEFAULT_BSC_RPC_URLS = [
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc.drpc.org',
  'https://1rpc.io/bnb',
] as const;

export const DEFAULT_BASE_RPC_URLS = [
  'https://base-rpc.publicnode.com',
  'https://mainnet.base.org',
  'https://base.drpc.org',
  'https://1rpc.io/base',
] as const;

export const CHAIN_RPC_URLS: Readonly<Record<TokenRegimeChainId, readonly string[]>> = {
  1: DEFAULT_ETH_RPC_URLS,
  56: DEFAULT_BSC_RPC_URLS,
  8453: DEFAULT_BASE_RPC_URLS,
};

export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** 公共 RPC eth_getLogs 严格分片常量（40 块/片、2 块重叠、单轮每链最多 3 片 = 120 块）。 */
export const TOKEN_REGIME_LOG_CHUNK_BLOCKS = 40;
export const TOKEN_REGIME_LOG_OVERLAP_BLOCKS = 2;
export const TOKEN_REGIME_LOG_MAX_CHUNKS_PER_POLL = 3;
export const TOKEN_REGIME_LOG_COLD_START_LOOKBACK_BLOCKS = 300;

export const ADDRESS_TAG_TYPES = [
  'cex_hot',
  'cex_cold',
  'market_maker',
  'treasury',
  'dex_pool',
  'burn_lock',
  'whale',
] as const;
export type AddressTagType = (typeof ADDRESS_TAG_TYPES)[number];

export const ADDRESS_TAG_LABELS: Readonly<Record<AddressTagType, string>> = {
  cex_hot: '交易所热钱包',
  cex_cold: '交易所冷钱包',
  market_maker: '做市商',
  treasury: '生态金库/团队',
  dex_pool: 'DEX 池/路由',
  burn_lock: '黑洞/锁仓质押',
  whale: '重点大户',
};

export const UNLOCK_CATEGORIES = [
  'airdrop',
  'vc_investor',
  'public_sale',
  'mining_incentive',
  'ecosystem',
  'foundation',
  'reserve',
  'team_locked',
] as const;
export type UnlockCategory = (typeof UNLOCK_CATEGORIES)[number];
export type UnlockPressureClass = 'external_real' | 'internal_nominal';

export const UNLOCK_CATEGORY_LABELS: Readonly<Record<UnlockCategory, string>> = {
  airdrop: '空投/积分兑付',
  vc_investor: '分散 VC / 私募',
  public_sale: '公募/打新解锁',
  mining_incentive: '挖矿/激励产出',
  ecosystem: '生态基金',
  foundation: '基金会',
  reserve: '国库储备',
  team_locked: '多签锁仓/内部留存',
};

export function unlockPressureClass(category: UnlockCategory): UnlockPressureClass {
  if (
    category === 'airdrop'
    || category === 'vc_investor'
    || category === 'public_sale'
    || category === 'mining_incentive'
  ) {
    return 'external_real';
  }
  return 'internal_nominal';
}

export interface BuiltinCexSeed {
  chainId: TokenRegimeChainId;
  address: string;
  tagType: 'cex_hot' | 'cex_cold';
  label: string;
  exchangeName: string;
}

/** 常见公开交易所热/冷钱包种子（只读预置，标记为 builtin，供页面与链上归因自动识别）。 */
export const BUILTIN_CEX_SEEDS: readonly BuiltinCexSeed[] = [
  // Ethereum Mainnet (1)
  { chainId: 1, address: '0x28c6c06298d514db089934071355e5743bf21d60', tagType: 'cex_hot', label: 'Binance 14 (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 1, address: '0x21a31ee1afc51d94c2efccaa2092ad1028285549', tagType: 'cex_hot', label: 'Binance 15 (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 1, address: '0xdfd5293d8e347dfe59e90efd55b2956a1343963d', tagType: 'cex_hot', label: 'Binance 16 (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 1, address: '0x56eddb7aa87536c09ccc2793473599fd21a8b17f', tagType: 'cex_hot', label: 'Binance 17 (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 1, address: '0xf977814e90da44bfa03b6295a0616a897441acec', tagType: 'cex_cold', label: 'Binance 8 Cold (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 1, address: '0x6cc5f688a315f3dc28a7781717a9a798a59fda7b', tagType: 'cex_hot', label: 'OKX Hot (内置 CEX 种子)', exchangeName: 'OKX' },
  { chainId: 1, address: '0x98ec059dc3adfbdd63429454aeb0c990fba4a128', tagType: 'cex_hot', label: 'OKX 2 (内置 CEX 种子)', exchangeName: 'OKX' },
  { chainId: 1, address: '0xf89d7b9c864f589bbf53a82105107622b35eaa40', tagType: 'cex_hot', label: 'Bybit Hot (内置 CEX 种子)', exchangeName: 'Bybit' },
  { chainId: 1, address: '0x0d0707963952f2fba59dd06f2b425ace40b492fe', tagType: 'cex_hot', label: 'Gate.io Hot (内置 CEX 种子)', exchangeName: 'Gate' },
  { chainId: 1, address: '0x1ab4973a48dc892cd9971ece8e01dcc7688f8f23', tagType: 'cex_hot', label: 'Bitget Hot (内置 CEX 种子)', exchangeName: 'Bitget' },
  // BNB Smart Chain (56)
  { chainId: 56, address: '0x8894e0a0c962cb723c1976a4421c95949be2d4e3', tagType: 'cex_hot', label: 'Binance Hot 6 BSC (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 56, address: '0xe2fc31f816a9b94326492132018c3aecc4a93ae1', tagType: 'cex_hot', label: 'Binance Hot 7 BSC (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 56, address: '0xf977814e90da44bfa03b6295a0616a897441acec', tagType: 'cex_cold', label: 'Binance 8 Cold BSC (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 56, address: '0x0d0707963952f2fba59dd06f2b425ace40b492fe', tagType: 'cex_hot', label: 'Gate.io Hot BSC (内置 CEX 种子)', exchangeName: 'Gate' },
  { chainId: 56, address: '0xf89d7b9c864f589bbf53a82105107622b35eaa40', tagType: 'cex_hot', label: 'Bybit Hot BSC (内置 CEX 种子)', exchangeName: 'Bybit' },
  // Base (8453)
  { chainId: 8453, address: '0x3304e22ddaa22bcdc5fca2269b418046ae7b566a', tagType: 'cex_hot', label: 'Binance Hot Base (内置 CEX 种子)', exchangeName: 'Binance' },
  { chainId: 8453, address: '0x0d0707963952f2fba59dd06f2b425ace40b492fe', tagType: 'cex_hot', label: 'Gate.io Hot Base (内置 CEX 种子)', exchangeName: 'Gate' },
  { chainId: 8453, address: '0xf89d7b9c864f589bbf53a82105107622b35eaa40', tagType: 'cex_hot', label: 'Bybit Hot Base (内置 CEX 种子)', exchangeName: 'Bybit' },
];

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9_-]{0,23}$/;
const URL_QUERY_RE = /https?:\/\/[^\s"'<>]+/g;
const LONG_HEX_RE = /0x[0-9a-fA-F]{40,}/g;

export function isSupportedChainId(value: unknown): value is TokenRegimeChainId {
  return value === 1 || value === 56 || value === 8453;
}

export function isValidEvmAddress(value: unknown): value is string {
  return typeof value === 'string' && EVM_ADDRESS_RE.test(value.trim());
}

export function normalizeEvmAddress(address: string): string {
  return address.trim().toLowerCase();
}

export function normalizeSymbol(raw: string): string {
  const upper = raw.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  return upper;
}

export function isValidSymbol(value: unknown): value is string {
  return typeof value === 'string' && SYMBOL_RE.test(value.trim().toUpperCase());
}

export function isValidAddressTagType(value: unknown): value is AddressTagType {
  return typeof value === 'string' && (ADDRESS_TAG_TYPES as readonly string[]).includes(value);
}

export function isValidUnlockCategory(value: unknown): value is UnlockCategory {
  return typeof value === 'string' && (UNLOCK_CATEGORIES as readonly string[]).includes(value);
}

export function shortHex(hex: string, head = 6, tail = 4): string {
  const clean = hex.trim();
  if (clean.length <= head + tail + 1) return clean;
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === '::1' || host === '::' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:')) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function validBlockscoutUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash || parsed.search) return false;
  if (parsed.protocol !== 'https:' || !parsed.hostname) return false;
  return !isPrivateOrLoopbackHost(parsed.hostname);
}

export function sanitizeTokenRegimeError(input: unknown, fallback = '读取失败'): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : '';
  if (!raw.trim()) return fallback;
  const cleaned = raw
    .replace(URL_QUERY_RE, '[url]')
    .replace(LONG_HEX_RE, m => shortHex(m))
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

export function chainIdFromDexScreener(chainId: string | null | undefined): TokenRegimeChainId | null {
  if (!chainId) return null;
  const lower = chainId.trim().toLowerCase();
  if (lower === 'ethereum' || lower === 'eth') return 1;
  if (lower === 'bsc' || lower === 'bnb') return 56;
  if (lower === 'base') return 8453;
  return null;
}

export { rpcEndpointLabel };
