import { filterText, useListFilters } from '../shared/use-list-filters.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BAND_CELLS, isBandKey, type BandKey } from '../../../src/service/dependency-bands.ts';
import type { ServiceConnection } from './host-status.ts';
import { api } from '../api.ts';
import { More } from '../shared/HistoryMore.tsx';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  HISTORY_LIMIT, HISTORY_RANGES, NOTICE_TEXT, appendOlder, deliveryText, durationText, eventCursor, eventStateClass, eventStateText, historyBands, historyPath, incidentCells, refreshOlder, shownEvents, timelineRows,
  type DependencyEvent, type DependencyHistoryPage, type OlderEvents,
} from './dependency-history-view.ts';
import './dependency-history.css';

// The dependency incidents across restarts (docs/observability.md 2.1), on the status page. The workbench has no such
// view; it is put together from the log page's parts: panel, segmented buttons, data table, "load older".
// Read only: nothing here recovers, trades or ends an alert.

const REFRESH_MS = 10_000;

function EventRow({ event }: { event: DependencyEvent }) {
  return <tr data-dep-event={event.id} data-dep-state={event.state}>
    <td><span className="dep-history-title">{event.title}</span><br /><span className="muted">{event.subject}</span><br /><span className="muted mono">{event.id}</span></td>
    <td className="num">{stamp(event.detectedAt)}</td>
    <td><span className="num">{stamp(event.lastEvidenceAt)}</span>{event.observations > 1 ? <span className="muted">（共 {event.observations} 次采样）</span> : null}<br /><span className="log-text">{event.evidence}</span></td>
    <td>
      <span className={eventStateClass(event.state)}>{eventStateText(event.state)}</span>
      {event.recoveredAt ? <><br /><span className="num">恢复于 {stamp(event.recoveredAt)}</span></> : null}
      {event.relapses ? <><br /><span className="muted">通知交接前又出现 {event.relapses} 次（首次恢复 {stamp(event.firstRecoveredAt)}）</span></> : null}
      {event.restart ? <><br /><span className="dep-history-unknown">重启边界：{stamp(event.restart.unknownFrom)} 起未采样{event.restart.unknownTo ? `，至 ${stamp(event.restart.unknownTo)} 新进程启动` : ''}（{event.restart.stoppedCleanly ? '正常停止' : '未正常停止'}）</span>
        {event.restart.healthySeenAt ? <><br /><span className="muted">新进程于 {stamp(event.restart.healthySeenAt)} 首次观察到正常，具体恢复时刻未知</span></> : null}
        {event.restart.continuedBy ? <><br /><span className="muted">新进程仍观察到故障，接续事件 {event.restart.continuedBy}</span></> : null}</> : null}
      {event.priorId ? <><br /><span className="muted">接续上一进程未恢复的事件 {event.priorId}（中间停机未知）</span></> : null}
    </td>
    <td className="num">{durationText(event.durationMs, event.durationKind)}</td>
    <td>{event.notices.length ? <ul className="dep-history-notices">{event.notices.map(notice => <li key={`${notice.kind}-${notice.queuedAt}`}>
      {NOTICE_TEXT[notice.kind]}：入队 {stamp(notice.queuedAt)}，<span className={notice.delivery === 'sent' ? 'ok' : notice.delivery === 'retrying' ? 'err' : 'muted'}>{deliveryText(notice)}</span>{notice.deliveredAt ? ` ${stamp(notice.deliveredAt)}` : ''}
    </li>)}</ul> : <span className="muted">{event.alerted ? '—' : '未达告警阈值，未发通知'}</span>}</td>
  </tr>;
}

const STATE_LABEL = { ok: '正常', warn: '异常', down: '断开', unknown: '未知' } as const;
type Links = { connections: ServiceConnection[]; hostFailed: boolean };
function IncidentBands({ connections, hostFailed, page, items, partial, filter }: Links & {
  page: DependencyHistoryPage; items: DependencyEvent[]; partial: boolean; filter: string;
}) {
  // Heartbeats have current status but no corresponding incident recorder. Never infer a history for them.
  const rows = connections.filter((link): link is ServiceConnection & { id: BandKey } => isBandKey(link.id)
    && (!filter || link.id === filter || (link.id === 'perpetual' && filter.startsWith('feed:'))));
  if (!rows.length) return null;
  const bands = historyBands(page, items, partial);
  const label = (t: number) => new Date(t).toLocaleString('zh-CN', {
    ...(page.to - page.from > 86_400_000 ? { month: '2-digit', day: '2-digit' } as const : {}),
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return <div className="incident-bands">
    <div className="incident-key"><span><i className="clear" />无故障记录</span><span><i className="incident" />故障</span>
      <span><i className="unknown" />未知</span><b>{hostFailed ? '上次连线' : '当前连线'}</b></div>
    {rows.map(link => {
      const cells = incidentCells(bands, link.id);
      const name = filter.startsWith('feed:') ? filter.slice(5) : link.label;
      const faults = cells.filter(v => v === 'incident' || v === 'mixed').length;
      const unknown = cells.filter(v => v === 'unknown' || v === 'mixed').length;
      return <div className="incident-line" key={link.id}>
        <span>{name}</span>
        <div className="incident-series" role="img" aria-label={`${name}，共 ${cells.length} 格，${faults} 格有故障记录，${unknown} 格包含未知时段`}>
          {cells.map((tone, i) => <i key={i} className={tone} />)}
        </div>
        {filter.startsWith('feed:') ? <span>—</span> : <span className={hostFailed ? 'unknown' : link.state} title={link.detail}>{hostFailed ? '上次' : ''}{STATE_LABEL[link.state]}</span>}
      </div>;
    })}
    <div className="incident-line"><div className="incident-axis"><span>{label(page.from)}</span><span>{label((page.from + page.to) / 2)}</span><span>{label(page.to)}</span></div></div>
  </div>;
}

export function DependencyHistory({ onExpired, connections, hostFailed, refreshSeq = 0 }: Links & { onExpired: () => void; refreshSeq?: number }) {
  const [{ key, range }, changeFilters] = useListFilters('status.dependencies', {
    key: filterText(80, /^[0-9A-Za-z:_.*-]+$/), range: ['24h', ...HISTORY_RANGES.map(([id]) => id)],
  });
  const path = historyPath({ key, range });
  const live = useLiveResource<DependencyHistoryPage>(path, { intervalMs: REFRESH_MS, onExpired });
  const liveRefreshRef = useRef(live.refresh);
  liveRefreshRef.current = live.refresh;
  useEffect(() => {
    if (refreshSeq > 0) void liveRefreshRef.current();
  }, [refreshSeq]);
  const [olderState, setOlder] = useState<OlderEvents | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef<AbortController | null>(null);
  const refreshing = useRef<AbortController | null>(null);
  useEffect(() => {
    setOlder(null); setError(null); setLoading(false);
    return () => { for (const ref of [pending, refreshing]) { ref.current?.abort(); ref.current = null; } };
  }, [path]);
  const page = live.data;
  const older = olderState?.path === path ? olderState : null;
  const fetchPage = (before: string, limit: number, signal: AbortSignal) => api<DependencyHistoryPage>(historyPath({ key, range }, before, limit), { signal });
  // Each new first page fetches the older events again down to the oldest shown, so none drops out between the two
  // and the open ones keep their state and duration current.
  useEffect(() => {
    if (!page || !older || pending.current || refreshing.current || older.asOf === page.now) return;
    const boundary = older.items.at(-1);
    if (page.next === null || !boundary) { setOlder(null); return; }
    const controller = new AbortController(), start = page.next, asOf = page.now, head = page.items;
    refreshing.current = controller;
    void refreshOlder((before, limit) => fetchPage(before, limit, controller.signal), start, eventCursor(boundary))
      .then(result => { if (!controller.signal.aborted) setOlder({ path, start, asOf, head, ...result }); })
      .catch(() => { /* shown as before; the next first page tries again */ })
      .finally(() => { if (refreshing.current === controller) refreshing.current = null; });
  }, [page, older, path]);
  const { items, next, partial } = useMemo(() => shownEvents(page ?? null, older), [page, older]);
  const loadMore = async () => {
    if (!page || !next || pending.current) return;
    refreshing.current?.abort(); refreshing.current = null;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true); setError(null);
    try {
      const result = await fetchPage(next, HISTORY_LIMIT, controller.signal);
      if (controller.signal.aborted) return;
      setOlder(appendOlder(path, page, older, result));
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (pending.current === controller) { pending.current = null; setLoading(false); }
    }
  };
  // The unsampled stretches only make sense against the events shown: those older than the oldest one wait for "load older".
  const oldest = items.at(-1)?.detectedAt ?? page?.from ?? 0;
  const rows = timelineRows(items, (page?.gaps ?? []).filter(gap => !next || gap.to >= oldest));
  return <section className="panel" aria-label="依赖故障时间线" data-dep-history>
    <div className="section-head">
      <h2>依赖巡检</h2>
      <div className="account-controls" role="group" aria-label="时间范围">
        {HISTORY_RANGES.map(([value, text]) => <button key={value} type="button" className={`button ${value === range ? 'primary' : 'secondary'}`} data-slot="button" aria-pressed={value === range} data-dep-range={value} onClick={() => changeFilters({ range: value })}>{text}</button>)}
      </div>
    </div>
    {page?.available && <IncidentBands page={page} items={items} partial={partial} filter={key} connections={connections} hostFailed={hostFailed} />}
    <div className="dep-history-filters">
      <label htmlFor="dep-history-key">依赖</label>
      <select id="dep-history-key" value={key} onChange={event => changeFilters({ key: event.target.value })}>
        <option value="">全部</option>
        {(page?.keys ?? []).map(item => <option key={item.key} value={item.key}>{item.title} · {item.subject}</option>)}
        {key && !(page?.keys ?? []).some(item => item.key === key) ? <option value={key}>{key}</option> : null}
      </select>
      {page?.run && <small>最近采样 {stamp(page.run.lastSeenAt)}</small>}
    </div>
    <p className="panel-note">本机时间{page?.available && `，每格 ${(page.to - page.from) / BAND_CELLS / 60_000} 分钟`}。斜纹表示采样或记录不全，黄色斜纹表示其间也有故障。无记录不代表持续健康。<span>通知和恢复时间分开列出。</span></p>
    {page && !page.available ? <p className="panel-note err">时间线不可用：{page.error ?? '未知原因'}（巡检与告警照常）</p> : null}
    {page?.writes.failing ? <p className="panel-note err">历史写入失败（自 {stamp(page.writes.since)}）：{page.writes.lastError ?? '未知原因'}；待写 {page.writes.unwritten} 条，巡检与告警照常</p> : null}
    {page && page.writes.dropped > 0 ? <p className="panel-note err">本次运行有 {page.writes.dropped} 条记录未能保存，巡检历史不完整。</p> : null}
    {live.error && page ? <p className="panel-note err">刷新失败：{live.error.message}（显示的是上次结果）</p> : null}
    {page?.next && older && older.asOf !== page.now ? <p className="panel-note dep-history-unknown" role="status">较早的明细尚未更新，仍显示 {stamp(older.asOf)} 的结果。</p> : null}
    {!page
      ? live.status === 'error' || live.status === 'offline' ? <StatePanel kind="error" title="读取依赖故障时间线失败" detail={live.error?.message ?? '网络离线'} /> : <StatePanel kind="loading" title="加载中…" />
      : rows.length ? <div className="table-wrap"><table className="data dep-history-table">
        <thead><tr><th>依赖</th><th className="num">检测起点</th><th>最近证据</th><th>状态</th><th className="num">持续时长</th><th>通知（入队 / 投递）</th></tr></thead>
        <tbody>{rows.map(row => row.kind === 'event' ? <EventRow key={row.event.id} event={row.event} />
          : <tr key={`gap-${row.gap.from}`} className="dep-history-gap" data-dep-gap>
            <td colSpan={6}><span className="dep-history-unknown">未知区段：{stamp(row.gap.from)} — {stamp(row.gap.to)}，上次运行{row.gap.stoppedCleanly ? '正常停止' : '未正常停止'}，此区间没有采样，依赖状态未知</span></td>
          </tr>)}</tbody>
      </table></div> : <TableEmpty>{key ? '该依赖在此时间范围内没有故障记录' : '此时间范围内没有依赖故障记录'}</TableEmpty>}
    <More more={next !== null} loading={loading} error={error} onMore={() => void loadMore()} />
  </section>;
}
