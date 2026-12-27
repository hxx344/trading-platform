// 跨所资金费套利监控（fundingArb）12 所实时行情快照标准化（docs/funding-arb.md 第 3 节）。
// 复用 monitor.perpetual.liveQuotes（11 所）、varDirectory.allDetails（Variational 完整三档报价）
// 以及未开行情监控时的 4 所公开 REST 回退（src/var-screener/external-funding.ts）。
import { verifiedEquityTicker } from '../vendor/perpetual-equities.mjs';
import { resolveTakerFee } from '../vendor/perpetual-fees.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import type { PerpetualQuote } from '../vendor/perpetual-types.ts';
import type { VarListingDetail } from '../var-screener/feed.ts';
import {
  EXTERNAL_BOOK_STALE_MS,
  EXTERNAL_FUNDING_STALE_MS,
  annualizeFunding,
  computeBookSpreadBps,
  listingLookupKey,
  normalizeCryptoBase,
  type ExternalFundingSnapshot,
} from '../var-screener/external-funding.ts';
import type { VarScreenerView } from '../var-screener/model.ts';
import {
  DEFAULT_STAKED_HYPE_APR_PCT,
  buildSyntheticHlSpotLegs,
  type HlSpotQuoteInput,
} from './hl-spot.ts';
import {
  FUNDING_ARB_MAX_FUTURE_SKEW_MS,
  FUNDING_ARB_VAR_QUOTE_STALE_MS,
  FUNDING_ARB_VAR_SNAPSHOT_STALE_MS,
  FUNDING_ARB_VENUES,
  isExternalQuoteClosedOrFrozen,
  isFundingArbTimestampFresh,
  isFundingArbVenueId,
  isSyntheticSpotVenue,
  parseAssetKey,
  round2,
  type FundingArbCategory,
  type FundingArbMarketSnapshot,
  type FundingArbVenueHealth,
  type FundingArbVenueId,
  type FundingArbVenueLeg,
  type VarTierQuoteNumbers,
} from './types.ts';

export const VAR_SNAPSHOT_STALE_MS = FUNDING_ARB_VAR_SNAPSHOT_STALE_MS;
export const VAR_QUOTE_STALE_MS = FUNDING_ARB_VAR_QUOTE_STALE_MS;
export const MAX_FUTURE_SKEW_MS = FUNDING_ARB_MAX_FUTURE_SKEW_MS;

const QUOTE_PRIORITY = new Map<string, number>([
  ['USDT', 5],
  ['USDC', 4],
  ['USD', 3],
  ['USDG', 2],
  ['USD1', 1],
]);

const EMPTY_FEE_OVERRIDES = Object.freeze({});
const SCALED_PREFIX_RE = /^(?:1000|10000|100000|1000000|10000000)[A-Z]/;
const HL_SCALED_SET = new Set(['kPEPE', 'kSHIB', 'kBONK', 'kFLOKI', 'kLUNC', 'kDOGS']);

function isScaledBase(rawBase: string, exchange: string): boolean {
  const trimmed = rawBase.trim();
  if (!trimmed) return false;
  if (exchange === 'hyperliquid' && HL_SCALED_SET.has(trimmed)) return true;
  return SCALED_PREFIX_RE.test(trimmed.toUpperCase());
}

function positiveNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === 'string') {
    const n = Number(v.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

function roundInterval(hours: number): number {
  return Math.round(hours * 1000) / 1000;
}

const isTimestampFresh = isFundingArbTimestampFresh;

function preferLeg(candidate: FundingArbVenueLeg, current: FundingArbVenueLeg | undefined): boolean {
  if (!current) return true;
  const qpNew = QUOTE_PRIORITY.get(candidate.quoteCurrency) ?? 0;
  const qpOld = QUOTE_PRIORITY.get(current.quoteCurrency) ?? 0;
  if (qpNew !== qpOld) return qpNew > qpOld;
  if (candidate.fundingAt !== current.fundingAt) return candidate.fundingAt > current.fundingAt;
  return candidate.contractSymbol < current.contractSymbol;
}

export interface FundingArbRawPerpetualQuote {
  exchange: string;
  symbol: string;
  base: string;
  rawBase?: string | null;
  historyIdentity?: string | null;
  listedAt?: number | null;
  quoteCurrency?: string | null;
  assetClass?: string | null;
  comparable?: boolean | null;
  delisting?: boolean | null;
  is_market_open?: boolean | null;
  marketOpen?: boolean | null;
  isMarketOpen?: boolean | null;
  market_open?: boolean | null;
  marketStatus?: string | null;
  tradingStatus?: string | null;
  frozen?: boolean | null;
  quoteFrozen?: boolean | null;
  fundingRate: number | null;
  fundingIntervalHours: number | null;
  nextFundingAt?: number | null;
  nextFundingAtUpdatedAt?: number;
  fundingVenueAt?: number;
  fundingAt?: number | null;
  bid?: number | null;
  ask?: number | null;
  mark?: number | null;
  bidAskAt?: number | null;
  markAt?: number | null;
  receivedAt?: number | null;
  takerFeeRate?: number | null;
  takerFeeAt?: number | null;
  takerFeeSource?: string | null;
}

function normalizeMonitorQuoteKey(quote: FundingArbRawPerpetualQuote): { assetKey: string; category: FundingArbCategory; symbol: string } | null {
  if (quote.base.startsWith('EQUITY:')) {
    const sym = quote.base.slice('EQUITY:'.length).trim().toUpperCase();
    return sym ? { assetKey: `equity:${sym}`, category: 'equity', symbol: sym } : null;
  }
  if (quote.exchange === 'hl-xyz') {
    const coin = quote.symbol.startsWith('xyz:') ? quote.symbol : `xyz:${quote.base.replace(/^xyz:/i, '').trim().toUpperCase()}`;
    const eq = verifiedEquityTicker('hl-xyz', coin);
    if (eq) return { assetKey: `equity:${eq}`, category: 'equity', symbol: eq };
    if (quote.assetClass === 'equity') {
      const sym = quote.base.replace(/^xyz:/i, '').trim().toUpperCase();
      return sym ? { assetKey: `equity:${sym}`, category: 'equity', symbol: sym } : null;
    }
  }
  if (quote.exchange === 'ostium' && quote.assetClass === 'equity') {
    const sym = quote.base.replace(/USD$/i, '').trim().toUpperCase();
    return sym ? { assetKey: `equity:${sym}`, category: 'equity', symbol: sym } : null;
  }
  if ((!quote.assetClass || quote.assetClass === 'crypto') && !quote.base.includes(':')) {
    const norm = normalizeCryptoBase(quote.base, quote.exchange);
    return norm ? { assetKey: `crypto:${norm}`, category: 'crypto', symbol: norm } : null;
  }
  return null;
}

function parseVarQuoteTier(tier: { bid: string; ask: string; spreadBps: number } | null | undefined): VarTierQuoteNumbers | null {
  if (!tier) return null;
  const bid = positiveNum(tier.bid);
  const ask = positiveNum(tier.ask);
  if (bid === null || ask === null || ask < bid) return null;
  const spreadBps = typeof tier.spreadBps === 'number' && Number.isFinite(tier.spreadBps) && tier.spreadBps >= 0
    ? round2(tier.spreadBps)
    : computeBookSpreadBps(bid, ask);
  if (spreadBps === null) return null;
  return { bid, ask, spreadBps };
}

function freshVarLiveMark(
  livePrice: { state?: string; markPrice?: number | null; at?: number | null; receivedAt?: number | null } | null | undefined,
  now: number,
): { mark: number; at: number } | null {
  if (!livePrice || livePrice.state !== 'live') return null;
  const mark = positiveNum(livePrice.markPrice);
  if (mark === null) return null;
  if (!isTimestampFresh(livePrice.receivedAt ?? null, now, EXTERNAL_BOOK_STALE_MS)) return null;
  if (livePrice.at != null && !isTimestampFresh(livePrice.at, now, EXTERNAL_BOOK_STALE_MS)) return null;
  return { mark, at: livePrice.at ?? livePrice.receivedAt! };
}

export interface BuildSnapshotInput {
  now: number;
  monitorRunning: boolean;
  monitorQuotes: readonly FundingArbRawPerpetualQuote[];
  fallbackExternal?: ExternalFundingSnapshot | null;
  varDirectory?: { fetchedAt: number; rows: readonly VarListingDetail[] } | null;
  varScreenerView?: VarScreenerView | null;
  /** 策略 5A：HyperCore 原生现货报价列表（生成 hl-spot 与 hl-staked 合成期现多头腿）。 */
  hlSpotQuotes?: readonly HlSpotQuoteInput[] | null;
  /** 策略 5A：HYPE 节点质押叠加年化百分比（默认 2.25%，即 2.25）。 */
  stakedHypeAprPct?: number;
}

export function buildFundingArbSnapshot(input: BuildSnapshotInput): FundingArbMarketSnapshot {
  const { now } = input;
  const perVenue = new Map<FundingArbVenueId, Map<string, FundingArbVenueLeg>>();
  const venueUpdatedAt = new Map<FundingArbVenueId, number>();
  const venueSource = new Map<FundingArbVenueId, FundingArbVenueHealth['source']>();
  const venueError = new Map<FundingArbVenueId, string | null>();

  let monitorSource: FundingArbMarketSnapshot['monitorSource'] = 'idle';

  // 1) 11 所行情：优先零开销复用 monitor.perpetual.liveQuotes()
  if (input.monitorRunning) {
    monitorSource = 'monitor';
    for (const quote of input.monitorQuotes) {
      const normalizedExchange = quote.exchange === 'hyperliquid' && quote.symbol.startsWith('xyz:')
        ? 'hl-xyz'
        : quote.exchange;
      if (!isFundingArbVenueId(normalizedExchange) || normalizedExchange === 'variational' || isSyntheticSpotVenue(normalizedExchange)) continue;
      if (quote.comparable === false || quote.delisting === true) continue;
      // 策略 2A：外部 RWA 数据源（如 Ostium）携带 is_market_open === false / marketOpen === false 或休市冻结标记时强制剔除，严防 1,000+ bps 假价差污染
      if (isExternalQuoteClosedOrFrozen({ ...quote, exchange: normalizedExchange })) continue;
      if (!isTimestampFresh(quote.fundingAt, now, EXTERNAL_FUNDING_STALE_MS)) continue;
      if (quote.fundingRate === null || quote.fundingIntervalHours === null) continue;
      if (now >= fundingRateExpiresAt(quote.fundingAt, quote.fundingIntervalHours, quote.nextFundingAt, quote.nextFundingAtUpdatedAt, quote.fundingVenueAt)) continue;
      const annualized = annualizeFunding(quote.fundingRate, quote.fundingIntervalHours);
      if (annualized === null) continue;
      const quoteForKey = normalizedExchange === quote.exchange ? quote : { ...quote, exchange: normalizedExchange };
      const parsed = normalizeMonitorQuoteKey(quoteForKey);
      if (!parsed) continue;

      const bookFresh = isTimestampFresh(quote.bidAskAt, now, EXTERNAL_BOOK_STALE_MS);
      const bid = bookFresh ? positiveNum(quote.bid) : null;
      const ask = bookFresh ? positiveNum(quote.ask) : null;
      const validBook = bid !== null && ask !== null && ask >= bid;
      const spreadBps = validBook ? computeBookSpreadBps(bid, ask) : null;
      const markFresh = isTimestampFresh(quote.markAt ?? quote.receivedAt, now, EXTERNAL_FUNDING_STALE_MS);
      const mark = markFresh ? positiveNum(quote.mark) : null;
      const fee = resolveTakerFee(quoteForKey as PerpetualQuote, EMPTY_FEE_OVERRIDES, now);
      const hasExtensionDirectFee = (normalizedExchange === 'hl-xyz' || normalizedExchange === 'ostium')
        && typeof quote.takerFeeRate === 'number'
        && Number.isFinite(quote.takerFeeRate)
        && quote.takerFeeRate >= 0
        && quote.takerFeeRate <= 0.1
        && isTimestampFresh(quote.takerFeeAt ?? quote.fundingAt, now, 15 * 60_000);
      const takerFeeBps = fee.percent !== null
        ? round2(fee.percent * 100)
        : (hasExtensionDirectFee ? round2(quote.takerFeeRate! * 10_000) : null);
      const nextFundingAt = typeof quote.nextFundingAt === 'number' && Number.isFinite(quote.nextFundingAt) && quote.nextFundingAt > 0
        ? Math.round(quote.nextFundingAt)
        : null;

      const leg: FundingArbVenueLeg = {
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        venue: normalizedExchange,
        contractSymbol: quote.symbol,
        quoteCurrency: quote.quoteCurrency || (normalizedExchange === 'hl-xyz' || normalizedExchange === 'ostium' ? 'USDC' : 'USDT'),
        monitorBase: quote.base,
        historyIdentity: quote.historyIdentity,
        listedAt: quote.listedAt,
        annualized,
        rate: quote.fundingRate,
        intervalHours: roundInterval(quote.fundingIntervalHours),
        nextFundingAt,
        ...(quote.nextFundingAtUpdatedAt === undefined ? {} : { nextFundingAtUpdatedAt: quote.nextFundingAtUpdatedAt }),
        ...(quote.fundingVenueAt === undefined ? {} : { fundingVenueAt: quote.fundingVenueAt }),
        fundingAt: quote.fundingAt!,
        bid: validBook ? bid : null,
        ask: validBook ? ask : null,
        mark,
        bidAskAt: validBook ? quote.bidAskAt! : null,
        spreadAt: validBook ? quote.bidAskAt! : null,
        markAt: mark !== null ? (quote.markAt ?? quote.receivedAt)! : null,
        spreadBps,
        spread1kBps: null,
        spread100kBps: null,
        varQuotes: null,
        takerFeeBps,
        marketStatus: 'open',
        volume24hUsd: null,
        openInterestUsd: null,
        scaled: isScaledBase(quote.rawBase ?? quote.base, normalizedExchange),
      };

      let venueMap = perVenue.get(normalizedExchange);
      if (!venueMap) {
        venueMap = new Map();
        perVenue.set(normalizedExchange, venueMap);
      }
      if (preferLeg(leg, venueMap.get(parsed.assetKey))) {
        venueMap.set(parsed.assetKey, leg);
      }
      venueSource.set(normalizedExchange, 'monitor');
      const prevAt = venueUpdatedAt.get(normalizedExchange) ?? 0;
      if (quote.fundingAt! > prevAt) venueUpdatedAt.set(normalizedExchange, quote.fundingAt!);
    }
  } else if (input.fallbackExternal && input.fallbackExternal.summary.source === 'public_rest') {
    monitorSource = 'public_rest';
    const ext = input.fallbackExternal;
    const statusByVenue = new Map(ext.summary.venues.map(v => [v.id, v]));
    for (const [key, list] of ext.byKey) {
      const parsed = parseAssetKey(key);
      if (!parsed) continue;
      for (const item of list) {
        if (!isFundingArbVenueId(item.venue) || item.venue === 'variational') continue;
        const vStatus = statusByVenue.get(item.venue);
        const obsAt = item.observedAt ?? (vStatus ? vStatus.updatedAt : ext.summary.updatedAt);
        if (!isTimestampFresh(obsAt, now, EXTERNAL_FUNDING_STALE_MS)) continue;
        if (now >= fundingRateExpiresAt(obsAt, item.intervalHours, item.nextAt)) continue;
        const restSpreadFresh = isTimestampFresh(obsAt, now, EXTERNAL_BOOK_STALE_MS);
        const restSpreadBps = restSpreadFresh ? item.spreadBps ?? null : null;
        const leg: FundingArbVenueLeg = {
          assetKey: parsed.assetKey,
          symbol: parsed.symbol,
          category: parsed.category,
          venue: item.venue,
          contractSymbol: item.symbol,
          quoteCurrency: item.venue === 'hyperliquid' || item.symbol.endsWith('USDC') ? 'USDC' : 'USDT',
          monitorBase: null,
          annualized: item.annualized,
          rate: item.rate,
          intervalHours: item.intervalHours,
          nextFundingAt: item.nextAt,
          fundingAt: obsAt,
          bid: null,
          ask: null,
          mark: null,
          bidAskAt: null,
          spreadAt: restSpreadBps !== null ? obsAt : null,
          markAt: null,
          spreadBps: restSpreadBps,
          spread1kBps: null,
          spread100kBps: null,
          varQuotes: null,
          takerFeeBps: item.takerFeeBps ?? null,
          marketStatus: 'open',
          volume24hUsd: null,
          openInterestUsd: null,
          scaled: isScaledBase(item.symbol.replace(/(?:_?USDT|USDC)$/i, ''), item.venue),
        };
        let venueMap = perVenue.get(item.venue);
        if (!venueMap) {
          venueMap = new Map();
          perVenue.set(item.venue, venueMap);
        }
        if (preferLeg(leg, venueMap.get(parsed.assetKey))) {
          venueMap.set(parsed.assetKey, leg);
        }
        venueSource.set(item.venue, 'public_rest');
        if (vStatus?.updatedAt) venueUpdatedAt.set(item.venue, vStatus.updatedAt);
      }
    }
    for (const v of ext.summary.venues) {
      if (isFundingArbVenueId(v.id) && v.id !== 'variational' && v.error) {
        venueError.set(v.id, v.error);
      }
    }
  }

  // 2) Variational：优先零开销内存直读 varDirectory.allDetails()（含完整三档报价与开/休市状态）
  let varSource: FundingArbMarketSnapshot['varSource'] = 'none';
  if (input.varDirectory && isTimestampFresh(input.varDirectory.fetchedAt, now, VAR_SNAPSHOT_STALE_MS)) {
    varSource = 'var_directory';
    const fetchedAt = input.varDirectory.fetchedAt;
    const varMap = new Map<string, FundingArbVenueLeg>();
    for (const detail of input.varDirectory.rows) {
      const { listing } = detail;
      if (listing.contractType !== 'perpetual') continue;
      const key = listingLookupKey(listing);
      if (!key) continue;
      const parsed = parseAssetKey(key);
      if (!parsed) continue;
      if (typeof listing.fundingAnnualized !== 'number' || !Number.isFinite(listing.fundingAnnualized) || Math.abs(listing.fundingAnnualized) >= 100) {
        continue;
      }

      const quoteTs = detail.quotes?.updatedAt ?? listing.quoteUpdatedAt;
      const quoteFresh = isTimestampFresh(quoteTs, now, VAR_QUOTE_STALE_MS);
      const baseTier = quoteFresh ? parseVarQuoteTier(detail.quotes?.base) : null;
      const size1kTier = quoteFresh ? parseVarQuoteTier(detail.quotes?.size1k) : null;
      const size100kTier = quoteFresh ? parseVarQuoteTier(detail.quotes?.size100k) : null;
      const spreadOnly = quoteFresh && !detail.quotes;
      const spreadBase = baseTier?.spreadBps ?? (spreadOnly ? listing.spreadBaseBps : null);
      const spread1k = size1kTier?.spreadBps ?? (spreadOnly ? listing.spread1kBps : null);
      const spread100k = size100kTier?.spreadBps ?? (spreadOnly ? listing.spread100kBps : null);
      const intervalHours = listing.fundingIntervalS && listing.fundingIntervalS > 0
        ? roundInterval(listing.fundingIntervalS / 3600)
        : null;
      const rate = intervalHours ? listing.fundingAnnualized / (8760 / intervalHours) : null;
      const liveMark = freshVarLiveMark(detail.livePrice, now);
      const mark = liveMark?.mark ?? positiveNum(listing.markPrice);
      const markAt = liveMark?.at ?? (mark !== null ? fetchedAt : null);

      const leg: FundingArbVenueLeg = {
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        venue: 'variational',
        contractSymbol: listing.ticker || `${listing.symbol}-PERP`,
        quoteCurrency: 'USDC',
        monitorBase: null,
        annualized: Math.round(listing.fundingAnnualized * 1_000_000) / 1_000_000,
        rate,
        intervalHours,
        nextFundingAt: listing.nextFundingAt && listing.nextFundingAt > now ? listing.nextFundingAt : null,
        fundingAt: fetchedAt,
        bid: size1kTier?.bid ?? null,
        ask: size1kTier?.ask ?? null,
        mark,
        bidAskAt: quoteFresh && quoteTs ? quoteTs : null,
        spreadAt: quoteFresh && quoteTs ? quoteTs : null,
        markAt,
        spreadBps: spreadBase !== null ? round2(spreadBase) : null,
        spread1kBps: spread1k !== null ? round2(spread1k) : null,
        spread100kBps: spread100k !== null ? round2(spread100k) : null,
        varQuotes: quoteFresh && (baseTier || size1kTier || size100kTier)
          ? { base: baseTier, size1k: size1kTier, size100k: size100kTier }
          : null,
        takerFeeBps: 0,
        marketStatus: detail.marketStatus,
        volume24hUsd: listing.volume24hUsd,
        openInterestUsd: listing.totalOiUsd,
        scaled: isScaledBase(listing.symbol, 'variational'),
      };
      if (preferLeg(leg, varMap.get(parsed.assetKey))) {
        varMap.set(parsed.assetKey, leg);
      }
    }
    if (varMap.size > 0) {
      perVenue.set('variational', varMap);
      venueUpdatedAt.set('variational', fetchedAt);
      venueSource.set('variational', 'var_directory');
    }
  } else if (input.varScreenerView && isTimestampFresh(input.varScreenerView.rest.at, now, VAR_SNAPSHOT_STALE_MS)) {
    // 兜底：若目录尚未就绪，降级读取 compact VarScreenerView（缺具体 bid/ask，仅有点差）
    varSource = 'var_screener';
    const fetchedAt = input.varScreenerView.rest.at!;
    const varMap = new Map<string, FundingArbVenueLeg>();
    for (const item of input.varScreenerView.items) {
      if (item.contractType !== 'perpetual') continue;
      const key = listingLookupKey({ symbol: item.symbol, category: item.category });
      if (!key) continue;
      const parsed = parseAssetKey(key);
      if (!parsed) continue;
      if (typeof item.fundingAnnualized !== 'number' || !Number.isFinite(item.fundingAnnualized) || Math.abs(item.fundingAnnualized) >= 100) {
        continue;
      }
      const quoteFresh = isTimestampFresh(item.quoteUpdatedAt, now, VAR_QUOTE_STALE_MS);
      const intervalHours = item.fundingIntervalS && item.fundingIntervalS > 0
        ? roundInterval(item.fundingIntervalS / 3600)
        : null;
      const rate = intervalHours ? item.fundingAnnualized / (8760 / intervalHours) : null;
      const liveMark = freshVarLiveMark(item.livePrice, now);
      const screenerMark = liveMark?.mark ?? positiveNum(item.markPrice);
      const screenerMarkAt = liveMark?.at ?? (screenerMark !== null ? fetchedAt : null);
      const leg: FundingArbVenueLeg = {
        assetKey: parsed.assetKey,
        symbol: parsed.symbol,
        category: parsed.category,
        venue: 'variational',
        contractSymbol: item.ticker || `${item.symbol}-PERP`,
        quoteCurrency: 'USDC',
        monitorBase: null,
        annualized: Math.round(item.fundingAnnualized * 1_000_000) / 1_000_000,
        rate,
        intervalHours,
        nextFundingAt: item.nextFundingAt && item.nextFundingAt > now ? item.nextFundingAt : null,
        fundingAt: fetchedAt,
        bid: null,
        ask: null,
        mark: screenerMark,
        bidAskAt: null,
        spreadAt: quoteFresh && item.quoteUpdatedAt ? item.quoteUpdatedAt : null,
        markAt: screenerMarkAt,
        spreadBps: quoteFresh && item.spreadBaseBps !== null ? round2(item.spreadBaseBps) : null,
        spread1kBps: quoteFresh && item.spread1kBps !== null ? round2(item.spread1kBps) : null,
        spread100kBps: quoteFresh && item.spread100kBps !== null ? round2(item.spread100kBps) : null,
        varQuotes: null,
        takerFeeBps: 0,
        marketStatus: item.marketStatus,
        volume24hUsd: item.volume24hUsd,
        openInterestUsd: item.totalOiUsd,
        scaled: isScaledBase(item.symbol, 'variational'),
      };
      if (preferLeg(leg, varMap.get(parsed.assetKey))) {
        varMap.set(parsed.assetKey, leg);
      }
    }
    if (varMap.size > 0) {
      perVenue.set('variational', varMap);
      venueUpdatedAt.set('variational', fetchedAt);
      venueSource.set('variational', 'var_screener');
    }
  } else if (input.varDirectory && input.varDirectory.fetchedAt > 0) {
    venueUpdatedAt.set('variational', input.varDirectory.fetchedAt);
    venueError.set('variational', 'Variational 快照已过期');
  }

  // 2.5) 策略 5A：注入 HyperCore 原生现货腿（hl-spot，0% 费率）与节点质押腿（hl-staked，HYPE 叠加 ~2.25% 质押收益）
  if (input.hlSpotQuotes && input.hlSpotQuotes.length > 0) {
    const { spotLegs, stakedLegs, updatedAt } = buildSyntheticHlSpotLegs(
      input.hlSpotQuotes,
      now,
      input.stakedHypeAprPct ?? DEFAULT_STAKED_HYPE_APR_PCT,
      isTimestampFresh,
      EXTERNAL_FUNDING_STALE_MS,
      EXTERNAL_BOOK_STALE_MS,
    );
    if (spotLegs.size > 0) {
      perVenue.set('hl-spot', spotLegs);
      venueSource.set('hl-spot', 'hl_spot');
      if (updatedAt !== null) venueUpdatedAt.set('hl-spot', updatedAt);
    }
    if (stakedLegs.size > 0) {
      perVenue.set('hl-staked', stakedLegs);
      venueSource.set('hl-staked', 'hl_spot');
      if (updatedAt !== null) venueUpdatedAt.set('hl-staked', updatedAt);
    }
  }

  // 3) 按 assetKey 归并并生成数据源健康度摘要（12 核心永续场所恒驻，扩展/期现合成腿在线或有错时列出）
  const byAsset = new Map<string, FundingArbVenueLeg[]>();
  const venues: FundingArbVenueHealth[] = [];

  for (const meta of FUNDING_ARB_VENUES) {
    const map = perVenue.get(meta.id);
    if (map && map.size > 0) {
      for (const [assetKey, leg] of map) {
        let list = byAsset.get(assetKey);
        if (!list) {
          list = [];
          byAsset.set(assetKey, list);
        }
        list.push(leg);
      }
      venues.push({
        id: meta.id,
        name: meta.name,
        kind: meta.kind,
        ok: true,
        source: venueSource.get(meta.id) ?? 'monitor',
        count: map.size,
        updatedAt: venueUpdatedAt.get(meta.id) ?? null,
        error: null,
      });
    } else if (meta.corePerp || venueError.has(meta.id)) {
      venues.push({
        id: meta.id,
        name: meta.name,
        kind: meta.kind,
        ok: false,
        source: 'none',
        count: 0,
        updatedAt: venueUpdatedAt.get(meta.id) ?? null,
        error: venueError.get(meta.id) ?? null,
      });
    }
  }

  // byAsset 各腿已按 FUNDING_ARB_VENUES（即 VENUE_ORDER_MAP 顺序）插入，无需额外排序。

  return {
    capturedAt: now,
    monitorSource,
    varSource,
    venues,
    byAsset,
  };
}

/** 计算当前快照内所有腿资金费/盘口/标记价、结算次数阶跃与未来时钟边界中最早的过期时间戳（含）。 */
export function snapshotExpiryAt(snapshot: FundingArbMarketSnapshot, now: number, holdingHours?: number): number {
  let until = Infinity;
  const bound = (edge: number) => { if (edge >= now && edge < until) until = edge; };
  const horizons = holdingHours !== undefined && Number.isFinite(holdingHours) && holdingHours > 0
    ? [holdingHours, 24, 72, 168]
    : [24, 72, 168];
  for (const legs of snapshot.byAsset.values()) {
    for (const leg of legs) {
      const isVar = leg.venue === 'variational';
      const fundingTtl = isVar ? VAR_SNAPSHOT_STALE_MS : EXTERNAL_FUNDING_STALE_MS;
      bound(fundingRateExpiresAt(leg.fundingAt, leg.intervalHours, leg.nextFundingAt, leg.nextFundingAtUpdatedAt, leg.fundingVenueAt) - 1);
      if (leg.fundingAt <= now + 5_000 && now - leg.fundingAt <= fundingTtl) bound(leg.fundingAt + fundingTtl);
      else if (leg.fundingAt > now + 5_000) bound(leg.fundingAt - 5_001);
      if (leg.bidAskAt !== null) {
        const bookTtl = isVar ? VAR_QUOTE_STALE_MS : EXTERNAL_BOOK_STALE_MS;
        if (leg.bidAskAt <= now + 5_000 && now - leg.bidAskAt <= bookTtl) bound(leg.bidAskAt + bookTtl);
        else if (leg.bidAskAt > now + 5_000) bound(leg.bidAskAt - 5_001);
        // economics.ts 对所有场所统一按 60_000ms 校验盘口新鲜度；Variational 在 60s 处即触发 screenable 翻转。
        const econBookTtl = Math.min(bookTtl, 60_000);
        if (leg.bidAskAt <= now + 5_000 && now - leg.bidAskAt <= econBookTtl) bound(leg.bidAskAt + econBookTtl);
      }
      if (leg.spreadAt != null && leg.spreadAt !== leg.bidAskAt) {
        const spreadTtl = isVar ? VAR_QUOTE_STALE_MS : EXTERNAL_BOOK_STALE_MS;
        if (leg.spreadAt <= now + 5_000 && now - leg.spreadAt <= spreadTtl) bound(leg.spreadAt + spreadTtl);
        else if (leg.spreadAt > now + 5_000) bound(leg.spreadAt - 5_001);
      }
      if (leg.markAt != null) {
        const markTtl = isVar ? VAR_SNAPSHOT_STALE_MS : EXTERNAL_FUNDING_STALE_MS;
        if (leg.markAt <= now + 5_000 && now - leg.markAt <= markTtl) bound(leg.markAt + markTtl);
        else if (leg.markAt > now + 5_000) bound(leg.markAt - 5_001);
      }
      if (leg.nextFundingAt !== null && leg.nextFundingAt > now) {
        bound(leg.nextFundingAt - 1);
        if (leg.intervalHours !== null && Number.isFinite(leg.intervalHours) && leg.intervalHours > 0 && leg.intervalHours <= 168) {
          const step = Math.round(leg.intervalHours * 3_600_000);
          if (step > 0) {
            if (leg.nextFundingAt > now + step + 5_000) {
              bound(leg.nextFundingAt - step - 5_001);
            } else {
              const first = leg.nextFundingAt - now;
              for (const hours of horizons) {
                const ms = hours * 3_600_000;
                const nextStepAt = ms < first
                  ? leg.nextFundingAt - ms
                  : leg.nextFundingAt + (1 + Math.floor((ms - first) / step)) * step - ms;
                const edge = Math.ceil(nextStepAt) - 1;
                if (edge >= now) bound(edge);
              }
            }
          }
        }
      }
    }
  }
  return until;
}

/** 比较两份市场快照（不含 capturedAt）的行情数据、时间戳与场所健康状态是否完全一致。 */
export function snapshotsDataEqual(a: FundingArbMarketSnapshot, b: FundingArbMarketSnapshot): boolean {
  if (a === b) return true;
  if (a.monitorSource !== b.monitorSource || a.varSource !== b.varSource) return false;
  if (a.venues.length !== b.venues.length || a.byAsset.size !== b.byAsset.size) return false;
  for (let i = 0; i < a.venues.length; i++) {
    const va = a.venues[i]!, vb = b.venues[i]!;
    if (va.id !== vb.id || va.ok !== vb.ok || va.source !== vb.source || va.count !== vb.count
      || va.updatedAt !== vb.updatedAt || va.error !== vb.error) return false;
  }
  for (const [key, la] of a.byAsset) {
    const lb = b.byAsset.get(key);
    if (!lb || la.length !== lb.length) return false;
    for (let i = 0; i < la.length; i++) {
      const x = la[i]!, y = lb[i]!;
      if (
        x.venue !== y.venue || x.contractSymbol !== y.contractSymbol || x.quoteCurrency !== y.quoteCurrency
        || x.annualized !== y.annualized || x.rate !== y.rate || x.intervalHours !== y.intervalHours
        || x.nextFundingAt !== y.nextFundingAt || x.nextFundingAtUpdatedAt !== y.nextFundingAtUpdatedAt || x.fundingAt !== y.fundingAt || x.fundingVenueAt !== y.fundingVenueAt
        || x.bid !== y.bid || x.ask !== y.ask || x.mark !== y.mark
        || x.bidAskAt !== y.bidAskAt || x.spreadAt !== y.spreadAt || x.markAt !== y.markAt
        || x.spreadBps !== y.spreadBps || x.spread1kBps !== y.spread1kBps || x.spread100kBps !== y.spread100kBps
        || x.takerFeeBps !== y.takerFeeBps || x.marketStatus !== y.marketStatus
        || x.scaled !== y.scaled || x.historyIdentity !== y.historyIdentity || x.listedAt !== y.listedAt
      ) return false;
    }
  }
  return true;
}
