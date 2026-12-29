import Decimal from '../vendor/decimal.mjs';
import { autoResumeJob } from './auto-resume.ts';
import { transition } from './execution.ts';
import { requireCurrent, residualInfo } from './guards.ts';
import { conflict, flat, venues, type Ledger } from './ledger.ts';
import { intentSymbol, isLegacyExecution, isValidCrossExSymbol, legacyKoruSymbol, pairKey, resolvePair } from './pair.ts';
import { portfolioErrors } from './portfolio-policy.ts';
import { unsettled } from './portfolio-risk.ts';
import type { Account } from './types.ts';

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

function ownership(before: Map<string, Ledger>, target: string | undefined, at: number, conflictRead: boolean) {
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
    check((hedge ? !unsettled({ ...s, inBatch: false, job: { ...job!, pendingHedge: null } })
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
  account: () => Promise<Account>;
  now: () => number;
  pause: (ms: number) => Promise<void>;
}): Promise<(groups: Record<string, Ledger>) => void> {
  const { states, target, account, now, pause } = input;
  const before = states();
  const { uid, expected, clearing } = ownership(before, target, now(), false);
  check(clearing.size, portfolioErrors.changed);
  const baseline = new Map([...before].map(([id, s]) => [id, JSON.stringify(s)]));
  function unchanged(groups: Map<string, Ledger>) {
    check(groups.size === baseline.size && [...groups].every(([id, s]) =>
      baseline.get(id) === JSON.stringify(s)), portfolioErrors.changed);
  }
  async function read() {
    unchanged(states());
    const start = now();
    const a = await account();
    requireCurrent(a, now());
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
    const end = now();
    check(end >= second.at && end - second.at < 6000, '交接前第二次空仓读数已过期，请重新核对');
    const message = (target === undefined ? '整户已在外部全平' : '本组已在外部平仓，保留其他组合归属') +
      '，两次全户实仓复核 ' + first.at + ' / ' + second.at;
    for (const id of clearing) {
      const s = groups[id]!;
      s.owned = flat();
      s.ownedBySymbol = {};
      s.inBatch = false;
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
