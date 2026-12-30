import { cleanMakerReport, completeAccountLists, completeOpenOrderList, makerBase, verifiedAssets } from './client.ts';
import { FULL_FILL_TIME_SKEW_MS, rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import { transition, type Runtime } from './execution.ts';
import { D, matched, requireJobWindow, requirePlan } from './guards.ts';
import { koruDispatchGuard, stopKoruPlan } from './koru-basis.ts';
import { conflict, digest, type Book, type Ledger } from './ledger.ts';
import { closePositionId, coveredByOrder, validIdentity, verifySettledReports } from './maker-state.ts';
import { logCheck } from './open-retry.ts';
import { OPENING_ORDER_LIMIT } from './opening-history.ts';
import { intentSymbol, legacyKoruSymbol, pairKey, resolvePair, splitKoruOpen } from './pair.ts';
import { applyMakerTerminalDraft, requireIntent } from './rpi.ts';
import { iocBatch, makerBatch, usesKoruOpenRecovery, type Account, type Job, type Order } from './types.ts';

// A fully credited, paired maker needs verification only. Never let ordinary
// maker recovery issue a DELETE for it while checking or after a failed check.
export function fullMakerConflict(s: Ledger) {
  const j = s.job, p = j?.pending;
  // At startup the prior writer may have stopped just before transitioning to review.
  return Boolean(s.pendingConflict && j && (j.status === 'review' || j.status === 'running') && s.inBatch && p && !j.ioc && !j.pendingHedge &&
    usesKoruOpenRecovery(j.plan) && splitKoruOpen(j.plan) && p.venue === 'GATE' && p.tif === 'POC' &&
    p.side === 'BUY' && !p.reduceOnly && new D(p.qty).gt(0) && new D(p.qty).eq(j.makerFilled ?? '0') &&
    matched(s.owned, 'BINANCE'));
}

export function canCheckMakerConflict(s: Ledger) {
  return fullMakerConflict(s) && !!s.pendingId && s.pendingIdentityConflict === false &&
    !!s.pendingMakerRecheck?.positions && Array.isArray(s.pendingMakerRecheck.samples) &&
    Number.isSafeInteger(s.pendingMakerRecheck.firstGateFillAt) &&
    s.pendingOrderRegressed === false && s.pendingReads === 0 && !s.pendingAliases?.length && s.pendingPositive &&
    new D(s.pendingFill).eq(s.job!.pending!.qty) && !s.iocEvidence && !s.leverage;
}

// 此标记只延长原仓核验至下一批首腿替换依据，不授予任何发单权限。
type ConflictBasis = NonNullable<Job['koruPlanBasis']> & { makerConflictCleared?: true };

// 冲突核清会清掉 pendingMakerRecheck。下一批替换依据前，任何组合的全户反证都须立刻落盘撤权。
export function observeMakerConflict(book: Book, raw: Account, now: number) {
  const s = book.state, job = s.job;
  const basis: ConflictBasis | undefined = job?.autoResume?.koruBasis;
  if (!job || !basis || basis.job !== job.id || basis.binding !== s.bindingVersion || raw.uid !== s.binding?.uid ||
      basis.action !== 'open' || job.plan.short !== 'BINANCE' || basis.until !== job.validUntil ||
      !Number.isSafeInteger(raw.at) || raw.at > now || now - raw.at >= 6000) return;
  const pending = job.pending?.text === basis.text && fullMakerConflict(s);
  const cleared = basis.makerConflictCleared && !s.inBatch && !job.pending && !job.ioc && !job.pendingHedge;
  if ((!pending && !cleared) || !s.activePair || basis.pair !== pairKey(s.activePair) ||
      basis.pair !== pairKey(resolvePair(job.plan)) || !completeAccountLists(raw)) return;
  for (const venue of ['GATE', 'BINANCE'] as const) {
    const original = pending && s.pendingMakerRecheck?.positions?.[venue];
    const expected = venue === 'GATE' ? basis.gate : basis.short;
    const actual = closePositionId(raw, venue);
    if ((expected && actual !== expected) || (original && actual !== digest(JSON.stringify([raw.uid, venue, original])))) {
      stopKoruPlan(book, venue + ' 满成挂单原仓身份缺失或变化', now);
      return;
    }
  }
}

// 异常收尾可能只在冲突记录中保留了首次空腿推送。续批只沿用本批落盘的身份，
// 两次实仓只能复核，不能替旧记录补证或替换已知仓号。
function conflictBasis(s: Ledger, order: Order, hedges: Order[], firstGateFill: number) {
  const job = s.job!, basis = job.autoResume?.koruBasis;
  if (!s.binding?.uid || !basis || basis.job !== job.id || basis.binding !== s.bindingVersion ||
      basis.until !== job.validUntil || basis.text !== order.text || basis.action !== 'open' ||
      basis.pair !== pairKey(resolvePair(job.plan)) || !s.activePair || basis.pair !== pairKey(s.activePair) ||
      basis.gateRevoked || !basis.gate || basis.firstIoc ||
      (basis.id !== undefined && basis.id !== order.id) || (basis.filled !== undefined && basis.filled !== order.filled) ||
      !basis.gateAt || !Number.isSafeInteger(basis.gateAt) || basis.gateAt < firstGateFill ||
      basis.gateAt > order.at + FULL_FILL_TIME_SKEW_MS ||
      basis.shortAt !== Math.max(...hedges.map(o => o.at)) ||
      !new D(basis.done).plus(order.filled).eq(job.done) || !new D(basis.before).plus(order.filled).eq(s.owned.GATE)) {
    throw conflict('挂单冲突与本批持仓依据不符');
  }
  const original = s.pendingMakerRecheck?.positions?.BINANCE;
  let short = basis.short;
  if (short === undefined) {
    if (basis.flatShort !== true || basis.before !== '0' || !original) throw conflict('缺少本批首次建空的原仓依据');
    short = digest(JSON.stringify([s.binding.uid, 'BINANCE', original]));
  }
  return { gate: basis.gate, short, flatShort: basis.flatShort, firstShortFill: Math.min(...hedges.map(o => o.at)) };
}

// The hedge has already advanced done. An automatic resolution may only book
// a zero delta, once, and must not create a residual or authorize another send.
export async function checkMakerConflict(rt: Runtime, guard: () => void, checkOpen: () => void) {
  const { book, now, reads } = rt;
  const s = book.state, job = s.job!, intent = job.pending!, plan = job.plan;
  const batch = makerBatch(intent.text, intent.tif), sentAt = s.pendingAt;
  const done = new D(job.done), complete = done.eq(plan.qty);
  requireIntent(job, 'pending', intent);
  if (!batch || batch.prefix !== 'koru' || !sentAt || sentAt > now() ||
      intentSymbol(intent) !== legacyKoruSymbol('GATE') || done.lt(intent.qty) || done.gt(plan.qty) ||
      !new D(s.owned.GATE).eq(done.plus(job.startOwned ?? '0'))) throw conflict('挂单与开仓进度不符');
  const api = rt.client(), watch = watchEvidence(book)!;
  const checkPosition = koruDispatchGuard(rt, reason => { throw conflict(reason); });
  const order = await api.lookup(intent, s.pendingId, watch);
  if (!order) throw conflict('未查到冲突挂单原号');
  rememberEvidence(watch, [order]);
  guard();
  const current = book.state;
  const samples = new Map(current.pendingMakerRecheck!.samples!);
  validateReport(book, order, 'pending', { allowConflict: true });
  if (!cleanMakerReport(order) || !order.terminal || order.status !== 'FILLED' || order.id !== s.pendingId ||
      !new D(order.filled).eq(intent.qty) || order.at + FULL_FILL_TIME_SKEW_MS < current.pendingUpdate ||
      (s.pendingOrderAvg != null && new D(s.pendingOrderFill ?? '0').eq(order.filled) &&
        (!order.average || !new D(order.average).eq(s.pendingOrderAvg))) ||
      !coveredByOrder(order, current.pendingTrades, sentAt, samples)) {
    throw conflict('Gate 原单未确认满成或与已入账成交不符');
  }

  // Use the durable job history. lastOrders is a truncated display list.
  const revision = book.revision, gateAt = order.at;
  let firstGateFill = Math.min(gateAt, s.pendingMakerRecheck!.firstGateFillAt!);
  for (const [filled, sample] of samples) {
    if (new D(filled).gt(0)) firstGateFill = Math.min(firstGateFill, sample.first);
  }
  for (const trade of Object.values(current.pendingTrades)) firstGateFill = Math.min(firstGateFill, trade.at!);
  const history = book.currentExecutions(OPENING_ORDER_LIMIT + 1);
  if (history.length > OPENING_ORDER_LIMIT || history.some(o => o.text === intent.text ||
      (o.venue === 'GATE' && o.id === order.id))) throw conflict('原单已入账或本次开仓委托超过自动核对上限');
  const hedges = history.filter(o => iocBatch(o.text) === batch.id);
  if (!hedges.length || hedges.length > 5 || new Set(hedges.map(o => o.id)).size !== hedges.length ||
      hedges.some(o => !o.text.startsWith('koru-i-') || o.venue !== 'BINANCE' || o.side !== 'SELL' ||
        intentSymbol(o) !== legacyKoruSymbol('BINANCE') || o.reduceOnly || o.tif !== 'IOC' || o.orderType !== 'MARKET' ||
        !o.terminal || o.status !== 'FILLED' || !new D(o.filled).gt(0) || !new D(o.filled).eq(o.qty)) ||
      !hedges.reduce((sum, o) => sum.plus(o.filled), new D(0)).eq(order.filled)) {
    throw conflict('同批市价对冲明细不足或与挂单成交不符');
  }
  await verifySettledReports(api, hedges);
  const basis = conflictBasis(s, order, hedges, firstGateFill);
  function revalidate() {
    guard();
    requireJobWindow(job, now());
    if (revision !== book.revision) throw conflict('自动核对期间委托或账本已变化');
  }
  async function readAccount() {
    revalidate();
    const account = await api.account(watch, { plan, owned: s.owned, ownedBySymbol: s.ownedBySymbol });
    if (account.uid === s.binding?.uid) rememberEvidence(watch, account.openOrders);
    revalidate();
    requirePlan(book.state, account, plan, now(), job.done, job.startOwned ?? '0');
    const base = makerBase(account), updates = base?.positionUpdates;
    const samePosition = (venue: 'GATE' | 'BINANCE', firstFill: number) => {
      const original = s.pendingMakerRecheck!.positions![venue], current = base?.positions[venue];
      return validIdentity(account, venue) && !!current && Number(current[1]) <= firstFill &&
        (venue !== 'BINANCE' || !basis.flatShort || (Number(current[1]) >= firstGateFill &&
          !account.peerPositionsBySymbol?.[legacyKoruSymbol(venue)])) &&
        (!original || (original[0] === current[0] && original[1] === current[1]));
    };
    if (!completeOpenOrderList(account.openOrders) || !verifiedAssets(account) ||
        !account.positionVersion || !samePosition('GATE', firstGateFill) || !samePosition('BINANCE', basis.firstShortFill) ||
        closePositionId(account, 'GATE') !== basis.gate || closePositionId(account, 'BINANCE') !== basis.short ||
        (updates?.GATE ?? 0) < gateAt || hedges.some(o => (updates?.BINANCE ?? 0) < o.at)) {
      throw conflict('未能完整核实挂单、资金及两腿持仓身份');
    }
    checkPosition(account);
    return account;
  }
  const first = await readAccount();
  await rt.pause(3000);
  const second = await readAccount();
  if (second.at - first.at < 3000 || second.positionVersion !== first.positionVersion) {
    throw conflict('两次实仓回读间隔不足或持仓身份已变化');
  }
  await reads.settle(order.text, () => {
    revalidate();
    const at = now();
    requirePlan(book.state, second, plan, at, job.done, job.startOwned ?? '0');
    checkPosition(second);
    if (!complete) checkOpen();
    const message = '已自动核清挂单冲突，同批对冲与两次实仓复核一致，' + (complete ? '计划已完成' : '按原间隔继续开仓');
    book.update(draft => {
      applyMakerTerminalDraft(draft, 'pending', order, at);
      const saved: ConflictBasis = draft.job!.autoResume!.koruBasis!;
      saved.short ??= basis.short;
      if (!complete) saved.makerConflictCleared = true;
      draft.inBatch = false;
      delete draft.job!.autoResume!.checkingConflict;
      delete draft.job!.openRetry;
      transition(draft, complete ? 'completed' : 'running', message, at);
      logCheck(draft.job!, at, 'Gate 满成挂单冲突复核 ' + order.text, message);
    }, undefined, order);
  });
}
