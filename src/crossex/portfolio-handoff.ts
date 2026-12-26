import Decimal from '../vendor/decimal.mjs';
import { autoResumeJob } from './auto-resume.ts';
import { transition } from './execution.ts';
import { requireCurrent } from './guards.ts';
import { conflict, flat, venues, type Ledger } from './ledger.ts';
import { intentSymbol, isValidCrossExSymbol, legacyKoruSymbol, pairKey, resolvePair } from './pair.ts';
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

export async function verifyPortfolioHandoff(input: {
  states: () => Map<string, Ledger>;
  target?: string;
  account: () => Promise<Account>;
  now: () => number;
  pause: (ms: number) => Promise<void>;
}): Promise<(groups: Record<string, Ledger>) => void> {
  const { states, target, account, now, pause } = input;
  const before = states();
  const root = before.get('primary');
  check(root?.binding?.uid && root.binding.fingerprint && root.bindingVersion, portfolioErrors.changed);
  const { uid, fingerprint } = root.binding;
  const expected = new Map<string, Decimal>();
  const signs = new Map<string, string>();
  const clearing = new Set<string>();
  const originals = new Set<string>();
  const at = now();
  function settled(time: number) {
    check(Number.isSafeInteger(time) && time > 0 && at - time >= 10000, '成交或任务刚有变化，请等待至少 10 秒再交接');
  }
  for (const [id, s] of before) {
    const { job, rebalance, adl } = s;
    check(s.binding?.uid === uid && s.binding.fingerprint === fingerprint &&
      s.bindingVersion === root.bindingVersion, portfolioErrors.changed);
    check(!unsettled(s) && !s.reservation && !s.leverage && !adl?.arm && !rebalance?.config.enabled &&
      !s.pendingConflict && !s.pendingIdentityConflict && !s.pendingOrderRegressed && !s.pendingPositive &&
      !s.pendingId && s.pendingAt == null && !s.orderEvidence && !s.iocEvidence && qty(s.pendingFill).isZero() &&
      !s.costs?.maker && !autoResumeJob(s) && job?.status !== 'running' && !job?.hedgeCheck &&
      !s.portfolioAdl?.events.some(e => e.uid === uid && e.conflict));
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
    for (const [symbol, amount] of quantities(s.owned, s.ownedBySymbol)) {
      if (amount.isZero()) continue;
      const leg = pair && [pair.legA, pair.legB].find(l => l.symbol === symbol);
      check(job && leg && amount.gt(0) === (leg.side === 'LONG') &&
        (!signs.has(symbol) || signs.get(symbol) === leg.side), mismatch);
      signs.set(symbol, leg.side);
      if (target === undefined || target === id) clearing.add(id);
      else expected.set(symbol, amount.plus(expected.get(symbol) ?? 0));
    }
  }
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
    const actual = quantities(a.positions, a.positionsBySymbol);
    for (const key of new Set([...actual.keys(), ...expected.keys()])) {
      check((actual.get(key) ?? new D(0)).eq(expected.get(key) ?? 0), mismatch);
    }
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
