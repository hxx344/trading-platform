// Var 标的筛选纯数据模型与解析规则（docs/var-screener.md）：
// 解析公开 /metadata/v2/stats、WS /market_status 与 WS /prices 帧，并提供合约分类与 WS 订阅编码。
import { VARIATIONAL_USER_AGENT } from '../vendor/variational-market.mjs';

export const VAR_STATS_V2_URL = 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats';
export const VAR_WS_MARKET_STATUS_URL = 'wss://omni-ws-server.prod.ap-northeast-1.variational.io/market_status';
export const VAR_WS_PRICES_URL = 'wss://omni-ws-server.prod.ap-northeast-1.variational.io/prices';
export const VAR_USER_AGENT = VARIATIONAL_USER_AGENT;

export const MAX_WATCH_SYMBOLS = 20;
export const QUOTE_STALE_MS = 10 * 60_000;
export const CONTRACT_FUNDING_INTERVAL_S = 3600;
export const SETTLEMENT_ASSET = 'USDC';

export type ConnectionState = 'connecting' | 'open' | 'retrying' | 'closed';
export type AssetCategory = 'crypto' | 'equity' | 'etf' | 'commodity' | 'index' | 'other';
export type ContractType = 'perpetual' | 'swap' | 'other';
export type MarketStatus = 'open' | 'closed' | 'unknown';
export type PriceFeedState = 'idle' | 'pending' | 'live' | 'unsupported';
export type ExternalFundingSourceKind = 'monitor' | 'public_rest' | 'idle';

export interface ExternalVenueFunding {
  venue: string;
  symbol: string;
  annualized: number;
  rate: number;
  intervalHours: number;
  nextAt: number | null;
}

export interface ExternalFundingVenueStatus {
  id: string;
  name: string;
  ok: boolean;
  count: number;
  updatedAt: number | null;
  error: string | null;
}

export interface ExternalFundingSummary {
  source: ExternalFundingSourceKind;
  updatedAt: number | null;
  matchedSymbols: number;
  venues: ExternalFundingVenueStatus[];
}

export interface VarStatsListing {
  /** 原始 ticker，如 BTC-PERP、MCD-PERP、XAU-SWAP */
  ticker: string;
  /** 去掉 -PERP / -SWAP 后缀的标的代码 */
  symbol: string;
  name: string;
  contractType: ContractType;
  category: AssetCategory;
  markPrice: number;
  volume24hUsd: number | null;
  longOiUsd: number | null;
  shortOiUsd: number | null;
  totalOiUsd: number | null;
  fundingAnnualized: number | null;
  fundingIntervalS: number | null;
  spreadBaseBps: number | null;
  spread1kBps: number | null;
  spread100kBps: number | null;
  quoteUpdatedAt: number | null;
}

export interface VarStatsPlatformSummary {
  totalVolume24hUsd: number | null;
  cumulativeVolumeUsd: number | null;
  tvlUsd: number | null;
  totalOpenInterestUsd: number | null;
  numMarkets: number | null;
}

export interface VarQuoteTier {
  bid: string;
  ask: string;
  spreadBps: number;
}

export interface VarListingQuotes {
  base: VarQuoteTier | null;
  size1k: VarQuoteTier | null;
  size100k: VarQuoteTier | null;
  updatedAt: number | null;
}

export interface VarStatsSnapshot {
  fetchedAt: number;
  platform: VarStatsPlatformSummary;
  listings: VarStatsListing[];
}

export type RwaKind = 'equity' | 'etf' | 'commodity' | 'index';

export type VarInstrumentSpec =
  | {
      underlying: string;
      instrument_type: 'perpetual_future';
      settlement_asset: 'USDC';
      funding_interval_s: 3600;
    }
  | {
      underlying: string;
      instrument_type: 'perpetual_rwa_future';
      settlement_asset: 'USDC';
      kind: RwaKind;
    };

export interface VarScreenerHistoryStats {
  samples: number;
  oiMedian24h: number | null;
  spreadBaseMedian24h: number | null;
  spread1kMedian24h: number | null;
  spread100kMedian24h: number | null;
}

export interface VarPriceStateView {
  state: PriceFeedState;
  markPrice: number | null;
  indexPrice: number | null;
  at: number | null;
  receivedAt: number | null;
  driftBps: number | null;
}

export interface VarScreenerItem extends VarStatsListing {
  marketStatus: MarketStatus;
  quoteStale: boolean;
  oiMedian24h: number | null;
  spreadBaseMedian24h: number | null;
  spread1kMedian24h: number | null;
  spread100kMedian24h: number | null;
  historySamples: number;
  watched: boolean;
  livePrice: VarPriceStateView;
  externalFunding: ExternalVenueFunding[];
}

export interface VarScreenerView {
  rest: { at: number | null; error: string | null; staleAfterMs: number; stale: boolean };
  marketStatusWs: {
    state: ConnectionState;
    since: number;
    lastMessageAt: number | null;
    reconnects: number;
    knownCount: number;
    openCount: number;
    closedCount: number;
  };
  pricesWs: {
    active: boolean;
    state: ConnectionState;
    since: number;
    lastTickAt: number | null;
    reconnects: number;
    watching: string[];
    confirmedCount: number;
    unsupportedCount: number;
    limit: number;
  };
  history: {
    windowHours: number;
    totalSnapshots: number;
    oldestAt: number | null;
  };
  externalFunding: ExternalFundingSummary;
  platform: VarStatsPlatformSummary;
  items: VarScreenerItem[];
}

export const VALID_WATCH_SYMBOL = /^[A-Z0-9][A-Z0-9._-]{0,23}$/;
const RAW_TICKER = /^[A-Z0-9._-]{1,32}$/;
const RWA_INSTRUMENT_KEY = /^P-RWA\/(EQY|ETF|CMD|IDX)-([A-Z0-9._-]+)-USDC$/;
const PERP_INSTRUMENT_KEY = /^P-([A-Z0-9._-]+)-USDC-\d+$/;
const RWA_TAG: Record<RwaKind, string> = {
  equity: 'EQY',
  etf: 'ETF',
  commodity: 'CMD',
  index: 'IDX',
};
const RWA_TAG_INVERSE: Record<string, RwaKind> = {
  EQY: 'equity',
  ETF: 'etf',
  CMD: 'commodity',
  IDX: 'index',
};

const KNOWN_COMMODITY = new Set([
  'XAU', 'XAG', 'XPD', 'XPT', 'CL', 'BZ', 'NATGAS', 'NG', 'UKOIL', 'USOIL',
  'HOIL', 'GASOL', 'COCOA', 'COPP', 'COPPER', 'OIL',
]);
const KNOWN_INDEX = new Set([
  'US500', 'US100', 'US30', 'US2K', 'US400', 'VXI', 'DXI', 'CNA50', 'TWI', 'USFNG', 'DXY',
]);
const KNOWN_ETF = new Set([
  'SPY', 'QQQ', 'IWM', 'SOXL', 'TQQQ', 'SQQQ', 'UVXY', 'VXX', 'EWY', 'EWJ', 'EWZ',
  'EWZS', 'EWT', 'EEM', 'FXI', 'KWEB', 'TLT', 'TBT', 'TMF', 'GLD', 'SLV', 'GDX', 'GDXJ', 'USO', 'UNG',
  'XLF', 'XLK', 'XLE', 'XLV', 'XLI', 'XBI', 'XLU', 'IGV', 'ARKK', 'SMH', 'SOXX', 'SOXS',
  'IBIT', 'ETHA', 'BITO', 'EIDO', 'SPCX', 'CONL', 'NVDL', 'TSLL', 'MSFU', 'MSTU', 'MUU', 'AMDL', 'AMZU',
  'TZA', 'URNM', 'KORU', 'KSTR', 'KODEX200', 'CSOPSAMSUNG2L', 'CSOPSKHYNIX2L',
]);
const KNOWN_EQUITY = new Set([
  'AAPL', 'AMZN', 'GOOGL', 'GOOG', 'META', 'MSFT', 'NVDA', 'TSLA', 'ORCL', 'BABA', 'COIN',
  'CRCL', 'AMD', 'INTC', 'MU', 'CRWV', 'PLTR', 'MCD', 'UBER', 'TSM', 'ASTS', 'IREN', 'SMCI',
  'SOFI', 'AMC', 'SNDK', 'SKHY', 'SKHYNIX', 'ARM', 'ASML', 'AVGO', 'DELL', 'GME', 'HOOD', 'IBM', 'MRVL',
  'MSTR', 'NBIS', 'NOW', 'QCOM', 'RKLB', 'TTWO', 'MRNA', 'DIS', 'KO', 'SHOP', 'CRWD', 'BX',
  'GLW', 'EBAY', 'NFLX', 'ADBE', 'PYPL', 'XYZ', 'SQ', 'SNOW', 'NET', 'PANW', 'CVNA', 'BMNR',
  'AAOI', 'LITE', 'STRC', 'ALAB', 'BE', 'USAR', 'IONQ', 'GPRO',
  'BRKB', 'XIAOMI', 'TENCENT', 'MEITUAN', 'SAMSUNG', 'SAMSUNGEM', 'LENOVO', 'POPMART', 'MINIMAX',
  'HANMI', 'HYUNDAI', 'KUAISHOU', 'LAOPU', 'SHEIN', 'UNITREE', 'ZHONGJI', 'ZHIPU', 'GIGADEVICE',
  'LGELECTRONICS', 'NAVER', 'PDD', 'JD', 'FUTU', 'MELI', 'SPOT', 'SONY', 'NVO', 'NOK', 'TXN', 'JPM', 'BSP',
]);

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const decimal = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const positive = (value: unknown): number | null => {
  const parsed = decimal(value);
  return parsed !== null && parsed > 0 ? parsed : null;
};

const nonNegative = (value: unknown): number | null => {
  const parsed = decimal(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
};

const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

function positiveQuoteString(value: unknown, numeric: number): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) return trimmed;
  }
  return numeric >= 1 ? String(numeric) : numeric.toFixed(12).replace(/\.?0+$/, '') || '0';
}

/** 仅接受正的 bid/ask 且不倒挂；低流动性标的 size_100k.bid 为负数时丢弃为 null。 */
export function quoteTierFromRaw(rawQuote: unknown): VarQuoteTier | null {
  const quote = object(rawQuote);
  if (!quote) return null;
  const bid = positive(quote.bid);
  const ask = positive(quote.ask);
  if (bid === null || ask === null || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  return {
    bid: positiveQuoteString(quote.bid, bid),
    ask: positiveQuoteString(quote.ask, ask),
    spreadBps: round4(((ask - bid) / mid) * 10_000),
  };
}

function spreadBpsFromQuote(rawQuote: unknown): number | null {
  return quoteTierFromRaw(rawQuote)?.spreadBps ?? null;
}

function parseIsoMs(value: unknown, maxMs: number): number | null {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > maxMs) return null;
  return parsed;
}

export function normalizeSymbol(ticker: string): string {
  return ticker.replace(/-(?:PERP|SWAP)$/, '');
}

export function classifyAsset(symbol: string, name: string, contractType: ContractType): AssetCategory {
  if (KNOWN_INDEX.has(symbol)) return 'index';
  if (KNOWN_ETF.has(symbol)) return 'etf';
  if (KNOWN_COMMODITY.has(symbol)) return 'commodity';
  if (KNOWN_EQUITY.has(symbol)) return 'equity';
  if (/\b(?:ETF|iShares|ProShares|SPDR|Invesco|Vanguard|Direxion|KraneShares|Roundhill|GraniteShares|Defiance)\b|\b(?:Index|Investment|Income|Bond|Treasury|Equity|Bitcoin|Ethereum|Series\s+\d+)\s+(?:Trust|Fund)\b/i.test(name)) return 'etf';
  if (/\b(?:Index|Spot|US\d+|S&P|Nasdaq|Dow|Volatility|FANG\+)\b/i.test(name) || /Index$/i.test(name)) return 'index';
  if (/\b(?:Crude|Brent|WTI|Gold|Silver|Oil|Natural Gas|Gasoline|Heating Oil|Copper|Cocoa|Platinum|Palladium)\b/i.test(name)) return 'commodity';
  if (/\b(?:Inc\.?|Corp\.?|Corporation|Incorporated|Company|Holdings|Group|Limited|Ltd\.?|Plc|NV|N\.V\.|AG|SE|SA|S\.p\.A\.?|A\/S|Oyj|PBC|Common Stock)\b|&\s*Co\.?/i.test(name)) return 'equity';
  if (contractType === 'swap') return 'other';
  return 'crypto';
}

export function parseVarStatsWithQuotes(input: unknown, receivedAt: number): { snapshot: VarStatsSnapshot; quotesBySymbol: Map<string, VarListingQuotes> } {
  const root = object(input);
  if (!root || !Array.isArray(root.listings)) {
    throw new Error('Var 公开统计接口格式无效（缺少 listings）');
  }
  const platform: VarStatsPlatformSummary = {
    totalVolume24hUsd: nonNegative(root.total_volume_24h),
    cumulativeVolumeUsd: nonNegative(root.cumulative_volume),
    tvlUsd: nonNegative(root.tvl),
    totalOpenInterestUsd: nonNegative(root.open_interest),
    numMarkets: typeof root.num_markets === 'number' && Number.isSafeInteger(root.num_markets) && root.num_markets >= 0
      ? root.num_markets
      : null,
  };

  const listings: VarStatsListing[] = [];
  const quotesBySymbol = new Map<string, VarListingQuotes>();
  for (const raw of root.listings.slice(0, 5000)) {
    const row = object(raw);
    if (!row || typeof row.ticker !== 'string' || !RAW_TICKER.test(row.ticker)) continue;
    const markPrice = positive(row.mark_price);
    if (markPrice === null) continue;

    const ticker = row.ticker;
    const symbol = normalizeSymbol(ticker);
    if (!symbol) continue;
    const contractType: ContractType = row.contract_type === 'swap'
      ? 'swap'
      : row.contract_type === 'perpetual'
        ? 'perpetual'
        : ticker.endsWith('-SWAP')
          ? 'swap'
          : ticker.endsWith('-PERP')
            ? 'perpetual'
            : 'other';
    const name = typeof row.name === 'string' ? row.name.slice(0, 100) : '';
    const category = classifyAsset(symbol, name, contractType);

    const oiObj = object(row.open_interest);
    const longOiUsd = nonNegative(oiObj?.long_open_interest);
    const shortOiUsd = nonNegative(oiObj?.short_open_interest);
    const totalOiUsd = longOiUsd !== null && shortOiUsd !== null ? round2(longOiUsd + shortOiUsd) : null;

    const quotes = object(row.quotes);
    const quoteUpdatedAt = parseIsoMs(quotes?.updated_at, receivedAt + 60_000);
    const baseQuoteTier = quoteTierFromRaw(quotes?.base);
    const size1kTier = quoteTierFromRaw(quotes?.size_1k);
    const size100kTier = quoteTierFromRaw(quotes?.size_100k);
    const spreadBaseFromField = nonNegative(row.base_spread_bps);
    const spreadBaseBps = spreadBaseFromField !== null
      ? round4(spreadBaseFromField)
      : baseQuoteTier?.spreadBps ?? null;
    const spread1kBps = size1kTier?.spreadBps ?? null;
    const spread100kBps = size100kTier?.spreadBps ?? null;

    if (!quotesBySymbol.has(symbol) || contractType === 'perpetual') {
      quotesBySymbol.set(symbol, {
        base: baseQuoteTier,
        size1k: size1kTier,
        size100k: size100kTier,
        updatedAt: quoteUpdatedAt,
      });
    }

    const fundingObj = object(row.funding);
    const nextFunding = object(fundingObj?.next);
    const lastFunding = object(fundingObj?.last);
    const rawRate = decimal(nextFunding?.annualized_rate ?? lastFunding?.annualized_rate ?? row.funding_rate);
    const fundingAnnualized = rawRate !== null && Math.abs(rawRate) < 100 ? rawRate : null;
    const rawInterval = decimal(fundingObj?.interval_seconds ?? row.funding_interval_s);
    const fundingIntervalS = rawInterval !== null && Number.isInteger(rawInterval) && rawInterval >= 3600 && rawInterval <= 86_400
      ? rawInterval
      : null;

    listings.push({
      ticker,
      symbol,
      name,
      contractType,
      category,
      markPrice,
      volume24hUsd: nonNegative(row.volume_24h),
      longOiUsd: longOiUsd !== null ? round2(longOiUsd) : null,
      shortOiUsd: shortOiUsd !== null ? round2(shortOiUsd) : null,
      totalOiUsd,
      fundingAnnualized,
      fundingIntervalS,
      spreadBaseBps,
      spread1kBps,
      spread100kBps,
      quoteUpdatedAt,
    });
  }
  return { snapshot: { fetchedAt: receivedAt, platform, listings }, quotesBySymbol };
}

export function parseVarStats(input: unknown, receivedAt: number): VarStatsSnapshot {
  return parseVarStatsWithQuotes(input, receivedAt).snapshot;
}

export function parseMarketStatusFrame(raw: unknown): Map<string, MarketStatus> | null {
  if (!Array.isArray(raw)) return null;
  const statuses = new Map<string, MarketStatus>();
  for (const entry of raw.slice(0, 5000)) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [symbol, state] = entry;
    if (typeof symbol !== 'string' || !RAW_TICKER.test(symbol)) continue;
    if (state === 'open' || state === 'closed') {
      statuses.set(normalizeSymbol(symbol), state);
    }
  }
  return statuses.size > 0 ? statuses : null;
}

export function instrumentKeyOf(spec: VarInstrumentSpec): string {
  if (spec.instrument_type === 'perpetual_rwa_future') {
    return `P-RWA/${RWA_TAG[spec.kind]}-${spec.underlying}-${SETTLEMENT_ASSET}`;
  }
  return `P-${spec.underlying}-${SETTLEMENT_ASSET}-${CONTRACT_FUNDING_INTERVAL_S}`;
}

export function parseSymbolFromInstrumentKey(rawKey: string): string | null {
  const key = rawKey.startsWith('instrument_price:') ? rawKey.slice('instrument_price:'.length) : rawKey;
  const rwa = RWA_INSTRUMENT_KEY.exec(key);
  if (rwa) return rwa[2]!;
  const perp = PERP_INSTRUMENT_KEY.exec(key);
  if (perp) return perp[1]!;
  return null;
}

/** 计算全市场低分位百分位表（值越小百分位越低，0 表示最小，100 表示最大；相同值取平均秩）。 */
export function buildLowPercentiles<K extends string>(entries: readonly { id: K; value: number }[]): Map<K, number> {
  const sorted = [...entries].sort((a, b) => a.value - b.value);
  const map = new Map<K, number>();
  const n = sorted.length;
  if (n === 0) return map;
  if (n === 1) {
    map.set(sorted[0]!.id, 0);
    return map;
  }
  let i = 0;
  while (i < n) {
    let j = i + 1;
    while (j < n && sorted[j]!.value === sorted[i]!.value) j++;
    const avgRank = (i + j - 1) / 2;
    const pct = (avgRank / (n - 1)) * 100;
    for (let k = i; k < j; k++) map.set(sorted[k]!.id, pct);
    i = j;
  }
  return map;
}

/** 按资产类别生成 WS /prices 有序去重候选合约编码（最多 4 个）。 */
export function instrumentCandidates(symbol: string, category: AssetCategory, contractType: ContractType): VarInstrumentSpec[] {
  const clean = normalizeSymbol(symbol);
  if (!/^[A-Z0-9._-]{1,24}$/.test(clean)) return [];
  const perp = (): VarInstrumentSpec => ({
    underlying: clean,
    instrument_type: 'perpetual_future',
    settlement_asset: SETTLEMENT_ASSET,
    funding_interval_s: CONTRACT_FUNDING_INTERVAL_S,
  });
  const rwa = (kind: RwaKind): VarInstrumentSpec => ({
    underlying: clean,
    instrument_type: 'perpetual_rwa_future',
    settlement_asset: SETTLEMENT_ASSET,
    kind,
  });

  const order: VarInstrumentSpec[] = [];
  if (contractType === 'swap') {
    if (category === 'index') order.push(rwa('index'), rwa('commodity'));
    else if (category === 'commodity') order.push(rwa('commodity'), rwa('index'));
    else order.push(rwa('commodity'), rwa('index'), rwa('equity'));
  } else {
    switch (category) {
      case 'equity':
        order.push(rwa('equity'), rwa('etf'), perp());
        break;
      case 'etf':
        order.push(rwa('etf'), rwa('equity'), perp());
        break;
      case 'commodity':
        order.push(rwa('commodity'), rwa('index'), perp());
        break;
      case 'index':
        order.push(rwa('index'), rwa('etf'), rwa('commodity'), perp());
        break;
      case 'crypto':
        order.push(perp(), rwa('equity'), rwa('etf'), rwa('commodity'));
        break;
      default:
        order.push(perp(), rwa('equity'), rwa('etf'), rwa('commodity'));
        break;
    }
  }
  const seen = new Set<string>();
  const unique: VarInstrumentSpec[] = [];
  for (const spec of order) {
    const key = instrumentKeyOf(spec);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(spec);
    if (unique.length >= 4) break;
  }
  return unique;
}

export type ParsedPriceFrame =
  | { kind: 'heartbeat'; at: number }
  | {
      kind: 'tick';
      instrumentKey: string;
      symbol: string;
      markPrice: number;
      indexPrice: number | null;
      timestamp: string;
      at: number;
    };

export function parsePriceFrame(raw: unknown, receivedAt: number): ParsedPriceFrame | null {
  const frame = object(raw);
  if (!frame) return null;
  if (frame.type === 'heartbeat') {
    const at = parseIsoMs(frame.timestamp, receivedAt + 60_000) ?? receivedAt;
    return { kind: 'heartbeat', at };
  }
  if (typeof frame.channel !== 'string' || !frame.channel.startsWith('instrument_price:')) return null;
  const instrumentKey = frame.channel.slice('instrument_price:'.length);
  const symbol = parseSymbolFromInstrumentKey(instrumentKey);
  if (!symbol) return null;

  const pricing = object(frame.pricing);
  if (!pricing || typeof pricing.timestamp !== 'string') return null;
  const markPrice = positive(pricing.price);
  if (markPrice === null) return null;
  const indexPrice = positive(pricing.underlying_price);
  const at = parseIsoMs(pricing.timestamp, receivedAt + 60_000) ?? receivedAt;
  return {
    kind: 'tick',
    instrumentKey,
    symbol,
    markPrice,
    indexPrice,
    timestamp: pricing.timestamp,
    at,
  };
}
