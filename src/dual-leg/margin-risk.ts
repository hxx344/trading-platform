import Decimal from '../vendor/decimal.mjs';
import type { NativeBalanceView } from './native-portfolio.ts';

type Value = string | number | null | undefined;
type Side = 'long' | 'short';
export type RiskLevel = 'normal' | 'warn' | 'danger';
const number = (v: Value) => v == null || (typeof v === 'string' && !v.trim()) || !Number.isFinite(Number(v)) ? null : Number(v);
const pct = (x: number | null) => x === null ? '待核' : x.toFixed(2) + '%';

export function distance(mark: Value, liquidation: Value, side: Side) {
  const m = number(mark), l = number(liquidation);
  if (m === null || l === null || m <= 0 || l <= 0) return null;
  return new Decimal(side === 'long' ? mark! : liquidation!).minus(side === 'long' ? liquidation! : mark!)
    .times(100).div(mark!).toNumber();
}

export function distanceText(mark: Value, liquidation: Value, side: Side) {
  return '距强平 ' + pct(distance(mark, liquidation, side));
}

export interface MarginNumbers {
  equity: Value;
  initialMargin: Value;
  maintMargin: Value;
  initialRate?: Value;
  maintenanceRate?: Value;
  currency: string;
  available?: Value;
  availableScope?: 'main';
}

// 估算静态敞口下恢复到 IM 65%、MM 50% 所缺的有效权益。全户只算一次，不分摊到组合。
export function marginRisk(input: MarginNumbers) {
  const eq = number(input.equity), initial = number(input.initialMargin), maintenance = number(input.maintMargin);
  const usage = (margin: number | null, reciprocal: Value) => {
    if (margin === null || margin < 0 || eq === null) return null;
    if (margin === 0) return 0;
    const rate = number(reciprocal);
    return Math.max(eq > 0 ? new Decimal(margin).times(100).div(eq).toNumber() : 100,
      rate === null ? 0 : rate > 0 ? new Decimal(100).div(rate).toNumber() : 100);
  };
  const available = number(input.available);
  const estimated = input.availableScope !== 'main' && initial === null && eq !== null && available !== null;
  const im = usage(estimated ? Math.max(0, new Decimal(eq).minus(available).toNumber()) : initial, input.initialRate);
  const mm = usage(maintenance, input.maintenanceRate);
  const level: RiskLevel = (im ?? 0) >= 85 || (mm ?? 0) >= 75 ? 'danger'
    : (im ?? 0) >= 70 || (mm ?? 0) >= 55 ? 'warn' : 'normal';
  const gap = eq === null || im === null || mm === null || initial === null || maintenance === null ? null
    : Math.max(0, Math.max(initial, eq * im / 100) / 0.65 - eq, Math.max(maintenance, eq * mm / 100) / 0.5 - eq);
  const text = (estimated ? '按可用额估算占用 ' : '初始占用 ') + pct(im) + ' · 维持占用 ' + pct(mm) + (gap === null
    ? ' · 权益缺口待核' : gap > 0 ? ' · 按当前仓位降至 65% / 50% 估需增加有效权益 ' +
      (Math.ceil(gap * 100) / 100).toFixed(2) + ' ' + input.currency : '');
  return { im, mm, level, gap, text, estimated };
}

export function nativeRiskText(balance: NativeBalanceView) {
  return marginRisk(balance).text;
}
