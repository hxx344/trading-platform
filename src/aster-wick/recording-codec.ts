// Columnar delta + zstd codec for aster-wick shadow recording chunks.
// One chunk holds the rows of every leg for a time window; each leg keeps its exact L214 keys and decimal strings.
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export const WICK_REC_STREAM_BINANCE_BOOK = 0;
export const WICK_REC_STREAM_ASTER_BOOK = 1;
export const WICK_REC_STREAM_ASTER_TRADE = 2;
export type WickRecStream = 0 | 1 | 2;

export const WICK_REC_SEGMENT_ZSTD_LEVEL = 3;
export const WICK_REC_SEALED_ZSTD_LEVEL = 19;

const CODEC_VERSION = 1;
const SEQ_PER_MS = 1_000;
// Deltas of two values below this bound stay exact in a double and their zigzag code stays a safe integer.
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
  | { stream: 0 | 1; symId: number; rows: WickRecBookRow[] }
  | { stream: 2; symId: number; rows: WickRecTradeRow[] };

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

  /** Unsigned LEB128 of a non-negative safe integer (arithmetic, so values above 2^32 stay exact). */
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
      if (b < 128) return v;
      mul *= 128;
    }
    throw new Error('录制分块整数过长');
  }

  int(): number {
    const u = this.uint();
    return u % 2 === 0 ? u / 2 : -(u + 1) / 2;
  }

  bytes(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error('录制分块数据不完整');
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
}

/** Scale shared by a decimal column: every value must print back to its original string at this scale. */
function columnScale(values: Iterable<string | null>): number | null {
  let scale: number | null = null;
  for (const v of values) {
    if (v === null) continue;
    const m = DECIMAL_RE.exec(v);
    if (!m) return null;
    const dp = m[2]?.length ?? 0;
    if (scale === null) scale = dp;
    else if (scale !== dp) return null;
    if (v.length - (dp > 0 ? 1 : 0) > 15) return null;
  }
  return scale ?? 0;
}

function toScaled(v: string, scale: number): number {
  return scale === 0 ? Number(v) : Number(v.slice(0, v.length - scale - 1) + v.slice(v.length - scale));
}

function fromScaled(n: number, scale: number): string {
  const digits = String(n);
  if (scale === 0) return digits;
  const padded = digits.padStart(scale + 1, '0');
  return `${padded.slice(0, padded.length - scale)}.${padded.slice(padded.length - scale)}`;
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

// A key on a fresh millisecond always has seq 0, so the common case costs one small varint of elapsed ms.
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

// With keep=false the columns are still consumed so later legs stay aligned, but no row is built.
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

/** Encode legs (rows ascending by `k` within each leg) into one compressed chunk. Legs with no rows are skipped. */
export function encodeWickRecChunk(legs: readonly WickRecLeg[], zstdLevel: number): Uint8Array {
  const c = Object.fromEntries(COLUMN_ORDER.map(name => [name, new ByteWriter()])) as unknown as Columns;
  const present = legs.filter(l => l.rows.length > 0);
  c.head.byte(CODEC_VERSION);
  c.head.uint(present.length);
  for (const leg of present) {
    c.head.byte(leg.stream);
    c.head.uint(leg.symId);
    c.head.uint(leg.rows.length);
    const scale = leg.stream === 2 ? tradeScales(leg.rows) : bookScales(leg.rows);
    if (!scale) {
      // Rows the columnar form cannot reproduce byte for byte are kept verbatim.
      const json = textEncoder.encode(JSON.stringify(leg.rows));
      c.head.byte(1);
      c.raw.uint(json.length);
      c.raw.bytes(json);
      continue;
    }
    c.head.byte(0);
    c.head.uint(scale.price);
    c.head.uint(scale.qty);
    if (leg.stream === 2) encodeTradeLeg(c, leg.rows, scale);
    else encodeBookLeg(c, leg.rows, scale);
  }
  const out = new ByteWriter();
  for (const name of COLUMN_ORDER) {
    const col = c[name].view();
    out.uint(col.length);
    out.bytes(col);
  }
  return zstdCompressSync(out.view(), { params: { [zlibConstants.ZSTD_c_compressionLevel]: zstdLevel } });
}

/**
 * Decode a chunk. With `only`, legs that do not match are parsed just far enough to stay aligned and are not returned.
 */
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
    if (stream !== 0 && stream !== 1 && stream !== 2) throw new Error('录制分块流类型无效');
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
    if (stream === 2) {
      const rows = decodeTradeLeg(rd, n, scale, wanted);
      if (wanted) legs.push({ stream, symId, rows });
    } else {
      const rows = decodeBookLeg(rd, n, scale, wanted);
      if (wanted) legs.push({ stream, symId, rows });
    }
  }
  return legs;
}
