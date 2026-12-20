import Decimal from '../vendor/decimal.mjs';
import type { Book, BookSpec, Quote } from './market.ts';
import type { ParsedSymbol } from './pair.ts';

export type Result = { data: unknown; at: number };
export type Load = (url: string, ttl: number) => Promise<Result | null>;
export interface PublicAdapter {
  spec(info: ParsedSymbol, rule: Row, load: Load): Promise<BookSpec>;
  quote(q: Quote, spec: BookSpec, load: Load): Promise<void>;
  url(native: string): string;
  open(ws: WebSocket, native: string): void;
  // 每次连接从独立的快照开始。坏增量须抛错，交由订阅层撤盘并重新连接。
  stream(spec: BookSpec): (raw: unknown, received: number, ws: WebSocket) => { book: Book; sequence: bigint } | null;
}

const D = Decimal.clone({ precision: 96 });
type Level = Book['bids'][number];
export type Row = Record<string, unknown>;

export function requireData(test: unknown): asserts test {
  if (!test) throw new Error('CrossEx 公开数据不完整');
}
export function row(raw: unknown): Row {
  requireData(raw !== null && typeof raw === 'object' && !Array.isArray(raw));
  return raw as Row;
}
export function unique(raw: unknown, match: (item: Row) => boolean): Row {
  requireData(Array.isArray(raw));
  const rows = raw.map(row).filter(match);
  requireData(rows.length === 1);
  return rows[0];
}
export function decimal(value: unknown, kind: 'positive' | 'nonnegative' | 'signed' = 'positive'): string {
  requireData((typeof value === 'string' || typeof value === 'number') && /^-?\d{1,18}(?:\.\d{1,24})?$/.test(String(value)));
  const x = new D(value);
  requireData(kind === 'signed' || (kind === 'positive' ? x.gt(0) : x.gte(0)));
  return x.toFixed();
}
export { decimal as marketDecimal };
export function timestamp(value: unknown, seconds = false): number {
  const ms = Math.floor(Number(decimal(value)) * (seconds ? 1000 : 1));
  requireData(Number.isSafeInteger(ms));
  return ms;
}
function levels(raw: unknown, multiplier: string, bids: boolean): Level[] {
  requireData(Array.isArray(raw) && raw.length > 0 && raw.length <= 1000);
  let previous: Decimal | null = null;
  return raw.map(item => {
    const [price, size] = Array.isArray(item) ? item : [row(item).p, row(item).s];
    const px = decimal(price);
    requireData(!previous || (bids ? previous.gt(px) : previous.lt(px)));
    previous = new D(px);
    return [px, new D(decimal(size)).times(multiplier).toFixed()];
  });
}
export function bookDepth(rawBids: unknown, rawAsks: unknown, multiplier: string) {
  const bids = levels(rawBids, multiplier, true), asks = levels(rawAsks, multiplier, false);
  requireData(new D(bids[0][0]).lt(asks[0][0]));
  return { bids, asks };
}
