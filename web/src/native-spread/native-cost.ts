import { VENUE_SETTLE_ASSET } from '../../../src/contracts.ts';
import { cmp, decimal, fromUnits, units } from '../../../src/decimal.ts';
import type { NativePortfolioView } from '../../../src/dual-leg/native-portfolio.ts';
import { verifiedEquityBase } from '../../../src/live/native-symbols.ts';
import { nativeMakerLeadIsShort, supportsFirstLegMaker } from '../../../src/native-contracts.ts';
import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { timedQuantity } from '../../../src/native-spread/timed.ts';
import { contractFeeMaxAgeMs, publicFeeCheckedAt } from '../../../src/vendor/perpetual-fees.ts';
import { nativeMarketMatches, nativeSizingMarket, recent } from './native-amount.ts';
import { makeNativeTicket, nativeLegLive, type NativeForm } from './native-spread-form.ts';
import type { NativePreview } from './native-spread-requests.ts';

type Side = 'long' | 'short';
const sides = ['long', 'short'] as const;
const scale = units('1');
const bps = units('10000');
const percent = units('100');

export function nativeMakerSuggestion(form: NativeForm, quantity: string | null, details: NativeSpreadDetails | null, now: number) {
  if (!quantity || (form.timed && form.mode !== 'open') || (form.mode === 'auto' && form.sizingMode === 'ladder')) return null;
  try {
    const { data, minimum, step, sizing, books, bps: band } = nativeSizingMarket(form, details, now);
    const timed = form.timed ? makeNativeTicket(form).automation?.timed : undefined;
    const batch = timed ? timedQuantity(timed, sizing, timed.totalQuantity, books) : decimal(quantity.trim(), 'positive');
    const qty = units(batch);
    if (qty % step || qty > units(sizing.maxQuantity) || qty < (form.mode === 'close' ? units(sizing.minQuantity) : minimum)) return null;
    const defaultSide = nativeMakerLeadIsShort({ ...form, firstLegMaker: true, makerLeadSide: undefined }) ? 'short' : 'long';
    const candidates = sides.flatMap(side => {
      // Only offer sides selectable in the current ticket.
      if ((!form.increase && !timed && side !== defaultSide) || !supportsFirstLegMaker(data[side].venue)) return [];
      const maker = data[side], hedge = data[side === 'long' ? 'short' : 'long'];
      const buy = (form.mode !== 'close') === (side === 'long');
      const own = units(buy ? maker.bid! : maker.ask!);
      const top = units(buy ? hedge.bid! : hedge.ask!);
      let remaining = qty, cash = 0n, last = top;
      for (const level of (buy ? hedge.topBids : hedge.topAsks).slice(0, 10)) {
        const price = units(decimal(level.price, 'positive')), available = units(decimal(level.quantity, 'positive'));
        if (buy ? price > last : price < last) return [];
        const impact = buy ? top - price : price - top;
        if (impact * 10_000n > top * BigInt(band)) return [];
        const take = remaining < available ? remaining : available;
        cash += take * price;
        last = price;
        remaining -= take;
        if (!remaining) break;
      }
      if (remaining) return [];
      // Match protectedExecution: a sell hedge must still clear the floor at the worst level swept.
      const hedgeMinimum = side === 'long' ? sizing.shortMinimum : sizing.longMinimum;
      if (form.mode !== 'close' && qty * last < units(hedgeMinimum) * scale) return [];
      const score = buy ? cash - own * qty : own * qty - cash;
      return [{ side, buy, score, batch, price: fromUnits(own), hedge: hedge.venue, vwap: fromUnits(cash / qty) }];
    });
    return candidates.sort((a, b) => a.score === b.score ? 0 : a.score > b.score ? -1 : 1)[0] ?? null;
  } catch { return null; }
}

export type CostKey = 'hours' | 'exit' | 'slip' | 'maker' | `${Side}${'Fee' | 'Rate' | 'Leverage'}`;
export type CostDraft = Partial<Record<CostKey, string>>;
export interface CostField { key: CostKey; label: string; value: string; source: string; invalid: boolean }

function currentRate(leg: NativeLegDetail | undefined, now: number) {
  const f = leg?.funding;
  if (!f || (f.source !== 'rest' && f.source !== 'monitor') || !recent(f.observedAt, now, 120_000)
    || !Number.isFinite(f.rate8h) || Math.abs(f.rate8h!) > 1 || !f.intervalHours || !Number.isFinite(f.intervalHours) || f.intervalHours <= 0
    || !f.nextAt || !Number.isFinite(f.nextAt) || f.nextAt <= now || f.observedAt < f.nextAt - f.intervalHours * 3_600_000) return '';
  return decimal((f.rate8h! * 100).toFixed(14));
}

function feeValue(leg: NativeLegDetail | undefined, now: number) {
  const fee = leg?.takerFee;
  if (leg && fee?.checkedAt === publicFeeCheckedAt && (leg.assetClass === 'equity' || verifiedEquityBase(leg.venue, leg.venueSymbol))) return '';
  if (!fee || fee.basis !== 'public' || !Number.isFinite(fee.percent) || fee.percent! < 0 || fee.percent! > 10
    || (fee.checkedAt !== publicFeeCheckedAt && !recent(fee.checkedAt, now, contractFeeMaxAgeMs))) return '';
  return decimal((fee.percent! * 100).toFixed(10));
}

export function nativeCost(plan: NativePreview, details: NativeSpreadDetails | null, portfolio: NativePortfolioView | undefined,
  draft: CostDraft, stale: boolean) {
  const ticket = plan.intent.native, now = portfolio?.now ?? NaN;
  const open = ticket.action === 'open';
  const long = plan.legs.find(leg => leg.side === 'long')!, short = plan.legs.find(leg => leg.side === 'short')!;
  const qty = units(ticket.quantity);
  if (stale || !portfolio || !Number.isSafeInteger(now) || now <= 0 || plan.expiresAt <= now || qty <= 0n
    || plan.legs.some(leg => !recent(leg.quote.receivedAt, now) || cmp(leg.quote.bid, leg.quote.ask) >= 0
      || units(leg.quantity) * units(leg.instrument.contractSize) !== qty * scale)) return null;
  const market = nativeMarketMatches(ticket, details, now) ? details : null;
  const currency = VENUE_SETTLE_ASSET[ticket.longVenue] === VENUE_SETTLE_ASSET[ticket.shortVenue] ? VENUE_SETTLE_ASSET[ticket.longVenue] : null;
  const fields: CostField[] = [];
  function read(key: CostKey, label: string, fallback: string, source: string, min: number, max: number) {
    const value = draft[key] ?? fallback;
    let parsed: bigint | null = null;
    try {
      const amount = units(value.trim());
      if (amount >= units(String(min)) && amount <= units(String(max))) parsed = amount;
    } catch { /* Never substitute the default when an explicit assumption is incomplete. */ }
    fields.push({ key, label, value, source: draft[key] === undefined ? source : '手动假设', invalid: parsed === null });
    return parsed;
  }
  const slip = read('slip', '每次吃单滑点（bp）', String(ticket.slippageBps), '按价格保护值假设', 0, 1000);
  const hours = open && currency ? read('hours', '持有时长（小时）', '8', '默认 8 小时', 0, 8760) : null;
  const rule = ticket.automation && !ticket.automation.timed ? ticket.automation : null;
  const exit = open && currency ? read('exit', '退出毛价差（%）', rule?.closePercent ?? '0',
    rule ? '规则平仓阈值' : '假设价差归零', -99.9999, 10000) : null;
  const legs = sides.map(side => {
    const label = side === 'long' ? '多腿' : '空腿';
    const leg = side === 'long' ? long : short;
    const detail = market?.[side];
    const maker = leg.tif === 'gtx';
    const price = (leg.orderSide === 'buy') !== maker ? leg.quote.ask : leg.quote.bid;
    const notional = qty * units(price) / scale;
    const fee = feeValue(detail, now);
    const takerFee = open || !maker ? read(`${side}Fee`, label + '吃单费（bp）', fee,
      fee ? '公开普通档 · ' + new Date(detail!.takerFee!.checkedAt!).toISOString().slice(0, 10) : '缺公开费率，请填写', 0, 1000) : null;
    const entryFee = maker ? read('maker', label + '挂单费（bp）', '', '请填写账户挂单费', -100, 1000) : takerFee;
    const entryCost = entryFee === null ? null : notional * entryFee / bps;
    const slippage = maker ? 0n : slip === null ? null : notional * slip / bps;
    const positions = open ? portfolio.legs.filter(row => row.accountId === leg.accountId && row.venue === leg.venue
      && row.symbol === ticket.symbol && row.side === side && row.venueSymbol === detail?.venueSymbol && nativeLegLive(portfolio, row, false)) : [];
    const leverage = positions.length === 1 ? positions[0].leverage : null;
    const gearing = open ? read(`${side}Leverage`, label + '杠杆（倍）', leverage ?? '1', leverage ? '同账户同向持仓' : '未读到杠杆，假设 1 倍', 1, 1000) : null;
    const rate8h = currentRate(detail, now);
    const rate = open && currency ? read(`${side}Rate`, label + '资金费（% / 8h）', rate8h,
      rate8h ? (detail!.funding.source === 'monitor' ? '监控' : '公开接口') + ` · ${detail!.funding.intervalHours}h 折算` : '缺当期费率，请填写', -100, 100) : null;
    return { side, venue: leg.venue, price, maker, notional, takerFee, entryCost, slippage,
      margin: gearing ? notional * scale / gearing : null, rate };
  });
  const [a, b] = legs;
  const margin = currency && a.margin !== null && b.margin !== null ? a.margin + b.margin : null;
  const fees = currency && a.entryCost !== null && b.entryCost !== null ? a.entryCost + b.entryCost : null;
  const slippage = currency && a.slippage !== null && b.slippage !== null ? a.slippage + b.slippage : null;
  const gap = fees !== null && slippage !== null ? b.notional - a.notional + (open ? -1n : 1n) * (fees + slippage) : null;
  const netSpread = gap !== null && a.notional > 0n ? gap * percent / a.notional : null;
  const summary = { fields, legs, currency, open, margin, fees, slippage, netSpread };
  if (!open || gap === null || slip === null || exit === null || hours === null || a.takerFee === null || b.takerFee === null) {
    return { ...summary, outcome: null };
  }
  // Close long at the preview bid; close short at that bid times (1 + assumed close spread).
  // Both exits are takers. Funding is prorated against each leg's own opening notional.
  const closeLong = units(long.quote.bid) * qty / scale;
  if (closeLong <= 0n) return null;
  const closeShort = closeLong * (percent + exit) / percent;
  const exitFees = (closeLong * a.takerFee + closeShort * b.takerFee) / bps;
  const exitSlippage = (closeLong + closeShort) * slip / bps;
  const beforeFunding = gap + closeLong - closeShort - exitFees - exitSlippage;
  const hourly = a.rate !== null && b.rate !== null ? (b.notional * b.rate - a.notional * a.rate) / (8n * percent) : null;
  const carry = hours === 0n ? 0n : hourly === null ? null : hourly * hours / scale;
  const net = carry === null ? null : beforeFunding + carry;
  const payback = beforeFunding >= 0n ? 0n : hourly !== null && hourly > 0n ? -beforeFunding * scale / hourly : null;
  const breakEven = carry === null ? null : percent * ((gap + carry) * bps - closeLong * (a.takerFee + b.takerFee + 2n * slip))
    / (closeLong * (bps + b.takerFee + slip));
  return { ...summary, outcome: { net, carry, hourly, payback, breakEven, exitFees, exitSlippage, beforeFunding } };
}
