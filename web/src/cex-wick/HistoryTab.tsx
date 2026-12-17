// CEX 接针历史与录制页签：多所链路延时与校准统计、累计净盈亏走势、已平仓历史记录与模拟盘录制样本检视。
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { WickStateView } from '../../../src/cex-wick/engine.ts';
import type { WickTelemetrySummary } from '../../../src/cex-wick/store.ts';
import type {
  CatchVenueId,
  WickMode,
  WickPositionRecord,
  WickRecordingExportResult,
  WickRecordingExportTable,
  WickRecordingSessionRow,
  WickRecordingSummary,
} from '../../../src/cex-wick/types.ts';
import { api } from '../api.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { readFailure, type ResourceSnapshot } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { Badge, EquityChart, Metric, stampMsText } from '../varlighter/parts.tsx';
import {
  buildHistoryPath,
  buildRecordingSamplePath,
  CATCH_VENUE_LABELS,
  catchVenueLabel,
  DIRECTION_LABELS,
  fmtBps,
  fmtDateTime,
  fmtSignedUsd,
  fmtUsd,
  parseRecordingSample,
  RECORDING_EVENT_LABELS,
  RECORDING_TABLE_LABELS,
  type RecordingSampleFilter,
} from '../cex-wick-form.ts';
import { PositionOrdersPanel, type HistoryPayload } from './CexWickShared.tsx';

export function HistoryTab({
  state,
  reloadKey,
  onExpired,
}: {
  state: WickStateView;
  reloadKey: number;
  onExpired: () => void;
}) {
  const [venueFilter, setVenueFilter] = useState<CatchVenueId | 'all'>('all');
  const [modeFilter, setModeFilter] = useState<WickMode | 'all'>('all');
  const [hours, setHours] = useState<number>(24);
  const [extraItems, setExtraItems] = useState<WickPositionRecord[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [detailPos, setDetailPos] = useState<WickPositionRecord | null>(null);
  const filterGenRef = useRef(0);
  const loadMoreAbortRef = useRef<AbortController | null>(null);

  const historyPath = useMemo(
    () => buildHistoryPath({ mode: modeFilter, venue: venueFilter, limit: 30 }),
    [modeFilter, venueFilter],
  );
  const telemetryPath = `/api/cex-wick/telemetry?hours=${hours}&mode=${modeFilter}`;

  const histRes = useLiveResource<HistoryPayload>(historyPath, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const telRes = useLiveResource<WickTelemetrySummary>(telemetryPath, { intervalMs: 15_000, timeoutMs: 10_000, onExpired });
  const refreshHist = histRes.refresh;
  const refreshTel = telRes.refresh;
  const prevReloadKeyRef = useRef(reloadKey);

  useEffect(() => {
    filterGenRef.current += 1;
    loadMoreAbortRef.current?.abort();
    loadMoreAbortRef.current = null;
    setExtraItems([]);
    setNextBefore(null);
    setHasMore(false);
    setLoadingMore(false);
    setLoadMoreError(null);
  }, [historyPath]);

  useEffect(() => () => { loadMoreAbortRef.current?.abort(); }, []);

  useEffect(() => {
    if (histRes.data && extraItems.length === 0) {
      setNextBefore(histRes.data.nextBefore);
      setHasMore(histRes.data.hasMore);
    }
  }, [histRes.data, extraItems.length]);

  useEffect(() => {
    if (reloadKey !== prevReloadKeyRef.current) {
      prevReloadKeyRef.current = reloadKey;
      void refreshHist();
      void refreshTel();
    }
  }, [reloadKey, refreshHist, refreshTel]);

  const rows = useMemo(() => {
    const first = histRes.data?.items ?? [];
    if (extraItems.length === 0) return first;
    const seen = new Set(first.map(x => x.id));
    return [...first, ...extraItems.filter(x => !seen.has(x.id))];
  }, [histRes.data, extraItems]);

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return;
    loadMoreAbortRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreAbortRef.current = ctrl;
    const gen = filterGenRef.current;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await api<HistoryPayload>(
        buildHistoryPath({ mode: modeFilter, venue: venueFilter, limit: 30, before: nextBefore }),
        { signal: ctrl.signal },
      );
      if (ctrl.signal.aborted || gen !== filterGenRef.current) return;
      setExtraItems(prev => [...prev, ...page.items]);
      setNextBefore(page.nextBefore);
      setHasMore(page.hasMore);
    } catch (cause) {
      if (ctrl.signal.aborted || gen !== filterGenRef.current) return;
      setLoadMoreError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (gen === filterGenRef.current) setLoadingMore(false);
    }
  };

  const tel = telRes.data;
  const curvePoints = useMemo(
    () => (tel?.equityCurve ?? []).map(pt => ({ t: pt.at, net: pt.cumNetPnlUsd })),
    [tel],
  );

  return <div className="cw-stack" data-cex-wick-history>
    <section className="panel">
      <div className="section-head">
        <div>
          <h2>多所链路延时与校准统计（近 {hours}h）</h2>
          <span className="small-note">含 `shadowHedgeDelayMs` 逆向漂移统计（avgAdverseSelectionBps）与 VIP0 净盈亏曲线</span>
        </div>
        <div className="cw-toolbar">
          <div className="cw-seg" role="group" aria-label="时间窗">
            {[6, 24, 72].map(h => (
              <button
                key={h}
                type="button"
                className={`table-toggle${hours === h ? ' active' : ''}`}
                aria-pressed={hours === h}
                onClick={() => setHours(h)}
              >
                {h}h
              </button>
            ))}
          </div>
          <div className="cw-seg" role="group" aria-label="交易模式">
            {(['all', 'live', 'shadow'] as const).map(m => (
              <button
                key={m}
                type="button"
                className={`table-toggle${modeFilter === m ? ' active' : ''}`}
                aria-pressed={modeFilter === m}
                onClick={() => setModeFilter(m)}
                data-history-mode={m}
              >
                {m === 'all' ? '全部模式' : m === 'live' ? '实盘' : '模拟'}
              </button>
            ))}
          </div>
          <div className="cw-seg" role="group" aria-label="接针场馆">
            {(['all', 'gate', 'bitget'] as const).map(v => (
              <button
                key={v}
                type="button"
                className={`table-toggle${venueFilter === v ? ' active' : ''}`}
                aria-pressed={venueFilter === v}
                onClick={() => setVenueFilter(v)}
                data-history-venue={v}
              >
                {v === 'all' ? '全部所' : CATCH_VENUE_LABELS[v]}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="panel-body cw-stack">
        {!tel ? (
          <StatePanel kind={telRes.status === 'error' ? 'error' : 'loading'} title={telRes.status === 'error' ? '读取延时统计失败' : '加载延时与收益曲线…'} detail={telRes.error?.message} />
        ) : (
          <>
            <div className="cw-kpi-grid">
              <Metric label="对冲总次数" value={String(tel.hedgeCount)} foot={`Gate ${tel.byVenue.gate.hedgeCount} / Bitget ${tel.byVenue.bitget.hedgeCount}`} />
              <Metric
                label="P50 / P90 往返延时"
                value={`${tel.p50RoundTripMs ?? '—'} / ${tel.p90RoundTripMs ?? '—'} ms`}
                foot={`Gate P50 ${tel.byVenue.gate.p50RoundTripMs ?? '—'}ms · Bitget P50 ${tel.byVenue.bitget.p50RoundTripMs ?? '—'}ms`}
              />
              <Metric
                label="均值逆向漂移 / 对冲滑点"
                value={`${fmtBps(tel.avgAdverseSelectionBps, 2)} / ${fmtBps(tel.avgSlipBps, 2)}`}
                foot={`动量撤单 ${tel.momentumCancelCount} · GTX 拒单 ${tel.gtxRejectCount}`}
              />
              <Metric
                label="WS 断连与急撤次数"
                value={`${tel.wsOutageCount} / ${tel.cancelCount}`}
                foot={`P50 接针推流延时 ${tel.p50WsDelayMs ?? '—'} ms`}
              />
            </div>

            {curvePoints.length >= 2 ? (
              <div className="cw-chart-wrap">
                <EquityChart points={curvePoints} label="CEX 接针累计净盈亏走势" />
              </div>
            ) : (
              <p className="muted">平仓笔数不足 2 笔，暂无净收益曲线。</p>
            )}
          </>
        )}
      </div>
    </section>

    <section className="panel">
      <div className="section-head">
        <h2>已平仓历史记录</h2>
        <span className="small-note">含四腿 VIP0 手续费净收益及 `adverseSelectionBps`</span>
      </div>
      {rows.length === 0 ? (
        <TableEmpty>当前筛选条件下无已平仓记录</TableEmpty>
      ) : <div className="table-wrap">
        <table className="data cw-table">
          <thead>
            <tr>
              <th>场所</th>
              <th>合约</th>
              <th>模式</th>
              <th>方向</th>
              <th>接针开/平均价</th>
              <th>BN 开/平均价</th>
              <th>入/出价差</th>
              <th>逆向漂移</th>
              <th>净盈亏（费后）</th>
              <th>平仓时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(pos => {
              const net = pos.netPnlUsd ? Number(pos.netPnlUsd) : null;
              return <tr key={pos.id}>
                <td><Badge tone="info">{catchVenueLabel(pos.venue)}</Badge></td>
                <td className="cw-mono"><strong>{pos.symbol}</strong></td>
                <td>{pos.mode === 'live' ? '实盘' : '模拟'}</td>
                <td>{DIRECTION_LABELS[pos.direction]}</td>
                <td className="cw-mono">{pos.catchAvgPrice} / {pos.catchCloseAvgPrice ?? '—'}</td>
                <td className="cw-mono">{pos.binanceAvgPrice ?? '—'} / {pos.binanceCloseAvgPrice ?? '—'}</td>
                <td className="cw-mono">{fmtBps(pos.entrySpreadBps)} / {fmtBps(pos.exitSpreadBps)}</td>
                <td className="cw-mono">{fmtBps(pos.adverseSelectionBps, 2)}</td>
                <td className={`cw-mono ${net !== null ? (net > 0 ? 'cw-pos' : net < 0 ? 'cw-neg' : '') : ''}`}>
                  {fmtSignedUsd(pos.netPnlUsd)}
                  {pos.feesUsd ? <small className="muted">（费 {fmtUsd(pos.feesUsd)}）</small> : null}
                </td>
                <td className="cw-mono">{fmtDateTime(pos.closedAt)}</td>
                <td>
                  <button type="button" className="button secondary" onClick={() => setDetailPos(pos)}>
                    订单证据
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
      {loadMoreError ? (
        <div className="panel-body">
          <Callout tone="error">{loadMoreError}</Callout>
        </div>
      ) : null}
      {hasMore ? (
        <div className="panel-body cw-load-more cw-actions">
          <button type="button" className="button secondary" disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? '加载中…' : '加载更早记录'}
          </button>
        </div>
      ) : null}
    </section>

    <RecordingExplorerPanel state={state} onExpired={onExpired} />

    {detailPos ? (
      <PositionOrdersPanel key={detailPos.id} position={detailPos} onClose={() => setDetailPos(null)} onExpired={onExpired} />
    ) : null}
  </div>;
}

function RecordingReadStatus({ label, resource, manual }: { label: string; resource: ResourceSnapshot<unknown>; manual?: boolean }) {
  const failure = readFailure(resource);
  if (failure) return <Callout tone={resource.data ? 'warning' : 'error'}>
    {label}读取失败，{manual ? failure.replace(/稍后自动重试$/, '请重新查询') : failure}
    {resource.data ? '。当前显示上次结果，数据可能已过期。' : ''}
  </Callout>;
  if (resource.status === 'ready') return null;
  return <span className="small-note">{resource.data ? `正在更新${label}，当前显示上次结果` : `正在读取${label}…`}</span>;
}

function RecordingExplorerPanel({ state, onExpired }: { state: WickStateView; onExpired: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState<RecordingSampleFilter>({ table: 'events', venue: 'all', symbol: '' });
  const tableId = useId();
  const venueId = useId();
  const symbolId = useId();
  const { table, venue, symbol } = filter;
  const required = table === 'books' || table === 'trades';
  const sample = buildRecordingSamplePath(filter);
  const [samplePath, setSamplePath] = useState<string | null>(null);
  const summary = useLiveResource<WickRecordingSummary>('/api/cex-wick/recording/summary?hours=24', {
    enabled: expanded,
    intervalMs: 30_000,
    timeoutMs: 10_000,
    onExpired,
  });
  const sessions = useLiveResource<WickRecordingSessionRow[]>('/api/cex-wick/recording/sessions?limit=15', {
    enabled: expanded,
    intervalMs: 30_000,
    timeoutMs: 10_000,
    onExpired,
    parse(raw) {
      if (!Array.isArray(raw)) throw new Error('录制会话格式异常');
      return raw;
    },
  });
  // 样本仅按点击读取。清空路径会撤销订阅，同时丢弃在途响应和上次结果。
  const samples = useLiveResource<WickRecordingExportResult>(samplePath ?? '', {
    enabled: expanded && samplePath !== null,
    intervalMs: null,
    timeoutMs: 15_000,
    onExpired,
    parse: raw => parseRecordingSample(raw, table),
  });
  const exportRes = samples.data;
  const exporting = samplePath !== null && samples.status === 'loading';
  const changeFilter = (patch: Partial<RecordingSampleFilter>) => {
    setSamplePath(null);
    const next = { ...filter, ...patch };
    if (next.table !== 'books' && next.venue === 'binance') next.venue = 'all';
    setFilter(next);
  };

  const querySample = () => {
    if (!expanded || !sample.ok || exporting) return;
    if (samplePath === sample.path) void samples.refresh();
    else setSamplePath(sample.path);
  };

  return <section className="panel" data-cex-wick-recording>
    <details className="cw-disclosure" onToggle={e => {
      setExpanded(e.currentTarget.open);
      if (!e.currentTarget.open) setSamplePath(null);
    }}>
      <summary className="section-head">
        <div>
          <span>模拟盘实况录制数据（{state.recording.dbFile}）</span>
          <span className="small-note cw-mono">
            {summary.data
              ? `近 24 小时 · 事件 ${summary.data.counts.events} · 逐笔 ${summary.data.counts.trades} · 盘口 ${summary.data.counts.books} · 扫描 ${summary.data.counts.scans} · 截至 ${fmtDateTime(summary.data.toAt)}`
              : expanded ? null : '点击展开查看会话与样本'}
          </span>
        </div>
        <span className="cw-disclosure-cue">{expanded ? '收起详情' : '展开详情'}</span>
      </summary>
      <div className="panel-body cw-stack">
        <RecordingReadStatus label="录制统计" resource={summary} />
        {summary.data?.topSymbols?.length ? (
          <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>场所</th>
                  <th>合约</th>
                  <th>插针触发</th>
                  <th>最大偏离 bps</th>
                  <th>急波撤单</th>
                  <th>模拟成交</th>
                  <th>模拟平仓</th>
                </tr>
              </thead>
              <tbody>
                {summary.data.topSymbols.map(row => (
                  <tr key={`${row.venue}:${row.symbol}`}>
                    <td><Badge tone="info">{catchVenueLabel(row.venue)}</Badge></td>
                    <td className="cw-mono">
                      <button
                        type="button"
                        className="button secondary"
                        onClick={() => changeFilter({ venue: row.venue, symbol: row.symbol })}
                        data-recording-pick-symbol={row.symbol}
                      >
                        {row.symbol}
                      </button>
                    </td>
                    <td className="cw-mono">{row.spikes}</td>
                    <td className="cw-mono">{fmtBps(row.maxSpikeBps)}</td>
                    <td className="cw-mono">{row.momentumCancels}</td>
                    <td className="cw-mono">{row.shadowFills}</td>
                    <td className="cw-mono">{row.shadowCloses}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : summary.data ? <TableEmpty>最近 24 小时暂无模拟盘录制热点标的。</TableEmpty> : null}

        <RecordingReadStatus label="录制会话" resource={sessions} />
        {sessions.data?.length ? (
          <div className="table-wrap">
            <table className="data cw-table">
              <thead>
                <tr>
                  <th>会话编号</th>
                  <th>开始时间</th>
                  <th>结束时间</th>
                  <th>启动 / 结束原因</th>
                  <th>参数代次</th>
                </tr>
              </thead>
              <tbody>
                {sessions.data.map(s => (
                  <tr key={s.id}>
                    <td className="cw-mono">{s.sessionId}</td>
                    <td className="cw-mono">{fmtDateTime(s.startedAt)}</td>
                    <td className="cw-mono">{fmtDateTime(s.endedAt)}</td>
                    <td>{s.startReason} / {s.endReason ?? '运行中'}</td>
                    <td className="cw-mono">v{s.configRevision}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : sessions.data ? <TableEmpty>暂无录制会话。</TableEmpty> : null}

        <div className="cw-toolbar">
          <label htmlFor={tableId} className="visually-hidden">录制表</label>
          <select
            id={tableId}
            className="cw-input"
            value={table}
            onChange={e => changeFilter({ table: e.target.value as WickRecordingExportTable })}
            aria-label="录制表"
            data-recording-table
          >
            {(Object.keys(RECORDING_TABLE_LABELS) as WickRecordingExportTable[]).map(t => (
              <option key={t} value={t}>{RECORDING_TABLE_LABELS[t]}</option>
            ))}
          </select>
          <label htmlFor={venueId} className="visually-hidden">录制场所</label>
          <select
            id={venueId}
            className="cw-input"
            value={venue}
            onChange={e => changeFilter({ venue: e.target.value as RecordingSampleFilter['venue'] })}
            aria-label="录制场所"
            data-recording-venue
          >
            <option value="all" disabled={required}>{required ? '请选择场所' : '全部场所'}</option>
            <option value="gate">Gate</option>
            <option value="bitget">Bitget</option>
            <option value="binance" disabled={table !== 'books'}>Binance（仅限盘口）</option>
          </select>
          <label htmlFor={symbolId} className="visually-hidden">录制合约</label>
          <input
            id={symbolId}
            type="text"
            className="cw-input cw-mono"
            value={symbol}
            onChange={e => changeFilter({ symbol: e.target.value })}
            placeholder={required ? '必填合约（如 WIFUSDT）' : '可选合约筛选（如 WIFUSDT）'}
            aria-label="录制合约"
            data-recording-symbol
          />
          <button
            type="button"
            className="button secondary"
            disabled={exporting || !sample.ok}
            onClick={querySample}
            data-recording-query
          >
            {exporting ? '查询中…' : '查看最近 50 条样本'}
          </button>
        </div>

        {!sample.ok ? <span className="small-note">{sample.error}</span> : null}
        {samplePath ? <RecordingReadStatus label="录制样本" resource={samples} manual /> : null}

        {exportRes ? (
          exportRes.items.length === 0 ? (
            <TableEmpty>当前条件下暂无样本。</TableEmpty>
          ) : <div className="table-wrap">
            <table className="data cw-table" data-recording-samples>
              <thead>
                <tr>
                  <th>{table === 'scans' ? '扫描时间' : table === 'events' ? '事件时间' : '接收时间'}</th>
                  <th>
                    {RECORDING_TABLE_LABELS[table]}（最近 {exportRes.items.length} 条，按时间倒序）· 查询于 {fmtDateTime(samples.receivedAt)}
                    {table === 'scans' && (venue !== 'all' || symbol.trim()) ? ' · 仅统计符合筛选条件的合约' : ''}
                  </th>
                </tr>
              </thead>
              <tbody>
                {exportRes.items.map((item, idx) => {
                  const rec = item as Record<string, unknown>;
                  const time = table === 'scans' ? rec.scannedAt : table === 'events' ? rec.at : rec.recvMs;
                  const kind = typeof rec.kind === 'string' ? (RECORDING_EVENT_LABELS[rec.kind] ?? rec.kind) : RECORDING_TABLE_LABELS[table];
                  return <tr key={idx}>
                    <td className="cw-mono">{typeof time === 'number' ? stampMsText(time) : '—'}</td>
                    <td className="cw-mono">{table === 'scans'
                      ? `入选 ${rec.activeCount} · 排除 ${rec.excludedCount} · L205 隔离 ${rec.l205Count}${rec.error ? ` · ${rec.error}` : ''}`
                      : `${kind} · ${JSON.stringify(item).slice(0, 180)}`}</td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        ) : null}
      </div>
    </details>
  </section>;
}
