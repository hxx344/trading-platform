import { nyseMarketCloseInfo, previousNyseTradingDay } from '../market/nyse-calendar.ts';
import { baseCoinOf, fxRateForCoin, pairKey, parsePairConfig, quoteCoinOf } from '../crossex/pair.ts';
import { D, commonStep, computeLegBTargetQty, walkBook } from '../crossex/pair-pricing.ts';
import { isTradingVenue, type CatalogItem, type PairConfig, type LegSpec } from '../crossex/types.ts';
import type { Quote, Market } from '../crossex/market.ts';
import { autoEntryTerms } from './calendar.ts';
import { binanceDividendWindow, countDividendFundingSettlements, openBlockReason } from './pricing.ts';
import type { ExDivEvent, ExDivAutoRule, ExDivSettings } from './types.ts';

export interface CloseNav { day: string; SQQQ: number; TQQQ: number }
export interface Route {
  kind: 'dual' | 'collect' | 'carry' | 'A' | 'B' | 'C';
  eventId: string;
  key: string;
  pair: PairConfig;
}
export interface QuoteSet {
  market: Market;
  nav?: CloseNav;
  fx?: Record<string, string>;
  index: Map<string, Quote>;
}
export const baseOf = (symbol: string) => symbol.replace(/^xyz:/, '').replace(/USDT$/, '');
export const isQQ = (e: ExDivEvent) => e.path === 'B' &&
  [e.leg1.symbol, e.leg2.symbol].sort().join() === 'SQQQUSDT,TQQQUSDT';
const HOUR = 3600000;
export function requiredNavDay(t: number) {
  const info = nyseMarketCloseInfo(t);
  return info.closeUtcMs !== null && t >= info.closeUtcMs ? info.nyDate : previousNyseTradingDay(info.nyDate);
}
export function navTarget(e: ExDivEvent, t: number, nav?: CloseNav) {
  if (!isQQ(e) || !nav || nav.day !== requiredNavDay(t)) throw Error('等待最新美股收盘净值');
  const reset = nav.day === previousNyseTradingDay(e.exDate);
  const value = (leg: ExDivEvent['leg1']) => {
    const n = nav[baseOf(leg.symbol) as 'SQQQ' | 'TQQQ'];
    if (!(n > leg.dividendUsd && Number.isFinite(n))) throw Error('分红或收盘净值异常');
    return new D(n).minus(reset ? leg.dividendUsd : 0);
  };
  return value(e.leg1).div(value(e.leg2)).toFixed(16);
}

// 仅匹配完整、在售且唯一的合约。目录搜索亦会返回名称相似的代币和只读市场。
export function matchRoutes(e: ExDivEvent, catalog: CatalogItem[]): Route[] {
  const result: Route[] = [];
  const a = baseOf(e.leg1.symbol), b = baseOf(e.leg2.symbol);
  const contracts = (base: string, venues: string[], side: LegSpec['side']): LegSpec[] =>
    catalog.filter(c => isTradingVenue(c.venue) && venues.includes(c.venue) && c.base === base &&
      c.symbol === c.venue + '_FUTURE_' + base + '_' + (c.venue === 'HYPERLIQUID' ? 'USDC' : 'USDT') &&
      (c.venue !== 'HYPERLIQUID' || c.tag === 'xyz') && catalog.filter(x => x.symbol === c.symbol).length === 1)
      .map(({ venue, symbol }) => ({ venue, symbol, side }));
  const add = (kind: Route['kind'], left: LegSpec[], right: LegSpec[], equal = false) => {
    for (const legA of left) for (const legB of right) {
      if (legA.symbol === legB.symbol) continue;
      const pair = parsePairConfig({ id: 'exdiv', legA, legB, ratioMode: equal ? 'qty' : 'notional',
        ratio: equal || kind === 'dual' ? '1' : String(e.leg2.notionalRatio) });
      result.push({ kind, eventId: e.id, key: kind + '/' + pairKey(pair), pair });
    }
  };
  if (isQQ(e)) {
    const venues = ['BINANCE', 'OKX', 'BYBIT'];
    add('dual', contracts(a, venues, 'SHORT'), contracts(b, venues, 'SHORT'));
    for (const base of [a, b]) {
      add('collect', contracts(base, ['GATE'], 'LONG'), contracts(base, venues, 'SHORT'), true);
      add('carry', contracts(base, venues, 'LONG'), contracts(base, ['GATE'], 'SHORT'), true);
    }
  } else if (e.path === 'C') {
    if (a === b) add('C', contracts(a, ['HYPERLIQUID'], 'SHORT'), contracts(b, ['BINANCE'], 'LONG'), true);
  } else {
    const hedge = e.path === 'A' && e.leg2.openSide === 'long' ? ['BINANCE', 'GATE', 'BYBIT', 'OKX'] : ['BINANCE'];
    add(e.path, contracts(a, ['BINANCE'], 'SHORT'), contracts(b, hedge, e.leg2.openSide === 'short' ? 'SHORT' : 'LONG'));
  }
  return result;
}

function priceLeg(q: Quote, spec: LegSpec, shares: string, fx: number, index: number, t: number,
  end: number, s: ExDivSettings, e: ExDivEvent) {
  const fresh = (at: number | undefined, ttl: number) => !!at && at <= t + 1000 && t - at < ttl;
  const age = Math.min(s.maxQuoteAgeMs, 6000);
  const h = q.intervalHours ?? 0, next = q.nextFunding ?? 0;
  if (q.halted || q.error || q.capacityError || !q.rule || q.venue !== spec.venue || q.symbol !== spec.symbol ||
    !(Number(q.mark) > 0 && fx > 0 && index > 0 && Number(q.ask) >= Number(q.bid) && Number(q.bid) > 0) ||
    !fresh(q.at, age) || !fresh(q.ruleAt, 30000) || !fresh(q.capacityAt, 6000) || !fresh(q.markAt, 12000))
    throw Error(spec.venue + ' 盘口、参考价、规格或容量无效');
  if (!fresh(q.fundingAt, 120000) || !q.funding?.trim() || !Number.isFinite(Number(q.funding)) ||
    !(h > 0 && h <= 24 && next > t && next <= t + h * HOUR + 1000) ||
    (q.intervalUntil !== undefined && q.intervalUntil <= t)) throw Error(spec.venue + ' 资金费或周期待刷新');
  const amount = new D(shares), n = Number(shares);
  const long = spec.side === 'LONG', sign = long ? 1 : -1;
  const entry = walkBook(long ? q.asks : q.bids, amount), exit = walkBook(long ? q.bids : q.asks, amount);
  if (!entry || !exit || amount.lte(0) || !amount.mod(q.rule.step).eq(0) || amount.lt(q.rule.min) ||
    amount.gt(q.rule.maxLimit) || entry.value.lt(q.rule.minNotional ?? 0) ||
    (q.capacity !== null && entry.value.times(fx).gt(q.capacity))) throw Error(spec.venue + ' 深度、数量或可开额度不足');
  const mid = (Number(q.bid) + Number(q.ask)) / 2;
  if (Math.max(Math.abs(Number(entry.last) / Number(long ? q.ask : q.bid) - 1),
    Math.abs(Number(exit.last) / Number(long ? q.bid : q.ask) - 1)) * 10000 > s.maxSlippageBp)
    throw Error(spec.venue + ' 进出滑点超限');
  const window = spec.venue === 'BINANCE' ? binanceDividendWindow(e) : undefined;
  const count = window ? countDividendFundingSettlements(t, end, h, window)
    : end < next ? 0 : Math.floor((end - next) / (h * HOUR)) + 1;
  const entryUsd = Number(entry.value) * fx, mark = Number(q.mark) * fx;
  const fundingBp = Number(q.funding) * 10000;
  return { shares, entry: entryUsd / n, mark, index, count, next, hours: h, fundingBp,
    notional: n * mark, adverseBp: sign * fundingBp,
    fundingUsd: sign * n * mark * Number(q.funding) * count,
    basisUsd: sign * (entryUsd - index * n), exitUsd: sign * (mid * n - Number(exit.value)) * fx,
    feeUsd: (entryUsd + Number(exit.value) * fx) * (s.crossFeeBp ?? 7.5) / 10000,
    at: q.at, expiresAt: Math.min(q.at + age, q.markAt + 12000, q.capacityAt + 6000, q.ruleAt + 30000,
      q.fundingAt! + 120000, q.intervalUntil ?? Infinity, next) };
}

export function entryWindow(e: ExDivEvent, s: ExDivSettings, rule: ExDivAutoRule | null, carry: boolean) {
  const lead = e.cutoffUtcMs - (rule?.entryLeadMinutes ?? 180) * 60000;
  const exitAt = carry ? e.cutoffUtcMs - HOUR : e.cutoffUtcMs + (rule?.exitAfterCutoffMinutes ?? s.defaultExitHoldMinutes) * 60000;
  const deadline = Math.min(e.cutoffUtcMs - (rule?.entryStopBeforeMinutes ?? 5) * 60000,
    binanceDividendWindow(e)?.entryDeadline ?? Infinity, carry ? exitAt - 60000 : Infinity);
  return { lead, deadline, exitAt };
}

export function priceRoute(r: Route, e: ExDivEvent, s: ExDivSettings, rule: ExDivAutoRule | null, t: number,
  data: QuoteSet, budget: number, fixedQty?: string, fixedIndex?: string) {
  const { pair, kind } = r;
  const { gate: a, short: b } = data.market;
  if (kind === 'C' && a.bookSpec?.native !== e.leg1.symbol) throw Error('Hyperliquid 原生分市场不匹配');
  if (!a.rule || !b.rule || !a.mark || !b.mark || Math.abs(a.at - b.at) > 2000) throw Error('缺少规格或双腿时间差超过 2 秒');
  const fx = (leg: LegSpec) => Number(fxRateForCoin(quoteCoinOf(leg.symbol), data.fx));
  const fa = fx(pair.legA), fb = fx(pair.legB);
  if (!(fa > 0 && fb > 0)) throw Error('等待 CrossEx 账户计价币汇率');
  const index = (leg: LegSpec, q: Quote) => {
    const ref = data.index.get(baseCoinOf(leg.symbol)!) ?? q;
    if (ref.markAt > t + 1000 || t - ref.markAt >= 12000 || Math.abs(ref.markAt - q.at) > 6000) return 0;
    return Number(ref.indexPrice) * Number(fxRateForCoin(quoteCoinOf(ref.symbol!), data.fx));
  };
  const step = pair.ratioMode === 'qty' ? commonStep(a.rule.step, b.rule.step) : new D(a.rule.step);
  const entryLimit = pair.legA.side === 'LONG' ? new D(a.ask ?? 0).mul(new D(s.maxSlippageBp).div(10000).plus(1))
    .div(a.rule.tick).floor().mul(a.rule.tick) : new D(a.ask ?? 0);
  const worstUnit = D.max(a.mark, entryLimit).times(fa);
  const qa = fixedQty ? new D(fixedQty) : new D(budget).div(worstUnit).div(step).floor().times(step);
  const navQtyRatio = kind === 'dual' ? navTarget(e, t, data.nav) : undefined;
  const ia = index(pair.legA, a), ib = index(pair.legB, b);
  const indexQtyRatio = kind === 'A' && ia > 0 && ib > 0
    ? new D(ia).mul(pair.ratio).div(ib).toFixed(16) : undefined;
  const qb = computeLegBTargetQty({ ...pair, ...(navQtyRatio ? { navQtyRatio } : {}),
    ...(indexQtyRatio ? { indexQtyRatio: fixedIndex ?? indexQtyRatio } : {}) }, qa,
    new D(a.mark), new D(b.mark), new D(fa), new D(fb), b.rule.step);
  const carry = kind === 'carry';
  const { lead, deadline, exitAt } = entryWindow(e, s, rule, carry);
  const va = priceLeg(a, pair.legA, qa.toFixed(), fa, carry ? (Number(a.ask) + Number(a.bid)) / 2 * fa : ia, t, exitAt, s, e);
  const vb = priceLeg(b, pair.legB, qb.toFixed(), fb, carry ? (Number(b.ask) + Number(b.bid)) / 2 * fb : ib, t, exitAt, s, e);
  const gate = baseCoinOf(pair.legA.symbol) === 'SQQQ' ? e.crossTerms?.gateS : e.crossTerms?.gateT;
  const beforeSettlement = exitAt < (binanceDividendWindow(e)?.settlement ?? e.cutoffUtcMs);
  const grossUsd = carry || beforeSettlement ? 0 : kind === 'collect' ? Number(qa) * (gate ?? 0)
    : kind === 'C' ? Number(qb) * (e.binanceDividendUsd ?? 0)
    : Number(qa) * e.leg1.dividendUsd + (kind === 'A' ? 0 : Number(qb) * e.leg2.dividendUsd);
  const fundingUsd = va.fundingUsd + vb.fundingUsd;
  const feeUsd = va.feeUsd + vb.feeUsd;
  const reserveUsd = navQtyRatio ? va.notional * (s.rebalanceBudgetBp ?? 5) / 10000 : 0;
  const frictionUsd = va.basisUsd + vb.basisUsd + va.exitUsd + vb.exitUsd;
  const costs = frictionUsd + feeUsd + reserveUsd;
  const netUsd = grossUsd - costs - fundingUsd;
  const netBp = netUsd / va.notional * 10000;
  const lossUsd = Math.max(0, costs) + Math.max(0, va.fundingUsd) + Math.max(0, vb.fundingUsd) + va.notional * (s.stressBp ?? 30) / 10000;
  const rewardRisk = netUsd / lossUsd;
  const ratio = Number(qb.div(qa));
  const target = Number(navQtyRatio ?? indexQtyRatio ?? (pair.ratioMode === 'qty' ? 1 : Number(pair.ratio) * va.mark / vb.mark));
  if (![netUsd, netBp, lossUsd, rewardRisk, ratio, target, va.expiresAt, vb.expiresAt].every(Number.isFinite)) throw Error('报价计算异常');
  const bybit = [pair.legA, pair.legB].some(l => l.venue === 'BYBIT');
  const blocked = openBlockReason(e, t) ||
    (!carry && beforeSettlement ? '退出早于特殊分红结算' :
    lead >= deadline ? '计划入场晚于开仓截止' :
    kind === 'collect' && !gate ? '待核 Gate 每股净入账' :
    !carry && kind !== 'C' && !e.crossTerms?.confirmed ? '本期分红及结算条款待确认' :
    !carry && isQQ(e) && bybit && !e.crossTerms?.bybitExempt ? 'Bybit 豁免待核' :
    !carry && kind !== 'C' && e.exemptionStatus !== 'verified' && !rule?.confirmUnverifiedExemption ? '豁免未核实' :
    rule && rule.entryTerms !== autoEntryTerms(e) ? '事件已变化，请重新保存规则' :
    Math.abs(ratio / target - 1) > 0.01 ? '取整偏离超过 1%' :
    worstUnit.times(qa).gt(Math.min(s.maxSingleNotionalUsd, budget)) || va.entry * Number(qa) > budget ? '超过单批额度' :
    t < lead ? '未到入场窗口' : t >= deadline ? '已过开仓截止' :
    rule && Math.max(va.adverseBp, vb.adverseBp) > rule.maxNegFundingBp ? '单期资金费超限' :
    netUsd <= 0 || netBp < (rule?.minNetYieldBp ?? s.alertMinNetYieldBp) ? '净收益未达标' :
    rewardRisk < (s.minRewardRisk ?? 1) ? '盈亏比未达标' : null);
  return { a: va, b: vb, navQtyRatio, indexQtyRatio, target, ratio, lead, deadline, exitAt, grossUsd, fundingUsd, feeUsd, reserveUsd,
    frictionUsd, netUsd, netBp, lossUsd, rewardRisk, blocked, expiresAt: Math.min(va.expiresAt, vb.expiresAt, deadline) };
}
export type RoutePrice = ReturnType<typeof priceRoute>;
