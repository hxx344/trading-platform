import type { AdlPool } from '../../../src/crossex/types.ts';
import { stamp } from '../labels.ts';

const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
const RATING: Record<string, string> = { LOW: '低', MEDIUM: '中', HIGH: '高' };

export const compactUsd = (value: number | null | undefined): string => value == null ? '—' : compact.format(value);

export function percent(value: number | null, signed = false): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const pct = value * 100;
  const text = pct.toFixed(Math.abs(pct) >= 100 ? 0 : 2);
  return (signed && Number(text) > 0 ? '+' : '') + (Number(text) === 0 ? '0.00' : text) + '%';
}

export const POOL_LIMIT = 4;

export function poolSymbols(held: readonly string[], pair: readonly string[]): { shown: string[]; total: number } {
  const all = held.length ? [...new Set([...pair.filter(s => held.includes(s)), ...held])] : [...new Set(pair)];
  return { shown: all.slice(0, POOL_LIMIT), total: all.length };
}

export function poolSummary(pool: AdlPool) {
  const { balance, group, contractNotional } = pool;
  return {
    coverage: balance && group && group.notional > 0 ? balance.amount / group.notional : null,
    share: group && contractNotional !== null && group.notional > 0 ? contractNotional / group.notional : null,
    weekChange: balance?.past && balance.past.amount > 0 ? balance.amount / balance.past.amount - 1 : null,
    rating: pool.rating ? RATING[pool.rating.level] ?? pool.rating.level : null,
  };
}

export function poolGroupingText(pool: AdlPool): { text: string; warn: boolean } | null {
  if (pool.grouping === 'scanning') return { text: '正在核对同池合约，约需 2 分钟', warn: false };
  if (pool.grouping === 'failed') return { text: '同池合约核对失败，稍后自动重试', warn: true };
  if (!pool.group) return pool.grouping ? { text: '同池持仓暂无数据', warn: true } : null;
  const { unchecked, checkedAt } = pool.group;
  return {
    text: '同池按余额历史推断 · ' + stamp(checkedAt) + (unchecked ? ' · 另有 ' + unchecked + ' 个合约无法核对，同池持仓可能偏低' : ''),
    warn: unchecked > 0,
  };
}
