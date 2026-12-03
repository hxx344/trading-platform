import { HYNIX_SYMBOLS, VENUE_NAMES, reject } from '../contracts.ts';
import { add, sub } from '../decimal.ts';
import { pairBalance, rebalanceOrder, rebalanceStillFits, type HeldContract } from '../legs/pair-balance.ts';
import type { RebalanceLegRead, RebalancePolicy } from '../legs/rebalance-policy.ts';
import { midOf } from '../legs/sizing.ts';

function held({ symbol, long, short, quote, instrument }: RebalanceLegRead): HeldContract {
  return { symbol, long, short, price: midOf(quote.bid, quote.ask), contractSize: instrument.contractSize };
}

export const hynixRebalancePolicy: RebalancePolicy = {
  symbols: HYNIX_SYMBOLS,
  select(venue, method, [first, second]) {
    const left = held(first), right = held(second), balance = pairBalance(left, right);
    const venueName = VENUE_NAMES[venue];
    if (balance.status === 'none') return reject('rebalance_unpaired', `${venueName} 账户没有海力士持仓，无需调平`, 409);
    if (balance.status === 'unpaired') return reject('rebalance_unpaired', `${venueName} 海力士两腿不成对（${balance.reason}），不能调平；请先人工处理`, 409);
    const order = rebalanceOrder(balance, method, { [first.symbol]: first.instrument, [second.symbol]: second.instrument });
    if ('error' in order) return reject('rebalance_too_small', order.error, 409);
    const { symbol, side, quantity, action } = order;
    const counter = side === 'long' ? balance.short : balance.long;
    const filled = (leg: HeldContract): HeldContract => leg.symbol !== symbol ? leg
      : { ...leg, [side]: action === 'close' ? sub(leg[side], quantity) : add(leg[side], quantity) };
    const after = pairBalance(filled(left), filled(right));
    return {
      order,
      counter: { symbol: counter.symbol, side: counter.side, quantity: counter.quantity },
      before: {
        longSymbol: balance.long.symbol, shortSymbol: balance.short.symbol, longNotional: balance.long.notional,
        shortNotional: balance.short.notional, gap: balance.gap, percent: balance.percent, netSide: balance.netSide,
      },
      after: after.status === 'paired' ? { gap: after.gap, netSide: after.netSide } : { gap: '0', netSide: null },
    };
  },
  stillFits(method, order, [target, other]) {
    const balance = pairBalance(held(target), held(other));
    return rebalanceStillFits(balance, method, order, target.instrument.contractSize);
  },
};
