import type { ExternalArbStore } from './store.ts';
import type { SyncCursorRecord } from './types.ts';

const OVERLAP_MS = 10 * 60_000;

// 前缀回补和右端增量分别推进。短窗口不能把停机间隔两边的记录误合成连续覆盖。
export function timeWindows(store: ExternalArbStore, prev: SyncCursorRecord | null, requested: number, end: number) {
  const windows: { start: number; end: number; isBackfill: boolean }[] = [];
  if (!prev || prev.cursorMs <= 0) {
    return { from: requested, windows: [{ start: requested, end, isBackfill: false }] };
  }
  const covered = prev.coveredFromMs || prev.cursorMs;
  const resume = store.historyResume(prev.streamKey);
  const from = Math.min(requested, resume?.fromMs ?? requested);
  if (from < covered) {
    const start = resume?.fromMs === from && resume.untilMs === covered ? resume.frontier : from;
    windows.push({ start, end: Math.min(end, covered + OVERLAP_MS), isBackfill: true });
  }
  const start = Math.max(0, prev.cursorMs - (prev.truncated ? 0 : OVERLAP_MS));
  if (start < end) windows.push({ start, end, isBackfill: false });
  return { from, windows };
}

export function savePrefix(store: ExternalArbStore, prev: SyncCursorRecord, fromMs: number, frontier: number | null) {
  if (frontier === null) {
    // 前缀已经闭合，先提交左界。右端若超时，仍能直接从旧右界继续。
    store.upsertCursor({
      ...prev, coveredFromMs: fromMs, status: 'partial',
      errorSummary: '历史前缀已补齐，待同步最新流水',
    });
  }
  store.saveHistoryResume(prev.streamKey, frontier === null ? null : {
    fromMs, untilMs: prev.coveredFromMs || prev.cursorMs, frontier, page: '',
  });
}
