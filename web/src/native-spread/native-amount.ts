import { parseInstrument, VENUE_SETTLE_ASSET } from '../../../src/contracts.ts';
import { bandEdge, cmp, decimal, fromUnits, units } from '../../../src/decimal.ts';
import { nativeBaseOf, nativeVenueSymbol, normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import { BINANCE_PEPE, nativePairSupported, PEPE_SIZE } from '../../../src/live/pepe-units.ts';
import { nativeMakerLeadIsShort, type NativePair, type NativeBooks } from '../../../src/native-contracts.ts';
import type { NativeLegDetail, NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { sizeLadder } from '../../../src/native-spread/ladder.ts';
import type { NativeForm } from './native-spread-form.ts';
import type { NativePreview } from './native-spread-requests.ts';

const scale = units('1');
export const recent = (time: number | null | undefined, now: number, age = 30_000): time is number =>
  typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time <= now + 5_000 && now - time <= age;

export function nativeMarketMatches(pair: NativePair, data: NativeSpreadDetails | null, now: number): data is NativeSpreadDetails {
  const symbol = normalizeNativeSymbol(pair.symbol);
  if (!data || !symbol || symbol !== data.symbol || data.base !== nativeBaseOf(symbol)
    || !recent(data.fetchedAt, now) || pair.longVenue === pair.shortVenue || !nativePairSupported(symbol, pair.longVenue, pair.shortVenue)
    || (data.long?.assetClass && data.short?.assetClass && data.long.assetClass !== data.short.assetClass)) return false;
  return (['long', 'short'] as const).every(side => {
    const detail = data[side], venue = pair[`${side}Venue`];
    return detail?.bound === true && data[`${side}Venue`] === venue && detail.venue === venue
      && detail.side === side && detail.venueSymbol === nativeVenueSymbol(venue, symbol)
      && detail.settleAsset === VENUE_SETTLE_ASSET[venue];
  });
}

export function instrument(leg: NativeLegDetail, symbol: string) {
  const { venue, spec } = leg;
  if (!spec.catalogVersion || (venue === 'gate' && cmp(spec.contractSize!, spec.quantityStep!) !== 0)
    || (venue !== 'gate' && venue !== 'okx' && cmp(spec.contractSize!, leg.venueSymbol === BINANCE_PEPE ? PEPE_SIZE : '1') !== 0)) {
    throw new Error('合约面值或执行目录待核');
  }
  // Gate's display face value is its base-unit step. In the order API the multiplier is one.
  const item = parseInstrument({ ...spec, venue, symbol, kind: 'linear-perpetual',
    contractSize: venue === 'gate' ? '1' : spec.contractSize }, venue, symbol);
  if (units(item.minQuantity) * units(item.contractSize) % scale) throw new Error('最小量超出精确换算范围');
  return item;
}

export function nativeSizingMarket(form: NativeForm, data: NativeSpreadDetails | null, now: number) {
  if (!nativeMarketMatches(form, data, now)) throw new Error('等待当前组合的账户和行情更新');
  const { long, short } = data;
  if (long.settleAsset !== short.settleAsset) throw new Error('结算币不同，未换算汇率');
  if (long.depthKind !== 'clob' || short.depthKind !== 'clob') throw new Error('询价合约须按实际数量预览');
  const book = (leg: NativeLegDetail) => {
    if (leg.quoteStale !== false || !recent(leg.quoteTime, now) || !leg.bid || !leg.ask || cmp(leg.bid, '0') <= 0
      || cmp(leg.bid, leg.ask) >= 0 || !leg.topBids?.length || !leg.topAsks?.length
      || cmp(leg.topBids[0].price, leg.bid) !== 0 || cmp(leg.topAsks[0].price, leg.ask) !== 0
      || cmp(leg.topBids[0].quantity, '0') <= 0 || cmp(leg.topAsks[0].quantity, '0') <= 0) {
      throw new Error('双腿盘口缺失或已过期');
    }
    return { bid: leg.bid, ask: leg.ask };
  };
  const books: NativeBooks = [book(long), book(short)];
  if (Math.abs(long.quoteTime! - short.quoteTime!) > 5_000) throw new Error('两腿报价相差超过 5 秒');
  const bps = Number(decimal(form.slippage.trim(), 'positive'));
  if (!Number.isInteger(bps) || bps > 1000) throw new Error('请填写有效的价格保护');
  const instruments = [instrument(long, data.symbol), instrument(short, data.symbol)] as const;
  const sizing = sizeLadder(instruments, books, bps);
  // Selling local-chase leads have an additional ceiling in the executor's per-leg notional.
  if (form.firstLegMaker && nativeMakerLeadIsShort({ ...form, firstLegMaker: true })) {
    const ceiling = bandEdge(books[1].ask, bps, 'up', instruments[1].tickSize);
    if (cmp(ceiling, sizing.price) > 0) sizing.price = ceiling;
  }
  const step = units(sizing.step);
  let minimum = units(sizing.minQuantity);
  for (const [index, item] of instruments.entries()) {
    const cost = step * units(books[index].bid);
    const quantity = (units(item.minNotional) * scale + cost - 1n) / cost * step;
    if (quantity > minimum) minimum = quantity;
  }
  return { data, sizing, books, minimum, step, bps };
}

export function nativeOpenAmount(form: NativeForm, details: NativeSpreadDetails | null, now: number) {
  try {
    if (form.mode !== 'open' || form.increase || form.timed || form.quantity.trim()) throw new Error('按金额仅用于单次普通开仓');
    if (!form.openAmount?.trim()) throw new Error('请填写每腿目标金额');
    const amount = units(decimal(form.openAmount.trim(), 'positive'));
    const { sizing, minimum, step } = nativeSizingMarket(form, details, now);
    const quantity = amount * scale / (units(sizing.price) * step) * step;
    if (quantity < minimum) throw new Error(`金额不足，最少每腿 ${fromUnits(minimum)} ${details!.base}`);
    if (quantity > units(sizing.maxQuantity)) throw new Error(`超过单笔上限 ${sizing.maxQuantity} ${details!.base}，请减小金额`);
    return { issue: '', quantity: fromUnits(quantity), price: sizing.price, step: sizing.step, minimum: fromUnits(minimum) };
  } catch (error) {
    return { issue: error instanceof Error ? error.message : '金额或合约规格无效', quantity: null };
  }
}

/** Recheck after the asynchronous preview and again after the confirmation dialog. Never resize an approved order. */
export function nativeAmountIssue(form: NativeForm, details: NativeSpreadDetails | null, now: number, plan: NativePreview) {
  if (form.openAmount === undefined) return '';
  try {
    const current = nativeOpenAmount(form, details, now);
    if (current.issue) return current.issue;
    const ticket = plan.intent.native;
    if (ticket.action !== 'open' || ticket.increase || ticket.automation || !nativeMarketMatches(ticket, details, now)
      || ticket.quantity !== current.quantity) return '折算数量或组合已变化';
    const amount = units(form.openAmount.trim()) * scale;
    const quantity = units(ticket.quantity);
    if (units(plan.notional) * scale > amount) return '预览名义额超过目标金额';
    for (const leg of plan.legs) {
      const spec = details[leg.side].spec;
      const size = leg.venue === 'gate' ? scale : units(spec.contractSize!);
      if (size !== units(leg.instrument.contractSize) || size * units(leg.quantity) !== quantity * scale) return '预览合约面值或数量不一致';
      if (!recent(leg.quote.receivedAt, now) || cmp(leg.quote.bid, leg.quote.ask) >= 0) return '预览盘口无效或已过期';
      if (units(leg.quote.ask) * quantity > amount || (leg.side === 'long' && units(leg.priceBound) * quantity > amount)) return '预览报价已超过目标金额';
    }
    return '';
  } catch { return '金额折算无法核对'; }
}
