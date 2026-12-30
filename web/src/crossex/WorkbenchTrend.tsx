import { ChevronLeft, ChevronRight, LocateFixed, Maximize, Minus, Plus, X } from 'lucide-react';
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { historyIdentity } from '../../../src/crossex/price-identity.ts';
import { PRICE_WINDOWS, type PriceWindow } from '../../../src/crossex/price-window.ts';
import type { PairConfig } from '../../../src/crossex/types.ts';
import { StatePanel } from '../StateViews.tsx';
import { readFailure } from '../live-resource.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { createHoverStore, nearestTimeIndex, SvgPlot, type PlotLayer, type PlotScales } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { tradeHistory, type TradeHistory, type TradeIdentity, type TradePoint } from './trade-trend.ts';
import './trade-trend.css';

const windows = ['15分', '1小时', '4小时', '1天', '7天', '30天'];
const prices: PlotLayer[] = [
  { kind: 'line', key: 'long', width: 1.8, color: 'var(--up)', active: true },
  { kind: 'line', key: 'short', width: 1.8, color: 'var(--down)', active: true },
];
const day = 86_400_000;
const clock = (time: number) => new Date(time).toTimeString().slice(0, 5);
const date = (time: number) => (new Date(time).getMonth() + 1) + '/' + new Date(time).getDate();
const stamp = (time: number) => date(time) + ' ' + clock(time);
const price = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
const quote = (value?: number) => value == null ? '—' : price.format(value);
const bp = (value?: number) => value == null ? '—' : (value > 0 ? '+' : '') + value.toFixed(2);
const blank = () => null;

function Marker({ x, y, color, text, offset = 0 }: {
  x: number; y: number; color: string; text: string; offset?: number;
}) {
  return <g transform={'translate(' + x + ',' + y + ')'}>
    <circle r={3.5} stroke="var(--surface-1)" fill={color} />
    {text.length <= 11 && <g className="cxh-tag" transform={'translate(6,' + offset + ')'}>
      <rect y={-9} rx={4} width={text.length * 7 + 10} height={18} fill={color} />
      <text x={5} y={4} fill="var(--surface-0)">{text}</text>
    </g>}
  </g>;
}

function axis(values: number[], count: number) {
  return niceAxis(Math.min(...values), Math.max(...values), count);
}

const Plots = memo(function Plots({ rows, base, unit, split, hover }: {
  rows: TradePoint[]; base: string; unit: string; split: TradeIdentity['fxSide']; hover: ReturnType<typeof createHoverStore>;
}) {
  const fill = useId();
  const last = rows.at(-1)!;
  const label = base + '/' + unit;
  const lowerKey = split ? 'usdc' : 'spread';
  const lowerColor = !split ? 'var(--accent)' : split === 'long' ? 'var(--up)' : 'var(--down)';
  const quoteAxis = axis(rows.flatMap(row => [row.long, row.short]).filter(v => v != null), 5);
  const lowerAxis = axis(rows.map(row => row[lowerKey]).filter(v => v != null), 4);
  const start = rows[0].time, end = last.time, span = end - start;
  const shared = {
    rows, hover, height: 125, xTick: null, xDomain: [start, end] as const,
    margin: { top: 10, right: 0, bottom: 10 }, yTicks: [], yTick: () => '', tooltip: blank,
  };
  // 刻度置于图外左侧，留出右侧收盘标签。上下两幅图始终使用相同的绘图区宽度和时间刻度。
  function grid({ x, y }: PlotScales, ticks: number[], timeline = false, labels = false) {
    const width = x(end);
    const divisions = width >= 690 ? 6 : width >= 430 ? 4 : width >= 315 ? 3 : 2;
    const tick = span >= divisions * day ? date : span > day ? stamp : clock;
    return <g className="cxh-grid" pointerEvents="none">
      {ticks.map((value, index) => {
        const stride = ticks.length > 1 ? Math.ceil(14 / Math.abs(y(ticks[1]) - y(ticks[0]))) : 1;
        if (index % stride) return null;
        const text = quote(value);
        return <g key={value} transform={'translate(0,' + y(value) + ')'}>
          {labels ? <text x={-6} y={4} textAnchor="end">{text.length > 11 ? value.toExponential(4) : text}</text>
            : <line x2={width} />}
        </g>;
      })}
      {Array.from({ length: divisions + 1 }, (_, i) => {
        const time = start + span * i / divisions;
        const [lo, hi] = timeline ? lowerAxis.domain : quoteAxis.domain;
        return <g key={i} transform={'translate(' + x(time) + ',0)'}>
          {!labels && <line y1={y(lo)} y2={y(hi)} />}
          {labels && timeline && <text y={y(lo) + 20} textAnchor={!i ? 'start' : i === divisions ? 'end' : 'middle'}>{tick(time)}</text>}
        </g>;
      })}
    </g>;
  }
  function dots(scales: PlotScales, key: 'long' | 'short' | 'spread' | 'usdc', color: string, offset = 0) {
    const value = last[key];
    return <>
      {rows.map((row, i) => row[key] != null && rows[i - 1]?.[key] == null && rows[i + 1]?.[key] == null
        ? <circle key={row.time} cx={scales.x(row.time)} cy={scales.y(row[key])} r={2} fill={color} /> : null)}
      {value != null && <Marker x={scales.x(end)} y={scales.y(value)} color={color} offset={offset}
        text={key === 'spread' ? bp(value) + ' bp' : quote(value)} />}
    </>;
  }
  return <>
    <div className="cxh-prices">
      <SvgPlot {...shared} label={label + (split ? ' 成交收盘价' : ' 双腿成交收盘价')}
        layers={split ? prices.filter(layer => layer.key !== split) : prices} yDomain={quoteAxis.domain}
        underlay={scales => grid(scales, quoteAxis.ticks)} overlay={scales => {
          const distance = last.long == null || last.short == null ? Infinity : scales.y(last.long) - scales.y(last.short);
          const offset = Math.max(0, 10 - Math.abs(distance) / 2) * (distance < 0 ? -1 : 1);
          return <>{grid(scales, quoteAxis.ticks, false, true)}{dots(scales, 'long', 'var(--up)', offset)}{dots(scales, 'short', 'var(--down)', -offset)}</>;
        }} />
    </div>
    <div className="cxh-spread">
      <SvgPlot {...shared} label={split ? base + '/USDC 成交收盘价' : label + ' 收盘价差 · bp'} yDomain={lowerAxis.domain}
        margin={{ ...shared.margin, bottom: 26 }} underlay={scales => grid(scales, lowerAxis.ticks, true)}
        layers={split ? [{ kind: 'line', key: 'usdc', width: 1.8, color: lowerColor, active: true }] : [
          { kind: 'area', key: 'spread', lower: lowerAxis.domain[0], fill: 'url(#' + fill + ')' },
          { kind: 'line', key: 'spread', width: 1.9, color: lowerColor, active: true },
        ]}
        defs={!split && <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--accent)" stopOpacity=".34" />
          <stop offset="100%" stopColor="var(--accent)" stopOpacity=".02" />
        </linearGradient>}
        overlay={scales => <>{grid(scales, lowerAxis.ticks, true, true)}{dots(scales, lowerKey, lowerColor)}</>} />
    </div>
  </>;
});

function Inspection({ data, pair, retry }: { data: TradeHistory; pair: TradeIdentity; retry: () => void }) {
  const [hover] = useState(createHoverStore);
  const [zoom, setZoom] = useState(1);
  const [until, setUntil] = useState<number | null>(null);
  const cursor = useSyncExternalStore(hover.subscribe, hover.get);
  const count = Math.ceil(data.rows.length / zoom);
  const end = until == null ? data.rows.length : Math.max(count, nearestTimeIndex(data.rows, until) + 1);
  const rows = useMemo(() => data.rows.slice(end - count, end), [data, count, end]);
  const point = cursor == null ? rows.at(-1)! : rows[nearestTimeIndex(rows, cursor)];
  const total = rows.filter(row => row.spread != null).length;
  const missing = total !== count;
  const fxSide = pair.fxSide;
  // 可见区间没有任何可折算价格时，两幅图各用原币轴，仍可联动查看。
  const split = !!fxSide && rows.some(row => row.usdc != null) && !rows.some(row => row[fxSide] != null);
  const usdtSide = fxSide === 'short' ? 'long' : 'short';
  const sideName = (side: 'long' | 'short') => pair[side] + (side === 'long' ? ' 多' : ' 空');
  const move = (to: number) => {
    hover.set(null);
    setUntil(to >= data.rows.length ? null : data.rows[Math.max(count, to) - 1].time);
  };
  return <>
    <div className="cxh-legend" aria-live="polite">
      {split ? <span className={'cxh-' + usdtSide}>{sideName(usdtSide)} <b>{quote(point[usdtSide])}</b> USDT</span> : <>
        <span className="cxh-short">{pair.short} 空 <b>{quote(point.short)}</b></span>
        <span className="cxh-long">{pair.long} 多 <b>{quote(point.long)}</b></span>
        <span>{fxSide ? '折合 USDT' : pair.unit}{pair.sizes && '/PEPE'}</span>
        {fxSide && <small className="cxh-fx">{fxSide === 'long' ? '多' : '空'}腿原价 {quote(point.usdc)} USDC · Binance 现货 USDC/USDT {quote(point.fx)}</small>}
      </>}
    </div>
    <Plots rows={rows} hover={hover} base={pair.base} unit={pair.unit} split={split ? fxSide : null} />
    <div className="cxh-difference">
      {split ? <>
        <span className={'cxh-' + fxSide}>{sideName(fxSide)} <b>{quote(point.usdc)}</b> USDC</span>
        <strong title={data.error}>缺同期汇率，价差留空</strong>
      </> : <>
        <span title="（空腿收盘价 − 多腿收盘价）÷ 多腿收盘价 × 10,000">{fxSide ? '折算价差' : '收盘价差'} <b>{bp(point.spread)} bp</b></span>
        {missing && <strong title={data.error || '价差所需收盘价均齐全的时点数'}>
          {point.spread != null ? '有效' : fxSide && point.fx == null ? '缺汇率' : '缺数'} {total}/{count}</strong>}
      </>}
      <span aria-live="polite">本地 {stamp(point.time)}</span>
    </div>
    <div className="cxh-tools">
      <span>成交收盘 · {data.step / 60_000} 分钟</span>
      {data.error && <button type="button" title={data.error} onClick={retry}>重试</button>}
      {zoom > 1 && <>
        <button type="button" aria-label="向前查看" disabled={end === count} onClick={() => move(end - count + 1)}><ChevronLeft /></button>
        <button type="button" aria-label="向后查看" disabled={end === data.rows.length} onClick={() => move(end + count - 1)}><ChevronRight /></button>
      </>}
      <button type="button" onClick={() => { move(data.rows.length); setZoom(1); }} aria-label="回到最新"><LocateFixed /><span>回到最新</span></button>
      <button type="button" aria-label="缩小时间轴" disabled={zoom === 1} onClick={() => setZoom(zoom / 2)}><Minus /></button>
      <button type="button" aria-label="放大时间轴" disabled={count <= 8} onClick={() => setZoom(zoom * 2)}><Plus /></button>
    </div>
  </>;
}

function useTrendBody(path: string, identity: TradeIdentity | null, minutes: PriceWindow, onExpired: () => void) {
  const [delay, setDelay] = useState(30_000);
  const resource = useLiveResource<TradeHistory>(path, {
    intervalMs: delay, timeoutMs: 25_000, onExpired, enabled: !!identity,
    parse: identity ? raw => tradeHistory(raw, identity, minutes) : undefined,
  });
  const { data, status, receivedAt, refresh } = resource;
  const now = useCoarseNow(5000, receivedAt);
  // 用服务端时钟推算下一根闭合时间，留出交易所发布延迟。失败时短间隔重试。
  useEffect(() => {
    setDelay(status === 'ready' && data && !data.error ? data.to + data.step - data.at + 10_000 : 30_000);
  }, [data, status]);
  if (!identity) return <StatePanel kind="empty" title="当前组合无法比较成交收盘价" detail="需核实同标的、等量多空合约。跨币仅支持 USDT 与 USDC。" />;
  const failure = readFailure(resource);
  if (failure || status !== 'ready' || !data || receivedAt == null) return <StatePanel
    kind={failure ? 'error' : 'loading'} title={failure ? '未能核实成交行情' : '正在读取成交行情'} detail={failure}>
    {failure && <button type="button" onClick={refresh}>重试</button>}
  </StatePanel>;
  const stale = data.at + (now - receivedAt) > data.to + data.step + 30_000;
  if (stale || !data.rows.some(row => row.short != null || row.long != null || row.usdc != null)) return <StatePanel kind="empty"
    title={stale ? '成交行情已过期' : '暂无成交收盘价'} detail={data.error || '本地时间截至 ' + stamp(data.to)}>
    <button type="button" onClick={refresh}>重新读取</button>
  </StatePanel>;
  return <Inspection key={path} data={data} pair={identity} retry={refresh} />;
}

export function WorkbenchTrend({ pair, onExpired, children }: { pair: PairConfig; onExpired: () => void; children: ReactNode }) {
  const [{ minutes }, change] = useListFilters('crossex.workbench.trend', { minutes: [60, 15, 240, 1440, 10080, 43200] });
  const [expanded, setExpanded] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const identity = useMemo(() => historyIdentity(pair), [pair]);
  const path = '/api/crossex/price-history?pair=' + encodeURIComponent(JSON.stringify(pair)) + '&minutes=' + minutes;
  // 订阅固定在主面板，放大和收起只改变图表容器。
  const body = useTrendBody(path, identity, minutes, onExpired);
  useLayoutEffect(() => {
    if (expanded) dialog.current?.showModal();
  }, [expanded]);
  const panel = <div className="cxh-panel">
    <div className="cxh-head">
      <h3>{expanded && identity ? identity.base + '/' + (identity.fxSide ? 'USDT · USDC' : identity.unit) : '价格与价差'}</h3>
      <div role="group" aria-label="价格与价差时间范围">
        {PRICE_WINDOWS.map((value, index) => <button key={value} type="button" aria-pressed={value === minutes}
          onClick={() => change({ minutes: value })}>{windows[index]}</button>)}
      </div>
      <button type="button" aria-label={expanded ? '关闭放大图表' : '放大图表'} onClick={() => expanded ? dialog.current?.close() : setExpanded(true)}>
        {expanded ? <X /> : <Maximize />}
      </button>
    </div>
    {body}
  </div>;
  const frame = <div className="cxh-frame"><div className="cxh-plot">{panel}</div>{children}</div>;
  return <section className="cxw-chart" aria-label="价格与价差">
    {expanded ? <dialog className="cxh-dialog" ref={dialog} aria-label="放大价格与价差" onClose={() => setExpanded(false)}>{frame}</dialog> : frame}
  </section>;
}
