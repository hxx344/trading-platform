import { isDeepStrictEqual } from 'node:util';
import { alreadyCaptured, beforeRebalanceWindow, candidateAliases, classify, cleanMakerReport, cleanReviewReport, collectEvidence, confirmedPartialCancel, evidenceRows, orderUid, pushedOrder, type EvidenceRow } from './client.ts';
import { MISSING_REASON } from './rejection-reason.ts';
import { Exact, amountSequenceConflict, conflictingAverages, lateEvidence, partialCancelMatchesTrades, peerVeto, reportVerdict, REPORT_TIME_ERROR, retainProgress, retainRejectedSegment, settledReport, sumObservedTrades, tradeAmountConflict, type ReportOptions } from './evidence-facts.ts';
import { identifyObservations, mergeObservations } from './evidence-merge.ts';
import { checkKoruVeto, isKoruRepair } from './koru-hedge-veto.ts';
import { conflict, markDisputedHedge, type Book, type EvidenceSlot as Slot, type PendingEvidence } from './ledger.ts';
import { isGenericFirstOfBatch, mentionsOrderText } from './order-identity.ts';
import { confirmedOtherContract, otherOrderContract } from './order-contract.ts';
import { intentSymbol, isLegacyKoruPair, resolvePair } from './pair.ts';
import { isGenericChildOrder, isGenericFirstText, isGenericLimitIoc, isIncrementalOrder, isMakerMode } from './types.ts';
import type { CrossExClient, EvidenceWatch, Observation, Order, ReadBatch, ReadWatch, Trade } from './types.ts';

export { FULL_FILL_TIME_SKEW_MS, hasSubmissionEvidence } from './evidence-facts.ts';

type ActiveRead = { uid: string; jobId?: string; slot: Slot; aliases(orderId: string): Observation[] };
const intentFor = (book: Book, slot: Slot) =>
  slot === 'rebalance' ? book.state.rebalance?.pending?.intent : book.state.job?.[slot];
const evidence = (book: Book, slot: Slot) =>
  slot === 'rebalance' ? book.rebalanceEvidence : slot === 'ioc' ? book.iocEvidence : book.evidence;
const inFlight = new WeakMap<Book, Map<Promise<void>, ActiveRead>>();
type RouterObserver = {
  capture(data: unknown, trade: boolean): void;
};
const routerObservers = new WeakMap<Book, RouterObserver>();
// 按当前绑定查询所有已开始的近期读取。它们可能早于首腿意图，不能在读起点固定观察者。
// 首腿核实后，任何对冲原号的反证都可能改变尚可补差的数量。
function routerReads(book: Book, phase: 'settle' | 'refused' = 'settle') {
  const { binding, bindingVersion, job } = book.state;
  const waits: Promise<void>[] = [];
  // 单批对冲没有自动补差授权，人工全平交接也必须等同绑定的跨组历史返回。
  const koru = isKoruRepair(book.state) || !!book.state.koruRefusals?.length;
  if (!binding || (!koru && !job?.genericRepair?.first &&
      !(job?.status === 'review' && job.pending && isGenericLimitIoc(job.pending)))) return waits;
  if (koru) waits.push(...book.historyPages.pending);
  for (const [wait, read] of book.accountReads) {
    // 同步拒绝先将原号移入反证索引。旧预览仍受监视，不能让它等待拒绝、拒绝又等待它。
    // 普通近期/历史读取仍等到其候选采集完毕。原号结算、再次派发和关账检查全部相关读取。
    if (read.koruJob !== undefined && (read.koruJob !== job?.id || phase === 'refused')) continue;
    if (read.uid === binding.uid && (koru || (!read.koruOnly && read.bindingVersion === bindingVersion))) waits.push(wait);
  }
  return waits;
}
export const hasPrivateRead = (book: Book) => Boolean(inFlight.get(book)?.size || routerReads(book).length);

// 绑定受理号和保存所有已知同号证据必须在同一次落盘完成，不等待并行请求结束。
function merge(book: Book, slot: Slot, rows: readonly Observation[], readDelta = 0, aliases: readonly Observation[] = [], provisional = false) {
  if (!rows.length && !readDelta && !aliases.length) return;
  const old = evidence(book, slot)!;
  const intent = intentFor(book, slot)!;
  const input = identifyObservations(old.pendingId, rows);
  const { pendingId } = input;
  const siblingAliases = !old.pendingId && pendingId
    ? [...(inFlight.get(book)?.values() ?? [])].flatMap(read => read.slot === slot ? read.aliases(pendingId) : [])
    : [];
  const job = book.state.job;
  const next = mergeObservations(old, intent, input, {
    slot, aliases, siblingAliases, readDelta, provisional,
    checkingConflict: !!job?.autoResume?.checkingConflict, genericRepair: !!job?.genericRepair,
  });
  if (next) book.saveEvidence(next, slot);
}

// The socket validates the UID and subscribed symbols before delivery.
// At most one display hint per active slot. Neither the WS frame nor its classification
// can settle an order, authorize a repost or substitute for a fresh lookup.
type RejectHint = { binding: string; job: string; text: string; id: string; status: string; at: number; note: string };
const rejectHints = new WeakMap<Book, Partial<Record<'pending' | 'ioc', RejectHint>>>();
function rememberRejectHint(book: Book, slot: 'pending' | 'ioc', watch: EvidenceWatch, row: EvidenceRow['row']) {
  const { bindingVersion: binding, job } = book.state;
  if (!row.reason || (row.state !== 'REJECT' && row.state !== 'FAIL') || !watch.orderId ||
      row.order_id !== watch.orderId || !job || row.label || row.error) return;
  try {
    const order = pushedOrder(row, watch);
    const note = [order.rejectionCode, order.rejectionReason ?? order.rejection].filter(Boolean).join(' · ');
    if (!note || order.filled !== '0') return;
    const slots = rejectHints.get(book) ?? {};
    const { text, id, status, at } = order;
    const old = slots[slot];
    const same = old && old.binding === binding && old.job === job.id && old.text === text && old.id === id;
    if (same && old.at > at) return;
    const conflict = same && old.at === at && (old.status !== status || old.note !== note);
    slots[slot] = { binding, job: job.id, text, id, status, at, note: conflict ? '' : note };
    rejectHints.set(book, slots);
  } catch { /* Incomplete frames do not supply display text. */ }
}

// 未授权自动恢复时没有修复对象。只看在途批次刚结清的首腿，
// 或紧接它的同批第二腿，不能拿上批、手动平衡或其他任务作依据。
function settledFirst({ job, inBatch, bindingVersion, hedgeVeto }: Book['state']) {
  if (!job) return;
  if (hedgeVeto?.koruGate && job.pendingHedge?.batchId === hedgeVeto.batch) return hedgeVeto.koruGate;
  const batch = job.genericRepair;
  if (batch) return batch.binding === bindingVersion ? batch.first : undefined;
  if (!inBatch || !hedgeVeto || job.ioc || job.pendingHedge) return;
  const [last, prior] = job.lastOrders;
  const first = last && isGenericFirstText(last.text) ? last : prior;
  if (!first?.terminal || !isGenericFirstOfBatch(first.text, hedgeVeto.batch) || first.filled === '0') return;
  const child = job.pending ?? (first !== last ? last : undefined);
  if (child && !isGenericChildOrder(child.text, hedgeVeto.batch)) return;
  return first;
}

const FIRST_DISPUTE = '首腿原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓';
// 升级前已结清的批次可能留有完整逐笔但未标记金额冲突。只核对本批原号，
// 不依赖新推送，不改写结算记录，也不能用一致的逐笔消除既有争议。
export function firstOrderDisputed(book: Book, first: Order) {
  if (book.hedgeDisputed(first.text)) return true;
  const { hedgeVeto } = book.state;
  if (!hedgeVeto || (hedgeVeto.koruGate?.text !== first.text && !isGenericFirstOfBatch(first.text, hedgeVeto.batch))) return false;
  const trades = hedgeVeto.trades?.[first.text];
  try {
    const report = settledReport(first, hedgeVeto);
    return amountSequenceConflict(report, hedgeVeto.progressAmounts?.[first.text]) ||
      (!!trades && tradeAmountConflict(report, trades));
  }
  catch { return true; } // 损坏的旧记录交人工，保留重启核单入口。
}

export function disputedFirstMessage(book: Book) {
  const first = settledFirst(book.state);
  if (first && firstOrderDisputed(book, first)) return FIRST_DISPUTE;
  const { job, hedgeVeto: veto } = book.state;
  if (veto && veto.batch === job?.genericRepair?.batch && (veto.confirmedConflict || veto.hardConflict ||
      veto.missingProgress || (veto.progressAmounts && book.batchHedges(veto.batch).some(order =>
        amountSequenceConflict(settledReport(order, veto), veto.progressAmounts?.[order.text]))))) return HEDGE_DISPUTE;
}

// 只认本进程连续落盘的、已核实身份的逐笔。普通写入（包括仅标记 executions 争议）
// 更换账本快照，自动切断链。不能凭首尾状态相同忽略中间的撤权或人工命令。
const tradeWrites = new WeakMap<Book['state'], { from: number; orders: Map<string, Order> }>();

export function onlySettledTrades(book: Book, start: Book['state'], revision: number) {
  const s = book.state, writes = tradeWrites.get(s), batch = s.job?.genericRepair;
  if (!writes || writes.from > revision || !batch?.first || !s.job?.autoResume?.generic ||
      !start.hedgeVeto || s.hedgeVeto?.batch !== batch.batch || start.hedgeVeto.batch !== batch.batch ||
      !isDeepStrictEqual({ ...start, hedgeVeto: { ...start.hedgeVeto, trades: s.hedgeVeto.trades } }, s)) return false;
  for (const order of writes.orders.values()) {
    const trades = s.hedgeVeto.trades?.[order.text];
    if (!trades || book.hedgeDisputed(order.text) || !sumObservedTrades(trades).eq(order.filled) ||
        Object.entries(trades).some(([key, t]) => !t.filled || !t.tradePrice || !t.at ||
          !t.verifiedTrade || t.orderId !== order.id || !t.tradeId || key !== 'trade-' + t.tradeId) ||
        amountSequenceConflict(settledReport(order, s.hedgeVeto), s.hedgeVeto.progressAmounts?.[order.text]) ||
        tradeAmountConflict(settledReport(order, s.hedgeVeto), trades)) return false;
  }
  return true;
}

// 一笔普通撤单或部分成交也会决定下一单的数量。只验证反证，绝不据此改写原账。
function contradictsHedge(book: Book, order: Order, row: Record<string, unknown>, trade: boolean, vetoOnly: boolean) {
  const { binding, job, hedgeVeto } = book.state;
  const batch = job!.genericRepair;
  const watch = { uid: binding!.uid, intent: order, orderId: order.id, record() {} };
  const { seen, conflict } = classify(watch, [{ row, trade }]);
  const fact = seen[0];
  if (conflict || !fact) return conflict;
  // 旧账若已停在争议状态，等待重新读规格期间也须保存末笔。只推迟主均价的
  // 精度判定，原始金额、成交号和历史反证继续否决。该副本绝不能用于结算。
  const held = !order.fillTick && batch && job!.status === 'review' && !job!.autoResume &&
    (book.hedgeDisputed(order.text) || (hedgeVeto?.batch === batch.batch && hedgeVeto.confirmedConflict)) &&
    order.executedAmount && order.average && new Exact(order.executedAmount).gte(new Exact(order.filled).mul(order.average));
  // 别组的分段可以否决金额，但不能为本组建立同号分段证明。
  const observed = vetoOnly && fact.progressAmount ? peerVeto(fact) : fact;
  const verdict = lateEvidence(order, observed, row.state, trade, batch, hedgeVeto, !!held);
  if (verdict === true) return fact.progressAmount && !vetoOnly ? fact : true;
  // 同值的别组记录可能先到。每次都独立核对本组原始行，完整见证只记一次。
  let witness: string | undefined;
  if (held && !trade && !vetoOnly && !hedgeVeto?.legacyWitness?.[order.text] &&
      row.user_id === watch.uid && row.symbol === intentSymbol(order)) {
    try {
      const echo = pushedOrder(row, watch);
      if (cleanReviewReport(echo) && echo.at === order.at && echo.status === 'FILLED' && echo.id === order.id &&
          echo.filled === order.filled && echo.executedAmount === order.executedAmount && echo.average &&
          conflictingAverages(order.average!, echo.average)) witness = echo.average;
    } catch { /* 片段只能否决，不能证明旧冲突的来源。 */ }
  }
  if (!verdict) {
    if (witness && hedgeVeto?.batch === batch?.batch && hedgeVeto?.legacyAverages?.[order.text]?.includes(witness)) {
      const price = witness;
      book.update(s => { (s.hedgeVeto!.legacyWitness ??= {})[order.text] = price; });
    }
    return false;
  }
  const before = book.state, revision = book.revision;
  const trusted = !vetoOnly && trade && fact.verifiedTrade && fact.orderId === order.id && fact.tradeId
    ? { verifiedTrade: fact.verifiedTrade, orderId: fact.orderId, tradeId: fact.tradeId } : undefined;
  book.update(s => {
    const veto = s.hedgeVeto ??= { batch: verdict.batchId };
    if (verdict.key !== undefined) ((veto.trades ??= {})[order.text] ??= {})[verdict.key] = { ...verdict.next, ...trusted };
    if (verdict.executedAmount !== undefined) (veto.amounts ??= {})[order.text] = verdict.executedAmount;
    if (verdict.legacyAverages) {
      (veto.legacyAverages ??= {})[order.text] = verdict.legacyAverages;
      if (witness && verdict.legacyAverages.includes(witness)) (veto.legacyWitness ??= {})[order.text] = witness;
    }
    if (verdict.missingProgress) veto.missingProgress = true;
    if (verdict.strictAmount) (veto.strictAmounts ??= {})[order.text] = true;
    if (verdict.preciseAverage) (veto.preciseAverages ??= {})[order.text] = verdict.preciseAverage;
    retainProgress(veto, order, verdict);
  });
  if (verdict.missingProgress) return 'missing' as const;
  if (trusted && verdict.key && batch?.first &&
      batch.batch === verdict.batchId && order.terminal && order.status === 'FILLED' && order.filled === order.qty &&
      book.revision === revision + 1 && book.state !== before) {
    const prior = tradeWrites.get(before);
    const orders = new Map(prior?.orders);
    orders.set(order.text, order);
    tradeWrites.set(book.state, { from: prior?.from ?? revision, orders });
  }
  return false;
}

// 挂单原始页可能含已成终态，解析账户时会拒绝整页。先留同户本批原号反证，不给当前委托绑定受理号。
export function koruVetoWatch(book: Book, scope: 'snapshot' | 'account' = 'snapshot'): ReadBatch | undefined {
  const { binding, job, koruRefusals } = book.state;
  // 一键平衡按组合路由。即使原任务在 B 腿挂单，补齐和只减也可能使用 KORU 原号。
  if (!binding || !job || (scope === 'snapshot' ? !koruRefusals?.length : !isLegacyKoruPair(resolvePair(job.plan)))) return;
  // 旧凭据的历史分页和交接只看读起点已有的原号。交易账户读取可能早于首次派发。
  const texts = scope === 'snapshot' ? new Set(koruRefusals?.map(r => r.intent.text)) : undefined;
  return {
    uid: binding.uid, record() {}, openOrdersDone() {},
    capture(data, trade) {
      if (book.state.binding?.uid !== binding.uid || book.state.job?.id !== job.id) return;
      for (const { row } of evidenceRows(data, trade)) {
        checkKoruVeto(book, row, trade, Date.now(), scope === 'account' ? watchEvidence(book) : undefined, texts);
      }
    },
  };
}

// 每次仍读自己的账户快照。相同 UID、同一任务的并行核验只共用一个等待句柄。
// 不能随行情失败、预览被替换或凭据轮换提前释放。结算仍沿用私有读取的有界等待。
const koruReads = new WeakMap<Book, { uid: string; job: string; count: number; finish(): void }>();
type AccountArgs = Parameters<CrossExClient['account']>;
export async function accountWithKoruVeto(
  book: Book, api: CrossExClient, expected?: AccountArgs[1], options?: AccountArgs[2],
) {
  const watch = koruVetoWatch(book, 'account');
  if (!watch) return api.account(undefined, expected, options);
  const job = book.state.job!.id;
  let group = koruReads.get(book);
  if (!group || group.uid !== watch.uid || group.job !== job) {
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    book.accountReads.set(wait, { uid: watch.uid, bindingVersion: book.state.bindingVersion, koruOnly: true, koruJob: job });
    group = { uid: watch.uid, job, count: 0, finish() { book.accountReads.delete(wait); done(); } };
    koruReads.set(book, group);
  }
  group.count++;
  try {
    const account = await api.account(watch, expected, options);
    if (account.uid === watch.uid) rememberEvidence(watch, account.openOrders);
    return account;
  } finally {
    if (--group.count === 0) {
      group.finish();
      if (koruReads.get(book) === group) koruReads.delete(book);
    }
  }
}

export const HEDGE_DISPUTE = '对冲原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓';

export function checkLateRouterEvidence(book: Book, row: Record<string, unknown>, trade: boolean, now: number, vetoOnly = false) {
  if (book.state.koruRefusals?.length || isKoruRepair(book.state)) {
    checkKoruVeto(book, row, trade, now, watchEvidence(book));
    if (!book.state.hedgeVeto?.koruGate) return;
  }
  const { binding, job, hedgeVeto } = book.state;
  const batch = job?.genericRepair;
  const first = settledFirst(book.state);
  if (!binding || !job || !first || orderUid(row, binding.uid, first) === 'other') return;
  const matches = (text: string) => mentionsOrderText(row, text);
  const refused = batch && hedgeVeto?.batch === batch.batch && hedgeVeto.refused?.some(matches);
  const firstConflict = (matches(first.text) || (row.order_id === first.id && !confirmedOtherContract(row, first))) &&
    contradictsHedge(book, first, row, trade, vetoOnly);
  // 同步拒绝没有执行记录，以已入账的首腿标记整批争议，不伪造成交。
  let missing = !refused && firstConflict === 'missing';
  let rejected = typeof firstConflict === 'object' ? firstConflict : undefined;
  const prior = refused || firstConflict ? first : batch && book.batchHedges(batch.batch).find(o => {
    if (!matches(o.text) && (row.order_id !== o.id || otherOrderContract(row, o))) return false;
    const result = contradictsHedge(book, o, row, trade, vetoOnly);
    missing = result === 'missing';
    rejected = typeof result === 'object' ? result : undefined;
    return !!result;
  });
  if (!prior || (!job.autoResume?.generic && book.hedgeDisputed(prior.text) &&
      (!batch || hedgeVeto?.batch !== batch.batch || hedgeVeto.hardConflict))) return;
  book.update(s => {
    const j = s.job!;
    if (batch) {
      const veto = s.hedgeVeto ??= { batch: batch.batch };
      if (veto.batch === batch.batch && !missing) {
        retainRejectedSegment(veto, prior, rejected);
        veto.confirmedConflict = veto.hardConflict = true;
      }
    }
    markDisputedHedge(s, prior);
    if (!j.autoResume?.generic && !(firstConflict && (j.status === 'running' || j.status === 'review'))) return;
    delete j.autoResume;
    j.status = 'review';
    j.nextAt = null;
    j.updatedAt = now;
    j.message = firstConflict ? FIRST_DISPUTE : HEDGE_DISPUTE;
  });
}

// 仅保留现有快速挂单通道的冲突来源。两个满成推送都须已按原号验证。
// 仍先停发，只有配平、持仓及两次原号复核全部通过后，才可能零增量结清。
function checkedMakerEcho(prior: Order, watch: EvidenceWatch, rows: EvidenceRow[]) {
  if (rows.length !== 1 || rows[0].trade || !prior.terminal || prior.status !== 'FILLED' ||
      prior.text !== watch.intent.text || prior.id !== watch.orderId || !cleanMakerReport(prior) ||
      prior.executedAmount !== undefined) return false;
  try {
    const echo = pushedOrder(rows[0].row, watch);
    return echo.status === 'FILLED' && echo.executedAmount === undefined && cleanMakerReport(echo);
  } catch { return false; }
}

export function capturePush(book: Book, data: unknown, trade: boolean, priorMaker?: Order) {
  const rows = evidenceRows(data, trade);
  if (settledFirst(book.state) || book.state.koruRefusals?.length || isKoruRepair(book.state)) {
    for (const { row } of rows) checkLateRouterEvidence(book, row, trade, Date.now());
  }
  for (const slot of ['pending', 'ioc', 'rebalance'] as const) {
    if (slot === 'pending' && isKoruRepair(book.state)) continue;
    const watch = watchEvidence(book, slot);
    if (!watch) continue;
    if (slot === 'pending' && priorMaker && book.state.job?.makerFilled === priorMaker.qty &&
        book.evidence.pendingOrderAvg === priorMaker.average && !book.evidence.pendingHedgeTerminal &&
        checkedMakerEcho(priorMaker, watch, rows)) {
      const record = watch.record;
      watch.record = (facts, aliases) => record(facts.map(fact => fact.conflict ? fact :
        { ...fact, makerReportConflict: true }), aliases);
    }
    collectEvidence(watch, rows);
    if (!trade && slot !== 'rebalance') {
      for (const { row } of rows) rememberRejectHint(book, slot, watch, row);
    }
  }
}

export function hasUnboundPendingCandidate(
  current: Pick<PendingEvidence, 'pendingId' | 'pendingAliases'> | null | undefined,
  sentAt: number | null | undefined,
): boolean {
  return Boolean(
    current && !current.pendingId &&
    current.pendingAliases?.some(row => !row.identityConflict && !beforeRebalanceWindow(row.at, sentAt ?? undefined)),
  );
}

// A same-UID key rotation during the read does not erase execution evidence. Ignore
// responses for a retired intent, another account, or a job that has already settled.
export function watchEvidence(book: Book, slot: Slot = 'pending'): EvidenceWatch | undefined {
  const { binding, job, pendingAt } = book.state;
  const intent = intentFor(book, slot);
  if (!binding || !intent) return;
  const rebalanceSentAt = slot === 'rebalance'
    ? book.state.rebalance!.pending!.sentAt
    : slot === 'pending' && pendingAt !== null
      ? pendingAt
      : undefined;
  return {
    uid: binding.uid, intent,
    ...(rebalanceSentAt !== undefined ? { rebalanceSentAt } : {}),
    get orderId() { return evidence(book, slot)?.pendingId ?? null; },
    record(rows, aliases) {
      const s = book.state;
      if (s.binding?.uid === binding.uid && (slot === 'rebalance' || s.job?.id === job?.id)
          && intentFor(book, slot)?.text === intent.text) {
        merge(book, slot, rows, 0, aliases);
      }
    },
  };
}

// Project adapters' parsed rows onto the same fields as raw Gate responses. Never
// authorize a fill here: only an exact, validated terminal lookup can settle one.
export function rememberEvidence(watch: ReadWatch | undefined, orders: readonly Order[], trades: readonly Trade[] = []) {
  if (!watch) return;
  const rows = (alreadyCaptured(watch, orders) ? [] : orders).map(o => ({
    text: o.text, order_id: o.id, side: o.side, exchange_type: o.venue, reduce_only: String(o.reduceOnly),
    symbol: intentSymbol(o),
    type: o.orderType ?? 'LIMIT',
    // 通用正成交终态参与逐笔核对。零成交不得由投影推断路由拒绝。
    ...(o.terminal && (o.status === 'FILLED' || o.status === 'CANCELLED') && o.filled !== '0' &&
      (isGenericFirstText(o.text) || isGenericChildOrder(o.text)) && { state: o.status }),
    time_in_force: o.orderType === 'MARKET' ? (o.tif ?? 'UNVERIFIED') : o.tif,
    qty: o.qty, price: o.price, executed_qty: o.filled, executed_avg_price: o.average, executed_amount: o.executedAmount, update_time: String(o.at),
  }));
  const fills = (alreadyCaptured(watch, trades) ? [] : trades).map(t => ({
    text: t.text, order_id: t.orderId, side: t.side, exchange_type: t.venue,
    symbol: intentSymbol(t),
    transaction_id: t.id, qty: t.qty, price: t.price, create_time: String(t.at),
  }));
  if ('capture' in watch) {
    watch.capture(rows, false);
    watch.capture(fills, true);
  } else {
    const parsed = [...evidenceRows(rows, false), ...evidenceRows(fills, true)];
    collectEvidence(watch, parsed);
  }
}

// One registration spans only the parallel private calls, never public prices or
// a recursive state refresh. FOK keeps the request-scoped replay buffer to detect
// ambiguous IDs across parallel responses while persisting textless candidates.
export function privateReads(book: Book, now = Date.now, onRouterError?: () => void, peers: () => Book[] = () => []) {
  const active = inFlight.get(book) ?? new Map<Promise<void>, ActiveRead>();
  inFlight.set(book, active);
  let closing = false;

  // 另一个组合看到的账户行只能否决。不能为本组绑定受理号、确认拒单或入账成交。
  function veto(data: unknown, trade: boolean) {
    const job = book.state.job;
    if (!job || (!job.genericRepair && !book.state.inBatch)) return;
    try {
      const rows = evidenceRows(data, trade);
      if (settledFirst(book.state) || book.state.koruRefusals?.length || isKoruRepair(book.state)) {
        for (const { row } of rows) checkLateRouterEvidence(book, row, trade, now(), true);
      }
      // 单批 IOC 落盘后即须接收反证，不能等 POST 失败转入待核再开始观察。
      if (!job.pending || (!isGenericFirstText(job.pending.text) &&
          !(book.state.inBatch && isGenericLimitIoc(job.pending)) &&
          !(job.genericRepair && isGenericChildOrder(job.pending.text, job.genericRepair.batch)))) return;
      const target = watchEvidence(book);
      if (!target) return;
      // 下限只否决少报，不能绑定 ID 或确认拒单。逐笔与订单累计取较大值。
      const seen = classify(target, rows).seen.map(peerVeto);
      const aliases = !target.orderId ? candidateAliases(target, rows).map(o =>
        ({ ...peerVeto(o), orderId: o.orderId })) : [];
      if (seen.length || aliases.length) target.record(seen, aliases);
    } catch (error) { onRouterError?.(); throw error; }
  }

  // 换凭据使旧页面失效。仅保留读取开始时同 UID、同任务的拒单原号，不向新绑定重放普通证据。
  function watchKoruHistory(wait?: Promise<void>) {
    const { binding, bindingVersion } = book.state;
    if (!binding) return;
    const watches = [book, ...peers()].flatMap(target => {
      if (target.state.binding?.uid !== binding.uid) return [];
      return koruVetoWatch(target) ?? [];
    });
    if (!watches.length) return;
    if (wait) {
      // historyPages 随绑定版本重建，同 UID 仍须等原分页返回后才能派发修复单。
      book.accountReads.set(wait, { uid: binding.uid, bindingVersion, koruOnly: true });
      void wait.then(() => book.accountReads.delete(wait));
    }
    return (data: unknown, trade: boolean) => {
      if (book.state.binding?.uid !== binding.uid) return;
      let failure: unknown;
      for (const watch of watches) {
        try { watch.capture(data, trade); } catch (error) { failure = error; }
      }
      if (failure) throw failure;
    };
  }

  function beginSlot(slot: Slot, share = false) {
    if (closing) throw conflict('委托结清核对中，请稍后刷新账户');
    const { binding, bindingVersion, job } = book.state;
    if (!binding || (!job && slot !== 'rebalance')) return;
    const uid = binding.uid, jobId = slot === 'rebalance' ? undefined : job!.id;
    const initialId = evidence(book, slot)?.pendingId ?? null;
    let text = intentFor(book, slot)?.text;
    const lines: EvidenceRow[] = [];
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    function current() {
      const live = book.state;
      const intent = intentFor(book, slot);
      if (live.binding?.uid !== uid || (slot !== 'rebalance' && live.job?.id !== jobId) || !intent) return;
      text ??= intent.text;
      return intent.text === text ? watchEvidence(book, slot) : undefined;
    }
    if (share) book.accountReads.set(wait, { uid, bindingVersion });
    const onRotation = share ? watchKoruHistory() : undefined;
    active.set(wait, {
      uid, jobId, slot,
      aliases(orderId) {
        if (initialId || !lines.length) return [];
        const target = current();
        if (!target) return [];
        const matches = lines.filter(({ row }) => row.order_id === orderId);
        return candidateAliases(target, matches);
      },
    });
    let openDone = false, historyDone = false, marked = false;
    const watch: ReadBatch = {
      uid,
      record(rows, aliases) { if (text || active.has(wait)) current()?.record(rows, aliases); },
      openOrdersDone() { openDone = true; if (historyDone) finish(); },
      capture(data, trade) {
        if (!active.has(wait)) return;
        if (book.state.bindingVersion !== bindingVersion) onRotation?.(data, trade);
        if (share && book.state.binding?.uid === uid && book.state.bindingVersion === bindingVersion) {
          try { routerVeto(data, trade); }
          catch { /* 对应组合已停发，本组仍需采集当前委托证据。 */ }
          if (slot !== 'pending' || book.state.job?.id !== jobId ||
              (text && text !== book.state.job?.pending?.text)) veto(data, trade);
        }
        // A reviewed job still receives history with no pending intent, or
        // with a different one. Check prior IDs before filtering on current().
        const live = book.state;
        if (slot === 'pending' && live.job?.id === jobId && live.binding?.uid === uid &&
            live.bindingVersion === bindingVersion && (settledFirst(live) || live.koruRefusals?.length || isKoruRepair(live))) {
          try {
            for (const { row } of evidenceRows(data, trade)) checkLateRouterEvidence(book, row, trade, now());
            if (isKoruRepair(book.state)) return;
          } catch (error) { onRouterError?.(); throw error; }
        }
        const target = current();
        if (!target) return;
        const rows = evidenceRows(data, trade);
        if (slot === 'rebalance' || isIncrementalOrder(target.intent)) {
          collectEvidence(target, rows);
          return;
        }
        lines.push(...rows);
        // Persist the veto immediately even when a sibling request is still pending.
        // Bind an exchange ID only after examining all candidates together.
        const { seen } = classify({ ...target, orderId: initialId }, rows, undefined, target.orderId);
        const aliases = !initialId && !target.orderId && !seen.some(row => row.orderId)
          ? candidateAliases(target, rows)
          : [];
        if (!seen.length) {
          if (aliases.length) merge(book, slot, [], 0, aliases);
          return;
        }
        if (initialId) return target.record(seen);
        // Until all aliases are resolved, persist one hold per overlapping read.
        // An interruption must not turn a partial batch into weaker evidence.
        const idConflict = new Set(seen.flatMap(row => row.orderId ?? [])).size > 1
          || Boolean(target.orderId && seen.some(row => row.orderId && row.orderId !== target.orderId));
        const add = !marked && seen.some(row => row.orderId || row.positive || row.at);
        marked ||= add;
        merge(book, slot, [{ positive: seen.some(row => row.positive), conflict: seen.some(row => row.conflict),
          identityConflict: idConflict || seen.some(row => row.identityConflict) }], add ? 1 : 0, aliases, true);
      },
    };
    function finish() {
      if (!active.delete(wait)) return;
      if (share) book.accountReads.delete(wait);
      try {
        const target = current();
        if (!target || !lines.length) return;
        const { seen } = classify({ ...target, orderId: initialId }, lines, undefined, target.orderId);
        if (!initialId && target.orderId && seen.some(row => row.orderId && row.orderId !== target.orderId)) {
          merge(book, slot, [{ conflict: true, identityConflict: true, positive: seen.some(row => row.positive) }], marked ? -1 : 0);
        } else merge(book, slot, seen, marked ? -1 : 0);
      } finally {
        lines.length = 0;
        done();
      }
    }
    return {
      watch, finish,
      historyDone() { historyDone = true; if (openDone) finish(); },
    };
  }

  function begin() {
    // A rebalance can start without a job, or while the last completed job is
    // still displayed. Cover reads already in flight when the intent is saved.
    const { job, rebalance } = book.state;
    if (!job || rebalance?.pending) return beginSlot('rebalance', true);
    const first = beginSlot('pending', true);
    if (!first) return;
    const second = isMakerMode(job.plan.mode) ? beginSlot('ioc') : undefined;
    const reb = !job.pending && !job.ioc ? beginSlot('rebalance') : undefined;
    if (!second && !reb) return first;
    const each = (fn: (read: NonNullable<typeof first>) => void) => {
      try { fn(first); } finally {
        try { if (second) fn(second); } finally { if (reb) fn(reb); }
      }
    };
    const watch: ReadBatch = {
      uid: first.watch.uid,
      record: (rows, aliases) => (book.state.rebalance?.pending ? reb : first)?.watch.record(rows, aliases),
      openOrdersDone() { each(r => r.watch.openOrdersDone()); },
      capture(data, trade) { each(r => r.watch.capture(data, trade)); },
    };
    return { watch, finish() { each(r => r.finish()); }, historyDone() { each(r => r.historyDone()); } };
  }

  routerObservers.set(book, { capture: veto });
  function observers() {
    const { binding, bindingVersion } = book.state;
    if (!binding) return [];
    return peers().flatMap(peer => {
      const s = peer.state;
      if (peer === book || s.binding?.uid !== binding.uid || s.bindingVersion !== bindingVersion ||
          (!s.job?.genericRepair && !s.inBatch)) return [];
      const observer = routerObservers.get(peer);
      return observer ? [observer] : [];
    });
  }

  // 已返回的分页和别组推送只核反证，不占用分页期间的普通委托读取槽。
  function routerVeto(data: unknown, trade: boolean, page = false) {
    let failure: unknown;
    for (const observer of page ? [routerObservers.get(book)!, ...observers()] : observers()) {
      try { observer.capture(data, trade); } catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }

  async function settle<T>(text: string, commit: () => T, phase: 'settle' | 'refused' = 'settle'): Promise<T> {
    const { job, binding, bindingVersion, rebalance } = book.state;
    const slot = rebalance?.pending?.intent.text === text ? 'rebalance' : job?.ioc?.text === text ? 'ioc' : 'pending';
    const batch = slot === 'pending' && job?.genericRepair?.first &&
      isGenericChildOrder(text, job.genericRepair.batch) ? job.genericRepair.batch : undefined;
    const koru = slot === 'pending' && (isKoruRepair(book.state) || !!book.state.koruRefusals?.length);
    const failures = book.historyPages.failures;
    const current = () => binding && book.state.binding?.uid === binding.uid && intentFor(book, slot)?.text === text
      && (!batch || (book.state.bindingVersion === bindingVersion && book.state.job?.genericRepair?.batch === batch))
      && (slot === 'rebalance' || (job && book.state.job?.id === job.id));
    if (closing || !current()) throw conflict('未决原号已变化，请重新核对');
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = [...active].filter(([, read]) => slot === 'rebalance'
        ? read.slot === 'rebalance' && read.uid === binding?.uid
        : read.jobId === job?.id).map(([wait]) => wait);
      if (batch || koru) pending.push(...routerReads(book, phase));
      if (pending.length) await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict('私有读取尚未结束，保留未决委托')), 6000);
        }),
      ]);
      if (book.blocked || evidence(book, slot)?.pendingReads || !current() || ((batch || koru) && routerReads(book, phase).length) ||
          (koru && (book.state.bindingVersion !== bindingVersion || failures !== book.historyPages.failures))) {
        throw conflict('未决委托或账本已变化，请重新核对');
      }
      return commit();
    } finally {
      clearTimeout(timer);
      closing = false;
    }
  }
  async function settleJob<T>(jobId: string, commit: () => T, historyFailures?: number): Promise<T> {
    const { job } = book.state;
    if (closing || !job || job.id !== jobId) throw conflict('任务已变化，请刷新');
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = [...active].filter(([, read]) => read.jobId === jobId).map(([wait]) => wait);
      pending.push(...routerReads(book));
      if (historyFailures !== undefined) pending.push(...book.historyPages.pending);
      if (pending.length) await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict('私有读取尚未结束，保留未决委托')), 6000);
        }),
      ]);
      if (book.blocked || book.evidence.pendingReads || book.iocEvidence?.pendingReads || book.state.job?.id !== jobId ||
          (historyFailures !== undefined && (book.historyPages.pending.size || book.historyPages.failures !== historyFailures)) ||
          routerReads(book).length) {
        throw conflict('未决委托或账本已变化，请重新核对');
      }
      return commit();
    } finally {
      clearTimeout(timer);
      closing = false;
    }
  }
  return { begin, settle, settleJob, routerVeto, watchKoruHistory };
}

export function validateReport(book: Book, order: Order, slot: 'pending' | 'ioc' = 'pending', opts?: ReportOptions) {
  const current = evidence(book, slot), intent = book.state.job?.[slot];
  const verdict = reportVerdict(order, intent, current, book.blocked, opts);
  if (verdict === 'check-cancel' && intent?.fillTick) order.fillTick = intent.fillTick;
  const mismatch = (detail: string): never => {
    throw conflict('委托身份、数量或回执与本地记录不符，请人工核对（' + detail + '）');
  };
  if (verdict === 'reread') return verdict;
  if (verdict === 'check-cancel') {
    const { binding, pendingAt } = book.state;
    if (slot !== 'pending' || !current || !binding || !pendingAt ||
        !confirmedPartialCancel(order, binding.uid) || hasPrivateRead(book) ||
        !partialCancelMatchesTrades(order, current, pendingAt)) return mismatch(REPORT_TIME_ERROR);
  } else if (verdict) {
    // 回报已通过原号和身份核对。跨通道金额反证须保留到重启，不能用后续干净回声消除。
    if ('amountConflict' in verdict) merge(book, slot, [{ conflict: true }]);
    return mismatch(verdict.detail);
  }
  // 只沿用本次原意图的合约规则，不读取回报自带或页面传来的步长。
  if (intent?.fillTick) order.fillTick = intent.fillTick;
  if (!opts?.allowConflict && order.terminal && order.filled === '0' && order.rejectionReason === MISSING_REASON) {
    const hint = rejectHints.get(book)?.[slot];
    if (hint?.note && hint.binding === book.state.bindingVersion && hint.job === book.state.job?.id &&
        hint.id === order.id && hint.text === order.text && hint.at === order.at && hint.status === order.status) {
      order.rejectionReason = hint.note;
    }
  }
}
