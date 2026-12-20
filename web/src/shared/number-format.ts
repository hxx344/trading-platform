// 复制自 project-aggregation 工作台 modules/aster/dashboard/lib/number-format.ts（提交 b2fae14），只取 formatNumber。
import { formatGroupedDecimalFast } from './fast-format.ts';

const formatters = new Map<number, Intl.NumberFormat>();

export function formatNumber(value?: string | number | null, digits = 2) {
  if (
    value == null ||
    (typeof value === 'string' && value.trim() === '')
  )
    return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  let formatter = formatters.get(digits);
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-US', {
      maximumFractionDigits: digits,
      minimumFractionDigits: digits,
    });
    formatters.set(digits, formatter);
  }
  return formatGroupedDecimalFast(parsed, digits, digits, formatter);
}
