import type { CapYtExitSample } from '../../../src/cap-yt/model.ts';
import { EXIT_BUCKET_MS, exitCoverage, type ExitAssumptions } from '../../../src/cap-yt/exit.ts';
import { niceAxis } from '../svg-plot-geometry.ts';

export type ExitRow = {
  time: number;
  existingK: number | null;
  scenarioK: number | null;
  point?: CapYtExitSample;
};

export function buildExitPlot(samples: readonly CapYtExitSample[], current: CapYtExitSample | null, end: number,
  hours: number, params: ExitAssumptions) {
  const start = end - hours * 3_600_000;
  const bucket = (t: number) => Math.floor(t / EXIT_BUCKET_MS);
  const rows: ExitRow[] = [];
  const hoverRows: ExitRow[] = [];
  let crossing: { at: number; above: boolean } | null = null;
  let max = 1;
  let previous: ExitRow | undefined;
  // 当前桶由实时快照取代；断档不连线，也不跨缺口报告穿越。
  const points = current ? [...samples.filter(p => p && bucket(p.at) < bucket(current.at)), current] : samples;
  for (const point of points) {
    if (!point || !(point.at >= start && point.at <= end) || (previous && point.at <= previous.time)) continue;
    const { at, fullK, existingShare, capPriceUsd, ytTotal } = point;
    if (previous && bucket(at) - bucket(previous.time) > 1) {
      rows.push({ time: previous.time + EXIT_BUCKET_MS, existingK: null, scenarioK: null });
      previous = undefined;
    }
    if (fullK == null || ![fullK, existingShare, capPriceUsd, ytTotal].every(Number.isFinite)
      || fullK < 0 || existingShare < 0 || existingShare > 1 || capPriceUsd <= 0 || ytTotal <= 0) {
      rows.push({ time: at, existingK: null, scenarioK: null });
      previous = undefined;
      continue;
    }
    const { existingK, scenarioK } = exitCoverage(point, params);
    if (scenarioK === null || !Number.isFinite(scenarioK)) continue;
    if (previous?.scenarioK != null && (previous.scenarioK >= 1) !== (scenarioK >= 1)) {
      crossing = { at, above: scenarioK >= 1 };
    }
    previous = { time: at, existingK, scenarioK, point };
    rows.push(previous);
    hoverRows.push(previous);
    max = Math.max(max, scenarioK);
  }
  const axis = niceAxis(0, max * 1.08, 5);
  const first = Math.min(hoverRows[0]?.time ?? start, end - 3 * EXIT_BUCKET_MS);
  return { rows, hoverRows, crossing, axis, xDomain: [first, end] as const };
}
