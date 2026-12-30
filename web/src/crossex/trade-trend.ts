import { entryIdentity } from '../../../src/crossex/entry-identity.ts';
import { parsePairConfig, parseSymbolInfo, VENUE_NAME, type ParsedSymbol } from '../../../src/crossex/pair.ts';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import { priceStepMs, type PriceChart, type PriceLeg, type PriceWindow } from '../../../src/crossex/price-window.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { topSpread } from './spread-series.ts';

// 对齐 entryIdentity 的主盘映射。Hyperliquid 合约尾缀是结算币，不能用来判断价格单位。
function quoteOf({ venue, base, quote }: ParsedSymbol) {
  return venue === 'HYPERLIQUID' && !['HYPE', 'PURR'].includes(base) ? 'USDT' : quote;
}

export function priceUnit(symbol: string) {
  const info = parseSymbolInfo(symbol);
  return info ? quoteOf(info) : null;
}

export function priceLabel(symbol: string) {
  const unit = priceUnit(symbol), settle = parseSymbolInfo(symbol)?.quote;
  if (!unit) return '—';
  return unit === settle ? unit : unit + '（' + settle + ' 结算）';
}

export function tradeIdentity(input: PairConfig) {
  let pair: PairConfig;
  try { pair = parsePairConfig(input); } catch { return null; }
  if (pair.legA.side === pair.legB.side || pair.ratioMode !== 'qty' || input.navQtyRatio != null || input.indexQtyRatio != null) return null;
  const a = parseSymbolInfo(pair.legA.symbol)!, b = parseSymbolInfo(pair.legB.symbol)!;
  const unit = quoteOf(a);
  if (unit !== quoteOf(b)) return null;
  const sizes = pepeHedge(pair);
  if (!sizes) {
    if (pair.ratio !== '1' || a.base !== b.base) return null;
    const left = entryIdentity(a.venue, a.base, a.quote), right = entryIdentity(b.venue, b.base, b.quote);
    if (!left || !right || left.equity !== right.equity) return null;
  }
  const reverse = pair.legA.side === 'SHORT';
  return {
    a, b, unit, reverse, sizes, base: sizes ? 'PEPE' : a.base,
    long: VENUE_NAME[reverse ? b.venue : a.venue], short: VENUE_NAME[reverse ? a.venue : b.venue],
  };
}

export type TradeIdentity = NonNullable<ReturnType<typeof tradeIdentity>>;
export type TradePoint = { time: number; long?: number; short?: number; spread?: number };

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
  const rows: TradePoint[] = [];
  // 先构造完整时间格。单腿缺失只中断该腿及价差，不能用前值或同时段的另一腿补齐。
  for (let time = chart.from + step; time <= chart.to; time += step) {
    const long = (pair.reverse ? b : a).get(time), short = (pair.reverse ? a : b).get(time);
    const spread = long && short ? Number(topSpread(String(short), String(long))) : undefined;
    if (spread !== undefined && !Number.isFinite(spread)) throw new Error('收盘价差无效');
    rows.push({ time, long, short, spread });
  }
  const errors = [chart.a.error && VENUE_NAME[pair.a.venue] + ' ' + chart.a.error,
    chart.b.error && VENUE_NAME[pair.b.venue] + ' ' + chart.b.error].filter(Boolean);
  return { rows, at: chart.at, to: chart.to, step, error: errors.join(' · ') };
}

export type TradeHistory = ReturnType<typeof tradeHistory>;
