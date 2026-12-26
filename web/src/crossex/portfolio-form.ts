import { pairKey, resolvePair } from '../../../src/crossex/pair.ts';
import type { PairConfig, PortfolioLimits, PortfolioRow, State } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';

export type PortfolioChange =
  | { action: 'save' | 'remove'; pair: PairConfig }
  | { action: 'limits'; limits: PortfolioLimits }
  | { action: 'pause-opens' | 'halt' };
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
  return row.pending || row.residual || row.adl || row.rebalance ||
    Boolean(row.job && (['running', 'paused', 'review'].includes(row.job.status) ||
      row.job.pending || row.job.ioc || row.job.pendingHedge)) ||
    [row.ownedA, row.ownedB, row.reservedUsd].some(q => !new Decimal(q).isZero());
}

export function portfolioQuote(row: PortfolioRow, now: number) {
  if (row.at == null || !Number.isSafeInteger(row.at)) return 'missing';
  if (row.at > now + 1000 || now - row.at >= 6000) return 'stale';
  return row.spreadBps == null ? 'missing' : 'fresh';
}
