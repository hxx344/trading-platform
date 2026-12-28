import { useListFilters } from '../shared/use-list-filters.ts';
import { Maximize2, Minimize2 } from 'lucide-react';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { StateRow } from '../../../src/varlighter/views.ts';
import { readFailure } from '../live-resource.ts';
import { StatePanel } from '../StateViews.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { historyPath, OVERVIEW_RANGES, overviewSeries, parsePairHistory } from './overview-series.ts';
import {
  baselineMissing, bps, directionShort, entryProgress, gateNote, IDENTITY_LABELS, isVarPair,
  LIVE_STATE_LABELS, pairStrategyMode, plain, sampleStale, venueShort,
} from './varlighter-form.ts';

const timeOptions = { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
const axisTime = new Intl.DateTimeFormat('zh-CN', timeOptions);
const fullTime = new Intl.DateTimeFormat('zh-CN', { ...timeOptions, month: '2-digit', day: '2-digit', second: '2-digit' });
const REFRESH_MS = 30_000;

const HistoryPlot = memo(function HistoryPlot({ data, minutes }: { data: ReturnType<typeof parsePairHistory>; minutes: number }) {
  const fill = useId().replace(/:/g, '');
  const series = useMemo(() => overviewSeries(data, minutes), [data, minutes]);
  const { min, max, rows, hoverRows, domain, aggregated, last, hasGap } = series;
  if (!last) return <StatePanel kind="empty" title="所选时段暂无样本" detail="可切换到更长的时间范围查看。" />;
  const axis = niceAxis(min, max, 6);
  const layers: PlotLayer[] = [
    { kind: 'area', key: 'mid', lower: axis.domain[0], fill: `url(#${fill})` },
    { kind: 'line', key: 'median', color: 'var(--text-secondary)', width: 1.4, dash: '5 4', active: true },
    { kind: 'line', key: 'mid', color: 'var(--accent)', width: 2, active: true },
  ];
  const stale = sampleStale({ sampleAt: last.time }, data.to);
  return <>
    <div className="vl-history-plot">
      <SvgPlot rows={rows} hoverRows={hoverRows} xDomain={domain} yDomain={axis.domain} yTicks={axis.ticks}
        yTick={value => String(Number(value.toPrecision(6)))} xTick={axisTime.format} height={300}
        layers={layers} margin={{ top: 12, right: 64, bottom: 30 }}
        label={`中间价差与历史基线（基点），北京时间，${hoverRows.length} 个点${hasGap ? '，缺测处断线' : ''}`}
        defs={<linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity=".32" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity=".02" />
        </linearGradient>}
        overlay={({ x, y }) => <circle cx={x(last.time)} cy={y(last.mid)} r="4" stroke="var(--text-primary)" strokeWidth="1.5" fill={stale ? 'var(--off)' : 'var(--accent)'} />}
        tooltip={point => {
          const item = point as typeof hoverRows[number];
          return <div className="vl-tip"><b>{fullTime.format(item.time)}</b>
            <span>{aggregated ? '中间价差均值' : '中间价差'}</span><span>{bps(item.mid, 2)} bp</span>
            <span>历史基线</span><span>{item.median === null ? '—' : bps(item.median, 2) + ' bp'}</span>
          </div>;
        }} />
    </div>
    <div className="vl-history-caption">
      <span className={stale ? 'vl-warn' : undefined}>图表截至 {fullTime.format(last.time)}{stale ? ' · 样本已过期' : ''}</span>
      {hasGap && <span>缺测断线</span>}
      {aggregated && <span>分段取均值，基线取段末</span>}
    </div>
  </>;
});

type ChartProps = { row: StateRow; signalTime: number | null; onExpired: () => void };

export function OverviewChart({ row, signalTime, onExpired }: ChartProps) {
  const [{ minutes }, changeRange] = useListFilters('dex.chart', { minutes: [60, ...OVERVIEW_RANGES.map(r => r.minutes)] });
  const hours = Math.ceil(minutes / 60);
  const history = useLiveResource(historyPath(row.key, hours), {
    intervalMs: REFRESH_MS, timeoutMs: 15_000, onExpired,
    parse: raw => parsePairHistory(raw, row, hours),
  });
  const failure = readFailure(history);
  const chart = useRef<HTMLElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenError, setFullscreenError] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === chart.current);
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  const expand = async () => {
    setFullscreenError(false);
    try {
      if (fullscreen) await document.exitFullscreen();
      else await chart.current?.requestFullscreen();
    } catch { setFullscreenError(true); }
  };
  const stale = sampleStale(row, signalTime);
  const progress = stale ? null : entryProgress(row);
  const note = gateNote(row, signalTime);
  const strategy = pairStrategyMode(row);
  const flagged = row.identity === 'mismatch' || (row.identity === 'review' && !row.eligible);
  const warning = signalTime === null ? '上次读数' : row.sampleAt === null ? '暂无样本' : stale ? '样本已过期'
    : flagged ? IDENTITY_LABELS[row.identity] : row.arb && row.arbReady === false ? '自适应未就绪'
      : !row.baseline ? baselineMissing(row, false) : null;
  return <div className="vl-inspector">
    <section className="panel vl-history" ref={chart} aria-label="配对历史">
      <header className="vl-history-heading">
        <div className="vl-history-pair">
          <h2>{row.symbol}</h2>
          <span>{venueShort(row.a.venue)} ↔ {venueShort(row.b.venue)}</span>
        </div>
        <div className="vl-history-quote"><strong>{bps(row.mid)} <small>bp</small></strong>
          <span className={warning ? 'vl-warn' : undefined}>{warning ?? '中间价差'}</span>
        </div>
        <div className="vl-history-actions">
          <div className="vl-seg" role="group" aria-label="价差时间范围">
            {OVERVIEW_RANGES.map(range => <button type="button" key={range.minutes} aria-pressed={minutes === range.minutes}
              onClick={() => changeRange({ minutes: range.minutes })}>{range.label}</button>)}
          </div>
          {document.fullscreenEnabled && <button type="button" className="vl-expand" aria-label={fullscreen ? '退出全屏' : '全屏查看配对历史'} onClick={() => void expand()}>
            {fullscreen ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
          </button>}
        </div>
      </header>
      <div className="vl-legend"><span><i className="mid" />中间价差</span><span><i className="median" />历史基线</span>
        <span>基点 · 北京时间</span>
      </div>
      {fullscreenError && <p className="vl-note warn" role="status">浏览器未能切换全屏</p>}
      {failure && history.data && <p role="status" className="vl-note warn">历史刷新失败，保留上次结果 · {failure}</p>}
      {history.data ? <HistoryPlot data={history.data} minutes={minutes} />
        : failure ? <StatePanel kind="error" title="读取配对历史失败" detail={failure} />
          : <StatePanel kind="loading" title="读取配对历史…" />}
    </section>
    <section className="panel vl-condition" aria-label="开仓条件">
      <div className="vl-condition-head">
        <h2>开仓条件</h2>
        {progress && !warning ? <><span>{directionShort(progress.direction, row.a.venue)}方向 · {row.estimated ? '估算偏离' : '可成交偏离'} <b>{plain(progress.deviation)} bp</b></span>
          <span>阈值 <b>{plain(progress.entry)} bp</b></span>
          <strong>{progress.reached ? '已到开仓线' : `还差 ${plain(progress.short)} bp`}</strong></>
          : <span className="vl-warn">{warning ?? '数据不足'}</span>}
      </div>
      {progress && !warning && <svg className="vl-threshold" viewBox="0 0 400 10" preserveAspectRatio="none" aria-hidden="true">
        <path d="M0 5H400" stroke="var(--surface-5)" strokeWidth="10" strokeDasharray="6 2" />
        <path d={`M0 5H${400 * progress.ratio}`} stroke={progress.reached ? 'var(--emerald)' : 'var(--accent)'} strokeWidth="10" strokeDasharray="6 2" />
        <path d="M399 0V10" stroke="var(--warning)" strokeWidth="2" />
      </svg>}
      <div className="vl-condition-facts">
        <span>策略 <b>{strategy === 'off' ? '关闭' : strategy === 'adaptive' ? '自适应' : isVarPair(row) ? '仅采集' : '普通'}</b></span>
        <span>持仓 <b>{row.position ? (LIVE_STATE_LABELS[row.position.state ?? 'open'] ?? row.position.state) : '无'}</b></span>
        <span>{row.baseline?.fallback ? '全天基线' : '基线'} <b>{row.baseline ? bps(row.baseline.median) + ' bp' : '—'}</b></span>
        <span>最新样本 <b>{row.sampleAt ? fullTime.format(row.sampleAt) : '—'}</b></span>
      </div>
      {note && !warning && <p title={note.title} className={`vl-note ${note.tone === 'bad' ? 'err' : note.tone}`}>{note.text}</p>}
    </section>
  </div>;
}
