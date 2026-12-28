import { useListFilters } from '../shared/use-list-filters.ts';
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { LineChart, ShieldCheck, TriangleAlert } from 'lucide-react';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { useCoarseNow, useLiveResource, type LiveResource } from '../use-live-resource.ts';
import {
  GC_VIEWS, runtimeSeries,
  MEMORY_VIEWS,
  METRICS_RANGE_OPTIONS,
  buildChartGeometry,
  formatMib,
  formatMs,
  formatSignedMib,
  memorySeries,
  metricsHistoryPath,
  nearestPointIndex,
  type MetricsHistoryPayload,
  type MetricsPointView,
  type SeriesDescriptor,
  type SqliteFileChange,
} from './metrics-trend-model.ts';
import './metrics-trend.css';

const REFRESH_MS = 60_000;
const MiB = 1024 * 1024;

const CPU_SERIES = runtimeSeries('cpuPct');
const LOOP_SERIES: readonly SeriesDescriptor[] = [
  { id: 'exec', label: '执行器', toneClass: 'series-1', valueOf: p => p.execLoopP99Ms, format: v => `${v.toFixed(1)} ms` },
  { id: 'market', label: '行情', toneClass: 'series-2', valueOf: p => p.marketLoopP99Ms, format: v => `${v.toFixed(1)} ms` },
  { id: 'dex', label: 'DEX', toneClass: 'series-3', valueOf: p => p.dexLoopP99Ms, format: v => `${v.toFixed(1)} ms` },
];

const LIMIT_WS_SERIES: readonly SeriesDescriptor[] = [
  { id: 'r429', label: 'REST 429', toneClass: 'series-warn', valueOf: p => p.rest429, format: v => `${Math.round(v)} 次` },
  { id: 'r403', label: 'REST 403', toneClass: 'series-err', valueOf: p => p.rest403, format: v => `${Math.round(v)} 次` },
  { id: 'ws', label: 'WS 重连', toneClass: 'series-4', valueOf: p => p.wsReconnects, format: v => `${Math.round(v)} 次` },
];

const SQLITE_SERIES: readonly SeriesDescriptor[] = [
  { id: 'sqlite', label: 'SQLite 总大小', toneClass: 'series-ok', valueOf: p => p.sqliteTotalBytes === null ? null : p.sqliteTotalBytes / MiB, format: v => `${v.toFixed(1)} MiB` },
];

const TrendCard = memo(function TrendCard({
  title,
  unit,
  points,
  series,
  from,
  to,
  bucketMs,
  controls,
  note,
  minFloor,
  testId,
}: {
  title: string;
  unit: string;
  points: readonly MetricsPointView[];
  series: readonly SeriesDescriptor[];
  from: number;
  to: number;
  bucketMs: number;
  controls?: ReactNode;
  note?: string;
  minFloor: number;
  testId: string;
}) {
  const [selectedTs, setSelectedTs] = useState<number | null>(null);
  const geom = useMemo(() => buildChartGeometry(points, series, from, to, minFloor, bucketMs), [points, series, from, to, minFloor, bucketMs]);
  const activeIdx = selectedTs === null ? points.length - 1 : nearestPointIndex(points, selectedTs);
  const activePoint = activeIdx >= 0 ? points[activeIdx]! : null;
  const setHoverIdx = (idx: number | null) => setSelectedTs(idx === null ? null : points[idx]?.ts ?? null);

  const pickByPointer = (event: React.PointerEvent<SVGSVGElement>) => {
    if (!points.length) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = (event.clientX - rect.left) * geom.width / rect.width;
    const plotW = geom.width - geom.padLeft - geom.padRight;
    const ratio = Math.max(0, Math.min(1, (svgX - geom.padLeft) / Math.max(1, plotW)));
    const targetTs = from + ratio * Math.max(1, to - from);
    setHoverIdx(nearestPointIndex(points, targetTs));
  };

  const handleKeyDown = (event: React.KeyboardEvent<SVGSVGElement>) => {
    if (!points.length) return;
    const cur = activeIdx < 0 ? points.length - 1 : activeIdx;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setHoverIdx(Math.max(0, cur - 1));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setHoverIdx(Math.min(points.length - 1, cur + 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHoverIdx(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHoverIdx(points.length - 1);
    } else if (event.key === 'Escape') {
      setHoverIdx(null);
    }
  };

  const cursorX = activePoint ? geom.xOf(activePoint.ts) : null;

  return <article className="metrics-chart-card" data-metrics-chart={testId}>
    <div className="metrics-chart-head">
      <h3>{title}</h3>
      {controls ?? <span className="muted">{unit}</span>}
    </div>
    <div className="metrics-chart-legend">
      {series.map(s => {
        const val = activePoint ? s.valueOf(activePoint) : null;
        return <span key={s.id} className="metrics-legend-item">
          <i className={`metrics-dot ${s.toneClass}`} aria-hidden="true" />
          <span>{s.label}</span>
          <strong className="mono">{val === null ? '—' : s.format(val)}</strong>
        </span>;
      })}
      {activePoint ? <span className="metrics-legend-time mono">{stamp(activePoint.ts)}</span> : null}
    </div>
    {geom.seriesPaths.some(s => s.path) ? <svg
      className="metrics-svg"
      viewBox={`0 0 ${geom.width} ${geom.height}`}
      role="img"
      aria-label={`${title}趋势曲线`}
      tabIndex={0}
      onPointerMove={pickByPointer}
      onPointerDown={pickByPointer}
      onPointerLeave={event => { if (event.pointerType !== 'touch') setHoverIdx(null); }}
      onKeyDown={handleKeyDown}
    >
      <title>{title}</title>
      {geom.yTicks.map(tick => {
        const y = geom.yOf(tick);
        return <g key={tick}>
          <line className="metrics-grid-line" x1={geom.padLeft} x2={geom.width - geom.padRight} y1={y} y2={y} />
          <text className="metrics-axis-text" x={geom.padLeft - 6} y={y + 3} textAnchor="end">
            {tick >= 100 ? Math.round(tick) : Math.round(tick * 10) / 10}
          </text>
        </g>;
      })}
      {geom.xAxis.map((tick, index) => (
        <text
          key={index}
          className="metrics-axis-text"
          x={tick.x}
          y={geom.height - 6}
          textAnchor={index === 0 ? 'start' : index === geom.xAxis.length - 1 ? 'end' : 'middle'}
        >
          {tick.label}
        </text>
      ))}
      {geom.seriesPaths.map(item => (
        item.path ? <g key={item.id}>
          <path className={`metrics-line ${item.toneClass}`} d={item.path} data-series={item.id} />
          {item.isolated.map((point, i) => (
            <circle key={i} className={`metrics-point ${item.toneClass}`} cx={point.x} cy={point.y} r={4} data-isolated={item.id} />
          ))}
        </g> : null
      ))}
      {cursorX !== null && activePoint ? <g aria-hidden="true">
        <line className="metrics-cursor" x1={cursorX} x2={cursorX} y1={geom.padTop} y2={geom.height - geom.padBottom} />
        {series.map(s => {
          const val = s.valueOf(activePoint);
          if (val === null || !Number.isFinite(val)) return null;
          return <circle key={s.id} className={`metrics-point ${s.toneClass}`} cx={cursorX} cy={geom.yOf(val)} r={3.5} />;
        })}
      </g> : null}
    </svg> : <div className="metrics-chart-empty">所选区间暂无有效采样</div>}
    {note && <p className="metrics-caption">{note}</p>}
  </article>;
});

type Latest = NonNullable<MetricsHistoryPayload['latest']>;

function SqliteFiles({ latest }: { latest: Latest }) {
  const report = latest.sqliteByFile;
  const [{ sort }, changeSort] = useListFilters('status.sqlite', { sort: ['growthBytes', 'endBytes'] });
  const rows = useMemo(() => {
    const entries: SqliteFileChange[] = report?.rows ?? latest.sqliteTop.map(file => ({
      name: file.name, startBytes: null, endBytes: file.bytes, growthBytes: null,
    }));
    return [...entries].sort((a, b) =>
      (b[sort] ?? -Infinity) - (a[sort] ?? -Infinity)
      || (b.endBytes ?? -1) - (a.endBytes ?? -1) || a.name.localeCompare(b.name));
  }, [report, latest.sqliteTop, sort]);
  const hint = !report ? '旧版采样仅提供当前前五名'
    : report.coverage === 'unavailable' ? '首尾扫描不完整，无法计算区间净增'
      : report.from === report.to ? '仅有一次采样，等待下一次采样'
        : report.coverage === 'partial' ? '历史清单不完整，缺少基线或末值的库以 — 标记'
          : null;
  return <section className="metrics-detail-box metrics-files" data-sqlite-files>
    <div className="metrics-chart-head">
      <h3>SQLite 分库统计</h3>
      <span className="metrics-caption">含 WAL 和 SHM</span>
    </div>
    {hint && <p className="metrics-caption">{hint}</p>}
    {rows.length > 0 ? <div className="table-wrap">
      <table className="data metrics-mini-table" aria-label="SQLite 各库占用和净增">
        <thead><tr>
          <th>库文件</th>
          <th className="num metrics-start">起始</th>
          {(['endBytes', 'growthBytes'] as const).map(key => (
            <th className="num" key={key} aria-sort={sort === key ? 'descending' : 'none'}>
              <button type="button" onClick={() => changeSort({ sort: key })}>
                {key === 'endBytes' ? '最新占用' : '区间净增'}{sort === key ? ' ↓' : ''}
              </button>
            </th>
          ))}
        </tr></thead>
        <tbody>
          {rows.map(file => (
            <tr key={file.name}>
              <td className="mono">{file.name}<small className="muted">起始 {formatMib(file.startBytes)}</small></td>
              <td className="num metrics-start">{formatMib(file.startBytes)}</td>
              <td className="num">{formatMib(file.endBytes)}</td>
              <td className={`num ${file.growthBytes == null || file.growthBytes === 0 ? 'muted' : file.growthBytes > 0 ? 'increase' : 'decrease'}`}>{formatSignedMib(file.growthBytes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div> : !hint && <p className="metrics-caption">未发现 SQLite 文件</p>}
  </section>;
}

function SampleStatus({ live }: { live: LiveResource<MetricsHistoryPayload> }) {
  const local = useCoarseNow(5_000, live.receivedAt);
  const { data } = live;
  if (!data?.latest) return null;
  const { latest, summary, bucketMs } = data;
  const first = latest.sqliteByFile?.from;
  // The server and browser clocks can differ. Advance the age at query time by local elapsed time only.
  const elapsed = Math.max(0, local - (live.receivedAt ?? local));
  const delayed = data.now - latest.ts + elapsed > 2 * data.sampleIntervalMs;
  const retained = live.resuming ? null : live.status === 'offline' ? '网络离线' : live.status === 'paused' ? '刷新暂停'
    : live.status === 'loading' ? '正在刷新' : null;
  const current = live.status === 'ready' && live.receivedAt !== null && !live.error && !data.writes.failing && !delayed;
  return <>
    <div className="metrics-sampling">
      <span>{first != null && first !== latest.ts ? `${stamp(first)} – ` : '最近采样 '}{stamp(latest.ts)} · {summary.sampleCount} 次采样</span>
      <span>{bucketMs > data.sampleIntervalMs
        ? `每 ${+(bucketMs / 60_000).toFixed(2)} 分钟各线独立取峰值，次数累加` : '每分钟采样'}</span>
      {retained ? <strong role="status">{retained}，显示上次结果</strong>
        : delayed && <strong role="status">采样已延迟，显示历史结果</strong>}
      {latest.memAvailBytes == null && <strong>本次服务器可用内存未知</strong>}
    </div>
    {current && !data.alerts.length && latest.memAvailBytes != null && latest.sqliteTotalBytes !== null && (
      <div className="metrics-healthy-bar" data-metrics-healthy>
        <ShieldCheck size={14} />
        <span>当前未触发趋势告警</span>
      </div>
    )}
  </>;
}

export function MetricsTrendPanel({ onExpired, refreshSeq = 0 }: { onExpired: () => void; refreshSeq?: number }) {
  const [{ range, memory, gc }, changeTrend] = useListFilters('status.metrics', {
    range: ['24h', '1h', '6h', '7d'], memory: ['exec', ...MEMORY_VIEWS.map(([key]) => key)],
    gc: ['gcPct', ...GC_VIEWS.map(([key]) => key)],
  });
  const series = useMemo(() => memorySeries(memory), [memory]);
  const gcSeries = useMemo(() => runtimeSeries(gc), [gc]);
  const path = metricsHistoryPath(range);
  const live = useLiveResource<MetricsHistoryPayload>(path, { intervalMs: REFRESH_MS, onExpired });
  const liveRefreshRef = useRef(live.refresh);
  liveRefreshRef.current = live.refresh;
  useEffect(() => {
    if (refreshSeq > 0) void liveRefreshRef.current();
  }, [refreshSeq]);
  const data = live.data;
  const chart = data && { points: data.points, from: data.from, to: data.to, bucketMs: data.bucketMs };

  return <section className="panel metrics-trend-panel" aria-label="时序指标趋势" data-metrics-trend>
    <div className="section-head">
      <h2><LineChart size={16} />运行指标趋势</h2>
      <div className="account-controls" role="group" aria-label="指标时间范围">
        {METRICS_RANGE_OPTIONS.map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`button ${value === range ? 'primary' : 'secondary'}`}
            data-slot="button"
            aria-pressed={value === range}
            data-metrics-range={value}
            onClick={() => changeTrend({ range: value })}
          >
            {label}
          </button>
        ))}
      </div>
    </div>

    {data && !data.available ? <p className="panel-note err">时序指标库不可用：{data.error ?? '未知原因'}（实时状态与交易照常）</p> : null}
    {data?.writes.failing ? <p className="panel-note err">指标采样落盘失败（自 {stamp(data.writes.since)}）：{data.writes.lastError ?? '未知原因'}</p> : null}
    {live.error && data ? <p className="panel-note err">刷新失败：{live.error.message}（显示的是上次结果）</p> : null}

    {!data || !chart
      ? live.status === 'error' || live.status === 'offline'
        ? <StatePanel kind="error" title="读取时序指标失败" detail={live.error?.message ?? '网络离线'} />
        : <StatePanel kind="loading" title="读取时序指标…" />
      : !data.available
        ? <TableEmpty>指标持久化未就绪</TableEmpty>
        : !data.points.length
          ? <TableEmpty>所选区间暂无采样点（每 60 秒自动采样落盘，保留 7 天）</TableEmpty>
          : <div className="metrics-body">
              <SampleStatus live={live} />
              {data.alerts.length > 0 && (
                <div className="metrics-alerts" role="status" data-metrics-alerts>
                  {data.alerts.map(alert => (
                    <div key={alert.id} className={`metrics-alert-item ${alert.severity}`} data-alert-severity={alert.severity}>
                      <TriangleAlert size={15} />
                      <div className="metrics-alert-copy">
                        <strong>{alert.title}</strong>
                        <span>{alert.detail}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="metrics-kpi-grid">
                <div className="metrics-kpi">
                  <span className="muted">执行器 RSS 峰值</span>
                  <strong className="mono">{formatMib(data.summary.maxExecRssBytes)}</strong>
                </div>
                <div className="metrics-kpi">
                  <span className="muted">服务器可用内存</span>
                  <strong className="mono">{formatMib(data.latest?.memAvailBytes)}
                    {data.latest?.memAvailBytes != null && data.latest.memUsedPct != null && <small className="muted">可用 {(100 - data.latest.memUsedPct).toFixed(1)}%</small>}
                  </strong>
                </div>
                <div className="metrics-kpi">
                  <span className="muted">事件循环 p99 峰值</span>
                  <strong className="mono">{formatMs(data.summary.maxExecLoopP99Ms)}</strong>
                </div>
                <div className="metrics-kpi">
                  <span className="muted">REST 429 / 403</span>
                  <strong className={`mono ${data.summary.totalRest403 > 0 ? 'err' : data.summary.totalRest429 > 0 ? 'amber' : ''}`}>
                    {data.summary.totalRest429} / {data.summary.totalRest403}
                  </strong>
                </div>
                <div className="metrics-kpi">
                  <span className="muted">永续 WS 重连</span>
                  <strong className={`mono ${data.summary.totalWsReconnects >= 5 ? 'amber' : ''}`}>{data.summary.totalWsReconnects} 次</strong>
                </div>
                <div className="metrics-kpi">
                  <span className="muted">SQLite 总大小</span>
                  <strong className="mono">
                    {formatMib(data.latest?.sqliteTotalBytes ?? null)}
                    {data.summary.sqliteGrowthBytes !== null ? <small className="muted">（{formatSignedMib(data.summary.sqliteGrowthBytes)}）</small> : null}
                  </strong>
                </div>
              </div>

              <div className="metrics-charts-grid" key={data.range}>
                <TrendCard title="进程 CPU" unit="单核 100%" {...chart} series={CPU_SERIES} minFloor={100} testId="cpu"
                  note="一个核心满载为 100%，多线程可超过 100%。每分钟取区间均值，合并时保留峰值。" />
                <TrendCard title="垃圾回收 GC" unit={gc === 'gcPct' ? '%' : gc === 'gcMs' ? 'ms' : '次'}
                  {...chart} series={gcSeries} minFloor={1} testId="gc"
                  controls={<div className="account-controls" role="group" aria-label="垃圾回收指标">
                    {GC_VIEWS.map(([key, label]) => (
                      <button className="button secondary" key={key} type="button" aria-pressed={gc === key} onClick={() => changeTrend({ gc: key })}>{label}</button>
                    ))}
                  </div>}
                  note={gc === 'gcPct' ? '主线程 GC 耗时占采样时长的比例，合并时取峰值。后台线程 CPU 另计。'
                    : gc === 'majorCount' ? '每个时间窗内主线程记录的大回收次数。'
                    : gc === 'gcMs' ? '每个时间窗内主线程记录的大小回收总耗时。' : '每个时间窗内主线程记录的大小回收总次数。'}
                />
                <TrendCard title="进程内存" unit="MiB" {...chart} series={series} minFloor={64} testId="rss"
                  controls={<div className="account-controls" role="group" aria-label="内存对照进程">
                    {MEMORY_VIEWS.map(([key, label]) => (
                      <button className="button secondary" key={key} type="button" aria-pressed={memory === key} onClick={() => changeTrend({ memory: key })}>{label}</button>
                    ))}
                  </div>}
                  note={memory === 'all' ? '各进程常驻内存，选择单个进程可对照 JS 堆。' : 'RSS 包含工作线程，虚线为主线程已用 JS 堆。'}
                />
                <TrendCard title="事件循环 p99 延迟" unit="ms" {...chart} series={LOOP_SERIES} minFloor={20} testId="loop" />
                <TrendCard title="REST 限流与 WS 重连" unit="次/窗" {...chart} series={LIMIT_WS_SERIES} minFloor={4} testId="limits-ws" />
                <TrendCard title="数据目录 SQLite 体积" unit="MiB" {...chart} series={SQLITE_SERIES} minFloor={16} testId="sqlite" />
              </div>

              {data.latest && (
                <div className="metrics-detail-grid">
                  <SqliteFiles latest={data.latest} />
                  {data.latest?.restByVenue.length ? (
                    <div className="metrics-detail-box">
                      <h3>交易所 REST 限流与错误（区间汇总）</h3>
                      <div className="table-wrap">
                        <table className="data metrics-mini-table">
                          <thead><tr><th>场所</th><th className="num">429</th><th className="num">403</th><th className="num">错误</th></tr></thead>
                          <tbody>
                            {data.latest.restByVenue.map(row => (
                              <tr key={row.venue}>
                                <td className="mono">{row.venue}</td>
                                <td className={`num ${row.r429 > 0 ? 'amber' : ''}`}>{row.r429}</td>
                                <td className={`num ${row.r403 > 0 ? 'err' : ''}`}>{row.r403}</td>
                                <td className="num">{row.errors}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}
                </div>
              )}
            </div>}
  </section>;
}
