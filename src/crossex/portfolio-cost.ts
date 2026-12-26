import Decimal from '../vendor/decimal.mjs';
import type { Ledger } from './ledger.ts';
import { accountDetailFor, accountPosFor, fxRateForCoin, intentSymbol, ownedQtyFor, ownedSymbolMap, quoteCoinOf } from './pair.ts';
import { isMakerTif, isMarketOrder, type Account, type Intent, type Order, type PositionDetail } from './types.ts';

// Per-group accounting only. No cost, mark or inferred PnL authorizes a trade.
const D = Decimal.clone({ precision: 160 });
interface Basis { qty: string; value: string; at: number }
interface MakerBase { symbol: string; text: string; id: string; before: string; value?: string; filled: string }
export interface PortfolioCost {
  binding: string;
  legs: Record<string, Basis>;
  maker?: MakerBase;
  /** 已核实的毛已实现盈亏和交易所原符号手续费，按币种累计，缺证据时不当作完整净收益。 */
  realizedByCoin: Record<string, string>;
  feesByCoin: Record<string, string>;
  incompleteRealized?: true;
  incompleteFees?: true;
}

// Rebalance and ADL protection orders are not ordinary job executions. Pass
// their validated terminal report to this transaction without changing history.
const rebalanceReports = new WeakMap<Ledger, Order>();
export function recordRebalanceCost(draft: Ledger, order: Order) {
  rebalanceReports.set(draft, order);
}

// An exchange keeps the blended basis and accumulated fees after a partial
// exit. Each participant must keep its own basis until its leg is flat.
export function markSharedPositions(states: Ledger[]) {
  const counts = new Map<string, number>();
  const held = states.map(s => Object.entries(ownedSymbolMap(s.owned, s.ownedBySymbol))
    .filter(([, qty]) => !new D(qty).isZero()).map(([symbol]) => symbol));
  for (const symbols of held) {
    for (const symbol of symbols) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
  }
  states.forEach((s, index) => {
    const shared = held[index].filter(symbol => counts.get(symbol)! > 1 || s.sharedSymbols?.includes(symbol));
    if (shared.length) s.sharedSymbols = shared.sort();
    else delete s.sharedSymbols;
  });
}

function number(value: string | null | undefined) {
  if (typeof value !== 'string' || !/^-?\d{1,80}(?:\.\d{1,200})?$/.test(value)) return;
  return new D(value);
}

function basisValue(s: Readonly<Ledger>, symbol: string, qty: Decimal) {
  if (qty.isZero()) return new D(0);
  const leg = s.costs?.legs?.[symbol];
  const amount = number(leg?.value);
  if (s.costs?.binding === s.bindingVersion && number(leg?.qty)?.eq(qty) && amount?.gt(0)) return amount;
}

function original(s: Ledger, order: Order) {
  const { job, rebalance } = s;
  if (rebalance?.pending?.intent.text === order.text) {
    const r = rebalance.pending;
    return !r.conflict && r.orderId === order.id && r.intent;
  }
  if (job?.ioc?.text === order.text) {
    return s.iocEvidence?.pendingId === order.id && !s.iocEvidence.pendingIdentityConflict && job.ioc;
  }
  return job?.pending?.text === order.text && s.pendingId === order.id && !s.pendingIdentityConflict && job.pending;
}

function sameOrder(intent: Intent, order: Order) {
  return order.terminal && order.id && order.text &&
    ((order.status === 'FILLED' && number(order.filled)?.eq(order.qty)) || order.status === 'CANCELLED') &&
    order.venue === intent.venue && intentSymbol(order) === intentSymbol(intent) &&
    order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    (order.orderType ?? 'LIMIT') === (intent.orderType ?? 'LIMIT') &&
    (order.tif ?? 'FOK') === (intent.tif ?? 'FOK') && number(order.qty)?.eq(intent.qty) &&
    (isMarketOrder(intent) || number(order.price)?.eq(intent.price)) &&
    Number.isSafeInteger(order.at) && order.at > 0;
}

function add(map: Record<string, string>, coin: string, amount: Decimal) {
  map[coin] = new D(map[coin] ?? 0).plus(amount).toFixed();
}

function apply(previous: Ledger, draft: Ledger, c: PortfolioCost, symbol: string, order: Order | undefined) {
  const before = new D(ownedQtyFor(previous, symbol)), after = new D(ownedQtyFor(draft, symbol));
  const old = basisValue(previous, symbol, before);
  const pending = previous.job?.pending;
  const partial = !order && pending && isMakerTif(pending.tif) && intentSymbol(pending) === symbol &&
    pending.text === draft.job?.pending?.text && previous.pendingId && previous.pendingId === draft.pendingId &&
    !previous.pendingConflict && !previous.pendingIdentityConflict && !previous.pendingOrderRegressed;
  const intent = order ? original(previous, order) : partial && pending;
  const maker = intent && isMakerTif(intent.tif);
  const prior = previous.costs?.maker;
  const base = maker && prior && prior.symbol === symbol && prior.text === intent.text && prior.id === previous.pendingId
    ? prior : undefined;
  const credit = maker ? new D(previous.job?.makerFilled ?? '0') : new D(0);
  const filled = number(order ? order.filled : draft.job?.makerFilled);
  const sign = intent && intent.side === 'BUY' ? 1 : -1;
  const from = base ? new D(base.before) : before;
  const value = base ? number(base.value) : old;
  const qtyOk = intent && filled?.gt(0) && filled.lte(intent.qty) && filled.gte(credit) &&
    (base ? credit.eq(base.filled) && from.plus(credit.times(sign)).eq(before) : credit.isZero()) &&
    from.plus(filled.times(sign)).eq(after) && from.times(after).gte(0) &&
    intent.reduceOnly === after.abs().lt(from.abs());
  if (order && maker) delete c.maker;
  if (!qtyOk || !intent || !filled || (order && !sameOrder(intent, order))) {
    // External handoff / ADL may reduce a known quantity without an execution
    // price. Preserve only the remaining moving average, never invent proceeds.
    if (before.eq(after)) return;
    delete c.legs[symbol];
    if (before.abs().gt(after.abs()) && before.times(after).gte(0)) {
      c.incompleteRealized = true;
      if (old && !after.isZero()) c.legs[symbol] = {
        qty: after.toFixed(), value: old.times(after).div(before).toFixed(), at: previous.costs!.legs[symbol].at,
      };
    }
    c.incompleteFees = true;
    return;
  }
  if (!order) {
    // Reprice the whole credited prefix from an immutable pre-order basis.
    // Multiplying only the latest increment by a cumulative average is wrong.
    c.maker = { symbol, id: previous.pendingId!, text: intent.text, before: from.toFixed(),
      value: value?.toFixed(), filled: filled.toFixed() };
  } else {
    const fee = number(order.fee);
    if (fee && order.feeCoin && /^[A-Z0-9]{1,16}$/.test(order.feeCoin)) add(c.feesByCoin, order.feeCoin, fee);
    else if (!fee?.isZero()) c.incompleteFees = true;
  }
  const at = order?.at ?? previous.pendingOrderUpdate ?? 0;
  const average = number(order ? order.average :
    number(previous.pendingOrderFill)?.eq(filled) ? previous.pendingOrderAvg : undefined);
  const priced = average?.gt(0) && at > 0 && (isMarketOrder(intent) ||
    (intent.side === 'BUY' ? average.lte(intent.price) : average.gte(intent.price)));
  delete c.legs[symbol];
  if (intent.reduceOnly) {
    if (value && !after.isZero()) {
      c.legs[symbol] = { qty: after.toFixed(), value: value.times(after).div(from).toFixed(), at };
    }
    if (order) {
      const coin = quoteCoinOf(symbol);
      if (coin && priced && value) {
        const gross = average!.times(filled).minus(value.times(filled).div(from.abs())).times(from.gt(0) ? 1 : -1);
        add(c.realizedByCoin, coin, gross);
      } else c.incompleteRealized = true;
    }
  } else if (priced && value) {
    c.legs[symbol] = { qty: after.toFixed(), value: value.plus(average!.times(filled)).toFixed(), at };
  }
}

/** Called inside the same ledger transaction as the verified ownership change. */
export function trackCosts(previous: Ledger, draft: Ledger, order = rebalanceReports.get(draft)) {
  if (!draft.binding || previous.binding?.uid !== draft.binding.uid || previous.bindingVersion !== draft.bindingVersion) {
    delete draft.costs;
    return;
  }
  try {
    const old = ownedSymbolMap(previous.owned, previous.ownedBySymbol);
    const next = ownedSymbolMap(draft.owned, draft.ownedBySymbol);
    const settled = order && intentSymbol(order);
    for (const symbol of new Set([...Object.keys(old), ...Object.keys(next)])) {
      const finalMaker = settled === symbol && previous.costs?.maker?.text === order!.text;
      if (!finalMaker && (old[symbol] === next[symbol] || new D(old[symbol] ?? '0').eq(next[symbol] ?? '0'))) continue;
      const cost = draft.costs ??= { binding: draft.bindingVersion, legs: {}, realizedByCoin: {}, feesByCoin: {} };
      apply(previous, draft, cost, symbol, symbol === settled ? order : undefined);
    }
    if (draft.costs?.maker && draft.costs.maker.text !== draft.job?.pending?.text) delete draft.costs.maker;
  } catch {
    // Bad optional accounting evidence must not prevent fill settlement.
    delete draft.costs;
  }
}

export function groupDetail(s: Readonly<Ledger>, symbol: string, detail: PositionDetail) {
  const qty = number(ownedQtyFor(s, symbol));
  if (!qty || qty.isZero() || !qty.eq(detail.qty)) return;
  const cost = basisValue(s, symbol, qty);
  if (!cost) return;
  const mark = number(detail.markPrice);
  const entryPrice = cost.div(qty.abs()).toFixed();
  const pnl = mark?.gt(0) ? mark.times(qty).minus(qty.gt(0) ? cost : cost.neg()).toFixed() : undefined;
  return { entryPrice, ...(pnl !== undefined ? { unrealizedPnl: pnl } : {}) };
}

export function groupPnlUsd(s: Readonly<Ledger>, account: Account, symbol: string): string | null {
  try {
    const own = number(ownedQtyFor(s, symbol)), actual = number(accountPosFor(account, symbol));
    const detail = accountDetailFor(account, symbol);
    const fx = fxRateForCoin(quoteCoinOf(symbol), account.assetPrices);
    if (s.binding?.uid !== account.uid || !own || !actual || !detail || !fx || !actual.eq(detail.qty) ||
      account.at < (s.costs?.legs?.[symbol]?.at ?? 0) ||
      own.times(actual).lte(0) || own.abs().gt(actual.abs())) return null;
    const part = groupDetail(s, symbol, { ...detail, qty: own.toFixed() });
    const standalone = own.eq(actual) && !account.peerPositionsBySymbol?.[symbol] && !s.sharedSymbols?.includes(symbol);
    const pnl = part ? number(part.unrealizedPnl) : standalone ? number(detail.unrealizedPnl) : undefined;
    return pnl?.times(fx).toFixed() ?? null;
  } catch { return null; }
}
