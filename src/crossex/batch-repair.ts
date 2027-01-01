import type Decimal from '../vendor/decimal.mjs';
import { batchBelongsTo, repairExposure } from './batch-rules.ts';
import { verifyBatchPositions } from './batch-positions.ts';
import { hasRepairBudget, MAX_GENERIC_REPAIR_SLICES, MAX_ROUTER_FAILURES } from './batch-budget.ts';
import { pepeHedge, pepeOpeningIssue } from './pepe.ts';
import { validAsterQuote } from './aster-rules.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from './limit-orders.ts';
import { randomBytes } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { executionRead, type Quote, type Market } from './market.ts';
import { quoteErrors, riskHeld } from './pricing.ts';
import { firstOrderDisputed, hasPrivateRead } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, requireJobWindow, requireOwned, requireTradingPair } from './guards.ts';
import { conflict } from './ledger.ts';
import {
  accountLevFor, accountMaxLevFor, accountRisksFor, canAutoResume, closeOrderSide, fxRateForCoin, intentSymbol,
  pairModeIssue, isLegacyExecution, openOrderSide, ownedQtyFor, ownedSymbolMap, quoteCoinOf, resolvePair,
} from './pair.ts';
import { computeLegBTargetQty, pickTierForNotional, requiredMarginForGenericLeg } from './pair-pricing.ts';
import { isGenericHedgeText, isMakerMode } from './order-identity.ts';
import type { Account, CrossExClient, Intent, Order } from './types.ts';
import { down, up, pepeSecondLimit, fillableWithinLimit } from './batch-limits.ts';
import { submitAndWait, watchPendingOrder } from './batch-orders.ts';
import { readAccountAfterGenericSettled } from './batch-settlement.ts';

export class RepairDepthError extends ContractError {
  readonly depth: import('./types.ts').RepairDepth;
  constructor(depth: import('./types.ts').RepairDepth) {
    super(409, 'precondition_failed', '自动修复保护价内深度不足');
    this.depth = depth;
  }
}

type Repair = NonNullable<ReturnType<typeof selectRepair>>;
type RepairQuote = NonNullable<ReturnType<typeof priceRepair>>;
type OrderRisk = { expires: number; reserve?: number; singleMargin?: string };

function selectRepair(runtime: Runtime, reduce: boolean, maxReductions: number) {
  const { book } = runtime;
  const s = book.state, job = s.job, batch = job?.genericRepair, first = batch?.first;
  if (job?.autoResume?.generic !== true || !batch || !first?.terminal || !s.activePair || !s.binding ||
      job.stopRequested || job.conditionalExit || isLegacyExecution(job.plan) || runtime.stopping() ||
      !canAutoResume(job.plan) || !batchBelongsTo(s, job, batch) || s.inBatch ||
      job.pending || job.ioc || job.pendingHedge || job.hedgeCheck || s.rebalance?.pending || s.dividendPosition ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict ||
      s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending') return;
  const { plan } = job, pair = resolvePair(plan);
  if (firstOrderDisputed(book, first)) return;
  requireTradingPair(pair);
  if (pairModeIssue(pair, plan.mode, plan.makerLeg)) return;
  const exposure = repairExposure(s, job, batch, first, pair);
  if (!exposure) return;
  const { opening, aFirst, lead, other, filled, remaining, hedged, maxOther, target } = exposure;
  const { legA } = pair;
  const rollback = opening && (reduce || !remaining.eq(filled));
  const add = opening && !rollback;
  const rejects = batch.routerRejects;
  if (!rollback && (rejects?.length ?? 0) >= MAX_ROUTER_FAILURES) return;
  if (add && pepeOpeningIssue(pair)) return;
  if (!hasRepairBudget(batch, opening, add, maxReductions)) return;
  if (!target?.gt(0) && !(rollback && hedged.isZero())) {
    if (add && hedged.isZero()) throw conflict('未取得部分成交的对冲数量');
    return;
  }
  // 数量配比统一在 B 腿单位内相减，循环小数仅用于显示，不能用除法后的反算等式决定能否只减。
  const gapB = pair.ratioMode !== 'qty' ? undefined
    : aFirst ? remaining.times(pair.ratio).minus(hedged) : remaining.minus(hedged.times(pair.ratio));
  const rollbackGap = () => gapB ? (aFirst ? gapB.div(pair.ratio) : gapB)
    : hedged.isZero() ? remaining : remaining.minus(filled.times(hedged).div(target!));
  const gap = rollback ? rollbackGap() : target!.minus(hedged);
  const leg = rollback ? lead : other;
  if (!gap.gt(0) || (!add && gap.gt(new D(ownedQtyFor(s, leg.symbol)).abs())) ||
      (!rollback && leg.symbol === legA.symbol && new D(job.done).plus(gap).gt(plan.qty)) ||
      (rollback && !gapB && !hedged.isZero() && !remaining.minus(gap).times(target!).eq(filled.times(hedged)))) return;
  if (add && (target!.gt(maxOther) || s.leverage)) throw conflict('自动补齐超出原批次或杠杆待核对');
  const side = add ? openOrderSide(leg.side) : closeOrderSide(leg.side);
  let rejected: Order | undefined;
  if (!rollback && batch.shrinkNext) {
    const prev = rejects?.at(-1);
    // Read by the full original text, job, scope and binding, not lastOrders.
    // A repair has to leave room for a final legal order under both limits.
    if (!prev || !batch.target || target!.gt(maxOther) || s.leverage ||
        (!target!.eq(batch.target) && (opening || !gapB || !hedged.isZero() || prev.qty !== batch.target)) ||
        !hedged.eq(prev.hedged) || (batch.slices ?? 0) + 1 >= MAX_GENERIC_REPAIR_SLICES ||
        (!opening && batch.reductions + 1 >= maxReductions)) return;
    rejected = book.currentMakerExecution('text', prev.text);
    if (!rejected || rejected.id !== prev.id || rejected.text !== prev.text || !isGenericHedgeText(prev.text, batch.batch) ||
        rejected.status !== 'FAIL' || !rejected.terminal ||
        rejected.filled !== '0' || rejected.average !== null || rejected.qty !== prev.qty || gap.lt(prev.qty) ||
        rejected.side !== side || rejected.venue !== leg.venue || intentSymbol(rejected) !== leg.symbol ||
        rejected.reduceOnly !== !add || (rejected.orderType ?? 'LIMIT') !== 'LIMIT' ||
        (rejected.tif ?? 'FOK') !== (prev.text.startsWith('cx-i-') ? 'IOC' : 'FOK')) return;
  }
  return { s, job, batch, first, pair, plan, aFirst, lead, other, filled, target, rollback, add, rollbackGap, gap, gapB, leg, side, rejected };
}

function priceRepair(now: () => number, repair: Repair, quotes: Market) {
  const { leg, pair, side, add, gap, aFirst, lead, rollbackGap, plan, rollback, first, rejected } = repair;
  const { legA } = pair;
  const q = leg.symbol === legA.symbol ? quotes.gate : quotes.short;
  if (q.symbol !== leg.symbol || q.venue !== leg.venue) return;
  const buy = side === 'BUY';
  const rule = q.rule;
  if (!rule || q.halted || quoteErrors(q, now(), add).length ||
      !new D(q.ask!).gt(q.bid!) || !new D(q.bid!).gt(0) || !new D(q.mark!).gt(0)) {
    throw conflict('自动修复的合约、行情或数量规则不符');
  }
  const leadQuote = aFirst ? quotes.gate : quotes.short;
  // 只减只取缺口内的整步。原目标及 gap 保留尾量，结算后仍须按两腿实际累计量复核。
  const reduceSize = (size: Decimal, step: string, onA: boolean) => {
    if (!repair.gapB) return size;
    const stepB = onA ? new D(step).times(pair.ratio) : new D(step);
    const steps = repair.gapB.divToInt(stepB);
    if (steps.times(stepB).gt(repair.gapB)) throw conflict('自动修复的合约、行情或数量规则不符');
    return steps.times(step);
  };
  const tradable = add ? gap : reduceSize(gap, rule.step, leg.symbol === legA.symbol);
  // 首轮对冲可落盘取整目标。仅允许已核零原号的数量也等于当前整步缺口，缩量后保留精确目标。
  if (rejected && !repair.target!.eq(repair.batch.target!) && !tradable.eq(repair.batch.target!)) return;
  if (tradable.gt(gap) || tradable.gt(rule.maxLimit)) throw conflict('自动修复的合约、行情或数量规则不符');
  const untradeable = (size: Decimal, spec: typeof rule) => !size.gt(0) || size.lt(spec.min) || !size.mod(spec.step).isZero();
  const belowMinimum = (reason: string): never => {
    if (!add) throw new ContractError(409, 'repair_dust', '只减零头 ' + gap.toFixed() + ' 不满足合约最小量或步长');
    const back = rollbackGap();
    if (leadQuote.venue === lead.venue && leadQuote.symbol === lead.symbol && leadQuote.rule &&
        !leadQuote.halted && !quoteErrors(leadQuote, now(), false).length && back.gt(0) &&
        untradeable(reduceSize(back, leadQuote.rule.step, aFirst), leadQuote.rule)) {
      throw new ContractError(409, 'repair_dust', reason + '，只减零头 ' + back.toFixed() + ' 也不满足合约最小量或步长');
    }
    throw conflict(reason);
  };
  if (untradeable(tradable, rule)) belowMinimum('自动修复的数量规则不符（最小量或步长）');
  const slip = new D(plan.slippageBps).div(10_000);
  let limit = buy ? down(new D(q.ask!).times(slip.plus(1)), rule.tick)
    : up(new D(q.bid!).times(new D(1).minus(slip)), rule.tick);
  const sizes = pepeHedge(pair);
  // 与首轮一致，Maker/RPI 成交后按新盘和滑点减险。双 FOK 保留首腿成交锚价。
  if (sizes && !rollback && !isMakerMode(plan.mode)) {
    limit = pepeSecondLimit(sizes, aFirst, first, buy, plan.spreadBps, rule.tick, limit);
  }
  limit = inwardPrice(q, limit, buy);
  const qty = rejected ? down(new D(rejected.qty).div(2), rule.step) : tradable;
  if (rejected) {
    const minPx = D.min(limit, buy ? q.ask! : q.bid!);
    if (!qty.gt(0) || !qty.lt(rejected.qty) || [qty, tradable.minus(qty)].some(size =>
      size.lt(rule.min) || size.gt(rule.maxLimit) || !size.mod(rule.step).isZero() ||
      (add && rule.minNotional !== null && size.times(minPx).lt(rule.minNotional)) ||
      limitOrderIssue(q, size.toFixed(), limit.toFixed(), !add, side))) return;
  }
  return { q, rule, buy, leadQuote, limit, qty, belowMinimum };
}

// 补齐只计新增量，已成交首腿和已对冲量仍按完整持仓重验档位。
function checkRepairRisk(
  runtime: Runtime, repair: Repair, quotes: Market, account: Account, price: RepairQuote,
): OrderRisk {
  const { now } = runtime;
  const { s, add, pair: { legA, legB }, pair, lead, other, leg, plan, aFirst, first, filled, target, side } = repair;
  const { q, rule, buy, leadQuote, limit, qty, belowMinimum } = price;
  let expires = account.at + 6000;
  let reserve: number | undefined;
  let singleMargin: string | undefined;
  if (!add) return { expires };
  // Current holdings already include the first fill and any partial hedge.
  // Verify the original ratio, but price only the missing increment.
  if ((lead.venue === 'HYPERLIQUID' && !mainHyperliquidQuote(leadQuote)) ||
      (lead.venue === 'ASTER' && !validAsterQuote(leadQuote)) ||
      account.openBlocked || quotes.gate.symbol !== legA.symbol || quotes.short.symbol !== legB.symbol ||
      quotes.gate.venue !== legA.venue || quotes.short.venue !== legB.venue ||
      !leadQuote.rule || leadQuote.halted || quoteErrors(leadQuote, now(), false).length ||
      !new D(leadQuote.mark!).gt(0) || !new D(leadQuote.ask!).gt(leadQuote.bid!) || !new D(leadQuote.bid!).gt(0) ||
      Math.abs(quotes.gate.at - quotes.short.at) > 2000 ||
      (plan.mode === 'rpi' && leadQuote.rule.supportRpi !== true) ||
      !new D(accountLevFor(account, legA.symbol) ?? '0').eq(plan.legALeverage ?? plan.gateLeverage) ||
      !new D(accountLevFor(account, legB.symbol) ?? '0').eq(plan.legBLeverage ?? plan.shortLeverage)) {
    throw conflict('自动补齐时账户、合约、行情或杠杆已变化');
  }
  const leadCoin = quoteCoinOf(lead.symbol), coin = quoteCoinOf(other.symbol);
  const leadFx = fxRateForCoin(leadCoin, account.assetPrices), fx = fxRateForCoin(coin, account.assetPrices);
  const missingCoin = (c: string | null) => c && c !== 'USDT' && account.assetCoins?.length && !account.assetCoins.includes(c);
  if (!leadFx || !fx || (rule.supportCross === false && missingCoin(coin)) ||
      (leadQuote.rule.supportCross === false && missingCoin(leadCoin))) {
    throw conflict('自动补齐缺少计价币汇率或保证金币种');
  }
  const leadHeld = riskHeld(account, lead.symbol, new D(ownedQtyFor(s, lead.symbol)).abs());
  const leadMax = accountMaxLevFor(account, lead.symbol);
  const leadTier = pickTierForNotional(accountRisksFor(account, lead.symbol) ?? leadQuote.rule.tiers,
    leadHeld.times(leadQuote.mark!).times(leadFx));
  const leadLeverage = new D(accountLevFor(account, lead.symbol)!);
  if (!leadTier || leadMax === null || !leadLeverage.gt(0) ||
      leadLeverage.gt(D.min(leadTier.maxLeverage, leadMax ?? Infinity))) {
    throw conflict('自动补齐时首腿持仓杠杆超限');
  }
  const wholeA = aFirst ? filled : target!, wholeB = aFirst ? target! : filled;
  if (rule.minNotional !== null && qty.times(D.min(limit, buy ? q.ask! : q.bid!)).lt(rule.minNotional)) {
    belowMinimum('自动补齐数量低于最小名义额');
  }
  const expected = computeLegBTargetQty(pair, wholeA, new D(quotes.gate.mark!), new D(quotes.short.mark!),
    new D(aFirst ? leadFx : fx), new D(aFirst ? fx : leadFx), quotes.short.rule!.step);
  if (!wholeA.mod(quotes.gate.rule!.step).isZero() || !expected.eq(wholeB)) {
    throw conflict('自动补齐时原批次配比已变化');
  }
  const held = riskHeld(account, leg.symbol, new D(ownedQtyFor(s, leg.symbol)).abs());
  const leverage = new D(accountLevFor(account, leg.symbol)!);
  const maxLev = held.gt(0) ? accountMaxLevFor(account, leg.symbol) : undefined;
  const tiers = accountRisksFor(account, leg.symbol) ?? rule.tiers;
  const markUsd = new D(q.mark!).times(fx);
  const increment = qty.times(D.max(limit, q.mark!, q.bid!)).times(fx);
  const baseTier = pickTierForNotional(tiers, held.plus(qty).times(markUsd));
  const worstTier = pickTierForNotional(tiers, held.times(markUsd).plus(increment));
  if (!baseTier || !worstTier || maxLev === null || !leverage.gt(0) ||
      leverage.gt(D.min(baseTier.maxLeverage, worstTier.maxLeverage, maxLev ?? Infinity))) {
    throw conflict('自动补齐超出持仓或风险档位杠杆上限');
  }
  if (q.capacity !== null && increment.gt(q.capacity)) throw conflict('自动补齐剩余开仓容量不足');
  reserve = Number(increment.toFixed(2, D.ROUND_UP));
  if (!runtime.checkL205BeforeOpen || !Number.isFinite(reserve) || reserve <= 0) throw conflict('自动补齐额度无法核实');
  const needed = requiredMarginForGenericLeg({
    side, shares: qty, markUsd, limitUsd: limit.times(fx), held, leverage, tiers, feeBps: plan.feeBps,
  });
  if (!needed) throw conflict('自动补齐无法核实保证金档位');
  singleMargin = needed.toFixed();
  if (new D(account.available).lt(singleMargin)) throw conflict('自动补齐可用保证金不足');
  expires = Math.min(expires, q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, q.capacityAt + 6000,
    leadQuote.at + 6000, leadQuote.ruleAt + 30_000, leadQuote.markAt + 12_000);
  runtime.priceRisk?.({
    errors: [], waitForSpread: false, expiresAt: expires, batches: 1, step: rule.step,
    next: aFirst ? '0' : qty.toFixed(), nextB: aFirst ? qty.toFixed() : '0',
    gateLimit: aFirst ? first.price : limit.toFixed(), shortLimit: aFirst ? limit.toFixed() : first.price,
    requiredMargin: singleMargin, shortEstimate: null, worstBps: null, open: null, close: null,
    gate: null, short: null, orderIM: null, positionIM: null, positionMM: null,
    roundTripFee: null, roundTripPnl: null, dividendPnl: '0',
  }, quotes, account);
  return { expires, reserve, singleMargin };
}

function repairIntent(repair: Repair, price: RepairQuote) {
  const { leg, add, side, rollback, batch } = repair;
  const { q, rule, buy, limit, qty } = price;
  const fillable = down(fillableWithinLimit(buy ? q.asks : q.bids, limit, buy), rule.step);
  const minFill = add && rule.minNotional !== null
    ? D.max(rule.min, new D(rule.minNotional).div(D.min(limit, buy ? q.ask! : q.bid!)))
    : new D(rule.min);
  if (!limit.gt(0) || !fillable.gt(0) || fillable.lt(D.min(qty, minFill))) {
    throw new RepairDepthError({
      symbol: leg.symbol, side, bookAt: q.at, best: buy ? q.ask! : q.bid!, limit: limit.toFixed(),
      requested: qty.toFixed(), fillable: fillable.toFixed(), minimum: D.min(qty, up(minFill, rule.step)).toFixed(),
    });
  }
  const issue = limitOrderIssue(q, qty.toFixed(), limit.toFixed(), !add, side);
  if (issue) throw conflict(issue);
  // 全场所残腿修复统一发限价 IOC：允许保护价内部分成交并按原批次剩余量续补（有独立分片上限 MAX_GENERIC_REPAIR_SLICES）。
  const intent: Intent = {
    venue: leg.venue, symbol: leg.symbol, side, qty: qty.toFixed(), price: limit.toFixed(), reduceOnly: !add, fillTick: rule.tick,
    orderType: 'LIMIT', tif: 'IOC',
    text: (rollback ? 'cx-br-' : 'cx-i-') + batch.batch + '-' + randomBytes(8).toString('hex'),
  };
  return intent;
}

function repairGuard(
  runtime: Runtime, authorize: () => void, repair: Repair, api: CrossExClient,
  intent: Intent, account: Account, quotes: Market, q: Quote, expires: number,
) {
  const { book, now, market } = runtime;
  const { batch, job, rejected, add } = repair;
  return () => {
    authorize();
    const cur = book.state;
    if (cur.job?.genericRepair?.batch !== batch.batch || cur.job.id !== job.id || cur.bindingVersion !== batch.binding ||
        cur.job.validUntil !== batch.until || cur.job.autoResume?.until !== batch.until || cur.job.autoResume.generic !== true ||
        hasPrivateRead(book) || cur.pendingId || cur.pendingPositive || cur.pendingConflict || cur.pendingIdentityConflict ||
        cur.job.genericRepair.first?.text !== repair.first.text || cur.job.genericRepair.first.id !== repair.first.id ||
        cur.job.genericRepair.hedged !== batch.hedged || cur.job.genericRepair.reduced !== batch.reduced ||
        cur.job.genericRepair.slices !== batch.slices ||
        (rejected && (cur.leverage || cur.job.genericRepair.target !== (cur.job.pending ? repair.target!.toFixed() : batch.target) ||
          cur.job.genericRepair.routerRejects?.at(-1)?.text !== rejected.text)) ||
        (cur.job.pending && cur.job.pending.text !== intent.text) || cur.job.ioc || cur.rebalance?.pending ||
        now() >= expires || (api.readBackoff?.() ?? 0) > 0 || quoteErrors(q, now(), add).length ||
        (add ? [quotes.gate, quotes.short] : [q]).some(v => market.isBookCurrent?.(v) === false || market.isMarkCurrent?.(v) === false)) {
      throw conflict('单腿修复条件已变化');
    }
    requireJobWindow(cur.job, now());
    verifyBatchPositions(runtime, account, 'repair');
    requireOwned(cur, account, now());
  };
}

/**
 * Only a batch whose first order reached a verified terminal state can be
 * repaired. A fresh account is a veto, never the source of a fill quantity.
 * Return undefined when the batch cannot be attributed, so the caller hands
 * it off instead of exhausting retries on a permanent ambiguity.
 */
export async function repairGenericResidual(runtime: Runtime, authorize: () => void, reduce: boolean, maxReductions: number) {
  const { book, client, market, now } = runtime;
  const repair = selectRepair(runtime, reduce, maxReductions);
  if (!repair) return;
  const { s, job, plan, pair, add, rollback, target, gap } = repair;
  const api = client(), revision = book.revision;
  if (hasPrivateRead(book)) await runtime.reads.settleJob(job.id, authorize);
  authorize();
  // 自动修复没有首轮的持续私流监测，账户必须在本次取价后采样。
  const quotes = await (market.readPair ? market.readPair(pair, true, false, executionRead(plan, !add)) : market.read(plan.short, true));
  const account = await api.account();
  authorize();
  if (book.revision !== revision) throw conflict('自动修复期间账本已变化');
  verifyBatchPositions(runtime, account, 'repair');
  requireOwned(s, account, now());
  const price = priceRepair(now, repair, quotes);
  if (!price) return;
  const { expires, reserve, singleMargin } = checkRepairRisk(runtime, repair, quotes, account, price);
  const intent = repairIntent(repair, price);
  const { q } = price;
  const release = add ? runtime.checkL205BeforeOpen!(plan, reserve!, true, singleMargin, 'hedge') : undefined;
  try {
    const stream = watchPendingOrder(runtime, job.id, intent.text);
    const guard = repairGuard(runtime, authorize, repair, api, intent, account, quotes, q, expires);
    const order = await submitAndWait(runtime, intent, guard, {
      events: stream?.events, secondTarget: rollback ? undefined : target!.toFixed(),
      reduction: !add, hedgeQuote: rollback ? undefined : q }).finally(stream?.detach);
    const after = await readAccountAfterGenericSettled(runtime, api, [{ order, settledAt: now() }],
      ownedSymbolMap(s.owned, s.ownedBySymbol));
    authorize();
    const proof = verifyBatchPositions(runtime, after, 'repair', order);
    requireOwned(book.state, after, now());
    book.update(d => {
      if (proof) d.job!.genericRepair!.positions = proof;
      d.inBatch = false;
    });
    if (!new D(order.filled).gt(0)) throw conflict('自动修复委托未成交，继续复核');
    if (!new D(order.filled).eq(gap)) {
      return rollback ? 'partial_reduced' as const : 'partial_hedged' as const;
    }
    return rollback ? 'reduced' as const : 'hedged' as const;
  } finally {
    if (release && !book.state.job?.pending && !book.state.job?.ioc) release();
  }
}
