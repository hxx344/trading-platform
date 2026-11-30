// 改编自工作台 modules/crossex/src/PositionCharts.tsx（提交 7745181）：本服务没有 recharts，价差趋势改用 SvgPlot，
// 序列、断线规则（相邻采样超过 5 分钟断开）、文案与说明不变。
// 本服务另加：价差趋势画开仓价差参考线（落在纵轴范围外时不拉伸纵轴，在图题里注明）；收益构成由工作台的环形图
// （只能画两项都不为负的情形）改为带方向的横条，亏损时也画。
import { memo, useCallback, useMemo } from 'react';
import Decimal from './decimal.mjs';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import type { PositionSample } from './position-history.ts';
import { POSITION_HISTORY_GAP_MS } from './position-history.ts';
import { percentage } from './position-view.ts';

const chartTime = (at: number) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const D = Decimal.clone({ precision: 100 });
const LAYERS: PlotLayer[] = [{ kind: 'line', key: 'value', color: 'var(--accent)', width: 2, active: true }];
const MARGIN = { top: 8, right: 54, bottom: 26 };
const formatSpreadTick = (value: number) => `${Number(value.toPrecision(4))}%`;

const SpreadTrend = memo(function SpreadTrend({ samples, entry }: { samples: PositionSample[]; entry?: string | null }) {
  const data = useMemo(() => samples.flatMap((sample, index) => {
    const parsed = sample.spread === null ? null : new D(sample.spread).mul(100).toNumber();
    const point = { time: sample.at, value: parsed !== null && Number.isFinite(parsed) ? parsed : null };
    return index && sample.at - samples[index - 1].at > POSITION_HISTORY_GAP_MS
      ? [{ time: samples[index - 1].at + 1, value: null }, point] : [point];
  }), [samples]);
  const valid = useMemo(() => data.filter((point): point is { time: number; value: number } => point.value !== null), [data]);
  const axis = useMemo(() => valid.length ? niceAxis(Math.min(...valid.map(point => point.value)), Math.max(...valid.map(point => point.value)), 4) : null, [valid]);
  const tooltip = useCallback((row: { time: number }) => {
    const value = (row as unknown as { value: number | null }).value;
    return value === null ? null : <span>{chartTime(row.time)} 价差 {Number(value).toPrecision(4)}%</span>;
  }, []);
  const entryValue = useMemo(() => { try { const parsed = entry == null ? NaN : new D(entry).mul(100).toNumber(); return Number.isFinite(parsed) ? parsed : null; } catch { return null; } }, [entry]);
  const entryShown = entryValue !== null && !!axis && entryValue >= axis.domain[0] && entryValue <= axis.domain[1];
  const references = useMemo(() => entryShown ? [{ y: entryValue!, color: 'var(--text-tertiary)', dash: '4 4' }] : [], [entryShown, entryValue]);
  if (valid.length < 2 || !axis) return <figure className="position-trend"><figcaption>价差趋势 · 最近 24h</figcaption><div className="position-trend-empty">等待至少两个有效采样点<small>仅记录本次页面会话，不补填历史数据</small></div></figure>;
  const first = valid[0], last = valid[valid.length - 1], minutes = Math.floor((last.time - first.time) / 60_000);
  return <figure className="position-trend" aria-label={`本会话价差趋势，${valid.length}个采样点，覆盖${minutes}分钟`}>
    <figcaption><span>价差趋势 · 最近 24h{entryValue !== null && <small className="position-trend-entry">{entryShown ? '虚线为开仓价差 ' : '开仓价差在图外 '}{Number(entryValue.toPrecision(4))}%</small>}</span><span>本会话覆盖 {minutes < 60 ? `${minutes} 分钟` : `${(minutes / 60).toFixed(1)} 小时`}</span></figcaption>
    <div className="position-trend-chart">
      <SvgPlot rows={data} xDomain={[data[0].time, data[data.length - 1].time]} yDomain={axis.domain} yTicks={axis.ticks} yTick={formatSpreadTick} xTick={chartTime}
        layers={LAYERS} references={references} margin={MARGIN} height={125} label={`本会话价差趋势，${valid.length} 个采样点`} tooltip={tooltip}/>
    </div>
    <p className="metrics-note">{chartTime(first.time)} {percentage(new D(first.value).div(100).toString())} → {chartTime(last.time)} {percentage(new D(last.value).div(100).toString())}；超过 5 分钟的采样间隔显示断线。</p>
  </figure>;
});

const signedAmount = (value: InstanceType<typeof D>) => (value.gt(0) ? '+' : '') + value.toFixed();
/** Spread return, funding return and their sum as bars from a shared zero line: right for a gain, left for a loss. */
const Composition = memo(function Composition({ values }: { values: [string, string] }) {
  const [spreadPnl, fundingPnl] = values;
  const rows = useMemo(() => {
    const parts = [{ name: '价差', value: new D(spreadPnl) }, { name: '资金费', value: new D(fundingPnl) }];
    const all = [...parts, { name: '合计', value: parts[0].value.plus(parts[1].value) }];
    const scale = Decimal.max(...all.map(row => row.value.abs()));
    // A non-zero amount keeps a visible sliver, on its own side of the zero line.
    return all.map(row => ({ ...row, width: row.value.isZero() || !scale.gt(0) ? 0 : Math.max(1, row.value.abs().div(scale).mul(46).toNumber()), gain: row.value.gte(0) }));
  }, [spreadPnl, fundingPnl]);
  return <div className="position-composition-chart" role="img" aria-label={`收益构成：${rows.map(row => `${row.name} ${signedAmount(row.value)}`).join('，')}；向右为收益，向左为亏损`}>
    {rows.map(row => <div key={row.name} aria-hidden="true"><span>{row.name}</span><svg viewBox="0 0 100 1" preserveAspectRatio="none" focusable="false">
      <rect className={row.gain ? 'gain' : 'loss'} x={row.gain ? 50 : 50 - row.width} y="0" width={row.width} height="1"/><rect className="zero" x="49.75" y="0" width=".5" height="1"/>
    </svg></div>)}
  </div>;
});

export default memo(function PositionCharts(props: { kind: 'spread'; samples: PositionSample[]; entry?: string | null } | { kind: 'composition'; values: [string, string] }) {
  return props.kind === 'spread' ? <SpreadTrend samples={props.samples} entry={props.entry}/> : <Composition values={props.values}/>;
});
