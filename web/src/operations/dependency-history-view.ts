// The dependency incident timeline of the status page (DependencyHistory.tsx): the request path, the wording of each
// state and delivery, and the order of events and unsampled stretches. Kept free of the DOM so the server-side tests
// can import it. The answer's shape is src/service/dependency-history.ts's HistoryPage.
import { dependencyBands, type BandKey, type DependencyBands } from '../../../src/service/dependency-bands.ts';

export type EventState = 'open' | 'recovered-pending' | 'recovered' | 'unknown' | 'unwatched';
export type NoticeKind = 'alert' | 'repeat' | 'recovery' | 'late-recovery';
export interface NoticeView { kind: NoticeKind; queuedAt: number; outboxId: number | null; delivery: 'sent' | 'pending' | 'retrying' | 'log-only' | 'unknown'; deliveredAt: number | null; attempts: number | null; lastError: string | null; nextAt: number | null }
export interface DependencyEvent {
  id: string; key: string; title: string; subject: string; runId: string;
  detectedAt: number; lastEvidenceAt: number; evidence: string; observations: number;
  state: EventState; recoveredAt: number | null; firstRecoveredAt: number | null; relapses: number;
  durationMs: number; durationKind: 'final' | 'ongoing' | 'at-least';
  alerted: boolean; closedAt: number | null; endReason: 'handoff' | 'forgotten' | 'restart' | null; priorId: string | null;
  restart: { unknownFrom: number; unknownTo: number | null; stoppedCleanly: boolean; healthySeenAt: number | null; continuedBy: string | null } | null;
  notices: NoticeView[];
}
export interface DependencyGap { from: number; to: number; stoppedCleanly: boolean }
export interface DependencyHistoryPage {
  available: boolean; error: string | null; now: number; from: number; to: number; retentionMs: number;
  items: DependencyEvent[]; next: string | null; keys: { key: string; title: string; subject: string }[]; gaps: DependencyGap[];
  run: { startedAt: number; lastSeenAt: number | null } | null;
  bands?: DependencyBands;
  writes: { failing: boolean; since: number | null; lastError: string | null; unwritten: number; dropped: number };
}

export const HISTORY_RANGES = [['1h', '1 小时'], ['6h', '6 小时'], ['24h', '24 小时'], ['7d', '7 天']] as const;
export type HistoryRange = typeof HISTORY_RANGES[number][0];
export const HISTORY_LIMIT = 50;
/** The server's largest page (src/service/dependency-history.ts HISTORY_PAGE_MAX). */
export const HISTORY_PAGE_MAX = 100;
/** Pages fetched per refresh of the older events; past this the older part shrinks to what was refreshed. */
export const OLDER_REFRESH_PAGES = 10;

export function historyPath({ key, range }: { key: string; range: HistoryRange }, before?: string, limit = HISTORY_LIMIT): string {
  return `/api/dependencies/history?range=${range}&limit=${limit}${key ? `&key=${encodeURIComponent(key)}` : ''}${before ? `&before=${encodeURIComponent(before)}` : ''}`;
}

/** The paging position just after an event, as the server writes it in `next`. */
export const eventCursor = (event: Pick<DependencyEvent, 'detectedAt' | 'id'>): string => `${event.detectedAt}-${event.id}`;
/** Below zero when a is older than b, in the server's order (detection time, then id). */
export function compareCursor(a: string, b: string): number {
  const [at, aid = ''] = a.split('-'), [bt, bid = ''] = b.split('-');
  return Number(at) - Number(bt) || (aid < bid ? -1 : aid > bid ? 1 : 0);
}

/** Pages newest first into one list: an event in an earlier list wins (it is the fresher copy), none is repeated. */
export function mergeEvents(...lists: readonly (readonly DependencyEvent[])[]): DependencyEvent[] {
  const rows = new Map<string, DependencyEvent>();
  for (const list of lists) for (const event of list) if (!rows.has(event.id)) rows.set(event.id, event);
  return [...rows.values()].sort((a, b) => compareCursor(eventCursor(b), eventCursor(a)));
}

/**
 * The events loaded with "load older", beyond the first page. `start` is the next of the first page they follow on
 * from, `head` that page's events and `asOf` its `now`: once newer events push the first page along, its `next` moves
 * past `start`, and until refreshOlder() catches up the rows in between are shown from `head`.
 */
export interface OlderEvents { path: string; start: string; asOf: number; head: DependencyEvent[]; items: DependencyEvent[]; next: string | null }

/** Adds a page fetched with "load older" (before the shown `next`). */
export function appendOlder(path: string, first: Pick<DependencyHistoryPage, 'items' | 'next' | 'now'>, older: OlderEvents | null, page: { items: readonly DependencyEvent[]; next: string | null }): OlderEvents {
  const base = older ?? { path, start: first.next ?? '', asOf: first.now, head: [...first.items], items: [], next: first.next };
  return { ...base, items: mergeEvents(base.items, page.items), next: page.next };
}

/**
 * Fetches again everything from the first page's `next` down to the oldest event already shown, so the events between
 * the pages are not lost when new ones arrive and the open ones among the older are kept current.
 */
export async function refreshOlder(load: (before: string, limit: number) => Promise<{ items: readonly DependencyEvent[]; next: string | null }>,
  start: string, boundary: string, maxPages = OLDER_REFRESH_PAGES): Promise<{ items: DependencyEvent[]; next: string | null }> {
  const items: DependencyEvent[] = [];
  let before: string | null = start;
  for (let pages = 0; before !== null && pages < maxPages; pages++) {
    const page = await load(before, HISTORY_PAGE_MAX);
    for (const event of page.items) {
      if (compareCursor(eventCursor(event), boundary) < 0) return { items, next: items.length ? eventCursor(items.at(-1)!) : start };
      items.push(event);
    }
    before = page.next;
  }
  return { items, next: before === null ? null : items.length ? eventCursor(items.at(-1)!) : start };
}

/** What the table shows: the first page and the older events, and where "load older" goes on from. */
export function shownEvents(first: Pick<DependencyHistoryPage, 'items' | 'next' | 'now'> | null, older: OlderEvents | null) {
  if (!first) return { items: [], next: null, partial: true };
  // A first page without next holds every event in the range.
  if (!older || first.next === null) return { items: mergeEvents(first.items), next: first.next, partial: first.next !== null };
  // A previous last page can still be on screen while refreshing it, or after a failed refresh.
  return { items: mergeEvents(first.items, older.items, older.head), next: older.next, partial: older.next !== null || older.asOf !== first.now };
}

const STATE_TEXT: Record<EventState, string> = {
  open: '未恢复（持续中）', 'recovered-pending': '已恢复，通知待交接', recovered: '已恢复',
  unknown: '未知（进程停止前未观察到恢复）', unwatched: '监视已关闭，未观察到恢复',
};
export const eventStateText = (state: EventState): string => STATE_TEXT[state] ?? state;
export const eventStateClass = (state: EventState): string => state === 'open' ? 'err' : state === 'recovered' ? 'ok' : 'dep-history-unknown';

export const NOTICE_TEXT: Record<NoticeKind, string> = { alert: '告警', repeat: '仍未恢复提醒', recovery: '恢复通知', 'late-recovery': '告警（已恢复）补报' };

export function deliveryText(notice: NoticeView): string {
  switch (notice.delivery) {
    case 'sent': return '已送达';
    case 'pending': return '待发送';
    case 'retrying': return `投递失败 ${notice.attempts ?? 0} 次，待重试${notice.lastError ? `：${notice.lastError}` : ''}`;
    case 'log-only': return '只写入日志（未配置机器人或该类通知已关闭）';
    default: return '投递状态未知（已出发件箱保留期或无法读取）';
  }
}

export function durationText(ms: number, kind: DependencyEvent['durationKind']): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const text = s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : s < 86_400 ? `${Math.floor(s / 3600)} 小时 ${Math.floor(s % 3600 / 60)} 分` : `${Math.floor(s / 86_400)} 天 ${Math.floor(s % 86_400 / 3600)} 小时`;
  return kind === 'at-least' ? `至少 ${text}` : kind === 'ongoing' ? `${text}（持续中）` : text;
}

export type TimelineRow = { kind: 'event'; event: DependencyEvent } | { kind: 'gap'; gap: DependencyGap };
/** Newest first; a stretch no process sampled sits where it happened between the events. */
export function timelineRows(events: readonly DependencyEvent[], gaps: readonly DependencyGap[]): TimelineRow[] {
  const rows: (TimelineRow & { at: number })[] = [
    ...events.map(event => ({ kind: 'event' as const, event, at: event.detectedAt })),
    ...gaps.map(gap => ({ kind: 'gap' as const, gap, at: gap.to })),
  ];
  return rows.sort((a, b) => b.at - a.at).map(({ at: _, ...row }) => row as TimelineRow);
}

/** The newest snapshot stands alone. Older servers only prove coverage for the current run and complete pages. */
export function historyBands(page: DependencyHistoryPage, events: readonly DependencyEvent[], partial: boolean) {
  const readable = page.available && !page.writes.failing;
  if (readable && page.bands) return page.bands; // The snapshot includes any persisted loss intervals.
  const complete = readable && !partial && page.writes.dropped === 0;
  return dependencyBands(page, page.run, [], page.gaps, events, complete ? page.from : Infinity);
}

export function incidentCells(bands: DependencyBands, key: BandKey) {
  return bands.incidents[key].map((incident, index) => {
    const unknown = !bands.sampled[index];
    return incident ? unknown ? 'mixed' : 'incident' : unknown ? 'unknown' : 'clear';
  });
}
