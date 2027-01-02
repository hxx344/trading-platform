import { isDeepStrictEqual } from 'node:util';
import { verifyBatchPositions } from './batch-positions.ts';
import { disputedClose, isPairCleanlyMatched, repairExposure, sameBatchScope } from './batch-rules.ts';
import { applyGenericTerminal } from './batch-terminal.ts';
import { adlPositions, cleanReviewReport, completeAccountLists, ReadFailure, settlementGap, settlementPart } from './client.ts';
import { closeSegment, priorSegmentFailure, type CloseSegment } from './close-progress.ts';
import { Exact, FULL_FILL_TIME_SKEW_MS, tickPlaces, lateEvidence, progressVerdict, reportVerdict, sumObservedTrades, truncation, retainProgress, retainRejectedSegment, sameFillAverage, settledReport, tradeAmountConflict } from './evidence-facts.ts';
import { firstOrderDisputed, hasPrivateRead, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { requireOwned } from './guards.ts';
import { conflict, markDisputedHedge, type Book, type Ledger, type PendingEvidence } from './ledger.ts';
import { iocBatch, isGenericFirstOfBatch, isMakerMode, MAKER_MODES } from './order-identity.ts';
import { closeOrderSide, intentSymbol, openOrderSide, pairKey, resolvePair } from './pair.ts';
import { BN_PEPE_CONTRACT, OK_PEPE_CONTRACT, pepeHedge } from './pepe.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import { StopTrace } from './stop-trace.ts';
import type { Account, CrossExClient, EvidenceWatch, Observation, Order, Trade } from './types.ts';

const changed = '账户或任务状态已变化，请刷新后重新确认';
const ordersError = '两腿原单或逐笔成交未核清，保留待核，请核对成交数量、均价和金额';
const positionError = '两腿持仓身份或更新时间未核清，保留待核，请核对原仓';

function sameFill(a: Order, b?: Order | null) {
  return !!b && b.terminal && b.status === 'FILLED' && b.qty === b.filled && b.id === a.id && b.text === a.text &&
    b.at === a.at && intentSymbol(b) === intentSymbol(a) && b.venue === a.venue && b.side === a.side && b.reduceOnly === a.reduceOnly &&
    b.orderType === a.orderType && b.tif === a.tif && b.price === a.price && b.qty === a.qty &&
    !!b.average && (b.average === a.average || sameFillAverage(a, a, b)) && !!b.executedAmount && b.executedAmount === a.executedAmount;
}

type Block = NonNullable<import('./types.ts').State['reviewBlock']>;
type Candidate = { kind: 'precision' | 'pepe' | 'pending-close'; orders: Order[]; disputed: string; projected?: Ledger;
  segment?: CloseSegment; priorProgress?: StopTrace['priorProgress'] };

// 预演只用于核对本批应有仓量及已见反证，不能替代两轮原号查单。
function pendingReview(book: Book): Candidate | Block | undefined {
  const s = book.state, close = disputedClose(s);
  if (!close || close.intent.orderType !== 'MARKET' || close.job.plan.mode !== 'maker') return;
  const { job, pair, batch, intent, first, id, sentAt } = close;
  const veto = s.hedgeVeto, terminal = s.pendingHedgeTerminal;
  if (book.blocked || !s.binding || !veto || veto.batch !== batch.batch || s.pendingReads || s.iocEvidence ||
      job.hedgeCheck || job.conditionalExit || job.plan.exit || s.closeReview || s.dividendPosition ||
      s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending' ||
      (job.autoResume && (!job.autoResume.generic || job.autoResume.until !== job.validUntil))) return 'scope';
  if (!batch.positions?.a || !batch.positions.b) return 'identity';
  if (s.pendingCloseVeto || veto.missingProgress || !!veto.confirmedConflict !== !!veto.hardConflict ||
      veto.refused?.length || batch.routerRejects?.length || s.pendingRouterOutcome === 'busy' ||
      firstOrderDisputed(book, first)) return 'conflict';
  if (batch.hedged !== '0' || batch.reduced !== '0' || batch.reductions || batch.pendingReduction || batch.slices ||
      batch.target !== intent.qty || !s.orderEvidence || !s.pendingPositive || s.pendingFill !== intent.qty ||
      s.pendingOrderFill !== intent.qty || !sumObservedTrades(s.pendingTrades).eq(intent.qty)) return 'progress';
  if (first.tif !== 'POC' || first.orderType || !first.reduceOnly || !sameFill(first, job.lastOrders[0]) ||
      !sameFill(first, book.currentMakerExecution('text', first.text)) || first.id === id || book.batchHedges(batch.batch).length ||
      !s.pendingOrderUpdate || !Number.isSafeInteger(s.pendingOrderUpdate) || s.pendingOrderUpdate < sentAt - 1000 ||
      s.pendingOrderUpdate + FULL_FILL_TIME_SKEW_MS < s.pendingUpdate || terminal?.status !== 'FILLED' ||
      terminal.filled !== intent.qty) return 'orders';
  if (!terminal.average || !terminal.executedAmount || !new Exact(terminal.executedAmount).gt(0) ||
      Object.entries(s.pendingTrades).some(([key, t]) => !t.tradeId || key !== 'trade-' + t.tradeId ||
        t.orderId !== id || t.conflict || t.identityConflict || !t.tradePrice || !t.filled ||
        !t.at || t.at < sentAt - 1000 || t.at > s.pendingOrderUpdate! + FULL_FILL_TIME_SKEW_MS)) return 'amount';
  const hedge: Order = { ...intent, id, at: s.pendingOrderUpdate, status: 'FILLED', terminal: true,
    filled: terminal.filled, average: terminal.average, executedAmount: terminal.executedAmount };
  const projected = structuredClone(s);
  applyGenericTerminal(projected, hedge, hedge.at);
  if (!isPairCleanlyMatched(projected, pair)) return 'residual';
  const rows = Object.values(s.pendingTrades).map(t => ({ qty: t.filled!, price: t.tradePrice!, at: t.at! }));
  const segment = closeSegment(hedge, rows, projected.hedgeVeto!);
  const priorProgress = veto.hardConflict && segment ? priorSegmentFailure(book.latestStopFailure(), hedge, rows.length) : undefined;
  if (veto.hardConflict && (!priorProgress || veto.progressAmounts?.[intent.text] || veto.progressAverages?.[intent.text] ||
      veto.trades?.[intent.text] || veto.progressProofs?.[intent.text] || veto.averageChecks?.[intent.text])) return 'conflict';
  // 只有旧版已核齐逐笔的同批拒绝可以不依赖分段来源字段。此时仍须按时间整组
  // 从原号全量逐笔独立重建前缀，保留的分段数值只能否决，不能帮助选择成交。
  if (segment && !segment.source && !priorProgress) return 'progress';
  return { kind: 'pending-close', orders: [first, hedge], disputed: intent.text, projected, segment, priorProgress };
}

// 并发的同户读账也必须否决与待补记后归属不一致的快照。
export function reviewOwnership(book: Book) {
  if (!book.state.job?.pending) return book.state;
  const candidate = pendingReview(book);
  if (!candidate || typeof candidate === 'string' || !candidate.projected) throw conflict(changed);
  return candidate.projected;
}

// 旧记录可能只有争议位。先按执行表、批前归属和当前进度筛选，不能用展示尾表重建原单。
// 本地候选仅允许发起核验，不能据此关闭批次或恢复自动授权。
function inspectReview(book: Book): Candidate | Block {
  const s = book.state, job = s.job, batch = job?.genericRepair, maker = batch?.first, veto = s.hedgeVeto;
  if (book.blocked || !s.inBatch || !s.binding || !job || !batch || !maker || !veto || veto.batch !== batch.batch ||
      job.status !== 'review' || job.autoResume || job.pending || job.ioc || job.pendingHedge || job.hedgeCheck ||
      s.pendingAt != null || s.pendingId || s.pendingConflict || s.pendingIdentityConflict || s.pendingPositive ||
      s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict || s.rebalance?.pending || s.leverage ||
      s.closeReview || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending' ||
      veto.refused?.length || batch.routerRejects?.length || !sameBatchScope(s, job, batch)) return 'scope';
  if (veto.hardConflict) return 'conflict';
  if (!batch.positions?.a || !batch.positions.b) return 'identity';
  const pair = resolvePair(job.plan), mode = job.plan.mode;
  if (!isPairCleanlyMatched(s, pair)) return 'residual';
  if (batch.reduced !== '0' || batch.reductions || batch.pendingReduction || batch.slices) return 'progress';
  const hedges = book.batchHedges(batch.batch), hedge = hedges[0];
  if (hedges.length !== 1 || !maker.id || !hedge.id ||
      !maker.terminal || maker.status !== 'FILLED' || maker.filled !== maker.qty ||
      !hedge.terminal || hedge.status !== 'FILLED' || hedge.filled !== hedge.qty ||
      maker.orderType || maker.reduceOnly !== hedge.reduceOnly ||
      (isMakerMode(mode) ? maker.tif !== MAKER_MODES[mode].tif || hedge.tif !== 'IOC' ||
        iocBatch(hedge.text) !== batch.batch || (job.plan.hedgeOrderType === 'market') !== (hedge.orderType === 'MARKET')
        : (maker.tif ?? 'FOK') !== 'FOK' || (hedge.tif ?? 'FOK') !== 'FOK' || hedge.orderType ||
          (!hedge.text.startsWith('cx-h-' + batch.batch + '-') || !/^[0-9a-f]{16}$/.test(hedge.text.slice(6 + batch.batch.length))))) return 'orders';
  if (!maker.executedAmount || !hedge.executedAmount || !maker.average || !hedge.average) return 'amount';
  if (!sameFill(maker, book.currentMakerExecution('text', maker.text)) ||
      !sameFill(hedge, job.lastOrders[0]) || !sameFill(maker, job.lastOrders[1])) return 'orders';
  const exposure = repairExposure(s, job, batch, maker, pair);
  if (!exposure?.target?.eq(hedge.filled) || !exposure.hedged.eq(hedge.filled) || batch.target !== hedge.filled ||
      exposure.other.symbol !== intentSymbol(hedge) || exposure.other.venue !== hedge.venue ||
      hedge.side !== (exposure.opening ? openOrderSide : closeOrderSide)(exposure.other.side)) return 'progress';
  const orders = [maker, hedge], disputed = orders.filter(o => book.hedgeDisputed(o.text));
  // 少数旧库只有同批争议位。仅在恰好一腿可能重现旧误差时开放核验，禁止猜测归属。
  if (!disputed.length && veto.confirmedConflict) {
    disputed.push(...orders.filter(o => {
      if (o.fillTick) return false;
      const witness = veto.legacyWitness?.[o.text];
      return new Exact(o.executedAmount!).gt(new Exact(o.filled).mul(o.average!)) ||
        (witness && veto.legacyAverages?.[o.text]?.includes(witness));
    }));
  }
  if (disputed.length !== 1) return 'orders';
  if (pepeHedge(pair) && maker.symbol === OK_PEPE_CONTRACT && hedge.symbol === BN_PEPE_CONTRACT &&
      exposure.opening && mode === 'maker' && truncation(hedge) === 6) {
    if (veto.confirmedConflict || disputed[0] !== hedge) return 'orders';
    return { kind: 'pepe', orders, disputed: hedge.text };
  }
  const prior = disputed[0];
  if (!new Exact(prior.filled).gt(0) || new Exact(prior.executedAmount!).lt(new Exact(prior.filled).mul(prior.average!))) return 'amount';
  return { kind: 'precision', orders, disputed: prior.text };
}

function localReview(book: Book) {
  const { job, inBatch } = book.state;
  if (inBatch && job?.status === 'review' && job.pending && book.state.pendingConflict) {
    try { return pendingReview(book); } catch { return 'scope' as const; }
  }
  if (inBatch && job?.status === 'review' && !job.pending && !job.ioc && !job.pendingHedge && job.genericRepair) {
    try { return inspectReview(book); } catch { return 'scope' as const; }
  }
}
export function reviewBatch(book: Book) {
  const result = localReview(book);
  return typeof result === 'string' ? 'unsettled' as const : result?.kind;
}
export function reviewBlock(book: Book) {
  const result = localReview(book);
  return typeof result === 'string' ? result : undefined;
}

// 只读诊断允许两份旧记录同时缺累计额。核单仍只用 sameFill，不从片段或早到回报补金额。
function sameLocalFill(a: Order, b?: Order) {
  if (!a.id || !a.terminal || a.status !== 'FILLED' || a.qty !== a.filled || !b) return false;
  if (a.executedAmount != null || b.executedAmount != null) return sameFill(a, b);
  const keys = ['id', 'text', 'at', 'symbol', 'venue', 'side', 'reduceOnly', 'orderType', 'tif', 'price', 'qty',
    'terminal', 'status', 'filled', 'average'] as const;
  return !!a.average && keys.every(k => a[k] === b[k]);
}

// 仅给选定组的本地只读视图。已出现明确反证时仍能说明现场，不借诊断恢复人工入口。
export function stopReviewSnapshot(book: Book, pair: string) {
  try {
    const s = book.state, job = s.job, batch = job?.genericRepair, maker = batch?.first, veto = s.hedgeVeto;
    if (book.blocked || !s.inBatch || !s.binding || job?.status !== 'review' || !batch || !maker || !veto ||
        batch.pair !== pair || !sameBatchScope(s, job, batch) || batch.batch !== veto.batch ||
        pairKey(resolvePair(job.plan)) !== pair ||
        !isGenericFirstOfBatch(maker.text, batch.batch) ||
        !sameLocalFill(maker, book.currentMakerExecution('text', maker.text))) return;
    const hedges = book.batchHedges(batch.batch), hedge = hedges[0];
    const pending = !hedges.length && disputedClose(s);
    if (!pending && (hedges.length !== 1 || !(iocBatch(hedge.text) === batch.batch || hedge.text.startsWith('cx-h-' + batch.batch + '-')) ||
        !sameLocalFill(hedge, job.lastOrders[0]) ||
        !sameLocalFill(maker, job.lastOrders[1]))) return;
    const leg = (order: Order) => ({
      venue: order.venue, filled: order.filled, average: order.average, executedAmount: order.executedAmount, at: order.at,
      truncatedPlaces: truncation(order), disputed: book.hedgeDisputed(order.text),
      strictAmount: veto.strictAmounts?.[order.text] === true, preciseAverage: veto.preciseAverages?.[order.text],
      ...progressSnapshot(veto.progressAverages?.[order.text], veto.progressAmounts?.[order.text]),
      averageCheckCount: Object.values(veto.averageChecks?.[order.text] ?? {}).reduce((n, list) => n + list.length, 0),
      fragments: Object.entries(veto.trades?.[order.text] ?? {}).map(([key, t]) => ({
        qty: t.filled, price: t.tradePrice, at: t.at,
        identityConflict: !!((t.orderId && t.orderId !== order.id) || (t.tradeId && key !== 'trade-' + t.tradeId)),
      })),
    });
    const common = {
      localCandidate: typeof localReview(book) === 'object', confirmedConflict: !!pending || veto.confirmedConflict === true,
      hasPositionIdentity: !!(batch.positions?.a && batch.positions.b),
      maker: leg(maker), lastFailure: book.latestStopFailure(),
    };
    if (!pending) return { ...common, hedge: leg(hedge) };
    const { intent, id } = pending, final = s.pendingHedgeTerminal;
    if (!sameLocalFill(maker, job.lastOrders[0]) || final?.status !== 'FILLED' || !final.filled || !s.pendingOrderUpdate) return;
    const prices = { ...s.pendingAverages };
    delete prices[final.filled];
    return { ...common, pendingClose: true as const, hedge: {
      venue: intent.venue, at: s.pendingOrderUpdate, filled: final.filled, average: final.average ?? null,
      executedAmount: final.executedAmount ?? undefined, truncatedPlaces: truncation({ ...intent, ...final }),
      disputed: true, strictAmount: final.strictAmount === true, preciseAverage: undefined,
      ...progressSnapshot(prices, s.pendingPepeAmounts),
      averageCheckCount: Object.values(s.pendingAverageChecks ?? {}).reduce((n, list) => n + list.length, 0),
      fragments: Object.entries(s.pendingTrades).map(([key, t]) => ({
        qty: t.filled, price: t.tradePrice, at: t.at,
        identityConflict: !!(t.identityConflict || (t.orderId && t.orderId !== id) || (t.tradeId && key !== 'trade-' + t.tradeId)),
      })),
    } };
  } catch { return; } // 损坏的旧证据不影响读取其余本地状态。
}

function progressSnapshot(prices: Record<string, string> = {}, amounts: Record<string, string | null> = {}) {
  const keys = new Set([...Object.keys(prices), ...Object.keys(amounts)]);
  return { progressCount: keys.size, progress: [...keys].slice(0, 8).map(filled => ({
    filled, average: prices[filled], executedAmount: amounts[filled], amountConflict: amounts[filled] === null,
  })) };
}

function requireEvidence(value: unknown, message = ordersError): asserts value {
  if (!value) throw conflict(message);
}

// 未入账原号的反证不能只留在失败事务内。沿用未决证据的写入保护及重启标记。
function persistReviewEvidence(book: Book, change: (s: Ledger) => void) {
  try { book.update(change); }
  catch (error) {
    if (book.state.job?.pending) watchEvidence(book)?.record([{ conflict: true }]);
    throw error;
  }
}

// 只有明确反证封住旧版入口。查无、缺页、断流等缺证只拒绝这一次，允许原号重查。
function contradict(book: Book, start: Ledger, order: Order, fact?: Observation): never {
  const s = book.state;
  if (s.bindingVersion === start.bindingVersion && s.job?.id === start.job?.id && s.inBatch &&
      s.hedgeVeto && s.hedgeVeto.batch === start.hedgeVeto?.batch &&
      (!s.hedgeVeto.hardConflict || (s.job?.pending && !s.pendingCloseVeto))) {
    persistReviewEvidence(book, draft => {
      if (draft.job?.pending) draft.pendingCloseVeto = true;
      retainRejectedSegment(draft.hedgeVeto!, order, fact);
      draft.hedgeVeto!.confirmedConflict = draft.hedgeVeto!.hardConflict = true;
      markDisputedHedge(draft, order);
    });
  }
  throw conflict(ordersError);
}

function verifyProgress(order: Order, rows: Trade[], veto: NonNullable<Ledger['hedgeVeto']>, reject: () => never) {
  const result = progressVerdict(settledReport(order, veto), rows, veto.progressAverages?.[order.text],
    veto.progressAmounts?.[order.text], veto.averageChecks?.[order.text]);
  if (result === 'conflict') reject();
  requireEvidence(!result);
}

function invalidPrice(order: Order, price: string) {
  const px = new Exact(price);
  if (order.fillTick && !px.mod(order.fillTick).isZero() && !(order.symbol === BN_PEPE_CONTRACT && truncation(order) === 6)) return true;
  if (order.orderType === 'MARKET') return false;
  if (order.tif === 'POC' || order.tif === 'RPI') return !px.eq(order.price);
  return order.side === 'BUY' ? px.gt(order.price) : px.lt(order.price);
}

// 核验中原始回报先于分页、解析和持仓检查。两轮共用逐笔下限，同页重复、换号和改量不能被另一个错误遮住。
function stopEvidence(book: Book, start: Ledger, trace: StopTrace) {
  const veto = structuredClone(start.hedgeVeto!);
  const additions: { order: Order; fact: Observation; trade: boolean }[] = [];
  function watch(order: Order, trade: boolean): EvidenceWatch {
    function reject(fact?: Observation): never {
      trace.check = trade ? 'trade-conflict' : 'order-mismatch';
      // 终态的 null 表示已收到无效金额，只有 undefined 才表示字段缺省。
      const terminal = fact?.hedgeTerminal?.executedAmount;
      const amount = terminal === undefined ? fact?.orderAmount : terminal;
      if (!trade && fact?.orderId === order.id && amount !== undefined && amount !== order.executedAmount) trace.check = 'order-amount';
      return contradict(book, start, order, fact);
    }
    return {
      uid: start.binding!.uid, intent: order, orderId: order.id, stopTrace: trace,
      record(facts) {
        for (const fact of facts) {
          if (settlementGap(fact)) trace.check = trade ? 'trade-fields' : 'order-fields';
          if ((fact.identityConflict || fact.conflict) && !settlementGap(fact)) reject(fact);
          if (fact.identityConflict) continue;
          if (trade && ((fact.at && (fact.at < start.job!.createdAt - 1000 || fact.at > order.at + FULL_FILL_TIME_SKEW_MS)) ||
              (fact.tradePrice && invalidPrice(order, fact.tradePrice)))) reject();
          if (trade && (!fact.tradeId || (!fact.filled && !fact.tradePrice))) continue;
          const verdict = lateEvidence(order, fact, fact.hedgeTerminal?.status, trade, start.job?.genericRepair, veto, false, true);
          if (verdict === true) reject(fact);
          if (!trade && typeof verdict === 'object' && (verdict.progress || verdict.progressAmount)) {
            retainProgress(veto, order, verdict);
            additions.push({ order, fact, trade });
            continue;
          }
          if (typeof verdict !== 'object' || !verdict.key || fact.orderId !== order.id ||
              (!fact.verifiedTrade && !settlementPart(fact))) continue;
          ((veto.trades ??= {})[order.text] ??= {})[verdict.key] = verdict.next;
          additions.push({ order, fact, trade });
        }
      },
    };
  }
  // 本次未能交接时仍留下新见逐笔和分段回报供以后否决。它们不授予重发、认领或自动恢复权限。
  function retain() {
    const s = book.state;
    if (!additions.length || book.blocked || !s.inBatch || s.bindingVersion !== start.bindingVersion ||
        s.job?.id !== start.job?.id || s.hedgeVeto?.batch !== veto.batch || s.pendingCloseVeto ||
        (s.hedgeVeto.hardConflict && !s.job?.pending)) return;
    const pending = s.job?.pending?.text;
    const saved = structuredClone(s.hedgeVeto);
    let changed = false;
    for (const { order, fact, trade } of additions) {
      if (order.text === pending) continue;
      const verdict = lateEvidence(order, fact, fact.hedgeTerminal?.status, trade, s.job?.genericRepair, saved, false, true);
      if (verdict === true) contradict(book, start, order);
      if (typeof verdict !== 'object') continue;
      if (!trade && (verdict.progress || verdict.progressAmount)) retainProgress(saved, order, verdict);
      else if (verdict.key) ((saved.trades ??= {})[order.text] ??= {})[verdict.key] = verdict.next;
      else continue;
      changed = true;
    }
    if (changed) persistReviewEvidence(book, draft => { draft.hedgeVeto = saved; });
    // 先保存已记首腿的反证，再把未记对冲的新分段合回原号。后者写入失败时，
    // 账本的未落盘证据和重启标记仍阻断该单，重试预演也不会覆盖上次看到的分段。
    if (pending) watchEvidence(book)?.record(additions.filter(a => a.order.text === pending).map(a => a.fact));
  }
  return { watch, retain, trace, veto, newProgress: () => additions.some(a => !a.trade) };
}

async function verifyFills(api: CrossExClient, { book, reads }: Runtime, start: Ledger, orders: Order[],
  evidence: ReturnType<typeof stopEvidence>, disputed: string, segment?: CloseSegment) {
  const { trace } = evidence;
  trace.step('trade-read');
  requireEvidence(api.settledTrades);
  const veto = start.hedgeVeto!;
  const verified = [];
  for (const order of orders) {
    const reject = () => contradict(book, start, order);
    const leg = order === orders[0] ? 'maker' : 'hedge';
    trace.step('order-read', leg);
    const current = await api.lookup(order, order.id, evidence.watch(order, false));
    trace.check = current ? 'order-mismatch' : 'order-missing';
    if (current && (current.filled !== order.filled || current.status !== order.status ||
        (current.executedAmount && current.executedAmount !== order.executedAmount))) {
      if (current.executedAmount && current.executedAmount !== order.executedAmount) trace.check = 'order-amount';
      reject();
    }
    if (!current || !cleanReviewReport(current) || !sameFill(order, current)) {
      if (current) {
        if (!cleanReviewReport(current)) trace.check = 'order-fields';
        else if (current.at !== order.at) {
          trace.check = 'order-time';
          trace.timeDeltaMs = current.at - order.at;
        } else if (!current.executedAmount) trace.check = 'order-amount';
        else if (current.average !== order.average) trace.check = 'order-average';
      }
      throw conflict(ordersError);
    }
    trace.step('trade-read', leg);
    const rows: Trade[] = await api.settledTrades(current, evidence.watch(order, true), reads.routerVeto);
    trace.matched = rows.length;
    trace.check = 'trade-conflict';
    const trades: PendingEvidence['pendingTrades'] = {};
    let qty = new Exact(0), amount = new Exact(0), latest = order.at, earliest = order.at;
    for (const t of rows) {
      const key = 'trade-' + t.id;
      if (t.orderId !== order.id || (t.text && t.text !== order.text) ||
          intentSymbol(t) !== intentSymbol(order) || t.side !== order.side || t.venue !== order.venue ||
          t.at < start.job!.createdAt - 1000 || t.at > order.at + FULL_FILL_TIME_SKEW_MS ||
          invalidPrice(order, t.price)) reject();
      requireEvidence(!trades[key]);
      trades[key] = { filled: t.qty, tradePrice: t.price, at: t.at };
      qty = qty.plus(t.qty);
      amount = amount.plus(new Exact(t.qty).mul(t.price));
      latest = Math.max(latest, t.at);
      earliest = Math.min(earliest, t.at);
    }
    if (rows.length) {
      trace.matchedQty = qty.toFixed();
      trace.matchedAmount = amount.toFixed();
    }
    // 未升级前保留的片段只能否决。全量、价格及成交号全部来自这次同户原始读取。
    for (const [key, old] of Object.entries(veto.trades?.[order.text] ?? {})) {
      const t = trades[key];
      if ((!t && qty.eq(order.filled)) || (old.orderId && old.orderId !== order.id) || (old.tradeId && key !== 'trade-' + old.tradeId) ||
          (t && ((old.filled && t.filled !== old.filled) || (old.tradePrice && t.tradePrice !== old.tradePrice) ||
          (old.at && t.at !== old.at)))) reject();
    }
    trace.check = 'trade-amount';
    if (tradeAmountConflict(settledReport(order, veto), trades) ||
        (qty.eq(order.filled) && order.executedAmount && !amount.eq(order.executedAmount))) reject();
    trace.check = rows.length ? 'trade-quantity' : 'trade-missing';
    requireEvidence(qty.eq(order.filled) && order.executedAmount);
    trace.check = 'order-average';
    const echoes = veto.legacyAverages?.[order.text] ?? [];
    for (const average of echoes) {
      if (average !== order.average && !sameFillAverage(order, order, { ...order, average })) reject();
    }
    trace.check = 'progress';
    const pending = book.state.job?.pending;
    const unbooked = pending && pending.text === order.text;
    const rechecked = unbooked && segment ? closeSegment(order, rows, evidence.veto) : undefined;
    if (unbooked && segment) requireEvidence(isDeepStrictEqual(rechecked, segment));
    else verifyProgress(order, rows, evidence.veto, reject);
    if (unbooked) {
      trace.check = 'order-mismatch';
      // 仅在本轮整组逐笔重算通过后，用计算值交叉核对其余全部判据。不覆盖原始均价。
      const currentEvidence = rechecked ? { ...book.state,
        pendingAverages: { ...book.state.pendingAverages, [rechecked.size]: rechecked.exact } } : book.state;
      requireEvidence(earliest >= book.state.pendingAt! - 1000 &&
        !reportVerdict({ ...current, fillTick: order.fillTick }, { ...pending, fillTick: order.fillTick },
          currentEvidence, book.blocked, { allowConflict: true }));
    }
    if (order.text === disputed && (unbooked || !(order.symbol === BN_PEPE_CONTRACT && truncation(order) === 6))) {
      // 正序或反序都要用独立全量逐笔重现旧判据。只剩争议位和完全相符的均价不能证明误报。
      trace.check = 'order-witness';
      const witness = veto.legacyWitness?.[order.text];
      const tied = unbooked && progressVerdict(order, rows, veto.progressAverages?.[order.text],
        veto.progressAmounts?.[order.text], veto.averageChecks?.[order.text]) === 'missing';
      const oldPrecision = !unbooked || !pending.fillTick;
      requireEvidence(rechecked || tied || (oldPrecision && [order.average, current.average, witness && echoes.includes(witness) ? witness : undefined]
        .some(average => average && tradeAmountConflict({ ...order, average, fillTick: undefined }, trades))));
    }
    verified.push({ trades, latest, earliest, rechecked, execution: unbooked ? { ...current, fillTick: order.fillTick } : undefined });
  }
  return verified;
}

// 只接受本次明确确认的旧争议。同一任务即使重启过或计划已过期，也没有恢复或发送权限。
export async function verifyPepeStop<T>(runtime: Runtime, body: Record<string, unknown>, checkScope: () => void,
  commit: (orders: Order[], verified: PendingEvidence['pendingTrades'][], execution?: Order, segment?: CloseSegment & { rejectedAt?: number }) => T,
  trace = new StopTrace()) {
  const { book, now, reads } = runtime, start = book.state, job = start.job;
  const failures = book.historyPages.failures;
  function unchanged() {
    trace.step('scope');
    checkScope();
    requireEvidence(!book.blocked && !runtime.stopping() && book.state === start && body.revision === book.revision &&
      body.bindingVersion === start.bindingVersion && job && body.jobId === job.id, changed);
  }
  unchanged();
  const candidate = localReview(book);
  if (candidate === 'conflict') throw conflict('本批已有明确反证，请导出两腿原单与逐笔明细核对后人工交接');
  requireEvidence(candidate && typeof candidate === 'object' && job && start.hedgeVeto);
  const { orders, kind, disputed, segment: retainedSegment, priorProgress } = candidate;
  const pending = kind === 'pending-close';
  requireEvidence(pending ? body.pendingText === orders[1].text && body.pendingId === orders[1].id :
    body.pendingText === undefined && body.pendingId === undefined, changed);
  const expected = candidate.projected ?? start;
  trace.scope = book.stopScope();
  trace.priorProgress = priorProgress;
  const api = runtime.client();
  const evidence = stopEvidence(book, expected, trace);
  function positions(account: Account, verified: Awaited<ReturnType<typeof verifyFills>>) {
    trace.step('account-positions');
    requireOwned(expected, account, now());
    requireEvidence(completeAccountLists(account) && account.positionVersion, positionError);
    trace.step('account-identity');
    verifyBatchPositions(runtime, account, 'review');
    const raw = adlPositions(account, start.binding?.uid, orders!.map(intentSymbol));
    for (const [i, o] of orders!.entries()) {
      trace.step('position-time', i === 0 ? 'maker' : 'hedge');
      const updated = raw[intentSymbol(o)]?.updated;
      const created = Number(positionIdentityFor(account, intentSymbol(o))?.[1]);
      if (created > verified[i].earliest) contradict(book, start, o);
      requireEvidence(updated >= verified[i].latest && updated <= account.at + 1000 && created > 0, positionError);
    }
  }
  async function read(previous?: Awaited<ReturnType<typeof verifyFills>>) {
    unchanged();
    if (kind !== 'pepe') {
      // 旧版没有随意图保存价格步长。两轮都按原合约读规则，不能用当前配对的另一腿替代。
      const pair = resolvePair(job!.plan);
      const { market } = runtime;
      const quotes = market.readRuleBySymbol ? undefined : await market.readPair?.(pair, true, false, 'reduceOnly');
      for (const [i, order] of orders.entries()) {
        const symbol = intentSymbol(order);
        const q = quotes && (symbol === pair.legA.symbol ? quotes.gate : quotes.short);
        const source = market.readRuleBySymbol ? await market.readRuleBySymbol(symbol, true)
          : q?.symbol === symbol && q?.venue === order.venue ? q : undefined;
        const tick = source?.rule?.tick;
        requireEvidence(source && tick && tickPlaces(tick) !== undefined && Number.isSafeInteger(source.ruleAt) &&
          source.ruleAt <= now() + 1000 && source.ruleAt >= now() - 600_000 && (!order.fillTick || new Exact(tick).eq(order.fillTick)),
          '合约价格步长缺失或已变化，请核对原单成交时的合约规格');
        orders[i] = { ...order, fillTick: tick };
      }
      unchanged();
    }
    const verified = await verifyFills(api, runtime, expected, orders!, evidence, disputed, retainedSegment).catch(error => {
      if (error instanceof ReadFailure) trace.readFailure = error.reason === 'asset' ? 'invalid' : error.reason;
      if (kind !== 'pepe') {
        if (trace.check === 'order-witness') throw conflict('缺少本组原号的旧均价证据，请补齐原单回报或人工交接');
        if (trace.check === 'progress') throw conflict('中间成交进度未核清，请核对分段数量、均价和累计金额');
        if (['order-amount', 'order-average', 'trade-amount'].includes(trace.check))
          throw conflict('两腿原单累计金额或成交均价不符，请逐笔核对后人工交接');
        if (['order-page', 'trade-page', 'trade-missing', 'trade-quantity', 'trade-fields'].includes(trace.check))
          throw conflict('两腿成交明细不完整，请核对原号、分页和查询时段后重试');
        if (book.state.hedgeVeto?.hardConflict && (!priorProgress || book.state.pendingCloseVeto))
          throw conflict('本批已有明确反证，请导出两腿原单与逐笔明细核对后人工交接');
      }
      if (trace.check === 'progress') {
        const leg = trace.leg === 'hedge' ? 'Binance 对冲腿' : 'OKX 挂单腿';
        throw conflict(leg + '总量与金额已核齐，中间成交进度未通过核验。请核对分段累计量、均价和金额，重复提交相同记录无法消除差异');
      }
      throw conflict(ordersError);
    });
    if (previous) for (const [i, order] of orders!.entries()) {
      trace.step('two-reads', i === 0 ? 'maker' : 'hedge');
      const { execution: prior, ...first } = previous[i], { execution: current, ...second } = verified[i];
      if (!isDeepStrictEqual(first, second)) contradict(book, start, order);
      // 两轮已分别核实同一原单、成交额及均价。可选费用允许第二轮补齐。
      if (prior) requireEvidence(current && (prior.fee === undefined || current.fee === prior.fee) &&
        (prior.feeCoin === undefined || current.feeCoin === prior.feeCoin));
    }
    trace.step('scope');
    requireEvidence(!evidence.newProgress(), changed);
    unchanged();
    const at = now();
    trace.step('account-read');
    const account = await api.account(undefined, undefined, { requireComplete: true });
    unchanged();
    trace.step('account-version');
    requireEvidence(account.at >= at, positionError);
    positions(account, verified);
    return { account, verified };
  }
  try {
    const first = await read();
    trace.step('account-version');
    await runtime.pause(3000);
    trace.round = 2;
    const last = await read(first.verified);
    trace.step('account-version');
    requireEvidence(last.account.at - first.account.at >= 3000 && last.account.positionVersion === first.account.positionVersion, positionError);
    trace.step('private-reads');
    return await reads.settleJob(job.id, () => {
      unchanged();
      trace.step('private-reads');
      requireEvidence(!hasPrivateRead(book), changed);
      positions(last.account, last.verified);
      trace.step('commit');
      const verified = last.verified[1].execution, ref = start.hedgeReference;
      const execution = verified && ref?.text === verified.text ? { ...verified, hedgeReferencePx: ref.px } : verified;
      requireEvidence(pending === !!execution, changed);
      const segment = last.verified[1].rechecked;
      requireEvidence(!priorProgress || (segment && execution), changed);
      return commit(orders, last.verified.map(v => v.trades), execution,
        segment && { ...segment, rejectedAt: priorProgress?.at });
    }, failures);
  } catch (error) {
    if (error instanceof ReadFailure) trace.readFailure = error.reason === 'asset' ? 'invalid' : error.reason;
    evidence.retain();
    throw error;
  }
}
