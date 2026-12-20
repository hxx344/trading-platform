// 仅用于页面。每条原生连接从自己的 orderbook.50 快照开始，不能拿 REST 或旧连接补增量。
import { isObject } from '../contracts.ts';
import { bookDepth, marketDecimal, type Book } from './market.ts';

export interface BybitBook {
  sequence: bigint;
  update: bigint;
  book: Book;
}

export class InvalidBybitDepth extends Error {
  readonly at: number;
  constructor(at: number) {
    super('Bybit 盘口需要重新同步');
    this.at = at;
  }
}

function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Bybit 盘口需要重新同步');
}

const POW10_24: readonly bigint[] = Array.from({ length: 25 }, (_, i) => 10n ** BigInt(i));
const UNSAFE_JSON_NUM = /:\s*-?(?:9\d{15,}|[1-9]\d{16,}|\d+\.\d+|\d+[eE][+-]?\d+)/;
const sidePriceKeys = new WeakMap<Book['bids'], readonly bigint[]>();

function id(raw: unknown): bigint {
  if (typeof raw === 'number') {
    check(Number.isSafeInteger(raw) && raw > 0);
    return BigInt(raw);
  }
  check(typeof raw === 'string' && /^[1-9]\d{0,19}$/.test(raw));
  return BigInt(raw);
}

function scale24Canonical(text: string): bigint {
  const dot = text.indexOf('.');
  if (dot === -1) return BigInt(text) * POW10_24[24]!;
  const intPart = text.slice(0, dot);
  const fracPart = text.slice(dot + 1);
  return BigInt(intPart) * POW10_24[24]! + BigInt(fracPart) * POW10_24[24 - fracPart.length]!;
}

function fastBybitDecimal(raw: unknown, allowZero: boolean): { text: string; val: bigint } {
  if (typeof raw === 'string' && raw.length > 0 && raw.length <= 43) {
    let dot = -1;
    let acc = 0;
    let digits = 0;
    let fastOk = true;
    const len = raw.length;
    for (let i = 0; i < len; i++) {
      const c = raw.charCodeAt(i);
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
          check(allowZero);
          return { text: '0', val: 0n };
        }
        const canonicalInt = intLen === 1 || raw.charCodeAt(0) !== 48;
        const canonicalFrac = fracLen === 0 || raw.charCodeAt(len - 1) !== 48;
        if (canonicalInt && canonicalFrac) {
          return { text: raw, val };
        }
      }
    }
  }
  const text = marketDecimal(raw, allowZero ? 'nonnegative' : 'positive');
  return { text, val: text === '0' ? 0n : scale24Canonical(text) };
}

function ensurePriceKeys(levels: Book['bids']): readonly bigint[] {
  const hit = sidePriceKeys.get(levels);
  if (hit) return hit;
  const keys = new Array<bigint>(levels.length);
  for (let i = 0; i < levels.length; i++) {
    keys[i] = scale24Canonical(levels[i]![0]);
  }
  sidePriceKeys.set(levels, keys);
  return keys;
}

function mergeSide(previous: Book['bids'], changes: unknown[], bids: boolean): Book['bids'] {
  const k = changes.length;
  if (!k) {
    ensurePriceKeys(previous);
    return previous;
  }
  // 同一包可能撤掉旧 50 档并加入新 50 档。数量是目标值，零表示撤销。
  check(k <= 100);
  const deltas = new Array<{ price: string; size: string; priceVal: bigint; deleteOnly: boolean }>(k);
  for (let i = 0; i < k; i++) {
    const entry = changes[i];
    check(Array.isArray(entry) && entry.length === 2);
    const p = fastBybitDecimal(entry[0], false);
    const s = fastBybitDecimal(entry[1], true);
    deltas[i] = { price: p.text, size: s.text, priceVal: p.val, deleteOnly: s.val === 0n };
  }
  if (k > 1) {
    deltas.sort((a, b) => {
      if (a.priceVal === b.priceVal) return 0;
      return bids ? (a.priceVal > b.priceVal ? -1 : 1) : (a.priceVal < b.priceVal ? -1 : 1);
    });
    for (let i = 1; i < k; i++) {
      check(deltas[i]!.priceVal !== deltas[i - 1]!.priceVal);
    }
  }

  const prevKeys = ensurePriceKeys(previous);
  const m = previous.length;
  const out: Book['bids'] = [];
  const outKeys: bigint[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < k) {
    const pk = prevKeys[i]!;
    const dk = deltas[j]!.priceVal;
    if (pk === dk) {
      if (!deltas[j]!.deleteOnly) {
        out.push([deltas[j]!.price, deltas[j]!.size]);
        outKeys.push(dk);
      }
      i++;
      j++;
    } else if (bids ? pk > dk : pk < dk) {
      out.push(previous[i]!);
      outKeys.push(pk);
      i++;
    } else {
      check(!deltas[j]!.deleteOnly);
      out.push([deltas[j]!.price, deltas[j]!.size]);
      outKeys.push(dk);
      j++;
    }
  }
  while (i < m) {
    out.push(previous[i]!);
    outKeys.push(prevKeys[i]!);
    i++;
  }
  while (j < k) {
    check(!deltas[j]!.deleteOnly);
    out.push([deltas[j]!.price, deltas[j]!.size]);
    outKeys.push(deltas[j]!.priceVal);
    j++;
  }
  check(out.length > 0 && out.length <= 50);
  sidePriceKeys.set(out, outKeys);
  return out;
}

// null 仅表示无关回执或重放。无法证明增量衔接时抛出，由订阅方撤盘并重新连接。
export function bybitUpdate(raw: unknown, symbol: string, previous: BybitBook | undefined, now: number): BybitBook | null {
  check(typeof raw === 'string' && raw.length <= 65536);
  const msg: unknown = UNSAFE_JSON_NUM.test(raw)
    ? JSON.parse(raw, (_key, value, context?: { source?: string }) => typeof value === 'number' ? context?.source : value)
    : JSON.parse(raw);
  check(isObject(msg) && msg.success !== false && msg.error == null);
  if (msg.topic !== `orderbook.50.${symbol}`) return null;
  const data = msg.data;
  const tsRaw = msg.ts;
  const validTs = (typeof tsRaw === 'number' && Number.isSafeInteger(tsRaw) && tsRaw >= 1e12 && tsRaw < 1e13)
    || (typeof tsRaw === 'string' && /^\d{13}$/.test(tsRaw));
  check(isObject(data) && data.s === symbol && validTs);
  const at = Number(tsRaw);
  check(at <= now + 1000 && now - at < 6000);
  // 只有通过频道、合约和时效校验的源时间才可用于撤销旧深度。
  try {
    return applyUpdate(msg.type, data, previous, now, at);
  } catch {
    throw new InvalidBybitDepth(at);
  }
}

function applyUpdate(type: unknown, data: Record<string, unknown>, previous: BybitBook | undefined, now: number, at: number) {
  const sequence = id(data.seq), update = id(data.u);
  const { b, a } = data;
  check(Array.isArray(b) && Array.isArray(a));
  if (type === 'snapshot') {
    check(b.length <= 50 && a.length <= 50);
    const depth = bookDepth(b, a, '1');
    ensurePriceKeys(depth.bids);
    ensurePriceKeys(depth.asks);
    return { sequence, update, book: { at, ...depth } };
  }
  check(type === 'delta' && previous && update !== 1n && now - previous.book.at < 6000);
  if (sequence <= previous.sequence && update <= previous.update) return null;
  // seq 是跨深度序号，可跳号。只用当前订阅的 u 检查断档。
  check(sequence > previous.sequence && update === previous.update + 1n && at >= previous.book.at);
  check(b.length || a.length);
  const bids = mergeSide(previous.book.bids, b, true);
  const asks = mergeSide(previous.book.asks, a, false);
  const bestBid = sidePriceKeys.get(bids)![0]!;
  const bestAsk = sidePriceKeys.get(asks)![0]!;
  check(bestBid < bestAsk);
  return { sequence, update, book: { at, bids, asks } };
}
