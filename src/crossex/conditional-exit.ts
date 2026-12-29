import { makerBase } from './client.ts';
import { EXIT_DAY, supportsExit } from './exit-conditions.ts';
import { readFundingHistory, verifiedCurrentHoldings, type FundingHistory } from './funding-history.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import type { Market } from './market.ts';
import { accountPosFor, fxRateForCoin, ownedQtyFor, pairKey, quoteCoinOf, resolvePair } from './pair.ts';
import { D, walkBook } from './pair-pricing.ts';
import { pepeHedge } from './pepe.ts';
import { holdingIncome } from './portfolio-income.ts';
import type { Pricing } from './pricing.ts';
import type { Account, CrossExClient, Job, PairConfig } from './types.ts';

function requireExclusive(s: Ledger, pair: PairConfig, account: Account) {
  if (s.adl?.arm || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending') throw conflict('条件退出与 ADL 保护冲突，请先核实并手动处理 ADL');
  if (s.rebalance?.config.enabled || s.rebalance?.pending || s.leverage) throw conflict('条件退出前请先停用自动调仓并核清调仓与杠杆变更');
  const a = quoteCoinOf(pair.legA.symbol), b = quoteCoinOf(pair.legB.symbol);
  if (!a || !b || (a !== b && (!fxRateForCoin(a, account.assetPrices) || !fxRateForCoin(b, account.assetPrices)))) {
    throw conflict('跨币条件退出缺少有效汇率，请核对后重新预览');
  }
  if (!s.activePair || pairKey(s.activePair) !== pairKey(pair) || s.dividendPosition || s.job?.plan.dividendMandate ||
      !supportsExit(pair) || !account.positionVersion || account.uid !== s.binding?.uid ||
      [pair.legA, pair.legB].some(({symbol}) => account.peerPositionsBySymbol?.[symbol] || s.sharedSymbols?.includes(symbol))) {
    throw conflict('条件退出需要当前组合独占、身份完整且已核实的双腿持仓');
  }
}

function legIdentity(account: Account, symbol: string) {
  const row = makerBase(account)?.positionsBySymbol[symbol];
  return row?.[0] && row[1] ? digest(JSON.stringify([symbol, row[0], row[1]])) : undefined;
}

// A manual reduction is a new confirmation. It can only address the remaining original positions.
export function requireExitBalance(s: Ledger, pair: PairConfig, account: Account) {
  const job = s.job, grant = job?.conditionalExit;
  if (!job?.plan.exit && !grant) return;
  requireExclusive(s, pair, account);
  if (!job?.plan.exit || job.plan.action !== 'close' || !grant || grant.binding !== s.bindingVersion ||
      grant.pair !== pairKey(pair) || [pair.legA, pair.legB].some(({ symbol }, index) => {
        if (new D(accountPosFor(account, symbol)).isZero()) return false;
        const saved = grant.legIdentities?.[index];
        return !saved || saved !== legIdentity(account, symbol);
      })) {
    throw conflict('条件退出剩余腿身份或归属已变化，请人工核对');
  }
}

export function requireExitOwnership(book: Book, scope: string, pair: PairConfig, account: Account) {
  requireExclusive(book.state, pair, account);
  if (!verifiedCurrentHoldings({ ledger: book.state, scope, pair, account, executions: book.recentExecutions(10_000).groups })) {
    throw conflict('无法核实本轮双腿持仓起点与原单归属，不能授权条件退出');
  }
  const a = legIdentity(account, pair.legA.symbol), b = legIdentity(account, pair.legB.symbol);
  if (!a || !b) throw conflict('条件退出需要当前组合独占、身份完整且已核实的双腿持仓');
  return [a, b] as const;
}

// 等待授权和触发后的实际执行窗口分开。只有等待阶段可超过 24 小时。
export function requireExitWindow(s: Ledger, now: number, account?: Account, sending = false) {
  const job = s.job!, { conditionalExit: grant, plan } = job;
  const pair = resolvePair(plan);
  if (!plan.exit || plan.action !== 'close' || !grant || job.stopRequested || job.status !== 'running' ||
      job.autoResume || job.singleCloseRepriceUntil !== undefined || plan.dividendMandate || plan.korea ||
      ![1, 3, 7].includes(plan.exit.days) || !Number.isSafeInteger(grant.until) || grant.binding !== s.bindingVersion ||
      grant.pair !== pairKey(pair) || now < job.createdAt || now < job.updatedAt ||
      grant.until > job.createdAt + plan.exit.days * EXIT_DAY || now >= grant.until ||
      (grant.trigger ? !Number.isSafeInteger(grant.trigger.at) || grant.trigger.at > now || grant.trigger.at < job.createdAt ||
        job.validUntil !== Math.min(grant.until, grant.trigger.at + EXIT_DAY)
        : sending || job.validUntil !== grant.until || job.done !== '0' || job.batches !== 0) || now >= job.validUntil) {
    throw conflict('条件退出授权已到期或失效，请停止后重新预览');
  }
  if (!account) return;
  requireExclusive(s, pair, account);
  const a = new D(ownedQtyFor(s, pair.legA.symbol)).abs(), b = new D(ownedQtyFor(s, pair.legB.symbol)).abs();
  if (account.positionVersion !== grant.positionVersion || !a.plus(job.done).eq(grant.baseA) ||
      b.gt(grant.baseB) || (job.done === '0' && !b.eq(grant.baseB))) {
    throw conflict('条件退出绑定的持仓身份或数量已变化，请重新预览');
  }
}

// 首腿全平时全户摘要必然改变。仅对仍非零的持仓按原编号和创建时刻逐腿核对。
export function requireRemainingIdentity(s: Ledger, pair: PairConfig, before: Account, after: Account) {
  const original = makerBase(before)?.positionsBySymbol, current = makerBase(after)?.positionsBySymbol;
  for (const { symbol } of [pair.legA, pair.legB]) {
    if (new D(accountPosFor(after, symbol)).isZero()) continue;
    const a = original?.[symbol], b = current?.[symbol];
    if (!a || !b || a[0] !== b[0] || a[1] !== b[1] || s.sharedSymbols?.includes(symbol) || after.peerPositionsBySymbol?.[symbol]) {
      throw conflict('条件退出剩余腿身份或归属已变化，请人工核对');
    }
  }
}

function depth(pair: PairConfig, market: Market, account: Account, qtyA: string, qtyB: string) {
  const sizes = pepeHedge(pair);
  function quote(sideA: boolean) {
    const leg = sideA ? pair.legA : pair.legB, q = sideA ? market.gate : market.short;
    const qty = new D(sideA ? qtyA : qtyB).abs();
    const fx = fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices);
    if (!fx || !qty.gt(0)) return;
    const fill = walkBook(leg.side === 'LONG' ? q.bids : q.asks, qty);
    if (!fill?.value.gt(0)) return;
    const usd = fill.value.times(fx);
    return { value: fill.value.toFixed(), usd, unit: usd.div(qty).div(sizes ? sideA ? sizes.a : sizes.b : 1) };
  }
  const a = quote(true), b = quote(false);
  if (a && b) return { a, b };
}

function lastSettlement(market: Market, now: number) {
  const {gate: a, short: b} = market;
  if (!a.intervalHours || !Number.isInteger(a.intervalHours) || a.intervalHours < 1 || a.intervalHours > 24 ||
      a.intervalHours !== b.intervalHours || a.nextFunding !== b.nextFunding || !a.nextFunding ||
      !Number.isSafeInteger(a.nextFunding) || a.nextFunding <= now ||
      [a, b].some(q => !q.fundingAt || !Number.isSafeInteger(q.fundingAt) || q.fundingAt > now + 1000 ||
        now - q.fundingAt >= 120_000 || (q.intervalUntil !== undefined && q.intervalUntil <= now))) return;
  const step = a.intervalHours * 3_600_000;
  const at = a.nextFunding - step;
  if (at <= now && at % 3_600_000 === 0) return { at, step };
}

export function negativeFunding(history: FundingHistory, market: Market, account: Account, pair: PairConfig,
  count: number, now: number) {
  const last = lastSettlement(market, now);
  if (!last || !history.complete || history.unassigned || history.unmapped || history.key !== pairKey(pair) ||
      history.to > now || history.to < last.at || history.periods.length < count) return;
  for (let i = 0; i < count; i++) {
    const period = history.periods[i]!;
    if (!period.settlement || !period.verified || period.at !== last.at - i * last.step ||
        period.recordedAt < period.at || period.recordedAt > history.to) return;
    let net = new D(0);
    for (const [leg, values] of [[pair.legA, period.a], [pair.legB, period.b]] as const) {
      const coin = quoteCoinOf(leg.symbol), fx = fxRateForCoin(coin, account.assetPrices);
      if (!coin || !fx || Object.keys(values).length !== 1 || !Object.hasOwn(values, coin)) return;
      net = net.plus(new D(values[coin]).times(fx));
    }
    if (!net.lt(0)) return false;
  }
  return true;
}

// 只在首批前求值。其他条件独立判断，任何一个证据充分就锁存。已触发后仍逐批核实持仓和执行保护。
export async function evaluateExit(book: Book, scope: string, account: Account, market: Market, pricing: Pricing,
  api: CrossExClient, now: () => number, check: () => void) {
  const ledger = book.state, job = ledger.job!, grant = job.conditionalExit!;
  const pair = resolvePair(job.plan), rules = job.plan.exit!;
  const messages: string[] = [];
  if (rules.closeSpreadBps !== undefined) {
    const fill = pricing.nextB && depth(pair, market, account, pricing.next, pricing.nextB);
    if (fill) {
      const [sell, buy] = pair.legA.side === 'LONG' ? [fill.a.unit, fill.b.unit] : [fill.b.unit, fill.a.unit];
      const spread = sell.minus(buy).times(10000).div(buy);
      const label = '首批可成交平仓价差 ' + spread.toFixed(4) + ' bp';
      if (spread.gte(rules.closeSpreadBps)) return { reason: label };
      messages.push(label);
    } else messages.push('平仓深度或汇率待核');
  }
  const ownedA = ownedQtyFor(ledger, pair.legA.symbol), ownedB = ownedQtyFor(ledger, pair.legB.symbol);
  if (rules.netProfitUsd !== undefined) {
    const fill = depth(pair, market, account, ownedA, ownedB);
    const income = fill && holdingIncome({ key: grant.pair, pair, ownedA, ownedB, job,
      pending: ledger.inBatch || !!job.pending || !!job.ioc, pendingLeverage: !!ledger.leverage, residual: false },
    ledger, scope, account, book.recentExecutions(10_000).groups, makerBase(account)?.positionsBySymbol,
    { [pair.legA.symbol]: fill.a.value, [pair.legB.symbol]: fill.b.value });
    if (fill && income?.cycle) {
      const fees = fill.a.usd.plus(fill.b.usd).times(job.plan.feeBps).div(10000);
      const net = new D(income.cycle.grossUsd).minus(income.cycle.feesUsd).plus(income.fundingUsd).minus(fees);
      const label = '整组估算净收益 ' + net.toFixed(4) + ' USD';
      if (net.gte(rules.netProfitUsd)) return { reason: label };
      messages.push(label);
    } else messages.push('本轮损益、费用或整组平仓深度待核');
  }
  let fundingCheckAt = grant.fundingCheckAt;
  if (rules.negativePeriods !== undefined) {
    const to = now(), last = lastSettlement(market, to);
    let negative: boolean | undefined;
    if (last && (!fundingCheckAt || to >= fundingCheckAt)) {
      fundingCheckAt = to + 60_000;
      const from = last.at - last.step * (rules.negativePeriods - 1);
      const identities = makerBase(account)?.positionsBySymbol;
      if (identities && [pair.legA, pair.legB].every(l => Number(identities[l.symbol]?.[1]) <= from)) {
        try {
          const history = await readFundingHistory({ ledger, pair, scope, account, api, currentSettlementsOnly: true,
            executions: book.recentExecutions(10_000).groups, from, to, observedAt: to, check });
          check();
          negative = negativeFunding(history, market, account, pair, rules.negativePeriods, now());
          if (negative) return { reason: '双腿已结算净资金费连续 ' + rules.negativePeriods + ' 期为负',
            history, fundingCheckAt };
        } catch { /* 限频、空答、归属不明均不触发 */ }
      }
    }
    messages.push(negative === false ? '净资金费未连续为负' : '等待完整双腿结算周期');
  }
  return { message: '等待条件退出 · ' + messages.join(' · '), fundingCheckAt };
}
