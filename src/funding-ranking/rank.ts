import { normalizedFunding8h } from '../vendor/perpetual-spreads.ts';
import { MAX_FUTURE_MS, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { FUNDING_RANK_LIMIT, type FundingRankingCoverage, type FundingRankingRow, type FundingRankingSnapshot } from './snapshot.ts';

// The collector carries nullable metadata for clearing old directory fields.
type FundingQuote = Omit<PerpetualQuote, 'assetClass' | 'identitySource' | 'identityVerified' | 'takerFeeRate' | 'takerFeeAt' | 'takerFeeSource'>;

interface FundingContract {
  market: { symbol: string; quoteCurrency: string; delisting?: boolean; delistingAt?: number | null };
  quote?: FundingQuote;
  observation: { sourceAt: number | null; receivedAt: number; transport: 'ws' | 'rest'; connected: boolean } | null;
}

interface FundingVenue {
  id: string;
  name: string;
  online: boolean;
  failed: boolean;
  contracts: FundingContract[];
}

export interface FundingRankingFeed {
  read(): FundingVenue[];
  retain(): () => void;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function rankFunding(venues: FundingVenue[], now: number): FundingRankingSnapshot {
  const coverage: FundingRankingCoverage = { venues: venues.length, onlineVenues: 0, contracts: 0, eligible: 0, missing: 0, stale: 0 };
  const rows: FundingRankingRow[] = [];
  for (const venue of venues) {
    if (venue.online) coverage.onlineVenues++;
    for (const { market, quote, observation } of venue.contracts) {
      if (market.delisting && market.delistingAt != null && market.delistingAt <= now) continue;
      coverage.contracts++;
      const rate8h = quote && normalizedFunding8h(quote);
      const annualizedRate = (rate8h ?? 0) * 3 * 365;
      if (!quote || quote.fundingRate === null || quote.fundingIntervalHours === null || rate8h == null || !Number.isFinite(annualizedRate)) {
        coverage.missing++;
        continue;
      }
      if (!observation?.connected || observation.receivedAt > now + MAX_FUTURE_MS || normalizedFunding8h(quote, now) === null) {
        coverage.stale++;
        continue;
      }
      rows.push({ exchange: venue.id, exchangeName: venue.name, symbol: market.symbol, quoteCurrency: market.quoteCurrency,
        fundingRate: quote.fundingRate, intervalHours: quote.fundingIntervalHours, rate8h, annualizedRate,
        sourceAt: observation.sourceAt, receivedAt: observation.receivedAt, transport: observation.transport });
    }
  }
  rows.sort((left, right) => right.rate8h - left.rate8h || compareText(left.exchange, right.exchange) || compareText(left.symbol, right.symbol));
  coverage.eligible = rows.length;
  let topAbsApr: number | null = null;
  for (const row of rows) {
    const abs = Math.abs(row.annualizedRate);
    if (topAbsApr === null || abs > topAbsApr) topAbsApr = abs;
  }
  const allOnline = coverage.onlineVenues === coverage.venues;
  let status: FundingRankingSnapshot['status'] = 'connecting';
  if (rows.length) status = allOnline && rows.length === coverage.contracts ? 'live' : 'partial';
  else if (coverage.stale || (coverage.contracts && allOnline) || (venues.length && venues.every(venue => venue.failed))) status = 'unavailable';
  return { schemaVersion: 1, status, generatedAt: now, coverage, topAbsApr, rows: rows.slice(0, FUNDING_RANK_LIMIT) };
}
