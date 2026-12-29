import { useListFilters } from '../shared/use-list-filters.ts';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Book } from '../../../src/crossex/market.ts';
import { PRICE_HOUR_MS, priceHistoryIsStale, type PriceHistoryDays } from '../../../src/vendor/perpetual-price-history.ts';
import { api, ApiError } from '../api.ts';
import { readAccessDenied } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { Callout } from '../StateViews.tsx';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { formatDecimal, VENUE } from './crossex-form.ts';
import { createPortal } from 'react-dom';
import { WorkbenchTrend } from './WorkbenchTrend.tsx';
import { extendOpenSeries, hourlySpread, LIVE_WINDOW, readSpreadHistory, recordSpread, spreadUnit, type spreadPair, type SpreadPoint, type Trail } from './spread-series.ts';

type Pair = NonNullable<ReturnType<typeof spreadPair>>;
const ranges = [0, 3, 7, 30] as const;
const liveLines: PlotLayer[] = [
  { kind: 'line', key: 'open', color: 'var(--info)', width: 2, active: true },
  { kind: 'line', key: 'close', color: 'var(--warning)', width: 2, active: true, dash: '6 3' },
];
const singleLine: PlotLayer[] = [{ kind: 'line', key: 'difference', color: 'var(--info)', width: 2, active: true }];
const zero = [{ y: 0, color: 'var(--text-tertiary)', dash: '3 4' }];
const margin = { top: 10, right: 68, bottom: 27 };
const localTime = (time: number) => new Date(time).toTimeString().slice(0, 8);
const dayTime = (time: number) => {
  const d = new Date(time);
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + localTime(time).slice(0, 5);
};
const axisValue = (v: number) => String(v).length > 8 ? v.toExponential(2) : String(v);
const signed = (v?: number, unit = 'bp') => v == null ? '—' : formatDecimal(v, unit === 'bp' ? 2 : 8, { signed: true }) + ' ' + unit;

const Plot = memo(function Plot({ rows: source, label, hourly, unit }: {
  rows: SpreadPoint[]; label: string; hourly: boolean; unit: string;
}) {
  const rows = unit === 'bp' ? source : source.map(p => spreadUnit(p, unit));
  const values = rows.flatMap(p => p.open != null ? [p.open, p.close!] : p.difference != null ? [p.difference] : []);
  const { domain, ticks } = niceAxis(Math.min(...values), Math.max(...values), 5);
  const start = rows[0].time, end = rows.at(-1)!.time;
  const twoLines = rows.some(p => p.open != null);
  const last = rows.findLast(p => p.open != null || p.difference != null)!;
  // 盘口横轴按小段移动，避免每帧重置触摸和键盘选点。
  const liveEnd = Math.ceil(end / 5000) * 5000;
  const xDomain: [number, number] = hourly ? [start, end] : [Math.min(start, liveEnd - 15_000), liveEnd];
  return <div className="cx-trend-plot">
    <SvgPlot rows={rows} xDomain={xDomain} yDomain={domain} yTicks={ticks} yTick={axisValue}
      xTick={hourly ? dayTime : localTime} layers={twoLines ? liveLines : singleLine}
      references={zero} height={154} margin={margin} label={label + ' · ' + unit}
      overlay={({ x, y }) => <>
        <circle cx={x(last.time)} cy={y(last.open ?? last.difference!)} r={3} fill="var(--info)" />
        {last.close != null && <circle cx={x(last.time)} cy={y(last.close)} r={3} fill="var(--warning)" />}
      </>}
      tooltip={(p: SpreadPoint) => <>
        <b>{hourly ? dayTime(p.time) : localTime(p.time)}</b>
        {p.first == null ? <div>此处无同步报价</div> : twoLines ? <>
          <div>开仓 {signed(p.open, unit)} · 买 {p.first} / 卖 {p.second}</div>
          <div>平仓 {signed(p.close, unit)} · 卖 {p.firstBid} / 买 {p.secondAsk}</div>
        </> : <div>{signed(p.difference, unit)} · {p.first} / {p.second}</div>}
      </>} />
  </div>;
});

const path = '/api/monitor/perpetual/price-history';
function clearHistory(error: unknown) {
  return readAccessDenied(error) || error instanceof ApiError && [400, 409].includes(error.status ?? 0);
}

function Hourly({ pair, quote, label, days, now, onExpired, unit }: {
  pair: NonNullable<Pair['history']>; quote: string; label: string; days: PriceHistoryDays; now: number; onExpired: () => void; unit: string;
}) {
  const { base, longKey, shortKey } = pair;
  const serverTime = useRef(now);
  serverTime.current = now;
  const [interval, setIntervalMs] = useState<number | null>(null);
  const read = useCallback(async (signal: AbortSignal) => {
    const requested = { base, longKey, shortKey };
    const result = await api<unknown>(path, { body: { pair: requested, days }, signal, timeoutMs: 12_000 });
    const report = readSpreadHistory(result, requested, quote, serverTime.current);
    if (!report) throw new ApiError('无法核对两腿的历史行情', 409);
    return report;
  }, [base, longKey, shortKey, days, quote]);
  const { data, status, error, refresh } = useLiveResource(path + JSON.stringify([pair, days, quote]), {
    read, intervalMs: interval, clearOnError: clearHistory, onExpired,
  });
  const long = data?.legs[longKey], short = data?.legs[shortKey];
  const pending = long?.status === 'pending' || short?.status === 'pending';
  const failed = error || long?.status === 'error' || short?.status === 'error';
  const unsupported = long?.status === 'unsupported' || short?.status === 'unsupported';
  useEffect(() => {
    setIntervalMs(error || unsupported ? null : pending ? 5000 : 300_000);
  }, [pending, unsupported, error]);
  const hour = Math.floor(now / PRICE_HOUR_MS);
  const rows = useMemo(() => long && short ? hourlySpread(long.points, short.points, days, hour * PRICE_HOUR_MS) : [],
    [long, short, days, hour]);
  const valid = rows.filter(p => p.difference != null);
  const last = valid.at(-1);
  const stale = priceHistoryIsStale(data, now);
  const warning = unsupported ? '该组合暂无小时行情' : failed ? (error?.message || '历史行情更新失败')
    : status === 'offline' ? '当前离线' : pending ? '正在采集小时行情' : stale ? '历史行情已过期' : data?.storageError;
  if (!last) return <Callout tone={warning && !pending ? 'warning' : 'info'} role="status"
    action={failed || stale ? { label: '重试', onClick: () => void refresh() } : undefined}>
    {warning || (data ? '两腿暂时没有同一小时的收盘价' : '正在读取小时行情…')}
  </Callout>;
  return <>
    <div className="cx-line"><span>收盘价差 <b>{signed(spreadUnit(last, unit).difference, unit)}</b> · {dayTime(last.time)}</span>
      <span className={valid.length < rows.length ? 'cx-warn' : 'muted'}>有效 {valid.length} / {rows.length} 小时</span></div>
    {warning && <div className="cx-line"><small className="cx-warn">{warning} · 仅显示已有记录</small>
      {failed && <button type="button" className="button secondary" onClick={() => void refresh()}>重试</button>}</div>}
    <Plot rows={rows} label={label + ' 小时收盘价差'} unit={unit} hourly />
    <small className="muted">每小时收盘 · {unit === 'bp' ? '（空腿 − 多腿）÷ 多腿 × 10,000' : '空腿 − 多腿'} · 本地时间 · 缺失断线</small>
  </>;
}

const EMPTY_SPREAD_ROWS: SpreadPoint[] = [];

function sameSpreadPoint(a?: SpreadPoint, b?: SpreadPoint): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.time === b.time
    && a.open === b.open
    && a.close === b.close
    && a.difference === b.difference
    && a.first === b.first
    && a.second === b.second
    && a.firstBid === b.firstBid
    && a.secondAsk === b.secondAsk;
}

export const CrossExSpreadChart = memo(function CrossExSpreadChart({ pair, a, b, now, paused, onExpired, chartHost }: {
  chartHost?: HTMLDivElement | null;
  pair: Pair; a: Book | null; b: Book | null; now: number; paused: boolean; onExpired: () => void;
}) {
  const [{ days, byPrice }, changeChart] = useListFilters('crossex.spread', { days: ranges, byPrice: false });
  const [trail, setTrail] = useState<Trail>({ rows: EMPTY_SPREAD_ROWS, gap: true });
  const [longRows, setLongRows] = useState<SpreadPoint[]>(EMPTY_SPREAD_ROWS);
  const trailRef = useRef<Trail>(trail);
  const seenRef = useRef<{ seenA?: number; seenB?: number }>({});
  const { reverse, history } = pair;
  const raw = !history;
  useEffect(() => {
    const next = recordSpread({ ...trailRef.current, ...seenRef.current }, a, b, reverse, raw, paused, history);
    const point = next.rows.at(-1);
    if (history && point?.open != null && next.rows !== trailRef.current.rows) {
      const gap = next.rows.length > 1 && next.rows.at(-2)?.open == null;
      setLongRows(rows => extendOpenSeries(rows, point, gap || !!(rows.length && point.time - rows.at(-1)!.time > LIVE_WINDOW)));
    }
    seenRef.current = { seenA: next.seenA, seenB: next.seenB };
    setTrail(previous => {
      if (next.rows === previous.rows && next.gap === previous.gap && sameSpreadPoint(next.last, previous.last)) {
        return previous;
      }
      const updated: Trail = { rows: next.rows, last: next.last, gap: next.gap };
      trailRef.current = updated;
      return updated;
    });
  }, [a, b, paused, reverse, raw, history]);
  const [first, second] = reverse ? [pair.b, pair.a] : [pair.a, pair.b];
  const unit = byPrice || raw ? first.quote : 'bp';
  const label = raw ? VENUE[first.venue] + ' ' + first.base + ' − ' + VENUE[second.venue] + ' ' + second.base
    : (history?.base === 'PEPE' ? 'PEPE' : first.base) + ' · 多 ' + VENUE[first.venue] + ' / 空 ' + VENUE[second.venue];
  const latest = trail.last;
  const seenA = Math.max(seenRef.current.seenA ?? 0, a?.at ?? 0);
  const seenB = Math.max(seenRef.current.seenB ?? 0, b?.at ?? 0);
  const stopped = paused || !a || !b || trail.gap || Math.abs(a.at - b.at) > 2000
    || a.at !== seenA || b.at !== seenB;
  const current = stopped || !latest ? undefined : spreadUnit(latest, unit);
  const horizon = Math.floor(now / 1000) * 1000 - LIVE_WINDOW;
  const rows = useMemo(() => {
    if (trail.rows.length === 0) return EMPTY_SPREAD_ROWS;
    if (trail.rows[0]!.time > horizon) return trail.rows;
    const filtered = trail.rows.filter(p => p.time > horizon);
    return filtered.length === 0 ? EMPTY_SPREAD_ROWS : filtered;
  }, [trail.rows, horizon]);
  if (chartHost && history) return createPortal(<>
    <div className="cxw-metric cxw-spread"><span>开仓价差</span>
      <strong>{stopped ? '—' : signed(latest?.open)}</strong></div>
    <WorkbenchTrend rows={rows} longRows={longRows} latest={latest} now={now} stopped={stopped} label={label}
      unit={first.quote + (history.base === 'PEPE' ? '/PEPE' : '')}
      long={VENUE[first.venue]} short={VENUE[second.venue]} />
  </>, chartHost);
  return <section className="cx-trend" aria-label="双腿价差走势">
    <div className="cx-line"><h3>{raw ? '中间价差' : '价差走势'}</h3>
      {history && <div role="group" aria-label="价差时间范围" className="cx-seg">
        {ranges.map(n => <button type="button" key={n} aria-pressed={days === n} onClick={() => changeChart({ days: n })}>{n ? n + ' 天' : '实时'}</button>)}
      </div>}
    </div>
    <div className="cx-line"><span>{label}</span>
      {history && <div role="group" aria-label="价差单位" className="cx-seg">
        <button type="button" aria-pressed={!byPrice} onClick={() => changeChart({ byPrice: false })}>bp</button>
        <button type="button" aria-pressed={byPrice} onClick={() => changeChart({ byPrice: true })}>{first.quote}</button>
      </div>}</div>
    {history && days ? <Hourly key={days} pair={history} quote={first.quote} label={label} days={days} now={now} onExpired={onExpired} unit={unit} /> : <>
      <div className="cx-line">{raw ? <b>{signed(current?.difference, first.quote)}</b> : <div className="cx-trend-key">
        <span>开仓 <b>{signed(current?.open, unit)}</b></span>
        <span>平仓 <b>{signed(current?.close, unit)}</b></span>
      </div>}
        <span className={stopped ? 'cx-warn' : 'muted'}>{stopped && '采样暂停'}{stopped && latest && ' · '}{latest && localTime(latest.time)}</span>
      </div>
      {rows.length ? <Plot rows={rows} label={label + (raw ? ' 中间价差' : ' 一档开平价差')} hourly={false} unit={unit} />
        : <Callout tone="info" role="status">等待两腿同步报价</Callout>}
      <small className="muted">{raw ? '每单位中间价相减，未按配比折算' : '普通盘一档'} · 每秒采样 · 本次配对近 15 分钟 · 本地时间</small>
    </>}
  </section>;
});
