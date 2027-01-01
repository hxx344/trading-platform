import { isDeepStrictEqual } from 'node:util';
import { verifyBatchPositions } from './batch-positions.ts';
import { isPairCleanlyMatched, repairExposure, sameBatchScope } from './batch-rules.ts';
import { adlPositions, cleanMakerReport, completeAccountLists, settlementGap, settlementPart } from './client.ts';
import { Exact, FULL_FILL_TIME_SKEW_MS, lateEvidence, pepeTruncation, samePepeAverage, settledReport, tradeAmountConflict } from './evidence-facts.ts';
import { firstOrderDisputed, hasPrivateRead } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { requireOwned } from './guards.ts';
import { conflict, markDisputedHedge, type Book, type Ledger, type PendingEvidence } from './ledger.ts';
import { iocBatch } from './order-identity.ts';
import { openOrderSide, resolvePair } from './pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT, pepeHedge } from './pepe.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import type { Account, CrossExClient, EvidenceWatch, Observation, Order, Trade } from './types.ts';

const changed = '账户或任务状态已变化，请刷新后重新确认';
const ordersError = '两腿原单或逐笔成交未核清，保留待核，请核对成交数量、均价和金额';
const positionError = '两腿持仓身份或更新时间未核清，保留待核，请核对原仓';

function sameFill(a: Order, b?: Order | null) {
  return !!b && b.terminal && b.status === 'FILLED' && b.qty === b.filled && b.id === a.id && b.text === a.text &&
    b.at === a.at && b.symbol === a.symbol && b.venue === a.venue && b.side === a.side && !b.reduceOnly &&
    b.orderType === a.orderType && b.tif === a.tif && b.price === a.price && b.qty === a.qty &&
    !!b.average && (b.average === a.average || samePepeAverage(a, a, b)) && !!b.executedAmount && b.executedAmount === a.executedAmount;
}

// 旧版只记下争议标记。仅允许能独立重现六位截短的单一满成批次申请人工停止。
// 从执行表核对归属，显示尾表只提供额外否决条件，不能代替已结原单。
function reviewOrders(book: Book) {
  const s = book.state, job = s.job, batch = job?.genericRepair, maker = batch?.first, veto = s.hedgeVeto;
  if (!s.inBatch || !s.binding || !job || !batch || !maker || !veto || veto.batch !== batch.batch ||
      job.status !== 'review' || job.autoResume || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck ||
      s.pendingAt != null || s.pendingId || s.pendingConflict || s.pendingIdentityConflict || s.pendingPositive ||
      s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict || s.rebalance?.pending || s.leverage ||
      s.closeReview || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending' ||
      veto.confirmedConflict || veto.refused?.length || batch.routerRejects?.length || batch.reduced !== '0' ||
      batch.reductions || batch.pendingReduction || batch.slices || !sameBatchScope(s, job, batch) ||
      job.plan.mode !== 'maker' || job.plan.action !== 'open' || job.plan.hedgeOrderType !== 'market' ||
      !batch.positions?.a || !batch.positions.b) return;
  const pair = resolvePair(job.plan);
  if (!pepeHedge(pair) || maker.symbol !== OK_PEPE_CONTRACT || maker.tif !== 'POC' || maker.orderType ||
      !maker.terminal || maker.status !== 'FILLED' || maker.filled !== maker.qty || maker.reduceOnly ||
      !sameFill(maker, book.currentMakerExecution('text', maker.text)) || firstOrderDisputed(book, maker)) return;
  const hedges = book.batchHedges(batch.batch), hedge = hedges[0];
  if (hedges.length !== 1 || !hedge.terminal || hedge.reduceOnly || hedge.symbol !== BN_PEPE_CONTRACT ||
      iocBatch(hedge.text) !== batch.batch || pepeTruncation(hedge) !== 6 || !book.hedgeDisputed(hedge.text) ||
      !sameFill(hedge, job.lastOrders[0]) || !sameFill(maker, job.lastOrders[1])) return;
  const exposure = repairExposure(s, job, batch, maker, pair);
  if (!exposure?.target?.eq(hedge.filled) || !exposure.hedged.eq(hedge.filled) || batch.target !== hedge.filled ||
      exposure.other.symbol !== hedge.symbol || hedge.side !== openOrderSide(exposure.other.side) ||
      !isPairCleanlyMatched(s, pair)) return;
  return [maker, hedge];
}

export function reviewBatch(book: Book) {
  const { job, inBatch } = book.state;
  if (inBatch && job?.status === 'review' && !job.pending && !job.ioc && !job.pendingHedge && job.genericRepair) {
    return !book.blocked && reviewOrders(book) ? 'pepe' as const : 'unsettled' as const;
  }
}

function requireEvidence(value: unknown, message = ordersError): asserts value {
  if (!value) throw conflict(message);
}

// 只有明确反证封住旧版入口。查无、缺页、断流等缺证只拒绝这一次，允许原号重查。
function contradict(book: Book, start: Ledger, order: Order): never {
  const s = book.state;
  if (s.bindingVersion === start.bindingVersion && s.job?.id === start.job?.id && s.inBatch &&
      s.hedgeVeto && s.hedgeVeto.batch === start.hedgeVeto?.batch && !s.hedgeVeto.confirmedConflict) {
    book.update(draft => {
      draft.hedgeVeto!.confirmedConflict = true;
      markDisputedHedge(draft, order);
    });
  }
  throw conflict(ordersError);
}

// 同毫秒的多笔没有可信先后，不能按返回顺序拆开拼出有利均价。每个历史累计量都要落在可验证的边界上。
function verifyProgress(order: Order, rows: Trade[], veto: NonNullable<Ledger['hedgeVeto']>, reject: () => never) {
  const prices = veto.progressAverages?.[order.text] ?? {}, checks = veto.averageChecks?.[order.text] ?? {};
  const pending = new Set([...Object.keys(prices), ...Object.keys(checks).filter(key => key !== order.filled)]);
  if (!pending.size) return;
  const sorted = [...rows].sort((a, b) => a.at - b.at);
  const prefix: PendingEvidence['pendingTrades'] = {};
  let qty = new Exact(0);
  for (const [i, trade] of sorted.entries()) {
    qty = qty.plus(trade.qty);
    prefix['trade-' + trade.id] = { filled: trade.qty, tradePrice: trade.price };
    if (trade.at === sorted[i + 1]?.at) continue;
    const filled = qty.toFixed();
    if (!pending.delete(filled)) continue;
    requireEvidence(prices[filled] && filled !== order.filled);
    if (tradeAmountConflict({ filled, average: prices[filled], averageChecks: checks[filled] }, prefix)) reject();
  }
  requireEvidence(!pending.size);
}

// 核验中原始回报先于分页、解析和持仓检查。两轮共用逐笔下限，同页重复、换号和改量不能被另一个错误遮住。
function stopEvidence(book: Book, start: Ledger) {
  const veto = structuredClone(start.hedgeVeto!);
  const additions: { order: Order; fact: Observation }[] = [];
  function watch(order: Order, trade: boolean): EvidenceWatch {
    const reject = () => contradict(book, start, order);
    return {
      uid: start.binding!.uid, intent: order, orderId: order.id,
      record(facts) {
        for (const fact of facts) {
          if ((fact.identityConflict || fact.conflict) && !settlementGap(fact)) reject();
          if (fact.identityConflict) continue;
          if (trade && ((fact.at && (fact.at < start.job!.createdAt - 1000 || fact.at > order.at + FULL_FILL_TIME_SKEW_MS)) ||
              (fact.tradePrice && order.orderType !== 'MARKET' && fact.tradePrice !== order.price))) reject();
          if (trade && (!fact.tradeId || (!fact.filled && !fact.tradePrice))) continue;
          const verdict = lateEvidence(order, fact, fact.hedgeTerminal?.status, trade, start.job?.genericRepair, veto);
          if (verdict === true) reject();
          if (typeof verdict !== 'object' || !verdict.key || fact.orderId !== order.id ||
              (!fact.verifiedTrade && !settlementPart(fact))) continue;
          ((veto.trades ??= {})[order.text] ??= {})[verdict.key] = verdict.next;
          additions.push({ order, fact });
        }
      },
    };
  }
  // 本次未能交接时仍留下新见逐笔供以后否决。它们不授予重发、认领或自动恢复权限。
  function retain() {
    const s = book.state;
    if (!additions.length || book.blocked || !s.inBatch || s.bindingVersion !== start.bindingVersion ||
        s.job?.id !== start.job?.id || s.hedgeVeto?.batch !== veto.batch || s.hedgeVeto.confirmedConflict) return;
    const saved = structuredClone(s.hedgeVeto);
    let changed = false;
    for (const { order, fact } of additions) {
      const verdict = lateEvidence(order, fact, undefined, true, s.job?.genericRepair, saved);
      if (verdict === true) contradict(book, start, order);
      if (typeof verdict !== 'object' || !verdict.key) continue;
      ((saved.trades ??= {})[order.text] ??= {})[verdict.key] = verdict.next;
      changed = true;
    }
    if (changed) book.update(draft => { draft.hedgeVeto = saved; });
  }
  return { watch, retain };
}

async function verifyFills(api: CrossExClient, { book, reads }: Runtime, start: Ledger, orders: Order[],
  evidence: ReturnType<typeof stopEvidence>) {
  requireEvidence(api.settledTrades);
  const veto = start.hedgeVeto!;
  const verified = [];
  for (const order of orders) {
    const reject = () => contradict(book, start, order);
    const current = await api.lookup(order, order.id, evidence.watch(order, false));
    if (current && (current.filled !== order.filled || current.status !== order.status ||
        (current.executedAmount && current.executedAmount !== order.executedAmount))) reject();
    requireEvidence(current && cleanMakerReport(current) && sameFill(order, current));
    const rows: Trade[] = await api.settledTrades(current, evidence.watch(order, true), reads.routerVeto);
    const trades: PendingEvidence['pendingTrades'] = {};
    let qty = new Exact(0), amount = new Exact(0), latest = order.at, earliest = order.at;
    for (const t of rows) {
      const key = 'trade-' + t.id;
      if (t.orderId !== order.id || (t.text && t.text !== order.text) ||
          t.symbol !== order.symbol || t.side !== order.side || t.venue !== order.venue ||
          t.at < start.job!.createdAt - 1000 || t.at > order.at + FULL_FILL_TIME_SKEW_MS ||
          (order.orderType !== 'MARKET' && t.price !== order.price)) reject();
      requireEvidence(!trades[key]);
      trades[key] = { filled: t.qty, tradePrice: t.price, at: t.at };
      qty = qty.plus(t.qty);
      amount = amount.plus(new Exact(t.qty).mul(t.price));
      latest = Math.max(latest, t.at);
      earliest = Math.min(earliest, t.at);
    }
    // 未升级前保留的片段只能否决。全量、价格及成交号全部来自这次同户原始读取。
    for (const [key, old] of Object.entries(veto.trades?.[order.text] ?? {})) {
      const t = trades[key];
      if ((!t && qty.eq(order.filled)) || (old.orderId && old.orderId !== order.id) || (old.tradeId && key !== 'trade-' + old.tradeId) ||
          (t && ((old.filled && t.filled !== old.filled) || (old.tradePrice && t.tradePrice !== old.tradePrice) ||
          (old.at && t.at !== old.at)))) reject();
    }
    if (tradeAmountConflict(settledReport(order, veto), trades) ||
        (qty.eq(order.filled) && order.executedAmount && !amount.eq(order.executedAmount))) reject();
    requireEvidence(qty.eq(order.filled) && order.executedAmount);
    verifyProgress(order, rows, veto, reject);
    verified.push({ trades, latest, earliest });
  }
  return verified;
}

// 只接受本次明确确认的旧争议。同一任务即使重启过或计划已过期，也没有恢复或发送权限。
export async function verifyPepeStop<T>(runtime: Runtime, body: Record<string, unknown>, checkScope: () => void, commit: () => T) {
  const { book, now, reads } = runtime, start = book.state, job = start.job;
  const failures = book.historyPages.failures;
  function unchanged() {
    checkScope();
    requireEvidence(!book.blocked && !runtime.stopping() && book.state === start && body.revision === book.revision &&
      body.bindingVersion === start.bindingVersion && job && body.jobId === job.id, changed);
  }
  unchanged();
  const orders = reviewOrders(book);
  requireEvidence(orders && job && start.hedgeVeto);
  const api = runtime.client();
  const evidence = stopEvidence(book, start);
  function positions(account: Account, verified: Awaited<ReturnType<typeof verifyFills>>) {
    requireOwned(start, account, now());
    requireEvidence(completeAccountLists(account) && account.positionVersion, positionError);
    verifyBatchPositions(runtime, account, 'review');
    const raw = adlPositions(account, start.binding?.uid, orders!.map(o => o.symbol!));
    for (const [i, o] of orders!.entries()) {
      const updated = raw[o.symbol!]?.updated;
      const created = Number(positionIdentityFor(account, o.symbol!)?.[1]);
      if (created > verified[i].earliest) contradict(book, start, o);
      requireEvidence(updated >= verified[i].latest && updated <= account.at + 1000 && created > 0, positionError);
    }
  }
  async function read(previous?: Awaited<ReturnType<typeof verifyFills>>) {
    unchanged();
    const verified = await verifyFills(api, runtime, start, orders!, evidence).catch(() => { throw conflict(ordersError); });
    if (previous) for (const [i, order] of orders!.entries()) {
      if (!isDeepStrictEqual(previous[i], verified[i])) contradict(book, start, order);
    }
    unchanged();
    const at = now();
    const account = await api.account(undefined, undefined, { requireComplete: true });
    unchanged();
    requireEvidence(account.at >= at, positionError);
    positions(account, verified);
    return { account, verified };
  }
  try {
    const first = await read();
    await runtime.pause(3000);
    const last = await read(first.verified);
    requireEvidence(last.account.at - first.account.at >= 3000 && last.account.positionVersion === first.account.positionVersion, positionError);
    return await reads.settleJob(job.id, () => {
      unchanged();
      requireEvidence(!hasPrivateRead(book), changed);
      positions(last.account, last.verified);
      return commit();
    }, failures);
  } catch (error) {
    evidence.retain();
    throw error;
  }
}
