import Decimal from '../vendor/decimal.mjs';
import { autoResumeJob } from './auto-resume.ts';
import { completeOpenOrderList } from './client.ts';
import { hasPrivateRead, hasSubmissionEvidence, koruVetoWatch, rememberEvidence } from './evidence.ts';
import { transition } from './execution.ts';
import { requireCurrent, residualInfo } from './guards.ts';
import { hasUnindexedKoruZero, isKoruRepair } from './koru-hedge-veto.ts';
import { conflict, digest, flat, venues, type Book, type Ledger } from './ledger.ts';
import { sameOrderContract } from './order-contract.ts';
import { isJobFok, koruBalanceKind } from './order-identity.ts';
import { intentSymbol, isLegacyExecution, isLegacyKoruPair, isValidCrossExSymbol, legacyKoruSymbol, pairKey, resolvePair } from './pair.ts';
import { portfolioErrors } from './portfolio-policy.ts';
import { unsettled } from './portfolio-risk.ts';
import type { Account, Job, Order, ReadBatch } from './types.ts';

const D = Decimal.clone({ precision: 144 });
const mismatch = '全户实仓与交接后应保留的组合归属不符，请核实共享合约及其他仓位';
const unverified = '请先停止全部任务，关闭自动保护并核清原单、杠杆和在途委托';
function check(value: unknown, message = unverified): asserts value {
  if (!value) throw conflict(message);
}

function qty(raw: string) {
  check(typeof raw === 'string' && /^-?\d{1,30}(?:\.\d{1,36})?$/.test(raw), mismatch);
  return new D(raw);
}

// 交接不能用任一份 KORU 映射覆盖另一份有矛盾的读数，也不能忽略陌生合约。
function quantities(legacy: Ledger['owned'], symbols: Ledger['ownedBySymbol']) {
  const result = new Map<string, Decimal>();
  for (const venue of venues) result.set(legacyKoruSymbol(venue), qty(legacy[venue]));
  for (const [key, raw] of Object.entries(symbols ?? {})) {
    const value = qty(raw);
    check(isValidCrossExSymbol(key) && (!result.has(key) || result.get(key)!.eq(value)), mismatch);
    result.set(key, value);
  }
  return result;
}

// 已停止的待补计划仍有批次标记和预留。只剔除本批这两个等待状态，
// 真实在途原单、冲突证据与其他组的待补计划仍然阻断。
function stoppedHedge(s: Ledger) {
  const job = s.job, hedge = job?.pendingHedge;
  if (!job || !hedge || !isLegacyExecution(job.plan) || !job.stopRequested ||
      !['review', 'stopped'].includes(job.status) || job.autoResume || job.pending || job.ioc) return false;
  const info = residualInfo(s.owned, job.plan.short);
  const open = job.plan.action === 'open';
  return info.kind === 'residual' && info.shortVenue === job.plan.short &&
    info.residualSide === (open ? 'long' : 'short') && qty(hedge.hedgedQty).gte(0) &&
    qty(hedge.gateFilled).minus(hedge.hedgedQty).eq(info.residualQty) && qty(hedge.gateAvgPrice).gt(0) &&
    job.lastOrders.some(o => o.venue === 'GATE' && o.terminal && o.side === (open ? 'BUY' : 'SELL') &&
      o.reduceOnly === !open && qty(o.filled).gt(0) && o.average !== null && qty(o.average).eq(hedge.gateAvgPrice));
}

// KORU 手动平衡始终发限价 FOK，包括 B 腿挂单任务。查单解析会省略默认 FOK。
function fullReduction(job: Job, order: Order) {
  return order.terminal && !!order.id && order.status === 'FILLED' && order.reduceOnly === true &&
    koruBalanceKind(order.text) === 'reduce' && isJobFok('fok', order) &&
    (order.venue === 'GATE' && order.side === 'SELL' || order.venue === job.plan.short && order.side === 'BUY') &&
    intentSymbol(order) === legacyKoruSymbol(order.venue) && qty(order.filled).gt(0) && qty(order.filled).eq(order.qty);
}

// 拒单索引还保存已核零原号。只核对已入账的终态，不把同步拒绝、查无或持仓归零当成核零。
function verifiedZeros(book: Book, tail: Order[]) {
  const s = book.state, job = s.job!;
  const verified = new Set<string>();
  const ids = new Set<string>();
  for (const { intent, id, status, disputed, restore } of s.koruRefusals ?? []) {
    if (!id || disputed || restore || !intent || !isKoruRepair(s, intent) || verified.has(intent.text)) return false;
    const zero = tail.find(o => o.text === intent.text) ?? book.currentMakerExecution('text', intent.text);
    if (!zero?.terminal || zero.text !== intent.text || zero.id !== id || zero.status !== status ||
        !['CANCELLED', 'REJECT', 'FAIL'].includes(status) || zero.filled !== '0' || zero.average !== null ||
        zero.executedAmount !== undefined || !isJobFok('fok', zero) || !isJobFok('fok', intent) ||
        (zero.venue !== 'GATE' && zero.venue !== job.plan.short) || intentSymbol(zero) !== legacyKoruSymbol(zero.venue) ||
        (zero.side === 'BUY') !== ((zero.venue === 'GATE') !== zero.reduceOnly) ||
        !sameOrderContract(zero, intent) || zero.reduceOnly !== intent.reduceOnly || zero.side !== intent.side ||
        !qty(zero.qty).gt(0) || !qty(zero.qty).eq(intent.qty) || !qty(zero.price).gt(0) || !qty(zero.price).eq(intent.price)) return false;
    const key = zero.venue + ':' + id;
    if (ids.has(key) || tail.some(o => o.id === id && o.venue === zero.venue && o.text !== zero.text)) return false;
    ids.add(key);
    verified.add(intent.text);
  }
  // 同批还有漏记的核零原号时，不能只凭索引中剩余的几笔解锁。
  return !hasUnindexedKoruZero({ ...s, job: { ...job, lastOrders: tail.filter(o => !verified.has(o.text)) } });
}

// 只减原号前缀与自动回退共用。缺少手动依据时，只接受不分批且有本任务平衡受理回执的旧账。
function manualFlatBalance(book: Book) {
  const job = book.state.job!, order = job.lastOrders[0]!;
  const proof = job.manualBalance, prior = job.manualResidual;
  if (!proof && (prior || !qty(job.plan.qty).gt(0) || !qty(job.plan.qty).eq(job.plan.slice))) return false;
  const tail = book.settledBalanceTail(!proof);
  if (!tail || !verifiedZeros(book, tail)) return false;
  if (!proof) return true;
  if (proof.text !== order.text || proof.transition !== 'flat' || (proof.conflict !== true && proof.identities)) return false;
  const intent = digest(JSON.stringify([order.text, order.venue, order.side, qty(order.qty).toFixed(), order.reduceOnly]));
  if (proof.intent !== intent) return false;
  if (prior) {
    const previous = tail.slice(1).find(o => o.filled !== '0');
    if (!previous || previous.text !== prior.text || previous.id === order.id ||
        !sameOrderContract(previous, order) || !fullReduction(job, previous)) return false;
    // 末笔核仓发现异号会同时否决上次余仓和本笔。只有两笔指向同一原仓时，
    // 这组反证才允许走全平人工终止。保留两处标记，普通核对仍不能据此恢复。
    if (prior.conflict) {
      const venue = order.venue === 'GATE' ? 'GATE' : job.plan.short;
      const identity = prior.identities?.[venue];
      if (proof.conflict !== true || !Array.isArray(identity) || identity.length !== 2 ||
          !identity.every(field => /^[a-f0-9]{64}$/.test(field)) ||
          JSON.stringify(prior.identities) !== JSON.stringify(proof.identities)) return false;
    }
  }
  return true;
}

// 最后一笔必须确为本绑定、本任务已入账的只减终态。
// 此处只确定是否可申请人工交接，不据此认定其他委托核零或恢复自动权限。
export function canHandoffFlatKoru(book: Book) {
  const s = book.state, job = s.job, order = job?.lastOrders[0];
  if (!s.inBatch || s.closeReview || s.hedgeVeto ||
      !s.binding || book.blocked || job?.status !== 'review' || !isLegacyKoruPair(resolvePair(job.plan)) ||
      resolvePair(job.plan).legB.venue !== job.plan.short || !['open', 'close'].includes(job.plan.action) ||
      job.nextAt !== null || job.autoResume || job.genericRepair || job.conditionalExit || job.pending || job.ioc ||
      job.pendingHedge || job.hedgeCheck || s.rebalance?.pending || s.rebalance?.config.enabled || s.adl?.arm || s.leverage ||
      s.pendingAt != null || s.pendingReads || hasSubmissionEvidence(book.evidence) || s.iocEvidence || s.pendingOrderRegressed ||
      s.pendingFill !== '0' || (s.pendingOrderFill ?? '0') !== '0' || s.pendingAliases?.length ||
      Object.keys(s.pendingTrades).length || s.pendingVetoId || s.pendingHedgeTerminal || s.pendingRouterOutcome ||
      !order || !fullReduction(job, order) ||
      [...quantities(s.owned, s.ownedBySymbol).values()].some(value => !value.isZero())) return false;
  if (!s.koruHistoryMissing) return manualFlatBalance(book);
  // 缺拒单索引的旧自动回退仍仅限开仓 Gate 卖平，不能绕过手动原号和意图核验。
  if (s.koruRefusals !== undefined || job.manualBalance || job.manualResidual || job.plan.action !== 'open' ||
      !isLegacyExecution(job.plan) || order.venue !== 'GATE' || !isJobFok(job.plan.mode, order)) return false;
  // 按客户原号查执行账时同时限定任务、绑定和分组。显示用的最近 20 笔不能独自证明入账。
  const settled = book.currentMakerExecution('text', order.text);
  return !!settled && JSON.stringify(settled) === JSON.stringify(order) &&
    !job.lastOrders.some(o => book.hedgeDisputed(o.text));
}

function ownership(before: Map<string, Ledger>, target: string | undefined, at: number, conflictRead: boolean, flatKoru?: string) {
  const root = before.get('primary');
  check(root?.binding?.uid && root.binding.fingerprint && root.bindingVersion, portfolioErrors.changed);
  check(target === undefined || before.has(target), portfolioErrors.changed);
  const { uid, fingerprint } = root.binding;
  const expected = new Map<string, Decimal>();
  const signs = new Map<string, string>();
  const clearing = new Set<string>();
  const originals = new Set<string>();
  if (conflictRead && target !== undefined) {
    const self = before.get(target)!;
    for (const intent of [self.job?.pending, self.job?.ioc, self.rebalance?.pending?.intent]) {
      if (intent) originals.add(intent.text);
    }
  }
  let waiting = false;
  function settled(time: number) {
    check(Number.isSafeInteger(time) && time > 0 && at - time >= 10000, '成交或任务刚有变化，请等待至少 10 秒再交接');
  }
  for (const [id, s] of before) {
    const { job, rebalance, adl } = s;
    check(s.binding?.uid === uid && s.binding.fingerprint === fingerprint &&
      s.bindingVersion === root.bindingVersion, portfolioErrors.changed);
    if (conflictRead && id === target) continue; // 本组由原号冲突交接流程单独核验。
    const hedge = !conflictRead && (target === undefined || target === id) && stoppedHedge(s);
    if (hedge) {
      check(!waiting);
      waiting = true;
      settled(job!.pendingHedge!.startedAt);
    }
    // 仅释放本组已平旧批次的占用。其他组须全部停稳且空仓，不能同时代为交接。
    if (flatKoru) {
      check(!s.closeReview && (id === flatKoru || !s.koruRefusals?.length) && adl?.incident?.status !== 'review' &&
        rebalance?.lastResult?.status !== 'unknown' && (id === flatKoru || !job || job.status === 'stopped' || job.status === 'completed'));
      if (id === flatKoru) clearing.add(id);
    }
    check((id === flatKoru ? !unsettled({ ...s, inBatch: false })
      : hedge ? !unsettled({ ...s, inBatch: false, job: { ...job!, pendingHedge: null } })
      : !unsettled(s) && !s.reservation) && !s.leverage && !adl?.arm && !rebalance?.config.enabled &&
      !s.pendingReads && (!conflictRead || (adl?.incident?.status !== 'review' && rebalance?.lastResult?.status !== 'unknown')) &&
      !s.pendingConflict && !s.pendingIdentityConflict && !s.pendingOrderRegressed && !s.pendingPositive &&
      !s.pendingId && s.pendingAt == null && !s.orderEvidence && !s.iocEvidence && qty(s.pendingFill).isZero() &&
      !s.costs?.maker && !autoResumeJob(s) && job?.status !== 'running' && !job?.hedgeCheck &&
      !s.portfolioAdl?.events.some(e => e.uid === uid && e.conflict));
    const amounts = quantities(s.owned, s.ownedBySymbol);
    if (conflictRead && [...amounts.values()].every(amount => amount.isZero())) continue;
    const pair = s.activePair ?? (job && resolvePair(job.plan));
    if (job) {
      check(job.id && pair && pairKey(resolvePair(job.plan)) === pairKey(pair));
      settled(job.updatedAt);
      // 归属以已经核清并写入的分仓账为准。最近委托只作为反证，不重算历史仓位。
      for (const o of job.lastOrders) {
        const leg = [pair.legA, pair.legB].find(l => l.symbol === intentSymbol(o));
        const fill = qty(o.filled), total = qty(o.qty);
        check(leg && leg.venue === o.venue && o.id && o.text && !originals.has(o.text) && o.terminal &&
          total.gt(0) && fill.gte(0) && fill.lte(total) &&
          (o.status === 'FILLED' ? fill.eq(total) : o.status === 'CANCELLED' ||
            (['REJECT', 'FAIL'].includes(o.status) && fill.isZero())) &&
          (o.side === 'BUY') === ((leg.side === 'LONG') !== o.reduceOnly));
        settled(o.at);
        originals.add(o.text);
      }
    }
    if (rebalance?.lastResult) settled(rebalance.lastResult.at);
    if (adl?.incident) settled(adl.incident.completedAt ?? adl.incident.at);
    for (const [symbol, amount] of amounts) {
      if (amount.isZero()) continue;
      check(!flatKoru, mismatch);
      const leg = pair && [pair.legA, pair.legB].find(l => l.symbol === symbol);
      check(job && leg && amount.gt(0) === (leg.side === 'LONG') &&
        (!signs.has(symbol) || signs.get(symbol) === leg.side), mismatch);
      signs.set(symbol, leg.side);
      if (target === undefined || target === id) clearing.add(id);
      else expected.set(symbol, amount.plus(expected.get(symbol) ?? 0));
    }
  }
  return { uid, expected, clearing };
}

function verifyRemaining(raw: Account, expected: Map<string, Decimal>) {
  const actual = quantities(raw.positions, raw.positionsBySymbol);
  for (const key of new Set([...actual.keys(), ...expected.keys()])) {
    check((actual.get(key) ?? new D(0)).eq(expected.get(key) ?? 0), mismatch);
  }
}

/** 仅供已进入原号冲突交接的双读使用。保留全部挂单供证据记录及原有空仓门禁检查。 */
export function conflictAccount(raw: Account, states: Map<string, Ledger>, target: string, now: number): Account {
  const { uid, expected } = ownership(states, target, now, true);
  check(raw.uid === uid && raw.peerPositionsBySymbol === undefined, portfolioErrors.changed);
  if (!expected.size) return raw;
  const self = states.get(target)!;
  const own = quantities(self.owned, self.ownedBySymbol);
  for (const [symbol, held] of expected) {
    const local = own.get(symbol);
    check(!local || local.times(held).gte(0), mismatch);
  }
  verifyRemaining(raw, expected);
  return {
    ...raw, positions: flat(), positionsBySymbol: {}, positionDetails: {}, positionDetailsBySymbol: {},
    peerPositionsBySymbol: Object.fromEntries([...expected].map(([symbol, amount]) => [symbol, amount.toFixed()])),
  };
}

export async function verifyPortfolioHandoff(input: {
  states: () => Map<string, Ledger>;
  target?: string;
  targetBook?: Book;
  account: (requireComplete?: boolean, watch?: ReadBatch) => Promise<Account>;
  now: () => number;
  pause: (ms: number) => Promise<void>;
}): Promise<(groups: Record<string, Ledger>) => void> {
  const { states, target, targetBook, account, now, pause } = input;
  const before = states();
  const flatKoru = target && targetBook && before.get(target) === targetBook.state &&
    canHandoffFlatKoru(targetBook) ? target : undefined;
  const failures = targetBook?.historyPages.failures;
  const { uid, expected, clearing } = ownership(before, target, now(), false, flatKoru);
  check(clearing.size, portfolioErrors.changed);
  const baseline = new Map([...before].map(([id, s]) => [id, JSON.stringify(s)]));
  function unchanged(groups: Map<string, Ledger>) {
    check(groups.size === baseline.size && [...groups].every(([id, s]) =>
      baseline.get(id) === JSON.stringify(s)), portfolioErrors.changed);
    if (flatKoru && targetBook) {
      check(!hasPrivateRead(targetBook) && !targetBook.historyPages.pending.size &&
        targetBook.historyPages.failures === failures && ![...targetBook.accountReads.values()].some(r => r.uid === uid));
    }
  }
  async function read() {
    unchanged(states());
    const start = now();
    // 由主组读全户，反证仍归申请交接的组。先看原始挂单页，即使整页解析失败也保留原号争议。
    const watch = flatKoru && targetBook ? koruVetoWatch(targetBook) : undefined;
    const a = await account(!!flatKoru, watch);
    if (watch && a.uid === uid) rememberEvidence(watch, a.openOrders);
    requireCurrent(a, now());
    if (flatKoru) check(completeOpenOrderList(a.openOrders), '未取得核单后的完整空仓现场，请重新核对');
    check(a.uid === uid && a.peerPositionsBySymbol === undefined && a.at >= start, portfolioErrors.changed);
    verifyRemaining(a, expected);
    return { at: a.at, version: a.positionVersion };
  }
  const first = await read();
  await pause(3000);
  const second = await read();
  check(second.at - first.at >= 3000, '两次实仓回读间隔不足');
  check(first.version === second.version, portfolioErrors.changed);
  unchanged(states());
  return groups => {
    unchanged(new Map(Object.entries(groups)));
    if (flatKoru) check(targetBook && canHandoffFlatKoru(targetBook));
    const end = now();
    check(end >= second.at && end - second.at < 6000, '交接前第二次空仓读数已过期，请重新核对');
    const message = (flatKoru ? (groups[flatKoru]!.koruHistoryMissing ? '旧批次拒单原号记录缺失' : '只减成交后的持仓身份待核') +
      '，已人工核对并确认全平，终止原计划'
      : target === undefined ? '整户已在外部全平' : '本组已在外部平仓，保留其他组合归属') +
      '，两次全户实仓复核 ' + first.at + ' / ' + second.at;
    for (const id of clearing) {
      const s = groups[id]!;
      s.owned = flat();
      s.ownedBySymbol = {};
      s.inBatch = false;
      if (id === flatKoru) {
        delete s.koruHistoryMissing;
        delete s.koruRefusals;
      }
      delete s.closeReview;
      s.job!.pendingHedge = null;
      delete s.reservation;
      delete s.dividendPosition;
      if (s.rebalance) delete s.rebalance.authorization;
      delete s.job!.autoResume;
      delete s.job!.genericRepair;
      s.job!.stopRequested = true;
      s.notice = message;
      transition(s, 'stopped', message, end);
    }
  };
}
