import { ContractError } from '../contracts.ts';
import {
  FUNDING_RANK_LIMIT,
  type FundingRankingCoverage,
  type FundingRankingRow,
  type FundingRankingSnapshot,
} from '../funding-ranking/snapshot.ts';
import type { ModuleHttp } from '../module-routes.ts';
import { disabledMonitor, guardMonitorReply, type MonitorControlReader } from '../monitor/http.ts';
import {
  CURATED_DEFAULTS,
  CURATED_EXCLUDED_VENUES,
  effectiveValuationUsd,
  evaluateLegLiquidity,
  isOiSupportedVenue,
  matchesHighFdv,
  type PerpetualScreenMeta,
} from '../vendor/perpetual-curated.ts';
import { normalizedFunding8h } from '../vendor/perpetual-spreads.ts';
import { MAX_FUTURE_MS, type PerpetualQuote } from '../vendor/perpetual-stream.mjs';
import { EXCHANGES } from '../vendor/perpetual-venues.mjs';

export type FundingRankingReader = (signal: AbortSignal) => Promise<FundingRankingSnapshot>;

export interface FundingRankingLiveReader {
  liveQuotes(): PerpetualQuote[];
  screenMeta(): PerpetualScreenMeta;
  exchanges(): readonly { id: string; name: string; status: string }[];
}

export interface FundingRankingFilterQuery {
  preset: 'curated' | null;
  excludeVenues: Set<string>;
  category: 'all' | 'crypto' | 'equity';
  minFdvUsd: number | null;
  maxRank: number | null;
  minVolume24hUsd: number | null;
  minOiUsd: number | null;
  allowUnsupportedOiByVolume: boolean;
}

const KNOWN_EXCHANGE_IDS = new Set<string>(EXCHANGES.map(e => e.id));
const EXCHANGE_NAMES = new Map<string, string>(EXCHANGES.map(e => [e.id, e.name]));
const ALLOWED_QUERY_KEYS = new Set<string>([
  'preset',
  'excludeVenues',
  'category',
  'minFdvUsd',
  'maxRank',
  'minVolume24h',
  'minOi',
  'allowUnsupportedOiByVolume',
]);

function parseOptNum(params: URLSearchParams, key: string, max: number, integer = false): { present: boolean; value: number | null } {
  const all = params.getAll(key);
  if (all.length === 0) return { present: false, value: null };
  if (all.length > 1) throw new ContractError(400, 'invalid_query', `${key} 参数不能重复`);
  const raw = all[0]!.trim();
  if (raw === '') return { present: true, value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > max || (integer && !Number.isInteger(n))) {
    throw new ContractError(400, 'invalid_query', `${key} 须为 0–${max} 的${integer ? '整数' : '有限数'}`);
  }
  return { present: true, value: n === 0 ? null : n };
}

function parseOptBool(params: URLSearchParams, key: string): { present: boolean; value: boolean } {
  const all = params.getAll(key);
  if (all.length === 0) return { present: false, value: true };
  if (all.length > 1) throw new ContractError(400, 'invalid_query', `${key} 参数不能重复`);
  const v = all[0]!.trim().toLowerCase();
  if (v === '1' || v === 'true') return { present: true, value: true };
  if (v === '0' || v === 'false') return { present: true, value: false };
  throw new ContractError(400, 'invalid_query', `${key} 须为 1/0 或 true/false`);
}

export function parseFundingRankingQuery(params: URLSearchParams): FundingRankingFilterQuery {
  for (const key of params.keys()) {
    if (!ALLOWED_QUERY_KEYS.has(key)) {
      throw new ContractError(400, 'invalid_query', `资金费率排行不支持查询参数：${key}`);
    }
    if (params.getAll(key).length > 1) {
      throw new ContractError(400, 'invalid_query', `资金费率排行查询参数不能重复：${key}`);
    }
  }
  const presetRaw = (params.get('preset') ?? '').trim();
  if (presetRaw !== '' && presetRaw !== 'curated') {
    throw new ContractError(400, 'invalid_query', 'preset 仅支持 curated');
  }
  const preset: 'curated' | null = presetRaw === 'curated' ? 'curated' : null;
  const curated = preset === 'curated';

  const excludeVenues = new Set<string>(curated ? CURATED_EXCLUDED_VENUES : []);
  if (params.has('excludeVenues')) {
    excludeVenues.clear();
    const raw = (params.get('excludeVenues') ?? '').trim();
    if (raw !== '') {
      const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length > 16) throw new ContractError(400, 'invalid_query', 'excludeVenues 数量超出上限');
      for (const p of parts) {
        if (!KNOWN_EXCHANGE_IDS.has(p)) {
          throw new ContractError(400, 'invalid_query', `excludeVenues 含不支持的场所：${p}`);
        }
        excludeVenues.add(p);
      }
    }
  }

  const categoryRaw = (params.get('category') ?? '').trim();
  let category: 'all' | 'crypto' | 'equity' = curated ? 'crypto' : 'all';
  if (categoryRaw !== '') {
    if (categoryRaw !== 'all' && categoryRaw !== 'crypto' && categoryRaw !== 'equity') {
      throw new ContractError(400, 'invalid_query', 'category 仅支持 all、crypto 或 equity');
    }
    category = categoryRaw;
  }

  const minFdvP = parseOptNum(params, 'minFdvUsd', 1e13);
  const maxRankP = parseOptNum(params, 'maxRank', 10_000, true);
  const minVolP = parseOptNum(params, 'minVolume24h', 1e12);
  const minOiP = parseOptNum(params, 'minOi', 1e12);
  const allowOiFbP = parseOptBool(params, 'allowUnsupportedOiByVolume');

  return {
    preset,
    excludeVenues,
    category,
    minFdvUsd: minFdvP.present ? minFdvP.value : (curated ? CURATED_DEFAULTS.minFdvUsd : null),
    maxRank: maxRankP.present ? maxRankP.value : (curated ? CURATED_DEFAULTS.maxMarketCapRank : null),
    minVolume24hUsd: minVolP.present ? minVolP.value : (curated ? CURATED_DEFAULTS.minVolume24hUsd : null),
    minOiUsd: minOiP.present ? minOiP.value : (curated ? CURATED_DEFAULTS.minOiUsd : null),
    allowUnsupportedOiByVolume: allowOiFbP.present ? allowOiFbP.value : CURATED_DEFAULTS.allowUnsupportedOiByVolume,
  };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function enrichRowWithMeta(
  row: FundingRankingRow,
  base: string | undefined,
  assetClass: 'crypto' | 'equity' | undefined,
  meta: PerpetualScreenMeta,
): FundingRankingRow {
  const fund = base ? meta.fundamentals[base] : undefined;
  const leg = meta.metrics[`${row.exchange}:${row.symbol}`];
  const fdvUsd = effectiveValuationUsd(fund);
  const marketCapRank = fund?.marketCapRank ?? null;
  const volume24hUsd = leg?.volume24hUsd ?? null;
  const openInterestUsd = leg?.openInterestUsd ?? null;
  const oiSupported = leg?.oiSupported ?? isOiSupportedVenue(row.exchange);
  return {
    ...row,
    ...(base ? { base } : {}),
    ...(assetClass ? { assetClass } : {}),
    ...(marketCapRank !== null ? { marketCapRank } : {}),
    ...(fdvUsd !== null ? { fdvUsd } : {}),
    ...(volume24hUsd !== null ? { volume24hUsd } : {}),
    ...(openInterestUsd !== null ? { openInterestUsd } : {}),
    oiSupported,
  };
}

function rankFilteredFromLive(
  live: FundingRankingLiveReader,
  query: FundingRankingFilterQuery,
  now: number,
): FundingRankingSnapshot {
  const meta = live.screenMeta();
  const exchanges = live.exchanges().filter(e => !query.excludeVenues.has(e.id));
  const onlineVenuesSet = new Set(exchanges.filter(e => e.status === 'live').map(e => e.id));
  const coverage: FundingRankingCoverage = {
    venues: exchanges.length,
    onlineVenues: onlineVenuesSet.size,
    contracts: 0,
    eligible: 0,
    missing: 0,
    stale: 0,
  };

  const rows: FundingRankingRow[] = [];
  for (const q of live.liveQuotes()) {
    if (q.comparable === false) continue;
    if (query.excludeVenues.has(q.exchange)) continue;
    if (q.delisting && q.delistingAt != null && q.delistingAt <= now) continue;
    const assetClass: 'crypto' | 'equity' = q.assetClass === 'equity' ? 'equity' : 'crypto';
    if (query.category !== 'all' && assetClass !== query.category) continue;

    const fund = q.base ? meta.fundamentals[q.base] : undefined;
    if (assetClass === 'crypto' && (query.minFdvUsd !== null || query.maxRank !== null)) {
      if (!matchesHighFdv(fund, { minFdvUsd: query.minFdvUsd, maxMarketCapRank: query.maxRank })) continue;
    }

    const leg = meta.metrics[`${q.exchange}:${q.symbol}`];
    const liqEval = evaluateLegLiquidity(
      {
        venue: q.exchange,
        volume24hUsd: leg?.volume24hUsd ?? null,
        openInterestUsd: leg?.openInterestUsd ?? null,
      },
      {
        minVolume24hUsd: query.minVolume24hUsd,
        minOiUsd: query.minOiUsd,
        allowUnsupportedOiByVolume: query.allowUnsupportedOiByVolume,
      },
    );
    if (!liqEval.pass) continue;

    coverage.contracts++;
    const rate8h = normalizedFunding8h(q);
    const annualizedRate = (rate8h ?? 0) * 3 * 365;
    if (q.fundingRate === null || q.fundingIntervalHours === null || rate8h == null || !Number.isFinite(annualizedRate)) {
      coverage.missing++;
      continue;
    }
    const receivedAt = typeof q.receivedAt === 'number' && q.receivedAt > 0 ? q.receivedAt : now;
    if (receivedAt > now + MAX_FUTURE_MS || normalizedFunding8h(q, now) === null) {
      coverage.stale++;
      continue;
    }
    const fdvUsd = effectiveValuationUsd(fund);
    rows.push({
      exchange: q.exchange,
      exchangeName: EXCHANGE_NAMES.get(q.exchange) ?? q.exchange,
      symbol: q.symbol,
      quoteCurrency: q.quoteCurrency,
      fundingRate: q.fundingRate,
      intervalHours: q.fundingIntervalHours,
      rate8h,
      annualizedRate,
      sourceAt: typeof q.sourceTime === 'number' && q.sourceTime > 0 ? q.sourceTime : null,
      receivedAt,
      transport: q.transport === 'rest' ? 'rest' : 'ws',
      ...(q.base ? { base: q.base } : {}),
      assetClass,
      ...(fund?.marketCapRank != null ? { marketCapRank: fund.marketCapRank } : {}),
      ...(fdvUsd !== null ? { fdvUsd } : {}),
      ...(leg?.volume24hUsd != null ? { volume24hUsd: leg.volume24hUsd } : {}),
      ...(leg?.openInterestUsd != null ? { openInterestUsd: leg.openInterestUsd } : {}),
      oiSupported: liqEval.oiSupported,
      ...(liqEval.passedByVolumeFallback ? { oiFallback: true } : {}),
    });
  }

  rows.sort((left, right) => right.rate8h - left.rate8h || compareText(left.exchange, right.exchange) || compareText(left.symbol, right.symbol));
  coverage.eligible = rows.length;
  let topAbsApr: number | null = null;
  for (const row of rows) {
    const abs = Math.abs(row.annualizedRate);
    if (topAbsApr === null || abs > topAbsApr) topAbsApr = abs;
  }
  const allOnline = coverage.venues > 0 && coverage.onlineVenues === coverage.venues;
  let status: FundingRankingSnapshot['status'] = 'connecting';
  if (rows.length > 0) status = allOnline && rows.length === coverage.contracts ? 'live' : 'partial';
  else if (coverage.onlineVenues > 0 || coverage.stale > 0 || (coverage.contracts > 0 && allOnline)) status = 'unavailable';

  return {
    schemaVersion: 1,
    status,
    generatedAt: now,
    coverage,
    topAbsApr,
    fundamentalsStatus: meta.fundamentalsStatus,
    rows: rows.slice(0, FUNDING_RANK_LIMIT),
  };
}

/** The executor forwards a read. The market service owns sampling and the checkpoint. */
export function fundingRankingHttp(
  readSnapshot: FundingRankingReader | undefined,
  monitor?: MonitorControlReader,
  live?: FundingRankingLiveReader,
): ModuleHttp {
  return {
    key: 'fundingRanking',
    enabled: () => readSnapshot !== undefined,
    routes: [{
      method: 'GET',
      path: '/api/monitor/perpetual/funding-ranking',
      async handle(request) {
        if (monitor) {
          const state = monitor.state();
          if (!state.markets.includes('perpetual')) throw new ContractError(404, 'not_found', '不存在');
          const disabled = disabledMonitor(monitor, 'perpetual');
          if (disabled) return disabled;
          guardMonitorReply(request, monitor, 'perpetual', state.controls?.perpetual?.revision);
        }
        if (request.url.searchParams.size === 0) {
          if (readSnapshot) {
            try {
              const snap = await readSnapshot(request.signal);
              if (live && snap.rows.length > 0) {
                const liveQuotes = live.liveQuotes();
                if (liveQuotes.length > 0) {
                  const meta = live.screenMeta();
                  const byKey = new Map(liveQuotes.map(q => [`${q.exchange}:${q.symbol}`, q]));
                  return {
                    status: 200,
                    body: {
                      ...snap,
                      fundamentalsStatus: meta.fundamentalsStatus,
                      rows: snap.rows.map(row => {
                        const q = byKey.get(`${row.exchange}:${row.symbol}`);
                        const assetClass: 'crypto' | 'equity' | undefined = q ? (q.assetClass === 'equity' ? 'equity' : 'crypto') : undefined;
                        return enrichRowWithMeta(row, q?.base, assetClass, meta);
                      }),
                    },
                  };
                }
              }
              return { status: 200, body: snap };
            } catch { /* Connection, old market version or invalid snapshot. */ }
          }
          throw new ContractError(503, 'market_unavailable', '资金费率排行暂不可用');
        }

        const query = parseFundingRankingQuery(request.url.searchParams);
        if (live && live.liveQuotes().length > 0) {
          return { status: 200, body: rankFilteredFromLive(live, query, Date.now()) };
        }
        if (readSnapshot) {
          try {
            const snap = await readSnapshot(request.signal);
            const hasUnverifiableFilter = query.minFdvUsd !== null || query.maxRank !== null
              || query.minVolume24hUsd !== null || query.minOiUsd !== null || query.category !== 'all';
            const filtered = hasUnverifiableFilter
              ? []
              : snap.rows.filter(r => !query.excludeVenues.has(r.exchange));
            const excludedSome = !hasUnverifiableFilter && filtered.length < snap.rows.length;
            const nextStatus: FundingRankingSnapshot['status'] = filtered.length > 0
              ? (excludedSome && snap.status === 'live' ? 'partial' : snap.status)
              : (snap.coverage.onlineVenues > 0 ? 'unavailable' : 'connecting');
            const nextVenues = Math.max(0, snap.coverage.venues - query.excludeVenues.size);
            const nextOnline = Math.min(nextVenues, snap.coverage.onlineVenues);
            return {
              status: 200,
              body: {
                schemaVersion: 1,
                status: nextStatus,
                generatedAt: snap.generatedAt,
                coverage: {
                  venues: nextVenues,
                  onlineVenues: nextOnline,
                  contracts: filtered.length,
                  eligible: filtered.length,
                  missing: 0,
                  stale: 0,
                },
                topAbsApr: filtered.reduce<number | null>((acc, r) => {
                  const a = Math.abs(r.annualizedRate);
                  return acc === null || a > acc ? a : acc;
                }, null),
                ...(live ? { fundamentalsStatus: live.screenMeta().fundamentalsStatus } : {}),
                rows: filtered.slice(0, FUNDING_RANK_LIMIT),
              },
            };
          } catch { /* Connection, old market version or invalid snapshot. */ }
        }
        throw new ContractError(503, 'market_unavailable', '资金费率排行暂不可用');
      },
    }],
  };
}
