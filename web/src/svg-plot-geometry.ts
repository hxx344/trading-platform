// 复制自 project-aggregation 工作台 modules/monitor/lib/svg-plot.ts（提交 8bc3bee），增加阶梯线与像素列 M4 包络抽稀加速。
/** Geometry helpers for the lightweight hand-drawn SVG charts. */

const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
export const plotValue = (row: object, key: string) => finite((row as Record<string, unknown>)[key]);

/** Shared hover time so stacked charts show the same hour; subscribers re-render, the page does not. */
export type HoverStore = { get: () => number | null; set: (time: number | null) => void; subscribe: (listener: () => void) => () => void };
export function createHoverStore(): HoverStore {
  let time: number | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => time,
    set: next => {
      const normalized = next !== null && Number.isFinite(next) ? next : null;
      if (Object.is(normalized, time)) return;
      time = normalized;
      listeners.forEach(listener => listener());
    },
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** Index of the row nearest to target in rows sorted by time (copied from modules/monitor/modules/oil/chart-performance.mjs). */
export function nearestTimeIndex(rows: readonly { time: number }[], target: number): number {
  if (!rows.length || !Number.isFinite(target)) return -1;
  let low = 0, high = rows.length;
  while (low < high) { const middle = (low + high) >>> 1; if (rows[middle]!.time < target) low = middle + 1; else high = middle; }
  if (!low) return 0;
  if (low === rows.length) return rows.length - 1;
  return target - rows[low - 1]!.time <= rows[low]!.time - target ? low - 1 : low;
}

const STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 10];
// A fixed domain keeps its edges, so its grid sticks to steps that read as round numbers.
const FIXED_STEPS = [1, 2, 2.5, 5, 10];

function niceStep(min: number, max: number, count: number, steps = STEPS): number {
  const intervals = Number.isFinite(count) && count > 1 ? count - 1 : 1;
  const directSpan = max - min;
  if (!Number.isFinite(directSpan)) {
    const halfRaw = (max * 0.5 - min * 0.5) / intervals;
    const power = 10 ** Math.floor(Math.log10(halfRaw));
    const chosen = steps.find(step => step * power >= halfRaw * (1 - 1e-9)) ?? steps[steps.length - 1]!;
    const candidate = chosen * power * 2;
    return Number.isFinite(candidate) && candidate > 0 ? candidate : Number.MAX_VALUE * 0.5;
  }
  const raw = directSpan / intervals;
  if (!(raw > 0)) return Number.MIN_VALUE;
  const power = 10 ** Math.floor(Math.log10(raw));
  if (!(power > 0)) return raw;
  const chosen = steps.find(step => step * power >= raw * (1 - 1e-9)) ?? steps[steps.length - 1]!;
  const step = chosen * power;
  return Number.isFinite(step) && step > 0 ? step : raw;
}

function cleanTick(value: number, step: number, anchorMag: number): number {
  if (!Number.isFinite(value)) return value;
  const ratio = step > 0 ? anchorMag / step : 0;
  if (ratio < 1e9) return Number(value.toPrecision(12));
  const digits = Math.min(15, Math.max(12, Math.ceil(Math.log10(ratio)) + 2));
  return ratio < 1e14 ? Number(value.toPrecision(digits)) : value;
}

/**
 * Widen a data range to readable tick boundaries and list those ticks with one shared step,
 * so the outermost ticks sit on the plot edges. A flat range gets a small pad and one tick.
 */
export function niceAxis(min: number, max: number, count = 5): { domain: [number, number]; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { domain: [0, 1], ticks: [] };
  if (!(max > min)) {
    const pad = Math.max(Math.abs(min) * 0.05, 1e-9);
    const lo = min - pad, hi = max + pad;
    return { domain: hi > lo ? [lo, hi] : [min - 1, max + 1], ticks: [min] };
  }
  const step = niceStep(min, max, count);
  const qMin = min / step, qMax = max / step;
  if (
    !Number.isFinite(qMin)
    || !Number.isFinite(qMax)
    || Math.abs(qMin) >= Number.MAX_SAFE_INTEGER
    || Math.abs(qMax) >= Number.MAX_SAFE_INTEGER
  ) {
    const pad = Math.max(Math.abs(min) * 1e-12, max - min, 1e-9);
    const lo = min - pad, hi = max + pad;
    return { domain: hi > lo ? [lo, hi] : [min, max], ticks: [min] };
  }
  if (qMax - qMin > 10_000) {
    return { domain: [min, max], ticks: [min, max] };
  }
  const first = Math.floor(qMin + 1e-9), last = Math.ceil(qMax - 1e-9);
  const tickCount = Math.max(0, last - first + 1);
  const anchorMag = Math.max(Math.abs(min), Math.abs(max));
  const ticks: number[] = [];
  for (let k = 0; k < tickCount; k++) {
    const v = cleanTick((first + k) * step, step, anchorMag);
    if (Number.isFinite(v) && (ticks.length === 0 || v > ticks[ticks.length - 1]!)) ticks.push(v);
  }
  const lo = ticks.length > 0 && ticks[0]! <= min ? ticks[0]! : min;
  const hi = ticks.length > 1 && ticks[ticks.length - 1]! >= max ? ticks[ticks.length - 1]! : max;
  if (!(hi > lo)) {
    const pad = Math.max(Math.abs(min) * 1e-12, 1e-9);
    return { domain: [min - pad, max + pad], ticks: [min] };
  }
  return { domain: [lo, hi], ticks: ticks.length > 0 ? ticks : [lo, hi] };
}

/** Keep an explicit domain as given and list the round ticks that fall inside it. */
export function fixedAxis(min: number, max: number, count = 5): { domain: [number, number]; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return niceAxis(min, max, count);
  const step = niceStep(min, max, count, FIXED_STEPS);
  const qMin = min / step, qMax = max / step;
  if (
    !Number.isFinite(qMin)
    || !Number.isFinite(qMax)
    || Math.abs(qMin) >= Number.MAX_SAFE_INTEGER
    || Math.abs(qMax) >= Number.MAX_SAFE_INTEGER
    || qMax - qMin > 10_000
  ) {
    return { domain: [min, max], ticks: [min, max] };
  }
  const first = Math.ceil(qMin - 1e-9), last = Math.floor(qMax + 1e-9);
  const tickCount = Math.max(0, last - first + 1);
  const anchorMag = Math.max(Math.abs(min), Math.abs(max));
  const ticks: number[] = [];
  for (let k = 0; k < tickCount; k++) {
    const v = cleanTick((first + k) * step, step, anchorMag);
    if (Number.isFinite(v) && (ticks.length === 0 || v > ticks[ticks.length - 1]!)) ticks.push(v);
  }
  return { domain: [min, max], ticks };
}

type Scale = (value: number) => number;
const point = (x: number, y: number) => `${x.toFixed(1)},${y.toFixed(1)}`;

const TENTHS_CACHE_MAX = 20_000;
const TENTHS_STR: readonly string[] = Array.from(
  { length: TENTHS_CACHE_MAX },
  (_, i) => `${Math.trunc(i / 10)}.${i % 10}`,
);

function fmt1(v: number): string {
  if (v >= 0 && v < 1999.95) return TENTHS_STR[(v * 10 + 0.5) | 0]!;
  if (Math.abs(v) >= 1e14) return v.toFixed(1);
  const rounded = Math.round(v * 10);
  if (rounded >= 0 && rounded < TENTHS_CACHE_MAX) return TENTHS_STR[rounded]!;
  if (rounded === 0) return "0.0";
  const neg = rounded < 0;
  const abs = neg ? -rounded : rounded;
  if (abs < TENTHS_CACHE_MAX) return `-${TENTHS_STR[abs]!}`;
  const whole = Math.trunc(abs / 10);
  const tenths = abs - whole * 10;
  return (neg ? "-" : "") + whole + "." + tenths;
}

const DECIMATE_THRESHOLD = 1024;
const MAX_DECIMATE_COLS = 180;
const EMPTY_F64 = new Float64Array(0);
const EMPTY_I16 = new Int16Array(0);

interface CachedXProjection {
  readonly xFn: Scale;
  readonly fastAffine: boolean;
  readonly t0: number;
  readonly xBase: number;
  readonly xSlope: number;
  readonly cols: number;
  readonly colWidthT: number;
  readonly invSpanT: number;
  readonly px: Float64Array;
  readonly colOf: Int16Array;
  readonly monotonicAsc: boolean;
  readonly canDecimate: boolean;
  readonly keyEnvelopes: Map<string, Int32Array>;
  readonly bandEnvelopes: Map<string, Int32Array>;
}

const xProjectionCache = new WeakMap<readonly { time: number }[], CachedXProjection>();

function projPxAt(proj: CachedXProjection, rows: readonly { time: number }[], idx: number): number {
  return proj.fastAffine ? proj.xBase + (rows[idx]!.time - proj.t0) * proj.xSlope : proj.px[idx]!;
}

function projColAt(proj: CachedXProjection, rows: readonly { time: number }[], idx: number): number {
  if (!proj.fastAffine) return proj.colOf[idx]!;
  let c = ((rows[idx]!.time - proj.t0) * proj.invSpanT) | 0;
  if (c < 0) c = 0;
  else if (c >= proj.cols) c = proj.cols - 1;
  return c;
}

function getXProjection(rows: readonly { time: number }[], x: Scale): CachedXProjection {
  const existing = xProjectionCache.get(rows);
  if (existing && existing.xFn === x) return existing;

  const total = rows.length;
  if (total >= 2) {
    const tFirst = rows[0]!.time;
    const tEnd = rows[total - 1]!.time;
    if (Number.isFinite(tFirst) && Number.isFinite(tEnd) && tEnd > tFirst) {
      const x0 = x(tFirst);
      const x1 = x(tEnd);
      if (Number.isFinite(x0) && Number.isFinite(x1) && x1 > x0) {
        const tMid = 0.5 * (tFirst + tEnd);
        const tQtr = 0.75 * tFirst + 0.25 * tEnd;
        const isAffineX =
          Math.abs(x(tMid) - 0.5 * (x0 + x1)) <= 1e-5
          && Math.abs(x(tQtr) - (0.75 * x0 + 0.25 * x1)) <= 1e-5;
        if (isAffineX) {
          let prevT = tFirst;
          let allMonotonic = true;
          for (let i = 1; i < total; i++) {
            const t = rows[i]!.time;
            if (!(t >= prevT)) {
              allMonotonic = false;
              break;
            }
            prevT = t;
          }
          const tSpan = prevT - tFirst;
          const pxSpan = x1 - x0;
          if (allMonotonic && Number.isFinite(prevT) && tSpan > 0 && Number.isFinite(tSpan) && Number.isFinite(pxSpan)) {
            const cols = Math.min(MAX_DECIMATE_COLS, Math.max(64, Math.ceil(pxSpan)));
            const fastEntry: CachedXProjection = {
              xFn: x,
              fastAffine: true,
              t0: tFirst,
              xBase: x0,
              xSlope: pxSpan / tSpan,
              cols,
              colWidthT: tSpan / cols,
              invSpanT: cols / tSpan,
              px: EMPTY_F64,
              colOf: EMPTY_I16,
              monotonicAsc: true,
              canDecimate: true,
              keyEnvelopes: new Map(),
              bandEnvelopes: new Map(),
            };
            xProjectionCache.set(rows, fastEntry);
            return fastEntry;
          }
        }
      }
    }
  }

  const px = new Float64Array(total);
  const colOf = new Int16Array(total);
  let monotonicAsc = true;
  let prevPx = -Infinity;
  let pxMin = Infinity;
  let pxMax = -Infinity;

  for (let i = 0; i < total; i++) {
    const t = rows[i]!.time;
    if (!Number.isFinite(t)) {
      px[i] = Number.NaN;
      colOf[i] = -1;
      continue;
    }
    const val = x(t);
    if (!Number.isFinite(val)) {
      px[i] = Number.NaN;
      colOf[i] = -1;
      continue;
    }
    px[i] = val;
    if (val < prevPx - 1e-6) monotonicAsc = false;
    prevPx = val;
    if (val < pxMin) pxMin = val;
    if (val > pxMax) pxMax = val;
  }

  const pxSpan = pxMax - pxMin;
  const canDecimate = monotonicAsc && Number.isFinite(pxSpan) && pxSpan > 0;
  let cols = 0;
  if (canDecimate) {
    cols = Math.min(MAX_DECIMATE_COLS, Math.max(64, Math.ceil(pxSpan)));
    const invSpan = cols / pxSpan;
    for (let i = 0; i < total; i++) {
      const val = px[i]!;
      if (Number.isNaN(val)) {
        colOf[i] = -1;
      } else {
        let c = Math.floor((val - pxMin) * invSpan);
        if (c < 0) c = 0;
        else if (c >= cols) c = cols - 1;
        colOf[i] = c;
      }
    }
  }

  const entry: CachedXProjection = {
    xFn: x,
    fastAffine: false,
    t0: 0,
    xBase: 0,
    xSlope: 0,
    cols,
    colWidthT: 0,
    invSpanT: 0,
    px,
    colOf,
    monotonicAsc,
    canDecimate,
    keyEnvelopes: new Map(),
    bandEnvelopes: new Map(),
  };
  xProjectionCache.set(rows, entry);
  return entry;
}

function getAffineKeyEnvelope(proj: CachedXProjection, rows: readonly { time: number }[], key: string): Int32Array {
  const cached = proj.keyEnvelopes.get(key);
  if (cached) return cached;

  const total = rows.length;
  const recRows = rows as readonly Record<string, unknown>[];
  let outBuf = new Int32Array(MAX_DECIMATE_COLS * 5 + 32);
  let write = 0;
  let curCol = -1;
  let inGap = true;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0;
  let minV = Infinity, maxV = -Infinity;

  const ensureBuf = (extra: number) => {
    if (write + extra <= outBuf.length) return;
    const grown = new Int32Array(Math.max(outBuf.length * 2, write + extra + 32));
    grown.set(outBuf);
    outBuf = grown;
  };

  const flushCol = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    bucketTmp[3] = lastR;
    const unique = sortUniqueBucket(4);
    ensureBuf(unique + 1);
    for (let u = 0; u < unique; u++) outBuf[write++] = bucketTmp[u]!;
    curCol = -1;
  };

  if (proj.fastAffine) {
    const { t0, cols, colWidthT, invSpanT } = proj;
    let nextColT = -Infinity;
    for (let r = 0; r < total; r++) {
      const row = recRows[r]!;
      const rawVal = row[key];
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        flushCol();
        nextColT = -Infinity;
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      inGap = false;
      const t = rows[r]!.time;
      if (curCol >= 0 && t < nextColT) {
        lastR = r;
        if (rawVal < minV) { minV = rawVal; minR = r; }
        if (rawVal > maxV) { maxV = rawVal; maxR = r; }
      } else {
        let col = ((t - t0) * invSpanT) | 0;
        if (col < 0) col = 0;
        else if (col >= cols) col = cols - 1;
        if (col !== curCol) {
          flushCol();
          curCol = col;
          nextColT = col === cols - 1 ? Infinity : t0 + (col + 1) * colWidthT;
          firstR = lastR = minR = maxR = r;
          minV = maxV = rawVal;
        } else {
          lastR = r;
          if (rawVal < minV) { minV = rawVal; minR = r; }
          if (rawVal > maxV) { maxV = rawVal; maxR = r; }
        }
      }
    }
  } else {
    const { colOf } = proj;
    for (let r = 0; r < total; r++) {
      const col = colOf[r]!;
      if (col < 0) {
        flushCol();
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      const rawVal = recRows[r]![key];
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) {
        flushCol();
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      inGap = false;
      if (col !== curCol) {
        flushCol();
        curCol = col;
        firstR = lastR = minR = maxR = r;
        minV = maxV = rawVal;
      } else {
        lastR = r;
        if (rawVal < minV) { minV = rawVal; minR = r; }
        if (rawVal > maxV) { maxV = rawVal; maxR = r; }
      }
    }
  }
  flushCol();
  const sliced = outBuf.subarray(0, write);
  proj.keyEnvelopes.set(key, sliced);
  return sliced;
}

function getAffineBandEnvelope(proj: CachedXProjection, rows: readonly { time: number }[], upper: string, lower: string | number): Int32Array {
  const cacheKey = typeof lower === "string" ? `${upper}\0k:${lower}` : `${upper}\0n`;
  const cached = proj.bandEnvelopes.get(cacheKey);
  if (cached) return cached;

  const hasLowerKey = typeof lower === "string";
  const total = rows.length;
  const recRows = rows as readonly Record<string, unknown>[];
  let outBuf = new Int32Array(MAX_DECIMATE_COLS * 7 + 32);
  let write = 0;
  let curCol = -1;
  let inGap = true;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0, minLowR = 0, maxLowR = 0;
  let minV = Infinity, maxV = -Infinity, minLowV = Infinity, maxLowV = -Infinity;

  const ensureBuf = (extra: number) => {
    if (write + extra <= outBuf.length) return;
    const grown = new Int32Array(Math.max(outBuf.length * 2, write + extra + 32));
    grown.set(outBuf);
    outBuf = grown;
  };

  const flushCol = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    let c = 3;
    if (hasLowerKey) {
      bucketTmp[c++] = minLowR;
      bucketTmp[c++] = maxLowR;
    }
    bucketTmp[c++] = lastR;
    const unique = sortUniqueBucket(c);
    ensureBuf(unique + 1);
    for (let u = 0; u < unique; u++) outBuf[write++] = bucketTmp[u]!;
    curCol = -1;
  };

  if (proj.fastAffine) {
    const { t0, cols, colWidthT, invSpanT } = proj;
    let nextColT = -Infinity;
    for (let r = 0; r < total; r++) {
      const row = recRows[r]!;
      const rawHigh = row[upper];
      if (typeof rawHigh !== "number" || !Number.isFinite(rawHigh)) {
        flushCol();
        nextColT = -Infinity;
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      let rawLow = 0;
      if (hasLowerKey) {
        const lv = row[lower];
        if (typeof lv !== "number" || !Number.isFinite(lv)) {
          flushCol();
          nextColT = -Infinity;
          if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
          continue;
        }
        rawLow = lv;
      }
      inGap = false;
      const t = rows[r]!.time;
      if (curCol >= 0 && t < nextColT) {
        lastR = r;
        if (rawHigh < minV) { minV = rawHigh; minR = r; }
        if (rawHigh > maxV) { maxV = rawHigh; maxR = r; }
        if (hasLowerKey) {
          if (rawLow < minLowV) { minLowV = rawLow; minLowR = r; }
          if (rawLow > maxLowV) { maxLowV = rawLow; maxLowR = r; }
        }
      } else {
        let col = ((t - t0) * invSpanT) | 0;
        if (col < 0) col = 0;
        else if (col >= cols) col = cols - 1;
        if (col !== curCol) {
          flushCol();
          curCol = col;
          nextColT = col === cols - 1 ? Infinity : t0 + (col + 1) * colWidthT;
          firstR = lastR = minR = maxR = r;
          minV = maxV = rawHigh;
          if (hasLowerKey) {
            minLowR = maxLowR = r;
            minLowV = maxLowV = rawLow;
          }
        } else {
          lastR = r;
          if (rawHigh < minV) { minV = rawHigh; minR = r; }
          if (rawHigh > maxV) { maxV = rawHigh; maxR = r; }
          if (hasLowerKey) {
            if (rawLow < minLowV) { minLowV = rawLow; minLowR = r; }
            if (rawLow > maxLowV) { maxLowV = rawLow; maxLowR = r; }
          }
        }
      }
    }
  } else {
    const { colOf } = proj;
    for (let r = 0; r < total; r++) {
      const col = colOf[r]!;
      if (col < 0) {
        flushCol();
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      const row = recRows[r]!;
      const rawHigh = row[upper];
      if (typeof rawHigh !== "number" || !Number.isFinite(rawHigh)) {
        flushCol();
        if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
        continue;
      }
      let rawLow = 0;
      if (hasLowerKey) {
        const lv = row[lower];
        if (typeof lv !== "number" || !Number.isFinite(lv)) {
          flushCol();
          if (!inGap) { ensureBuf(1); outBuf[write++] = -1; inGap = true; }
          continue;
        }
        rawLow = lv;
      }
      inGap = false;
      if (col !== curCol) {
        flushCol();
        curCol = col;
        firstR = lastR = minR = maxR = r;
        minV = maxV = rawHigh;
        if (hasLowerKey) {
          minLowR = maxLowR = r;
          minLowV = maxLowV = rawLow;
        }
      } else {
        lastR = r;
        if (rawHigh < minV) { minV = rawHigh; minR = r; }
        if (rawHigh > maxV) { maxV = rawHigh; maxR = r; }
        if (hasLowerKey) {
          if (rawLow < minLowV) { minLowV = rawLow; minLowR = r; }
          if (rawLow > maxLowV) { maxLowV = rawLow; maxLowR = r; }
        }
      }
    }
  }
  flushCol();
  const sliced = outBuf.subarray(0, write);
  proj.bandEnvelopes.set(cacheKey, sliced);
  return sliced;
}

let probedY0 = 0;
let probedYSlope = 0;

/** Probe whether Scale `y` is affine linear (`y(v) = m * v + b`), capturing `probedY0` and `probedYSlope` for direct arithmetic projection. */
function probeAffineScale(y: Scale, v0: number, v1: number): boolean {
  const y0 = y(v0);
  const y1 = y(v1);
  if (!Number.isFinite(y0) || !Number.isFinite(y1)) return false;
  const mid = 0.5 * (v0 + v1);
  const qtr = 0.75 * v0 + 0.25 * v1;
  const yMid = y(mid);
  const yQtr = y(qtr);
  if (Math.abs(yMid - 0.5 * (y0 + y1)) <= 1e-6 && Math.abs(yQtr - (0.75 * y0 + 0.25 * y1)) <= 1e-6) {
    const slope = (y1 - y0) / (v1 - v0);
    const base = y0 - slope * v0;
    if (Number.isFinite(slope) && Number.isFinite(base)) {
      probedY0 = base;
      probedYSlope = slope;
      return true;
    }
  }
  return false;
}

let outCap = MAX_DECIMATE_COLS * 6 + 32;
let outX = new Float64Array(outCap);
let outY = new Float64Array(outCap);
let outBase = new Float64Array(outCap);
let outGroup = new Float64Array(outCap);
let outSlopes = new Float64Array(outCap);
let outXStr: string[] = new Array<string>(outCap);
const bucketTmp = new Int32Array(6);

function ensureOutCap(minCap: number): void {
  if (minCap <= outCap) return;
  let next = outCap * 2;
  while (next < minCap) next *= 2;
  outCap = next;
  outX = new Float64Array(next);
  outY = new Float64Array(next);
  outBase = new Float64Array(next);
  outGroup = new Float64Array(next);
  outSlopes = new Float64Array(next);
  outXStr = new Array<string>(next);
}

function sortUniqueBucket(count: number): number {
  for (let i = 1; i < count; i++) {
    const cur = bucketTmp[i]!;
    let j = i - 1;
    while (j >= 0 && bucketTmp[j]! > cur) {
      bucketTmp[j + 1] = bucketTmp[j]!;
      j--;
    }
    bucketTmp[j + 1] = cur;
  }
  let write = 0;
  let prev = -1;
  for (let i = 0; i < count; i++) {
    const idx = bucketTmp[i]!;
    if (idx > prev) {
      bucketTmp[write++] = idx;
      prev = idx;
    }
  }
  return write;
}

// A horizontal tangent at each extremum and a harmonic mean elsewhere keep each
// Bézier control point between the samples, even for very uneven time intervals.
function tangent(left: number, right: number): number {
  const prod = left * right;
  if (!(prod > 0)) return 0;
  if (Number.isFinite(prod)) {
    const t = (2 * prod) / (left + right);
    return Number.isFinite(t) ? t : 0;
  }
  return finite(2 / (1 / left + 1 / right)) ?? 0;
}

export type PlotCurve = "monotone" | { monotoneBy: string };

function emitMonotoneSegments(
  count: number,
  hasGroup: boolean,
  lower: string | number | undefined,
  useExactToFixed: boolean,
  allowSubpixelLinear: boolean,
): string {
  if (!count) return "";
  if (useExactToFixed) {
    const first = point(outX[0]!, outY[0]!);
    let res = count === 1 ? `M${first}L${first}` : `M${first}`;
    if (count > 1) {
      for (let k = 0; k < count - 1; k++) {
        outSlopes[k] = finite((outY[k + 1]! - outY[k]!) / (outX[k + 1]! - outX[k]!)) ?? 0;
      }
      let left = outSlopes[0]!;
      for (let k = 1; k < count; k++) {
        const ax = outX[k - 1]!, ay = outY[k - 1]!;
        const bx = outX[k]!, by = outY[k]!;
        const dx = (bx - ax) / 3;
        let right: number;
        if (k === count - 1) {
          right = outSlopes[k - 1]!;
        } else if (hasGroup) {
          const ga = outGroup[k - 1], gb = outGroup[k], gc = outGroup[k + 1];
          right = !Object.is(ga, gb) || !Object.is(gb, gc) ? 0 : tangent(outSlopes[k - 1]!, outSlopes[k]!);
        } else {
          right = tangent(outSlopes[k - 1]!, outSlopes[k]!);
        }
        if (!dx || !Number.isFinite(dx)) res += `L${point(bx, by)}`;
        else res += `C${point(ax + dx, ay + left * dx)} ${point(bx - dx, by - right * dx)} ${point(bx, by)}`;
        left = right;
      }
    }
    if (typeof lower === "number") {
      res += `L${point(outX[count - 1]!, outBase[count - 1]!)}L${point(outX[0]!, outBase[0]!)}Z`;
    } else if (lower !== undefined) {
      for (let k = count - 1; k >= 0; k--) res += `L${point(outX[k]!, outBase[k]!)}`;
      res += "Z";
    }
    return res;
  }

  const x0s = fmt1(outX[0]!);
  const y0s = fmt1(outY[0]!);
  let res = count === 1 ? "M" + x0s + "," + y0s + "L" + x0s + "," + y0s : "M" + x0s + "," + y0s;
  if (count > 1) {
    for (let k = 0; k < count - 1; k++) {
      const spanX = outX[k + 1]! - outX[k]!;
      const s = (outY[k + 1]! - outY[k]!) / spanX;
      outSlopes[k] = Number.isFinite(s) ? s : 0;
    }
    let left = outSlopes[0]!;
    for (let k = 1; k < count; k++) {
      const ax = outX[k - 1]!, ay = outY[k - 1]!;
      const bx = outX[k]!, by = outY[k]!;
      const spanX = bx - ax;
      let right: number;
      if (k === count - 1) {
        right = outSlopes[k - 1]!;
      } else if (hasGroup) {
        const ga = outGroup[k - 1], gb = outGroup[k], gc = outGroup[k + 1];
        right = !Object.is(ga, gb) || !Object.is(gb, gc) ? 0 : tangent(outSlopes[k - 1]!, outSlopes[k]!);
      } else {
        right = tangent(outSlopes[k - 1]!, outSlopes[k]!);
      }
      if (!spanX || !Number.isFinite(spanX) || (allowSubpixelLinear && spanX > 0 && spanX <= 1.2)) {
        res += "L" + fmt1(bx) + "," + fmt1(by);
      } else {
        const dx = spanX * (1 / 3);
        res +=
          "C" + fmt1(ax + dx) + "," + fmt1(ay + left * dx)
          + " " + fmt1(bx - dx) + "," + fmt1(by - right * dx)
          + " " + fmt1(bx) + "," + fmt1(by);
      }
      left = right;
    }
  }
  if (typeof lower === "number") {
    res += "L" + fmt1(outX[count - 1]!) + "," + fmt1(outBase[count - 1]!) + "L" + x0s + "," + fmt1(outBase[0]!) + "Z";
  } else if (lower !== undefined) {
    for (let k = count - 1; k >= 0; k--) res += "L" + fmt1(outX[k]!) + "," + fmt1(outBase[k]!);
    res += "Z";
  }
  return res;
}

function monotonePath(rows: readonly { time: number }[], key: string, x: Scale, y: Scale, curve: PlotCurve, lower?: string | number) {
  const total = rows.length;
  if (total === 0) return "";
  if (typeof lower === "number" && !Number.isFinite(lower)) return "";
  const hasGroup = curve !== "monotone";
  const groupKey = hasGroup ? curve.monotoneBy : "";

  if (total <= DECIMATE_THRESHOLD) {
    ensureOutCap(total);
    let path = "";
    let count = 0;
    const flushSmall = () => {
      if (!count) return;
      path += emitMonotoneSegments(count, hasGroup, lower, true, false);
      count = 0;
    };
    for (let r = 0; r < total; r++) {
      const row = rows[r]!;
      if (!Number.isFinite(row.time)) { flushSmall(); continue; }
      const value = plotValue(row, key);
      const low = typeof lower === "string" ? plotValue(row, lower) : lower;
      if (value === null || low === null) { flushSmall(); continue; }
      const px = x(row.time), py = y(value), base = low === undefined ? py : y(low);
      if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(base)) { flushSmall(); continue; }
      outX[count] = px;
      outY[count] = py;
      outBase[count] = base;
      if (hasGroup) {
        const g = plotValue(row, groupKey);
        outGroup[count] = g === null ? Number.NaN : g;
      }
      count++;
    }
    flushSmall();
    return path;
  }

  const proj = getXProjection(rows, x);
  if (!proj.canDecimate) {
    ensureOutCap(total);
    let path = "";
    let count = 0;
    const flushFallback = () => {
      if (!count) return;
      path += emitMonotoneSegments(count, hasGroup, lower, false, false);
      count = 0;
    };
    for (let r = 0; r < total; r++) {
      const px = proj.px[r]!;
      if (Number.isNaN(px)) { flushFallback(); continue; }
      const row = rows[r]!;
      const value = plotValue(row, key);
      const low = typeof lower === "string" ? plotValue(row, lower) : lower;
      if (value === null || low === null) { flushFallback(); continue; }
      const py = y(value), base = low === undefined ? py : y(low);
      if (!Number.isFinite(py) || !Number.isFinite(base)) { flushFallback(); continue; }
      outX[count] = px;
      outY[count] = py;
      outBase[count] = base;
      if (hasGroup) {
        const g = plotValue(row, groupKey);
        outGroup[count] = g === null ? Number.NaN : g;
      }
      count++;
    }
    flushFallback();
    return path;
  }

  // Fast single-pass M4 column envelope decimation
  const recRows = rows as readonly Record<string, unknown>[];
  const { fastAffine, t0, xBase, xSlope, px: pxArr } = proj;
  const affineY = probeAffineScale(y, 0, 100);
  const y0 = probedY0;
  const ySlope = probedYSlope;
  if (!hasGroup && lower === undefined && affineY) {
    const env = getAffineKeyEnvelope(proj, rows, key);
    ensureOutCap(env.length + 4);
    let res = "";
    let count = 0;
    const flushEnvRun = () => {
      if (!count) return;
      res += emitMonotoneSegments(count, false, undefined, false, true);
      count = 0;
    };
    for (let i = 0; i < env.length; i++) {
      const idx = env[i]!;
      if (idx < 0) { flushEnvRun(); continue; }
      const py = y0 + (recRows[idx]![key] as number) * ySlope;
      if (!Number.isFinite(py)) { flushEnvRun(); continue; }
      outX[count] = fastAffine ? xBase + (rows[idx]!.time - t0) * xSlope : pxArr[idx]!;
      outY[count] = py;
      outBase[count] = py;
      count++;
    }
    flushEnvRun();
    return res;
  }
  const hasLowerKey = typeof lower === "string";
  const constBase = typeof lower === "number" ? y(lower) : Number.NaN;
  if (typeof lower === "number" && !Number.isFinite(constBase)) return "";

  ensureOutCap(hasGroup ? total : MAX_DECIMATE_COLS * 6 + 32);
  let path = "";
  let count = 0;
  let curCol = -1;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0, minLowR = 0, maxLowR = 0;
  let minV = Infinity, maxV = -Infinity, minLowV = Infinity, maxLowV = -Infinity;
  let prevGroup = Number.NaN;

  const commitColumn = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    let c = 3;
    if (hasLowerKey) {
      bucketTmp[c++] = minLowR;
      bucketTmp[c++] = maxLowR;
    }
    bucketTmp[c++] = lastR;
    const unique = sortUniqueBucket(c);
    for (let u = 0; u < unique; u++) {
      const idx = bucketTmp[u]!;
      const row = recRows[idx]!;
      const py = affineY ? y0 + (row[key] as number) * ySlope : y(row[key] as number);
      const base = hasLowerKey
        ? (affineY ? y0 + (row[lower] as number) * ySlope : y(row[lower] as number))
        : lower === undefined ? py : constBase;
      if (!Number.isFinite(py) || !Number.isFinite(base)) continue;
      outX[count] = projPxAt(proj, rows, idx);
      outY[count] = py;
      outBase[count] = base;
      if (hasGroup) {
        const gv = row[groupKey];
        outGroup[count] = typeof gv === "number" && Number.isFinite(gv) ? gv : Number.NaN;
      }
      count++;
    }
    curCol = -1;
  };

  const flushRun = () => {
    commitColumn();
    if (!count) return;
    path += emitMonotoneSegments(count, hasGroup, lower, false, true);
    count = 0;
  };

  for (let r = 0; r < total; r++) {
    const col = projColAt(proj, rows, r);
    if (col < 0) { flushRun(); continue; }
    const row = recRows[r]!;
    const rawVal = row[key];
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) { flushRun(); continue; }
    let rawLow = 0;
    if (hasLowerKey) {
      const lv = row[lower];
      if (typeof lv !== "number" || !Number.isFinite(lv)) { flushRun(); continue; }
      rawLow = lv;
    }
    const metricVal = affineY ? rawVal : y(rawVal);
    if (!affineY && !Number.isFinite(metricVal)) { flushRun(); continue; }
    const metricLow = hasLowerKey ? (affineY ? rawLow : y(rawLow)) : 0;
    if (hasLowerKey && !affineY && !Number.isFinite(metricLow)) { flushRun(); continue; }

    let gVal = Number.NaN;
    let groupChanged = false;
    if (hasGroup) {
      const gv = row[groupKey];
      gVal = typeof gv === "number" && Number.isFinite(gv) ? gv : Number.NaN;
      groupChanged = curCol >= 0 && !Object.is(gVal, prevGroup);
    }

    if (col !== curCol || groupChanged) {
      commitColumn();
      curCol = col;
      firstR = lastR = minR = maxR = r;
      minV = maxV = metricVal;
      if (hasLowerKey) {
        minLowR = maxLowR = r;
        minLowV = maxLowV = metricLow;
      }
      prevGroup = gVal;
    } else {
      lastR = r;
      if (metricVal < minV) { minV = metricVal; minR = r; }
      if (metricVal > maxV) { maxV = metricVal; maxR = r; }
      if (hasLowerKey) {
        if (metricLow < minLowV) { minLowV = metricLow; minLowR = r; }
        if (metricLow > maxLowV) { maxLowV = metricLow; maxLowR = r; }
      }
    }
  }
  flushRun();
  return path;
}

/** Missing values start a new subpath; an isolated value still draws a zero-length round segment. */
export function linePath(rows: readonly ({ time: number })[], key: string, x: Scale, y: Scale, step = false, curve?: PlotCurve) {
  if (!step && curve) return monotonePath(rows, key, x, y, curve);
  const total = rows.length;
  if (total === 0) return "";

  // A column's extrema do not say when a step returned to its old value.
  // Drop only interior points of a constant run. Preserve its end before a gap.
  if (step && total > DECIMATE_THRESHOLD) {
    let path = '', previous: number | null = null, end: number | null = null;
    const finish = () => {
      if (end !== null) path += 'H' + end.toFixed(1);
      previous = end = null;
    };
    for (const row of rows) {
      const value = plotValue(row, key);
      if (value === null || !Number.isFinite(row.time)) { finish(); continue; }
      const px = x(row.time), py = y(value);
      if (!Number.isFinite(px) || !Number.isFinite(py)) { finish(); continue; }
      if (previous === py) { end = px; continue; }
      if (previous === null) {
        const at = point(px, py);
        path += `M${at}L${at}`;
      } else path += `H${px.toFixed(1)}V${py.toFixed(1)}`;
      previous = py;
      end = null;
    }
    finish();
    return path;
  }

  if (total <= DECIMATE_THRESHOLD) {
    let path = "", connected = false;
    for (let r = 0; r < total; r++) {
      const row = rows[r]!;
      if (!Number.isFinite(row.time)) { connected = false; continue; }
      const value = plotValue(row, key);
      if (value === null) { connected = false; continue; }
      const px = x(row.time), py = y(value);
      if (!Number.isFinite(px) || !Number.isFinite(py)) { connected = false; continue; }
      const at = point(px, py);
      if (!connected) path += `M${at}L${at}`;
      else path += step ? `H${px.toFixed(1)}V${py.toFixed(1)}` : `L${at}`;
      connected = true;
    }
    return path;
  }

  const proj = getXProjection(rows, x);
  const recRows = rows as readonly Record<string, unknown>[];
  const { fastAffine, t0, xBase, xSlope, px: pxArr } = proj;
  if (!proj.canDecimate) {
    let res = "";
    let connected = false;
    for (let r = 0; r < total; r++) {
      const px = pxArr[r]!;
      if (Number.isNaN(px)) { connected = false; continue; }
      const rawVal = recRows[r]![key];
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) { connected = false; continue; }
      const py = y(rawVal);
      if (!Number.isFinite(py)) { connected = false; continue; }
      const sx = fmt1(px), sy = fmt1(py);
      if (!connected) res += "M" + sx + "," + sy + "L" + sx + "," + sy;
      else res += step ? "H" + sx + "V" + sy : "L" + sx + "," + sy;
      connected = true;
    }
    return res;
  }

  const affineY = probeAffineScale(y, 0, 100);
  const y0 = probedY0;
  const ySlope = probedYSlope;
  if (affineY) {
    const env = getAffineKeyEnvelope(proj, rows, key);
    let res = "";
    let connected = false;
    for (let i = 0; i < env.length; i++) {
      const idx = env[i]!;
      if (idx < 0) { connected = false; continue; }
      const py = y0 + (recRows[idx]![key] as number) * ySlope;
      if (!Number.isFinite(py)) { connected = false; continue; }
      const px = fastAffine ? xBase + (rows[idx]!.time - t0) * xSlope : pxArr[idx]!;
      const sx = fmt1(px), sy = fmt1(py);
      if (!connected) {
        res += "M" + sx + "," + sy + "L" + sx + "," + sy;
        connected = true;
      } else {
        res += step ? "H" + sx + "V" + sy : "L" + sx + "," + sy;
      }
    }
    return res;
  }
  let res = "";
  let connected = false;
  let curCol = -1;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0;
  let minV = Infinity, maxV = -Infinity;

  const commitColumn = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    bucketTmp[3] = lastR;
    const unique = sortUniqueBucket(4);
    for (let u = 0; u < unique; u++) {
      const idx = bucketTmp[u]!;
      const py = y(recRows[idx]![key] as number);
      if (!Number.isFinite(py)) { connected = false; continue; }
      const px = projPxAt(proj, rows, idx);
      const sx = fmt1(px), sy = fmt1(py);
      if (!connected) {
        res += "M" + sx + "," + sy + "L" + sx + "," + sy;
        connected = true;
      } else {
        res += step ? "H" + sx + "V" + sy : "L" + sx + "," + sy;
      }
    }
    curCol = -1;
  };

  for (let r = 0; r < total; r++) {
    const col = projColAt(proj, rows, r);
    if (col < 0) { commitColumn(); connected = false; continue; }
    const rawVal = recRows[r]![key];
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) { commitColumn(); connected = false; continue; }
    const metricVal = y(rawVal);
    if (!Number.isFinite(metricVal)) { commitColumn(); connected = false; continue; }
    if (col !== curCol) {
      commitColumn();
      curCol = col;
      firstR = lastR = minR = maxR = r;
      minV = maxV = metricVal;
    } else {
      lastR = r;
      if (metricVal < minV) { minV = metricVal; minR = r; }
      if (metricVal > maxV) { maxV = metricVal; maxR = r; }
    }
  }
  commitColumn();
  return res;
}

/** Closed polygons between `upper` and `lower` (a key or a constant baseline) for each unbroken run. */
export function bandPath(rows: readonly ({ time: number })[], upper: string, lower: string | number, x: Scale, y: Scale, step = false, curve?: PlotCurve) {
  if (!step && curve) return monotonePath(rows, upper, x, y, curve, lower);
  const total = rows.length;
  if (total === 0) return "";
  if (typeof lower === "number" && !Number.isFinite(lower)) return "";

  if (total <= DECIMATE_THRESHOLD) {
    let path = "";
    let run: { px: number; hy: number; ly: number }[] = [];
    const flush = () => {
      if (run.length) {
        if (step) {
          let up = `M${point(run[0]!.px, run[0]!.hy)}`;
          for (let i = 1; i < run.length; i++) up += `H${run[i]!.px.toFixed(1)}V${run[i]!.hy.toFixed(1)}`;
          let down = `L${point(run[run.length - 1]!.px, run[run.length - 1]!.ly)}`;
          for (let i = run.length - 2; i >= 0; i--) down += `V${run[i]!.ly.toFixed(1)}H${run[i]!.px.toFixed(1)}`;
          path += `${up}${down}Z`;
        } else {
          const lowerPts: string[] = [];
          for (let index = run.length - 1; index >= 0; index--) lowerPts.push(point(run[index]!.px, run[index]!.ly));
          path += `M${run.map(item => point(item.px, item.hy)).join("L")}L${lowerPts.join("L")}Z`;
        }
      }
      run = [];
    };
    for (let r = 0; r < total; r++) {
      const row = rows[r]!;
      if (!Number.isFinite(row.time)) { flush(); continue; }
      const high = plotValue(row, upper), low = typeof lower === "number" ? lower : plotValue(row, lower);
      if (high === null || low === null) { flush(); continue; }
      const px = x(row.time), hy = y(high), ly = y(low);
      if (!Number.isFinite(px) || !Number.isFinite(hy) || !Number.isFinite(ly)) { flush(); continue; }
      run.push({ px, hy, ly });
    }
    flush();
    return path;
  }

  const proj = getXProjection(rows, x);
  const recRows = rows as readonly Record<string, unknown>[];
  const { fastAffine, t0, xBase, xSlope, px: pxArr } = proj;
  const hasLowerKey = typeof lower === "string";
  const constLy = typeof lower === "number" ? y(lower) : Number.NaN;
  if (typeof lower === "number" && !Number.isFinite(constLy)) return "";

  const emitBandRunStr = (count: number): string => {
    if (!count) return "";
    if (step) {
      const sx0 = fmt1(outX[0]!);
      outXStr[0] = sx0;
      let s = "M" + sx0 + "," + fmt1(outY[0]!);
      for (let k = 1; k < count; k++) {
        const sx = fmt1(outX[k]!);
        outXStr[k] = sx;
        s += "H" + sx + "V" + fmt1(outY[k]!);
      }
      s += "L" + outXStr[count - 1]! + "," + fmt1(outBase[count - 1]!);
      for (let k = count - 2; k >= 0; k--) s += "V" + fmt1(outBase[k]!) + "H" + outXStr[k]!;
      return s + "Z";
    }
    const sx0 = fmt1(outX[0]!);
    outXStr[0] = sx0;
    let s = "M" + sx0 + "," + fmt1(outY[0]!);
    for (let k = 1; k < count; k++) {
      const sx = fmt1(outX[k]!);
      outXStr[k] = sx;
      s += "L" + sx + "," + fmt1(outY[k]!);
    }
    for (let k = count - 1; k >= 0; k--) s += "L" + outXStr[k]! + "," + fmt1(outBase[k]!);
    return s + "Z";
  };

  if (!proj.canDecimate) {
    ensureOutCap(total);
    let res = "";
    let count = 0;
    const flushFallback = () => { res += emitBandRunStr(count); count = 0; };
    for (let r = 0; r < total; r++) {
      const px = pxArr[r]!;
      if (Number.isNaN(px)) { flushFallback(); continue; }
      const row = recRows[r]!;
      const high = row[upper];
      if (typeof high !== "number" || !Number.isFinite(high)) { flushFallback(); continue; }
      const hy = y(high);
      let ly = constLy;
      if (hasLowerKey) {
        const low = row[lower];
        if (typeof low !== "number" || !Number.isFinite(low)) { flushFallback(); continue; }
        ly = y(low);
      }
      if (!Number.isFinite(hy) || !Number.isFinite(ly)) { flushFallback(); continue; }
      outX[count] = px;
      outY[count] = hy;
      outBase[count] = ly;
      count++;
    }
    flushFallback();
    return res;
  }

  ensureOutCap(MAX_DECIMATE_COLS * 6 + 32);
  const affineY = probeAffineScale(y, 0, 100);
  const y0 = probedY0;
  const ySlope = probedYSlope;
  if (affineY) {
    const env = getAffineBandEnvelope(proj, rows, upper, lower);
    ensureOutCap(env.length + 4);
    let res = "";
    let count = 0;
    const flushEnvRun = () => {
      res += emitBandRunStr(count);
      count = 0;
    };
    for (let i = 0; i < env.length; i++) {
      const idx = env[i]!;
      if (idx < 0) { flushEnvRun(); continue; }
      const row = recRows[idx]!;
      const hy = y0 + (row[upper] as number) * ySlope;
      const ly = hasLowerKey ? y0 + (row[lower] as number) * ySlope : constLy;
      if (!Number.isFinite(hy) || !Number.isFinite(ly)) { flushEnvRun(); continue; }
      outX[count] = fastAffine ? xBase + (rows[idx]!.time - t0) * xSlope : pxArr[idx]!;
      outY[count] = hy;
      outBase[count] = ly;
      count++;
    }
    flushEnvRun();
    return res;
  }
  let res = "";
  let count = 0;
  let curCol = -1;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0, minLowR = 0, maxLowR = 0;
  let minV = Infinity, maxV = -Infinity, minLowV = Infinity, maxLowV = -Infinity;

  const commitColumn = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    let c = 3;
    if (hasLowerKey) {
      bucketTmp[c++] = minLowR;
      bucketTmp[c++] = maxLowR;
    }
    bucketTmp[c++] = lastR;
    const unique = sortUniqueBucket(c);
    for (let u = 0; u < unique; u++) {
      const idx = bucketTmp[u]!;
      const row = recRows[idx]!;
      const hy = y(row[upper] as number);
      const ly = hasLowerKey ? y(row[lower] as number) : constLy;
      if (!Number.isFinite(hy) || !Number.isFinite(ly)) continue;
      outX[count] = projPxAt(proj, rows, idx);
      outY[count] = hy;
      outBase[count] = ly;
      count++;
    }
    curCol = -1;
  };

  const flushRun = () => {
    commitColumn();
    res += emitBandRunStr(count);
    count = 0;
  };

  for (let r = 0; r < total; r++) {
    const col = projColAt(proj, rows, r);
    if (col < 0) { flushRun(); continue; }
    const row = recRows[r]!;
    const rawHigh = row[upper];
    if (typeof rawHigh !== "number" || !Number.isFinite(rawHigh)) { flushRun(); continue; }
    let rawLow = 0;
    if (hasLowerKey) {
      const lv = row[lower];
      if (typeof lv !== "number" || !Number.isFinite(lv)) { flushRun(); continue; }
      rawLow = lv;
    }
    const metricHigh = y(rawHigh);
    if (!Number.isFinite(metricHigh)) { flushRun(); continue; }
    const metricLow = hasLowerKey ? y(rawLow) : 0;
    if (hasLowerKey && !Number.isFinite(metricLow)) { flushRun(); continue; }

    if (col !== curCol) {
      commitColumn();
      curCol = col;
      firstR = lastR = minR = maxR = r;
      minV = maxV = metricHigh;
      if (hasLowerKey) {
        minLowR = maxLowR = r;
        minLowV = maxLowV = metricLow;
      }
    } else {
      lastR = r;
      if (metricHigh < minV) { minV = metricHigh; minR = r; }
      if (metricHigh > maxV) { maxV = metricHigh; maxR = r; }
      if (hasLowerKey) {
        if (metricLow < minLowV) { minLowV = metricLow; minLowR = r; }
        if (metricLow > maxLowV) { maxLowV = metricLow; maxLowR = r; }
      }
    }
  }
  flushRun();
  return res;
}

/** One zero-length segment per value; a round cap of width 2r draws every dot in a single path. */
export function dotsPath(rows: readonly ({ time: number })[], key: string, x: Scale, y: Scale) {
  const total = rows.length;
  if (total === 0) return "";
  if (total <= DECIMATE_THRESHOLD) {
    let path = "";
    for (let r = 0; r < total; r++) {
      const row = rows[r]!;
      if (!Number.isFinite(row.time)) continue;
      const value = plotValue(row, key);
      if (value === null) continue;
      const px = x(row.time), py = y(value);
      if (!Number.isFinite(px) || !Number.isFinite(py)) continue;
      const at = point(px, py);
      path += `M${at}L${at}`;
    }
    return path;
  }

  const proj = getXProjection(rows, x);
  const recRows = rows as readonly Record<string, unknown>[];
  const { fastAffine, t0, xBase, xSlope, px: pxArr } = proj;
  if (!proj.canDecimate) {
    let res = "";
    for (let r = 0; r < total; r++) {
      const px = pxArr[r]!;
      if (Number.isNaN(px)) continue;
      const rawVal = recRows[r]![key];
      if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) continue;
      const py = y(rawVal);
      if (!Number.isFinite(py)) continue;
      const sx = fmt1(px), sy = fmt1(py);
      res += "M" + sx + "," + sy + "L" + sx + "," + sy;
    }
    return res;
  }

  const affineY = probeAffineScale(y, 0, 100);
  const y0 = probedY0;
  const ySlope = probedYSlope;
  if (affineY) {
    const env = getAffineKeyEnvelope(proj, rows, key);
    let res = "";
    let prevSx = "";
    let prevSy = "";
    for (let i = 0; i < env.length; i++) {
      const idx = env[i]!;
      if (idx < 0) continue;
      const py = y0 + (recRows[idx]![key] as number) * ySlope;
      if (!Number.isFinite(py)) continue;
      const px = fastAffine ? xBase + (rows[idx]!.time - t0) * xSlope : pxArr[idx]!;
      const sx = fmt1(px), sy = fmt1(py);
      if (sx === prevSx && sy === prevSy) continue;
      prevSx = sx;
      prevSy = sy;
      res += "M" + sx + "," + sy + "L" + sx + "," + sy;
    }
    return res;
  }
  let res = "";
  let prevSx = "";
  let prevSy = "";
  let curCol = -1;
  let firstR = 0, lastR = 0, minR = 0, maxR = 0;
  let minV = Infinity, maxV = -Infinity;

  const commitColumn = () => {
    if (curCol < 0) return;
    bucketTmp[0] = firstR;
    bucketTmp[1] = minR;
    bucketTmp[2] = maxR;
    bucketTmp[3] = lastR;
    const unique = sortUniqueBucket(4);
    for (let u = 0; u < unique; u++) {
      const idx = bucketTmp[u]!;
      const py = y(recRows[idx]![key] as number);
      if (!Number.isFinite(py)) continue;
      const px = projPxAt(proj, rows, idx);
      const sx = fmt1(px), sy = fmt1(py);
      if (sx === prevSx && sy === prevSy) continue;
      prevSx = sx;
      prevSy = sy;
      res += "M" + sx + "," + sy + "L" + sx + "," + sy;
    }
    curCol = -1;
  };

  for (let r = 0; r < total; r++) {
    const col = projColAt(proj, rows, r);
    if (col < 0) { commitColumn(); continue; }
    const rawVal = recRows[r]![key];
    if (typeof rawVal !== "number" || !Number.isFinite(rawVal)) { commitColumn(); continue; }
    const metricVal = y(rawVal);
    if (!Number.isFinite(metricVal)) { commitColumn(); continue; }
    if (col !== curCol) {
      commitColumn();
      curCol = col;
      firstR = lastR = minR = maxR = r;
      minV = maxV = metricVal;
    } else {
      lastR = r;
      if (metricVal < minV) { minV = metricVal; minR = r; }
      if (metricVal > maxV) { maxV = metricVal; maxR = r; }
    }
  }
  commitColumn();
  return res;
}

export function inPlotDomain(value: number, yDomain: readonly [number, number]): boolean {
  if (!Number.isFinite(value) || !Number.isFinite(yDomain[0]) || !Number.isFinite(yDomain[1])) return false;
  const low = Math.min(yDomain[0], yDomain[1]), high = Math.max(yDomain[0], yDomain[1]);
  return value >= low && value <= high;
}

export function clampedBandY(from: number, to: number, y: Scale, topBound: number, bottomBound: number): { y: number; height: number } {
  const loBound = Number.isFinite(topBound) && Number.isFinite(bottomBound) ? Math.min(topBound, bottomBound) : 0;
  const hiBound = Number.isFinite(topBound) && Number.isFinite(bottomBound) ? Math.max(topBound, bottomBound) : loBound;
  if (!Number.isFinite(from) || !Number.isFinite(to)) return { y: loBound, height: 0 };
  const rawA = y(from), rawB = y(to);
  if (!Number.isFinite(rawA) || !Number.isFinite(rawB)) return { y: loBound, height: 0 };
  const rawTop = Math.min(rawA, rawB), rawBottom = Math.max(rawA, rawB);
  const yTop = Math.max(loBound, Math.min(hiBound, rawTop));
  const yBottom = Math.max(loBound, Math.min(hiBound, rawBottom));
  return { y: yTop, height: Math.max(0, yBottom - yTop) };
}
