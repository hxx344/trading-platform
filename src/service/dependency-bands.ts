// One time grid for the history snapshot and for clients reading an older server without a snapshot.
export const BAND_CELLS = 60;
export type BandKey = 'market' | 'dex' | 'control' | 'perpetual';
export type DependencyBands = { sampled: boolean[]; incidents: Record<BandKey, boolean[]> };

export function isBandKey(key: string): key is BandKey {
  return key === 'market' || key === 'dex' || key === 'control' || key === 'perpetual';
}

type Span = { from: number; to: number };
type Run = { startedAt: number; lastSeenAt: number | null };
type Incident = { key: string; detectedAt: number; recoveredAt: number | null; lastEvidenceAt: number };

/** Only the current run can have an in-progress last cell. A previous run must cover the entire cell. */
export function dependencyBands(window: Span & { now: number }, current: Run | null, previous: readonly Run[], gaps: readonly Span[],
  events: readonly Incident[], completeFrom: number): DependencyBands {
  const step = (window.to - window.from) / BAND_CELLS;
  const sampled = Array.from({ length: BAND_CELLS }, (_, i) => {
    const from = window.from + i * step, to = window.from + (i + 1) * step;
    if (step <= 0 || from < completeFrom || to > window.now) return false;
    // A backwards clock jump leaves a zero-length restart marker, even on a cell boundary.
    if (gaps.some(gap => (gap.from < to || i === BAND_CELLS - 1 && gap.from === window.to)
      && (gap.to > from || gap.from === from))) return false;
    if (current && current.lastSeenAt !== null && from >= current.startedAt
      && (to <= current.lastSeenAt || i === BAND_CELLS - 1 && from < current.lastSeenAt)) return true;
    return previous.some(run => run.lastSeenAt !== null && from >= run.startedAt && to <= run.lastSeenAt);
  });
  const empty = (): boolean[] => Array(BAND_CELLS).fill(false);
  const incidents = { market: empty(), dex: empty(), control: empty(), perpetual: empty() };
  if (step <= 0) return { sampled, incidents };
  for (const event of events) {
    const key = event.key.startsWith('feed:') ? 'perpetual' : event.key;
    if (!isBandKey(key) || event.detectedAt > window.to) continue;
    // The history query includes both ends, even a first observation exactly at the snapshot time.
    const first = Math.min(BAND_CELLS - 1, Math.max(0, Math.floor((event.detectedAt - window.from) / step)));
    const last = Math.min(BAND_CELLS - 1, Math.floor(((event.recoveredAt ?? event.lastEvidenceAt) - window.from) / step));
    if (first <= last) incidents[key].fill(true, first, last + 1);
  }
  return { sampled, incidents };
}
