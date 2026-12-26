import { disarmAdl } from './adl-outcome.ts';
import type { Ledger } from './ledger.ts';
import { DEFAULT_REBALANCE_CONFIG, koreaPair, PAIR_PRESETS, pairKey, resolvePair } from './pair.ts';
import type { PairConfig, RebalanceState } from './types.ts';

export const emptyRebalanceState = (): RebalanceState => ({
  config: { ...DEFAULT_REBALANCE_CONFIG },
  lastAutoNyDate: null,
  lastAutoAt: null,
  lastResult: null,
  pending: null,
  cooldownUntil: null,
  consecutiveZeroFills: 0,
});

type Daily = NonNullable<RebalanceState['daily']>;
export type DailyBudgets = Record<string, Daily>;
const key = (uid: string, pair: PairConfig) => JSON.stringify([uid, pairKey(pair)]);
const current = (s: Ledger) => s.activePair ?? s.rebalance?.pending?.pair ?? (s.job && resolvePair(s.job.plan));

export function readBudget(budgets: DailyBudgets, uid: string | undefined, pair: PairConfig, date: string) {
  const value = uid ? budgets[key(uid, pair)] : undefined;
  return value?.date === date ? { ...value } : undefined;
}

// 旧版仅 KORU/EWY 使用加仓额，解绑后可能只剩 dailyByUid，已无 activePair。
// 迁入私有根记录后不再把一组的 dailyByUid 带到另一个组合。
export function importBudgets(budgets: DailyBudgets, s: Ledger) {
  const reb = s.rebalance;
  if (!reb?.dailyByUid && !reb?.daily) return;
  const pair = current(s) ?? PAIR_PRESETS.find(koreaPair)!;
  for (const [uid, value] of Object.entries(reb.dailyByUid ?? {})) budgets[key(uid, pair)] ??= { ...value };
  if (s.binding && reb.daily) budgets[key(s.binding.uid, pair)] = { ...reb.daily };
  delete reb.dailyByUid;
}

// 只改新草稿。根记录与意图、成交、移除或切换组合共用同一 SQLite 事务。
export function syncBudget(budgets: DailyBudgets, s: Ledger, date: string, previous?: Ledger) {
  if (!s.rebalance?.dailyByUid && !s.rebalance?.daily && !Object.keys(budgets).length) return;
  const pair = current(s), uid = s.binding?.uid;
  const old = previous && current(previous);
  const same = previous && old && pair && previous.binding?.uid === uid && pairKey(old) === pairKey(pair);
  if (s.rebalance?.dailyByUid && !previous?.binding) importBudgets(budgets, s);
  if (s.rebalance) {
    delete s.rebalance.dailyByUid;
    if (!same && previous?.rebalance?.daily) delete s.rebalance.daily;
  }
  if (!uid || !pair) return;
  const daily = s.rebalance?.daily;
  if (daily?.date === date) budgets[key(uid, pair)] = { ...daily };
  else {
    const saved = readBudget(budgets, uid, pair, date);
    if (saved) (s.rebalance ??= emptyRebalanceState()).daily = saved;
  }
}

export function applyPortfolioStop(s: Ledger, at: number, primary = false) {
  const reason = '上次急停时账本写入失败，已停止全部计划，请按原号核对在途委托';
  if (primary) s.portfolioStopEpoch = Math.max(s.portfolioStopEpoch ?? 0, at) + 1;
  if (s.rebalance) {
    s.rebalance.config.enabled = false;
    delete s.rebalance.authorization;
  }
  disarmAdl(s, reason);
  s.notice = reason;
  if (!s.job) return;
  const job = s.job;
  delete job.autoResume;
  job.stopRequested = true;
  if (s.inBatch || job.pending || job.ioc || job.pendingHedge) job.status = 'review';
  else if (job.status === 'running' || job.status === 'paused') job.status = 'stopped';
  job.nextAt = null;
  job.updatedAt = at;
  job.message = reason;
}
