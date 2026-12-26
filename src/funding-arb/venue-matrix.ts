import type { FundingArbRawPerpetualQuote } from './snapshot.ts';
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
    bookAt === null ? Infinity : bookAt + legBookStaleMs(leg.venue));
}

type Slot = Pick<FundingArbVenueLeg, 'venue' | 'contractSymbol' | 'quoteCurrency' | 'fundingAt' | 'historyIdentity' | 'listedAt'>;
type Monitor = { venueOnline?(venue: string): boolean };
const MAX_MATRIX_ASSETS = 4096;

function slot({ venue, contractSymbol, quoteCurrency, fundingAt, historyIdentity, listedAt }: FundingArbVenueLeg): Slot {
  return { venue, contractSymbol, quoteCurrency, fundingAt, historyIdentity, listedAt };
}

function reasonForMissing(row: Slot, raw: FundingArbMarketSnapshot, quotes: readonly FundingArbRawPerpetualQuote[],
  now: number, monitor?: Monitor | null): string | null {
  const { venue, contractSymbol } = row;
  const exchange = venue === 'hl-xyz' ? 'hyperliquid' : venue;
  const expired = now - row.fundingAt > legFundingStaleMs(venue);
  if (row.fundingAt > now + FUNDING_ARB_MAX_FUTURE_SKEW_MS) return '行情时间超前';
  if (isSyntheticSpotVenue(venue)) return expired ? '现货行情已过期' : '现货行情中断';
  if (venue === 'variational') return expired ? '资金费已过期' : '暂无有效资金费';
  const q = quotes.find(item => item.symbol === contractSymbol && (item.exchange === exchange || item.exchange === venue));
  if (q) {
    if (q.delisting || q.comparable === false || (q.historyIdentity && row.historyIdentity && q.historyIdentity !== row.historyIdentity)
      || (q.listedAt && row.listedAt && q.listedAt !== row.listedAt)) return null;
    if (isExternalQuoteClosedOrFrozen(q)) return '市场休市或报价冻结';
    if (q.fundingAt && q.fundingAt > now + FUNDING_ARB_MAX_FUTURE_SKEW_MS) return '资金费时间超前';
    if (!q.fundingAt || q.fundingRate == null) return '暂无有效资金费';
    if (now - q.fundingAt > legFundingStaleMs(venue)) return '资金费已过期';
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
  let quotes: readonly FundingArbRawPerpetualQuote[] = [];
  function remember(key: string, rows: Slot[]) {
    slots.delete(key);
    if (rows.length) slots.set(key, rows);
    if (slots.size > MAX_MATRIX_ASSETS) slots.delete(slots.keys().next().value!);
  }
  return {
    observe(previous: FundingArbMarketSnapshot | null, next: FundingArbMarketSnapshot, input: readonly FundingArbRawPerpetualQuote[]) {
      quotes = input;
      if (!previous) return;
      // 即使两次打开详情之间经历了多次后台采样，也能找回此前的场所。
      for (const [key, before] of previous.byAsset) {
        const after = next.byAsset.get(key);
        if (before.some(old => !after?.some(item => item.venue === old.venue))) {
          const rows = [...before].sort((a, b) => a.annualized - b.annualized).map(slot);
          for (const [index, prior] of (slots.get(key) ?? []).entries()) {
            if (!rows.some(row => row.venue === prior.venue)) rows.splice(index, 0, prior);
          }
          remember(key, rows);
        }
      }
    },
    paused(key: string, raw: FundingArbMarketSnapshot, live: FundingArbVenueMatrixRow[], now: number, monitor?: Monitor | null) {
      const source = raw.byAsset.get(key) ?? [];
      const before = [...(slots.get(key) ?? [])];
      // 首次打开详情或同一缓存窗口内跨过有效期也要保留该腿。
      if (source.length !== live.length) {
        for (const [index, item] of [...source].sort((a, b) => a.annualized - b.annualized).entries()) {
          if (!before.some(row => row.venue === item.venue)) before.splice(index, 0, slot(item));
        }
      }
      const current = live.map(row => slot(source.find(item => item.venue === row.venue)!));
      const paused: FundingArbPausedVenue[] = [];
      for (const [index, old] of before.entries()) {
        if (current.some(item => item.venue === old.venue)) continue;
        const leg = source.find(item => item.venue === old.venue);
        const row = leg ? slot(leg) : old;
        const reason = leg && !isLegFundingFresh(leg, now)
          ? (leg.fundingAt > now ? '资金费时间超前' : '资金费已过期')
          : reasonForMissing(old, raw, quotes, now, monitor);
        if (!reason) continue;
        const { venue, contractSymbol, quoteCurrency } = row;
        const position = Math.min(index, current.length);
        current.splice(position, 0, row);
        paused.push({ venue, contractSymbol, quoteCurrency, position, reason });
      }
      remember(key, current);
      return paused;
    },
  };
}
