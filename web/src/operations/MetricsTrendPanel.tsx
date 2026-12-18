import { memo, useMemo, useState } from 'react';
import { LineChart, ShieldCheck, TriangleAlert } from 'lucide-react';
import { StatePanel, TableEmpty } from '../StateViews.tsx';
import { stamp } from '../labels.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  METRICS_RANGE_OPTIONS,
  buildChartGeometry,
  formatMib,
  formatMs,
  formatSignedMib,
  metricsHistoryPath,
  nearestPointIndex,
  type MetricsHistoryPayload,
  type MetricsPointView,
  type MetricsRange,
  type SeriesDescriptor,
} from './metrics-trend-model.ts';
import './metrics-trend.css';

const REFRESH_MS = 60_000;
const MiB = 1024 * 1024;

const RSS_SERIES: readonly SeriesDescriptor[] = [
  { id: 'exec', label: '执行器', toneClass: 'series-1', valueOf: p => p.execRssBytes === null ? null : p.execRssBytes / MiB, format: v => `${v.toFixed(1)} MiB` },
  { id: 'market', label: '行情', toneClass: 'series-2', valueOf: p => p.marketRssBytes === null ? null : p.marketRssBytes / MiB, format: v => `${v.toFixed(1)} MiB` },
  { id: 'dex', label: 'DEX', toneClass: 'series-3', valueOf: p => p.dexRssBytes === null ? null : p.dexRssBytes / MiB, format: v => `${v.toFixed(1)} MiB` },
];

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
  { id: 'sqlite', label: 'SQLite 总大小', toneClass: 'series-ok', valueOf: p => p.sqliteTotalBytes / MiB, format: v => `${v.toFixed(1)} MiB` },
];

const TrendCard = memo(function TrendCard({
  title,
  unit,
  points,
  series,
  from,
  to,
  minFloor,
  testId,
}: {
  title: string;
  unit: string;
  points: readonly MetricsPointView[];
  series: readonly SeriesDescriptor[];
  from: number;
  to: number;
  minFloor: number;
  testId: string;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const geom = useMemo(() => buildChartGeometry(points, series, from, to, minFloor), [points, series, from, to, minFloor]);
  const activeIdx = hoverIdx !== null && hoverIdx >= 0 && hoverIdx < points.length ? hoverIdx : points.length ? points.length - 1 : -1;
  const activePoint = activeIdx >= 0 ? points[activeIdx]! : null;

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
      <span className="muted">{unit}</span>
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
    <svg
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
        item.path ? <path key={item.id} className={`metrics-line ${item.toneClass}`} d={item.path} data-series={item.id} /> : null
      ))}
      {cursorX !== null && activePoint ? <g aria-hidden="true">
        <line className="metrics-cursor" x1={cursorX} x2={cursorX} y1={geom.padTop} y2={geom.height - geom.padBottom} />
        {series.map(s => {
          const val = s.valueOf(activePoint);
          if (val === null || !Number.isFinite(val)) return null;
          return <circle key={s.id} className={`metrics-point ${s.toneClass}`} cx={cursorX} cy={geom.yOf(val)} r={3.5} />;
        })}
      </g> : null}
    </svg>
  </article>;
});

export function MetricsTrendPanel({ onExpired }: { onExpired: () => void }) {
  const [range, setRange] = useState<MetricsRange>('24h');
  const path = metricsHistoryPath(range);
  const live = useLiveResource<MetricsHistoryPayload>(path, { intervalMs: REFRESH_MS, onExpired });
  const data = live.data;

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
            onClick={() => setRange(value)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>

    {data && !data.available ? <p className="panel-note err">时序指标库不可用：{data.error ?? '未知原因'}（实时状态与交易照常）</p> : null}
    {data?.writes.failing ? <p className="panel-note err">指标采样落盘失败（自 {stamp(data.writes.since)}）：{data.writes.lastError ?? '未知原因'}</p> : null}
    {live.error && data ? <p className="panel-note err">刷新失败：{live.error.message}（显示的是上次结果）</p> : null}

    {!data
      ? live.status === 'error' || live.status === 'offline'
        ? <StatePanel kind="error" title="读取时序指标失败" detail={live.error?.message ?? '网络离线'} />
        : <StatePanel kind="loading" title="读取时序指标…" />
      : !data.available
        ? <TableEmpty>指标持久化未就绪</TableEmpty>
        : !data.points.length
          ? <TableEmpty>所选区间暂无采样点（每 60 秒自动采样落盘，保留 7 天）</TableEmpty>
          : <div className="metrics-body">
              {data.alerts.length > 0 ? (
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
              ) : (
                <div className="metrics-healthy-bar" data-metrics-healthy>
                  <ShieldCheck size={14} />
                  <span>当前窗口共 {data.summary.sampleCount} 次采样，RSS / 事件循环 / 限流 / SQLite 趋势平稳</span>
                </div>
              )}

              <div className="metrics-kpi-grid">
                <div className="metrics-kpi">
                  <span className="muted">执行器 RSS 峰值</span>
                  <strong className="mono">{formatMib(data.summary.maxExecRssBytes)}</strong>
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

              <div className="metrics-charts-grid">
                <TrendCard title="进程内存 RSS" unit="MiB" points={data.points} series={RSS_SERIES} from={data.from} to={data.to} minFloor={64} testId="rss" />
                <TrendCard title="事件循环 p99 延迟" unit="ms" points={data.points} series={LOOP_SERIES} from={data.from} to={data.to} minFloor={20} testId="loop" />
                <TrendCard title="REST 限流与 WS 重连" unit="次/窗" points={data.points} series={LIMIT_WS_SERIES} from={data.from} to={data.to} minFloor={4} testId="limits-ws" />
                <TrendCard title="数据目录 SQLite 体积" unit="MiB" points={data.points} series={SQLITE_SERIES} from={data.from} to={data.to} minFloor={16} testId="sqlite" />
              </div>

              {(data.latest?.sqliteTop.length || data.latest?.restByVenue.length) ? (
                <div className="metrics-detail-grid">
                  {data.latest?.sqliteTop.length ? (
                    <div className="metrics-detail-box">
                      <h3>Top SQLite 文件</h3>
                      <div className="table-wrap">
                        <table className="data metrics-mini-table">
                          <thead><tr><th>文件</th><th>大小</th></tr></thead>
                          <tbody>
                            {data.latest.sqliteTop.map(file => (
                              <tr key={file.name}><td className="mono">{file.name}</td><td className="num">{formatMib(file.bytes)}</td></tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  ) : null}
                  {data.latest?.restByVenue.length ? (
                    <div className="metrics-detail-box">
                      <h3>交易所 REST 限流与错误（区间汇总）</h3>
                      <div className="table-wrap">
                        <table className="data metrics-mini-table">
                          <thead><tr><th>场所</th><th>429</th><th>403</th><th>错误</th></tr></thead>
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
              ) : null}
            </div>}
  </section>;
}
