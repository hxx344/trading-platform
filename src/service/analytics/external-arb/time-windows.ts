import type { ExternalArbStore } from './store.ts';
import type { SyncCursorRecord } from './types.ts';

const OVERLAP_MS = 10 * 60_000;

// untilMs=0 仅登记回看目标，未取得分页或区块进度。不能据此扩大已核实覆盖。
export function queueHistoryStart(
  store: ExternalArbStore, streamKey: string, fromMs: number,
  wallet?: Pick<SyncCursorRecord, 'strategy' | 'venue' | 'accountRef' | 'walletHash'>,
) {
  const prev = store.getCursor(streamKey);
  if (!prev) {
    if (!wallet) return;
    store.upsertCursor({
      ...wallet, streamKey, cursorMs: 0, cursorBlock: 0, coveredFromMs: 0, lastAttemptAt: 0, lastSuccessAt: null,
      truncated: false, status: 'partial', cooldownUntil: 0, recordCount: 0, errorSummary: '等待回补',
    });
  } else if (prev.venue !== 'rh-lighter' && prev.lastSuccessAt !== null
      && (prev.coveredFromMs || prev.cursorMs) <= fromMs) return;
  const resume = store.historyResume(streamKey);
  if (!resume || fromMs < resume.fromMs) store.saveHistoryResume(streamKey, { fromMs, untilMs: 0, frontier: 0, page: '' });
}

// 前缀回补和右端增量分别推进。短窗口不能把停机间隔两边的记录误合成连续覆盖。
export function timeWindows(store: ExternalArbStore, prev: SyncCursorRecord | null, requested: number, end: number) {
  const windows: { start: number; end: number; isBackfill: boolean }[] = [];
  const resume = prev ? store.historyResume(prev.streamKey) : undefined;
  const from = Math.min(requested, resume?.fromMs ?? requested);
  if (!prev || prev.cursorMs <= 0) {
    return { from, windows: [{ start: from, end, isBackfill: false }] };
  }
  const covered = prev.coveredFromMs || prev.cursorMs;
  if (from < covered) {
    const start = resume?.fromMs === from && resume.untilMs === covered ? resume.frontier : from;
    windows.push({ start, end: Math.min(end, covered + OVERLAP_MS), isBackfill: true });
  }
  const start = Math.max(0, prev.cursorMs - (prev.truncated ? 0 : OVERLAP_MS));
  if (start < end) windows.push({ start, end, isBackfill: false });
  // 早期记录可能持续不可读。短窗接手失败的扩窗时，先采最新数据，再重试前缀。
  if (from < requested && (prev.status === 'error' || prev.status === 'rate_limited')) windows.reverse();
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
