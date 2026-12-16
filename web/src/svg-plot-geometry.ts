// 复制自 project-aggregation 工作台 modules/monitor/lib/svg-plot.ts（提交 8bc3bee），增加阶梯线。
/** Geometry helpers for the lightweight hand-drawn SVG charts. */

const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
export const plotValue = (row: object, key: string) => finite((row as Record<string, unknown>)[key]);

const STEPS = [1, 1.5, 2, 2.5, 3, 4, 5, 10];
// A fixed domain keeps its edges, so its grid sticks to steps that read as round numbers.
const FIXED_STEPS = [1, 2, 2.5, 5, 10];
function niceStep(span: number, count: number, steps = STEPS) {
  const raw = span / Math.max(1, count - 1);
  const power = 10 ** Math.floor(Math.log10(raw));
  return steps.find(step => step * power >= raw * (1 - 1e-9))! * power;
}
const clean = (value: number) => Number(value.toPrecision(12));

/**
 * Widen a data range to readable tick boundaries and list those ticks with one shared step,
 * so the outermost ticks sit on the plot edges. A flat range gets a small pad and one tick.
 */
export function niceAxis(min: number, max: number, count = 5): { domain: [number, number]; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { domain: [0, 1], ticks: [] };
  if (!(max > min)) { const pad = Math.max(Math.abs(min) * 0.05, 1e-9); return { domain: [min - pad, max + pad], ticks: [min] }; }
  const step = niceStep(max - min, count), first = Math.floor(min / step + 1e-9), last = Math.ceil(max / step - 1e-9);
  return { domain: [clean(first * step), clean(last * step)], ticks: Array.from({ length: last - first + 1 }, (_, index) => clean((first + index) * step)) };
}

/** Keep an explicit domain as given and list the round ticks that fall inside it. */
export function fixedAxis(min: number, max: number, count = 5): { domain: [number, number]; ticks: number[] } {
  if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return niceAxis(min, max, count);
  const step = niceStep(max - min, count, FIXED_STEPS), first = Math.ceil(min / step - 1e-9), last = Math.floor(max / step + 1e-9);
  return { domain: [min, max], ticks: Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => clean((first + index) * step)) };
}

type Scale = (value: number) => number;
const point = (x: number, y: number) => `${x.toFixed(1)},${y.toFixed(1)}`;

// A horizontal tangent at each extremum and a harmonic mean elsewhere keep each
// Bézier control point between the samples, even for very uneven time intervals.
function tangent(left: number, right: number) {
  if (!left || !right || Math.sign(left) !== Math.sign(right)) return 0;
  return finite(2 / (1 / left + 1 / right)) ?? 0;
}

export type PlotCurve = "monotone" | { monotoneBy: string };

function monotonePath(rows: readonly { time: number }[], key: string, x: Scale, y: Scale, curve: PlotCurve, lower?: string | number) {
  let path = "";
  const run: { x: number; y: number; base: number; group: number | null }[] = [];
  function flush() {
    if (!run.length) return;
    const first = point(run[0].x, run[0].y);
    path += run.length === 1 ? `M${first}L${first}` : `M${first}`;
    const slopes = run.slice(1).map((b, i) => finite((b.y - run[i].y) / (b.x - run[i].x)) ?? 0);
    let left = slopes[0];
    for (let i = 1; i < run.length; i++) {
      const a = run[i - 1], b = run[i], dx = (b.x - a.x) / 3;
      // Flatten both curves next to a change in their offset. Otherwise an upcoming
      // divergence can pull apart two lines that still have identical samples.
      const right = i === run.length - 1 ? slopes[i - 1]
        : a.group !== b.group || b.group !== run[i + 1].group ? 0 : tangent(slopes[i - 1], slopes[i]);
      if (!dx || !Number.isFinite(dx)) path += `L${point(b.x, b.y)}`;
      else path += `C${point(a.x + dx, a.y + left * dx)} ${point(b.x - dx, b.y - right * dx)} ${point(b.x, b.y)}`;
      left = right;
    }
    if (typeof lower === "number") {
      const last = run[run.length - 1];
      path += `L${point(last.x, last.base)}L${point(run[0].x, run[0].base)}Z`;
    } else if (lower !== undefined) {
      for (let i = run.length - 1; i >= 0; i--) path += `L${point(run[i].x, run[i].base)}`;
      path += "Z";
    }
    run.length = 0;
  }
  for (const row of rows) {
    const value = plotValue(row, key);
    const low = typeof lower === "string" ? plotValue(row, lower) : lower;
    if (value === null || low === null) { flush(); continue; }
    const px = x(row.time), py = y(value), base = low === undefined ? py : y(low);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(base)) { flush(); continue; }
    run.push({ x: px, y: py, base, group: curve === "monotone" ? null : plotValue(row, curve.monotoneBy) });
  }
  flush();
  return path;
}

/** Missing values start a new subpath; an isolated value still draws a zero-length round segment. */
export function linePath(rows: readonly ({ time: number })[], key: string, x: Scale, y: Scale, step = false, curve?: PlotCurve) {
  if (!step && curve) return monotonePath(rows, key, x, y, curve);
  let path = "", connected = false;
  for (const row of rows) {
    const value = plotValue(row, key);
    if (value === null) { connected = false; continue; }
    const at = point(x(row.time), y(value));
    if (!connected) path += `M${at}L${at}`;
    else path += step ? `H${x(row.time).toFixed(1)}V${y(value).toFixed(1)}` : `L${at}`;
    connected = true;
  }
  return path;
}

/** Closed polygons between `upper` and `lower` (a key or a constant baseline) for each unbroken run. */
export function bandPath(rows: readonly ({ time: number })[], upper: string, lower: string | number, x: Scale, y: Scale, step = false, curve?: PlotCurve) {
  if (!step && curve) return monotonePath(rows, upper, x, y, curve, lower);
  let path = "", run: { time: number; high: number; low: number }[] = [];
  const flush = () => {
    if (run.length) {
      if (step) {
        let up = `M${point(x(run[0]!.time), y(run[0]!.high))}`;
        for (let i = 1; i < run.length; i++) up += `H${x(run[i]!.time).toFixed(1)}V${y(run[i]!.high).toFixed(1)}`;
        let down = `L${point(x(run[run.length - 1]!.time), y(run[run.length - 1]!.low))}`;
        for (let i = run.length - 2; i >= 0; i--) down += `V${y(run[i]!.low).toFixed(1)}H${x(run[i]!.time).toFixed(1)}`;
        path += `${up}${down}Z`;
      } else {
        const lowerPts: string[] = [];
        for (let index = run.length - 1; index >= 0; index--) lowerPts.push(point(x(run[index]!.time), y(run[index]!.low)));
        path += `M${run.map(item => point(x(item.time), y(item.high))).join("L")}L${lowerPts.join("L")}Z`;
      }
    }
    run = [];
  };
  for (const row of rows) {
    const high = plotValue(row, upper), low = typeof lower === "number" ? lower : plotValue(row, lower);
    if (high === null || low === null) flush(); else run.push({ time: row.time, high, low });
  }
  flush();
  return path;
}

/** One zero-length segment per value; a round cap of width 2r draws every dot in a single path. */
export function dotsPath(rows: readonly ({ time: number })[], key: string, x: Scale, y: Scale) {
  let path = "";
  for (const row of rows) {
    const value = plotValue(row, key);
    if (value !== null) { const at = point(x(row.time), y(value)); path += `M${at}L${at}`; }
  }
  return path;
}

export function inPlotDomain(value: number, yDomain: readonly [number, number]): boolean {
  const low = Math.min(yDomain[0], yDomain[1]), high = Math.max(yDomain[0], yDomain[1]);
  return value >= low && value <= high;
}

export function clampedBandY(from: number, to: number, y: Scale, topBound: number, bottomBound: number): { y: number; height: number } {
  const rawA = y(from), rawB = y(to);
  const rawTop = Math.min(rawA, rawB), rawBottom = Math.max(rawA, rawB);
  const yTop = Math.max(topBound, Math.min(bottomBound, rawTop));
  const yBottom = Math.max(topBound, Math.min(bottomBound, rawBottom));
  return { y: yTop, height: Math.max(0, yBottom - yTop) };
}
