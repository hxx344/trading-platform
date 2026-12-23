import { findLegQuote, parseUtc8TimestampMs, planAlignedFourLegShares, referencePriceOfLeg } from './pricing.ts';
import { KORU_SYMBOL, type BitgetKoruConfig as Config, type BitgetKoruMarketView as Market,
  type BitgetKoruLegQuote as Leg, type BitgetKoruSymbol as Symbol, type BitgetKoruVenue as Venue } from './types.ts';
import type { CarryPeriod, EntryQuote } from './desk-model.ts';

export const money = (n: number) => Math.round(n * 100) / 100;
export const sideSign = (venue: Venue, sym: Symbol) => (venue === 'bitget') === (sym === KORU_SYMBOL) ? 1 : -1;
export const taker = (cfg: Config, venue: Venue) => cfg.fees[`${venue}TakerBps`] / 10_000;

export const tradable = (venue: Venue, state?: string | null) =>
  state === ({ bitget: 'normal', binance: 'TRADING', okx: 'live' })[venue];

export function available(leg: Leg | null, cfg: Config, now: number): leg is Leg {
  return !!leg && tradable(leg.venue, leg.tradingState) && !leg.error && leg.effectiveBookAt != null && leg.effectiveBookAt <= now
    && now - leg.effectiveBookAt < cfg.maxBookAgeMs && !!leg.spec
    && Number(leg.bestBid) > 0 && Number(leg.bestAsk) >= Number(leg.bestBid);
}

/** 各场所深度已换算成基础股数。不用最后一档外推剩余量。 */
export function sweep(leg: Leg, signedQty: number): number | null {
  let left = Math.abs(signedQty);
  let value = 0;
  let prev = signedQty > 0 ? 0 : Infinity;
  for (const level of signedQty > 0 ? leg.asks : leg.bids) {
    const px = Number(level.price);
    const qty = Number(level.size);
    if (!(px > 0 && qty > 0 && Number.isFinite(px * qty)) || (signedQty > 0 ? px < prev : px > prev)) return null;
    prev = px;
    const take = Math.min(left, qty);
    value += take * px;
    left -= take;
    if (left <= Math.abs(signedQty) * 1e-12) return value;
  }
  return null;
}

export function carry(positions: { leg: Leg; signed: number }[], now: number, until: number): CarryPeriod[] | null {
  const periods = new Map<number, CarryPeriod>();
  if (until <= now || until > now + 32 * 86_400_000) return null;
  for (const { leg, signed } of positions) {
    const { nextFundingTime: next, fundingIntervalHours: hours, fundingRate: rate } = leg;
    if (!next || next <= now || !Number.isSafeInteger(next)) return null;
    if (next > until) continue;
    const price = leg.markPrice == null || leg.markPrice === '' ? referencePriceOfLeg(leg) : Number(leg.markPrice);
    if (!price || !Number.isFinite(price) || price <= 0) return null;
    if (rate == null || !Number.isFinite(rate) || !price || !hours || hours < 1 || hours > 24 || !Number.isInteger(hours)) return null;
    for (let at = next; at <= until; at += hours * 3_600_000) {
      const row = periods.get(at) ?? { at, cost: 0, projected: false, legs: [] };
      row.cost += signed * price * rate;
      row.projected ||= at !== next;
      row.legs.push(leg.venue + '/' + leg.symbol);
      periods.set(at, row);
    }
  }
  return [...periods.values()].sort((a, b) => a.at - b.at);
}

export function entryQuote(cfg: Config, market: Market, target: number, now: number, until: number) {
  const empty = (issue: string) => ({ issue, quote: null });
  const aligned = planAlignedFourLegShares({ market, targetKoruUsd: target, ...cfg });
  if (!aligned || !Number(aligned.koruShares)) return empty('行情或共同步长不足');
  const shares = Number(aligned.koruShares);
  const positions: { leg: Leg; signed: number }[] = [];
  const prices: EntryQuote['prices'] = [];
  let entry = 0, exit = 0, fees = 0, takerFees = 0, grossBase = 0;
  for (const item of [{ symbol: KORU_SYMBOL, shares: aligned.koruShares }, ...aligned.hynixLegs]) {
    const qty = Number(item.shares);
    for (const venue of ['bitget', cfg.counterVenue] as const) {
      const leg = findLegQuote(market, venue, item.symbol);
      const name = venue + '/' + item.symbol;
      if (!available(leg, cfg, now)) return empty(name + ' 盘口缺失或过期');
      const signed = sideSign(venue, item.symbol) * qty;
      if (!qty || qty < Number(leg.spec!.minQuantity)) return empty(name + ' 未达最小委托量');
      const open = sweep(leg, signed), close = sweep(leg, -signed);
      if (open === null || close === null) return empty(name + ' 开仓或退出深度不足，请缩小试算金额');
      if (open < Number(leg.spec!.minNotionalUsd)) return empty(name + ' 未达最小委托金额');
      // 开仓使用真实吃单成本，退出假设跨所中价收敛，但仍需支付当前反向深度成本。
      const sign = Math.sign(signed);
      const mid = (Number(leg.bestBid) + Number(leg.bestAsk)) / 2;
      entry += sign * open;
      exit += sign * (mid * qty - close);
      if (venue === 'bitget' && item.symbol === KORU_SYMBOL) grossBase = mid * qty;
      const fee = item.symbol === KORU_SYMBOL ? taker(cfg, venue) : cfg.fees[`${venue}MakerBps`] / 10_000;
      fees += (open + close) * fee;
      takerFees += (open + close) * taker(cfg, venue);
      positions.push({ leg, signed });
      prices.push({ leg: name, qty, buy: signed > 0, open: open / qty, close: close / qty });
    }
  }
  const snapshot = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8);
  const gross = snapshot && snapshot > now && snapshot <= until && cfg.dividendTerms.inSettlementQueue
    ? (cfg.dividendTerms.perShareUsd ? shares * cfg.dividendTerms.perShareUsd : grossBase * cfg.dividendTerms.expectedDividendPct / 100) : null;
  const periods = carry(positions, now, until);
  const funding = periods?.reduce((s, p) => s + p.cost, 0) ?? null;
  const net = funding !== null && gross !== null ? gross - entry - exit - fees - funding : null;
  const quote: EntryQuote = {
    targetUsd: aligned.koruNotionalUsd, shares, until, gross, prices,
    entry: money(entry), entryBp: entry / grossBase * 10_000, exit: money(exit), funding, periods: periods ?? [], fees: money(fees), takerFees: money(takerFees),
    net: net === null ? null : money(net),
    conservative: net === null ? null : money(net + fees - takerFees),
    maxEntryBp: net === null ? null : (net + entry) / grossBase * 10_000,
    breakEvenPct: funding === null ? null : (entry + exit + fees + funding) / grossBase * 100,
    roi: net === null || !cfg.totalCapitalUsd ? null : net / cfg.totalCapitalUsd * 100,
  };
  const issue = gross === null ? '未入队或持有期未覆盖有效快照'
    : funding === null ? '结算时点、费率、周期缺失或超出 32 天'
    : !cfg.dividendTerms.confirmed ? '条款尚未确认，仅为假设' : null;
  return { issue, quote };
}
