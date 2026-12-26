import { accountPosFor, isLegacyExecution, pairKey, resolvePair } from '../../../src/crossex/pair.ts';
import type { PairConfig, PortfolioLimits, PortfolioRow, State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';

export type PortfolioChange =
  | { action: 'save' | 'remove'; pair: PairConfig }
  | { action: 'limits'; limits: PortfolioLimits }
  | { action: 'pause-opens' | 'halt' | 'handoff-flat' };
export type LimitsDraft = Omit<PortfolioLimits, 'concurrency'> & { concurrency: string };

export function parsePortfolioLimits(draft: LimitsDraft): { limits: PortfolioLimits } | { error: string } {
  const concurrency = draft.concurrency.trim();
  if (!/^[1-8]$/.test(concurrency)) return { error: '同时发单组数须为 1 至 8 的整数' };
  function amount(raw: string) {
    const value = raw.trim();
    if (!/^\d{1,13}(?:\.\d{1,2})?$/.test(value)) return null;
    const n = new Decimal(value);
    return n.lte('1000000000000') ? n.toFixed() : null;
  }
  const maxTotalUsd = amount(draft.maxTotalUsd), maxPairUsd = amount(draft.maxPairUsd);
  if (maxTotalUsd === null || maxPairUsd === null) {
    return { error: '名义限额须为 0 至 1,000,000,000,000 USD，最多两位小数' };
  }
  return { limits: { concurrency: Number(concurrency), maxTotalUsd, maxPairUsd } };
}

// 同合约的不同方向、配比也是不同组合。旧版单任务接口不提供组合投影。
export function matchesPortfolio(state: State, key: string): boolean {
  return !state.portfolio || Boolean(state.activePair && pairKey(state.activePair) === key &&
    (!state.job || pairKey(resolvePair(state.job.plan)) === key));
}

export function portfolioOccupied(row: PortfolioRow) {
  return row.pendingLeverage || row.pending || row.residual || row.adl || row.rebalance ||
    Boolean(row.job && (['running', 'paused', 'review'].includes(row.job.status) ||
      row.job.pending || row.job.ioc || row.job.pendingHedge)) ||
    [row.ownedA, row.ownedB, row.reservedUsd].some(q => !new Decimal(q).isZero());
}

export const heldRows = (state: State) => state.portfolio?.pairs.filter(row =>
  !new Decimal(row.ownedA).isZero() || !new Decimal(row.ownedB).isZero()) ?? [];

export function handoffReady(state: State, target?: string) {
  let waiting = false;
  return !state.pendingConflict && !state.iocConflict && !state.pendingLeverage && !state.autoRecovering &&
    !state.rebalance?.pending && !state.account?.openOrders.length && !state.portfolio?.pairs.some(row => {
      const job = row.job;
      // pending 也包括核清首腿后停下的待补差额。授权已清且无在途原单时允许申请，服务仍须双读全户实仓。
      const stoppedHedge = !waiting && (!target || target === row.key) && job?.pendingHedge && job.stopRequested &&
        !job.autoResume && !job.pending && !job.ioc && (job.status === 'review' || job.status === 'stopped') &&
        isLegacyExecution(job.plan);
      if (stoppedHedge) waiting = true;
      return job?.status === 'running' || job?.pending || job?.ioc || job?.hedgeCheck ||
        ((row.pending || job?.pendingHedge || !new Decimal(row.reservedUsd).isZero()) && !stoppedHedge) ||
        row.pendingLeverage || row.adl || row.rebalance;
    });
}

export function showAccountHandoff(state: State) {
  const held = heldRows(state);
  if (held.length < 2 || !handoffReady(state)) return false;
  return !!state.accountError || !state.account || held.some(row => row.residual || row.job?.status === 'review' ||
    (row.key === (state.activePair && pairKey(state.activePair)) &&
      [row.pair.legA, row.pair.legB].every(leg => new Decimal(accountPosFor(state.account!, leg.symbol)).isZero())));
}

export const handoffVersion = (state: State) => state.portfolio?.handoffVersion ?? state.portfolio?.version;

export function sameHandoff(before: State, after: State | null) {
  return !!after && before.sessionScope === after.sessionScope && before.bindingVersion === after.bindingVersion &&
    before.revision === after.revision && handoffVersion(before) === handoffVersion(after) &&
    before.portfolio?.version === after.portfolio?.version &&
    before.portfolio?.pairs.length === after.portfolio?.pairs.length &&
    (before.portfolio?.pairs.every(r => after.portfolio?.pairs.some(p => p.key === r.key && p.revision === r.revision &&
      p.ownedA === r.ownedA && p.ownedB === r.ownedB && p.job?.id === r.job?.id)) ?? true);
}

export function portfolioQuote(row: PortfolioRow, now: number) {
  if (row.at == null || !Number.isSafeInteger(row.at)) return 'missing';
  if (row.at > now + 1000 || now - row.at >= 6000) return 'stale';
  return row.spreadBps == null ? 'missing' : 'fresh';
}
