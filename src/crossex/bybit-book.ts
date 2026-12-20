// 仅用于页面。每条原生连接从自己的 orderbook.50 快照开始，不能拿 REST 或旧连接补增量。
import { isObject } from '../contracts.ts';
import Decimal from '../vendor/decimal.mjs';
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

function id(raw: unknown) {
  check(typeof raw === 'string' && /^[1-9]\d{0,19}$/.test(raw));
  return BigInt(raw);
}

function mergeSide(previous: Book['bids'], changes: unknown[], bids: boolean): Book['bids'] {
  if (!changes.length) return previous;
  // 同一包可能撤掉旧 50 档并加入新 50 档。数量是目标值，零表示撤销。
  check(changes.length <= 100);
  const levels = new Map(previous);
  const seen = new Set<string>();
  for (const entry of changes) {
    check(Array.isArray(entry) && entry.length === 2);
    const price = marketDecimal(entry[0]);
    const size = marketDecimal(entry[1], 'nonnegative');
    check(!seen.has(price));
    seen.add(price);
    if (size === '0') check(levels.delete(price));
    else levels.set(price, size);
  }
  check(levels.size > 0 && levels.size <= 50);
  return [...levels].sort(([a], [b]) => new Decimal(a).cmp(b) * (bids ? -1 : 1));
}

// null 仅表示无关回执或重放。无法证明增量衔接时抛出，由订阅方撤盘并重新连接。
export function bybitUpdate(raw: unknown, symbol: string, previous: BybitBook | undefined, now: number): BybitBook | null {
  check(typeof raw === 'string' && raw.length <= 65536);
  const msg: unknown = JSON.parse(raw, (_key, value, context?: { source?: string }) =>
    typeof value === 'number' ? context?.source : value);
  check(isObject(msg) && msg.success !== false && msg.error == null);
  if (msg.topic !== `orderbook.50.${symbol}`) return null;
  const data = msg.data;
  check(isObject(data) && data.s === symbol && typeof msg.ts === 'string' && /^\d{13}$/.test(msg.ts));
  const at = Number(msg.ts);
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
    return { sequence, update, book: { at, ...bookDepth(b, a, '1') } };
  }
  check(type === 'delta' && previous && update !== 1n && now - previous.book.at < 6000);
  if (sequence <= previous.sequence && update <= previous.update) return null;
  // seq 是跨深度序号，可跳号。只用当前订阅的 u 检查断档。
  check(sequence > previous.sequence && update === previous.update + 1n && at >= previous.book.at);
  check(b.length || a.length);
  const bids = mergeSide(previous.book.bids, b, true);
  const asks = mergeSide(previous.book.asks, a, false);
  check(new Decimal(bids[0][0]).lt(asks[0][0]));
  return { sequence, update, book: { at, bids, asks } };
}
