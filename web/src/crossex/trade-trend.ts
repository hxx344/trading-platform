import { parseSymbolInfo, VENUE_NAME } from '../../../src/crossex/pair.ts';
import { historyIdentity, quoteOf } from '../../../src/crossex/price-identity.ts';
import { PRICE_FX_SYMBOL, priceStepMs, type PriceChart, type PriceLeg, type PriceWindow } from '../../../src/crossex/price-window.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { topSpread } from './spread-series.ts';

export function priceUnit(symbol: string) {
  const info = parseSymbolInfo(symbol);
  return info ? quoteOf(info) : null;
}

export function priceLabel(symbol: string) {
  const unit = priceUnit(symbol), settle = parseSymbolInfo(symbol)?.quote;
  if (!unit) return '—';
  return unit === settle ? unit : unit + '（' + settle + ' 结算）';
}

// 实时一档与组合列表没有同步的现货汇率，仍只接受相同报价单位。
export function tradeIdentity(input: PairConfig) {
  const identity = historyIdentity(input);
  return identity?.fxSide ? null : identity;
}

export type TradeIdentity = NonNullable<ReturnType<typeof historyIdentity>>;
export type TradePoint = { time: number; long?: number; short?: number; spread?: number; usdc?: number; fx?: number };

function closes(leg: PriceLeg, symbol: string, chart: PriceChart, units = 1) {
  const { from, to, intervalMs } = chart;
  if (leg?.symbol !== symbol || !Array.isArray(leg.points) || leg.points.length > (to - from) / intervalMs
    || (leg.error !== undefined && (typeof leg.error !== 'string' || !leg.error || leg.points.length))) {
    throw new Error('成交行情与所选合约不匹配');
  }
  const prices = new Map<number, number>();
  for (const point of leg.points) {
    if (!point || !Number.isSafeInteger(point.time) || point.time <= from || point.time > to || point.time % intervalMs
      || prices.has(point.time) || !Number.isFinite(point.close) || point.close <= 0) throw new Error('成交行情时间或价格无效');
    const value = units === 1 ? point.close : new Decimal(point.close).div(units).toNumber();
    if (value <= 0) throw new Error('成交行情换算后价格无效');
    prices.set(point.time, value);
  }
  return prices;
}

export function tradeHistory(raw: unknown, pair: TradeIdentity, minutes: PriceWindow) {
  const chart = raw as PriceChart;
  const step = priceStepMs(minutes);
  if (chart?.minutes !== minutes || chart.intervalMs !== step || !Number.isSafeInteger(chart.at) || chart.at > 8.64e15
    || chart.to !== Math.floor(chart.at / step) * step || chart.from !== chart.to - minutes * 60_000 || chart.from <= 0) {
    throw new Error('成交行情时间范围不匹配');
  }
  const a = closes(chart.a, pair.a.symbol, chart, pair.sizes?.a);
  const b = closes(chart.b, pair.b.symbol, chart, pair.sizes?.b);
  const rates = pair.fxSide && chart.fx ? closes(chart.fx, PRICE_FX_SYMBOL, chart) : undefined;
  const rows: TradePoint[] = [];
  // 先构造完整时间格。单腿缺失只中断该腿及价差，不能用前值或同时段的另一腿补齐。
  for (let time = chart.from + step; time <= chart.to; time += step) {
    const point: TradePoint = { time, long: (pair.reverse ? b : a).get(time), short: (pair.reverse ? a : b).get(time) };
    if (pair.fxSide) {
      point.usdc = point[pair.fxSide];
      point.fx = rates?.get(time);
      const converted = point.usdc && point.fx ? new Decimal(point.usdc).times(point.fx).toNumber() : undefined;
      if (converted != null && (!Number.isFinite(converted) || converted <= 0)) throw new Error('成交行情换算后价格无效');
      point[pair.fxSide] = converted;
    }
    point.spread = point.long && point.short ? Number(topSpread(String(point.short), String(point.long))) : undefined;
    if (point.spread !== undefined && !Number.isFinite(point.spread)) throw new Error('收盘价差无效');
    rows.push(point);
  }
  const errors = [chart.a.error && VENUE_NAME[pair.a.venue] + ' ' + chart.a.error,
    chart.b.error && VENUE_NAME[pair.b.venue] + ' ' + chart.b.error,
    pair.fxSide && !rates?.size && 'USDC/USDT ' + (chart.fx?.error || '暂无同期现货收盘价')].filter(Boolean);
  return { rows, at: chart.at, to: chart.to, step, error: errors.join(' · ') };
}

export type TradeHistory = ReturnType<typeof tradeHistory>;
