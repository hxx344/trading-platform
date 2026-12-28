import { filterText, useListFilters } from '../shared/use-list-filters.ts';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Download, GitBranch, RefreshCw, Search, X } from 'lucide-react';
import { api, ApiError } from '../api.ts';
import { More } from '../shared/HistoryMore.tsx';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { isUnreadable, usePagedHistory, type HistoryRow } from '../shared/paged-history.ts';
import {
  LOG_EXPORT_MAX_BYTES,
  LOG_EXPORT_MAX_ROWS,
  LOG_SOURCE_LABELS,
  LOG_SOURCE_OPTIONS,
  LOG_WINDOW_PRESETS,
  buildLogsUrl,
  buildTraceTimeline,
  formatOffsetMs,
  matchesLogCriteria,
  mergeCsvExportText,
  mergeJsonExportText,
  mergeLogRows,
  mergeLogSources,
  parseLocalDateTimeMs,
  savedLogRange,
  toControlLogLines,
  windowSpanMs,
  type ControlFetchState,
  type ControlLogsResponse,
  type LogFilter,
  type LogSourceFilter,
  type LogWindowPreset,
} from './logs-query-model.ts';
import type { LogHistoryPage, LogLine, LogSource, LogSourceStatus } from '../shared/types.ts';
import './logs-page.css';

// Cross-process service logs & trace stitching (executor, market, dex, control, mev-worker), read from /api/logs
// plus session-authenticated /api/logs/control (smoothly downgraded when running without a split control plane).

const PAGE = 100;
const EXPORT_LIMIT = LOG_EXPORT_MAX_ROWS;
const EXPORT_TIMEOUT_MS = 30_000;
const CONTROL_LOG_LIMIT = 300;
const REFRESH_MS = 5_000;
const FILTERS: readonly [LogFilter, string][] = [['all', '全部'], ['problems', '告警与问题']];
const LEVEL: Record<LogLine['level'], { text: string; className: string }> = {
  alert: { text: '告警', className: 'amber' },
  problem: { text: '问题', className: 'err' },
  info: { text: '信息', className: 'muted' },
};
const SOURCE_STATE_TEXT: Record<LogSourceStatus['state'], string> = {
  local: '本地直采',
  ok: '已连通',
  unsupported: '旧版降级',
  unavailable: '暂不可达',
  unconfigured: '未启用',
};

const lineAt = (row: HistoryRow<LogLine>) => (isUnreadable(row) ? 0 : row.at);

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function LogsPage({ onExpired }: { onExpired: () => void }) {
  const [saved, changeFilters] = useListFilters('logs', {
    filter: ['all', 'problems'], source: ['all', ...LOG_SOURCE_OPTIONS.map(([id]) => id)],
    preset: ['all', ...LOG_WINDOW_PRESETS.map(([id]) => id), 'custom'], from: '', to: '',
    q: filterText(120), trace: filterText(96, /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/),
  });
  const { filter, source, q: appliedQuery, trace: appliedTraceId } = saved;
  const customRange = useMemo(() => savedLogRange(saved.from, saved.to), [saved.from, saved.to]);
  const preset = saved.preset === 'custom' && !customRange ? 'all' : saved.preset;
  const [presetAnchorMs, setPresetAnchorMs] = useState<number>(() => Date.now());
  const [fromInput, setFromInput] = useState(preset === 'custom' ? saved.from : '');
  const [toInput, setToInput] = useState(preset === 'custom' ? saved.to : '');
  const [editingTime, setEditingTime] = useState(false);
  const [queryInput, setQueryInput] = useState(appliedQuery);
  const [traceInput, setTraceInput] = useState(appliedTraceId);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'csv' | 'json' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [controlUnsupported, setControlUnsupported] = useState(false);
  const exportLock = useRef(false);
  const mountedRef = useRef(true);
  const exportControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      exportControllerRef.current?.abort();
      exportControllerRef.current = null;
    };
  }, []);

  // Pull recent control-plane logs via shared useLiveResource (pauses in hidden tabs, backs off on errors,
  // inherits api()'s bounded timeout & 401/403/423 cache revocation, and stops polling permanently on 404).
  const readControlLogs = useCallback(async (signal: AbortSignal): Promise<ControlFetchState> => {
    try {
      const body = await api<ControlLogsResponse>(`/api/logs/control?limit=${CONTROL_LOG_LIMIT}`, {
        signal,
        timeoutMs: 10_000,
      });
      if (body && body.available === true && Array.isArray(body.items)) {
        return { status: 'ok', items: toControlLogLines(body.items), lastSyncAt: Date.now() };
      }
      return { status: 'unconfigured', items: [] };
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        if (!signal.aborted) setControlUnsupported(true);
        return { status: 'unsupported', items: [] };
      }
      throw error;
    }
  }, []);

  const controlResource = useLiveResource<ControlFetchState>(`/api/logs/control?limit=${CONTROL_LOG_LIMIT}`, {
    intervalMs: controlUnsupported ? null : REFRESH_MS,
    read: readControlLogs,
    enabled: !controlUnsupported,
    onExpired,
  });

  const controlState = useMemo<ControlFetchState>(() => {
    if (controlUnsupported) return { status: 'unsupported', items: [] };
    if (controlResource.error) {
      const prevOk = controlResource.data?.status === 'ok' ? controlResource.data : null;
      return {
        status: 'unavailable',
        items: prevOk?.items ?? [],
        error: controlResource.error.message,
        lastSyncAt: prevOk?.lastSyncAt ?? null,
      };
    }
    return controlResource.data ?? { status: 'idle', items: [] };
  }, [controlUnsupported, controlResource.data, controlResource.error]);

  const { fromMs, toMs } = useMemo(() => {
    if (preset === 'custom' && customRange) {
      return customRange;
    }
    const span = windowSpanMs(preset);
    if (span === null) return { fromMs: null, toMs: null };
    return { fromMs: Math.max(0, presetAnchorMs - span), toMs: null };
  }, [preset, presetAnchorMs, customRange]);

  const criteria = useMemo(() => ({
    filter,
    source,
    q: appliedQuery,
    traceId: appliedTraceId,
    fromMs,
    toMs,
  }), [filter, source, appliedQuery, appliedTraceId, fromMs, toMs]);

  const path = useMemo(() => buildLogsUrl(criteria), [criteria]);
  const { live, rows, more, loadMore, loading, error } = usePagedHistory<LogLine>(path, {
    limit: PAGE,
    intervalMs: REFRESH_MS,
    at: lineAt,
    onExpired,
  });

  // Keep the pagination cursor stable, but slide the visible and exported time
  // window with the most recent successful poll, including control ring rows.
  useEffect(() => {
    if (windowSpanMs(preset) !== null && live.receivedAt !== null && live.receivedAt < presetAnchorMs) {
      // A backwards clock step requires an earlier first page and fresh cursors.
      setPresetAnchorMs(live.receivedAt);
    }
  }, [preset, presetAnchorMs, live.receivedAt]);
  const visibleCriteria = useMemo(() => {
    const span = windowSpanMs(preset);
    if (span === null || !live.receivedAt) return criteria;
    return { ...criteria, fromMs: Math.max(criteria.fromMs ?? 0, live.receivedAt - span) };
  }, [criteria, live.receivedAt, preset]);
  const baseRows = useMemo(
    () => rows.filter((row): row is LogLine => !isUnreadable(row)
      && (visibleCriteria.fromMs === null || row.at >= visibleCriteria.fromMs)),
    [rows, visibleCriteria],
  );
  const matchingControlRows = useMemo(
    () => (controlState.status === 'ok' || controlState.status === 'unavailable'
      ? controlState.items.filter(row => matchesLogCriteria(row, visibleCriteria))
      : []),
    [controlState, visibleCriteria],
  );
  const sorted = useMemo(
    () => mergeLogRows(baseRows, matchingControlRows),
    [baseRows, matchingControlRows],
  );
  const traceSteps = useMemo(
    () => (appliedTraceId ? buildTraceTimeline(sorted) : []),
    [appliedTraceId, sorted],
  );
  const sources = useMemo(
    () => mergeLogSources((live.data as LogHistoryPage | null)?.sources ?? [], controlState),
    [live.data, controlState],
  );

  const commitDraftInputs = () => {
    const nextQuery = queryInput.trim().slice(0, 120);
    const nextTrace = traceInput.trim().slice(0, 96);
    changeFilters({ q: nextQuery, trace: nextTrace });
  };

  const selectPreset = (next: Exclude<LogWindowPreset, 'custom'>) => {
    commitDraftInputs();
    setTimeError(null);
    setEditingTime(false);
    setFromInput('');
    setToInput('');
    changeFilters({ preset: next, from: '', to: '' });
    setPresetAnchorMs(Date.now());
  };

  const applyCustomTime = (nextFrom: string, nextTo: string) => {
    commitDraftInputs();
    setFromInput(nextFrom);
    setToInput(nextTo);
    if (!nextFrom && !nextTo) {
      changeFilters({ preset: 'all', from: '', to: '' });
      setTimeError(null);
      return;
    }
    const a = parseLocalDateTimeMs(nextFrom);
    const b = parseLocalDateTimeMs(nextTo);
    if ((nextFrom && a === null) || (nextTo && b === null)) {
      setTimeError('时间无效，仍按上次有效范围显示');
    } else if (a !== null && b !== null && a > b) {
      setTimeError('起始时间不能晚于结束时间，仍按上次有效范围显示');
    } else {
      changeFilters({ preset: 'custom', from: nextFrom, to: nextTo });
      setTimeError(null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    commitDraftInputs();
    if (preset !== 'all' && preset !== 'custom') setPresetAnchorMs(Date.now());
  };

  const openTrace = useCallback((id: string) => {
    setTraceInput(id);
    changeFilters({ trace: id });
  }, [changeFilters]);

  const clearTrace = () => {
    setTraceInput('');
    changeFilters({ trace: '' });
  };

  const resetAll = () => {
    setEditingTime(false);
    changeFilters({ filter: 'all', source: 'all', preset: 'all', from: '', to: '', q: '', trace: '' });
    setFromInput('');
    setToInput('');
    setQueryInput('');
    setTraceInput('');
    setTimeError(null);
    setExportError(null);
  };

  const draftChanged = queryInput.trim() !== appliedQuery || traceInput.trim() !== appliedTraceId;
  const exportBlocked = timeError ?? (draftChanged ? '筛选尚未应用，请先检索再导出' : null);
  const runExport = async (format: 'csv' | 'json') => {
    if (exportLock.current || exportBlocked) return;
    exportLock.current = true;
    setExporting(format);
    setExportError(null);
    const controller = new AbortController();
    exportControllerRef.current = controller;
    const timer = setTimeout(() => {
      controller.abort(new DOMException('日志导出超时（超过 30 秒），请缩小时间或筛选范围后重试', 'TimeoutError'));
    }, EXPORT_TIMEOUT_MS);
    try {
      const url = buildLogsUrl(visibleCriteria, { format, limit: EXPORT_LIMIT });
      const response = await fetch(url, { credentials: 'same-origin', signal: controller.signal });
      if (response.status === 401) {
        if (mountedRef.current) onExpired();
        return;
      }
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: unknown } | null;
        controller.signal.throwIfAborted();
        throw new Error(typeof body?.message === 'string' ? body.message : `导出失败（HTTP ${response.status}）`);
      }
      let text = await response.text();
      controller.signal.throwIfAborted();
      if (!mountedRef.current) return;
      if (matchingControlRows.length > 0) {
        text = format === 'csv'
          ? mergeCsvExportText(text, matchingControlRows, EXPORT_LIMIT, LOG_EXPORT_MAX_BYTES)
          : mergeJsonExportText(text, matchingControlRows, EXPORT_LIMIT, LOG_EXPORT_MAX_BYTES);
      }
      const mime = format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
      const stampTag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      triggerDownload(new Blob([text], { type: mime }), `trading-platform-logs-${stampTag}.${format}`);
    } catch (failure) {
      if (!mountedRef.current) return;
      const reason = controller.signal.aborted && controller.signal.reason instanceof Error
        ? controller.signal.reason
        : failure;
      setExportError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      clearTimeout(timer);
      if (exportControllerRef.current === controller) exportControllerRef.current = null;
      exportLock.current = false;
      if (mountedRef.current) setExporting(null);
    }
  };

  const hasActiveFilter = filter !== 'all' || source !== 'all' || preset !== 'all' || appliedQuery !== '' || appliedTraceId !== '';

  return <section className="panel logs-panel" aria-label="服务日志" data-logs>
    {live.data?.pendingWrites ? <p className="panel-note err" role="status">日志写入失败，当前结果含尚未落盘的记录。待写 {live.data.pendingWrites} 行。</p> : null}
    <div className="section-head">
      <h1>服务日志</h1>
      <div className="logs-head-actions">
        <div className="account-controls" role="group" aria-label="筛选">
          {FILTERS.map(([key, text]) => (
            <button
              key={key}
              type="button"
              className={`button ${key === filter ? 'primary' : 'secondary'}`}
              data-slot="button"
              aria-pressed={key === filter}
              data-log-filter={key}
              onClick={() => { commitDraftInputs(); changeFilters({ filter: key }); }}
            >
              {text}
            </button>
          ))}
        </div>
        <div className="logs-actions-group">
          <button
            type="button"
            className="button secondary"
            data-log-refresh
            onClick={() => {
              commitDraftInputs();
              if (!draftChanged) void live.refresh();
              if (!controlUnsupported) void controlResource.refresh();
            }}
          >
            <RefreshCw size={14} />刷新
          </button>
          <button
            type="button"
            className="button secondary"
            data-log-export="csv"
            disabled={exporting !== null || exportBlocked !== null}
            title={exportBlocked ?? undefined}
            onClick={() => void runExport('csv')}
          >
            <Download size={14} />{exporting === 'csv' ? '导出中…' : '导出 CSV'}
          </button>
          <button
            type="button"
            className="button secondary"
            data-log-export="json"
            disabled={exporting !== null || exportBlocked !== null}
            title={exportBlocked ?? undefined}
            onClick={() => void runExport('json')}
          >
            <Download size={14} />{exporting === 'json' ? '导出中…' : '导出 JSON'}
          </button>
        </div>
      </div>
    </div>

    <form className="logs-toolbar" onSubmit={handleSubmit}>
      <div className="logs-filter-row">
        <div className="logs-field logs-field-compact">
          <label htmlFor="logs-source">进程</label>
          <select
            id="logs-source"
            data-log-source-select
            value={source}
            onChange={event => { commitDraftInputs(); changeFilters({ source: event.target.value as LogSourceFilter }); }}
          >
            {LOG_SOURCE_OPTIONS.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
          </select>
        </div>
        <div className="logs-field">
          <label htmlFor="logs-search">关键词</label>
          <input
            id="logs-search"
            type="search"
            maxLength={120}
            placeholder="搜索消息或错误关键词…"
            value={queryInput}
            onChange={event => setQueryInput(event.target.value)}
            data-log-search
          />
        </div>
        <div className="logs-field logs-field-trace">
          <label htmlFor="logs-trace">Trace ID</label>
          <input
            id="logs-trace"
            type="text"
            maxLength={96}
            placeholder="requestId / jobId / orderId / UUID"
            value={traceInput}
            onChange={event => setTraceInput(event.target.value)}
            data-log-trace-input
          />
        </div>
        <div className="logs-actions-group">
          <button type="submit" className="button primary" data-log-submit><Search size={14} />检索</button>
          {hasActiveFilter || draftChanged || timeError ? (
            <button type="button" className="button secondary" data-log-reset onClick={resetAll}><X size={14} />清空</button>
          ) : null}
        </div>
      </div>

      {draftChanged && <span className="muted" role="status">筛选尚未应用，请先检索再导出</span>}
      <div className="logs-filter-row">
        <div className="logs-presets" role="group" aria-label="时间范围">
          {LOG_WINDOW_PRESETS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`button ${preset === key ? 'primary' : 'secondary'}`}
              aria-pressed={preset === key}
              data-log-window={key}
              onClick={() => selectPreset(key)}
            >
              {label}
            </button>
          ))}
          <button className={`button ${preset === 'custom' ? 'primary' : 'secondary'}`} type="button"
            aria-expanded={editingTime} onClick={() => setEditingTime(!editingTime)}>自定义</button>
        </div>
        {editingTime && <>
        <div className="logs-field logs-field-time">
          <label htmlFor="logs-from">起</label>
          <input
            id="logs-from"
            type="datetime-local"
            value={fromInput}
            onChange={event => applyCustomTime(event.target.value, toInput)}
            data-log-from
          />
        </div>
        <div className="logs-field logs-field-time">
          <label htmlFor="logs-to">止</label>
          <input
            id="logs-to"
            type="datetime-local"
            value={toInput}
            onChange={event => applyCustomTime(fromInput, event.target.value)}
            data-log-to
          />
        </div>
        </>}
        {!editingTime && preset === 'custom' && <span className="muted">{fromInput.replace('T', ' ') || '不限'} 至 {toInput.replace('T', ' ') || '不限'}</span>}
      </div>
    </form>

    {sources.length > 0 ? (
      <div className="logs-sources-bar" aria-label="各进程日志源状态" data-log-sources>
        <span>进程采集：</span>
        {sources.map(item => (
          <span
            key={item.source}
            className={`logs-source-pill ${item.state}`}
            data-log-source-pill={item.source}
            data-log-source-state={item.state}
            title={item.lastError ?? undefined}
          >
            {LOG_SOURCE_LABELS[item.source]} · {SOURCE_STATE_TEXT[item.state]}
          </span>
        ))}
      </div>
    ) : null}

    {timeError ? <p className="panel-note err" role="alert">{timeError}</p> : null}
    {exportError ? <p className="panel-note err" role="alert">导出失败：{exportError}</p> : null}
    {live.error && (live.data || rows.length) ? <p className="panel-note err">刷新失败：{live.error.message}（显示的是上次结果）</p> : null}
    {live.error && !live.data && !rows.length && sorted.length > 0
      ? <p className="panel-note err" role="alert">主日志读取失败，仅显示控制面记录。{live.error.message}</p> : null}

    {appliedTraceId ? (
      <div className="log-trace-panel" data-trace-panel>
        <div className="log-trace-head">
          <h2><GitBranch size={15} />Trace 跨进程链路：<span className="mono">{appliedTraceId}</span>（共 {traceSteps.length} 步）</h2>
          <button type="button" className="button secondary" data-trace-exit onClick={clearTrace}><X size={14} />退出链路视图</button>
        </div>
        {traceSteps.length > 0 ? (
          <ol className="log-trace-list">
            {traceSteps.map((step, index) => (
              <li key={step.row.id} className="log-trace-step" data-trace-step={step.source}>
                <span className="log-trace-step-idx">#{index + 1}</span>
                <span className="mono muted">{stamp(step.row.at)}</span>
                <span className="log-trace-step-delta">{formatOffsetMs(step.offsetMs)}</span>
                <span className={`log-source-badge src-${step.source}`}>{LOG_SOURCE_LABELS[step.source]}</span>
                <span className="log-trace-step-text">{step.row.text}</span>
              </li>
            ))}
          </ol>
        ) : live.status === 'loading' ? (
          <p className="muted">正在检索该 Trace ID 的跨进程链路…</p>
        ) : (
          <p className="muted">当前时间与条件下未匹配到该 Trace ID 的跨进程日志记录。</p>
        )}
      </div>
    ) : null}

    {!live.data && !sorted.length
      ? live.status === 'error' || live.status === 'offline'
        ? <StatePanel kind="error" title="读取日志失败" detail={live.error?.message ?? '网络离线'} />
        : <StatePanel kind="loading" title="加载中…" />
      : sorted.length ? (
        <LogTable sorted={sorted} openTrace={openTrace} />
      ) : (
        <TableEmpty>{hasActiveFilter ? '当前筛选条件下没有匹配的日志' : '保留期内没有日志'}</TableEmpty>
      )}
    <More more={more} loading={loading} error={error} onMore={() => void loadMore()} />
    <p className="panel-note">本地保留 14 天、最多 5 万行。控制面仅含近期记录。单次导出最多 {EXPORT_LIMIT} 行、2 MiB。</p>
  </section>;
}

// Typing drafts should not rebuild thousands of unchanged rows.
const LogTable = memo(function LogTable({ sorted, openTrace }: { sorted: LogLine[]; openTrace: (id: string) => void }) {
  return <div className="table-wrap">
    <table className="data log-table">
      <thead>
        <tr><th className="num">时间</th><th>来源</th><th>级别</th><th>链路 / Trace</th><th>内容</th></tr>
      </thead>
      <tbody>
        {sorted.map(row => {
          const src: LogSource = row.source ?? 'executor';
          return <tr key={row.id} data-log-level={row.level} data-log-source={src}>
            <td className="num">{stamp(row.at)}</td>
            <td><span className={`log-source-badge src-${src}`}>{LOG_SOURCE_LABELS[src]}</span></td>
            <td className={LEVEL[row.level].className}>{LEVEL[row.level].text}</td>
            <td>
              {row.traceId ? (
                <button
                  type="button"
                  className="log-trace-chip"
                  title={`一键串联链路 ${row.traceId}`}
                  data-trace-chip={row.traceId}
                  onClick={() => openTrace(row.traceId!)}
                >
                  {row.traceId}
                </button>
              ) : <span className="muted">—</span>}
            </td>
            <td className="log-text">{row.text}</td>
          </tr>;
        })}
      </tbody>
    </table>
  </div>;
});
