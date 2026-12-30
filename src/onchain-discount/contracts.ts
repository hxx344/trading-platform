// Top 100 链上折价与「砸盘 vs 超发」归因监控（onchainDiscount）常量、链配置与校验工具（docs/onchain-discount.md）。
// 零 node:* 依赖，供后端、只读投影与前端共用。
import { DEFAULT_ETH_RPC_URLS, rpcEndpointLabel } from '../apyx/contracts.ts';
import type {
  AttributionVerdict,
  DetailTimeRange,
  OnchainAssetCategory,
  OnchainDiscountChainId,
  OnchainDiscountEvmChainId,
} from './types.ts';

export const ONCHAIN_DISCOUNT_DB_FILE = 'onchain-discount.sqlite';
export const ONCHAIN_DISCOUNT_MAX_CUSTOM_TARGETS = 50;
export const ONCHAIN_DISCOUNT_POLL_INTERVAL_MS = 60_000;
export const ONCHAIN_DISCOUNT_TOP100_TTL_MS = 30 * 60_000;
export const ONCHAIN_DISCOUNT_DIRECTORY_TTL_MS = 24 * 60 * 60_000;
export const ONCHAIN_DISCOUNT_SNAPSHOT_STALE_MS = 5 * 60_000;
export const ONCHAIN_DISCOUNT_MAX_FUTURE_SKEW_MS = 30_000;
export const ONCHAIN_DISCOUNT_MIN_POOL_LIQUIDITY_USD = 10_000;
export const ONCHAIN_DISCOUNT_MIN_SPOT_VOLUME_24H_USD = 100_000;
export const ONCHAIN_DISCOUNT_TRIGGER_DISCOUNT_PCT = 1.5;

export const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const ZERO_TOPIC_ADDRESS = '0x0000000000000000000000000000000000000000000000000000000000000000';
export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/** 经 keccak256 核验的只读选择器。 */
export const ONCHAIN_DISCOUNT_SELECTORS = {
  totalSupply: '0x18160ddd',
  decimals: '0x313ce567',
  paused: '0x5c975abb',
  stEthPerToken: '0x035faf82',
  getExchangeRate: '0xe6aa216c',
  exchangeRate: '0x3ba0b9a9',
  getRate: '0x679aefce',
  convertToAssets: '0x07a2d13a',
  getPooledAvaxByShares: '0x4a36d6c1',
  convertSnBnbToBnb: '0xce6298e1',
  pricePerShare: '0x99530b06',
} as const;

export const SUPPORTED_EVM_CHAINS: readonly OnchainDiscountEvmChainId[] = [1, 42161, 8453, 56, 43114] as const;
export const SUPPORTED_CHAINS: readonly OnchainDiscountChainId[] = [1, 42161, 8453, 56, 43114, 'solana'] as const;

export interface ChainConfig {
  readonly chainId: OnchainDiscountChainId;
  readonly name: string;
  readonly short: string;
  readonly isEvm: boolean;
  readonly dexScreenerChain: 'ethereum' | 'arbitrum' | 'base' | 'bsc' | 'avalanche' | 'solana';
  readonly geckoTerminalNetwork: 'eth' | 'arbitrum' | 'base' | 'bsc' | 'avax' | 'solana';
  readonly coingeckoPlatform: 'ethereum' | 'arbitrum-one' | 'base' | 'binance-smart-chain' | 'avalanche' | 'solana';
  readonly blockTimeSec: number;
  /** 单次 Mint 日志分片默认跨度（块数）。 */
  readonly logChunkBlocks: number;
  /** 单次按需取证回看目标跨度（约 1 小时）。 */
  readonly lookback1hBlocks: number;
}

export const CHAIN_CONFIGS: Readonly<Record<OnchainDiscountChainId, ChainConfig>> = {
  1: {
    chainId: 1,
    name: 'Ethereum',
    short: 'ETH',
    isEvm: true,
    dexScreenerChain: 'ethereum',
    geckoTerminalNetwork: 'eth',
    coingeckoPlatform: 'ethereum',
    blockTimeSec: 12,
    logChunkBlocks: 80,
    lookback1hBlocks: 300,
  },
  42161: {
    chainId: 42161,
    name: 'Arbitrum One',
    short: 'ARB',
    isEvm: true,
    dexScreenerChain: 'arbitrum',
    geckoTerminalNetwork: 'arbitrum',
    coingeckoPlatform: 'arbitrum-one',
    blockTimeSec: 0.25,
    logChunkBlocks: 3_000,
    lookback1hBlocks: 14_400,
  },
  8453: {
    chainId: 8453,
    name: 'Base',
    short: 'Base',
    isEvm: true,
    dexScreenerChain: 'base',
    geckoTerminalNetwork: 'base',
    coingeckoPlatform: 'base',
    blockTimeSec: 2,
    logChunkBlocks: 400,
    lookback1hBlocks: 1_800,
  },
  56: {
    chainId: 56,
    name: 'BNB Smart Chain',
    short: 'BSC',
    isEvm: true,
    dexScreenerChain: 'bsc',
    geckoTerminalNetwork: 'bsc',
    coingeckoPlatform: 'binance-smart-chain',
    blockTimeSec: 3,
    logChunkBlocks: 300,
    lookback1hBlocks: 1_200,
  },
  43114: {
    chainId: 43114,
    name: 'Avalanche C-Chain',
    short: 'AVAX',
    isEvm: true,
    dexScreenerChain: 'avalanche',
    geckoTerminalNetwork: 'avax',
    coingeckoPlatform: 'avalanche',
    blockTimeSec: 2,
    logChunkBlocks: 400,
    lookback1hBlocks: 1_800,
  },
  solana: {
    chainId: 'solana',
    name: 'Solana',
    short: 'SOL',
    isEvm: false,
    dexScreenerChain: 'solana',
    geckoTerminalNetwork: 'solana',
    coingeckoPlatform: 'solana',
    blockTimeSec: 0.4,
    logChunkBlocks: 0,
    lookback1hBlocks: 0,
  },
};

export const DEFAULT_ARBITRUM_RPC_URLS = [
  'https://arbitrum-one-rpc.publicnode.com',
  'https://arb1.arbitrum.io/rpc',
  'https://arbitrum.drpc.org',
] as const;

export const DEFAULT_BASE_RPC_URLS = [
  'https://base-rpc.publicnode.com',
  'https://mainnet.base.org',
  'https://base.drpc.org',
] as const;

export const DEFAULT_BSC_RPC_URLS = [
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc.drpc.org',
] as const;

export const DEFAULT_AVAX_RPC_URLS = [
  'https://avalanche-c-chain-rpc.publicnode.com',
  'https://api.avax.network/ext/bc/C/rpc',
  'https://avalanche.drpc.org',
] as const;

export const DEFAULT_SOLANA_RPC_URLS = [
  'https://solana-rpc.publicnode.com',
  'https://api.mainnet-beta.solana.com',
] as const;

export const DEFAULT_CHAIN_RPC_URLS: Readonly<Record<OnchainDiscountChainId, readonly string[]>> = {
  1: DEFAULT_ETH_RPC_URLS,
  42161: DEFAULT_ARBITRUM_RPC_URLS,
  8453: DEFAULT_BASE_RPC_URLS,
  56: DEFAULT_BSC_RPC_URLS,
  43114: DEFAULT_AVAX_RPC_URLS,
  solana: DEFAULT_SOLANA_RPC_URLS,
};

export const ASSET_CATEGORIES: readonly OnchainAssetCategory[] = [
  'canonical_onchain',
  'wrapped',
  'bridged',
  'lst_exchange_rate',
  'lst_rebasing',
  'stablecoin',
] as const;

/** 自定义标的允许选择的资产类别（汇率型 LST 需要白名单链上汇率规格，仅内置精选支持）。 */
export const CUSTOM_TARGET_CATEGORIES: readonly OnchainAssetCategory[] = [
  'canonical_onchain',
  'wrapped',
  'bridged',
  'lst_rebasing',
  'stablecoin',
] as const;

export const ASSET_CATEGORY_LABELS: Readonly<Record<OnchainAssetCategory, string>> = {
  canonical_onchain: '链上原生币',
  wrapped: '包装币 (Wrap)',
  bridged: '跨链桥资产',
  lst_exchange_rate: '质押币 (汇率型 LST)',
  lst_rebasing: '质押币 (Rebase LST)',
  stablecoin: '稳定币',
};

export const ATTRIBUTION_VERDICTS: readonly AttributionVerdict[] = [
  'normal',
  'dump',
  'mint_and_dump',
  'overmint',
  'rate_anomaly',
  'inconclusive',
] as const;

export const ALERTABLE_VERDICTS: readonly Exclude<AttributionVerdict, 'normal'>[] = [
  'overmint',
  'mint_and_dump',
  'rate_anomaly',
  'dump',
  'inconclusive',
] as const;

export const VERDICT_LABELS: Readonly<Record<AttributionVerdict, string>> = {
  normal: '正常锚定',
  dump: '纯砸盘折价',
  mint_and_dump: '增发+砸盘',
  overmint: '疑似超发',
  rate_anomaly: 'LST 汇率/合约异常',
  inconclusive: '折价·待核实',
};

export const VERDICT_SEVERITY_RANK: Readonly<Record<AttributionVerdict, number>> = {
  normal: 0,
  inconclusive: 1,
  dump: 2,
  rate_anomaly: 3,
  mint_and_dump: 4,
  overmint: 5,
};

export const DETAIL_TIME_RANGES: readonly DetailTimeRange[] = ['6h', '24h', '7d', '14d'] as const;

export const DETAIL_RANGE_MS: Readonly<Record<DetailTimeRange, number>> = {
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
  '7d': 7 * 24 * 3_600_000,
  '14d': 14 * 24 * 3_600_000,
};

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SYMBOL_RE = /^[A-Z0-9][A-Z0-9._-]{0,23}$/;
export const TARGET_ID_RE = /^[a-zA-Z0-9_.:-]{2,96}$/;
const URL_RE = /https?:\/\/[^\s"'<>]+/g;
const LONG_HEX_RE = /0x[0-9a-fA-F]{40,}/g;

export function isSupportedEvmChainId(value: unknown): value is OnchainDiscountEvmChainId {
  return value === 1 || value === 42161 || value === 8453 || value === 56 || value === 43114;
}

export function isSupportedChainId(value: unknown): value is OnchainDiscountChainId {
  return value === 'solana' || isSupportedEvmChainId(value);
}

export function isValidAssetCategory(value: unknown): value is OnchainAssetCategory {
  return typeof value === 'string' && (ASSET_CATEGORIES as readonly string[]).includes(value);
}

export function isValidDetailRange(value: unknown): value is DetailTimeRange {
  return typeof value === 'string' && (DETAIL_TIME_RANGES as readonly string[]).includes(value);
}

export function isValidTokenAddress(chainId: OnchainDiscountChainId, address: unknown): address is string {
  if (typeof address !== 'string') return false;
  const trimmed = address.trim();
  return chainId === 'solana' ? SOLANA_ADDRESS_RE.test(trimmed) : EVM_ADDRESS_RE.test(trimmed);
}

export function normalizeTokenAddress(chainId: OnchainDiscountChainId, address: string): string {
  const trimmed = address.trim();
  return chainId === 'solana' ? trimmed : trimmed.toLowerCase();
}

export function normalizeSymbol(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '');
}

export function isValidSymbol(value: unknown): value is string {
  return typeof value === 'string' && SYMBOL_RE.test(value.trim().toUpperCase());
}

export function buildTargetId(
  origin: 'curated' | 'auto_top100' | 'custom',
  chainId: OnchainDiscountChainId,
  tokenAddress: string,
): string {
  const norm = normalizeTokenAddress(chainId, tokenAddress);
  const addrKey = chainId === 'solana' ? norm.slice(0, 14) : norm.slice(2, 16);
  return `${origin}:${String(chainId)}:${addrKey}`;
}

export function shortAddress(address: string, head = 6, tail = 4): string {
  const clean = address.trim();
  if (clean.length <= head + tail + 1) return clean;
  return `${clean.slice(0, head)}…${clean.slice(-tail)}`;
}

export function sanitizeOnchainDiscountError(input: unknown, fallback = '读取失败'): string {
  const raw = input instanceof Error ? input.message : typeof input === 'string' ? input : '';
  if (!raw.trim()) return fallback;
  const cleaned = raw
    .replace(URL_RE, '[url]')
    .replace(LONG_HEX_RE, m => shortAddress(m))
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

export { rpcEndpointLabel };
