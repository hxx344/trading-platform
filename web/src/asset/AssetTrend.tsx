// The trend panel of the asset page, after AssetTrend, DailyChanges and CashFlowsPanel in project_aggregation
// modules/asset/app (asset-trend.tsx, daily-changes.tsx, cash-flows-panel.tsx at 0014655). Changes: the curve, the
// monthly figures and the annualized returns come computed from /api/asset/history; the chart is the service's SvgPlot
// instead of recharts; daily changes and cash flows are read from /api/asset/*; the cash flow form is a panel above the
// list and saves through the page's one writer (AssetPage.tsx useWriter).
import { memo, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { TriangleAlert } from 'lucide-react';
import { SvgPlot, createHoverStore, nearestTimeIndex, type HoverStore, type PlotLayer, type PlotScales } from '../svg-plot.tsx';
import { fixedAxis } from '../svg-plot-geometry.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { readFailure } from '../live-resource.ts';
import { MIN_MONTHLY_SPAN_DAYS, formatGain, formatReturnRate, performanceTone } from '../../../src/asset/performance-metrics.ts';
import { DAILY_CHANGE_DAYS } from '../../../src/asset/daily-changes.ts';
import { POSITION_GROUPS, type PositionAnalysis } from '../../../src/asset/daily-positions.ts';
import { businessDay, type CashFlowInput, type CashFlowRecord } from '../../../src/asset/cash-flows.ts';
import { newRequestId } from '../shared/request-ids.ts';
import type { Writer } from './AssetPage.tsx';
import type { AssetCashFlowsView, AssetDailyChangesView, AssetHistoryView, TrendPoint } from '../../../src/asset/views.ts';
import { type DailyBar, CASH_FLOW_PAGE, trendTickFormat, auditLine, dailyItems, dayTick, dailyBarWindow, dailyProfitBars, evidenceStatus, monthlyHint, signed, stepAssetTrendTime, trendPlotPoints, trendStepDays, trendSummary, zhMoney } from './asset-format.ts';
import { StatePanel } from '../StateViews.tsx';

const DAILY_CHANGES_PATH = '/api/asset/daily-changes';
const CASH_FLOWS_PATH = '/api/asset/cash-flows';
/** The daily report compares up to 90 snapshots with their holdings; it may take longer than the other reads. */
const DAILY_TIMEOUT_MS = 20_000;
const READ_TIMEOUT_MS = 10_000;

const DAY_MS = 86_400_000;
const NO_LAYERS: PlotLayer[] = [];
const curve = { monotoneBy: 'withdrawn' };
const noTip = () => null;
const RANGES = [7, 30, 90, 'all'] as const;
export type AssetRange = typeof RANGES[number];

/** Use the server's Beijing day. Include the opening day so seven daily changes have eight endpoints. */
export function selectedTrend(history: AssetHistoryView | null, range: AssetRange): TrendPoint[] {
  if (!history?.imported) return [];
  if (range === 'all') return history.trend;
  const start = Date.parse(history.today + 'T00:00:00+08:00') - range * DAY_MS;
  return history.trend.filter(point => point.time >= start);
}

export function AssetChange({ trend, range }: { trend: TrendPoint[]; range: AssetRange }) {
  const { first, last, change, incomplete } = trendSummary(trend);
  const valid = first && last && first !== last && change !== null;
  const rate = valid && first.adjusted > 0 ? change / first.adjusted : null;
  return <div className="kpi range-change">
    <div className="kpi-label">{range === 'all' ? '全期间' : '近 ' + range + ' 天'}表内变化</div>
    <div className={'kpi-value ' + performanceTone(rate, 100)}>{formatReturnRate(rate)}</div>
    <p className="kpi-sub">{valid ? '$ ' + signed(change) + (rate === null ? ' · 起始资产非正' : '') : incomplete || '需两日完整快照'}</p>
  </div>;
}

// Pin a snapshot, not a screen position. Both plots still use SvgPlot's native pointer and keyboard navigation.
function createTrendCursor() {
  const hover = createHoverStore();
  let pinned: number | null = null, pointer: number | null = null;
  return {
    ...hover,
    set(time: number | null) { pointer = time; if (pinned === null) hover.set(time); },
    toggle() {
      if (pointer === null) return;
      pinned = pinned === pointer ? null : pointer;
      hover.set(pinned);
    },
    release() { pinned = null; },
    dismiss() { pinned = null; hover.set(null); },
  };
}

// Share the exact Beijing day, not a pixel or an index. SvgPlot normally snaps to the
// nearest row, which would highlight an unrelated edge bar or jump over a missing day.
function plotCursor(hover: HoverStore, rows: readonly { time: number }[], daily = false): HoverStore {
  const start = rows[0].time, end = rows.at(-1)!.time;
  return {
    subscribe: hover.subscribe,
    get() {
      const time = hover.get();
      return time !== null && rows[nearestTimeIndex(rows, time)].time === time ? time : null;
    },
    set(time) {
      if (time === null) return hover.set(null);
      if (!daily) return hover.set(rows[nearestTimeIndex(rows, time)].time);
      const day = start + Math.round((time - start) / DAY_MS) * DAY_MS;
      hover.set(Math.min(end, Math.max(start, day)));
    },
  };
}

function usePlotCursor(hover: HoverStore, rows: readonly { time: number }[], daily = false) {
  // SvgPlot clears its selection on a new store. The cursor only uses dates, so a
  // refreshed valuation for the same snapshots must not replace either store.
  const dates = rows.map(row => row.time).join(',');
  return useMemo(() => plotCursor(hover, rows, daily), [hover, dates, daily]);
}

type BarWindow = NonNullable<ReturnType<typeof dailyBarWindow>>;
type TrendData = { trend: readonly TrendPoint[]; bars: readonly DailyBar[]; hover: HoverStore };
function useReading({ trend, bars, hover }: TrendData) {
  const time = useSyncExternalStore(hover.subscribe, hover.get, hover.get);
  const index = time === null ? trend.length - 1 : nearestTimeIndex(trend, time);
  const present = time === null || trend[index].time === time;
  return { point: present ? trend[index] : null, bar: present ? bars[index - 1] : null, time };
}

function dateRange(first: { date: string }, last: { date: string }, short = false) {
  const sameYear = first.date.slice(0, 4) === last.date.slice(0, 4);
  const start = first.date.slice(short && sameYear ? 5 : 0);
  return (first.date === last.date ? start : start + ' – ' + last.date.slice(sameYear ? 5 : 0)).replaceAll('-', '/');
}

function TrendReadout(data: TrendData) {
  const { point, time } = useReading(data);
  const first = data.trend[0], last = data.trend.at(-1)!;
  const step = trendStepDays((last.time - first.time) / DAY_MS);
  const date = time === null ? dateRange(first, last) : (point?.date ?? businessDay(time)).replaceAll('-', '/');
  const quality = !point ? '无快照' : point.missingValues ? '部分估值' : point.partial ? '含旧值' : '';
  return <div className="trend-summary" aria-live="polite" aria-atomic="true">
    <div className="trend-amounts">
      <div><span><i className="adjusted-line" />表内总额</span><strong>{zhMoney(point?.adjusted ?? null)}</strong></div>
      <div><span><i className="held-line" />实际持有</span><strong>{zhMoney(point?.held ?? null)}</strong></div>
      <div><span>累计出金</span><strong>{zhMoney(point?.withdrawn ?? null)}</strong></div>
    </div>
    <div className="trend-meta">
      <span>{date}{quality && <b className="trend-quality"> {quality}</b>}</span>
      {point?.difference ? <span className="trend-quality">原表合计差异 $ {zhMoney(point.difference)}</span>
        : <span>北京时间 · {step > 1 ? `每 ${step} 天取样` : '逐日取样'}</span>}
    </div>
  </div>;
}

function DailyCaption({ period, ...data }: TrendData & { period: BarWindow | null }) {
  const { point, bar, time } = useReading(data);
  const current = time === null && period ? period.last : bar;
  const detail = !point ? '无快照' : !current ? '起始快照' : current.change === null ? '估值缺失，未计算变化'
    : current.gapDays > 1 ? `较 ${current.gapDays} 天前 ${signed(current.change)}` : dayTick(current.time);
  return <div className="daily-caption">
    <span>每日变化 <b className={performanceTone(current?.bar ?? null)}>{formatGain(current?.bar ?? null)}</b> <small>{detail}</small></span>
    {period && <span className="daily-range">{dateRange(period.first, period.last, true)}</span>}
  </div>;
}

// Both axes label the same day at their own scale. Columns have half a day of padding at either end.
function TrendDates({ hover, start, end, x, bottom, daily = false }: {
  hover: HoverStore; start: number; end: number; x: PlotScales['x']; bottom: number; daily?: boolean;
}) {
  const selected = useSyncExternalStore(hover.subscribe, hover.get, hover.get);
  const inspecting = selected !== null && selected >= start && selected <= end;
  const days = Math.round((end - start) / DAY_MS), width = x(end + (daily ? DAY_MS / 2 : 0));
  const intervals = Math.min(days, 8, Math.max(1, Math.floor(width / 80)));
  const center = inspecting && days ? Math.max(26, Math.min(width - 26, x(selected))) : x(start);
  return <g aria-hidden="true" pointerEvents="none" transform={`translate(0 ${bottom + 18})`}>
    {Array.from({ length: intervals + 1 }, (_, i) => {
      const time = start + Math.round(i * days / Math.max(1, intervals)) * DAY_MS;
      const anchor = !days || (daily && x(start) > 22) ? 'middle' : !i ? 'start' : i === intervals ? 'end' : 'middle';
      if (inspecting && Math.abs(x(time) - center) < (anchor === 'middle' ? 50 : 68)) return null;
      return <text key={time} className="svg-plot-tick" x={x(time)} y={4} textAnchor={anchor}>{dayTick(time)}</text>;
    })}
    {inspecting ? <g transform={`translate(${center} 0)`}>
      <rect x={-26} y={-11} width={52} height={22} rx={5} fill="var(--surface-5)" />
      <text y={4} textAnchor="middle" fill="var(--foreground)" fontSize={12}>{dayTick(selected)}</text>
    </g> : null}
  </g>;
}

function trendAxis(axis: ReturnType<typeof fixedAxis>, signedTicks = false) {
  const format = trendTickFormat(axis.ticks);
  const label = (tick: number) => (signedTicks && tick > 0 ? '+' : '') + format(tick);
  const right = Math.max(56, ...axis.ticks.map(tick => 18 + label(tick).length * 7));
  return { ...axis, label, right };
}

const barColor = (value: number) => value === 0 ? 'var(--text-secondary)' : value > 0 ? 'var(--positive)' : 'var(--destructive)';

function DailyColumns({ period, hover, axis, x, y, pattern }: PlotScales & {
  period: BarWindow; hover: HoverStore; axis: ReturnType<typeof trendAxis>; pattern: string;
}) {
  const { first, last, rows, high, low, gaps } = period;
  const time = useSyncExternalStore(hover.subscribe, hover.get, hover.get);
  const active = time !== null && time >= first.time && time <= last.time;
  const selected = active ? rows[nearestTimeIndex(rows, time)] : null;
  const absent = active && selected?.time !== time;
  const pitch = x(first.time + DAY_MS) - x(first.time);
  const width = Math.min(28, pitch * (pitch > 30 ? .56 : .72));
  const right = x(last.time + DAY_MS / 2), top = y(axis.domain[1]), bottom = y(axis.domain[0]), zero = y(0);

  function annotation(day: number, value: number | null) {
    const label = value === null ? absent ? '无快照' : '不可比' : formatGain(value, active || !Number.isInteger(value) ? 2 : 0);
    const half = Math.max(30, label.length * 3.9 + 8);
    if (half * 2 > right) return null; // The full value is also available in the caption.
    const cx = Math.max(half, Math.min(right - half, x(day)));
    const cy = value === null ? top + 16 : y(value) + (value < 0 ? 14 : -14);
    return <g transform={`translate(${cx} ${cy})`}>
      {active && <rect x={-half} width={half * 2} y={-11} height={22} rx={5} fill="var(--surface-3)" />}
      <text textAnchor="middle" y={4} fontSize={12} fontWeight={600} fill={value === null ? 'var(--text-secondary)' : barColor(value)}>{label}</text>
    </g>;
  }

  return <g aria-hidden="true" pointerEvents="none">
    {gaps.map(gap => <rect key={gap.from} x={x(gap.from - DAY_MS / 2)} width={x(gap.to) - x(gap.from)} y={top} height={bottom - top} fill={`url(#${pattern})`} />)}
    <line x1={0} x2={right} y1={zero} y2={zero} stroke="var(--surface-6)" />
    <g className="daily-columns">
      {rows.map(({ time: day, bar }) => {
        if (bar === null) return null;
        const height = bar === 0 ? 2 : Math.max(1, Math.abs(y(bar) - zero));
        return <rect key={day} x={x(day) - width / 2} width={width} y={bar === 0 ? zero - 1 : bar > 0 ? zero - height : zero}
          height={height} rx={Math.min(3, width / 4, height / 3)} fill={barColor(bar)} opacity={active && time !== day ? .5 : 1} />;
      })}
    </g>
    {absent && <line x1={x(time)} x2={x(time)} y1={top} y2={bottom} stroke="var(--text-tertiary)" strokeDasharray="3 3" />}
    {active ? annotation(time, absent ? null : selected!.bar) : <>
      {high.bar! > 0 && annotation(high.time, high.bar)}
      {low.bar! < 0 && annotation(low.time, low.bar)}
    </>}
    <TrendDates hover={hover} start={first.time} end={last.time} x={x} bottom={bottom} daily />
  </g>;
}

const DailyBars = memo(function DailyBars({ period, hover, axis, right }: {
  period: BarWindow; hover: HoverStore; axis: ReturnType<typeof trendAxis>; right: number;
}) {
  const { first, last, rows, missing } = period;
  const cursor = usePlotCursor(hover, rows, true);
  const pattern = useId().replace(/:/g, '');
  return <>
    <div className="chart daily-bars">
      <SvgPlot rows={rows} xDomain={[first.time - DAY_MS / 2, last.time + DAY_MS / 2]} yDomain={axis.domain}
        yTicks={axis.ticks} yTick={axis.label} xTick={null} layers={NO_LAYERS} margin={{ top: 10, right, bottom: 32 }} height={220}
        hover={cursor} label={`每日变化柱形图，${dateRange(first, last)}。仅比较相邻两天且估值完整的快照，绿色表示增加，红色表示减少，斜纹表示无法计算。`}
        defs={<pattern id={pattern} patternUnits="userSpaceOnUse" width={6} height={6}>
          <path d="M-1 1L1 -1M0 6L6 0M5 7L7 5" stroke="var(--surface-6)" />
        </pattern>}
        overlay={scales => <DailyColumns {...scales} period={period} hover={hover} axis={axis} pattern={pattern} />}
        tooltip={noTip} />
    </div>
    <div className="daily-legend">
      <span>增加</span><span>减少</span>{missing > 0 && <span>{missing} 天无法计算</span>}
      <span>已加回出金，未剔除入金</span>
    </div>
  </>;
});

function TrendPlots({ trend }: { trend: TrendPoint[] }) {
  const first = trend[0], last = trend.at(-1)!;
  const [hover] = useState(createTrendCursor);
  const plots = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!plots.current?.contains(event.target as Node)) hover.dismiss();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [hover]);
  const bars = useMemo(() => dailyProfitBars(trend), [trend]);
  const period = useMemo(() => dailyBarWindow(bars), [bars]);
  const cursor = usePlotCursor(hover, trend);
  const barAxis = useMemo(() => {
    const min = Math.min(0, period?.low.bar ?? 0), max = Math.max(0, period?.high.bar ?? 0);
    const pad = (max - min) * .16;
    return trendAxis(fixedAxis(min - pad, max + pad, 7), true);
  }, [period]);
  const plotted = useMemo(() => trendPlotPoints(trend), [trend]);
  const axis = useMemo(() => {
    // Include unsampled points so the inspection markers always fit the vertical scale.
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < trend.length; i++) {
      const point = trend[i]!;
      if (Number.isFinite(point.adjusted)) {
        if (point.adjusted < min) min = point.adjusted;
        if (point.adjusted > max) max = point.adjusted;
      }
      if (Number.isFinite(point.held)) {
        if (point.held < min) min = point.held;
        if (point.held > max) max = point.held;
      }
    }
    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      min = 0;
      max = 1;
    }
    const span = max - min;
    return trendAxis(fixedAxis(min - span * .1, max + span * .07, 7));
  }, [trend]);
  const right = Math.max(axis.right, barAxis.right);
  const fillId = useId().replace(/:/g, '');
  const layers = useMemo<PlotLayer[]>(() => [
    { kind: 'area', curve, key: 'adjusted', lower: axis.domain[0], fill: `url(#${fillId})` },
    { kind: 'line', curve, key: 'adjusted', color: 'var(--trend-total)', width: 2.7, active: true },
    { kind: 'line', curve, key: 'held', color: 'var(--trend-held)', width: 1.8, dash: '6 5', active: true },
  ], [axis.domain, fillId]);
  const fillDef = <linearGradient id={fillId} x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stopColor="var(--trend-total)" stopOpacity={0.19} />
    <stop offset="53%" stopColor="var(--trend-total)" stopOpacity={0.085} />
    <stop offset="100%" stopColor="var(--trend-total)" stopOpacity={0} />
  </linearGradient>;
  return <div className="trend-plots" ref={plots}
    onPointerDown={event => { if (event.button === 0 && (event.target as Element).closest('.svg-plot-surface')) hover.toggle(); else hover.dismiss(); }}
    onKeyDownCapture={event => {
      hover.release();
      const time = hover.get();
      if (time === null || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      // A click on a hatched day without a snapshot (or half-day bar padding) has no native SvgPlot row to step from.
      const nextTime = stepAssetTrendTime(trend, time, event.key);
      if (nextTime === null) return;
      event.preventDefault();
      event.stopPropagation();
      hover.set(nextTime);
    }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) hover.dismiss(); }}>
    <TrendReadout trend={trend} bars={bars} hover={hover} />
    <div className="chart">
      <SvgPlot rows={plotted} hoverRows={trend} xDomain={[first.time, last.time]} yDomain={axis.domain} yTicks={axis.ticks} yTick={axis.label} xTick={null} layers={layers} defs={fillDef}
        margin={{ top: 14, right, bottom: 32 }} height={300} hover={cursor} label="资产变化折线图，实线为表内总额，虚线为实际持有。点击固定或取消选中，左右方向键切换快照。"
        overlay={({ x, y }) => <>
          <TrendDates hover={hover} start={first.time} end={last.time} x={x} bottom={y(axis.domain[0])} />
          {period && (period.first.time > first.time + DAY_MS || period.last.time < last.time) &&
            <g aria-hidden="true" pointerEvents="none" transform={`translate(0 ${y(axis.domain[0])})`}>
              <line x1={0} x2={x(last.time)} stroke="var(--border)" strokeWidth={2} />
              <line x1={x(period.first.time)} x2={x(period.last.time)} stroke="var(--trend-total)" strokeWidth={3} strokeLinecap="round" />
            </g>}
          {plotted.at(-1) === last ? <g pointerEvents="none">
            <circle cx={x(last.time)} cy={y(last.adjusted)} r={9} fill="var(--trend-total)" fillOpacity={0.16} />
            <circle cx={x(last.time)} cy={y(last.held)} r={4} fill="var(--card)" stroke="var(--trend-held)" strokeWidth={1.8} />
            <circle cx={x(last.time)} cy={y(last.adjusted)} r={4.5} fill="var(--trend-total)" stroke="var(--card)" strokeWidth={1.5} />
          </g> : null}
        </>}
        tooltip={noTip} />
    </div>
    {trend.length >= 2 && <>
      <DailyCaption trend={trend} bars={bars} hover={hover} period={period} />
      {period ? <DailyBars period={period} hover={hover} axis={barAxis} right={right} />
        : <p className="help daily-bars-empty">没有相邻两天且估值完整的快照，暂无每日变化。</p>}
    </>}
  </div>;
}

export const AssetTrend = memo(function AssetTrend({ trend, range, onRange, onHistory }: { trend: TrendPoint[]; range: AssetRange; onRange: (range: AssetRange) => void; onHistory: () => void }) {
  const { first, last } = trendSummary(trend);
  const partial = trend.some(point => point.missingValues || point.partial);
  return <section className="panel trend-panel asset-trend" aria-label="资产走势">
    <div className="trend-heading"><h2>资产走势</h2><span>USD</span>
      <div className="trend-range" role="group" aria-label="走势区间">{RANGES.map(days => <button type="button" key={days} aria-pressed={range === days} onClick={() => onRange(days)}>{days === 'all' ? '全部' : days + '天'}</button>)}</div>
    </div>
    {first && last ? <TrendPlots key={range + '/' + first.time + '/' + last.time} trend={trend} />
      : <StatePanel kind="empty" title="该区间没有快照" detail={range === 'all' ? '账本暂无已保存的资产快照。' : '切换到更长的区间查看历史。'} />}
    <div className="chart-note">
      <div>{partial ? <span className="trend-warning"><TriangleAlert size={14} aria-hidden="true" />部分记录含旧值或估值缺失，仅计入已知金额。</span> : null}
        表内总额 = 实际持有资产 + 累计出金。仅连接已有记录，首末估值缺失时不计算区间变化。</div>
      <button type="button" className="text-button" onClick={onHistory}>查看记录</button>
    </div>
  </section>;
});

/** Monthly metrics, annualization and the daily report always use their original full-history scopes. */
export function AssetPerformance({ history, version, writer, onExpired }: { history: AssetHistoryView; version: string; writer: Writer; onExpired: () => void }) {
  const { trend, monthly, annualized, today } = history;
  const { first, last, incomplete } = trendSummary(trend);
  const month = annualized?.monthlyPeriod ?? null;
  if (trend.length < 2) return null;
  return <section className="panel trend-panel">
    <div className="panel-h"><h2>资产变化指标</h2><span className="panel-h-right">全历史</span></div>
    {trend.length >= 2 && annualized ? <section className="performance-metrics" aria-label="资产变化指标">
      <div className="performance-annualized">
        <div className="performance-card">
          <span className="performance-label">当月资产变化年化 <small>{annualized.referenceMonth}</small></span>
          <strong className={performanceTone(annualized.monthlyAnnualized, 100)}>{formatReturnRate(annualized.monthlyAnnualized)}</strong>
          <p>{monthlyHint(month)}</p>
        </div>
        <div className="performance-card">
          <span className="performance-label">全期间资产变化年化</span>
          <strong className={performanceTone(annualized.overallAnnualized, 100)}>{formatReturnRate(annualized.overallAnnualized)}</strong>
          <p>{first?.date} — {last?.date} · {annualized.daysSpan} 天{annualized.overallAnnualized === null ? '；' + (incomplete ? incomplete + '，不计算变化' : '首末快照估值须完整，起始调整后资产须大于 0，变化率需为有效数值') : null}</p>
        </div>
      </div>
      <p className="performance-note">仅加回已登记出金，入金未剔除；资产变化不等于投资收益。</p>
      <details className="performance-monthly">
        <summary>每月表现 <span>（{monthly.length} 个月）</span>与计算口径</summary>
        <div className="performance-monthly-body">
          <div className="performance-heading"><h3>资产变化指标</h3><span>全历史 · 单利年化</span></div>
          <p className="performance-note">基于调整后资产，入金未剔除。当月首末快照间隔至少 {MIN_MONTHLY_SPAN_DAYS} 天才计算当月资产变化年化；按实际相隔天数及各年 365 / 366 天折算，不计复利。</p>
          <div className="performance-table-scroll" role="region" aria-label="每月表现明细，可横向滚动" tabIndex={0}>
            <table className="performance-table">
              <caption>各月按月内首末已有快照计算，不补齐缺失日期。金额单位：USD。</caption>
              <thead><tr><th scope="col">月份 / 快照区间</th><th scope="col">变化金额</th><th scope="col">变化率</th><th scope="col">期末调整后资产</th></tr></thead>
              <tbody>{monthly.map(period => <tr key={period.month}>
                <th scope="row">{period.month}{period.month === today.slice(0, 7) ? <span className="performance-month-state">进行中</span> : null}
                  <small>{period.startDate.slice(5)} — {period.endDate.slice(5)} · {period.snapshotCount} 日快照</small>
                  {period.snapshotCount < 2 ? <small>仅一个日期，无法计算变化</small> : null}
                  {period.snapshotCount >= 2 && period.gain === null ? <small>首末快照估值不完整或超出计算范围</small> : null}
                  {period.snapshotCount >= 2 && period.startValue <= 0 ? <small>起始资产不大于 0，变化率不可用</small> : null}
                </th>
                <td className={performanceTone(period.gain)}>{period.gain === null ? '—' : '$ ' + formatGain(period.gain)}</td>
                <td className={performanceTone(period.returnRate, 100)}>{formatReturnRate(period.returnRate)}</td>
                <td>$ {zhMoney(period.endValue)}</td>
              </tr>)}</tbody>
            </table>
          </div>
        </div>
      </details>
    </section> : null}
    <DailyChanges version={version} writer={writer} onExpired={onExpired} />
  </section>;
}

function Holdings({ positions }: { positions: PositionAnalysis | null }) {
  const note = !positions?.recorded ? '这份快照缺少持仓数据' : !positions.compared ? '上一份快照缺少持仓数据'
    : positions.groups.every(group => group.change === null) ? '两份快照间缺少可比持仓数据' : null;
  return <>
    <ul className="daily-combos" aria-label="持仓影响（USD）">{POSITION_GROUPS.map(({ id, label }) => {
      const group = positions?.groups.find(item => item.id === id), change = group?.change ?? null;
      return <li key={id}><span>{label}</span><b className={change === null ? undefined : performanceTone(change)}>{formatGain(change)}</b>
        {change !== null && !group?.complete ? <small className="daily-partial">部分</small> : null}
      </li>;
    })}</ul>
    {note ? <p className="daily-combos-note">{note}</p> : null}
  </>;
}

/** Read only while expanded; read again when the ledger changes (a new import or a write here), at once while open or on the next opening. */
function DailyChanges({ version, writer, onExpired }: { version: string; writer: Writer; onExpired: () => void }) {
  const [open, setOpen] = useState(false), [expanded, setExpanded] = useState<string | null>(null);
  const { data, error, status, refresh } = useLiveResource<AssetDailyChangesView>(DAILY_CHANGES_PATH, { intervalMs: null, timeoutMs: DAILY_TIMEOUT_MS, enabled: open, onExpired });
  const seen = useRef(version);
  // A change while closed is read when the report opens again.
  useEffect(() => { if (!open || seen.current === version) return; seen.current = version; void refresh(); }, [version, open, refresh]);
  const loading = open && status === 'loading';
  const report = data?.generation === writer.generation ? data : null;
  const failure = readFailure({ error, status }) ?? (data && !report ? '账本已变更，请刷新资产。' : null);
  const days = report?.days ?? [];
  return <details className="performance-monthly daily-changes" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>每日波动 <span>（近 {DAILY_CHANGE_DAYS} 天{report ? ' · ' + days.length + ' 日' : ''}）</span>与来源</summary>
    <div className="performance-monthly-body">
      {open ? <CashFlows version={version} writer={writer} onExpired={onExpired} /> : null}
      <p className="performance-note">逐日对比上一份已有快照，缺失日期不补造。来源为各资产行估值变化，展开可看交易所按账户、币种的分项；出金单列并加回，与“剔除出金影响”口径一致。入金未剔除，资产变化不等于投资收益。</p>
      <p className="performance-note">持仓影响按合约分组，以 USD 显示。币安期权仅计快照之间的浮盈亏变化，Hyperliquid 覆盖 xyz 和 io。其他已核实的盈亏、手续费和资金费按可比记录计入。“部分”表示只统计了能核对的金额，“—”表示缺少可比数据。</p>
      {open && failure ? <p className="error-text" role="alert">{failure}{report ? '，当前显示上次读取结果' : null} <button type="button" className="text-button" disabled={loading || status === 'offline'} onClick={() => void refresh()}>{loading ? '正在重试' : '重试'}</button></p> : null}
      {!report ? (loading && !failure ? <p className="help" role="status">读取每日波动…</p> : null)
        : !days.length ? <p className="help">近 {DAILY_CHANGE_DAYS} 天不足两份快照，暂无逐日变化。</p>
        : <ol className="daily-change-list" aria-label="每日波动明细，按日期从新到旧" aria-busy={loading}>{days.map(day => {
          const all = dailyItems(day), isOpen = expanded === day.date, shown = isOpen ? all : all.slice(0, 3);
          const extra = all.some(item => item.sub.length);
          const rate = !day.partial && day.previousAdjusted > 0 ? day.change / day.previousAdjusted : null;
          return <li key={day.date}>
            <div className="daily-change-head">
              <span><strong>{day.date.slice(5)}</strong>{day.partial ? <small className="daily-partial" title="快照含旧值或缺失估值，仅比较已知金额">部分数据</small> : null}<small>较 {day.previousDate.slice(5)}{day.gapDays > 1 ? ' · 间隔 ' + day.gapDays + ' 天' : null}</small></span>
              <span className={performanceTone(day.change)}>$ {formatGain(day.change)}<small>{formatReturnRate(rate)}</small></span>
            </div>
            <Holdings positions={day.positions} />
            {day.attribution ? <details><summary>资金流与未解释差额</summary>
              <p>已标注净外部资金流：{formatGain(day.attribution.cashFlows.knownNetUsd)} USD · 已知持仓贡献：{formatGain(day.attribution.knownPositionChange)} USD · 出金加回：{formatGain(day.withdrawnChange)} USD · 未解释差额：{formatGain(day.attribution.unexplained)} USD</p>
              <p className="performance-note">{day.attribution.note}</p>
              <p>待配对 {day.attribution.cashFlows.pending} 条 · 缺汇率 {day.attribution.cashFlows.missingRate} 条。{day.attribution.cashFlows.note}</p>
              <ul>{day.attribution.cashFlows.rows.map(row => <li key={row.id}>{row.date} · {row.account} · {row.amount} {row.currency} · {row.reference} · v{row.revision}{row.note ? ` · ${row.note}` : ''}</li>)}</ul>
            </details> : null}
            {all.length ? <ul className={isOpen ? 'daily-sources expanded' : 'daily-sources'}>{shown.map(item => <li key={item.key}>
              <span className="daily-source-label">{item.label}</span>
              {isOpen ? <small>{item.detail}</small> : null}
              <b className={performanceTone(item.change)}>{formatGain(item.change)}</b>
              {isOpen && item.sub.length ? <ul className="daily-sources expanded daily-details">{item.sub.map(line => <li key={line.key}>
                <span className="daily-source-label">{line.label}</span><small>{line.detail}</small><b className={performanceTone(line.change)}>{formatGain(line.change)}</b>
              </li>)}</ul> : null}
            </li>)}</ul> : <p className="daily-sources">{day.partial ? '已知来源无变化，部分数据无法比较' : '各来源无变化'}</p>}
            {all.length > 3 || extra ? <button type="button" className="text-button" aria-expanded={isOpen} onClick={() => setExpanded(isOpen ? null : day.date)}>{isOpen ? '收起' : extra ? '展开明细' : '全部 ' + all.length + ' 项'}</button> : null}
          </li>;
        })}</ol>}
    </div>
  </details>;
}

function AuditTrail({ id, audit }: { id: string; audit: readonly CashFlowRecord[] }) {
  return <details><summary>完整审计历史</summary><ul>{audit.filter(item => item.id === id).map(item => <li key={item.revision}>{auditLine(item)}</li>)}</ul></details>;
}

/** The workbench's 净资金流标注 (cash-flows-panel.tsx at 0014655): the audit, newest business day first, 20 a page. */
function CashFlows({ version, writer, onExpired }: { version: string; writer: Writer; onExpired: () => void }) {
  const { data: result, error, status, refresh, commit } = useLiveResource<AssetCashFlowsView>(CASH_FLOWS_PATH, { intervalMs: null, timeoutMs: READ_TIMEOUT_MS, onExpired });
  const data = result?.generation === writer.generation ? result : null;
  const failure = readFailure({ error, status }) ?? (result && !data ? '账本已变更，请刷新资产。' : null);
  const [page, setPage] = useState(0), [draft, setDraft] = useState<CashFlowInput | null>(null);
  const seen = useRef(version);
  useEffect(() => { if (seen.current === version) return; seen.current = version; void refresh(); }, [version, refresh]);
  const rows = data?.evidence ?? [], audit = data?.audit ?? [], voided = data?.voided ?? [];
  const lastPage = Math.max(0, Math.ceil(rows.length / CASH_FLOW_PAGE) - 1), current = Math.min(page, lastPage);
  const edit = (value: Partial<CashFlowInput>) => setDraft(previous => previous ? { ...previous, ...value } : previous);
  const open = (next: CashFlowInput) => { writer.clear(); setDraft(next); };
  const save = () => { if (draft && data) void writer.run<AssetCashFlowsView>(CASH_FLOWS_PATH, draft, result => { if (result && 'audit' in result) commit(result); setDraft(null); }); };
  return <section className="cash-flows" aria-label="净资金流标注">
    <h4>净资金流标注</h4><p className="performance-note">账户用稳定、可辨认的标识；日期按北京时间。正数为流入、负数为流出。仅标注已有凭证，不会转账或修改余额。内部转账使用相同配对编号，单侧、重复候选或跨日保持待配对。旧出金登记独立保留。</p>
    {failure ? <p role="alert" className="error-text">{failure}{data ? '，当前显示上次读取结果' : null} <button type="button" className="text-button" disabled={status === 'loading' || status === 'offline'} onClick={() => void refresh()}>{status === 'loading' ? '正在重试' : '重新读取'}</button></p> : null}
    {!draft ? <p><button type="button" className="button" disabled={writer.busy || !data} onClick={() => open({ id: newRequestId(), revision: 0, date: businessDay(Date.now()), account: '', currency: 'USD', amount: '', kind: 'external', transferId: null, usdRate: null, rateAt: null, reference: '', reason: '', void: false })}>登记资金流</button></p> : null}
    {draft && data ? <div className="panel edit-panel" role="group" aria-label={draft.revision > 0 ? '修改资金流标注' : '登记资金流'}>
      <form className="form-grid" onSubmit={event => { event.preventDefault(); save(); }}>
        <label>业务日期<input type="date" required max={businessDay(Date.now())} value={draft.date} onChange={event => edit({ date: event.target.value })} /></label>
        <label>账户标识<input maxLength={80} required value={draft.account} onChange={event => edit({ account: event.target.value })} /></label>
        <label>币种<input maxLength={20} required value={draft.currency} onChange={event => edit({ currency: event.target.value.toUpperCase(), usdRate: null, rateAt: null })} /></label>
        <label>原币金额（流出为负）<input inputMode="decimal" maxLength={35} required value={draft.amount} onChange={event => edit({ amount: event.target.value })} /></label>
        <label>类型<select value={draft.kind} onChange={event => edit({ kind: event.target.value as CashFlowInput['kind'], transferId: event.target.value === 'internal' ? '' : null })}><option value="external">外部入出金</option><option value="internal">内部转账</option></select></label>
        {draft.kind === 'internal' ? <label>内部转账配对编号<input required maxLength={80} value={draft.transferId ?? ''} onChange={event => edit({ transferId: event.target.value })} /></label> : null}
        {draft.currency !== 'USD' ? <><label>每单位币种折 USD（未知留空）<input inputMode="decimal" value={draft.usdRate ?? ''} onChange={event => edit({ usdRate: event.target.value || null, rateAt: event.target.value ? draft.rateAt ?? new Date().toISOString() : null })} /></label>
          <label>汇率证据时间（ISO，含时区）<input value={draft.rateAt ?? ''} onChange={event => edit({ rateAt: event.target.value || null })} /></label></> : null}
        <label>原始凭证引用<input required maxLength={200} value={draft.reference} onChange={event => edit({ reference: event.target.value })} /></label>
        <label>登记或修改原因<input required maxLength={200} value={draft.reason} onChange={event => edit({ reason: event.target.value })} /></label>
        {draft.revision > 0 ? <label className="checkbox-label"><input type="checkbox" checked={draft.void} onChange={event => edit({ void: event.target.checked })} />作废本条（保留历史）</label> : null}
        {writer.errorOf(CASH_FLOWS_PATH) ? <p className="error-text" role="alert">{writer.errorOf(CASH_FLOWS_PATH)}</p> : null}
        <div className="form-actions"><button type="button" className="button" disabled={writer.busy} onClick={() => setDraft(null)}>取消</button><button className="button primary" disabled={writer.busy}>{writer.busy ? '保存中…' : '保存标注'}</button></div>
      </form>
    </div> : null}
    {!data && !failure ? <p className="help" role="status">读取资金流标注…</p> : null}
    {data && !rows.length ? <p className="help">还没有资金流标注。</p> : null}
    <ol start={current * CASH_FLOW_PAGE + 1}>{rows.slice(current * CASH_FLOW_PAGE, (current + 1) * CASH_FLOW_PAGE).map(row => <li key={row.id}>
      {row.date} · {row.account} · {row.amount} {row.currency} · {evidenceStatus(row)} · {row.reference}
      {row.note ? <p>{row.note}</p> : null}
      <button type="button" className="text-button" disabled={writer.busy} onClick={() => { const { status: _status, usdValue: _usd, note: _note, recordedAt: _at, ...input } = row; open({ ...input, reason: '' }); }}>修改/作废</button>
      <AuditTrail id={row.id} audit={audit} />
    </li>)}</ol>
    {lastPage ? <p className="cash-flow-pages"><button type="button" className="text-button" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button> {current + 1}/{lastPage + 1} <button type="button" className="text-button" disabled={current === lastPage} onClick={() => setPage(current + 1)}>下一页</button></p> : null}
    {voided.length ? <details><summary>作废审计记录</summary><ul>{voided.map(row => <li key={row.id}>{row.id} v{row.revision} · {row.recordedAt} · {row.account} {row.amount} {row.currency} · {row.reason}<AuditTrail id={row.id} audit={audit} /></li>)}</ul></details> : null}
  </section>;
}
