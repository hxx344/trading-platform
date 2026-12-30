import { accountPosFor, baseCoinOf, isLegacyExecution, pairKey, quoteCoinOf, resolvePair, VENUE_NAME } from '../../../src/crossex/pair.ts';
import type { PairConfig, PortfolioLimits, PortfolioRow, State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { tradeIdentity } from './trade-trend.ts';
import { RECONCILED_NOTICE, verifiedLeverageNotice } from './crossex-display.ts';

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

const hasPosition = (row: PortfolioRow) => !new Decimal(row.ownedA).isZero() || !new Decimal(row.ownedB).isZero();
export const heldRows = (state: State) => state.portfolio?.pairs.filter(hasPosition) ?? [];

export function portfolioTitle(pair: PairConfig) {
  const legs = [pair.legA, pair.legB].map(leg =>
    VENUE_NAME[leg.venue] + ' ' + baseCoinOf(leg.symbol) + '/' + quoteCoinOf(leg.symbol) + (leg.side === 'LONG' ? ' 多' : ' 空'));
  return legs.join('、') + (pair.ratioMode === 'qty' ? ' 数量' : ' 名义') + ' 1:' + pair.ratio;
}

const endedTask = (job: PortfolioRow['job']) => job?.status === 'completed' || job?.status === 'stopped';
const pendingTask = (job: PortfolioRow['job']) => !!(job?.pending || job?.ioc || job?.pendingHedge || job?.hedgeCheck);
export const settledTask = (job: PortfolioRow['job']) => endedTask(job) && !pendingTask(job);

// 仅供页面分组。保留后端原行和任务，切换、移除、平仓及全部停发仍核对完整快照。
export function portfolioItem(row: PortfolioRow, routineRow?: PortfolioRow) {
  const job = endedTask(row.job) ? null : row.job;
  const routine = row === routineRow && !!job?.pending && job.status === 'running' && !row.residual && !row.pendingLeverage;
  const pending = !routine && (row.pending || pendingTask(row.job));
  const issue = [row.pendingLeverage && '杠杆未决', pending && '未决', row.residual && '残腿'].filter(Boolean).join(' · ');
  // 最近一次成功回执不是本次未决的原因。保留原始行供操作记录和业务校验读取。
  const reason = row.notice === RECONCILED_NOTICE ||
    verifiedLeverageNotice({ notice: row.notice, activePair: row.pair, pendingLeverage: null }) ? null : row.notice;
  return { row, job, held: hasPosition(row), issue, routine, reason, attention: !!issue || job?.status === 'review' };
}

export type PortfolioItem = ReturnType<typeof portfolioItem>;

export function portfolioLists(pairs: PortfolioRow[], routineRow?: PortfolioRow) {
  const current: PortfolioItem[] = [], history: PortfolioRow[] = [];
  for (const row of pairs) {
    if (settledTask(row.job) && !portfolioOccupied(row) && !row.dividendOwned) history.push(row);
    else current.push(portfolioItem(row, routineRow));
  }
  return { current, history };
}

export function handoffReady(state: State, target?: string) {
  let waiting = false;
  // 只限服务端已核对过只减终态的本组。不能借整户交接或另一组的确认释放该批预留。
  const flatKoru = !!target && state.flatKoruHandoff && matchesPortfolio(state, target);
  if (flatKoru && (!state.account || state.accountError || state.portfolio?.handoffVersion == null ||
      state.job?.status !== 'review' || state.job.autoResume || state.job.pendingHedge || !isLegacyExecution(state.job.plan) ||
      heldRows(state).length || !state.portfolio.pairs.some(r => r.key === target && r.job?.id === state.job?.id &&
        r.revision === state.revision && r.pending) ||
      [state.owned, state.ownedBySymbol, state.account.positions, state.account.positionsBySymbol]
        .some(map => Object.values(map ?? {}).some(q => !new Decimal(q).isZero())))) return false;
  return !state.pendingConflict && !state.iocConflict && !state.pendingLeverage && !state.autoRecovering &&
    !state.rebalance?.pending && !state.account?.openOrders.length && !state.portfolio?.pairs.some(row => {
      const job = row.job;
      // pending 也包括核清首腿后停下的待补差额。授权已清且无在途原单时允许申请，服务仍须双读全户实仓。
      const stoppedHedge = !waiting && (!target || target === row.key) && job?.pendingHedge && job.stopRequested &&
        !job.autoResume && !job.pending && !job.ioc && (job.status === 'review' || job.status === 'stopped') &&
        isLegacyExecution(job.plan);
      if (stoppedHedge) waiting = true;
      return job?.status === 'running' || job?.pending || job?.ioc || job?.hedgeCheck ||
        (flatKoru && row.key !== target && job && !endedTask(job)) ||
        ((row.pending || job?.pendingHedge || !new Decimal(row.reservedUsd).isZero()) && !stoppedHedge &&
          !(flatKoru && row.key === target && !job?.pendingHedge)) ||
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
  if (row.at == null || !Number.isSafeInteger(row.at) || !tradeIdentity(row.pair)) return 'missing';
  if (row.at > now + 1000 || now - row.at >= 6000) return 'stale';
  return row.spreadBps == null ? 'missing' : 'fresh';
}
