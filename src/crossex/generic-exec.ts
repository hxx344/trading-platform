// 通用双腿跨所全仓定价与执行模块（覆盖非 legacy KORU 1:1 组合，如 BN KORU 空 + HL/Gate/BN/OKX EWY 多 1:3 及任意 9 所永续）。
// 严格保留资金安全底线：发单前落盘意图、按原号核对、平仓强制 reduceOnly、FX 折算缺失 fail-closed、未知结果禁盲重发。
import { randomBytes, randomUUID } from 'node:crypto';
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
  fxRateForCoin,
  intentSymbol,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap,
  quoteCoinOf,
  resolvePair,
  setOwnedSymbol,
  signedFactor,
} from './pair.ts';
import type { Margin, Pricing } from './pricing.ts';
import { computeLegBTargetQty, computePairPricing, pickTierForNotional, qtyForPairAmount } from './pair-pricing.ts';
export { computeLegBTargetQty, computePairPricing, pickTierForNotional, qtyForPairAmount };
import { isMakerMode, MAKER_MODES, MAKER_TTL_MS, type Account, type CrossExClient, type Intent, type Order, type PairConfig, type Plan } from './types.ts';

const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);

function applyGenericTerminal(s: Ledger, order: Order, now: number) {
  const job = s.job!;
  const sym = intentSymbol(order);
  const filled = new D(order.filled);
  if (filled.gt(0)) {
    const prev = new D(ownedQtyFor(s, sym));
    const delta = order.side === 'BUY' ? filled : filled.neg();
    setOwnedSymbol(s, sym, prev.plus(delta).toFixed());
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
  opts?: { waitMs?: number; cancelClient?: () => CrossExClient },
): Promise<Order> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const waitMs = opts?.waitMs ?? 0;
  if (waitMs > 0) {
    const deadline = now() + waitMs;
    let cancelSent = false;
    let cancelSentAt = 0;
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
        const shouldStop = runtime.stopping() || Boolean(book.state.job?.stopRequested) || now() >= deadline;
        if (shouldStop && !cancelSent && opts?.cancelClient && order.id) {
          cancelSent = true;
          cancelSentAt = now();
          try {
            await opts.cancelClient().cancel?.(watch.intent, order.id, watch);
          } catch {
            // 撤单失败或超时不代表未成交，继续按原号回查
          }
        }
      }
      if ((cancelSent && now() >= cancelSentAt + 3000) || now() >= deadline + 3000) break;
      await runtime.pause(cancelSent ? 250 : 500);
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
    return await resolvePendingOrder(runtime, readApi, { waitMs: opts?.waitMs, cancelClient: () => client(guarded) });
  }
  return await resolvePendingOrder(runtime, readApi, { waitMs: opts?.waitMs, cancelClient: () => client(guarded) });
}

/** 通用双腿批次执行（支持双 FOK 及普通 Maker/RPI + IOC）。 */
export async function executePairBatch(runtime: Runtime): Promise<{ retryAfterMs?: number }> {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  if (job.pending || job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
  const pair = resolvePair(job.plan);
  const { legA, legB } = pair;
  const opening = job.plan.action === 'open';
  const closing = !opening;
  const api = client();
  const readPairMarket = () => market.readPair ? market.readPair(pair, true) : market.read(job.plan.short, true);
  const [freshMarket, account] = await Promise.all([readPairMarket(), api.account()]);
  requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned);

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
    const fxAStr = fxRateForCoin(quoteCoinOf(legA.symbol), account.assetPrices);
    const fxBStr = fxRateForCoin(quoteCoinOf(legB.symbol), account.assetPrices);
    const estLegA = fxAStr && freshMarket.gate.mark ? new D(pricing.next).times(freshMarket.gate.mark).times(fxAStr) : new D(0);
    const estLegB = fxBStr && freshMarket.gate.mark && freshMarket.short.mark
      ? (pair.ratioMode === 'notional'
        ? estLegA.times(pair.ratio)
        : new D(pricing.next).times(pair.ratio).times(freshMarket.short.mark).times(fxBStr))
      : new D(0);
    const totalEstUsd = Number(estLegA.plus(estLegB).toFixed(2));
    releaseQuota = runtime.checkL205BeforeOpen(job.plan, Number.isFinite(totalEstUsd) && totalEstUsd > 0 ? totalEstUsd : null, true);
  }

  const jobId = job.id;
  const batchId = randomUUID();
  const makerMode = isMakerMode(job.plan.mode);
  const sideA = opening ? openOrderSide(legA.side) : closeOrderSide(legA.side);
  const sideB = opening ? openOrderSide(legB.side) : closeOrderSide(legB.side);
  const intentA: Intent = {
    venue: legA.venue,
    symbol: legA.symbol,
    side: sideA,
    qty: pricing.next,
    price: pricing.gateLimit,
    reduceOnly: closing,
    orderType: 'LIMIT',
    tif: makerMode ? MAKER_MODES[job.plan.mode as 'maker' | 'rpi'].tif : 'FOK',
    text: makerMode ? `cx-${job.plan.mode === 'rpi' ? 'r' : 'm'}-${batchId}` : `cx-f-${batchId}`,
  };

  try {
    let orderA: Order;
    try {
      orderA = await submitAndWait(runtime, intentA, () => {
        if (runtime.stopping() || book.state.job?.id !== jobId || book.state.job?.stopRequested) {
          throw conflict('任务已停止或变化，取消发单');
        }
        requirePlan(book.state, account, job.plan, now(), job.done, job.startOwned);
      }, makerMode ? { waitMs: MAKER_TTL_MS } : undefined);
    } catch (error) {
      if (error instanceof OrderRejected) {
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
        s.job!.message = error instanceof Error ? error.message : '主腿结果待核对，已停止追加';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    const filledA = new D(orderA.filled);
    if (filledA.isZero()) {
      book.update(s => {
        s.inBatch = false;
        s.job!.status = runtime.stopping() || job.stopRequested ? 'stopped' : 'running';
        s.job!.message = `主腿未成交（${orderA.status}），等待下一批`;
        s.job!.nextAt = s.job!.status === 'running' ? now() + job.plan.intervalSec * 1000 : null;
        s.job!.updatedAt = now();
      });
      return {};
    }

    // 主腿已成交 -> 实时读取最新盘口与汇率，严格校验时效、限额与风控后计算对冲腿数量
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
    catch { return failHedge(`主腿已成交 ${orderA.filled} 股，但对冲前账户快照已过期，请核对并使用一键平衡`); }
    const fxA = fxRateForCoin(quoteCoinOf(legA.symbol), hedgeAcc.assetPrices);
    const fxB = fxRateForCoin(quoteCoinOf(legB.symbol), hedgeAcc.assetPrices);
    const ruleB = hedgeMarket.short.rule;
    const markA = hedgeMarket.gate.mark;
    const markB = hedgeMarket.short.mark;
    if (!ruleB || !markA || !markB || !hedgeMarket.short.bid || !hedgeMarket.short.ask ||
        staleAt(hedgeMarket.gate.markAt, tCheck, 12_000) ||
        staleAt(hedgeMarket.short.at, tCheck, 6000) ||
        staleAt(hedgeMarket.short.ruleAt, tCheck, 30_000) ||
        staleAt(hedgeMarket.short.markAt, tCheck, 12_000) ||
        (opening && (!fxA || !fxB || hedgeAcc.openBlocked || hedgeMarket.short.capacityError || staleAt(hedgeMarket.short.capacityAt, tCheck, 6000)))) {
      return failHedge(`主腿已成交 ${orderA.filled} 股，但对冲腿行情/规则/容量/风控未满足（${hedgeAcc.openBlocked ?? hedgeMarket.short.capacityError ?? '数据过期'}），请核对并使用一键平衡`);
    }

    let qtyB: Decimal;
    if (closing && new D(ownedQtyFor(book.state, legA.symbol)).isZero()) {
      qtyB = new D(ownedQtyFor(book.state, legB.symbol)).abs();
    } else if (fxA && fxB) {
      qtyB = computeLegBTargetQty(pair, filledA, new D(orderA.average ?? markA), new D(markB), new D(fxA), new D(fxB), ruleB.step);
    } else {
      const priorA = new D(ownedQtyFor(book.state, legA.symbol)).abs().plus(filledA);
      const ownedB = new D(ownedQtyFor(book.state, legB.symbol)).abs();
      qtyB = priorA.gt(0) ? down(ownedB.times(filledA.div(priorA)), ruleB.step) : new D(0);
    }
    if (closing) {
      qtyB = D.min(qtyB, new D(ownedQtyFor(book.state, legB.symbol)).abs());
    }
    const slip = new D(job.plan.slippageBps).div(10_000);
    const limitB = sideB === 'BUY'
      ? down(new D(hedgeMarket.short.ask).times(new D(1).plus(slip)), ruleB.tick)
      : up(new D(hedgeMarket.short.bid).times(new D(1).minus(slip)), ruleB.tick);
    const minB = opening && ruleB.minNotional !== null
      ? D.max(ruleB.min, new D(ruleB.minNotional).div(limitB))
      : new D(ruleB.min);
    if (!qtyB.gt(0) || qtyB.lt(minB) || qtyB.gt(ruleB.maxLimit) || !qtyB.mod(ruleB.step).isZero()) {
      return failHedge(`主腿已成交 ${orderA.filled} 股，但对冲腿目标量 ${qtyB.toFixed()} 不符合规则（最小 ${minB.toFixed()}，上限 ${ruleB.maxLimit}，步长 ${ruleB.step}），请人工核对`);
    }
    if (opening && fxB && hedgeMarket.short.capacity !== null && qtyB.times(limitB).times(fxB).gt(hedgeMarket.short.capacity)) {
      return failHedge(`主腿已成交 ${orderA.filled} 股，但对冲腿剩余开仓容量不足（${hedgeMarket.short.capacity}），请人工核对`);
    }
    const levelsB = sideB === 'BUY' ? hedgeMarket.short.asks : hedgeMarket.short.bids;
    let remB = qtyB, worstB: Decimal | null = null;
    for (const [px, sz] of levelsB) {
      const take = D.min(remB, sz);
      remB = remB.minus(take);
      if (remB.isZero()) { worstB = new D(px); break; }
    }
    if (!worstB || (sideB === 'BUY' ? worstB.gt(limitB) : worstB.lt(limitB))) {
      return failHedge(`主腿已成交 ${orderA.filled} 股，但对冲腿滑点保护 ${limitB.toFixed()} 内深度不足，请核对并使用一键平衡`);
    }
    const intentB: Intent = {
      venue: legB.venue,
      symbol: legB.symbol,
      side: sideB,
      qty: qtyB.toFixed(),
      price: limitB.toFixed(),
      reduceOnly: closing,
      orderType: 'LIMIT',
      tif: makerMode ? 'IOC' : 'FOK',
      text: `${makerMode ? 'cx-i-' : 'cx-h-'}${batchId}-${randomBytes(8).toString('hex')}`,
    };

    const orderB = await submitAndWait(runtime, intentB, () => {
      if (book.state.job?.id !== jobId) throw conflict('任务已变化，拒绝发对冲单');
    });
    const afterAcc = await api.account();
    requireOwned(book.state, afterAcc, now());

    const doneAfter = new D(book.state.job!.done).plus(filledA);
    const fullyMatched = matchedPairPositions(ownedSymbolMap(book.state.owned, book.state.ownedBySymbol), pair, { allowRatioDrift: true });
    const hedgeOk = new D(orderB.filled).eq(intentB.qty) && fullyMatched;
    book.update(s => {
      s.inBatch = false;
      s.job!.done = doneAfter.toFixed();
      s.job!.batches += 1;
      s.job!.updatedAt = now();
      if (!hedgeOk) {
        s.job!.status = 'review';
        s.job!.message = `主腿成交 ${orderA.filled}，对冲腿成交 ${orderB.filled}/${intentB.qty}，请核对持仓或用一键对齐`;
        s.job!.nextAt = null;
      } else if (doneAfter.gte(job.plan.qty)) {
        s.job!.status = 'completed';
        s.job!.message = '双腿计划已完成并核对一致';
        s.job!.nextAt = null;
      } else if (job.stopRequested || runtime.stopping()) {
        s.job!.status = 'stopped';
        s.job!.message = '本批已核清，任务已停止';
        s.job!.nextAt = null;
      } else {
        s.job!.status = 'running';
        s.job!.message = `本批已完成（主腿 ${orderA.filled} / 对冲 ${orderB.filled}），等待下一批`;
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
    const order = await resolvePendingOrder(runtime, api);
    const acc = await api.account();
    requireOwned(book.state, acc, now());
    book.update(s => {
      s.inBatch = false;
      s.job!.status = 'paused';
      s.job!.message = `已核清委托 ${order.id}（成交 ${order.filled}），请核对两腿持仓后决定继续或对齐`;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return `已核清 ${order.id}`;
  }
  const acc = await api.account();
  requireOwned(book.state, acc, now());
  book.update(s => {
    s.inBatch = false;
    if (s.job && s.job.status === 'review') {
      s.job.status = 'paused';
      s.job.message = '实仓与账本一致，已解除待核状态';
      s.job.nextAt = null;
      s.job.updatedAt = now();
    }
  });
  return '实仓与账本一致';
}

export function describeLegSign(side: 'LONG' | 'SHORT'): 1 | -1 {
  return signedFactor(side);
}
export type { Book };
