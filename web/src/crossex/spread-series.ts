import Decimal from '../../../src/vendor/decimal.mjs';
import type { Book } from '../../../src/crossex/market.ts';
import { parseSymbolInfo } from '../../../src/crossex/pair.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import { PRICE_HOUR_MS, validatePerpetualPriceHistory, type PriceHistoryDays } from '../../../src/vendor/perpetual-price-history.ts';
import { pepeHedge } from '../../../src/crossex/pepe.ts';
import { BINANCE_PEPE, OKX_PEPE } from '../../../src/live/pepe-units.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';

export const LIVE_WINDOW = 15 * 60_000;

export function spreadPair({ legA, legB, ratioMode, ratio }: PairConfig) {
  const a = parseSymbolInfo(legA.symbol), b = parseSymbolInfo(legB.symbol);
  if (!a || !b || a.venue !== legA.venue || b.venue !== legB.venue || a.quote !== b.quote || a.symbol === b.symbol) return null;
  const raw = { a, b, history: null, reverse: false };
  // 异标的或非等量多空仅对比每单位中间价，不能当作开平仓价差。
  const sizes = pepeHedge({ legA, legB, ratioMode, ratio });
  if (sizes) {
    const reverse = legA.side === 'SHORT';
    const bn = 'binance:' + BINANCE_PEPE, ok = 'okx:' + OKX_PEPE;
    const longBn = (a.venue === 'BINANCE') !== reverse;
    return { a, b, reverse, history: { base: 'PEPE', longKey: longBn ? bn : ok, shortKey: longBn ? ok : bn } };
  }
  if (a.base !== b.base) return raw;
  const left = entryIdentity(a.venue, a.base, a.quote), right = entryIdentity(b.venue, b.base, b.quote);
  if (!left || !right || left.equity !== right.equity) return null;
  if (legA.side === legB.side || ratioMode !== 'qty' || !new Decimal(ratio).eq(1)) return raw;
  const reverse = legA.side === 'SHORT';
  const keyA = a.venue.toLowerCase() + ':' + left.native;
  const keyB = b.venue.toLowerCase() + ':' + right.native;
  const history = {
    base: left.equity ? 'EQUITY:' + left.equity : a.base,
    longKey: reverse ? keyB : keyA, shortKey: reverse ? keyA : keyB,
  };
  return { a, b, history, reverse };
}

type HistoryPair = NonNullable<NonNullable<ReturnType<typeof spreadPair>>['history']>;

function spread(sell?: string, buy?: string) {
  if (!sell || !buy) return undefined;
  try {
    const s = new Decimal(sell);
    const b = new Decimal(buy);
    if (!s.isFinite() || !b.isFinite() || b.lte(0) || s.lte(0)) return undefined;
    const delta = s.minus(b);
    return { bp: delta.times(10000).div(b).toFixed(8), price: delta.toNumber() };
  } catch {
    return undefined;
  }
}

function unitPrice(price?: string, size = 1) {
  return price && size !== 1 ? new Decimal(price).div(size).toFixed() : price;
}

export function topSpread(sell?: string, buy?: string, sellSize = 1, buySize = 1) {
  return spread(unitPrice(sell, sellSize), unitPrice(buy, buySize))?.bp;
}

export type SpreadPoint = {
  time: number;
  open?: number; close?: number; difference?: number;
  openPrice?: number; closePrice?: number; differencePrice?: number;
  first?: string; second?: string; firstBid?: string; secondAsk?: string;
};

export function spreadUnit(p: SpreadPoint, unit: string): SpreadPoint {
  if (unit === 'bp' || p.first == null) return p;
  return p.open != null ? { ...p, open: p.openPrice, close: p.closePrice } : { ...p, difference: p.differencePrice ?? p.difference };
}
export type Trail = { rows: SpreadPoint[]; last?: SpreadPoint; gap: boolean; seenA?: number; seenB?: number };

// 工作台长窗口保留时间、两腿开仓价、价差和断点，每 15 秒一格，最多 5760 格。
// 格内发生断流时保留空格，不能用恢复后的样本抹去缺口。
export function extendOpenSeries(rows: SpreadPoint[], point: SpreadPoint, interrupted: boolean) {
  const bin = (time: number) => Math.floor(time / 15_000);
  const last = rows.at(-1);
  if (last && point.time <= last.time) return rows;
  // 短窗口恰好清空时，无法从上一格读取断点。
  if (last && point.time - last.time >= LIVE_WINDOW) interrupted = true;
  if (last && bin(last.time) === bin(point.time)) {
    if (!interrupted || last.open == null) return rows;
    return [...rows.slice(0, -1), { time: last.time }];
  }
  const next = rows.filter(p => bin(point.time) - bin(p.time) < 5760);
  if (last && interrupted && last.open != null && bin(point.time) > bin(last.time) + 1) {
    next.push({ time: (bin(point.time) - 1) * 15_000 });
  } else if (last && interrupted && last.open != null && next.length) {
    next[next.length - 1] = { time: last.time };
  }
  next.push({ time: point.time, open: point.open, first: point.first, second: point.second });
  return next;
}

// 调用方先经 displayBook 核对规格、撤盘和时效。以两腿中较新的源时刻落点，
// 每秒保留首个有效样本。只重绘页面、改变委托量或收到同一盘口时不增加样本。
export function recordSpread(previous: Trail, a: Book | null, b: Book | null, reverse: boolean, raw: boolean, paused = false, history?: HistoryPair | null): Trail {
  // 同秒的后续帧、单腿更新也要推进各腿时钟，防止断流时回退到较旧的 REST 报价。
  const seenA = Math.max(previous.seenA ?? 0, a?.at ?? 0);
  const seenB = Math.max(previous.seenB ?? 0, b?.at ?? 0);
  const trail = seenA === previous.seenA && seenB === previous.seenB ? previous : { ...previous, seenA, seenB };
  const { last, rows } = trail;
  const pause = () => trail.gap ? trail : { ...trail, gap: true };
  if (paused || !a || !b || a.at < seenA || b.at < seenB || Math.abs(a.at - b.at) > 2000) return pause();
  const time = Math.max(a.at, b.at);
  const [first, second] = reverse ? [b, a] : [a, b];
  const size1 = history?.longKey === 'binance:' + BINANCE_PEPE ? 1000 : 1;
  const size2 = history?.shortKey === 'binance:' + BINANCE_PEPE ? 1000 : 1;
  const bid = unitPrice(first.bids[0]?.[0], size1), ask = unitPrice(first.asks[0]?.[0], size1);
  const bid2 = unitPrice(second.bids[0]?.[0], size2), ask2 = unitPrice(second.asks[0]?.[0], size2);
  if (!bid || !ask || !bid2 || !ask2 || new Decimal(bid).gt(ask) || new Decimal(bid2).gt(ask2)) return pause();
  const point: SpreadPoint = { time };
  if (raw) {
    const midA = new Decimal(bid).plus(ask).div(2), midB = new Decimal(bid2).plus(ask2).div(2);
    point.difference = midA.minus(midB).toNumber();
    point.first = midA.toFixed();
    point.second = midB.toFixed();
  } else {
    const open = spread(bid2, ask), close = spread(bid, ask2);
    if (!open || !close) return pause();
    point.open = Number(open.bp);
    point.close = Number(close.bp);
    point.openPrice = open.price;
    point.closePrice = close.price;
    point.first = ask;
    point.second = bid2;
    point.firstBid = bid;
    point.secondAsk = ask2;
  }
  // 图例跟随最近一次有效报价，不把该秒首个采样点继续当作当前行情。
  if (last && Math.floor(time / 1000) === Math.floor(last.time / 1000)) return { ...trail, last: point };
  const next = rows.filter(row => row.time > time - LIVE_WINDOW);
  const drawn = next.at(-1);
  if (drawn && (trail.gap || time - drawn.time >= 6000)) next.push({ time: (time + drawn.time) / 2 });
  next.push(point);
  return { rows: next, last: point, gap: false, seenA, seenB };
}

// 完整读取由监控服务按现行目录校验。这里再次核对两腿身份，绝不把别的
// 合约、计价币或倍率的收盘记录拼进当前组合。
export function readSpreadHistory(value: unknown, pair: HistoryPair, quote: string, now: number) {
  if (!validatePerpetualPriceHistory(value, now)) return null;
  for (const key of [pair.longKey, pair.shortKey]) {
    const leg = value.legs[key];
    if (!leg || leg.currency !== quote) return null;
    const identity = JSON.parse(leg.identity);
    if (identity[2] !== pair.base || identity[5] !== (key === 'binance:' + BINANCE_PEPE ? 1000 : 1)) return null;
  }
  return value;
}

export function hourlySpread(long: { time: number; close: number }[], short: { time: number; close: number }[], days: PriceHistoryDays, now: number) {
  const end = Math.floor(now / PRICE_HOUR_MS) * PRICE_HOUR_MS;
  const buy = new Map(long.map(p => [p.time, p.close])), sell = new Map(short.map(p => [p.time, p.close]));
  const rows: SpreadPoint[] = [];
  for (let i = days * 24 - 1; i >= 0; i--) {
    const time = end - i * PRICE_HOUR_MS;
    const first = buy.get(time), second = sell.get(time);
    const diff = first && second ? spread(String(second), String(first)) : null;
    if (!diff) rows.push({ time });
    else rows.push({ time, first: String(first), second: String(second), difference: Number(diff.bp), differencePrice: diff.price });
  }
  return rows;
}
