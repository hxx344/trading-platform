// Lighter 主网 USDC 永续。REST 是逐单剩余量，WS 是合并后的绝对档量。
import { nativeLimits } from './lighter-rules.ts';
import Decimal from '../vendor/decimal.mjs';
import type { Book, BookSpec } from './market.ts';
import { bookDepth, decimal, requireData, row, timestamp, unique, type Load, type PublicAdapter, type Row } from './public-adapter.ts';

const API = 'https://mainnet.zklighter.elliot.ai/api/v1';
const D = Decimal.clone({ precision: 64 });
const ORDER_LIMIT = 100;
const HOUR = 3_600_000;

function unit(places: unknown) {
  requireData(/^([0-9]|1[0-8])$/.test(String(places)));
  return new D(10).pow(-Number(places)).toFixed();
}

async function details(load: Load, base: string) {
  // 全市场复用同一请求。公开 REST 额度按 IP 计算，页面订阅和两腿状态共用该额度。
  const result = await load(`${API}/orderBookDetails`, 8000);
  requireData(result);
  const data = row(result.data);
  requireData(String(data.code) === '200');
  const item = unique(data.order_book_details, r => r.symbol === base && r.market_type === 'perp' && r.status === 'active');
  const id = String(item.market_id);
  requireData(/^(0|[1-9]\d{0,4})$/.test(id) && Number(id) <= 32767
    && unique(data.order_book_details, r => String(r.market_id) === id) === item
    && item.market_deployer === 'lighter' && item.is_frozen === false && String(item.quote_asset_id) === '0'
    && decimal(item.multiplier) === '1' && decimal(item.quote_multiplier) === '1');
  return { item, spec: {
    at: result.at, native: `${base}:${id}`, value: '1',
    step: unit(item.supported_size_decimals), tick: unit(item.supported_price_decimals),
  } };
}

const POW10_24: readonly bigint[] = Array.from({ length: 25 }, (_, i) => 10n ** BigInt(i));
const UNSAFE_LIGHTER_NUM = /:\s*-?(?:9\d{15,}|[1-9]\d{16,}|\d+\.\d+|\d+[eE][+-]?\d+)/;

function scale24Text(text: string): bigint {
  const dot = text.indexOf('.');
  if (dot === -1) return BigInt(text) * POW10_24[24]!;
  const intPart = text.slice(0, dot);
  const fracPart = text.slice(dot + 1);
  return BigInt(intPart) * POW10_24[24]! + BigInt(fracPart) * POW10_24[24 - fracPart.length]!;
}

function fastScaledAmount(value: unknown, unitScaled: bigint, zero: boolean): { text: string; val: bigint } {
  if (typeof value === 'string' && value.length > 0 && value.length <= 43) {
    let dot = -1;
    let acc = 0;
    let digits = 0;
    let fastOk = true;
    const len = value.length;
    for (let i = 0; i < len; i++) {
      const c = value.charCodeAt(i);
      if (c >= 48 && c <= 57) {
        if (digits < 15) {
          acc = acc * 10 + (c - 48);
          digits++;
        } else {
          fastOk = false;
          break;
        }
      } else if (c === 46 && dot === -1 && i > 0 && i < len - 1) {
        dot = i;
      } else {
        fastOk = false;
        break;
      }
    }
    if (fastOk) {
      const intLen = dot === -1 ? len : dot;
      const fracLen = dot === -1 ? 0 : len - dot - 1;
      if (intLen <= 18 && fracLen <= 24) {
        const val = BigInt(acc) * POW10_24[24 - fracLen]!;
        if (val === 0n) {
          requireData(zero && unitScaled > 0n);
          return { text: '0', val: 0n };
        }
        requireData(unitScaled > 0n && val % unitScaled === 0n);
        const canonicalInt = intLen === 1 || value.charCodeAt(0) !== 48;
        const canonicalFrac = fracLen === 0 || value.charCodeAt(len - 1) !== 48;
        if (canonicalInt && canonicalFrac) {
          return { text: value, val };
        }
      }
    }
  }
  const text = decimal(value, zero ? 'nonnegative' : 'positive');
  const val = text === '0' ? 0n : scale24Text(text);
  requireData(unitScaled > 0n && val % unitScaled === 0n);
  return { text, val };
}

function amount(value: unknown, increment: string | undefined, zero = false) {
  requireData(Boolean(increment));
  return fastScaledAmount(value, scale24Text(decimal(increment!)), zero).text;
}

function matches(row: Row, base: string, id: string) {
  return (row.market_id === undefined || String(row.market_id) === id)
    && (row.market_index === undefined || String(row.market_index) === id)
    && (row.symbol === undefined || row.symbol === base);
}

function aggregate(raw: unknown, total: unknown, spec: BookSpec, ids: Set<string>, bids: boolean): Book['bids'] {
  requireData(Array.isArray(raw) && raw.length <= ORDER_LIMIT && String(raw.length) === String(total));
  const [base, market] = spec.native!.split(':');
  const levels: Book['bids'] = [];
  for (const order of raw.map(row)) {
    const id = String(order.order_id);
    requireData(/^\d{1,20}$/.test(id) && !ids.has(id) && matches(order, base, market));
    ids.add(id);
    const price = amount(order.price, spec.tick);
    const size = amount(order.remaining_base_amount, spec.step);
    const previous = levels.at(-1);
    if (previous && price === previous[0]) previous[1] = new D(previous[1]).plus(size).toFixed();
    else {
      requireData(!previous || (bids ? new D(previous[0]).gt(price) : new D(previous[0]).lt(price)));
      levels.push([price, size]);
    }
  }
  // 满页最后一个价位可能仍有订单未列出，不能把部分档量当成全部。
  if (raw.length === ORDER_LIMIT) levels.pop();
  return levels;
}

// https://docs.lighter.xyz/api/websocket 当前小时预估仅见于 market_stats。
// REST funding-rates 为跨所比较口径，funding_rate 为上一笔，均不可填充当前预估。
type Stats = { at: number; mark?: string; rate?: string; step?: string; tick?: string };
const stats = new Map<string, Stats>();
function observeStats(msg: Row, spec: BookSpec, received: number) {
  const native = spec.native!;
  const data = row(msg.market_stats);
  requireData(`${data.symbol}:${data.market_id}` === native);
  const at = timestamp(msg.timestamp);
  if (at > received + 1000 || received - at >= 20_000 || at < (stats.get(native)?.at ?? 0)) return;
  const fresh: Stats = { at, step: spec.step, tick: spec.tick };
  try { fresh.mark = decimal(data.mark_price); } catch { /* 独立回退 REST 标记价 */ }
  try {
    // 整点后等上一笔结算落定，避免把上期预估延续到下一期。
    const settled = timestamp(data.funding_timestamp);
    if (settled <= at && Math.floor(settled / HOUR) === Math.floor(at / HOUR)) {
      fresh.rate = new D(decimal(data.current_funding_rate, 'signed')).div(100).toFixed();
    }
  }
  catch { /* 缺失即撤销旧费率 */ }
  stats.delete(native);
  stats.set(native, fresh);
  if (stats.size > 128) stats.delete(stats.keys().next().value!);
}

// BTC 全量快照每侧可超过 1,000 档。保留完整有序簿与 10^24 定点键，快照单趟构建、增量零 Decimal 分配二分/线性合并，仅发布前 100 档。
function merge(
  side: Book['bids'],
  keys: bigint[],
  raw: unknown[],
  tickUnit: bigint,
  stepUnit: bigint,
  bids: boolean,
  snapshot: boolean,
) {
  const k = raw.length;
  requireData(k <= 10_000);
  if (k === 0) return;

  if (snapshot && side.length === 0) {
    const parsed = new Array<{ price: string; size: string; priceVal: bigint }>(k);
    let ordered = true;
    for (let i = 0; i < k; i++) {
      const level = row(raw[i]);
      const p = fastScaledAmount(level.price, tickUnit, false);
      const s = fastScaledAmount(level.size, stepUnit, false);
      if (i > 0) {
        const prev = parsed[i - 1]!.priceVal;
        if (bids ? p.val >= prev : p.val <= prev) ordered = false;
      }
      parsed[i] = { price: p.text, size: s.text, priceVal: p.val };
    }
    if (!ordered) {
      parsed.sort((a, b) => {
        if (a.priceVal === b.priceVal) return 0;
        return bids ? (a.priceVal > b.priceVal ? -1 : 1) : (a.priceVal < b.priceVal ? -1 : 1);
      });
      for (let i = 1; i < k; i++) {
        requireData(parsed[i]!.priceVal !== parsed[i - 1]!.priceVal);
      }
    }
    for (let i = 0; i < k; i++) {
      const item = parsed[i]!;
      side.push([item.price, item.size]);
      keys.push(item.priceVal);
    }
    return;
  }

  // Very large delta batch relative to book depth: single O(M + K) linear merge avoids O(K) Array.splice shifts.
  if (k * 8 > side.length && side.length > 128) {
    const deltas = new Array<{ price: string; size: string; priceVal: bigint; remove: boolean }>(k);
    for (let i = 0; i < k; i++) {
      const level = row(raw[i]);
      const p = fastScaledAmount(level.price, tickUnit, false);
      const s = fastScaledAmount(level.size, stepUnit, !snapshot);
      deltas[i] = { price: p.text, size: s.text, priceVal: p.val, remove: s.val === 0n };
    }
    deltas.sort((a, b) => {
      if (a.priceVal === b.priceVal) return 0;
      return bids ? (a.priceVal > b.priceVal ? -1 : 1) : (a.priceVal < b.priceVal ? -1 : 1);
    });
    for (let i = 1; i < k; i++) {
      requireData(deltas[i]!.priceVal !== deltas[i - 1]!.priceVal);
    }
    const m = side.length;
    const nextSide: Book['bids'] = [];
    const nextKeys: bigint[] = [];
    let i = 0;
    let j = 0;
    while (i < m && j < k) {
      const pk = keys[i]!;
      const dk = deltas[j]!.priceVal;
      if (pk === dk) {
        if (!deltas[j]!.remove) {
          nextSide.push([deltas[j]!.price, deltas[j]!.size]);
          nextKeys.push(dk);
        }
        i++;
        j++;
      } else if (bids ? pk > dk : pk < dk) {
        nextSide.push(side[i]!);
        nextKeys.push(pk);
        i++;
      } else {
        if (!deltas[j]!.remove) {
          nextSide.push([deltas[j]!.price, deltas[j]!.size]);
          nextKeys.push(dk);
        }
        j++;
      }
    }
    while (i < m) {
      nextSide.push(side[i]!);
      nextKeys.push(keys[i]!);
      i++;
    }
    while (j < k) {
      if (!deltas[j]!.remove) {
        nextSide.push([deltas[j]!.price, deltas[j]!.size]);
        nextKeys.push(deltas[j]!.priceVal);
      }
      j++;
    }
    requireData(nextSide.length <= 10_000);
    side.length = 0;
    keys.length = 0;
    for (let idx = 0; idx < nextSide.length; idx++) {
      side.push(nextSide[idx]!);
      keys.push(nextKeys[idx]!);
    }
    return;
  }

  const seen = k > 1 ? new Set<bigint>() : null;
  let singleSeen: bigint | null = null;
  for (let i = 0; i < k; i++) {
    const level = row(raw[i]);
    const p = fastScaledAmount(level.price, tickUnit, false);
    const s = fastScaledAmount(level.size, stepUnit, !snapshot);
    if (seen) {
      requireData(!seen.has(p.val));
      seen.add(p.val);
    } else {
      requireData(singleSeen !== p.val);
      singleSeen = p.val;
    }
    const px = p.val;
    let lo = 0, hi = keys.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const mk = keys[mid]!;
      if (bids ? px < mk : px > mk) lo = mid + 1;
      else hi = mid;
    }
    const exists = lo < keys.length && keys[lo] === px;
    if (s.val === 0n) {
      // 一个推送批次内新建又撤掉的价位可能没有留在上一帧。
      if (exists) {
        side.splice(lo, 1);
        keys.splice(lo, 1);
      }
    } else if (exists) {
      side[lo] = [p.text, s.text];
    } else {
      side.splice(lo, 0, [p.text, s.text]);
      keys.splice(lo, 0, px);
    }
  }
  requireData(side.length <= 10_000);
}

export const lighter: PublicAdapter = {
  async spec(info, rule, load) {
    requireData(info.venue === 'LIGHTER' && info.quote === 'USDC');
    const { item, spec } = await details(load, info.base);
    requireData(decimal(rule.lot_size) === spec.step && decimal(rule.tick_size) === spec.tick
      && decimal(rule.min_size) === decimal(item.min_base_amount));
    const limits = nativeLimits(item);
    return limits ? { ...spec, lighter: limits } : spec;
  },
  async quote(q, spec, load) {
    const native = spec.native!;
    const [base, id] = native.split(':');
    requireData(q.symbol === `LIGHTER_FUTURE_${base}_USDC` && /^\d{1,5}$/.test(id));
    const [{ item, spec: current }, result] = await Promise.all([
      details(load, base),
      load(`${API}/orderBookOrders?market_id=${id}&limit=${ORDER_LIMIT}`, 4500),
    ]);
    requireData(current.native === native && current.tick === spec.tick && current.step === spec.step);
    const now = Date.now(), state = stats.get(native);
    if (state && state.at > (spec.validAfter ?? 0) && state.at <= now + 1000 && now - state.at < 20_000
      && state.tick === spec.tick && state.step === spec.step) {
      if (state.mark && now - state.at < 12_000) {
        q.mark = state.mark;
        q.markAt = state.at;
      }
      // https://docs.lighter.xyz/trading/funding 每整点结算，跨小时不能沿用上一期预估。
      if (state.rate !== undefined && Math.floor(state.at / HOUR) === Math.floor(now / HOUR)) {
        q.nextFunding = (Math.floor(state.at / HOUR) + 1) * HOUR;
        q.funding = state.rate;
        q.fundingAt = state.at;
      }
    }
    if (!q.mark && now - current.at < 12_000 && current.at <= now + 1000) {
      try { q.mark = decimal(item.mark_price); q.markAt = current.at; q.markTimeSource = 'request'; } catch { /* 盘口可独立显示 */ }
    }
    if (!result || result.at > now + 1000 || now - result.at >= 6000) return;
    const book = row(result.data);
    requireData(String(book.code) === '200' && matches(book, base, id));
    // 无快照时间。transaction_time 属于单笔订单且可为 0，不能用作盘口时间。
    q.bookTimeSource = 'request';
    const ids = new Set<string>();
    try {
      const buy = aggregate(book.bids, book.total_bids, spec, ids, true);
      const sell = aggregate(book.asks, book.total_asks, spec, ids, false);
      // 满页且只见同一价位时没有完整档量，不能据此撤掉独立的实时盘。
      if (Number(book.total_bids) && Number(book.total_asks) && (!buy.length || !sell.length)) return;
      const { bids, asks } = bookDepth(buy, sell, '1');
      Object.assign(q, { at: result.at, bids, asks, bid: bids[0][0], ask: asks[0][0] });
    } catch {
      q.withdrawnAt = result.at;
    }
  },
  url: () => 'wss://mainnet.zklighter.elliot.ai/stream?readonly=true',
  open(ws, native) {
    const id = native.split(':')[1];
    for (const topic of ['order_book', 'market_stats']) {
      ws.send(JSON.stringify({ type: 'subscribe', channel: `${topic}/${id}` }));
    }
  },
  stream(spec) {
    const [base, id] = spec.native!.split(':');
    const tickUnit = spec.tick ? scale24Text(decimal(spec.tick)) : 0n;
    const stepUnit = spec.step ? scale24Text(decimal(spec.step)) : 0n;
    const bids: Book['bids'] = [], asks: Book['asks'] = [];
    const bidKeys: bigint[] = [], askKeys: bigint[] = [];
    let sequence = 0n, lastMicros = 0, pingAt = 0;
    return (raw, received, ws) => {
      requireData(typeof raw === 'string' && raw.length <= 1_048_576);
      const parsedJson: unknown = UNSAFE_LIGHTER_NUM.test(raw)
        ? JSON.parse(raw, (_key, value, context?: { source?: string }) => typeof value === 'number' ? context?.source : value)
        : JSON.parse(raw);
      const msg = row(parsedJson);
      requireData(msg.error == null && msg.type !== 'shutdown');
      if (msg.type === 'ping') ws.send('{"type":"pong"}');
      if (pingAt && received >= pingAt) ws.send('{"type":"ping"}');
      if (received >= pingAt) pingAt = received + 60_000;
      if (msg.channel === `market_stats:${id}`) {
        if (msg.type === 'subscribed/market_stats' || msg.type === 'update/market_stats') observeStats(msg, spec, received);
        return null;
      }
      if (msg.channel !== `order_book:${id}`) return null;
      const data = row(msg.order_book);
      const codeOk = data.code === '0' || data.code === 0;
      const updatedStr = String(data.last_updated_at);
      const nonceStr = String(data.nonce);
      const beginStr = String(data.begin_nonce);
      requireData(codeOk && matches(data, base, id) && /^\d{16}$/.test(updatedStr)
        && updatedStr === String(msg.last_updated_at) && /^[1-9]\d{0,19}$/.test(nonceStr));
      const micros = Number(updatedStr), at = Math.floor(micros / 1000);
      const next = BigInt(nonceStr);
      const snapshot = msg.type === 'subscribed/order_book';
      if (next <= sequence) return null;
      requireData(at <= received + 1000 && received - at < 6000 && micros >= lastMicros);
      requireData(snapshot ? !sequence && beginStr === '0'
        : msg.type === 'update/order_book' && sequence && beginStr === String(sequence)
          && received - Math.floor(lastMicros / 1000) < 6000);
      requireData(Array.isArray(data.bids) && Array.isArray(data.asks) && (snapshot || data.bids.length || data.asks.length));
      merge(bids, bidKeys, data.bids, tickUnit, stepUnit, true, snapshot);
      merge(asks, askKeys, data.asks, tickUnit, stepUnit, false, snapshot);
      sequence = next;
      lastMicros = micros;
      if (!bids.length || !asks.length) return { sequence, book: { at, bids: [], asks: [] } };
      requireData(bidKeys[0]! < askKeys[0]!);
      return { sequence, book: { at, bids: bids.slice(0, 100), asks: asks.slice(0, 100) } };
    };
  },
};
