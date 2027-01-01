import {
  beforeRebalanceWindow, boundKoruEcho, candidateAliases, classify, conflictObservation,
  isKoruRepairIntent, koruZeroExecution, paramConflict,
} from './client.ts';
import { MAX_ALIASES, peerVeto, sameFillAverage, sumObservedTrades, tradeAmountConflict } from './evidence-facts.ts';
import { identifyObservations, mergeObservations } from './evidence-merge.ts';
import type { Runtime } from './execution.ts';
import { conflict, emptyEvidence, type Book, type Ledger } from './ledger.ts';
import { logCheck } from './open-retry.ts';
import { confirmedOtherContract, sameOrderContract } from './order-contract.ts';
import { koruBalanceKind, koruFokBatch, makerBatch, mentionsOrderText } from './order-identity.ts';
import { resolveMakerLeg } from './pair.ts';
import type { CrossExClient, EvidenceWatch, Observation, Order } from './types.ts';

// 一轮等价差最多连续拒绝 10 次，单腿恢复同一进度最多 40 轮。还有手工续等和分段成交，
// 故不按时间或显示尾部淘汰旧原号。用完本批容量先转人工，不能丢掉最早一笔。
export const MAX_KORU_REFUSALS = 64;

export function isKoruRepair(s: Ledger, intent = s.job?.pending) {
  return isKoruRepairIntent(intent);
}

// 仅人工处理争议原号。定向终态给出受理号，独立的完整历史证明逐笔，推送与跨组候选只能否决。
export async function verifyKoruDispute({ book, reads }: Runtime, api: CrossExClient, watch: EvidenceWatch, order: Order,
  prior: NonNullable<Ledger['koruRefusals']>[number]) {
  const { intent } = watch;
  if (!prior.disputed || prior.at !== book.state.pendingAt || book.state.job?.ioc || book.state.rebalance?.pending) {
    throw conflict('拒单原号仍需人工核对，不得重复结算');
  }
  if (order.filled === '0') {
    if (prior.id || prior.interrupted || book.evidence.pendingIdentityConflict) {
      throw conflict('原号核零或反证记录中断，不能按零成交重复结算');
    }
    return;
  }
  const zero = book.currentMakerExecution('text', intent.text);
  if (prior.id ? !zero?.terminal || zero.id !== prior.id || order.id !== prior.id ||
      zero.text !== intent.text || zero.status !== prior.status || !['CANCELLED', 'REJECT', 'FAIL'].includes(zero.status) ||
      zero.filled !== '0' || zero.average !== null || zero.executedAmount !== undefined || zero.at > order.at ||
      !sameOrderContract(zero, intent) || zero.side !== intent.side || zero.reduceOnly !== intent.reduceOnly ||
      (zero.tif ?? 'FOK') !== 'FOK' || zero.orderType === 'MARKET' || zero.price !== order.price || zero.qty !== order.qty : !!zero) {
    throw conflict('原号核零记录与本次确认不符，不能重复结算');
  }
  const read = reads.begin();
  if (!read) throw conflict('拒单原号仍需人工核对，不得重复结算');
  let trades;
  try { trades = await api.koruConflictTrades?.(order, prior.at, watch, read.watch); }
  finally { read.finish(); }
  const facts = emptyEvidence().pendingTrades;
  for (const trade of trades ?? []) {
    const key = 'trade-' + trade.id;
    if (facts[key] || trade.orderId !== order.id || trade.text !== intent.text || trade.venue !== order.venue ||
        trade.side !== intent.side || trade.at < prior.at || trade.at > order.at) throw conflict('原号逐笔身份或时间不符');
    facts[key] = { filled: trade.qty, tradePrice: trade.price, at: trade.at, orderId: trade.orderId };
  }
  const evidence = book.evidence;
  if (evidence.pendingIdentityConflict || evidence.pendingOrderRegressed ||
      (evidence.pendingVetoId && evidence.pendingVetoId !== order.id) ||
      !sumObservedTrades(facts).eq(order.filled) || tradeAmountConflict(order, facts) ||
      Object.entries(evidence.pendingTrades).some(([key, t]) => !facts[key] || t.at !== facts[key].at ||
        t.filled !== facts[key].filled || t.tradePrice !== facts[key].tradePrice ||
        (t.orderId ?? t.vetoId) !== order.id)) throw conflict('原号逐笔不完整或与终态矛盾，请人工核对');
  return { zero };
}

// 旧库的手动平衡没有自动重试次数。仅查本批首腿之后的记录，不能拿上批已核清的零成交阻断新批。
export function hasUnindexedKoruZero(s: Ledger) {
  const { lastOrders: orders, pendingHedge, plan } = s.job!;
  const makerB = resolveMakerLeg(plan) === 'B';
  const first = orders.findIndex(o => o.filled !== '0' && (makerB
    ? sameOrderContract(o, { venue: plan.short }) && makerBatch(o.text, o.tif)?.prefix === 'cx'
    : o.venue === 'GATE' && (koruFokBatch(o.text) || makerBatch(o.text, o.tif)?.prefix === 'koru')));
  // 查单落账省略 FOK，重试计次在下一事务。仅用本批对冲原号和对应腿识别这个旧库窗口。
  const gate = orders[first];
  const batch = pendingHedge?.batchId ?? (gate && (koruFokBatch(gate.text) ?? makerBatch(gate.text, gate.tif)?.id));
  const prefix = batch && 'koru-h-' + batch + '-';
  const closing = plan.action === 'close';
  const repair = (o: Order) => {
    if (koruBalanceKind(o.text)) return true;
    if (makerB) return false;
    if (o.tif !== undefined) return isKoruRepair(s, o);
    return prefix && (o.orderType ?? 'LIMIT') === 'LIMIT' &&
      o.text.startsWith(prefix) && /^[0-9a-f]{16}$/.test(o.text.slice(prefix.length)) &&
      sameOrderContract(o, { venue: plan.short }) && o.side === (closing ? 'BUY' : 'SELL') && o.reduceOnly === closing;
  };
  if (orders.some((o, i) => (first < 0 || i < first) && o.terminal && o.filled === '0' && repair(o))) return true;
  return s.closeZeros?.some(r => koruBalanceKind(r.intent.text) && (first < 0 || r.at >= orders[first].at));
}

export function rememberKoruRefusal(s: Ledger, zero?: Order) {
  const intent = s.job?.pending;
  if (!intent || !isKoruRepair(s, intent) || !s.pendingAt ||
      (zero && (zero.text !== intent.text || !zero.id || !zero.terminal))) {
    throw conflict('KORU 拒单记录无法核实，请人工核对原号');
  }
  const prior = (s.koruRefusals ??= []);
  const index = prior.findIndex(r => r.intent.text === intent.text);
  if (index < 0 && prior.length >= MAX_KORU_REFUSALS) throw conflict('本批 KORU 拒单原号已达上限，请人工核对');
  // 人工按原号核零时，将同步拒绝升级为已入账的零成交，仍须防范之后到达的矛盾回报。
  prior[index < 0 ? prior.length : index] = {
    intent, at: s.pendingAt, reservation: s.reservation, id: zero?.id, status: zero?.status,
    restore: prior[index]?.restore || !!s.job!.autoResume?.restoreClose,
  };
}

// 和 executions 原单同事务交接。缺证或超出容量时不给予排除候选的依据。
export function rememberKoruSettlement(s: Ledger, order: Order) {
  if (!s.koruRefusals?.some(r => !r.id) || !s.pendingAt || s.pendingConflict || s.pendingIdentityConflict ||
      order.text !== s.job?.pending?.text || order.id !== s.pendingId || !order.terminal) return;
  const refs = s.koruSettled ??= [];
  if (refs.length >= MAX_KORU_REFUSALS ||
      refs.reduce((n, r) => n + Object.keys(r.trades).length, Object.keys(s.pendingTrades).length) > MAX_ALIASES) return;
  refs.push({ text: order.text, id: order.id, sentAt: s.pendingAt, trades: s.pendingTrades,
    amount: s.pendingHedgeTerminal?.executedAmount ?? undefined });
}

function settledEcho(book: Book, row: Record<string, unknown>, trade: boolean, now: number) {
  const { binding, inBatch, koruSettled } = book.state;
  if (!binding || !inBatch || !koruSettled || !row.order_id) return false;
  const refs = koruSettled.filter(r => r.id === row.order_id);
  if (refs.length !== 1) return false;
  const ref = refs[0];
  // 按原客户号查执行表，同时核对任务、绑定版本和组合。展示尾部不能证明归属。
  const order = book.currentMakerExecution('text', ref.text);
  if (!order?.terminal || order.id !== ref.id || order.text !== ref.text || order.filled === '0' ||
      !order.average || order.orderType === 'MARKET' || book.hedgeDisputed(ref.text)) return false;
  const intent = { ...order, tif: order.tif ?? 'FOK' };
  const watch = { uid: binding.uid, intent, orderId: order.id, rebalanceSentAt: ref.sentAt, record() {} };
  if (!isKoruRepairIntent(intent) || !boundKoruEcho(watch, row, trade, now)) return false;
  const { seen, conflict } = classify(watch, [{ row, trade }]);
  const fact = seen[0];
  if (conflict || !fact || fact.orderId !== order.id) return false;
  if (trade) {
    const prior = fact.tradeId && ref.trades['trade-' + fact.tradeId];
    return !!prior && (prior.orderId ?? prior.vetoId) === order.id && prior.at === fact.at &&
      prior.filled === fact.filled && prior.tradePrice === fact.tradePrice;
  }
  const amount = fact.hedgeTerminal?.executedAmount;
  if (ref.amount !== undefined && order.executedAmount !== undefined && ref.amount !== order.executedAmount) return false;
  return row.state === order.status && fact.at === order.at && fact.filled === order.filled &&
    (amount === undefined || amount === (order.executedAmount ?? ref.amount)) &&
    (fact.orderAvg === order.average || sameFillAverage(order, order, fact.hedgeTerminal));
}

// 同户反证不能绑定受理号或确认成交。只有明确的其他 UID 才能排除，客户号命中但
// 方向、合约或两个客户号相互矛盾时同样停发。裸受理号不能跨合约匹配。
export function checkKoruVeto(
  book: Book, row: Record<string, unknown>, trade: boolean, now: number, watch?: EvidenceWatch,
  priorTexts?: ReadonlySet<string>,
) {
  const { binding, koruRefusals } = book.state;
  if (!binding || (typeof row.user_id === 'string' && /^[1-9]\d{0,39}$/.test(row.user_id) &&
      row.user_id !== binding.uid)) return;
  const invalidUid = row.user_id != null && row.user_id !== binding.uid;
  // 显式坏 UID 不能证明属于别户。仅在否决通道按缺失处理，使无客户号候选也参与时间窗核对。
  const lines = [{ row: invalidUid ? { ...row, user_id: undefined } : row, trade }];
  const matches = (intent: EvidenceWatch['intent'], id?: string | null) => mentionsOrderText(row, intent.text) ||
    (!!id && row.order_id === id && !confirmedOtherContract(row, intent));
  const factsFor = (target: EvidenceWatch) => {
    const { seen, conflict } = classify(target, lines);
    const wrongId = target.orderId && row.order_id != null && row.order_id !== target.orderId;
    if (!invalidUid && !wrongId && !conflict && seen.length) return seen.map(peerVeto);
    // 越价等冲突可证明出现正成交，却不能据此采信数量、价格或受理号。
    const { at, positive } = conflictObservation(row, trade);
    return [{ conflict: true, identityConflict: true, at, positive: positive || seen.some(o => o.positive) }];
  };
  const current = watch && isKoruRepair(book.state, watch.intent) && matches(watch.intent, watch.orderId)
    ? factsFor(watch) : undefined;
  const prior = (koruRefusals ?? []).filter(r => r.intent.text !== watch?.intent.text &&
    (!priorTexts || priorTexts.has(r.intent.text)));
  const targetFor = ({ intent, at, id }: typeof prior[number]): EvidenceWatch =>
    ({ uid: binding.uid, intent, orderId: id ?? null, rebalanceSentAt: at, record() {} });
  const zeroEcho = ({ id, status }: typeof prior[number], facts: Observation[]) => id && !trade &&
    row.order_id === id && row.state === status && facts.every(o => !o.conflict && !o.positive) &&
    koruZeroExecution(row) === 'zero';
  // 同任务已绑定的在途和已结原号仅用于排除无客户号候选。精确命中仍逐张核对。
  const bound = prior.some(r => !r.id) && (
    (watch && current && !current.some(o => o.conflict) && !book.evidence.pendingConflict &&
      !book.evidence.pendingIdentityConflict && watch.intent.text === book.state.job?.pending?.text &&
      watch.uid === binding.uid && watch.orderId === book.evidence.pendingId && boundKoruEcho(watch, row, trade, now)) ||
    settledEcho(book, row, trade, now) || (!trade && prior.some(r => {
      if (!r.id || r.id !== row.order_id || r.disputed) return false;
      const target = targetFor(r);
      return boundKoruEcho(target, row, false, now) && zeroEcho(r, factsFor(target));
    }))
  );
  for (const refusal of prior) {
    const { intent, disputed, id, restore } = refusal;
    const target = targetFor(refusal);
    // 同步拒绝没有受理号，仍以原派发时刻和原参数筛选无客户号候选。
    // 只能保留反证，不绑定候选的编号、数量、价格或逐笔。
    const facts = matches(intent, id) ? factsFor(target) : (id || bound) ? [] :
      candidateAliases(target, lines).map(o => ({ conflict: true, at: o.at, positive: o.positive }));
    if (!facts.length || zeroEcho(refusal, facts)) continue;
    const next = mergeObservations(disputed ?? emptyEvidence(), intent, identifyObservations(null, facts), {
      slot: 'pending', readDelta: 0, aliases: [], siblingAliases: [], provisional: false,
      checkingConflict: false, genericRepair: false,
    });
    if (next) book.disputeKoruRefusal(intent.text, now, next, restore && !disputed ? s => {
      logCheck(s.job!, now, '平仓修复原号 ' + intent.text + ' 的迟到推送与拒绝或核零记录冲突', '已停止自动恢复，需人工核对原单及持仓');
    } : undefined);
  }
  if (!watch || !isKoruRepair(book.state, watch.intent)) return;
  if (current) return watch.record(current);
  if (watch.orderId || confirmedOtherContract(row, watch.intent)) return;
  if (paramConflict(row, watch.intent, trade)) {
    // 错客户号、错向等矛盾只在回号吻合后否决。缺时间不能证明属于过早的历史。
    const alias = conflictObservation(row, trade);
    if (alias.orderId && !beforeRebalanceWindow(alias.at, watch.rebalanceSentAt)) watch.record([], [alias]);
    return;
  }
  const aliases = candidateAliases(watch, lines).map(o => invalidUid
    ? { at: o.at, orderId: o.orderId, conflict: true, positive: o.positive }
    : { ...peerVeto(o), orderId: o.orderId });
  if (aliases.length) watch.record([], aliases);
}
