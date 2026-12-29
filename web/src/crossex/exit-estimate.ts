import { supportsExitSpread } from '../../../src/crossex/exit-conditions.ts';
import { limitOrderIssue } from '../../../src/crossex/limit-orders.ts';
import type { Quote } from '../../../src/crossex/market.ts';
import { accountDetailFor, accountPosFor, closeOrderSide, fxRateForCoin, isTradingPair,
  ownedQtyFor, pairKey, quoteCoinOf, signedFactor } from '../../../src/crossex/pair.ts';
import { D, walkBook } from '../../../src/crossex/pair-pricing.ts';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import { quoteErrors } from '../../../src/crossex/pricing.ts';
import { usesMarketHedge, type Account, type LegSpec, type PortfolioRow, type State } from '../../../src/crossex/types.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { holdingResult } from './desk-insights.ts';
import { costMarket, feeRates } from './entry-costs.ts';
import type { MakerBooks } from './maker-advice.ts';

const waiting = '等待同步且有效的双腿盘口';
const unverified = '两腿归属或本轮收支待核';

function quoteLeg(state: State, account: Account, leg: LegSpec, signed: string, q: Quote, now: number, marketHedge = false) {
  const { symbol, side } = leg;
  const detail = accountDetailFor(account, symbol);
  const sign = signedFactor(side), owned = new D(signed), qty = owned.times(sign);
  if (account.peerPositionsBySymbol?.[symbol]) return '共享合约无法分摊整仓收益';
  if (!detail?.fundingFee || !detail.markPrice || !new D(detail.markPrice).gt(0) || !qty.gt(0) ||
      !owned.eq(detail.qty) || !owned.eq(ownedQtyFor(state, symbol)) || !owned.eq(accountPosFor(account, symbol))) return unverified;
  const coin = quoteCoinOf(symbol), fx = fxRateForCoin(coin, account.assetPrices);
  if (!fx) return '缺少 ' + coin + ' 折算汇率';
  // 盘口和行情标记价仍须有效，重估的基准用本轮净额对应的账户标记价。
  if (quoteErrors(q, now, false).length || !q.rule || !q.bid || !q.ask || !new D(q.mark!).gt(0)) return waiting;
  const sell = side === 'LONG';
  const levels = sell ? q.bids : q.asks;
  const fill = walkBook(levels, qty);
  // 不足时 walkBook 不返回均价。只汇总实际可见档位，另一腿即使更深也只取其持仓量。
  const coverage = fill ? { covered: qty, value: fill.value } : levels.reduce((sum, [price, size]) => ({
    covered: sum.covered.plus(size), value: sum.value.plus(new D(price).times(size)),
  }), { covered: new D(0), value: new D(0) });
  const passive = sell ? q.ask : q.bid;
  // 主动估值按整仓深度。单次挂单情景还要求挂单、对冲各自在本腿的数量和限价规格内。
  const rule = q.rule;
  const validSize = qty.mod(rule.step).isZero() && qty.gte(rule.min);
  const limitFits = (price: string) => validSize && qty.lte(rule.maxLimit) && new D(price).mod(rule.tick).isZero() &&
    !limitOrderIssue(q, qty.toFixed(), price, true, closeOrderSide(side));
  const canHedge = fill && (marketHedge ? validSize && qty.lte(rule.maxMarket) : limitFits(fill.last.toFixed()));
  return {
    qty, coverage, fx, sign, canHedge, funding: new D(detail.fundingFee).times(fx),
    mark: qty.times(detail.markPrice).times(fx), taker: fill?.value.times(fx),
    maker: limitFits(passive) ? qty.times(passive).times(fx) : null,
  };
}

// 独立展示情景。已实现毛利、当前余仓、实收费用与资金费均已包含在本轮净额里。
export function exitEstimate(state: State, row: PortfolioRow, feeBps: string, at: number,
  books: MakerBooks | null = { a: state.market.gate, b: state.market.short, time: at }) {
  if (!books) return waiting;
  const now = Math.max(at, books.time);
  const { pair } = row;
  const account = currentTaskAccount(state, now);
  if (!state.configured || !account?.uid || !account.positionVersion || !state.activePair ||
      pairKey(state.activePair) !== row.key || (state.ownedPair && pairKey(state.ownedPair) !== row.key) ||
      !isTradingPair(pair) || pair.legA.symbol === pair.legB.symbol) return '等待本组账户与实仓刷新';
  if (row.pending || row.pendingLeverage || state.pendingLeverage || state.rebalance?.pending ||
      state.balanceCloseReview || state.pendingId || state.iocId || state.pendingConflict || state.iocConflict ||
      (state.adl?.incident && state.adl.incident.status !== 'done') || !Array.isArray(account.openOrders) || account.openOrders.length ||
      [row.job, state.job].some(job => job?.pending || job?.ioc || job?.pendingHedge || job?.hedgeCheck ||
        job?.status === 'review' || job?.genericRepair?.first)) return '仍有委托或仓位待核';
  const market = costMarket({ ...books, time: now }, pair, state);
  if (!market) return waiting;
  const { gate, short } = market;
  try {
    const a = quoteLeg(state, account, pair.legA, row.ownedA, gate, now);
    if (typeof a === 'string') return a;
    const marketHedge = usesMarketHedge({ pair, mode: 'maker', short: pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE' });
    const b = quoteLeg(state, account, pair.legB, row.ownedB, short, now, marketHedge);
    if (typeof b === 'string') return b;
    const cycle = holdingResult(state, row, now);
    if (!cycle?.net || !cycle.funding?.eq(a.funding.plus(b.funding)) ||
        (pair.ratioMode === 'qty' && !a.qty.times(pair.ratio).eq(b.qty))) return unverified;
    const base = cycle.net;
    const legs = [a, b];
    if (!a.taker || !b.taker) {
      const rates = feeRates(state, pair, { mode: 'fok', feeBps }, now);
      const coverage = legs.map(({ qty, coverage: { covered, value }, fx }, i) => {
        const rate = rates[i];
        const feeUsd = rate.bps && rate.source !== '假设' ? value.times(fx).times(rate.bps).div(10_000) : null;
        return { qty, covered, average: value.div(covered), rate, feeUsd };
      });
      return { type: 'partial' as const, coverage };
    }
    function scenario(maker?: 0 | 1) {
      const rates = feeRates(state, pair, { mode: maker == null ? 'fok' : 'maker',
        makerLeg: maker === 1 ? 'B' : 'A', feeBps }, now);
      if (maker != null && (!legs[maker].maker || !legs[1 - maker].canHedge)) return null;
      if (rates.some(rate => !rate.bps)) return null;
      const values = legs.map((leg, i) => i === maker ? leg.maker! : leg.taker!);
      const impact = values.reduce((sum, v, i) => sum.plus(v.minus(legs[i].mark).times(legs[i].sign)), new D(0));
      const fees = values.map((v, i) => v.times(rates[i].bps!).div(10_000));
      const totalFee = fees[0].plus(fees[1]);
      return { rates, values, impact, fees, totalFee, net: base.plus(impact).minus(totalFee) };
    }
    const active = scenario();
    if (!active) return '请核对平仓费率假设';
    const units = pepeHedge(pair);
    let spread = null;
    if (supportsExitSpread(pair) && a.qty.times(units?.a ?? 1).eq(b.qty.times(units?.b ?? 1))) {
      // 固定空腿买回均价，反解扣除随多腿卖出额变化的手续费后的保本点。
      // 两腿基础币数量相同，折 USD 后的成交额比即单位价比，适用于 1000PEPE / PEPE。
      const long = a.sign > 0 ? 0 : 1;
      const sell = active.values[long], buy = active.values[1 - long];
      const retained = new D(1).minus(active.rates[long].bps!.div(10_000));
      const target = retained.gt(0) ? sell.minus(active.net.div(retained)) : null;
      const bps = (value: InstanceType<typeof D>) => value.minus(buy).times(10_000).div(buy);
      spread = { current: bps(sell), breakEven: target?.gt(0) ? bps(target) : null };
    }
    const makers = ([0, 1] as const).flatMap(index => {
      const estimate = scenario(index);
      return estimate ? [{ ...estimate, index }] : [];
    });
    return { type: 'complete' as const, base, active, makers, spread, atA: gate.at, atB: short.at };
  } catch {
    return unverified;
  }
}
