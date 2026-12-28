export const FUNDING_RANK_LIMIT = 30;
export const FUNDING_RANKING_OPERATION = 'fundingRanking.snapshot';

export interface FundingRankingRow {
  exchange: string;
  exchangeName: string;
  symbol: string;
  quoteCurrency: string;
  /** Rates are decimal fractions. */
  fundingRate: number;
  intervalHours: number;
  rate8h: number;
  annualizedRate: number;
  sourceAt: number | null;
  receivedAt: number;
  transport: 'ws' | 'rest';
  base?: string;
  assetClass?: 'crypto' | 'equity';
  marketCapRank?: number | null;
  fdvUsd?: number | null;
  volume24hUsd?: number | null;
  openInterestUsd?: number | null;
  oiSupported?: boolean;
  oiFallback?: boolean;
}

export interface FundingRankingFundamentalsStatus {
  ready: boolean;
  count: number;
  error: string | null;
}

export interface FundingRankingCoverage {
  venues: number;
  onlineVenues: number;
  contracts: number;
  eligible: number;
  missing: number;
  stale: number;
}

export interface FundingRankingSnapshot {
  schemaVersion: 1;
  status: 'connecting' | 'live' | 'partial' | 'snapshot' | 'unavailable';
  /** Time the displayed ranking was calculated, in epoch milliseconds. */
  generatedAt: number;
  coverage: FundingRankingCoverage;
  /** Full-universe max |annualizedRate| across all eligible contracts before top-30 truncation. */
  topAbsApr?: number | null;
  fundamentalsStatus?: FundingRankingFundamentalsStatus;
  rows: FundingRankingRow[];
}

const statuses: ReadonlySet<unknown> = new Set<FundingRankingSnapshot['status']>(['connecting', 'live', 'partial', 'snapshot', 'unavailable']);
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const timestamp = (value: unknown): value is number => count(value) && value > 0 && value <= 8.64e15;
const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const rate = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const optNonNegNum = (value: unknown): boolean => value === undefined || value === null || (rate(value) && value >= 0);
const optPosInt = (value: unknown): boolean => value === undefined || value === null || (count(value) && value > 0);
const optBool = (value: unknown): boolean => value === undefined || typeof value === 'boolean';

function validRow(value: unknown): value is FundingRankingRow {
  return record(value)
    && label(value.exchange) && label(value.exchangeName) && label(value.symbol) && label(value.quoteCurrency)
    && rate(value.fundingRate) && rate(value.intervalHours) && value.intervalHours > 0 && value.intervalHours <= 168
    && rate(value.rate8h) && rate(value.annualizedRate)
    && (value.sourceAt === null || timestamp(value.sourceAt)) && timestamp(value.receivedAt)
    && (value.transport === 'ws' || value.transport === 'rest')
    && (value.base === undefined || label(value.base))
    && (value.assetClass === undefined || value.assetClass === 'crypto' || value.assetClass === 'equity')
    && optPosInt(value.marketCapRank)
    && optNonNegNum(value.fdvUsd)
    && optNonNegNum(value.volume24hUsd)
    && optNonNegNum(value.openInterestUsd)
    && optBool(value.oiSupported)
    && optBool(value.oiFallback);
}

function validFundamentalsStatus(value: unknown): value is FundingRankingFundamentalsStatus {
  return record(value)
    && typeof value.ready === 'boolean'
    && count(value.count)
    && (value.error === null || typeof value.error === 'string');
}

export function parseFundingRankingSnapshot(value: unknown): FundingRankingSnapshot {
  if (record(value) && value.schemaVersion === 1 && statuses.has(value.status) && timestamp(value.generatedAt)
    && record(value.coverage) && Array.isArray(value.rows) && value.rows.length <= FUNDING_RANK_LIMIT && value.rows.every(validRow)) {
    const { venues, onlineVenues, contracts, eligible, missing, stale } = value.coverage;
    const rawTopAbsApr = value.topAbsApr;
    const validTopAbsApr = rawTopAbsApr === undefined || rawTopAbsApr === null || (rate(rawTopAbsApr) && rawTopAbsApr >= 0);
    const rawFundStatus = value.fundamentalsStatus;
    const validFundStatus = rawFundStatus === undefined || validFundamentalsStatus(rawFundStatus);
    if (validTopAbsApr && validFundStatus && count(venues) && count(onlineVenues) && onlineVenues <= venues && count(contracts) && count(eligible)
      && count(missing) && count(stale) && contracts === eligible + missing + stale && value.rows.length === Math.min(eligible, FUNDING_RANK_LIMIT)
      && Boolean(value.rows.length) === (value.status === 'live' || value.status === 'partial' || value.status === 'snapshot')) {
      return { schemaVersion: 1, status: value.status as FundingRankingSnapshot['status'], generatedAt: value.generatedAt,
        coverage: { venues, onlineVenues, contracts, eligible, missing, stale },
        ...(rawTopAbsApr !== undefined ? { topAbsApr: rawTopAbsApr } : {}),
        ...(rawFundStatus !== undefined ? { fundamentalsStatus: rawFundStatus } : {}),
        rows: value.rows };
    }
  }
  throw new Error('资金费率排行快照格式无效');
}
