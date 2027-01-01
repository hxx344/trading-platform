import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Venue } from '../../../src/core/venues.ts';
import { normalizeNativeSymbol } from '../../../src/live/native-symbols.ts';
import type { NativeSpreadDetails } from '../../../src/native-spread/details.ts';
import { PRICE_HOUR_MS, PRICE_HISTORY_STALE_MS, priceHistoryIsStale } from '../../../src/vendor/perpetual-price-history.ts';
import { api, ApiError } from '../api.ts';
import { useListFilters } from '../shared/use-list-filters.ts';
import { Callout } from '../StateViews.tsx';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import { nativeBookNow } from './native-book.ts';
import { advanceServerNow } from './native-spread-form.ts';
import {
  appendNativeSample, matchesNativeDetails, nativeHistoryWindow, nativePercentiles, nativePricePair,
  nativeSample, readNativeHistory, type NativePoint, type NativeTrail,
} from './native-spread-series.ts';
import './native-spread-chart.css';

const path = '/api/monitor/perpetual/price-history';
const invalidHistory = (error: unknown) => error instanceof ApiError && (error.status === 400 || error.status === 409);
const empty: NativeTrail = { rows: [], gap: true };
const pct = (n?: number) => n === undefined ? '—' : (n > 0 ? '+' : '') + n.toFixed(4) + '%';
const rank = (n: number | null) => n === null ? '—' : n.toFixed(1) + '%';
const beijing = (time: number) => new Date(time + 8 * PRICE_HOUR_MS).toISOString();
const clock = (time: number) => beijing(time).slice(11, 19);
const date = (time: number) => beijing(time).slice(5, 10).replace('-', '/');
const stamp = (time: number) => date(time) + ' ' + clock(time).slice(0, 5);
type Selection = {
  details: NativeSpreadDetails | null; symbol: string; longVenue: Venue; shortVenue: Venue; quantity: string;
  hasPerpetualMonitor?: boolean; serverNow?: number; onExpired: () => void;
};

function useNativeSeries({ details, symbol, longVenue, shortVenue, quantity, hasPerpetualMonitor, serverNow, onExpired }: Selection) {
  const normalized = normalizeNativeSymbol(symbol) ?? '';
  const pair = useMemo(() => nativePricePair(normalized, longVenue, shortVenue), [normalized, longVenue, shortVenue]);
  const current = details && matchesNativeDetails(details, normalized, longVenue, shortVenue) ? details : null;
  const hasVar = longVenue === 'variational' || shortVenue === 'variational';
  const varLeg = longVenue === 'variational' ? current?.long : current?.short;
  const key = JSON.stringify([normalized, longVenue, shortVenue,
    hasVar ? [quantity.trim(), current?.quantity, varLeg?.indicative?.qty] : null]);
  const now = useCoarseNow(1_000, current?.fetchedAt);
  const receivedAt = useMemo(() => current && Date.now(), [current]);
  const liveNow = nativeBookNow(serverNow, current?.fetchedAt, receivedAt, now);
  const clockNow = Number.isFinite(liveNow) ? liveNow : now;
  const clockRef = useRef({ base: clockNow, localAt: Date.now() });
  clockRef.current = { base: clockNow, localAt: Date.now() };
  const [stream, setStream] = useState({ key, trail: empty });
  const valid = pair && current && [current.long, current.short].every(leg =>
    !leg.assetClass || (leg.assetClass === 'equity') === pair.base.startsWith('EQUITY:'));
  const sample = current && (hasVar || valid) ? nativeSample(current, liveNow, quantity) : null;
  // Same-time paints cannot append a second point. Clear the trail synchronously on a pair change.
  const trail = appendNativeSample(key === stream.key ? stream.trail : empty, sample, liveNow);
  if (trail !== stream.trail || stream.key !== key) setStream({ key, trail });
  const live = trail.gap ? null : trail.last ?? null;
  const varLabel = live?.varQty
    ? `Var 认证${current?.quantity === null ? '探测量' : '询价量'} ${live.varQty} ${current?.base}` : null;
  const supported = ![longVenue, shortVenue].some(v => ['variational', 'lighter', 'rh-lighter', 'hl-xyz'].includes(v));
  const read = useCallback(async (signal: AbortSignal) => {
    const raw = await api<unknown>(path, { body: { pair, days: 30 }, signal, timeoutMs: 12_000 });
    const readAt = advanceServerNow(clockRef.current.base, clockRef.current.localAt, Date.now());
    const report = pair && readNativeHistory(raw, pair, readAt);
    if (!report) throw new ApiError('两腿历史行情与当前合约不符', 409);
    return report;
  }, [pair]);
  const [interval, setIntervalMs] = useState<number | null>(null);
  const { data, status, error, refresh } = useLiveResource(path + '/native/' + JSON.stringify(pair), {
    enabled: !!hasPerpetualMonitor && !!valid && supported, read, intervalMs: interval, onExpired, clearOnError: invalidHistory,
  });
  const legs = Object.values(data?.legs ?? {});
  const pending = legs.some(leg => leg.status === 'pending');
  const failed = !!error || legs.some(leg => leg.status === 'error');
  const unsupported = !supported || legs.some(leg => leg.status === 'unsupported');
  const hour = Math.floor(clockNow / PRICE_HOUR_MS) * PRICE_HOUR_MS;
  const windows = useMemo(() => data && pair ? {
    7: nativeHistoryWindow(data, pair, 7, hour), 30: nativeHistoryWindow(data, pair, 30, hour),
  } : null, [data, pair, hour]);
  const last = windows?.[30].last;
  const stale = priceHistoryIsStale(data, clockNow) || !!last && clockNow - last.time > PRICE_HISTORY_STALE_MS;
  useEffect(() => {
    setIntervalMs(unsupported || error ? null : pending ? 5_000 : 60_000);
  }, [unsupported, pending, error]);
  const reason = !hasPerpetualMonitor ? '未启用合约价差监控'
    : unsupported ? '该组合暂无小时行情' : !pair || (current && !valid) ? '无法核对两腿合约'
    : !current ? '等待当前组合详情' : failed ? invalidHistory(error) ? '无法核对两腿历史合约' : '历史行情读取失败'
    : status === 'offline' ? '已离线' : status !== 'ready' || !data ? '正在读取小时行情'
    : pending ? '正在补齐小时行情' : stale ? '小时行情已过期' : !last ? '暂无同小时收盘价' : data.storageError;
  const retry = failed || stale ? refresh : null;
  return { windows, reason, retry, live, rows: trail.rows, hasVar, varLabel, key };
}

const Series = createContext<ReturnType<typeof useNativeSeries> | null>(null);
export function NativeHistoryProvider({ children, ...props }: Selection & { children: ReactNode }) {
  const value = useNativeSeries(props);
  return <Series.Provider value={value}>{children}</Series.Provider>;
}

export function NativeQuantiles() {
  const series = useContext(Series);
  if (!series) return null;
  const { windows, reason, live } = series;
  return <div className="ns-quantiles" aria-label="小时收盘价差分位">
    <div className="ns-chart-line">
      <span className="ns-chart-open">当前开仓 {pct(live?.open)}</span>
      <span className="ns-chart-close">当前平仓 {pct(live?.close)}</span>
      {series.varLabel && <span>{series.varLabel}</span>}
    </div>
    <strong>小时收盘价差分位 · 仅供参考</strong>
    {reason || !windows ? <span>{reason}</span> : <>
      {([7, 30] as const).map(days => {
        const { rows, values } = windows[days];
        const q = nativePercentiles(values, live);
        return <div key={days}>
          <b>{days} 天</b> · 有效 {values.length}/{rows.length} 小时
          {q ? <>
            <span>开仓分位 {rank(q.open)} · 平仓分位 {rank(q.close)}</span>
            <span>P10 {pct(q.p10)} · P50 {pct(q.p50)} · P90 {pct(q.p90)}</span>
          </> : <span>不足 24 个样本</span>}
        </div>;
      })}
      <small>开平分位为收盘价差不高于当前报价的样本占比。缺档跳过，分位值按排序线性插值。</small>
    </>}
  </div>;
}

const dual: PlotLayer[] = [
  { kind: 'line', key: 'open', color: 'var(--info)', active: true, width: 2, dots: 1 },
  { kind: 'line', key: 'close', color: 'var(--warning)', active: true, width: 2, dots: 1, dash: '6 3' },
];
const single: PlotLayer[] = [{ kind: 'line', key: 'reference', color: 'var(--info)', width: 1.75, dots: .25, active: true }];
const axis = (v: number) => (String(v).length > 8 ? v.toExponential(2) : String(v)) + '%';
const Plot = memo(function Plot({ rows, hourly }: { rows: NativePoint[]; hourly: boolean }) {
  const values = rows.flatMap(p => p.open !== undefined ? [p.open, p.close!] : p.reference !== undefined ? [p.reference] : []);
  if (!values.length) return null;
  const { domain, ticks } = niceAxis(Math.min(...values), Math.max(...values));
  const end = rows.at(-1)!.time;
  const start = hourly ? rows[0].time : Math.min(rows[0].time, end - 30_000);
  return <div className="ns-spread-plot">
    <SvgPlot rows={rows} xDomain={[start, end]} yDomain={domain} yTicks={ticks} xTick={hourly ? date : clock}
      yTick={axis} layers={hourly ? single : dual} references={[{ y: 0, color: 'var(--text-tertiary)', dash: '3 4' }]}
      margin={{ top: 10, right: 76, bottom: 28 }} height={166} label={hourly ? '小时收盘价差参考（%）' : '实时开平价差（%）'}
      tooltip={(point: NativePoint) => <>
        <b>{hourly ? stamp(point.time) : clock(point.time)} 北京时间</b>
        {point.reference !== undefined ? <div>收盘 {pct(point.reference)}</div>
          : point.open !== undefined ? <div>开仓 {pct(point.open)} · 平仓 {pct(point.close)}</div> : <div>无同步样本</div>}
      </>} />
  </div>;
});

const periods = [0, 7, 30] as const;
export function NativeSpreadChart() {
  const series = useContext(Series);
  const [{ days }, setRange] = useListFilters('native.spread', { days: periods });
  if (!series) return null;
  const { live, windows, rows, hasVar, reason, retry, key } = series;
  const history = days ? windows?.[days] : null;
  const last = history?.last;
  return <section className="ns-spread-chart" aria-label="价差走势">
    <div className="ns-chart-line">
      <strong>价差走势</strong>
      <div role="group" aria-label="价差时间范围">
        {periods.map(value => <button type="button" className={'ns-chip' + (days === value ? ' active' : '')}
          key={value} aria-pressed={days === value} onClick={() => setRange({ days: value })}>
          {value ? value + ' 天' : '实时'}
        </button>)}
      </div>
    </div>
    {!days ? <>
      <div className="ns-chart-line">
        <span className="ns-chart-open">开仓 {pct(live?.open)}</span>
        <span className="ns-chart-close">平仓 {pct(live?.close)}</span>
        {live ? <span>{clock(live.time)}</span> : <span className="ns-warn-text">等待两腿同步有效报价</span>}
      </div>
      {rows.length > 1 ? <Plot rows={rows} hourly={false} key={key} />
        : live ? <small>已记录首个报价，下一次同步后开始绘图。</small> : null}
      <details><summary>本页近 15 分钟 · 约 5 秒采样 · 北京时间{hasVar && ' · ' + (series.varLabel ?? 'Var 仅用认证询价')}</summary>
        开仓（空买一 − 多卖一）÷ 多卖一 · 平仓（空卖一 − 多买一）÷ 多买一</details>
    </> : <>
      {reason && <Callout role="status" tone={retry ? 'warning' : 'info'}
        action={retry ? { label: '重试', onClick: () => void retry() } : undefined}>{reason}{last && ' · 仅显示已有记录'}</Callout>}
      {history && last && <>
        <div className="ns-chart-line"><span>收盘 {pct(last.reference)} · {stamp(last.time)}</span>
          <span>有效 {history.values.length}/{history.rows.length} 小时</span></div>
        <Plot rows={history.rows} hourly key={key + days} />
      </>}
      <details><summary>小时成交收盘价参考 · 北京时间 · 缺档断线</summary>（空腿 − 多腿）÷ 多腿，未计买卖点差与汇率变动。</details>
    </>}
  </section>;
}
