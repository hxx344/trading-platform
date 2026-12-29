import { DEFAULT_FUNDING_ARB_QUERY, isFundingArbVenueId, parseAssetKey, type FundingArbOpportunityRow, type FundingArbStateView } from '../../src/funding-arb/types.ts';
import type { Scope } from './readonly.ts';

const choice = (...values: string[]) => ({ type: 'string', enum: values });
const number = (minimum: number, maximum: number, type = 'number') => ({ type, minimum, maximum });
const costs = {
  execMode: choice('maker', 'taker'), paybackBasis: choice('hist', 'current'), varTier: choice('base', '1k', '100k'),
  notional: number(1, 10_000_000), holdingHours: number(1, 168, 'integer'), leverage: number(1, 20),
  bufferPct: number(0, 100), slippageBps: number(0, 1000),
};
const filters = {
  viewMode: choice('bestPerAsset', 'allPairs'), window: choice('24h', '3d', '7d'),
  category: choice('all', 'crypto', 'equity'), stability: choice('all', 'high', 'medium_plus', 'sufficient'),
  minGap: number(-500, 1000), maxPaybackDays: number(0, 365),
};
export const fundingProperties = { ...costs, ...filters };
const ranking = ['symbol', 'venue', 'sort', 'limit', 'page', ...Object.keys(fundingProperties)];
const history = ['range', 'after'];
// Single source for discovery, authorization and parameter compatibility.
type Spec = { scope: Scope; keys: string[] };
const spec = (scope: Scope, ...keys: string[]): Spec => ({ scope, keys });
const state = spec('portfolio');
export const modules: Record<string, Record<string, Spec>> = {
  options: { state, performance: state, rfq: state, market: spec('portfolio', 'expiry'), iv: spec('public', 'currency', 'ivWindow') },
  native_spread: { state, symbols: state },
  fundingbook: { state, round: spec('portfolio', 'roundId') },
  mev: { state },
  crossex: { state: spec('portfolio', 'pair'), history: spec('portfolio', 'pair', 'historyView', 'status', 'limit', 'page') },
  exdiv_arb: { state },
  cap_yt: { state, history: spec('portfolio', ...history) },
  funding_arb: {
    state: spec('public', ...ranking), funding_opportunities: spec('public', ...ranking),
    detail: spec('public', 'id', 'symbol', 'longVenue', 'shortVenue', 'hours', ...Object.keys(costs)),
    backfill: spec('public', 'venue', 'filter', 'symbol', 'gapPage', 'page'),
  },
  token_regime: { state: spec('public'), detail: spec('public', 'id', 'range', 'interval') },
  crowdsec: { state: spec('system') },
  apyx: { state: spec('public'), history: spec('public', ...history), exec: state, flash_loop: state },
};
export const moduleViews = [...new Set(Object.values(modules).flatMap(value => Object.keys(value)))];

export function fundingParams(args: Record<string, unknown>, error: (message: string) => Error) {
  const qs = new URLSearchParams();
  for (const [key, rule] of Object.entries(fundingProperties)) {
    const value = args[key];
    if (value === undefined) continue;
    if ('enum' in rule) {
      if (typeof value !== 'string' || !rule.enum.includes(value)) throw error(`${key} 须为 ${rule.enum.join('、')}`);
    } else if (typeof value !== 'number' || !Number.isFinite(value) || value < rule.minimum || value > rule.maximum
      || (rule.type === 'integer' && !Number.isInteger(value))) {
      throw error(`${key} 须在 ${rule.minimum}–${rule.maximum} 之间${rule.type === 'integer' ? '且为整数' : ''}`);
    }
    qs.set(key, String(value));
  }
  for (const name of ['venue', 'longVenue', 'shortVenue']) {
    const venue = args[name];
    if (venue !== undefined && !(name === 'venue' && venue === 'all') && !isFundingArbVenueId(venue)) throw error(`${name} 无效`);
  }
  if ((args.longVenue === undefined) !== (args.shortVenue === undefined)) throw error('longVenue 与 shortVenue 须同时提供或同时省略');
  if (args.longVenue !== undefined && args.longVenue === args.shortVenue) throw error('两腿场所不能相同');
  if (args.view === 'detail') {
    if (args.symbol !== undefined && args.id !== undefined) throw error('id 与 symbol 只能提供一个');
    const raw = args.id ?? args.symbol;
    const id = typeof raw === 'string' && parseAssetKey(args.id === undefined && !raw.includes(':') ? 'crypto:' + raw : raw);
    if (!id) throw error('funding_arb detail 需要 id（crypto:BTC 或 equity:AAPL）或 symbol');
    qs.set('assetKey', id.assetKey);
  }
  return qs;
}

function opportunity(row: FundingArbOpportunityRow) {
  const { assetKey, longVenue, shortVenue, longSymbol, shortSymbol, longFundingAt, shortFundingAt,
    longBidAskAt, shortBidAskAt, anyClosed, netAnn, historyMeanAnn, historySource, historyAsOf,
    settledStatus, stability, book, economics: e } = row;
  return {
    assetKey, longVenue, shortVenue, longSymbol, shortSymbol, longFundingAt, shortFundingAt,
    longBidAskAt, shortBidAskAt, anyClosed, netAnn, historyMeanAnn, historySource, historyAsOf, settledStatus,
    stability: stability ? { grade: stability.grade, samples: stability.samples, sufficient: stability.sufficient, spanHours: stability.spanHours } : null,
    openSpreadBps: book?.openSpreadBps ?? null, closeSpreadBps: book?.closeSpreadBps ?? null,
    economics: e ? {
      status: e.status, feasible: e.feasible, identityVerified: e.identityVerified, reasons: e.reasons,
      depthStatus: e.depthStatus, depthAt: e.depthAt, costUsd: e.costUsd, fundingUsd: e.fundingUsd,
      netUsd: e.netUsd, capitalUsd: e.capitalUsd, capitalReturnPct: e.capitalReturnPct, paybackHours: e.paybackHours,
    } : null,
  };
}
export function fundingSummary(raw: unknown) {
  const view = raw as FundingArbStateView;
  if (!Array.isArray(view?.rows)) return { unavailable: '资金费列表不可用' };
  const { generatedAt, capturedAt, totalFiltered, totalPages } = view;
  const query = view.query ? Object.fromEntries((Object.keys(DEFAULT_FUNDING_ARB_QUERY) as (keyof typeof view.query)[])
    .map(key => [key, view.query[key]])) : null;
  const venues = Array.isArray(view.venues)
    ? view.venues.map(({ id, ok, count, updatedAt, source }) => ({ id, ok, count, updatedAt, source })) : null;
  return {
    generatedAt, capturedAt, totalFiltered, totalPages, query,
    monitorSource: view.monitorSource ?? null, varSource: view.varSource ?? null,
    storageAvailable: view.storageAvailable ?? null, venues,
    units: { netAnn: 'ratio/year', historyMeanAnn: 'ratio/year', minGap: '%/year', notional: 'USD/leg' },
    rows: view.rows.map(opportunity),
  };
}
