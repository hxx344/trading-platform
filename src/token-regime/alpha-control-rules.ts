// Binance Alpha 新币高控盘识别（45–90 天）纯函数规则引擎与共享契约（alpha-control-plan.md 第 2/3/7 节）。
// 严格零 node:* 依赖；共享类型、常量与零地址纯函数拆分于 alpha-control-types.ts 供前端隔离引用。
import {
  BUILTIN_CEX_SEEDS,
  isSupportedChainId,
  isValidEvmAddress,
  normalizeEvmAddress,
  shortHex,
  type TokenRegimeChainId,
} from './contracts.ts';
import {
  ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS,
  ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS,
  ALPHA_CONTROL_TRACK_MAX_AGE_DAYS,
  createEmptyAlphaBuckets,
  createUnknownAlphaSecurity,
  type AlphaControlBuckets,
  type AlphaControlCycle,
  type AlphaControlEvidence,
  type AlphaControlEvidenceDimension,
  type AlphaControlEvidenceStance,
  type AlphaControlKrwSummary,
  type AlphaControlPerpSummary,
  type AlphaControlRecord,
  type AlphaControlSecurity,
  type AlphaControlTier,
  type AlphaControlUnlockLinkage,
  type AlphaControlVerdict,
  type AlphaGateCode,
  type AlphaHolderBucket,
  type AlphaHolderPreviewItem,
  type AlphaListingStatus,
  type AlphaPenetrationStatus,
  type AlphaSecurityVerdict,
  type AlphaTrackPool,
  type AlphaVetoCode,
  type AlphaWindowStage,
} from './alpha-control-types.ts';

export * from './alpha-control-types.ts';

/** 实盘跨币碰撞铁证：高频通用冷托管池/Alpha 路由，一律归桶 3B，绝不计入控盘硬锁。 */
export const ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY: Readonly<Record<string, string>> = Object.freeze({
  '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3': 'Binance Alpha / 多币冷托管池',
  '0xa486129b72bdc5ac27949c3bd5dfc06fb9f32f93': '多币 Alpha 冷钱包',
  '0xcd89bdcc2e64dcbc0a3c5ac9a85a8c611dd3e7c3': '多币做市商冷钱包',
  '0x73d8bd54f7cf5fab43fe4ef40a62d390644946db': 'Binance Alpha Router Proxy',
});

/** 实盘实锤韩所冷/热钱包地址种子，一律归桶 3A（100% 外部散户抛压扣除）。 */
export const ALPHA_CONTROL_KNOWN_KOREAN_CEX: Readonly<Record<string, string>> = Object.freeze({
  '0xe1ccd4e89cd4f838c7f79853a25197ec8b78dd76': 'Upbit Cold (实证种子)',
  '0x6213c1e919faca1cfad1e88db0b9c04fe188ed9c': 'Upbit Cold (实证种子)',
  '0x3c5316540c062c52123c7c6c3a64730961490c67': 'Upbit Cold (实证种子)',
  '0x45085c845841b79854935f52c7b3c40a5822cb11': 'Bithumb Cold (实证种子)',
  '0xa72898842133eeab1bf562fd8570828be525ff9f': 'Bithumb Cold (实证种子)',
  '0x264ca83c4dfb441608e19bdc8b63290fbcd57f34': 'Bithumb Hot (实证种子)',
  '0x970dd230acf3f8bb7160267c1158ea58090bb1bb': 'Upbit Deposit/Withdraw (实证种子)',
});

/** 韩所已知供资父地址前缀（EVM 大小写无关，Solana 区分大小写）。 */
export const ALPHA_CONTROL_KOREAN_FUNDING_EVM_PREFIXES = [
  '0x26ef8a59',
  '0x970dd230',
  '0x4c18e3a2',
] as const;

export const ALPHA_CONTROL_KOREAN_FUNDING_SOL_PREFIXES = [
  'GPYfKEYzwR',
  'Dj7qDFG4Zn',
] as const;

export const ALPHA_CONTROL_BURN_ADDRESSES: ReadonlySet<string> = new Set([
  '0x000000000000000000000000000000000000dead',
  '0x0000000000000000000000000000000000000000',
  '0x0000000000000000000000000000000000000001',
  '0x0000000000000000000000000000000000000002',
  '0xdead000000000000000042069420694206942069',
  '11111111111111111111111111111111',
]);

const BUILTIN_GLOBAL_CEX_ADDR_SET: ReadonlySet<string> = new Set(
  BUILTIN_CEX_SEEDS.map(s => normalizeEvmAddress(s.address)),
);

const STABLE_OR_WRAPPED_SYMBOLS: ReadonlySet<string> = new Set([
  'USDT',
  'USDC',
  'FDUSD',
  'USDE',
  'USDS',
  'DAI',
  'TUSD',
  'USDD',
  'PYUSD',
  'USD1',
  'RLUSD',
  'BUSD',
  'EURC',
  'EURT',
  'PAXG',
  'XAUT',
  'BTC',
  'WBTC',
  'BTCB',
  'CBBTC',
  'ETH',
  'WETH',
  'STETH',
  'WSTETH',
  'CBETH',
  'BNB',
  'WBNB',
  'SOL',
  'WSOL',
]);

export const KRW_CEX_TAG_REGEX = /\b(upbit|bithumb|coinone|korbit|gopax)\b/i;
export const BRIDGE_TAG_REGEX = /\b(bridge|wormhole|layerzero|oft|portal|lockbox|ccip|gateway|escrow|omni|hyperlane|stargate|axelar)\b/i;
export const RETAIL_GLOBAL_CEX_TAG_REGEX = /\b(robinhood|coinbase|kraken|btcturk|bitvavo)\b/i;
export const GLOBAL_CEX_TAG_REGEX = /\b(binance|okx|okex|bybit|bitget|gate\.io|gateio|gate|kucoin|mexc|htx|huobi|coinbase|kraken|robinhood|btcturk|bitvavo|crypto\.com|whitebit|lbank|bingx|poloniex)\b/i;
export const DEX_LP_TAG_REGEX = /\b(uniswap|pancake|pancakeswap|aerodrome|raydium|orca|meteora|curve|sushi|sushiswap|camelot|velodrome|cetus|turbos|bluefin|aftermath|flowx|deepbook|kriya|jupiter|pump\.?fun|pool|liquidity)\b/i;
export const BURN_TAG_REGEX = /\b(burn|dead|null)\b/i;
const ROBINHOOD_RE = /robinhood/i;
const ZERO_BURN_EVM_RE = /^0x0{36}[0-9a-f]{4}$/i;

export interface AlphaG0FilterInput {
  symbol: string;
  name?: string | null;
  chainIdRaw?: string | null;
  chainName?: string | null;
  stockState?: boolean | null;
  rwaInfo?: unknown;
  fullyDelisted?: boolean | null;
}

export interface AlphaRawHolderInput {
  address: string;
  pct: number;
  amount?: number | null;
  label?: string | null;
  tags?: readonly string[];
  fundingSource?: string | null;
  fundingSourceAddress?: string | null;
  createTimeMs?: number | null;
  isContract?: boolean | null;
  nonce?: number | null;
}

export interface ClassifyAlphaHolderBucketsInput {
  chainNorm: string;
  evmChainId: TokenRegimeChainId | null;
  holders: readonly AlphaRawHolderInput[];
  penetrationSource: 'okx_web3_rpc' | 'okx_web3' | 'goplus_fallback' | 'none';
  rpcAttempted: boolean;
  rpcSucceeded: boolean;
  holderCount?: number | null;
  fdvUsd?: number | null;
  krwSpotSharePct?: number | null;
  krwSpotVol24hUsd?: number | null;
}

export interface ClassifyAlphaHolderBucketsResult {
  buckets: AlphaControlBuckets;
  topHoldersPreview: AlphaHolderPreviewItem[];
}

export interface AlphaDailyCandle {
  tsMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  quoteVolume: number;
}

export interface EvaluateAlphaControlInput {
  now: number;
  alphaKey: string;
  alphaId: string | null;
  symbol: string;
  name: string;
  chainNorm: string;
  chainIdRaw: string;
  evmChainId: TokenRegimeChainId | null;
  contractAddress: string | null;
  decimals: number | null;
  listingTime: number | null;
  trackPool?: AlphaTrackPool;
  onlineTge: boolean;
  onlineAirdrop: boolean;
  alphaStatus: AlphaListingStatus;
  listingCex: boolean;
  cexCoinName: string | null;
  hasPriceMatchedBnSpot: boolean;
  bnTags: readonly string[];

  priceUsd: number | null;
  marketCapUsd: number | null;
  fdvUsd: number | null;
  circulatingSupply: number | null;
  totalSupply: number | null;
  alphaLiquidityUsd: number | null;
  alphaVolume24hUsd: number | null;
  dexLiquidityUsd: number | null;
  dexVolume24hUsd: number | null;
  dexTurnoverToLiq24h: number | null;
  totalSpotVol24hUsd: number;
  totalVol24hUsd: number;
  holdersCount: number | null;

  buckets: AlphaControlBuckets;
  topHoldersPreview: readonly AlphaHolderPreviewItem[];
  security: AlphaControlSecurity;
  perp: AlphaControlPerpSummary;
  krw: AlphaControlKrwSummary;
  cycle: AlphaControlCycle | null;
  unlockLinkage: AlphaControlUnlockLinkage;

  discoveredAt: number;
  deepScannedAt: number | null;
}

function roundTo(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function fmtUsdCompact(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPctText(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

function fmtRate8hPct(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  const pct = rate * 100;
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(3)}%/8h`;
}

function isRoundTokenAmount(amount: number | null | undefined): boolean {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 10_000) return false;
  const rounded = Math.round(amount);
  if (Math.abs(amount - rounded) <= 1e-4 && rounded % 100_000 === 0) return true;
  const digits = Math.floor(Math.log10(amount));
  const step = 10 ** Math.max(3, digits - 1);
  const nearest = Math.round(amount / step) * step;
  return nearest > 0 && Math.abs(amount - nearest) / nearest <= 0.0005;
}

export function normalizeAlphaChain(
  chainIdRaw: string | number | null | undefined,
  chainName?: string | null,
): { chainNorm: string; evmChainId: TokenRegimeChainId | null } {
  const idKey = String(chainIdRaw ?? '').trim().toLowerCase();
  const nameKey = String(chainName ?? '').trim().toLowerCase();
  const probe = idKey || nameKey;

  const mapHit = (key: string): { chainNorm: string; evmChainId: TokenRegimeChainId | null } | null => {
    if (key === '1' || key === 'ethereum' || key === 'eth') return { chainNorm: 'ethereum', evmChainId: 1 };
    if (key === '56' || key === 'bsc' || key === 'bnb' || key === 'binance-smart-chain' || key === 'bnb smart chain') {
      return { chainNorm: 'bsc', evmChainId: 56 };
    }
    if (key === '8453' || key === 'base') return { chainNorm: 'base', evmChainId: 8453 };
    if (key === '42161' || key === 'arbitrum' || key === 'arbitrum-one' || key === 'arb') return { chainNorm: 'arbitrum', evmChainId: null };
    if (key === '10' || key === 'optimism' || key === 'optimistic-ethereum' || key === 'op') return { chainNorm: 'optimism', evmChainId: null };
    if (key === '137' || key === 'polygon' || key === 'polygon-pos' || key === 'matic') return { chainNorm: 'polygon', evmChainId: null };
    if (key === '43114' || key === 'avalanche' || key === 'avax') return { chainNorm: 'avalanche', evmChainId: null };
    if (key === '59144' || key === 'linea') return { chainNorm: 'linea', evmChainId: null };
    if (key === '146' || key === 'sonic') return { chainNorm: 'sonic', evmChainId: null };
    if (key === '5000' || key === 'mantle') return { chainNorm: 'mantle', evmChainId: null };
    if (key === '81457' || key === 'blast') return { chainNorm: 'blast', evmChainId: null };
    if (key === '534352' || key === 'scroll') return { chainNorm: 'scroll', evmChainId: null };
    if (key === 'ct_501' || key === '501' || key === 'solana' || key === 'sol') return { chainNorm: 'solana', evmChainId: null };
    if (key === 'ct_784' || key === '784' || key === 'sui') return { chainNorm: 'sui', evmChainId: null };
    if (key === 'ct_195' || key === '195' || key === 'tron' || key === 'trx') return { chainNorm: 'tron', evmChainId: null };
    if (key === '4663' || key === 'robinhood') return { chainNorm: 'robinhood', evmChainId: null };
    return null;
  };

  const fromId = idKey ? mapHit(idKey) : null;
  if (fromId) return fromId;
  const fromName = nameKey ? mapHit(nameKey) : null;
  if (fromName) return fromName;

  const fallback = (nameKey || probe || 'unknown').replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'unknown';
  const numeric = Number(idKey);
  return {
    chainNorm: fallback,
    evmChainId: isSupportedChainId(numeric) ? numeric : null,
  };
}

export function buildAlphaKey(
  chainNorm: string,
  contractAddress: string | null | undefined,
  alphaId: string | null | undefined,
): string {
  const addr = typeof contractAddress === 'string' ? contractAddress.trim() : '';
  if (addr) {
    const normalized = isValidEvmAddress(addr) ? normalizeEvmAddress(addr) : addr;
    return `${chainNorm}:${normalized}`;
  }
  const aid = typeof alphaId === 'string' && alphaId.trim() ? alphaId.trim() : 'unknown';
  return `alpha:${aid}`;
}

export function parseAlphaListingTime(raw: unknown, now: number): number | null {
  let ms: number | null = null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    ms = Math.trunc(raw);
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) ms = Math.trunc(parsed);
  }
  if (ms === null || ms <= 0 || ms > now + 60_000) return null;
  return ms;
}

export function computeAlphaAgeDays(listingTime: number | null, now: number): number | null {
  if (listingTime === null || !Number.isFinite(listingTime) || listingTime <= 0 || listingTime > now + 60_000) {
    return null;
  }
  const diff = Math.max(0, now - listingTime);
  return roundTo(diff / 86_400_000, 2);
}

export function isInAlphaDefaultWindow(ageDays: number | null): boolean {
  return ageDays !== null
    && Number.isFinite(ageDays)
    && ageDays >= ALPHA_CONTROL_DEFAULT_MIN_AGE_DAYS
    && ageDays <= ALPHA_CONTROL_DEFAULT_MAX_AGE_DAYS;
}

export function isNonEvmLightEligibleChain(
  chainNorm: string,
  evmChainId: TokenRegimeChainId | null,
): boolean {
  if (evmChainId !== null) return false;
  const norm = chainNorm.trim().toLowerCase();
  return norm === 'sui' || norm === 'solana';
}

export function resolveAlphaTrackPool(
  ageDays: number | null,
  explicitPool?: AlphaTrackPool,
): AlphaTrackPool {
  if (explicitPool === 'core_45_90' || explicitPool === 'core_0_180' || explicitPool === 'old_washout') {
    return explicitPool;
  }
  if (isInAlphaDefaultWindow(ageDays)) return 'core_45_90';
  if (ageDays !== null && Number.isFinite(ageDays) && ageDays > ALPHA_CONTROL_TRACK_MAX_AGE_DAYS) {
    return 'old_washout';
  }
  return 'core_0_180';
}

/** G0 前置过滤：剔除彻底下架、股票/RWA、Robinhood 4663 映射币与稳定币/主流封装币。 */
export function shouldExcludeAlphaTokenG0(input: AlphaG0FilterInput): boolean {
  if (input.fullyDelisted === true) return true;
  if (input.stockState === true) return true;
  if (input.rwaInfo !== null && input.rwaInfo !== undefined && input.rwaInfo !== '' && input.rwaInfo !== false) {
    return true;
  }
  const chainIdStr = String(input.chainIdRaw ?? '').trim();
  if (chainIdStr === '4663') return true;
  const combinedName = `${input.chainName ?? ''} ${input.name ?? ''}`;
  if (ROBINHOOD_RE.test(combinedName)) return true;
  const sym = input.symbol.trim().toUpperCase();
  if (!sym || STABLE_OR_WRAPPED_SYMBOLS.has(sym)) return true;
  return false;
}

export function resolveAlphaListingStatus(flags: {
  fullyDelisted?: boolean;
  listingCex?: boolean;
  cexCoinName?: string | null;
  offline?: boolean;
  offsell?: boolean;
}): AlphaListingStatus {
  if (flags.fullyDelisted) return 'FULLY_DELISTED';
  if (flags.listingCex || Boolean(flags.cexCoinName?.trim())) return 'GRADUATED_TO_BN_SPOT';
  if (flags.offline && flags.offsell) return 'OFFLINE_AND_OFFSELL';
  if (flags.offline) return 'OFFLINE';
  if (flags.offsell) return 'OFFSELL';
  return 'ACTIVE';
}

/**
 * 价格一致性防同名撞车校验（alpha-control-plan.md 第 2.2 节）：
 * - perp：0.35 <= perpPrice / refPrice <= 2.8（屏蔽 ON 安森美股票撞名等）；
 * - krw_spot / bn_spot：|candidatePrice - refPrice| / refPrice <= 0.45（平反 UP vs Superform、EDGE vs Definitive）。
 */
export function isPriceConsistent(
  candidatePrice: number | null | undefined,
  referencePrice: number | null | undefined,
  mode: 'perp' | 'krw_spot' | 'bn_spot' = 'krw_spot',
): boolean {
  if (
    typeof candidatePrice !== 'number'
    || !Number.isFinite(candidatePrice)
    || candidatePrice <= 0
    || typeof referencePrice !== 'number'
    || !Number.isFinite(referencePrice)
    || referencePrice <= 0
  ) {
    return false;
  }
  if (mode === 'perp') {
    const ratio = candidatePrice / referencePrice;
    return ratio >= 0.35 && ratio <= 2.8;
  }
  return Math.abs(candidatePrice - referencePrice) / referencePrice <= 0.45;
}

function matchesKoreanFundingSource(fundingSource: string | null | undefined, fundingAddr: string | null | undefined): boolean {
  const combined = `${fundingSource ?? ''} ${fundingAddr ?? ''}`;
  if (KRW_CEX_TAG_REGEX.test(combined)) return true;
  const low = combined.toLowerCase();
  for (const prefix of ALPHA_CONTROL_KOREAN_FUNDING_EVM_PREFIXES) {
    if (low.includes(prefix)) return true;
  }
  for (const prefix of ALPHA_CONTROL_KOREAN_FUNDING_SOL_PREFIXES) {
    if (combined.includes(prefix)) return true;
  }
  return false;
}

function isBurnHolder(addrLower: string, combinedLabel: string): boolean {
  return ALPHA_CONTROL_BURN_ADDRESSES.has(addrLower)
    || ZERO_BURN_EVM_RE.test(addrLower)
    || BURN_TAG_REGEX.test(combinedLabel);
}

/** 识别单个地址是否属于已知标签桶（不依赖 RPC），供深扫优先把 RPC 名额留给未知大户。 */
export function preclassifyKnownHolderBucket(holder: AlphaRawHolderInput): AlphaHolderBucket | null {
  const addrTrim = holder.address.trim();
  const addrLow = addrTrim.toLowerCase();
  const combinedLabel = [holder.label ?? '', ...(holder.tags ?? [])].filter(Boolean).join(' ');

  if (isBurnHolder(addrLow, combinedLabel)) return 'burn';
  if (Object.hasOwn(ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY, addrLow)) return 'global_cex_custody';
  if (
    KRW_CEX_TAG_REGEX.test(combinedLabel)
    || Object.hasOwn(ALPHA_CONTROL_KNOWN_KOREAN_CEX, addrLow)
    || matchesKoreanFundingSource(holder.fundingSource, holder.fundingSourceAddress)
  ) {
    return 'korean_cex';
  }
  if (BRIDGE_TAG_REGEX.test(combinedLabel)) return 'bridge_suspected';
  if (BUILTIN_GLOBAL_CEX_ADDR_SET.has(addrLow) || GLOBAL_CEX_TAG_REGEX.test(combinedLabel)) {
    return 'global_cex_custody';
  }
  if (DEX_LP_TAG_REGEX.test(combinedLabel)) return 'dex_lp';
  return null;
}

/**
 * 四桶地址分类与真实外部散户游离盘公式（alpha-control-plan.md 第 2.3 节）：
 * - 先剔除黑洞/销毁地址归一有效流通基准（burnPct >= 99.5% 标异常）；
 * - 严格按「通用冷托管池 → 韩所托管 → 跨链桥假象 → 国际 CEX → DEX 池 → 硬合约锁 → 裸 EOA → 未分类」优先级归桶；
 * - 识别 `nonce=0` 同步整数集群与隐藏韩所冷钱包隐身红灯；
 * - 无法穿透时诚实标 `unpenetrated` 并置控盘/游离为 `null`，绝不编造控盘率。
 */
export function classifyAlphaHolderBuckets(
  input: ClassifyAlphaHolderBucketsInput,
): ClassifyAlphaHolderBucketsResult {
  const holderCount = input.holderCount ?? null;
  if (input.penetrationSource === 'none' || input.holders.length === 0) {
    return {
      buckets: createEmptyAlphaBuckets('unpenetrated', 'none', holderCount),
      topHoldersPreview: [],
    };
  }

  // 按规范地址去重并按占比降序
  const dedup = new Map<string, AlphaRawHolderInput>();
  for (const h of input.holders) {
    const rawAddr = typeof h.address === 'string' ? h.address.trim() : '';
    if (!rawAddr || !Number.isFinite(h.pct) || h.pct < 0) continue;
    const key = isValidEvmAddress(rawAddr) ? normalizeEvmAddress(rawAddr) : rawAddr;
    const prev = dedup.get(key);
    if (!prev || h.pct > prev.pct) {
      dedup.set(key, { ...h, address: isValidEvmAddress(rawAddr) ? normalizeEvmAddress(rawAddr) : rawAddr });
    }
  }
  const sorted = [...dedup.values()].sort((a, b) => b.pct - a.pct || a.address.localeCompare(b.address));
  if (sorted.length === 0) {
    return {
      buckets: createEmptyAlphaBuckets('unpenetrated', 'none', holderCount),
      topHoldersPreview: [],
    };
  }

  // 剔除黑洞/销毁地址
  let burnPctRaw = 0;
  const liveHolders: AlphaRawHolderInput[] = [];
  for (const h of sorted) {
    const addrLow = h.address.toLowerCase();
    const combined = [h.label ?? '', ...(h.tags ?? [])].filter(Boolean).join(' ');
    if (isBurnHolder(addrLow, combined)) {
      burnPctRaw += h.pct;
    } else {
      liveHolders.push(h);
    }
  }
  const burnPct = roundTo(clamp(burnPctRaw, 0, 100), 2);
  if (burnPct >= 99.5 || liveHolders.length === 0) {
    const anomalous = createEmptyAlphaBuckets('unpenetrated', input.penetrationSource, holderCount);
    anomalous.rowsAnalyzed = sorted.length;
    anomalous.burnPct = burnPct;
    anomalous.dataAnomalous = true;
    return { buckets: anomalous, topHoldersPreview: [] };
  }

  const liveRatio = burnPct > 0 ? (100 - burnPct) / 100 : 1;
  const rawTop100LiveSum = liveHolders.slice(0, 100).reduce((sum, h) => sum + h.pct / liveRatio, 0);
  if (rawTop100LiveSum > 105) {
    const anomalous = createEmptyAlphaBuckets('unpenetrated', input.penetrationSource, holderCount);
    anomalous.rowsAnalyzed = sorted.length;
    anomalous.burnPct = burnPct;
    anomalous.dataAnomalous = true;
    return { buckets: anomalous, topHoldersPreview: [] };
  }

  const isNonEvmLightChain = isNonEvmLightEligibleChain(input.chainNorm, input.evmChainId);
  const top100CoverageComplete = input.penetrationSource === 'okx_web3'
    && liveHolders.length > 0
    && (sorted.length >= 80 || (holderCount !== null && holderCount > 0 && sorted.length >= holderCount));

  const hasTop50Coverage = isNonEvmLightChain
    ? top100CoverageComplete
    : (
        input.penetrationSource === 'okx_web3_rpc'
        || input.penetrationSource === 'okx_web3'
        || liveHolders.length >= 50
        || (holderCount !== null && liveHolders.length >= holderCount)
      );

  const sumLivePct = (n: number): number =>
    roundTo(clamp(liveHolders.slice(0, n).reduce((sum, h) => sum + h.pct / liveRatio, 0), 0, 100), 2);

  const top10LivePct = sumLivePct(10);
  const top20LivePct = liveHolders.length >= 11 || hasTop50Coverage ? sumLivePct(20) : null;
  const top50LivePct = hasTop50Coverage ? sumLivePct(50) : null;
  const top100LivePct = hasTop50Coverage ? sumLivePct(100) : null;

  let hardLock = 0;
  let controlledEoa = 0;
  let zeroNonceEoa = 0;
  let koreanCex = 0;
  let top20KoreanCex = 0;
  let bridgeSuspected = 0;
  let globalCexCustody = 0;
  let retailGlobalCex = 0;
  let nonRetailGlobalCex = 0;
  let dexLp = 0;
  let unclassifiedTop50 = 0;
  let rpcVerifiedCount = 0;

  interface ClassifiedEntry {
    holder: AlphaRawHolderInput;
    livePct: number;
    bucket: AlphaHolderBucket;
    displayLabel: string | null;
    isSyncCluster: boolean;
  }

  const classifiedTop50: ClassifiedEntry[] = [];
  const top50Slice = liveHolders.slice(0, 50);

  for (let idx = 0; idx < top50Slice.length; idx++) {
    const h = top50Slice[idx]!;
    const addrLow = h.address.toLowerCase();
    const livePct = h.pct / liveRatio;
    const combinedLabel = [h.label ?? '', ...(h.tags ?? [])].filter(Boolean).join(' ');
    if (typeof h.nonce === 'number' && Number.isFinite(h.nonce)) rpcVerifiedCount++;

    let bucket: AlphaHolderBucket;
    let displayLabel: string | null = h.label?.trim() || (h.tags && h.tags.length > 0 ? h.tags.join(' | ') : null);

    // 1. 已知高频通用冷托管池（跨币碰撞铁证，一律归桶 3B）
    if (Object.hasOwn(ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY, addrLow)) {
      bucket = 'global_cex_custody';
      displayLabel = displayLabel || ALPHA_CONTROL_KNOWN_GLOBAL_CUSTODY[addrLow]!;
      globalCexCustody += livePct;
      nonRetailGlobalCex += livePct;
    }
    // 2. 桶 3A · 韩所托管（100% 外部散户抛压扣除）
    else if (
      KRW_CEX_TAG_REGEX.test(combinedLabel)
      || Object.hasOwn(ALPHA_CONTROL_KNOWN_KOREAN_CEX, addrLow)
      || matchesKoreanFundingSource(h.fundingSource, h.fundingSourceAddress)
    ) {
      bucket = 'korean_cex';
      displayLabel = displayLabel || ALPHA_CONTROL_KNOWN_KOREAN_CEX[addrLow] || '疑似韩所关联冷/热钱包';
      koreanCex += livePct;
      if (idx < 20) top20KoreanCex += livePct;
    }
    // 3. 跨链桥假象桶（绝不计入确认硬锁仓）
    else if (BRIDGE_TAG_REGEX.test(combinedLabel)) {
      bucket = 'bridge_suspected';
      displayLabel = displayLabel || '跨链桥合约';
      bridgeSuspected += livePct;
    }
    // 4. 桶 3B · 国际 CEX / Alpha 托管
    else if (BUILTIN_GLOBAL_CEX_ADDR_SET.has(addrLow) || GLOBAL_CEX_TAG_REGEX.test(combinedLabel)) {
      bucket = 'global_cex_custody';
      if (!displayLabel) {
        const seed = BUILTIN_CEX_SEEDS.find(s => normalizeEvmAddress(s.address) === addrLow);
        displayLabel = seed ? seed.label : '国际 CEX 托管';
      }
      globalCexCustody += livePct;
      if (RETAIL_GLOBAL_CEX_TAG_REGEX.test(combinedLabel)) {
        retailGlobalCex += livePct;
      } else {
        nonRetailGlobalCex += livePct;
      }
    }
    // 5. 桶 4 · DEX 池
    else if (DEX_LP_TAG_REGEX.test(combinedLabel)) {
      bucket = 'dex_lp';
      dexLp += livePct;
    }
    // 6. 桶 1 · 确认合约硬锁（非 EVM 链严禁采信未实证的 isContract 提示伪造合约/EOA 拆分）
    else if (!isNonEvmLightChain && h.isContract === true) {
      bucket = 'hard_lock_contract';
      hardLock += livePct;
    }
    // 7. 桶 2 · 疑似可控裸 EOA
    else if (!isNonEvmLightChain && h.isContract === false) {
      bucket = 'controlled_eoa';
      controlledEoa += livePct;
      if (h.nonce === 0) zeroNonceEoa += livePct;
    }
    // 8. 未穿透区分合约/EOA，绝不冒充硬锁
    else {
      bucket = 'unclassified';
      unclassifiedTop50 += livePct;
    }

    classifiedTop50.push({
      holder: h,
      livePct,
      bucket,
      displayLabel,
      isSyncCluster: false,
    });
  }

  // 识别 nonce=0 同步整数集群（BTW #10–#28 提币集群特征）
  const roundZeroCandidates = classifiedTop50.filter(
    e => e.bucket === 'controlled_eoa' && e.holder.nonce === 0 && e.livePct >= 0.05 && isRoundTokenAmount(e.holder.amount),
  );
  const clusterSet = new Set<ClassifiedEntry>();
  const timedCandidates = roundZeroCandidates
    .filter(e => typeof e.holder.createTimeMs === 'number' && Number.isFinite(e.holder.createTimeMs) && (e.holder.createTimeMs ?? 0) > 0)
    .sort((a, b) => (a.holder.createTimeMs ?? 0) - (b.holder.createTimeMs ?? 0));

  if (timedCandidates.length >= 2) {
    // 2 小时窗口内同步建仓的整数余额 nonce=0 EOA 集群
    const CLUSTER_WINDOW_MS = 2 * 3_600_000;
    for (let i = 0; i < timedCandidates.length; i++) {
      let j = i;
      while (
        j + 1 < timedCandidates.length
        && (timedCandidates[j + 1]!.holder.createTimeMs! - timedCandidates[i]!.holder.createTimeMs!) <= CLUSTER_WINDOW_MS
      ) {
        j++;
      }
      if (j - i + 1 >= 2) {
        for (let k = i; k <= j; k++) clusterSet.add(timedCandidates[k]!);
      }
    }
  } else if (roundZeroCandidates.length >= 3) {
    for (const c of roundZeroCandidates) clusterSet.add(c);
  }
  for (const item of clusterSet) item.isSyncCluster = true;
  const syncClusterPct = clusterSet.size > 0
    ? roundTo(clamp([...clusterSet].reduce((sum, e) => sum + e.livePct, 0), 0, 100), 2)
    : 0;

  // 确定穿透状态
  const penetrationStatus: AlphaPenetrationStatus = (
    input.penetrationSource === 'okx_web3_rpc'
    && input.evmChainId !== null
    && input.rpcSucceeded
    && hasTop50Coverage
  )
    ? 'full'
    : 'partial';

  const hardLockPct = roundTo(clamp(hardLock, 0, 100), 2);
  const controlledEoaPct = roundTo(clamp(controlledEoa, 0, 100), 2);
  const zeroNonceEoaPct = roundTo(clamp(zeroNonceEoa, 0, 100), 2);
  const koreanCexPct = roundTo(clamp(koreanCex, 0, 100), 2);
  const bridgeSuspectedPct = roundTo(clamp(bridgeSuspected, 0, 100), 2);
  const globalCexCustodyPct = roundTo(clamp(globalCexCustody, 0, 100), 2);
  const retailGlobalCexPct = roundTo(clamp(retailGlobalCex, 0, 100), 2);
  const nonRetailGlobalCexPct = roundTo(clamp(nonRetailGlobalCex, 0, 100), 2);
  const dexLpPct = roundTo(clamp(dexLp, 0, 100), 2);
  const unclassifiedTop50Pct = roundTo(clamp(unclassifiedTop50, 0, 100), 2);
  const tailOutsideTop50Pct = top50LivePct !== null ? roundTo(Math.max(0, 100 - top50LivePct), 2) : null;
  const retailOnchainAndDexPct = tailOutsideTop50Pct !== null
    ? roundTo(clamp(dexLpPct + tailOutsideTop50Pct, 0, 100), 2)
    : null;

  // 仅在已完成 EVM 合约/EOA 实证（或至少存在已区分的桶 1/2 且非完全盲区）时计算有效控盘区间，避免对无 RPC 链伪造 0% 或虚高控盘
  const hasContractEoaEvidence = !isNonEvmLightChain && (
    penetrationStatus === 'full'
    || (hardLockPct + controlledEoaPct > 0)
    || unclassifiedTop50Pct === 0
  );

  const effectiveControlMinPct = hasContractEoaEvidence
    ? roundTo(clamp(hardLockPct + controlledEoaPct, 0, 100), 2)
    : null;
  const effectiveControlMaxPct = effectiveControlMinPct !== null
    ? roundTo(Math.min(100, effectiveControlMinPct + nonRetailGlobalCexPct * 0.55), 2)
    : null;
  const trueFloatMinPct = effectiveControlMaxPct !== null
    ? roundTo(Math.max(0, 100 - effectiveControlMaxPct), 2)
    : null;
  const trueFloatMaxPct = effectiveControlMinPct !== null
    ? roundTo(Math.max(0, 100 - effectiveControlMinPct), 2)
    : null;

  const fdvUsd = typeof input.fdvUsd === 'number' && Number.isFinite(input.fdvUsd) && input.fdvUsd > 0
    ? input.fdvUsd
    : null;
  const trueFloatMinUsd = fdvUsd !== null && trueFloatMinPct !== null
    ? roundTo((fdvUsd * trueFloatMinPct) / 100, 2)
    : null;
  const trueFloatMaxUsd = fdvUsd !== null && trueFloatMaxPct !== null
    ? roundTo((fdvUsd * trueFloatMaxPct) / 100, 2)
    : null;

  // 非 EVM 轻量保守估算外部游离上限 = Top50外尾盘 + 韩所 + 国际所 + 跨链桥 + DEX LP = 100 - unclassifiedTop50Pct
  const estimatedExternalFloatMaxPct = isNonEvmLightChain && top50LivePct !== null
    ? roundTo(clamp(100 - unclassifiedTop50Pct, 0, 100), 2)
    : null;
  const estimatedExternalFloatMaxUsd = isNonEvmLightChain && fdvUsd !== null && estimatedExternalFloatMaxPct !== null
    ? roundTo((fdvUsd * estimatedExternalFloatMaxPct) / 100, 2)
    : null;

  // 隐藏韩所冷钱包隐身红灯：韩所现货占比 >= 35% 且 24h 量 >= $200K，但 Top20 韩所标签 < 1%
  const krwShare = input.krwSpotSharePct ?? null;
  const krwVol = input.krwSpotVol24hUsd ?? 0;
  const hiddenKoreanColdWalletSuspected = krwShare !== null
    && krwShare >= 35
    && krwVol >= 200_000
    && top20KoreanCex < 1;

  // T2 纯裸 EOA 假锁风险：硬锁合约 < 10% 且 裸 EOA >= 50%
  const t2BareEoaRisk = hasContractEoaEvidence && hardLockPct < 10 && controlledEoaPct >= 50;

  const topHoldersPreview: AlphaHolderPreviewItem[] = classifiedTop50.slice(0, 15).map(e => ({
    address: e.holder.address,
    shortAddress: shortHex(e.holder.address),
    pct: roundTo(e.livePct, 3),
    rawPct: roundTo(e.holder.pct, 3),
    bucket: e.bucket,
    isContract: isNonEvmLightChain ? null : (e.holder.isContract ?? null),
    nonce: isNonEvmLightChain ? null : (e.holder.nonce ?? null),
    label: e.displayLabel,
    fundingSource: e.holder.fundingSource ?? e.holder.fundingSourceAddress ?? null,
    ...(e.isSyncCluster ? { isSyncRoundZeroNonceCluster: true } : {}),
  }));

  return {
    buckets: {
      penetrationStatus,
      source: input.penetrationSource,
      holderCount,
      rowsAnalyzed: sorted.length,
      rpcVerifiedCount: isNonEvmLightChain ? 0 : rpcVerifiedCount,
      burnPct,
      dataAnomalous: false,
      top10LivePct,
      top20LivePct,
      top50LivePct,
      top100LivePct,
      hardLockContractPct: hasContractEoaEvidence ? hardLockPct : null,
      controlledEoaPct: hasContractEoaEvidence ? controlledEoaPct : null,
      zeroNonceEoaPct: hasContractEoaEvidence ? zeroNonceEoaPct : null,
      syncRoundZeroNonceClusterPct: hasContractEoaEvidence ? syncClusterPct : null,
      syncRoundZeroNonceClusterCount: isNonEvmLightChain ? 0 : clusterSet.size,
      koreanCexPct,
      bridgeSuspectedPct,
      globalCexCustodyPct,
      retailGlobalCexPct,
      nonRetailGlobalCexPct,
      dexLpPct,
      tailOutsideTop50Pct,
      retailOnchainAndDexPct,
      unclassifiedTop50Pct,
      effectiveControlMinPct,
      effectiveControlMaxPct,
      trueFloatMinPct,
      trueFloatMaxPct,
      trueFloatMinUsd,
      trueFloatMaxUsd,
      top100CoverageComplete,
      estimatedExternalFloatMaxPct,
      estimatedExternalFloatMaxUsd,
      hiddenKoreanColdWalletSuspected,
      t2BareEoaRisk,
    },
    topHoldersPreview,
  };
}

/**
 * 500d 日线缩量洗盘与防百倍墓地分析（严格时间先后收盘最大涨幅 closeMaxPumpX，规避 1 秒插针与创新 ATL 漏杀）。
 */
export function analyzeDailyWashoutAndGraveyard(
  candles: readonly AlphaDailyCandle[],
  sourceName: string,
): AlphaControlCycle | null {
  const byTs = new Map<number, AlphaDailyCandle>();
  for (const c of candles) {
    if (
      !Number.isFinite(c.tsMs) || c.tsMs <= 0
      || !Number.isFinite(c.high) || c.high <= 0
      || !Number.isFinite(c.low) || c.low <= 0
      || !Number.isFinite(c.close) || c.close <= 0
    ) {
      continue;
    }
    byTs.set(c.tsMs, {
      tsMs: c.tsMs,
      open: Number.isFinite(c.open) && c.open > 0 ? c.open : c.close,
      high: c.high,
      low: c.low,
      close: c.close,
      quoteVolume: Number.isFinite(c.quoteVolume) && c.quoteVolume > 0 ? c.quoteVolume : 0,
    });
  }
  const valid = [...byTs.values()].sort((a, b) => a.tsMs - b.tsMs);
  if (valid.length < 2) return null;

  let rawRunMin = Infinity;
  let rawMaxPumpX = 1;
  let cleanRunMin = Infinity;
  let cleanMaxPumpX = 1;
  let closeRunMin = Infinity;
  let closeRunMinTs: number | null = null;
  let closeMaxPumpX = 1;
  let closeLowDate: string | null = null;
  let closeHighDate: string | null = null;

  let ath = -Infinity;
  let athTs: number | null = null;
  let atl = Infinity;
  let atlTs: number | null = null;

  const isoDay = (ms: number | null): string | null =>
    ms !== null && Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null;

  for (let i = 0; i < valid.length; i++) {
    const k = valid[i]!;
    if (k.high > ath) { ath = k.high; athTs = k.tsMs; }
    if (k.low < atl) { atl = k.low; atlTs = k.tsMs; }

    if (k.low < rawRunMin) rawRunMin = k.low;
    if (rawRunMin > 0 && k.high / rawRunMin > rawMaxPumpX) {
      rawMaxPumpX = k.high / rawRunMin;
    }

    // 从第 2 根日线（index 1）起算，剔除首日上线开盘插针失真
    if (i >= 1) {
      if (k.low < cleanRunMin) cleanRunMin = k.low;
      if (cleanRunMin > 0 && k.high / cleanRunMin > cleanMaxPumpX) {
        cleanMaxPumpX = k.high / cleanRunMin;
      }

      if (k.close < closeRunMin) {
        closeRunMin = k.close;
        closeRunMinTs = k.tsMs;
      }
      if (closeRunMin > 0 && k.close / closeRunMin > closeMaxPumpX) {
        closeMaxPumpX = k.close / closeRunMin;
        closeLowDate = isoDay(closeRunMinTs);
        closeHighDate = isoDay(k.tsMs);
      }
    }
  }

  const last = valid[valid.length - 1]!;
  // 与 cleanMaxPumpX / closeMaxPumpX 一致：剔除首日上线开盘瞬间下插针，防 45–90 天新币被误杀为 T6
  const last180 = valid.slice(1).slice(-180);
  const low180d = Math.min(...last180.map(k => k.low));
  const last30 = valid.slice(-30);
  const low30d = Math.min(...last30.map(k => k.low));
  const high30d = Math.max(...last30.map(k => k.high));
  const pricePos30dPct = high30d > low30d ? roundTo(((last.close - low30d) / (high30d - low30d)) * 100, 1) : null;

  let volRatio7dToPeakPct: number | null = null;
  if (valid.length >= 14 && valid.some(k => k.quoteVolume > 0)) {
    let peak7 = 0;
    for (let i = 6; i < valid.length; i++) {
      let sum = 0;
      for (let j = i - 6; j <= i; j++) sum += valid[j]!.quoteVolume;
      const avg = sum / 7;
      if (avg > peak7) peak7 = avg;
    }
    const recent7 = valid.slice(-7).reduce((sum, k) => sum + k.quoteVolume, 0) / 7;
    if (peak7 > 0) volRatio7dToPeakPct = roundTo((recent7 / peak7) * 100, 2);
  }

  const runupFrom180dLowX = low180d > 0 ? roundTo(last.close / low180d, 2) : null;
  const athDrawdownPct = ath > 0 ? roundTo(((last.close - ath) / ath) * 100, 2) : null;
  const closePumpRounded = roundTo(closeMaxPumpX, 2);

  const isGraveyard = athDrawdownPct !== null
    && ((closePumpRounded >= 30 && athDrawdownPct <= -75) || (closePumpRounded >= 15 && athDrawdownPct <= -85));
  const isExtended180d = runupFrom180dLowX !== null && runupFrom180dLowX >= 10;
  const isSuffocatedWashout = athDrawdownPct !== null
    && athDrawdownPct <= -40
    && volRatio7dToPeakPct !== null
    && volRatio7dToPeakPct <= 20;

  return {
    source: sourceName,
    days: valid.length,
    firstDate: isoDay(valid[0]!.tsMs),
    ath: Number.isFinite(ath) ? ath : null,
    athDate: isoDay(athTs),
    atl: Number.isFinite(atl) ? atl : null,
    atlDate: isoDay(atlTs),
    rawMaxPumpX: roundTo(rawMaxPumpX, 2),
    cleanMaxPumpX: roundTo(cleanMaxPumpX, 2),
    closeMaxPumpX: closePumpRounded,
    closeLowDate,
    closeHighDate,
    runupFrom180dLowX,
    athDrawdownPct,
    pricePos30dPct,
    volRatio7dToPeakPct,
    isGraveyard,
    isExtended180d,
    isSuffocatedWashout,
  };
}

/**
 * 确定性三栏裁决与逐条人话证据生成引擎（零黑盒打分，严格对齐 alpha-control-plan.md 第 3 节）。
 */
export function evaluateAlphaControlToken(input: EvaluateAlphaControlInput): AlphaControlRecord {
  const { now, buckets, security, perp, krw, cycle, unlockLinkage } = input;
  const ageDays = computeAlphaAgeDays(input.listingTime, now);
  const inDefaultWindow = isInAlphaDefaultWindow(ageDays);
  const trackPool = resolveAlphaTrackPool(ageDays, input.trackPool);
  const isOldWashoutPool = trackPool === 'old_washout';

  const vetoCodes: AlphaVetoCode[] = [];
  const failedGates: AlphaGateCode[] = [];
  const evidences: AlphaControlEvidence[] = [];

  const pushEv = (
    id: string,
    dimension: AlphaControlEvidenceDimension,
    stance: AlphaControlEvidenceStance,
    summary: string,
    measuredAt = now,
  ) => {
    evidences.push({ id, dimension, stance, summary, measuredAt });
  };

  // ==================== 一、7+1 条一票否决排雷红线（Veto -> rejected） ====================

  // 1. G1_BN_SPOT：已上币安现货
  if (input.listingCex || Boolean(input.cexCoinName?.trim()) || input.hasPriceMatchedBnSpot) {
    vetoCodes.push('G1_BN_SPOT');
    const detail = input.cexCoinName?.trim()
      ? `Alpha 标记已毕业上币安现货（${input.cexCoinName.trim()}）`
      : input.listingCex
        ? 'Alpha 标记已上币安现货（listingCex=true）'
        : '命中价格一致的 Binance USDT 现货交易对';
    pushEv('veto-g1-bn-spot', 'discovery', 'veto', `[发现·排雷] ${detail}，失去纯 Alpha+永续隔离定价优势，归入淘汰。`);
  }

  // 2. C3_EXCHANGE_RISK：Alpha 下线/禁卖、BN 观察标签、Upbit DAXA 警示、Gate 下架、高位 1h 极负费率压迫
  const c3Parts: string[] = [];
  if (
    input.alphaStatus === 'OFFLINE'
    || input.alphaStatus === 'OFFSELL'
    || input.alphaStatus === 'OFFLINE_AND_OFFSELL'
    || input.alphaStatus === 'FULLY_DELISTED'
  ) {
    c3Parts.push(`Binance Alpha 状态异常（${input.alphaStatus}）`);
  }
  if (input.bnTags.some(t => t.toLowerCase() === 'monitoring')) {
    c3Parts.push('命中 Binance Monitoring 观察标签');
  }
  if (krw.upbitWarning) {
    c3Parts.push('Upbit 触发 DAXA 投资警示');
  }
  if (perp.gateInDelisting) {
    c3Parts.push('Gate 永续标记下架风险');
  }
  if (perp.compressed1hVenues.length > 0 && perp.minFunding8h !== null && perp.minFunding8h <= -0.01) {
    c3Parts.push(
      `高频 ${perp.compressed1hVenues.join('/')} 结算压迫且 8h 折算费率达 ${fmtRate8hPct(perp.minFunding8h)}`,
    );
  }
  if (c3Parts.length > 0) {
    vetoCodes.push('C3_EXCHANGE_RISK');
    pushEv('veto-c3-risk', 'discovery', 'veto', `[风控·排雷] 触发交易所/合规红灯：${c3Parts.join('；')}。`);
  }

  // 3. T4_CONTRACT_BACKDOOR：GoPlus 合约安全致命雷
  const t4Hit = security.supported && (
    security.verdict === 'CRITICAL_TRAP'
    || security.isMintable === true
    || security.isHoneypot === true
    || security.canTakeBackOwnership === true
    || security.transferPausable === true
    || security.isBlacklisted === true
    || security.selfdestruct === true
    || security.slippageModifiable === true
    || (security.buyTaxPct !== null && security.buyTaxPct > 5)
    || (security.sellTaxPct !== null && security.sellTaxPct > 5)
  );
  if (t4Hit) {
    vetoCodes.push('T4_CONTRACT_BACKDOOR');
    const reasons = security.criticalReasons.length > 0 ? security.criticalReasons.join('、') : '致命合约权限/高税';
    pushEv('veto-t4-security', 'security', 'veto', `[安全·排雷] GoPlus 检出合约致命后门（${reasons}），直接排雷淘汰。`);
  }

  // 4. T6_100X_GRAVEYARD：百倍墓地或 180d 已暴涨 >= 10x
  const isGraveyard = cycle !== null
    && cycle.closeMaxPumpX !== null
    && cycle.athDrawdownPct !== null
    && ((cycle.closeMaxPumpX >= 30 && cycle.athDrawdownPct <= -75)
      || (cycle.closeMaxPumpX >= 15 && cycle.athDrawdownPct <= -85));
  const isExtended180d = cycle !== null
    && cycle.runupFrom180dLowX !== null
    && cycle.runupFrom180dLowX >= 10;
  if (isGraveyard || isExtended180d) {
    vetoCodes.push('T6_100X_GRAVEYARD');
    const detail = isGraveyard
      ? `日线收盘最大涨幅已达 ${cycle!.closeMaxPumpX!.toFixed(1)}x 且现距 ATH 回撤 ${fmtPctText(cycle!.athDrawdownPct, 1)}（已走完主升的百倍墓地）`
      : `近 180d 低点已暴涨 ${cycle!.runupFrom180dLowX!.toFixed(1)}x（主升段已透支）`;
    pushEv('veto-t6-graveyard', 'cycle', 'veto', `[周期·排雷] ${detail}，避免接最后一棒。`);
  }

  // 5. T3_CEX_KRW_TRAP：韩所冷仓占压 / 交易所托管假集中 / 韩所现货主导
  const t3Reasons: string[] = [];
  if (buckets.koreanCexPct !== null && buckets.koreanCexPct >= 10) {
    t3Reasons.push(`链上韩所冷/热托管占总量 ${fmtPctText(buckets.koreanCexPct, 2)}（≥10% 散户抛压红线）`);
  }
  const combinedCexPct = buckets.koreanCexPct !== null && buckets.globalCexCustodyPct !== null
    ? roundTo(buckets.koreanCexPct + buckets.globalCexCustodyPct, 2)
    : null;
  if (combinedCexPct !== null && combinedCexPct >= 40) {
    t3Reasons.push(`交易所冷热托管合计达 ${fmtPctText(combinedCexPct, 1)}（≥40% 散户托管假集中）`);
  }
  if (
    krw.krwSpotSharePct !== null
    && krw.krwSpotSharePct >= 50
    && (krw.krwSpotVol24hUsd >= 400_000 || (krw.krwTotalVolSharePct !== null && krw.krwTotalVolSharePct >= 15))
  ) {
    t3Reasons.push(
      `韩所 24h 现货成交 ${fmtUsdCompact(krw.krwSpotVol24hUsd)}，占全网现货 ${fmtPctText(krw.krwSpotSharePct, 1)}（≥50% 韩所散户主导/接盘结构）`,
    );
  }
  if (t3Reasons.length > 0) {
    vetoCodes.push('T3_CEX_KRW_TRAP');
    pushEv('veto-t3-krw-cex', 'krw', 'veto', `[韩所/托管·排雷] ${t3Reasons.join('；')}。`);
  }

  // 6. T1_NO_EXIT_OR_DEAD：无永续且死水盘 / 极薄流动性 / 刷量假池（缺 DEX 换手口径时以 Alpha 24h 换手/流动性兜底）
  const dexWashHit = input.dexTurnoverToLiq24h !== null && input.dexTurnoverToLiq24h >= 30;
  const alphaTurnoverToLiq24h = input.dexTurnoverToLiq24h === null
    && input.alphaLiquidityUsd !== null
    && Number.isFinite(input.alphaLiquidityUsd)
    && input.alphaLiquidityUsd > 0
    && input.alphaVolume24hUsd !== null
    && Number.isFinite(input.alphaVolume24hUsd)
    ? input.alphaVolume24hUsd / input.alphaLiquidityUsd
    : null;
  const alphaWashHit = alphaTurnoverToLiq24h !== null && alphaTurnoverToLiq24h >= 30;

  if (
    perp.perpVenues.length === 0
    && (
      input.totalVol24hUsd < 250_000
      || ((input.dexLiquidityUsd ?? 0) < 50_000 && (input.alphaLiquidityUsd ?? 0) < 100_000)
      || dexWashHit
      || alphaWashHit
    )
  ) {
    vetoCodes.push('T1_NO_EXIT_OR_DEAD');
    const reasonParts: string[] = ['无主流永续放大器'];
    if (input.totalVol24hUsd < 250_000) reasonParts.push(`24h 总成交仅 ${fmtUsdCompact(input.totalVol24hUsd)}`);
    if ((input.dexLiquidityUsd ?? 0) < 50_000 && (input.alphaLiquidityUsd ?? 0) < 100_000) {
      reasonParts.push(
        `DEX 深度 ${fmtUsdCompact(input.dexLiquidityUsd)} / Alpha 流动性 ${fmtUsdCompact(input.alphaLiquidityUsd)} 过薄`,
      );
    }
    if (dexWashHit) {
      reasonParts.push(`DEX 24h 换手/深度高达 ${input.dexTurnoverToLiq24h!.toFixed(1)}x（疑似刷量假池）`);
    } else if (alphaWashHit) {
      reasonParts.push(`Alpha 24h 换手/流动性高达 ${alphaTurnoverToLiq24h!.toFixed(1)}x（疑似刷量假池）`);
    }
    pushEv('veto-t1-dead', 'perp', 'veto', `[流动性·排雷] ${reasonParts.join('，')}，存在无对手盘砸盘/死水陷阱。`);
  }

  // 7. BRIDGE_FAKE_CONTROL：跨链桥假象
  if (
    buckets.bridgeSuspectedPct !== null
    && buckets.bridgeSuspectedPct >= 40
    && (buckets.effectiveControlMinPct === null || buckets.effectiveControlMinPct < 75)
  ) {
    vetoCodes.push('BRIDGE_FAKE_CONTROL');
    pushEv(
      'veto-bridge-fake',
      'control',
      'veto',
      `[控盘·排雷] Top50 检出 ${fmtPctText(buckets.bridgeSuspectedPct, 2)} 跨链桥仓位（扣除桥后确认有效控盘下限仅 ${fmtPctText(buckets.effectiveControlMinPct, 1)}），属跨链桥锁仓假象。`,
    );
  }

  // 8. T5 观察池联动：30d 真外部解锁 >= 15% 升级 rejected
  if (
    unlockLinkage.watchedTokenId !== null
    && unlockLinkage.externalReal30dPct !== null
    && unlockLinkage.externalReal30dPct >= 15
  ) {
    vetoCodes.push('T5_IMMINENT_EXTERNAL_UNLOCK');
    pushEv(
      'veto-t5-unlock-30d',
      'unlock',
      'veto',
      `[解锁·排雷] 观察池已登记未来 30d 真外部抛压解锁占流通 ${fmtPctText(unlockLinkage.externalReal30dPct, 1)}（≥15% 悬崖红线），直接淘汰。`,
    );
  }

  // ==================== 二、6 条高控盘候选硬门槛 + 非 EVM 轻量晋级 + 老币洗盘闸门 + T5 解锁联动 ====================

  const isNonEvmChain = isNonEvmLightEligibleChain(input.chainNorm, input.evmChainId);
  const expectedNonEvmGoPlusSource = input.chainNorm === 'sui' ? 'goplus_sui' : 'goplus_solana';
  const nonEvmSecurityClean = security.supported
    && security.source === expectedNonEvmGoPlusSource
    && security.verdict === 'CLEAN'
    && (input.chainNorm === 'sui'
      ? (security.isMintable === false && security.isBlacklisted === false)
      : (security.isMintable === false && security.transferPausable === false && security.canTakeBackOwnership === false && security.isHoneypot === false));
  const nonEvmCoverageOk = buckets.source === 'okx_web3'
    && buckets.top100CoverageComplete === true
    && !buckets.dataAnomalous;
  const nonEvmTop50Ok = buckets.top50LivePct !== null && buckets.top50LivePct >= 95;
  const nonEvmBucketsClean = buckets.koreanCexPct !== null && buckets.koreanCexPct < 1
    && buckets.globalCexCustodyPct !== null && buckets.globalCexCustodyPct < 5
    && buckets.bridgeSuspectedPct !== null && buckets.bridgeSuspectedPct < 5
    && buckets.dexLpPct !== null && buckets.dexLpPct < 5;
  const estFloatPct = buckets.estimatedExternalFloatMaxPct ?? null;
  const estFloatUsd = buckets.estimatedExternalFloatMaxUsd ?? null;
  const nonEvmFloatOk = estFloatPct !== null && estFloatPct <= 15
    && input.fdvUsd !== null && input.fdvUsd > 0
    && estFloatUsd !== null && estFloatUsd <= 15_000_000;
  const krwPctTooHigh = buckets.koreanCexPct !== null && buckets.koreanCexPct >= 5;
  const krwShareTooHigh = krw.krwSpotSharePct !== null && krw.krwSpotSharePct >= 35;
  const krwCleanForLight = !krwPctTooHigh && !krwShareTooHigh && !buckets.hiddenKoreanColdWalletSuspected;
  const cycleWashoutClean = cycle !== null
    && cycle.isSuffocatedWashout === true
    && !isGraveyard
    && !isExtended180d;
  const perpAliveForGate = input.totalVol24hUsd >= 250_000 || perp.totalOiUsd >= 500_000;
  const perpGateOk = isOldWashoutPool
    ? ((perp.hasBinancePerp || perp.perpVenues.length >= 2) && perpAliveForGate)
    : (perp.windowStage !== 'window_a_alpha_only' && perpAliveForGate);
  const unlock90dOk = !(
    unlockLinkage.watchedTokenId !== null
    && unlockLinkage.externalReal90dPct !== null
    && unlockLinkage.externalReal90dPct >= 10
  );

  const nonEvmLightQualified = isNonEvmChain
    && vetoCodes.length === 0
    && nonEvmCoverageOk
    && nonEvmTop50Ok
    && nonEvmBucketsClean
    && nonEvmFloatOk
    && nonEvmSecurityClean
    && krwCleanForLight
    && perpGateOk
    && cycleWashoutClean
    && unlock90dOk;

  const effectivePenetrationStatus: AlphaPenetrationStatus = nonEvmLightQualified
    ? 'non_evm_light'
    : (buckets.penetrationStatus === 'non_evm_light' ? 'partial' : buckets.penetrationStatus);
  const nonEvmManualReview = effectivePenetrationStatus === 'non_evm_light';
  const effectiveBuckets: AlphaControlBuckets = nonEvmLightQualified
    ? {
        ...buckets,
        penetrationStatus: 'non_evm_light',
        hardLockContractPct: null,
        controlledEoaPct: null,
        zeroNonceEoaPct: null,
        syncRoundZeroNonceClusterPct: null,
        syncRoundZeroNonceClusterCount: 0,
        effectiveControlMinPct: null,
        effectiveControlMaxPct: null,
        trueFloatMinPct: null,
        trueFloatMaxPct: null,
        trueFloatMinUsd: null,
        trueFloatMaxUsd: null,
        t2BareEoaRisk: false,
      }
    : (buckets.penetrationStatus === 'non_evm_light'
        ? { ...buckets, penetrationStatus: 'partial' }
        : buckets);

  // H1_FULL_PENETRATION（非 EVM 链在满足全部轻量护栏时放行至 non_evm_light，但显式标人工复核）
  if (effectivePenetrationStatus === 'non_evm_light') {
    pushEv(
      'ctrl-non-evm-light',
      'control',
      'supporting',
      `[控盘·支持] 非 EVM 轻穿透（需人工复核）：OKX Web3 Top100 完整（${effectiveBuckets.rowsAnalyzed} 条），Top50 集中度 ${fmtPctText(effectiveBuckets.top50LivePct, 2)}，韩所 ${fmtPctText(effectiveBuckets.koreanCexPct, 2)} / 国际所 ${fmtPctText(effectiveBuckets.globalCexCustodyPct, 2)} / 桥 ${fmtPctText(effectiveBuckets.bridgeSuspectedPct, 2)} / DEX ${fmtPctText(effectiveBuckets.dexLpPct, 2)}，保守估算外部游离 ≤ ${fmtUsdCompact(estFloatUsd)}（≤${fmtPctText(estFloatPct, 1)}）。`,
    );
    pushEv(
      'non-evm-manual-review',
      'control',
      'conflicting',
      `[复核·提示] 非 EVM 需人工复核：${input.chainNorm.toUpperCase()} 未执行 EVM RPC 合约/EOA 精确拆分${input.chainNorm === 'sui' ? '，且暂缺 Sui 内置韩所冷仓地址种子' : '，且韩所冷仓种子覆盖有限'}；外部游离为保守估算上限，请人工核查锁仓合约权限、DEX LP 与隐藏韩所冷仓。`,
    );
  } else if (effectivePenetrationStatus !== 'full') {
    failedGates.push('H1_FULL_PENETRATION');
    let detail: string;
    if (effectiveBuckets.dataAnomalous) {
      detail = effectiveBuckets.burnPct >= 99.5
        ? `黑洞销毁占比异常（${fmtPctText(effectiveBuckets.burnPct, 2)}），无法确认有效控盘`
        : 'OKX Web3 持仓百分比总和异常（>105%），拒绝轻穿透晋级';
    } else if (isNonEvmChain && effectiveBuckets.source === 'okx_web3' && effectiveBuckets.top100CoverageComplete !== true) {
      detail = `非 EVM 链（${input.chainNorm}）OKX Web3 Top100 覆盖不完整（仅 ${effectiveBuckets.rowsAnalyzed} 条），严禁轻穿透晋级`;
    } else if (isNonEvmChain && effectiveBuckets.penetrationStatus === 'partial') {
      const reasons: string[] = [];
      if (!nonEvmTop50Ok) reasons.push(`Top50 ${fmtPctText(effectiveBuckets.top50LivePct, 1)} < 95%`);
      if (effectiveBuckets.koreanCexPct !== null && effectiveBuckets.koreanCexPct >= 1) reasons.push(`韩所 ${fmtPctText(effectiveBuckets.koreanCexPct, 2)} ≥ 1%`);
      if (effectiveBuckets.globalCexCustodyPct !== null && effectiveBuckets.globalCexCustodyPct >= 5) reasons.push(`国际所 ${fmtPctText(effectiveBuckets.globalCexCustodyPct, 2)} ≥ 5%`);
      if (effectiveBuckets.bridgeSuspectedPct !== null && effectiveBuckets.bridgeSuspectedPct >= 5) reasons.push(`跨链桥 ${fmtPctText(effectiveBuckets.bridgeSuspectedPct, 2)} ≥ 5%`);
      if (effectiveBuckets.dexLpPct !== null && effectiveBuckets.dexLpPct >= 5) reasons.push(`DEX池 ${fmtPctText(effectiveBuckets.dexLpPct, 2)} ≥ 5%`);
      if (!nonEvmFloatOk) reasons.push(`保守游离 ${estFloatPct !== null ? `${fmtPctText(estFloatPct, 1)}` : '—'} / ${fmtUsdCompact(estFloatUsd)} 超限或缺失 FDV`);
      if (!nonEvmSecurityClean) reasons.push('GoPlus 对应链未干净通过或关键权限字段缺失');
      if (!cycleWashoutClean) reasons.push('未通过窒息洗盘/非坟场日线验证');
      if (!krwCleanForLight) reasons.push('韩所托管或现货占比未通过 H5');
      if (!perpGateOk) reasons.push('永续窗口或成交/OI 未通过 H6');
      if (!unlock90dOk) reasons.push('90d 真外部解锁未通过 T5');
      detail = `当前非 EVM 链（${input.chainNorm}）未满足轻量版晋级全部条件（${reasons.join('；') || '待补齐核验'}），停留在部分穿透观察态`;
    } else if (effectivePenetrationStatus === 'partial') {
      detail = `当前链（${input.chainNorm}）仅部分穿透（缺全量链上 RPC 合约/EOA 实证），严禁按纸面集中度升级候选`;
    } else {
      detail = `当前链（${input.chainNorm}）暂未穿透 Top50 持仓数据，诚实标为未穿透，严禁编造控盘率`;
    }
    pushEv('gate-h1-penetration', 'control', 'conflicting', `[控盘·闸门] ${detail}。`);
  }

  // H2_SECURITY_VERIFIED
  if (isNonEvmChain && effectivePenetrationStatus !== 'full' && !nonEvmSecurityClean) {
    failedGates.push('H2_SECURITY_VERIFIED');
    if (!t4Hit) {
      const msg = !security.supported || security.source !== expectedNonEvmGoPlusSource || security.verdict === 'UNKNOWN'
        ? `[安全·闸门] GoPlus ${input.chainNorm.toUpperCase()} 安全检查未完成或关键权限字段缺失，拒绝非 EVM 轻量晋级。`
        : '[安全·闸门] 非 EVM 轻量晋级要求 GoPlus 零提醒 CLEAN 通过，当前含 CAUTION 提醒项，留待观察复核。';
      pushEv('gate-h2-security-non-evm', 'security', 'conflicting', msg);
    }
  } else if (!security.supported || (security.verdict !== 'CLEAN' && security.verdict !== 'CAUTION')) {
    failedGates.push('H2_SECURITY_VERIFIED');
    if (!t4Hit) {
      pushEv('gate-h2-security-unknown', 'security', 'conflicting', '[安全·闸门] GoPlus 合约安全尚未完成核验，暂留观察待过考。');
    }
  } else if (security.verdict === 'CAUTION') {
    const reasons = security.cautionReasons.length > 0 ? security.cautionReasons.join('、') : '存在代理或未开源提醒';
    pushEv(
      'sec-caution-note',
      'security',
      'conflicting',
      `[安全·冲突保留] GoPlus 检出需人工复核项（${reasons}），请核查代理管理员/时间锁权限。`,
    );
  } else {
    pushEv('sec-clean', 'security', 'supporting', '[安全·支持] GoPlus 合约审计通过：无增发、无蜜罐、无暂停/黑名单且无高税。');
  }

  // H3_EFFECTIVE_CONTROL (+ T2 纯裸 EOA 降级；non_evm_light 改为严格校验 Top50 >= 95% 且不伪造合约/EOA 拆分)
  if (effectivePenetrationStatus === 'non_evm_light') {
    // 已通过上方 nonEvmTop50Ok（>=95%）与 nonEvmBucketsClean，不重复写入 EVM 硬锁/EOA 虚假证据
  } else if (effectiveBuckets.t2BareEoaRisk) {
    failedGates.push('H3_EFFECTIVE_CONTROL');
    pushEv(
      'gate-h3-t2-bare-eoa',
      'control',
      'conflicting',
      `[控盘·冲突保留] 触发 T2 纯裸 EOA 警报：硬合约锁仓仅 ${fmtPctText(effectiveBuckets.hardLockContractPct, 2)}（<10%），裸 EOA 占 ${fmtPctText(effectiveBuckets.controlledEoaPct, 2)}（≥50%），缺乏链上合约硬锁，存在裸 EOA 突袭砸盘风险。`,
    );
  } else if (effectiveBuckets.effectiveControlMinPct === null || effectiveBuckets.effectiveControlMinPct < 85) {
    failedGates.push('H3_EFFECTIVE_CONTROL');
    if (effectiveBuckets.effectiveControlMinPct !== null) {
      pushEv(
        'gate-h3-control-low',
        'control',
        'conflicting',
        `[控盘·闸门] 真实有效控盘区间 ${fmtPctText(effectiveBuckets.effectiveControlMinPct, 2)}–${fmtPctText(effectiveBuckets.effectiveControlMaxPct, 2)}（下限未达 85% 门槛；硬锁 ${fmtPctText(effectiveBuckets.hardLockContractPct, 2)} + EOA ${fmtPctText(effectiveBuckets.controlledEoaPct, 2)}）。`,
      );
    }
  } else {
    pushEv(
      'ctrl-strong',
      'control',
      'supporting',
      `[控盘·支持] 真实有效控盘区间 ${fmtPctText(effectiveBuckets.effectiveControlMinPct, 2)}–${fmtPctText(effectiveBuckets.effectiveControlMaxPct, 2)}（硬合约锁 ${fmtPctText(effectiveBuckets.hardLockContractPct, 2)} + 可控 EOA ${fmtPctText(effectiveBuckets.controlledEoaPct, 2)}，Top50 外散户尾盘仅 ${fmtPctText(effectiveBuckets.tailOutsideTop50Pct, 2)}）。`,
    );
  }

  // H4_TRUE_FLOAT_CAP（non_evm_light 使用保守估算游离上限 <= 15% 且 <= $15M）
  if (effectivePenetrationStatus === 'non_evm_light') {
    const floatTag = (estFloatUsd ?? Infinity) <= 3_000_000 ? '超轻极控（<$3M，估算）' : '强控波段（$3M–$15M，估算）';
    pushEv(
      'ctrl-light-float-non-evm',
      'control',
      'supporting',
      `[控盘·支持] 非 EVM 保守估算外部游离盘 ≤ ${fmtUsdCompact(estFloatUsd)}（≤ ${fmtPctText(estFloatPct, 1)}），达 ${floatTag} 标尺（未拆合约/EOA，需人工复核）。`,
    );
  } else if (effectiveBuckets.trueFloatMaxUsd === null || effectiveBuckets.trueFloatMaxUsd > 15_000_000) {
    failedGates.push('H4_TRUE_FLOAT_CAP');
    if (effectiveBuckets.trueFloatMaxUsd !== null) {
      pushEv(
        'gate-h4-float-heavy',
        'control',
        'conflicting',
        `[控盘·闸门] 真实外部散户游离盘上限 ${fmtUsdCompact(effectiveBuckets.trueFloatMaxUsd)}（超过 $15M 硬门槛，拉升接盘成本偏重）。`,
      );
    } else if (effectivePenetrationStatus === 'full') {
      pushEv('gate-h4-no-fdv', 'control', 'conflicting', '[控盘·闸门] 缺少有效 FDV 数据，无法核定真实外部散户美元游离盘上限。');
    }
  } else {
    const floatTag = effectiveBuckets.trueFloatMaxUsd <= 3_000_000 ? '超轻极控（<$3M）' : '强控波段（$3M–$15M）';
    pushEv(
      'ctrl-light-float',
      'control',
      'supporting',
      `[控盘·支持] 真实外部散户游离盘仅 ${fmtUsdCompact(effectiveBuckets.trueFloatMinUsd)}–${fmtUsdCompact(effectiveBuckets.trueFloatMaxUsd)}（${fmtPctText(effectiveBuckets.trueFloatMinPct, 2)}–${fmtPctText(effectiveBuckets.trueFloatMaxPct, 2)}），达 ${floatTag} 标尺。`,
    );
  }

  // H5_KRW_CLEAN
  if (!krwCleanForLight) {
    failedGates.push('H5_KRW_CLEAN');
    if (!vetoCodes.includes('T3_CEX_KRW_TRAP')) {
      const parts: string[] = [];
      if (krwPctTooHigh) parts.push(`链上韩所托管 ${fmtPctText(effectiveBuckets.koreanCexPct, 2)}（≥5%）`);
      if (krwShareTooHigh) parts.push(`韩所现货占比 ${fmtPctText(krw.krwSpotSharePct, 1)}（≥35%）`);
      if (effectiveBuckets.hiddenKoreanColdWalletSuspected) {
        parts.push('韩所高占比但 Top20 未见韩所标签，高度疑似存在未打标隐藏韩所冷钱包');
      }
      pushEv('gate-h5-krw', 'krw', 'conflicting', `[韩所·闸门] ${parts.join('；')}，强制留在观察池。`);
    }
  } else if (effectivePenetrationStatus === 'full' || effectivePenetrationStatus === 'non_evm_light') {
    pushEv(
      'krw-clean',
      'krw',
      'supporting',
      `[韩所·支持] 韩所托管洁净（链上已标 ${fmtPctText(effectiveBuckets.koreanCexPct, 2)}，现货占比 ${fmtPctText(krw.krwSpotSharePct ?? 0, 1)}）${effectivePenetrationStatus === 'non_evm_light' ? `（注意：${input.chainNorm === 'sui' ? 'Sui 无内置韩所冷仓种子' : '非 EVM 韩所冷仓种子覆盖有限'}，仍需人工复核）` : '，无韩国散户抛压包袱'}。`,
    );
  }

  // H6_PERP_AMPLIFIER（老币洗盘补充池须具备 BN 永续或 ≥2 家主流永续）
  if (!perpGateOk) {
    failedGates.push('H6_PERP_AMPLIFIER');
    if (!vetoCodes.includes('T1_NO_EXIT_OR_DEAD')) {
      const msg = isOldWashoutPool && perp.perpVenues.length > 0 && !perp.hasBinancePerp && perp.perpVenues.length < 2
        ? `老币洗盘补充池要求币安永续或 ≥2 家主流永续（当前仅 ${perp.perpVenues.join('/')}），降级观察过滤噪声`
        : perp.windowStage === 'window_a_alpha_only'
          ? '仅在 Binance Alpha 在轨、缺主流永续放大器，待上线主流永续催化'
          : `盘面成交（${fmtUsdCompact(input.totalVol24hUsd)}）与 6 所单边 OI（${fmtUsdCompact(perp.totalOiUsd)}）偏低`;
      pushEv('gate-h6-perp', 'perp', 'conflicting', `[衍生品·闸门] ${msg}。`);
    }
  } else {
    const stageLabel = perp.windowStage === 'window_b' ? 'Window B（已上 BN 永续）' : 'Window A（外所永续）';
    pushEv(
      'perp-ready',
      'perp',
      'supporting',
      `[衍生品·支持] ${stageLabel}，覆盖 ${perp.perpVenues.join('/')}，6 所单边 OI ${fmtUsdCompact(perp.totalOiUsd)}${perp.oiToMcPct !== null ? `（OI/MC ${fmtPctText(perp.oiToMcPct, 1)}）` : ''}。`,
    );
  }

  // H7_OLD_WASHOUT_CYCLE（>180d 老币补充池强制要求日线窒息洗盘且未触 15x 坟场/180d 过热）
  if (isOldWashoutPool && !cycleWashoutClean) {
    failedGates.push('H7_OLD_WASHOUT_CYCLE');
    if (!vetoCodes.includes('T6_100X_GRAVEYARD')) {
      const detail = cycle === null
        ? '缺少可用大所日线，无法核验老币是否处于二次窒息洗盘'
        : `未满足老币二次窒息洗盘条件（回撤 ${fmtPctText(cycle.athDrawdownPct, 1)} 须 ≤-40%，7d 缩量比 ${fmtPctText(cycle.volRatio7dToPeakPct, 1)} 须 ≤20%；日线覆盖 ${cycle.days}d${ageDays !== null ? ` / 上线 ${Math.round(ageDays)}d` : ''}）`;
      pushEv('gate-h7-old-washout', 'cycle', 'conflicting', `[周期·闸门] ${detail}。`);
    }
  }

  // T5_UNLOCK_LINKAGE（观察池 90d 真外部解锁联动）
  if (!unlock90dOk) {
    failedGates.push('T5_UNLOCK_LINKAGE');
    if (!vetoCodes.includes('T5_IMMINENT_EXTERNAL_UNLOCK')) {
      pushEv(
        'gate-t5-unlock-90d',
        'unlock',
        'conflicting',
        `[解锁·闸门] 观察池登记未来 90d 真外部抛压解锁占流通 ${fmtPctText(unlockLinkage.externalReal90dPct, 1)}（≥10%），降级观察待消化。`,
      );
    }
  } else if (unlockLinkage.watchedTokenId !== null && unlockLinkage.externalReal90dTokens > 0) {
    pushEv(
      'unlock-watched-mild',
      'unlock',
      'neutral',
      `[解锁·中性] 观察池已登记未来 90d 真外部解锁 ${Math.round(unlockLinkage.externalReal90dTokens).toLocaleString('en-US')} 枚（占流通 ${fmtPctText(unlockLinkage.externalReal90dPct, 1)}），低于 10% 红线。`,
    );
  } else {
    pushEv(
      'unlock-manual-reminder',
      'unlock',
      'neutral',
      '[解锁·中性] 未录入观察池外部解锁日历，外部 90d VC / 12 个月悬崖须人工复核。',
    );
  }

  // ==================== 三、附加洗盘/特征线索证据 ====================

  // 窒息洗盘共振
  if (
    cycle !== null
    && cycle.athDrawdownPct !== null
    && cycle.athDrawdownPct <= -40
    && cycle.volRatio7dToPeakPct !== null
    && cycle.volRatio7dToPeakPct <= 20
    && (input.totalVol24hUsd >= 250_000 || perp.totalOiUsd >= 500_000)
  ) {
    pushEv(
      'cycle-suffocated-washout',
      'cycle',
      'supporting',
      `[周期·支持] 经历回撤 ${fmtPctText(Math.abs(cycle.athDrawdownPct), 1)} 且近 7d 均量萎缩至峰值 ${fmtPctText(cycle.volRatio7dToPeakPct, 1)}（窒息洗盘但盘面存活）。`,
    );
  } else if (cycle === null) {
    pushEv('cycle-no-kline', 'cycle', 'neutral', '[周期·中性] 仅 Alpha 链上交易，暂无大所日线，百倍墓地项暂不适用。');
  }

  // nonce=0 静态冷仓集群
  if (buckets.zeroNonceEoaPct !== null && buckets.zeroNonceEoaPct >= 2) {
    const clusterExtra = buckets.syncRoundZeroNonceClusterCount >= 2 && buckets.syncRoundZeroNonceClusterPct !== null
      ? `，含 ${buckets.syncRoundZeroNonceClusterCount} 个同步整数余额集群（${fmtPctText(buckets.syncRoundZeroNonceClusterPct, 2)}）`
      : '';
    pushEv(
      'ctrl-zero-nonce-cluster',
      'control',
      'supporting',
      `[控盘·支持] Top50 检出 ${fmtPctText(buckets.zeroNonceEoaPct, 2)} 的 nonce=0 静态冷仓 EOA${clusterExtra}（符合 BTW 式提币吸筹特征，须持续盯防向 CEX 划转）。`,
    );
  }

  // 跨链桥中性提示（未达 40% 红线但 >= 5%）
  if (
    buckets.bridgeSuspectedPct !== null
    && buckets.bridgeSuspectedPct >= 5
    && !vetoCodes.includes('BRIDGE_FAKE_CONTROL')
  ) {
    pushEv(
      'ctrl-bridge-note',
      'control',
      'neutral',
      `[控盘·中性] 检出 ${fmtPctText(buckets.bridgeSuspectedPct, 2)} 疑似跨链桥仓位（已从确认硬锁仓扣除，未递归拆包目标链）。`,
    );
  }

  // Pre-TGE / Booster 孵化背书
  if (input.onlineTge) {
    pushEv('disc-pre-tge', 'discovery', 'supporting', '[发现·支持] Binance Wallet Pre-TGE / Booster 孵化标的。');
  }

  // 永续高 OI/MC 或负费率轧空燃料
  if (
    (perp.oiToMcPct !== null && perp.oiToMcPct >= 25)
    || (perp.minFunding8h !== null && perp.minFunding8h <= -0.0005)
  ) {
    const perpCueParts: string[] = [];
    if (perp.oiToMcPct !== null && perp.oiToMcPct >= 25) {
      perpCueParts.push(`6 所单边 OI/MC 达 ${fmtPctText(perp.oiToMcPct, 1)}`);
    }
    if (perp.minFunding8h !== null && perp.minFunding8h <= -0.0005) {
      perpCueParts.push(`最低 8h 折算费率 ${fmtRate8hPct(perp.minFunding8h)}`);
    }
    pushEv('perp-squeeze-fuel', 'perp', 'supporting', `[衍生品·支持] ${perpCueParts.join('，')}，具备空头拥挤与高杠杆博弈燃料。`);
  }

  // 同名撞车自动平反提示
  if (krw.krwCollisionIgnored) {
    pushEv('krw-collision-ignored', 'krw', 'neutral', '[韩所·中性] 已自动屏蔽价格偏离 >45% 的韩所同名撞车标的，未误计韩所成交占比。');
  }
  if (perp.perpCollisionIgnored) {
    pushEv('perp-collision-ignored', 'perp', 'neutral', '[衍生品·中性] 已自动屏蔽价格偏离过大的永续同名撞车标的。');
  }

  // ==================== 四、三栏最终裁决与层级 ====================
  let verdict: AlphaControlVerdict;
  let tier: AlphaControlTier = null;
  if (vetoCodes.length > 0) {
    verdict = 'rejected';
  } else if (failedGates.length === 0) {
    verdict = 'candidate';
    const tierFloatUsd = effectivePenetrationStatus === 'non_evm_light'
      ? estFloatUsd
      : effectiveBuckets.trueFloatMaxUsd;
    tier = tierFloatUsd !== null && tierFloatUsd <= 3_000_000
      ? 'btw_micro'
      : 'strong_swing';
  } else {
    verdict = 'watch';
  }

  // 主摘要：rejected 优先取首条 veto，watch 优先取首条 conflicting，candidate 优先取首条 supporting
  const primary = (verdict === 'rejected'
    ? evidences.find(e => e.stance === 'veto')
    : verdict === 'watch'
      ? evidences.find(e => e.stance === 'conflicting')
      : evidences.find(e => e.stance === 'supporting'))
    ?? evidences[0];

  return {
    alphaKey: input.alphaKey,
    alphaId: input.alphaId,
    symbol: input.symbol,
    name: input.name,
    chainNorm: input.chainNorm,
    chainIdRaw: input.chainIdRaw,
    evmChainId: input.evmChainId,
    contractAddress: input.contractAddress,
    contractShort: input.contractAddress ? shortHex(input.contractAddress) : null,
    decimals: input.decimals,
    listingTime: input.listingTime,
    ageDays,
    inDefaultWindow,
    trackPool,
    nonEvmManualReview,
    onlineTge: input.onlineTge,
    onlineAirdrop: input.onlineAirdrop,
    alphaStatus: input.alphaStatus,
    listingCex: input.listingCex,
    cexCoinName: input.cexCoinName,
    hasPriceMatchedBnSpot: input.hasPriceMatchedBnSpot,
    bnTags: [...input.bnTags],

    priceUsd: input.priceUsd,
    marketCapUsd: input.marketCapUsd,
    fdvUsd: input.fdvUsd,
    circulatingSupply: input.circulatingSupply,
    totalSupply: input.totalSupply,
    alphaLiquidityUsd: input.alphaLiquidityUsd,
    alphaVolume24hUsd: input.alphaVolume24hUsd,
    dexLiquidityUsd: input.dexLiquidityUsd,
    dexVolume24hUsd: input.dexVolume24hUsd,
    dexTurnoverToLiq24h: input.dexTurnoverToLiq24h,
    totalSpotVol24hUsd: input.totalSpotVol24hUsd,
    totalVol24hUsd: input.totalVol24hUsd,
    holdersCount: input.holdersCount,

    verdict,
    tier,
    windowStage: perp.windowStage,
    penetrationStatus: effectivePenetrationStatus,
    vetoCodes,
    failedGates,
    effectiveControlMinPct: effectiveBuckets.effectiveControlMinPct,
    effectiveControlMaxPct: effectiveBuckets.effectiveControlMaxPct,
    trueFloatMinUsd: effectiveBuckets.trueFloatMinUsd,
    trueFloatMaxUsd: effectiveBuckets.trueFloatMaxUsd,

    buckets: effectiveBuckets,
    security,
    perp,
    krw,
    cycle,
    unlockLinkage,
    topHoldersPreview: [...input.topHoldersPreview],

    primaryEvidence: primary?.summary ?? '等待深扫取证',
    evidences,

    watchedTokenId: unlockLinkage.watchedTokenId,
    discoveredAt: input.discoveredAt,
    deepScannedAt: input.deepScannedAt,
    updatedAt: now,
  };
}

/** 仅按最新当前时间与观察池解锁联动实时重算既有记录（0 外网请求，供状态视图动态联结）。 */
export function reevaluateAlphaRecordWithLinkage(
  record: AlphaControlRecord,
  now: number,
  unlockLinkage: AlphaControlUnlockLinkage,
): AlphaControlRecord {
  const evaluated = evaluateAlphaControlToken({
    now,
    alphaKey: record.alphaKey,
    alphaId: record.alphaId,
    symbol: record.symbol,
    name: record.name,
    chainNorm: record.chainNorm,
    chainIdRaw: record.chainIdRaw,
    evmChainId: record.evmChainId,
    contractAddress: record.contractAddress,
    decimals: record.decimals,
    listingTime: record.listingTime,
    trackPool: record.trackPool,
    onlineTge: record.onlineTge,
    onlineAirdrop: record.onlineAirdrop,
    alphaStatus: record.alphaStatus,
    listingCex: record.listingCex,
    cexCoinName: record.cexCoinName,
    hasPriceMatchedBnSpot: record.hasPriceMatchedBnSpot,
    bnTags: record.bnTags,
    priceUsd: record.priceUsd,
    marketCapUsd: record.marketCapUsd,
    fdvUsd: record.fdvUsd,
    circulatingSupply: record.circulatingSupply,
    totalSupply: record.totalSupply,
    alphaLiquidityUsd: record.alphaLiquidityUsd,
    alphaVolume24hUsd: record.alphaVolume24hUsd,
    dexLiquidityUsd: record.dexLiquidityUsd,
    dexVolume24hUsd: record.dexVolume24hUsd,
    dexTurnoverToLiq24h: record.dexTurnoverToLiq24h,
    totalSpotVol24hUsd: record.totalSpotVol24hUsd,
    totalVol24hUsd: record.totalVol24hUsd,
    holdersCount: record.holdersCount,
    buckets: record.buckets,
    topHoldersPreview: record.topHoldersPreview,
    security: record.security,
    perp: record.perp,
    krw: record.krw,
    cycle: record.cycle,
    unlockLinkage,
    discoveredAt: record.discoveredAt,
    deepScannedAt: record.deepScannedAt,
  });
  // 保留原样本更新时间（不因纯只读读取推进 updatedAt）
  return { ...evaluated, updatedAt: record.updatedAt };
}
