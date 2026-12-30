import type { FeeSummary } from '../../../src/crossex/history.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { formatGroupedDecimalFast } from '../shared/fast-format.ts';

export const shareUnit = (base: string) => base === 'KORU' || base === 'EWY';
export const quantityLabel = (base: string) => shareUnit(base) ? '股 ' + base : base;
export const sizeLabel = (base: string) => shareUnit(base) ? '股' : base;

const zhMaxFormatters = new Map<number, Intl.NumberFormat>();

function getZhMaxFormatter(digits: number): Intl.NumberFormat {
  let fmt = zhMaxFormatters.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: digits });
    zhMaxFormatters.set(digits, fmt);
  }
  return fmt;
}

export function num(value: string | number | undefined | null, digits = 4): string {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  const d = Number.isInteger(digits) && digits >= 0 && digits <= 20 ? digits : 4;
  const normalized = Math.abs(parsed) < 0.5 * 10 ** -d ? 0 : parsed;
  if (typeof value === 'string' && value.length >= 16 && normalized !== 0 && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) {
    const text = getZhMaxFormatter(d).format(value.trim() as `${number}`);
    return text === '-0' ? '0' : text;
  }
  return formatGroupedDecimalFast(normalized, 0, d, getZhMaxFormatter(d));
}

export function formatDecimal(
  value: string | number | undefined | null,
  digits = 4,
  opts: { signed?: boolean; minPrecision?: number } = {},
): string {
  if (value == null || value === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(value); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  if (d.isZero()) return '0';
  const abs = d.abs();
  const sign = d.isNegative() ? '-' : opts.signed ? '+' : '';
  let rounded: InstanceType<typeof Decimal>;
  if (digits > 0 && abs.lt(new Decimal(10).pow(-digits))) {
    if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
    const needed = Math.max(-abs.e + 2, opts.minPrecision ?? 0);
    rounded = d.toDecimalPlaces(Math.min(needed, 20));
    if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
  } else {
    rounded = d.toDecimalPlaces(digits);
    if (rounded.isZero()) {
      if (-abs.e > 18) return sign + abs.toSignificantDigits(3).toExponential();
      rounded = d.toDecimalPlaces(Math.min(-abs.e + 2, 20));
      if (rounded.isZero()) return sign + abs.toSignificantDigits(3).toExponential();
    }
  }
  const [intRaw, fracRaw] = rounded.abs().toFixed().split('.');
  const intPart = intRaw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fracPart = fracRaw ? fracRaw.replace(/0+$/, '') : '';
  return sign + intPart + (fracPart ? '.' + fracPart : '');
}

export function formatFee(fee?: string | null, coin?: string | null, feeRate?: string | null): string {
  if (fee == null || fee === '') return '—';
  let d: InstanceType<typeof Decimal>;
  try { d = new Decimal(fee); } catch { return '—'; }
  if (!d.isFinite()) return '—';
  const amountText = formatDecimal(fee, 6);
  if (amountText === '—') return '—';
  const normCoin = typeof coin === 'string' ? coin.trim().toUpperCase() : '';
  const coinText = normCoin ? ' ' + normCoin : d.isZero() ? '' : ' 未知币种';
  let rateText = '';
  if (feeRate != null && feeRate !== '') {
    try {
      const rateDec = new Decimal(feeRate);
      if (rateDec.isFinite()) {
        rateText = ` (${formatDecimal(rateDec.mul(10_000).toFixed(), 2)} bp)`;
      }
    } catch { /* ignore invalid rate */ }
  }
  return amountText + coinText + rateText;
}

export function formatFeeSummary(fee: FeeSummary, emptyZero = true): string {
  const items: Array<{ text: string; negative: boolean }> = [];
  for (const [coin, amount] of Object.entries(fee.byCoin)) {
    const formatted = formatDecimal(amount, 6);
    if (formatted === '—') continue;
    if (formatted.startsWith('-')) {
      items.push({ text: `${formatted.slice(1)} ${coin}`, negative: true });
    } else {
      items.push({ text: `${formatted} ${coin}`, negative: false });
    }
  }
  if (fee.hasUnknownCoin) {
    if (fee.unknownCoinAmount !== null) {
      const formatted = formatDecimal(fee.unknownCoinAmount, 6);
      if (formatted !== '—') {
        if (formatted.startsWith('-')) {
          items.push({ text: `${formatted.slice(1)} 未知币种`, negative: true });
        } else {
          items.push({ text: `${formatted} 未知币种`, negative: false });
        }
      } else {
        items.push({ text: '未知币种', negative: false });
      }
    } else {
      items.push({ text: '未知币种', negative: false });
    }
  }
  if (!items.length) return fee.complete ? (emptyZero ? '0' : '—') : '—';
  const joined = items.map((item, idx) =>
    idx === 0
      ? (item.negative ? '-' : '') + item.text
      : (item.negative ? ' - ' : ' + ') + item.text,
  ).join('');
  return joined + (fee.complete ? '' : '（部分缺费）');
}

export function spreadTone(value: string | null | undefined): 'up' | 'down' | undefined {
  if (value == null || value === '') return undefined;
  try {
    const d = new Decimal(value);
    if (!d.isFinite() || d.isZero()) return undefined;
    return d.gt(0) ? 'up' : 'down';
  } catch { return undefined; }
}
