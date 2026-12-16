// Variational 公开 /metadata/v2/stats。调用方提供原始响应和接收时刻。
export const VAR_STATS_V2_URL = 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats';

export type AssetCategory = 'crypto' | 'equity' | 'etf' | 'commodity' | 'index' | 'other';
export type ContractType = 'perpetual' | 'swap' | 'other';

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
  /** funding.next_timestamp 使用秒，目录统一为毫秒。旧快照或时间无效时缺省。 */
  nextFundingAt?: number;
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

export const RAW_TICKER = /^[A-Z0-9._-]{1,32}$/;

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

export const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const decimal = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

export const positiveNumber = (value: unknown): number | null => {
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
  const quote = asRecord(rawQuote);
  if (!quote) return null;
  const bid = positiveNumber(quote.bid);
  const ask = positiveNumber(quote.ask);
  if (bid === null || ask === null || ask < bid) return null;
  const mid = (bid + ask) / 2;
  if (!(mid > 0)) return null;
  return {
    bid: positiveQuoteString(quote.bid, bid),
    ask: positiveQuoteString(quote.ask, ask),
    spreadBps: round4(((ask - bid) / mid) * 10_000),
  };
}

export function parseVarTimestamp(value: unknown, receivedAt: number): number | null {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > receivedAt + 60_000) return null;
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
  const root = asRecord(input);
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
    const row = asRecord(raw);
    if (!row || typeof row.ticker !== 'string' || !RAW_TICKER.test(row.ticker)) continue;
    const markPrice = positiveNumber(row.mark_price);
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

    const oiObj = asRecord(row.open_interest);
    const longOiUsd = nonNegative(oiObj?.long_open_interest);
    const shortOiUsd = nonNegative(oiObj?.short_open_interest);
    const totalOiUsd = longOiUsd !== null && shortOiUsd !== null ? round2(longOiUsd + shortOiUsd) : null;

    const quotes = asRecord(row.quotes);
    const quoteUpdatedAt = parseVarTimestamp(quotes?.updated_at, receivedAt);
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

    const fundingObj = asRecord(row.funding);
    const nextFunding = asRecord(fundingObj?.next);
    const lastFunding = asRecord(fundingObj?.last);
    const rawRate = decimal(nextFunding?.annualized_rate ?? lastFunding?.annualized_rate ?? row.funding_rate);
    const fundingAnnualized = rawRate !== null && Math.abs(rawRate) < 100 ? rawRate : null;
    const rawInterval = decimal(fundingObj?.interval_seconds ?? row.funding_interval_s);
    const fundingIntervalS = rawInterval !== null && Number.isInteger(rawInterval) && rawInterval >= 3600 && rawInterval <= 86_400
      ? rawInterval
      : null;
    const nextSeconds = decimal(fundingObj?.next_timestamp);
    const nextFundingAt = nextSeconds !== null && Number.isSafeInteger(nextSeconds) ? nextSeconds * 1000 : null;
    const validNext = nextFundingAt !== null && Number.isSafeInteger(nextFundingAt)
      && nextFundingAt > receivedAt && nextFundingAt <= receivedAt + (fundingIntervalS ?? 86_400) * 1000 + 5_000;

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
      ...(validNext ? { nextFundingAt } : {}),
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
