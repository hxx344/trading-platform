// v1: key-bound checksum, row count, column modes, byte planes. Zero scale means millisecond deltas.
// Choose Int32 only when every value is exactly reversible. Otherwise keep the full Float64 column.
import { crc32, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export type NumericRow = (number | null)[];
const EMPTY = -0x80000000;
const invalid = (): never => { throw Error('历史压缩块无效'); };

export function packNumbers(key: string, scales: readonly number[], rows: readonly NumericRow[], limit: number, origin = 0) {
  const n = rows.length;
  if (!n || n > limit || rows.some(r => r.length !== scales.length)) invalid();
  const raw = Buffer.allocUnsafe(2 + scales.length * (1 + 8 * n));
  raw.writeUInt16LE(n);
  let pos = 2;
  const temp = Buffer.allocUnsafe(n * 8);
  for (let c = 0; c < scales.length; c++) {
    const scale = scales[c];
    let width = 4, last = origin;
    for (let i = 0; i < n; i++) {
      const v = rows[i]![c]!;
      if (v === null) { temp.writeInt32LE(EMPTY, 4 * i); continue; }
      const x = scale ? Math.round(v * scale) : v - last;
      if (!Number.isInteger(x) || x <= EMPTY || x > 0x7fffffff || !Object.is(scale ? x / scale : last + x, v) || Object.is(v, -0)) {
        width = 8;
        break;
      }
      temp.writeInt32LE(x, 4 * i);
      last = v;
    }
    if (width === 8) for (let i = 0; i < n; i++) {
      const v = rows[i]![c]!;
      if (v !== null && !Number.isFinite(v)) invalid();
      temp.writeDoubleLE(v ?? NaN, i * 8);
    }
    raw[pos++] = width;
    for (let b = 0; b < width; b++) for (let i = 0; i < n; i++) raw[pos++] = temp[i * width + b]!;
  }
  const data = raw.subarray(0, pos);
  const header = Buffer.alloc(5);
  // Single observations wait for sealing. Do not start a compressor per venue on each capture.
  header[0] = n === 1 ? 0 : 1;
  header.writeUInt32LE(crc32(data, crc32(key)), 1);
  return Buffer.concat([header, n === 1 ? data : zstdCompressSync(data)]);
}

export function unpackNumbers(key: string, scales: readonly number[], blob: unknown, limit: number, origin = 0): NumericRow[] {
  const maxOutputLength = 2 + scales.length * (1 + 8 * limit);
  if (!(blob instanceof Uint8Array) || blob.length < 6 || blob.length > maxOutputLength + 1024 || blob[0]! > 1) return invalid();
  const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  const raw = buf[0] ? zstdDecompressSync(buf.subarray(5), { maxOutputLength }) : buf.subarray(5);
  if (crc32(raw, crc32(key)) !== buf.readUInt32LE(1)) invalid();
  const n = raw.readUInt16LE();
  if (!n || n > limit) invalid();
  const rows = Array.from({ length: n }, (): NumericRow => []);
  const temp = Buffer.allocUnsafe(n * 8);
  let pos = 2;
  for (const scale of scales) {
    const width = raw[pos++]!;
    if ((width !== 4 && width !== 8) || pos + n * width > raw.length) invalid();
    for (let b = 0; b < width; b++) for (let i = 0; i < n; i++) temp[i * width + b] = raw[pos++]!;
    let last = origin;
    for (let i = 0; i < n; i++) {
      const v = width === 8 ? temp.readDoubleLE(i * 8) : temp.readInt32LE(i * 4);
      if (width === 8 ? Number.isNaN(v) : v === EMPTY) { rows[i]!.push(null); continue; }
      last = width === 8 ? v : scale ? v / scale : last + v;
      if (!Number.isFinite(last)) invalid();
      rows[i]!.push(last);
    }
  }
  if (pos !== raw.length) invalid();
  return rows;
}
