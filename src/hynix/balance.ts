// The two SK hynix legs one account holds on one venue, compared by USDT notional (docs/hynix.md section 7). The ADR and
// the ordinary share hedge equal notional, so what is left unhedged is the difference of the two legs' notional, not of
// their units. Pure and exact: the page view, the alert and the executor's rebalance preview all compute it here.
import { cmp, decimal } from '../decimal.ts';
import { exactKeys, reject } from '../contracts.ts';
import type { PairBalance } from '../legs/pair-balance.ts';
export { pairBalance, rebalanceOrder, rebalanceStillFits, type BalanceLeg, type HeldContract, type PairBalance, type RebalanceMethod, type RebalanceOrder } from '../legs/pair-balance.ts';

/** Percent of the larger leg's notional, and USDT. A gap under minGapUsdt is left alone whatever its percent. */
export interface BalanceSettings { rebalancePercent: string; hardPercent: string; minGapUsdt: string }
export const DEFAULT_BALANCE_SETTINGS: Readonly<BalanceSettings> = Object.freeze({ rebalancePercent: '2', hardPercent: '5', minGapUsdt: '50' });
const PERCENT = /^(0|[1-9]\d?)(\.\d{1,2})?$/, USDT = /^(0|[1-9]\d{0,5})(\.\d{1,2})?$/;

/** 0.1 ≤ rebalancePercent < hardPercent ≤ 50 (two decimals), 0 ≤ minGapUsdt ≤ 100000 (two decimals). */
export function parseBalanceSettings(value: unknown): BalanceSettings {
  const raw = exactKeys(value, ['rebalancePercent', 'hardPercent', 'minGapUsdt']);
  const field = (input: unknown, pattern: RegExp, name: string): string => typeof input === 'string' && pattern.test(input) ? decimal(input) : reject('invalid_value', `${name}无效`);
  const rebalancePercent = field(raw.rebalancePercent, PERCENT, '调平线（%）'), hardPercent = field(raw.hardPercent, PERCENT, '硬上限（%）'), minGapUsdt = field(raw.minGapUsdt, USDT, '最小差额（USDT）');
  if (cmp(rebalancePercent, '0.1') < 0) reject('invalid_value', '调平线不能低于 0.1%');
  if (cmp(hardPercent, '50') > 0) reject('invalid_value', '硬上限不能高于 50%');
  if (cmp(rebalancePercent, hardPercent) >= 0) reject('invalid_value', '调平线须低于硬上限');
  if (cmp(minGapUsdt, '100000') > 0) reject('invalid_value', '最小差额不能高于 100000 USDT');
  return { rebalancePercent, hardPercent, minGapUsdt };
}

export type BalanceLevel = 'ok' | 'rebalance' | 'hard';
/** ok within the rebalance line or under the minimum gap; rebalance above the line; hard above the hard limit or unpaired. */
export function balanceLevel(balance: PairBalance, settings: BalanceSettings): BalanceLevel {
  if (balance.status === 'none') return 'ok';
  if (balance.status === 'unpaired') return 'hard';
  if (cmp(balance.gap, settings.minGapUsdt) < 0) return 'ok';
  return cmp(balance.percent, settings.hardPercent) > 0 ? 'hard' : cmp(balance.percent, settings.rebalancePercent) > 0 ? 'rebalance' : 'ok';
}
