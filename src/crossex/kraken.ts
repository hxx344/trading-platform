import { crc32 } from 'node:zlib';
import Decimal from '../vendor/decimal.mjs';
import type { BookSpec } from './market.ts';
import { bookDepth, decimal, requireData, row, unique, type PublicAdapter, type Result } from './public-adapter.ts';

const API = 'https://futures.kraken.com/derivatives/api/v3';
const HOUR = 3_600_000;
const D = Decimal.clone({ precision: 64 });
const DEPTH = 10; // Unified WS 校验和只覆盖两侧各 10 档。

function instant(iso: unknown) {
  requireData(typeof iso === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(iso));
  const at = Date.parse(iso);
  requireData(Number.isSafeInteger(at) && at > 0);
  return at;
}

function response(res: Result | null, maxAge: number) {
  requireData(res);
  const data = row(res.data);
  const at = instant(data.serverTime);
  const now = Date.now();
  requireData(data.result === 'success' && at <= now + 1000 && now - Math.min(res.at, at) < maxAge);
  return { data, at, observedAt: Math.min(res.at, at) };
}

// 部分 REST 小额费率、价格步长使用科学记数法。先限定指数再展开，避免无界分配。
function amount(value: unknown, signed = false) {
  const fixed = typeof value === 'string' && /^-?\d{1,18}(?:\.\d{1,24})?[Ee][+-]?\d{1,2}$/.test(value)
    ? new D(value).toFixed() : value;
  return decimal(fixed, signed ? 'signed' : 'positive');
}

// /orderbook 实测两侧均升序，文档示例买盘降序。先核对完整单调性，再截取最优档。
function side(raw: unknown, bids: boolean, spec: BookSpec) {
  requireData(Array.isArray(raw) && raw.length > 0 && raw.length <= 10_000);
  let direction = 0, previous: Decimal | undefined;
  const levels = raw.map(entry => {
    requireData(Array.isArray(entry) && entry.length === 2);
    const price = amount(entry[0]), size = amount(entry[1]);
    const px = new D(price);
    if (previous) {
      const order = px.cmp(previous);
      requireData(order && (!direction || direction === order));
      direction = order;
    }
    previous = px;
    return [price, size];
  });
  if (bids ? direction > 0 : direction < 0) levels.reverse();
  const best = levels.slice(0, 100);
  for (const [p, q] of best) requireData(new D(p).mod(spec.tick!).isZero() && new D(q).mod(spec.step!).isZero());
  return best;
}

type Level = [string, string];
// 增量给绝对量。同一条消息内同价可更新多次，要全部应用后才截断、核验。
function merge(previous: Level[], raw: unknown, bids: boolean, snapshot: boolean, tick: string, step: string) {
  requireData(Array.isArray(raw) && raw.length <= (snapshot ? DEPTH : 1000));
  const levels = new Map(previous.map(level => [decimal(level[0]), level]));
  for (const item of raw) {
    const { price, qty } = row(item);
    requireData(typeof price === 'string' && typeof qty === 'string');
    const key = decimal(price), size = decimal(qty, snapshot ? 'positive' : 'nonnegative');
    requireData(new D(key).mod(tick).isZero() && new D(size).mod(step).isZero());
    if (snapshot) requireData(!levels.has(key));
    if (size === '0') levels.delete(key);
    else levels.set(key, [price, qty]);
  }
  return [...levels.values()].sort(([a], [b]) => new D(a).cmp(b) * (bids ? -1 : 1)).slice(0, DEPTH);
}

export const kraken: PublicAdapter = {
  async spec(info, rule, load) {
    requireData(info.venue === 'KRAKEN' && info.quote === 'USD');
    const native = 'PF_' + (info.base === 'BTC' ? 'XBT' : info.base) + 'USD';
    const res = await load(API + '/instruments', 15_000);
    const { data, observedAt } = response(res, 30_000);
    const item = unique(data.instruments, r => r.symbol === native);
    // 只认线性 Multi-M 永续。部分股票标的的 base 为 AAPLx，合约代码为 PF_AAPLXUSD。
    requireData(item.type === 'flexible_futures' && item.tradeable === true && item.isExpired === false
      && item.suspended === false && item.postOnly === false && item.lastTradingTime == null
      && typeof item.base === 'string' && item.base.toUpperCase() === info.base && item.quote === 'USD'
      && item.pair === item.base + ':USD' && amount(item.contractSize) === '1');
    const precision = String(item.contractValueTradePrecision);
    requireData(/^-?\d{1,2}$/.test(precision) && Math.abs(Number(precision)) <= 18);
    const step = new D(10).pow(-Number(precision)).toFixed(), tick = amount(item.tickSize);
    requireData(step === decimal(rule.lot_size) && step === decimal(rule.min_size) && tick === decimal(rule.tick_size));
    return { at: observedAt, native, step, tick, value: '1' };
  },

  async quote(q, spec, load) {
    const { native } = spec;
    requireData(native && spec.tick && spec.step);
    const [book, ticker] = await Promise.all([
      load(API + '/orderbook?symbol=' + native, 1000), load(API + '/tickers/' + native, 1000),
    ]);
    try {
      const { data, at } = response(ticker, 12_000);
      const t = row(data.ticker);
      requireData(t.symbol === native && t.tag === 'perpetual' && typeof t.pair === 'string'
        && t.pair.toUpperCase() === native.slice(3, -3) + ':USD');
      if (t.suspended === true || t.postOnly === true) { q.withdrawnAt = at; q.halted = true; return; }
      requireData(t.suspended === false && t.postOnly === false);
      q.mark = amount(t.markPrice);
      q.markAt = at;
      // 当前小时相对费率。绝对金额 fundingRate 和下一期预测均不能替用。
      const next = (Math.floor(at / HOUR) + 1) * HOUR;
      const now = Date.now();
      if (now >= next - HOUR && now < next) {
        q.nextFunding = next;
        q.funding = amount(t.relativeFundingRate, true);
      }
    } catch { /* 盘口独立取证，缺失费率也不抹去标记价 */ }
    const { data, at } = response(book, 6000);
    const depth = row(data.orderBook);
    requireData([data.symbol, depth.symbol].every(id => id === undefined || id === native));
    try {
      const { bids, asks } = bookDepth(side(depth.bids, true, spec), side(depth.asks, false, spec), '1');
      Object.assign(q, { at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    } catch { q.withdrawnAt = at; }
  },

  url: () => 'wss://uws.kraken.com/v2/public',
  open(ws) {
    ws.send(JSON.stringify({ method: 'subscribe', params: { channel: 'instrument', asset_class: 'derivatives', snapshot: true } }));
  },
  stream(spec) {
    const { native, tick, step } = spec;
    requireData(native && tick && step);
    let increment: string | undefined;
    let bids: Level[] = [], asks: Level[] = [];
    let lastNs = 0n, occurrence = 0n;
    return (raw, received, ws) => {
      requireData(typeof raw === 'string' && raw.length <= 1024 * 1024);
      const msg = row(JSON.parse(raw, (_key, value, context?: { source?: string }) =>
        typeof value === 'number' ? context?.source : value));
      requireData(msg.success !== false);
      if (msg.channel === 'status') {
        requireData(Array.isArray(msg.data) && row(msg.data[0]).futures_exchange === 'online');
      }
      if (msg.channel === 'instrument') {
        requireData(msg.type === 'snapshot' || (msg.type === 'update' && increment));
        const { pairs } = row(msg.data);
        if (msg.type === 'update' && (pairs === undefined || (Array.isArray(pairs) && !pairs.some(p => row(p).symbol === native)))) return null;
        const pair = unique(pairs, p => p.symbol === native);
        // 负数量精度在 REST 已展开为币数，Unified WS 的 qty_increment 则截到 1。
        // 例如 FLOKI 的 WS 1 批等于 REST 1000 币，必须先以原始批数核验 CRC。
        const unit = amount(pair.qty_increment);
        requireData(pair.status === 'online' && pair.quote === 'USD' && typeof pair.base === 'string'
          && pair.base.toUpperCase() === native.slice(3, -3) && amount(pair.price_increment) === tick
          && unit === amount(pair.qty_min) && unit === D.min(1, step).toFixed());
        if (!increment) ws.send(JSON.stringify({ method: 'subscribe', params: {
          channel: 'book', asset_class: 'derivatives', symbol: [native], depth: DEPTH, snapshot: true,
        } }));
        increment = unit;
      }
      if (msg.channel !== 'book') return null;
      requireData(increment && Array.isArray(msg.data) && msg.data.length === 1);
      const d = row(msg.data[0]);
      requireData(d.symbol === native && typeof d.timestamp === 'string');
      const at = instant(d.timestamp);
      const ns = BigInt(at) * 1_000_000n + BigInt((d.timestamp.split('.')[1] ?? '').replace('Z', '').padEnd(9, '0').slice(3));
      const snapshot = msg.type === 'snapshot';
      requireData((lastNs === 0n ? snapshot : msg.type === 'update') && ns >= lastNs
        && at <= received + 1000 && received - at < 6000);
      bids = merge(bids, d.bids, true, snapshot, tick, increment);
      asks = merge(asks, d.asks, false, snapshot, tick, increment);
      const digits = [...asks, ...bids].flat().map(s => s.replace('.', '').replace(/^0+/, '')).join('');
      requireData(String(crc32(digits)) === d.checksum);
      // 无价位的增量不延长原盘口的时效，即使校验和仍然匹配。
      if (!snapshot && Array.isArray(d.bids) && !d.bids.length && Array.isArray(d.asks) && !d.asks.length) return null;
      // Unified WS 无 seq，连续性靠逐帧 CRC。源时间可能精确到同一纳秒。
      occurrence = ns === lastNs ? occurrence + 1n : 0n;
      lastNs = ns;
      const depth = bids.length && asks.length ? bookDepth(bids, asks, new D(step).div(increment).toFixed()) : { bids: [], asks: [] };
      return { sequence: (ns << 32n) + occurrence, book: { at, ...depth } };
    };
  },
};
