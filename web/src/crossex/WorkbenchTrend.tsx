import { useId, useMemo } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import { createHoverStore, SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import type { SpreadPoint } from './spread-series.ts';
import { formatDecimal } from './crossex-form.ts';

const clock = (t: number) => new Date(t).toTimeString().slice(0, 8);
const windows = [[15, '15分'], [60, '1小时'], [240, '4小时'], [1440, '1天']] as const;
const prices: PlotLayer[] = [
  { kind: 'line', key: 'ask', width: 2, color: 'var(--up)', active: true },
  { kind: 'line', key: 'bid', width: 2, color: 'var(--down)', active: true },
];

function axis(values: number[]) {
  return niceAxis(Math.min(...values), Math.max(...values), 4);
}

function priceTick(value: number) {
  const text = String(value);
  return text.length <= 11 ? text : value.toPrecision(6);
}

function Marker({ x, y, color, text, offset = 0 }: {
  x: number; y: number; color: string; text?: string; offset?: number;
}) {
  return <g transform={'translate(' + x + ',' + y + ')'}>
    <circle r={4} fill={color} /><circle r={2} fill="var(--surface-1)" />
    {text && text.length <= 11 && <g transform={'translate(6,' + offset + ')'}>
      <rect y={-9} rx={4} width={text.length * 7 + 12} height={18} fill={color} />
      <text x={6} y={4} fill="var(--surface-0)">{text}</text>
    </g>}
  </g>;
}

export function WorkbenchTrend({ rows, longRows, latest, stopped, now, label, unit, long, short }: {
  rows: SpreadPoint[]; longRows: SpreadPoint[]; latest?: SpreadPoint; stopped: boolean; now: number;
  label: string; unit: string; long: string; short: string;
}) {
  const [{ minutes }, change] = useListFilters('crossex.workbench.trend', { minutes: [60, 15, 240, 1440] });
  const hover = useMemo(createHoverStore, []);
  const fill = useId();
  const since = Math.floor(now / 1000) * 1000 - minutes * 60_000;
  const series = useMemo(() => {
    const points = minutes === 15 ? [...rows] : longRows.filter(p => p.time > since);
    // 同秒的最新报价也更新图例和线尾，历史仍保留每格首个采样。
    const tail = points.at(-1);
    if (latest && latest.time > since && (!tail || latest.time >= tail.time)) {
      if (tail?.time === latest.time && tail.open != null) points.pop();
      points.push(latest);
    }
    return points.map(p => p.open == null ? p : { ...p, ask: Number(p.first), bid: Number(p.second) });
  }, [minutes, rows, longRows, since, latest]);
  const valid = series.filter(p => p.open != null);
  const last = valid.at(-1);
  const quotes = axis(valid.flatMap(p => [Number(p.first), Number(p.second)]));
  const spread = axis(valid.map(p => p.open!));
  // 右轴给实时标签留出空间，避免与同高的刻度重叠。
  function tickText(range: [number, number], values: (number | undefined)[]) {
    return (tick: number) => values.some(n => n != null && Math.abs(n - tick) < (range[1] - range[0]) * .21)
      ? '' : priceTick(tick);
  }
  const end = last?.time ?? now;
  const start = Math.min(series[0]?.time ?? end, end - 15000);
  const current = stopped ? undefined : last;
  const right = 20 + 7 * Math.max(7, ...[last?.first, last?.second, ...quotes.ticks.map(priceTick)].map(s => Math.min(11, s?.length ?? 0)));
  const shared = {
    rows: series, hover, resetKey: String(minutes), xDomain: [start, end] as [number, number], height: 130,
    underlay: (_: unknown, rect: { width: number; height: number; y: number }) => [1, 2, 3, 4].map(i =>
      <line key={i} x1={i * rect.width / 4} x2={i * rect.width / 4} y1={rect.y} y2={rect.y + rect.height}
        stroke="var(--border)" strokeDasharray="2 2" />),
  };
  const incomplete = end - start < minutes * 60_000 - 15_000;
  return <section className="cxw-chart" aria-label="价格与价差">
    <div className="cxw-line">
      <h3>价格与价差</h3>
      <div className="cxw-tabs" role="group" aria-label="价格与价差时间范围">
        {windows.map(([value, text]) => <button key={value} aria-pressed={value === minutes} type="button"
          onClick={() => change({ minutes: value })}>{text}</button>)}
      </div>
    </div>
    <div className="cxw-legend">
      <span><em>{long} 卖一</em> <b className="cx-up">{current?.first ?? '—'}</b> {unit}</span>
      <span><em>{short} 买一</em> <b className="cx-down">{current?.second ?? '—'}</b> {unit}</span>
    </div>
    {last ? <div className="cxw-plot">
      <SvgPlot {...shared} label={label + ' 双腿价格 · ' + unit} xTick={null}
        margin={{ top: 16, right, bottom: 16 }} yDomain={quotes.domain} yTicks={quotes.ticks}
        yTick={tickText(quotes.domain, [Number(current?.first), Number(current?.second)])} layers={prices} overlay={({ x, y }) => {
          const a = y(Number(last.first)), b = y(Number(last.second));
          const offset = Math.max(0, 10 - Math.abs(a - b) / 2) * (a < b ? -1 : 1);
          return <>
            <Marker x={x(end)} y={a} offset={offset} color="var(--up)" text={current?.first} />
            <Marker x={x(end)} y={b} offset={-offset} color="var(--down)" text={current?.second} />
          </>;
        }}
        tooltip={(p: SpreadPoint) => <><b>{clock(p.time)}</b>
          {p.open == null ? ' · 无同步报价' : <>
            <div>{long} 卖一 <b className="cx-up">{p.first}</b> {unit}</div>
            <div>{short} 买一 <b className="cx-down">{p.second}</b> {unit}</div>
            <div>开仓价差 {formatDecimal(p.open, 2, { signed: true })} bp</div>
          </>}</>} />
      <div className="cxw-line"><span>开仓价差 · bp</span>
        {stopped ? <small className="cx-warn">采样暂停 · {clock(end)}</small>
          : incomplete && <small>本次采集自 {clock(series[0].time)}</small>}
      </div>
      <SvgPlot {...shared} label={label + ' 开仓价差 · bp'}
        xTick={t => clock(t).slice(0, end - start < 120000 ? 8 : 5)}
        margin={{ top: 10, right, bottom: 26 }} yDomain={spread.domain} yTicks={spread.ticks}
        yTick={tickText(spread.domain, [current?.open])} layers={[
          { kind: 'area', key: 'open', lower: spread.domain[0], fill: 'url(#' + fill + ')' },
          { kind: 'line', key: 'open', width: 2.2, color: 'var(--accent)', active: true },
        ]}
        defs={<linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity=".34" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity=".02" />
        </linearGradient>}
        overlay={({ x, y }) => <Marker x={x(end)} y={y(last.open!)} color="var(--accent)" text={current?.open?.toFixed(2)} />}
        tooltip={() => null} />
    </div> : <div className="cxw-empty muted">{stopped ? '等待两腿同步报价' : '正在采集盘口…'}</div>}
  </section>;
}
