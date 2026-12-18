// Columnar delta + zstd codec for cex-wick shadow recording chunks (Binance + Gate + Bitget).
// Streams: 0 = binance_book, 1 = gate_book, 2 = bitget_book, 3 = gate_trade, 4 = bitget_trade.
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export const WICK_REC_STREAM_BINANCE_BOOK = 0;
export const WICK_REC_STREAM_GATE_BOOK = 1;
export const WICK_REC_STREAM_BITGET_BOOK = 2;
export const WICK_REC_STREAM_GATE_TRADE = 3;
export const WICK_REC_STREAM_BITGET_TRADE = 4;
export type WickRecBookStream = 0 | 1 | 2;
export type WickRecTradeStream = 3 | 4;
export type WickRecStream = WickRecBookStream | WickRecTradeStream;

export function isTradeRecStream(stream: number): stream is WickRecTradeStream {
  return stream === WICK_REC_STREAM_GATE_TRADE || stream === WICK_REC_STREAM_BITGET_TRADE;
}

export function isBookRecStream(stream: number): stream is WickRecBookStream {
  return stream === WICK_REC_STREAM_BINANCE_BOOK
    || stream === WICK_REC_STREAM_GATE_BOOK
    || stream === WICK_REC_STREAM_BITGET_BOOK;
}

export const WICK_REC_SEGMENT_ZSTD_LEVEL = 3;
export const WICK_REC_SEALED_ZSTD_LEVEL = 19;

const CODEC_VERSION = 1;
const SEQ_PER_MS = 1_000;
const MAX_EXACT = 2 ** 51;
const MAX_DECODED_BYTES = 256 * 1024 * 1024;
const DECIMAL_RE = /^(0|[1-9]\d*)(?:\.(\d+))?$/;

export interface WickRecBookRow {
  k: number;
  srcMs: number | null;
  bid: string | null;
  ask: string | null;
  bidQty: string | null;
  askQty: string | null;
}

export interface WickRecTradeRow {
  k: number;
  tradeMs: number | null;
  aggTradeId: number | null;
  price: string | null;
  qty: string | null;
  isBuyerMaker: boolean | null;
}

export type WickRecLeg =
  | { stream: WickRecBookStream; symId: number; rows: WickRecBookRow[] }
  | { stream: WickRecTradeStream; symId: number; rows: WickRecTradeRow[] };

class ByteWriter {
  private buf = new Uint8Array(1024);
  private len = 0;

  private grow(extra: number): void {
    if (this.len + extra <= this.buf.length) return;
    const next = new Uint8Array(Math.max(this.buf.length * 2, this.len + extra));
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  byte(v: number): void {
    this.grow(1);
    this.buf[this.len++] = v;
  }

  uint(v: number): void {
    if (!Number.isSafeInteger(v) || v < 0) throw new Error('录制编码遇到非法整数');
    this.grow(8);
    while (v >= 128) {
      this.buf[this.len++] = (v % 128) | 128;
      v = Math.floor(v / 128);
    }
    this.buf[this.len++] = v;
  }

  int(v: number): void {
    this.uint(v >= 0 ? v * 2 : -v * 2 - 1);
  }

  bytes(src: Uint8Array): void {
    this.grow(src.length);
    this.buf.set(src, this.len);
    this.len += src.length;
  }

  view(): Uint8Array {
    return this.buf.subarray(0, this.len);
  }
}

class ByteReader {
  private pos = 0;
  private readonly buf: Uint8Array;

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  byte(): number {
    if (this.pos >= this.buf.length) throw new Error('录制分块数据不完整');
    return this.buf[this.pos++]!;
  }

  uint(): number {
    let v = 0;
    let mul = 1;
    for (let i = 0; i < 8; i++) {
      const b = this.byte();
      v += (b & 127) * mul;
      if ((b & 128) === 0) return v;
      mul *= 128;
    }
    throw new Error('录制编码整数溢出');
  }

  int(): number {
    const u = this.uint();
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }

  bytes(n: number): Uint8Array {
    if (this.pos + n > this.buf.length) throw new Error('录制分块字段长度越界');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

function columnScale(values: Iterable<string | null>): number | null {
  let maxFrac = 0;
  const parsed: number[] = [];
  for (const s of values) {
    if (s === null) continue;
    const m = DECIMAL_RE.exec(s);
    if (!m) return null;
    const frac = m[2] ?? '';
    if (frac.length > 15) return null;
    if (frac.length > maxFrac) maxFrac = frac.length;
    parsed.push(s.length);
  }
  if (parsed.length === 0) return 0;
  return maxFrac;
}

function toScaled(s: string, scale: number): number {
  const m = DECIMAL_RE.exec(s)!;
  const frac = (m[2] ?? '').padEnd(scale, '0');
  const val = Number(`${m[1]!}${frac}`);
  if (!Number.isSafeInteger(val) || val >= MAX_EXACT) throw new Error('录制精度溢出');
  return val;
}

function fromScaled(val: number, scale: number): string {
  if (scale === 0) return String(val);
  const str = String(val).padStart(scale + 1, '0');
  const intPart = str.slice(0, str.length - scale);
  const fracPart = str.slice(str.length - scale).replace(/0+$/, '');
  return fracPart ? `${intPart}.${fracPart}` : intPart;
}

function validKeys(rows: readonly { k: number }[]): boolean {
  let prev = -1;
  for (const r of rows) {
    if (!Number.isSafeInteger(r.k) || r.k <= prev) return false;
    prev = r.k;
  }
  return true;
}

function validOffset(v: number | null, k: number): boolean {
  return v === null || (Number.isSafeInteger(v) && Math.abs(v - Math.floor(k / SEQ_PER_MS)) < MAX_EXACT);
}

function writeKey(w: ByteWriter, k: number, prevK: number): void {
  if (k % SEQ_PER_MS === 0) w.uint((k / SEQ_PER_MS - Math.floor(prevK / SEQ_PER_MS)) * 2);
  else w.uint((k - prevK) * 2 + 1);
}

function readKey(r: ByteReader, prevK: number): number {
  const code = r.uint();
  return code % 2 === 0
    ? (Math.floor(prevK / SEQ_PER_MS) + code / 2) * SEQ_PER_MS
    : prevK + (code - 1) / 2;
}

function writeOffset(w: ByteWriter, v: number | null, k: number): void {
  if (v === null) w.uint(0);
  else {
    const d = v - Math.floor(k / SEQ_PER_MS);
    w.uint((d >= 0 ? d * 2 : -d * 2 - 1) + 1);
  }
}

function readOffset(r: ByteReader, k: number): number | null {
  const code = r.uint();
  if (code === 0) return null;
  const u = code - 1;
  return Math.floor(k / SEQ_PER_MS) + (u % 2 === 0 ? u / 2 : -(u + 1) / 2);
}

interface Columns {
  head: ByteWriter;
  key: ByteWriter;
  time: ByteWriter;
  flag: ByteWriter;
  price: ByteWriter;
  spread: ByteWriter;
  qtyA: ByteWriter;
  qtyB: ByteWriter;
  id: ByteWriter;
  raw: ByteWriter;
}

const COLUMN_ORDER = ['head', 'key', 'time', 'flag', 'price', 'spread', 'qtyA', 'qtyB', 'id', 'raw'] as const;

function bookScales(rows: readonly WickRecBookRow[]): { price: number; qty: number } | null {
  if (!validKeys(rows)) return null;
  for (const r of rows) {
    if (!validOffset(r.srcMs, r.k)) return null;
    const gap = r.bid === null && r.ask === null;
    if (gap ? (r.bidQty !== null || r.askQty !== null) : (r.bid === null || r.ask === null)) return null;
  }
  const price = columnScale((function* () { for (const r of rows) { yield r.bid; yield r.ask; } })());
  const qty = columnScale((function* () { for (const r of rows) { yield r.bidQty; yield r.askQty; } })());
  return price === null || qty === null ? null : { price, qty };
}

function tradeScales(rows: readonly WickRecTradeRow[]): { price: number; qty: number } | null {
  if (!validKeys(rows)) return null;
  for (const r of rows) {
    if (!validOffset(r.tradeMs, r.k)) return null;
    if (r.aggTradeId !== null && (!Number.isSafeInteger(r.aggTradeId) || Math.abs(r.aggTradeId) >= MAX_EXACT)) return null;
    if ((r.price === null) !== (r.qty === null)) return null;
  }
  const price = columnScale((function* () { for (const r of rows) yield r.price; })());
  const qty = columnScale((function* () { for (const r of rows) yield r.qty; })());
  return price === null || qty === null ? null : { price, qty };
}

function encodeBookLeg(c: Columns, rows: readonly WickRecBookRow[], scale: { price: number; qty: number }): void {
  let prevK = 0;
  let prevBid = 0;
  let prevSpread = 0;
  for (const r of rows) {
    writeKey(c.key, r.k, prevK);
    prevK = r.k;
    writeOffset(c.time, r.srcMs, r.k);
    if (r.bid === null || r.ask === null) {
      c.flag.byte(1);
      continue;
    }
    c.flag.byte((r.bidQty === null ? 2 : 0) | (r.askQty === null ? 4 : 0));
    const bid = toScaled(r.bid, scale.price);
    const spread = toScaled(r.ask, scale.price) - bid;
    c.price.int(bid - prevBid);
    c.spread.int(spread - prevSpread);
    prevBid = bid;
    prevSpread = spread;
    if (r.bidQty !== null) c.qtyA.uint(toScaled(r.bidQty, scale.qty));
    if (r.askQty !== null) c.qtyB.uint(toScaled(r.askQty, scale.qty));
  }
}

type Readers = Record<(typeof COLUMN_ORDER)[number], ByteReader>;

function decodeBookLeg(rd: Readers, n: number, scale: { price: number; qty: number }, keep: boolean): WickRecBookRow[] {
  const rows: WickRecBookRow[] = [];
  let prevK = 0;
  let prevBid = 0;
  let prevSpread = 0;
  for (let i = 0; i < n; i++) {
    const k = readKey(rd.key, prevK);
    prevK = k;
    const srcMs = readOffset(rd.time, k);
    const flag = rd.flag.byte();
    if (flag & 1) {
      if (keep) rows.push({ k, srcMs, bid: null, ask: null, bidQty: null, askQty: null });
      continue;
    }
    prevBid += rd.price.int();
    prevSpread += rd.spread.int();
    const bidQty = flag & 2 ? null : rd.qtyA.uint();
    const askQty = flag & 4 ? null : rd.qtyB.uint();
    if (!keep) continue;
    rows.push({
      k,
      srcMs,
      bid: fromScaled(prevBid, scale.price),
      ask: fromScaled(prevBid + prevSpread, scale.price),
      bidQty: bidQty === null ? null : fromScaled(bidQty, scale.qty),
      askQty: askQty === null ? null : fromScaled(askQty, scale.qty),
    });
  }
  return rows;
}

function encodeTradeLeg(c: Columns, rows: readonly WickRecTradeRow[], scale: { price: number; qty: number }): void {
  let prevK = 0;
  let prevPrice = 0;
  let prevId = 0;
  for (const r of rows) {
    writeKey(c.key, r.k, prevK);
    prevK = r.k;
    writeOffset(c.time, r.tradeMs, r.k);
    if (r.aggTradeId === null) c.id.uint(0);
    else {
      const d = r.aggTradeId - prevId;
      c.id.uint((d >= 0 ? d * 2 : -d * 2 - 1) + 1);
      prevId = r.aggTradeId;
    }
    const maker = r.isBuyerMaker === null ? 0 : r.isBuyerMaker ? 4 : 2;
    if (r.price === null || r.qty === null) {
      c.flag.byte(1 | maker);
      continue;
    }
    c.flag.byte(maker);
    const price = toScaled(r.price, scale.price);
    c.price.int(price - prevPrice);
    prevPrice = price;
    c.qtyA.uint(toScaled(r.qty, scale.qty));
  }
}

function decodeTradeLeg(rd: Readers, n: number, scale: { price: number; qty: number }, keep: boolean): WickRecTradeRow[] {
  const rows: WickRecTradeRow[] = [];
  let prevK = 0;
  let prevPrice = 0;
  let prevId = 0;
  for (let i = 0; i < n; i++) {
    const k = readKey(rd.key, prevK);
    prevK = k;
    const tradeMs = readOffset(rd.time, k);
    const idCode = rd.id.uint();
    let aggTradeId: number | null = null;
    if (idCode !== 0) {
      const u = idCode - 1;
      prevId += u % 2 === 0 ? u / 2 : -(u + 1) / 2;
      aggTradeId = prevId;
    }
    const flag = rd.flag.byte();
    const isBuyerMaker = flag & 4 ? true : flag & 2 ? false : null;
    if (flag & 1) {
      if (keep) rows.push({ k, tradeMs, aggTradeId, price: null, qty: null, isBuyerMaker });
      continue;
    }
    prevPrice += rd.price.int();
    const qty = rd.qtyA.uint();
    if (!keep) continue;
    rows.push({
      k,
      tradeMs,
      aggTradeId,
      price: fromScaled(prevPrice, scale.price),
      qty: fromScaled(qty, scale.qty),
      isBuyerMaker,
    });
  }
  return rows;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeWickRecChunk(legs: readonly WickRecLeg[], zstdLevel: number): Uint8Array {
  const c: Columns = {
    head: new ByteWriter(),
    key: new ByteWriter(),
    time: new ByteWriter(),
    flag: new ByteWriter(),
    price: new ByteWriter(),
    spread: new ByteWriter(),
    qtyA: new ByteWriter(),
    qtyB: new ByteWriter(),
    id: new ByteWriter(),
    raw: new ByteWriter(),
  };
  const present = legs.filter(l => l.rows.length > 0);
  c.head.byte(CODEC_VERSION);
  c.head.uint(present.length);
  for (const leg of present) {
    c.head.byte(leg.stream);
    c.head.uint(leg.symId);
    c.head.uint(leg.rows.length);
    let scale: { price: number; qty: number } | null = null;
    try {
      if (isTradeRecStream(leg.stream)) {
        const tradeRows = leg.rows as readonly WickRecTradeRow[];
        scale = tradeScales(tradeRows);
        if (scale) {
          for (const r of tradeRows) {
            if (r.price && r.qty) {
              toScaled(r.price, scale.price);
              toScaled(r.qty, scale.qty);
            }
          }
        }
      } else {
        const bookRows = leg.rows as readonly WickRecBookRow[];
        scale = bookScales(bookRows);
        if (scale) {
          for (const r of bookRows) {
            if (r.bid && r.ask) {
              const b = toScaled(r.bid, scale.price);
              toScaled(r.ask, scale.price);
              if (!Number.isSafeInteger(b)) { scale = null; break; }
            }
          }
        }
      }
    } catch {
      scale = null;
    }
    if (!scale) {
      const json = textEncoder.encode(JSON.stringify(leg.rows));
      c.head.byte(1);
      c.raw.uint(json.length);
      c.raw.bytes(json);
      continue;
    }
    c.head.byte(0);
    c.head.uint(scale.price);
    c.head.uint(scale.qty);
    if (isTradeRecStream(leg.stream)) encodeTradeLeg(c, leg.rows as readonly WickRecTradeRow[], scale);
    else encodeBookLeg(c, leg.rows as readonly WickRecBookRow[], scale);
  }
  const out = new ByteWriter();
  for (const name of COLUMN_ORDER) {
    const col = c[name].view();
    out.uint(col.length);
    out.bytes(col);
  }
  return zstdCompressSync(out.view(), { params: { [zlibConstants.ZSTD_c_compressionLevel]: zstdLevel } });
}

export function decodeWickRecChunk(
  data: Uint8Array,
  only?: { stream: WickRecStream; symId: number },
): WickRecLeg[] {
  const plain = zstdDecompressSync(data, { maxOutputLength: MAX_DECODED_BYTES });
  const outer = new ByteReader(plain);
  const rd = {} as Readers;
  for (const name of COLUMN_ORDER) rd[name] = new ByteReader(outer.bytes(outer.uint()));
  if (rd.head.byte() !== CODEC_VERSION) throw new Error('不支持的录制分块版本');
  const legCount = rd.head.uint();
  const legs: WickRecLeg[] = [];
  for (let i = 0; i < legCount; i++) {
    const stream = rd.head.byte();
    if (!isBookRecStream(stream) && !isTradeRecStream(stream)) throw new Error('录制分块流类型无效');
    const symId = rd.head.uint();
    const n = rd.head.uint();
    const mode = rd.head.byte();
    const wanted = !only || (only.stream === stream && only.symId === symId);
    if (mode === 1) {
      const json = rd.raw.bytes(rd.raw.uint());
      if (wanted) legs.push({ stream, symId, rows: JSON.parse(textDecoder.decode(json)) } as WickRecLeg);
      continue;
    }
    if (mode !== 0) throw new Error('录制分块编码方式无效');
    const scale = { price: rd.head.uint(), qty: rd.head.uint() };
    if (scale.price > 15 || scale.qty > 15) throw new Error('录制分块精度无效');
    if (isTradeRecStream(stream)) {
      const rows = decodeTradeLeg(rd, n, scale, wanted);
      if (wanted) legs.push({ stream, symId, rows });
    } else {
      const rows = decodeBookLeg(rd, n, scale, wanted);
      if (wanted) legs.push({ stream, symId, rows });
    }
  }
  return legs;
}
