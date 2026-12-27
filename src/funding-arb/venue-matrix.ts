import type { FundingArbRawPerpetualQuote } from './snapshot.ts';
import { fundingRateExpiresAt } from '../vendor/perpetual-funding-period.ts';
import {
  FUNDING_ARB_MAX_FUTURE_SKEW_MS, isExternalQuoteClosedOrFrozen, isLegFundingFresh,
  isSyntheticSpotVenue, legBookStaleMs, legBookTimestamp, legFundingStaleMs, selectLegSpreadBps,
  type FundingArbMarketSnapshot, type FundingArbPausedVenue, type FundingArbVarTier,
  type FundingArbVenueLeg, type FundingArbVenueMatrixRow,
} from './types.ts';

export function matrixPauseReason(leg: FundingArbVenueLeg, tier: FundingArbVarTier): string | undefined {
  if (leg.marketStatus === 'closed') return '市场休市';
  if (leg.marketStatus !== 'open') return '市场状态待确认';
  if (selectLegSpreadBps(leg, tier) === null) {
    if (leg.venue === 'variational' && leg.varQuotes) return `缺少 ${tier} 档报价`;
    return '盘口缺失或已过期';
  }
  return undefined;
}

export function matrixValidUntil(leg: FundingArbVenueLeg): number {
  const bookAt = legBookTimestamp(leg);
  return Math.min(leg.fundingAt + legFundingStaleMs(leg.venue),
    isSyntheticSpotVenue(leg.venue) ? Infinity : fundingRateExpiresAt(leg.fundingAt, leg.intervalHours, leg.nextFundingAt, leg.nextFundingAtUpdatedAt, leg.fundingVenueAt) - 1,
    bookAt === null ? Infinity : bookAt + legBookStaleMs(leg.venue));
}

type Slot = Pick<FundingArbVenueLeg, 'venue' | 'contractSymbol' | 'quoteCurrency' | 'fundingAt' | 'historyIdentity' | 'listedAt'>;
type Monitor = { venueOnline?(venue: string): boolean };
const MAX_MATRIX_ASSETS = 4096;

function slot({ venue, contractSymbol, quoteCurrency, fundingAt, historyIdentity, listedAt }: FundingArbVenueLeg): Slot {
  return { venue, contractSymbol, quoteCurrency, fundingAt, historyIdentity, listedAt };
}

function previousOrder(previous: Slot[] | undefined, source: FundingArbVenueLeg[]): Slot[] {
  const rows = [...(previous ?? [])];
  for (const item of [...source].sort((a, b) => a.annualized - b.annualized)) {
    const position = rows.findIndex(row => row.venue === item.venue);
    // 新场所不占用旧行的位置。arrange 会按费率把可用场所排进未暂停的位置。
    if (position < 0) rows.push(slot(item));
    else rows[position] = slot(item);
  }
  return rows;
}

function retired(row: Slot, q: FundingArbRawPerpetualQuote | undefined): boolean {
  return !!q && (q.delisting === true || q.comparable === false
    || (!!q.quoteCurrency && q.quoteCurrency !== row.quoteCurrency)
    || (!!q.historyIdentity && !!row.historyIdentity && q.historyIdentity !== row.historyIdentity)
    || (!!q.listedAt && !!row.listedAt && q.listedAt !== row.listedAt));
}

function reasonForMissing(row: Slot, raw: FundingArbMarketSnapshot, q: FundingArbRawPerpetualQuote | undefined,
  now: number, monitor?: Monitor | null): string {
  const { venue } = row;
  const exchange = venue === 'hl-xyz' ? 'hyperliquid' : venue;
  const expired = now - row.fundingAt > legFundingStaleMs(venue);
  if (row.fundingAt > now + FUNDING_ARB_MAX_FUTURE_SKEW_MS) return '行情时间超前';
  if (isSyntheticSpotVenue(venue)) return expired ? '现货行情已过期' : '现货行情中断';
  if (venue === 'variational') return expired ? '资金费已过期' : '暂无有效资金费';
  if (q) {
    if (isExternalQuoteClosedOrFrozen(q)) return '市场休市或报价冻结';
    if (q.fundingAt && q.fundingAt > now + FUNDING_ARB_MAX_FUTURE_SKEW_MS) return '资金费时间超前';
    if (!q.fundingAt || q.fundingRate == null) return '暂无有效资金费';
    if (now - q.fundingAt > legFundingStaleMs(venue)
      || now >= fundingRateExpiresAt(q.fundingAt, q.fundingIntervalHours, q.nextFundingAt, q.nextFundingAtUpdatedAt, q.fundingVenueAt)) return '资金费已过期';
    if (!q.fundingIntervalHours) return '缺少资金费周期';
    return '资金费数据无效';
  }
  if (raw.monitorSource === 'monitor' && monitor?.venueOnline?.(exchange) === false) return '行情连接中断';
  if (expired) return '资金费已过期';
  return raw.venues.some(v => v.id === venue && v.ok) ? '合约行情中断' : '行情源暂不可用';
}

/** 只在详情显示时合并位置。旧槽位不保留价格和费率，也绝不写回 byAsset。 */
export function createVenueMatrix() {
  const slots = new Map<string, Slot[]>();
  const quotes = new Map<string, FundingArbRawPerpetualQuote>();
  const quoteFor = (row: Slot) => quotes.get(`${row.venue}:${row.contractSymbol}`);
  function remember(key: string, rows: Slot[]) {
    slots.delete(key);
    if (rows.length) slots.set(key, rows);
    if (slots.size > MAX_MATRIX_ASSETS) slots.delete(slots.keys().next().value!);
  }
  return {
    observe(previous: FundingArbMarketSnapshot | null, next: FundingArbMarketSnapshot, input: readonly FundingArbRawPerpetualQuote[]) {
      quotes.clear();
      if (!previous) return;
      // 即使两次打开详情之间经历了多次后台采样，也能找回此前的场所。
      for (const [key, before] of previous.byAsset) {
        const after = next.byAsset.get(key);
        if (before.some(old => !after?.some(item => item.venue === old.venue))) {
          remember(key, previousOrder(slots.get(key), before));
        }
      }
      if (!slots.size) return;
      for (const q of input) {
        const venue = q.exchange === 'hyperliquid' && q.symbol.startsWith('xyz:') ? 'hl-xyz' : q.exchange;
        quotes.set(`${venue}:${q.symbol}`, q);
      }
      // 下架通知可能只出现一轮，必须在采样时清除，不能等用户下次打开详情。
      for (const [key, rows] of slots) {
        const kept = rows.filter(row => !retired(row, quoteFor(row)));
        if (!kept.length) slots.delete(key);
        else if (kept.length !== rows.length) slots.set(key, kept);
      }
    },
    arrange(key: string, raw: FundingArbMarketSnapshot, live: FundingArbVenueMatrixRow[], now: number, monitor?: Monitor | null) {
      const source = raw.byAsset.get(key) ?? [];
      const before = previousOrder(slots.get(key), source);
      const current = live.filter(row => !row.pauseReason).map(row => before.find(item => item.venue === row.venue)!);
      const paused: FundingArbPausedVenue[] = [];
      for (const [index, old] of before.entries()) {
        if (current.some(item => item.venue === old.venue)) continue;
        const position = Math.min(index, current.length);
        // 盘口失效时仍有费率，但不应随费率变动或其他场所掉线而移位。
        if (live.some(item => item.venue === old.venue)) {
          current.splice(position, 0, old);
          continue;
        }
        const leg = source.find(item => item.venue === old.venue);
        const reason = leg && !isLegFundingFresh(leg, now)
          ? (leg.fundingAt > now ? '资金费时间超前' : '资金费已过期')
          : reasonForMissing(old, raw, quoteFor(old), now, monitor);
        const { venue, contractSymbol, quoteCurrency } = old;
        current.splice(position, 0, old);
        paused.push({ venue, contractSymbol, quoteCurrency, position, reason });
      }
      remember(key, current);
      const legs = current.flatMap(item => live.find(row => row.venue === item.venue) ?? []);
      return { legs, pausedVenues: paused };
    },
  };
}
