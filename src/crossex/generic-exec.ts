// 通用双腿跨所全仓定价与执行模块（覆盖非 legacy KORU 1:1 组合，如 BN KORU 空 + HL/Gate/BN/OKX EWY 多 1:3 及任意 9 所永续）。
// 严格保留资金安全底线：发单前落盘意图、按原号核对、平仓强制 reduceOnly、FX 折算缺失 fail-closed、未知结果禁盲重发。
import { randomBytes, randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import type Decimal from '../vendor/decimal.mjs';
import { isFatalOrderRejection, OrderEvidence, OrderRejected } from './client.ts';
import { rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, matchedPairPositions, requireCurrent, requireOwned, requirePlan } from './guards.ts';
import { conflict, emptyEvidence, type Book, type Ledger } from './ledger.ts';
import type { Market, Quote, Rule, Tier } from './market.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountRisksFor,
  baseCoinOf,
  closeOrderSide,
  formatLegShort,
  fxRateForCoin,
  intentSymbol,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap,
  quoteCoinOf,
  resolveMakerLeg,
  resolvePair,
  resolveRoleSpecs,
  setOwnedSymbol,
  signedFactor,
} from './pair.ts';
import type { Margin, Pricing } from './pricing.ts';
import { computeLegATargetQty, computeLegBTargetQty, computePairPricing, estimatePairBatchUsd, pickTierForNotional, qtyForPairAmount } from './pair-pricing.ts';
export { computeLegATargetQty, computeLegBTargetQty, computePairPricing, estimatePairBatchUsd, pickTierForNotional, qtyForPairAmount };
import { isMakerMode, isMakerTif, MAKER_MODES, MAKER_TTL_MS, type Account, type CrossExClient, type Intent, type Order, type PairConfig, type Plan } from './types.ts';

const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);
const isGenericHedgeText = (text: string) => /^cx-[ih]-/.test(text);
const isGenericFirstText = (text: string) => /^cx-[mrf]-/.test(text);
const MAX_CANCEL_ATTEMPTS = 3;

function isPairCleanlyMatched(s: Ledger, pair: PairConfig, settledOrder?: Order): boolean {
  const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
  if (pair.ratioMode === 'qty') {
    return matchedPairPositions(ownedMap, pair, { allowRatioDrift: false });
  }
  if (!matchedPairPositions(ownedMap, pair, { allowRatioDrift: true })) return false;
  if (new D(ownedMap[pair.legA.symbol] ?? '0').isZero() && new D(ownedMap[pair.legB.symbol] ?? '0').isZero()) {
    return true;
  }
  const ref = settledOrder ?? s.job?.lastOrders[0];
  if (ref) {
    if (isGenericHedgeText(ref.text)) return new D(ref.filled).eq(ref.qty);
    if (isGenericFirstText(ref.text) && new D(ref.filled).gt(0)) return false;
  }
  return true;
}

function applyGenericTerminal(s: Ledger, order: Order, now: number) {
  const job = s.job!;
  const pair = resolvePair(job.plan);
  const sym = intentSymbol(order);
  const filled = new D(order.filled);
  if (filled.gt(0)) {
    const prev = new D(ownedQtyFor(s, sym));
    const delta = order.side === 'BUY' ? filled : filled.neg();
    setOwnedSymbol(s, sym, prev.plus(delta).toFixed());
    if (sym === pair.legA.symbol) {
      job.done = new D(job.done).plus(filled).toFixed();
    }
  }
  if (isGenericHedgeText(order.text)) {
    job.batches += 1;
  }
  job.pending = null;
  Object.assign(s, emptyEvidence());
  s.pendingAt = null;
  job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
  job.updatedAt = now;
}

async function resolvePendingOrder(
  runtime: Runtime,
  client: CrossExClient,
  opts?: { waitMs?: number; cancelNow?: boolean },
): Promise<Order> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const waitMs = opts?.waitMs ?? 0;
  if (waitMs > 0) {
    const deadline = now() + waitMs;
    let cancelAttempts = 0;
    let cancelNextAt = 0;
    let lastCancelAt = 0;
    while (true) {
      const order = await client.lookup(watch.intent, watch.orderId, watch).catch(error => {
        if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
        throw error;
      });
      if (order) {
        rememberEvidence(watch, [order]);
        if (order.terminal) {
          await runtime.reads.settle(watch.intent.text, () => {
            validateReport(book, order);
            book.update(s => applyGenericTerminal(s, order, now()), undefined, order);
          });
          return order;
        }
        validateReport(book, order);
        const shouldStop = Boolean(opts?.cancelNow) || runtime.stopping() || Boolean(book.state.job?.stopRequested) || now() >= deadline;
        if (shouldStop && cancelAttempts < MAX_CANCEL_ATTEMPTS && now() >= cancelNextAt &&
            order.id && runtime.cancelMaker &&
            book.evidence.pendingId === order.id && !book.evidence.pendingIdentityConflict) {
          cancelAttempts++;
          lastCancelAt = now();
          cancelNextAt = lastCancelAt + 1000;
          try {
            await runtime.cancelMaker(watch.intent, order.id);
          } catch (error) {
            if (error instanceof OrderEvidence || error instanceof ContractError || book.evidence.pendingIdentityConflict) {
              cancelAttempts = MAX_CANCEL_ATTEMPTS;
            }
            // 撤单失败或超时不代表未成交，继续按原号有界重试撤单与回查
          }
        }
      }
      if ((lastCancelAt > 0 && now() >= lastCancelAt + 3000) || now() >= deadline + 3000) break;
      await runtime.pause(lastCancelAt > 0 ? 250 : 500);
    }
    throw conflict('委托结果未确认，请按原编号核对，未重发');
  }
  for (let i = 0; i < 3; i++) {
    if (i) await runtime.pause(i * 250);
    const order = await client.lookup(watch.intent, watch.orderId, watch).catch(error => {
      if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
      throw error;
    });
    if (!order) continue;
    rememberEvidence(watch, [order]);
    if (order.terminal) {
      await runtime.reads.settle(watch.intent.text, () => {
        validateReport(book, order);
        book.update(s => applyGenericTerminal(s, order, now()), undefined, order);
      });
      return order;
    }
    validateReport(book, order);
  }
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

async function submitAndWait(
  runtime: Runtime,
  intent: Intent,
  guard: () => void,
  opts?: { waitMs?: number },
): Promise<Order> {
  const { book, now, client } = runtime;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    s.job!.updatedAt = now();
    Object.assign(s, emptyEvidence());
    s.pendingAt = now();
  });
  const watch = watchEvidence(book)!;
  const readApi = client();
  const guarded = () => {
    const cur = book.state.job;
    if (!cur || cur.pending?.text !== intent.text) throw conflict('委托状态已变化，拒绝发单');
    guard();
  };
  try {
    const orderId = await client(guarded).place(intent, watch);
    watch.record([{ orderId }]);
  } catch (error) {
    if (error instanceof OrderRejected) {
      if (!book.evidence.pendingPositive && !book.evidence.orderEvidence) {
        book.update(s => {
          s.job!.pending = null;
          Object.assign(s, emptyEvidence());
          s.pendingAt = null;
          s.job!.updatedAt = now();
        });
      }
      throw error;
    }
    // 结果未知：绝不重发，按原号有界核对
    if (error instanceof OrderEvidence && !error.unrelated) watch.record([{}]);
    return await resolvePendingOrder(runtime, readApi, { waitMs: opts?.waitMs });
  }
  return await resolvePendingOrder(runtime, readApi, { waitMs: opts?.waitMs });
}

/** 通用双腿批次执行（支持双 FOK 及普通 Maker/RPI + IOC）。 */
export async function executePairBatch(runtime: Runtime): Promise<{ retryAfterMs?: number }> {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  if (job.pending || job.ioc) {
    book.update(s => {
      s.inBatch = true;
      s.job!.status = 'review';
      s.job!.message = '存在未决委托，请先核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  }
  const pair = resolvePair(job.plan);
  const { legA, legB } = pair;
  const opening = job.plan.action === 'open';
  const closing = !opening;
  const api = client();
  const readPairMarket = () => market.readPair ? market.readPair(pair, true) : market.read(job.plan.short, true);
  const [freshMarket, account] = await Promise.all([readPairMarket(), api.account()]);
  try {
    requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
  } catch (error) {
    book.update(s => {
      s.inBatch = false;
      s.job!.status = 'paused';
      s.job!.message = error instanceof Error ? error.message : '账户或持仓条件未满足，已暂停';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  }

  const ownedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
  const pricing = computePairPricing(freshMarket, job.plan, account, ownedMap, now(), job.done);
  if (pricing.waitForSpread) {
    book.update(s => {
      s.job!.message = '当前价差未达目标，等待下一轮复查';
      s.job!.nextAt = now() + job.plan.intervalSec * 1000;
      s.job!.updatedAt = now();
    });
    return { retryAfterMs: job.plan.intervalSec * 1000 };
  }
  if (pricing.errors.length || !pricing.gateLimit || !pricing.shortLimit) {
    book.update(s => {
      s.job!.status = 'paused';
      s.job!.message = pricing.errors[0] ?? '报价或账户条件未满足，已暂停';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  }

  // L205 配额检查与预留（仅开仓，含两腿折 USD 总名义额）
  let releaseQuota: (() => void) | void = undefined;
  if (opening && runtime.checkL205BeforeOpen) {
    try {
      const fxAStr = fxRateForCoin(quoteCoinOf(legA.symbol), account.assetPrices);
      const fxBStr = fxRateForCoin(quoteCoinOf(legB.symbol), account.assetPrices);
      const totalEstUsd = estimatePairBatchUsd(pair, pricing.next, freshMarket.gate.mark, freshMarket.short.mark, fxAStr, fxBStr);
      releaseQuota = runtime.checkL205BeforeOpen(job.plan, totalEstUsd, true);
    } catch (error) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = 'paused';
        s.job!.message = error instanceof Error ? error.message : 'L205 配额或隔离检查未通过，已暂停';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }
  }

  const jobId = job.id;
  const batchId = randomUUID();
  const makerMode = isMakerMode(job.plan.mode);
  const makerLeg = resolveMakerLeg(job.plan);
  const { makerSpec: firstLeg, hedgeSpec: secondLeg } = resolveRoleSpecs(pair, makerLeg);
  const firstQty = makerLeg === 'A' ? pricing.next : pricing.nextB!;
  const firstLimit = makerLeg === 'A' ? pricing.gateLimit : pricing.shortLimit;
  const firstSide = opening ? openOrderSide(firstLeg.side) : closeOrderSide(firstLeg.side);
  const secondSide = opening ? openOrderSide(secondLeg.side) : closeOrderSide(secondLeg.side);
  const firstLabel = formatLegShort(firstLeg);
  const secondLabel = formatLegShort(secondLeg);
  const intentFirst: Intent = {
    venue: firstLeg.venue,
    symbol: firstLeg.symbol,
    side: firstSide,
    qty: firstQty,
    price: firstLimit,
    reduceOnly: closing,
    orderType: 'LIMIT',
    tif: makerMode ? MAKER_MODES[job.plan.mode as 'maker' | 'rpi'].tif : 'FOK',
    text: makerMode ? `cx-${job.plan.mode === 'rpi' ? 'r' : 'm'}-${batchId}` : `cx-f-${batchId}`,
  };

  try {
    let orderFirst: Order;
    try {
      orderFirst = await submitAndWait(runtime, intentFirst, () => {
        if (runtime.stopping() || book.state.job?.id !== jobId || book.state.job?.stopRequested) {
          throw conflict('任务已停止或变化，取消发单');
        }
        requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned ?? '0');
      }, makerMode ? { waitMs: MAKER_TTL_MS } : undefined);
    } catch (error) {
      if (error instanceof OrderRejected && !book.state.job?.pending) {
        const halt = isFatalOrderRejection(error.message) || runtime.stopping() || Boolean(book.state.job?.stopRequested);
        book.update(s => {
          s.inBatch = false;
          s.job!.status = halt ? (isFatalOrderRejection(error.message) ? 'paused' : 'stopped') : 'running';
          s.job!.message = error.message;
          s.job!.nextAt = halt ? null : now() + job.plan.intervalSec * 1000;
          s.job!.updatedAt = now();
        });
        return {};
      }
      book.update(s => {
        s.job!.status = 'review';
        s.job!.message = error instanceof Error ? error.message : `${firstLabel} 结果待核对，已停止追加`;
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    const filledFirst = new D(orderFirst.filled);
    if (filledFirst.isZero()) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = runtime.stopping() || s.job!.stopRequested ? 'stopped' : 'running';
        s.job!.message = `${firstLabel} 未成交（${orderFirst.status}），等待下一批`;
        s.job!.nextAt = s.job!.status === 'running' ? now() + job.plan.intervalSec * 1000 : null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    // 首腿/挂单腿已成交 -> 实时读取最新盘口与汇率，严格校验时效、限额与风控后计算对冲腿数量
    const staleAt = (at: number, ref: number, ttl: number) =>
      !Number.isSafeInteger(at) || at <= 0 || at > ref + 1000 || ref >= at + ttl;
    const hedgeMarket = await readPairMarket();
    const hedgeAcc = await api.account();
    const tCheck = now();
    const failHedge = (msg: string) => {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = 'review';
        s.job!.message = msg;
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    };
    try { requireCurrent(hedgeAcc, tCheck); }
    catch { return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲前账户快照已过期，请核对并使用一键平衡`); }
    const qFirstAfter = makerLeg === 'A' ? hedgeMarket.gate : hedgeMarket.short;
    const qSecondAfter = makerLeg === 'A' ? hedgeMarket.short : hedgeMarket.gate;
    const fxFirst = fxRateForCoin(quoteCoinOf(firstLeg.symbol), hedgeAcc.assetPrices);
    const fxSecond = fxRateForCoin(quoteCoinOf(secondLeg.symbol), hedgeAcc.assetPrices);
    const ruleSecond = qSecondAfter.rule;
    const markFirst = qFirstAfter.mark;
    const markSecond = qSecondAfter.mark;
    if (!ruleSecond || !markFirst || !markSecond || !new D(markFirst).gt(0) || !new D(markSecond).gt(0) ||
        !qSecondAfter.bid || !qSecondAfter.ask ||
        staleAt(qFirstAfter.markAt, tCheck, 12_000) ||
        staleAt(qSecondAfter.at, tCheck, 6000) ||
        staleAt(qSecondAfter.ruleAt, tCheck, 30_000) ||
        staleAt(qSecondAfter.markAt, tCheck, 12_000) ||
        (opening && (!fxFirst || !fxSecond || hedgeAcc.openBlocked || qSecondAfter.capacityError || staleAt(qSecondAfter.capacityAt, tCheck, 6000)))) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿行情/规则/容量/风控未满足（${hedgeAcc.openBlocked ?? qSecondAfter.capacityError ?? '数据过期'}），请核对并使用一键平衡`);
    }

    let qtySecond: Decimal;
    if (closing && new D(ownedQtyFor(book.state, firstLeg.symbol)).isZero()) {
      qtySecond = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
    } else if (fxFirst && fxSecond) {
      qtySecond = makerLeg === 'A'
        ? computeLegBTargetQty(pair, filledFirst, new D(orderFirst.average ?? markFirst), new D(markSecond), new D(fxFirst), new D(fxSecond), ruleSecond.step)
        : computeLegATargetQty(pair, filledFirst, new D(markSecond), new D(orderFirst.average ?? markFirst), new D(fxSecond), new D(fxFirst), ruleSecond.step);
    } else {
      const priorFirst = new D(ownedQtyFor(book.state, firstLeg.symbol)).abs().plus(filledFirst);
      const ownedSecond = new D(ownedQtyFor(book.state, secondLeg.symbol)).abs();
      qtySecond = priorFirst.gt(0) ? down(ownedSecond.times(filledFirst.div(priorFirst)), ruleSecond.step) : new D(0);
    }
    if (closing) {
      qtySecond = D.min(qtySecond, new D(ownedQtyFor(book.state, secondLeg.symbol)).abs());
    }
    const slip = new D(job.plan.slippageBps).div(10_000);
    const limitSecond = secondSide === 'BUY'
      ? down(new D(qSecondAfter.ask).times(new D(1).plus(slip)), ruleSecond.tick)
      : up(new D(qSecondAfter.bid).times(new D(1).minus(slip)), ruleSecond.tick);
    const minSecond = opening && ruleSecond.minNotional !== null
      ? D.max(ruleSecond.min, new D(ruleSecond.minNotional).div(limitSecond))
      : new D(ruleSecond.min);
    if (!qtySecond.gt(0) || qtySecond.lt(minSecond) || qtySecond.gt(ruleSecond.maxLimit) || !qtySecond.mod(ruleSecond.step).isZero()) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿目标量 ${qtySecond.toFixed()} 不符合规则（最小 ${minSecond.toFixed()}，上限 ${ruleSecond.maxLimit}，步长 ${ruleSecond.step}），请人工核对`);
    }
    if (opening && fxSecond && qSecondAfter.capacity !== null && qtySecond.times(limitSecond).times(fxSecond).gt(qSecondAfter.capacity)) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿剩余开仓容量不足（${qSecondAfter.capacity}），请人工核对`);
    }
    const levelsSecond = secondSide === 'BUY' ? qSecondAfter.asks : qSecondAfter.bids;
    let remSecond = qtySecond, worstSecond: Decimal | null = null;
    for (const [px, sz] of levelsSecond) {
      const take = D.min(remSecond, sz);
      remSecond = remSecond.minus(take);
      if (remSecond.isZero()) { worstSecond = new D(px); break; }
    }
    if (!worstSecond || (secondSide === 'BUY' ? worstSecond.gt(limitSecond) : worstSecond.lt(limitSecond))) {
      return failHedge(`${firstLabel} 已成交 ${orderFirst.filled} 股，但对冲腿滑点保护 ${limitSecond.toFixed()} 内深度不足，请核对并使用一键平衡`);
    }
    const intentSecond: Intent = {
      venue: secondLeg.venue,
      symbol: secondLeg.symbol,
      side: secondSide,
      qty: qtySecond.toFixed(),
      price: limitSecond.toFixed(),
      reduceOnly: closing,
      orderType: 'LIMIT',
      tif: makerMode ? 'IOC' : 'FOK',
      text: `${makerMode ? 'cx-i-' : 'cx-h-'}${batchId}-${randomBytes(8).toString('hex')}`,
    };

    const orderSecond = await submitAndWait(runtime, intentSecond, () => {
      if (book.state.job?.id !== jobId) throw conflict('任务已变化，拒绝发对冲单');
    });
    const afterAcc = await api.account();
    requireOwned(book.state, afterAcc, now());

    const doneAfter = new D(book.state.job!.done);
    const bothFlatAfterClose = closing
      && new D(ownedQtyFor(book.state, legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, legB.symbol)).isZero();
    const fullyMatched = isPairCleanlyMatched(book.state, pair, orderSecond);
    const hedgeOk = new D(orderSecond.filled).eq(intentSecond.qty) && fullyMatched;
    book.update(s => {
      s.inBatch = false;
      s.job!.updatedAt = now();
      if (!hedgeOk) {
        s.job!.status = 'review';
        s.job!.message = `${firstLabel} 成交 ${orderFirst.filled}，${secondLabel} 成交 ${orderSecond.filled}/${intentSecond.qty}，请核对持仓或用一键对齐`;
        s.job!.nextAt = null;
      } else if (doneAfter.gte(job.plan.qty) || bothFlatAfterClose) {
        s.job!.status = 'completed';
        s.job!.message = doneAfter.gt(job.plan.qty)
          ? `双腿计划已完成并核对一致（主腿实际成交 ${doneAfter.toFixed()} 股）`
          : '双腿计划已完成并核对一致';
        s.job!.nextAt = null;
      } else if (s.job!.stopRequested || runtime.stopping()) {
        s.job!.status = 'stopped';
        s.job!.message = '本批已核清，任务已停止';
        s.job!.nextAt = null;
      } else {
        s.job!.status = 'running';
        s.job!.message = `本批已完成（${firstLabel} ${orderFirst.filled} / ${secondLabel} ${orderSecond.filled}），等待下一批`;
        s.job!.nextAt = now() + job.plan.intervalSec * 1000;
      }
    });
    return { retryAfterMs: job.plan.intervalSec * 1000 };
  } catch (error) {
    book.update(s => {
      if (error instanceof OrderRejected && !s.job?.pending) s.inBatch = false;
      s.job!.status = 'review';
      s.job!.message = error instanceof Error ? error.message : '执行出现异常，请核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return {};
  } finally {
    if (releaseQuota && !book.state.job?.pending && !book.state.job?.ioc) {
      releaseQuota();
    }
  }
}

export async function reconcileGenericPending(runtime: Runtime): Promise<string> {
  const { book, client, now } = runtime;
  const api = client();
  if (book.state.job?.pending) {
    const canAutoCancel = isMakerTif(book.state.job.pending.tif)
      && !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict;
    const order = await resolvePendingOrder(runtime, api, canAutoCancel ? { waitMs: 5000, cancelNow: true } : undefined);
    const acc = await api.account();
    requireOwned(book.state, acc, now());
    const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
    const isMatched = !pair || isPairCleanlyMatched(book.state, pair, order);
    const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
    const bothFlatAfterClose = Boolean(
      book.state.job && pair && book.state.job.plan.action === 'close'
      && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
    );
    const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
    book.update(s => {
      s.inBatch = false;
      s.job!.status = finished ? 'completed' : isMatched ? 'paused' : 'review';
      s.job!.message = finished
        ? `已核清委托 ${order.id}（成交 ${order.filled}），双腿计划已完成`
        : isMatched
          ? `已核清委托 ${order.id}（成交 ${order.filled}），请核对两腿持仓后决定继续或对齐`
          : `已核清委托 ${order.id}（成交 ${order.filled}），当前存在残腿，请对齐或平仓`;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return `已核清 ${order.id}`;
  }
  const acc = await api.account();
  requireOwned(book.state, acc, now());
  const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
  const isMatched = !pair || isPairCleanlyMatched(book.state, pair);
  const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
  const bothFlatAfterClose = Boolean(
    book.state.job && pair && book.state.job.plan.action === 'close'
    && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
    && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
  );
  const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
  book.update(s => {
    s.inBatch = false;
    if (s.job && s.job.status === 'review') {
      s.job.status = finished ? 'completed' : isMatched ? 'paused' : 'review';
      s.job.message = finished
        ? '实仓与账本一致，双腿计划已完成'
        : isMatched ? '实仓与账本一致，已解除待核状态' : '实仓与账本一致，但存在残腿，请对齐或平仓';
      s.job.nextAt = null;
      s.job.updatedAt = now();
    }
  });
  return isMatched ? '实仓与账本一致' : '实仓与账本一致（存在残腿）';
}

export function describeLegSign(side: 'LONG' | 'SHORT'): 1 | -1 {
  return signedFactor(side);
}
export type { Book };
