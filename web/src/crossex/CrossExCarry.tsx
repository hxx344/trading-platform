import { memo, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { baseCoinOf } from '../../../src/crossex/pair.ts';
import type { PairConfig, State } from '../../../src/crossex/types.ts';
import { api, ApiError } from '../api.ts';
import { readAccessDenied } from '../live-resource.ts';
import { Callout } from '../StateViews.tsx';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { useLiveResource } from '../use-live-resource.ts';
import { MakerBookContext } from './CrossExMakerAdvice.tsx';
import { carryRequest, readCarryHistory, type CarryHistory, type CarryPoint, type CarryRequest } from './carry-history.ts';
import { carryCosts } from './carry-costs.ts';
import { formatDecimal } from './crossex-form.ts';
import type { CrossExVM } from './use-crossex.ts';
import './crossex-carry.css';

const path = '/api/monitor/perpetual/funding-history';
const clearOnError = (error: unknown) => readAccessDenied(error) ||
  error instanceof ApiError && (error.status === 400 || error.status === 409);
const percent = (n?: number | null) => n == null ? '—' : formatDecimal(n, 5, { signed: true }) + '%';
const utc = (time: number) => new Date(time).toISOString().slice(0, 19).replace('T', ' ');
const usd = (v: { toFixed(): string }) => formatDecimal(v.toFixed(), 5);
const layers: PlotLayer[] = [{ kind: 'line', key: 'netPercent', width: 2, color: 'var(--info)', step: true, active: true }];

const CarryPlot = memo(function CarryPlot({ data }: { data: CarryHistory }) {
  const values = data.rows.flatMap(p => p.netPercent ?? []);
  if (!values.length || !data.month.from) return null;
  const { domain, ticks } = niceAxis(Math.min(...values), Math.max(...values));
  const label = data.month.validDays === 30 ? '30 天累计净费差' : '完整日分段累计净费差';
  return <div className="cx-carry-plot">
    <SvgPlot rows={data.rows} xDomain={[data.month.from, data.end]} yDomain={domain} yTicks={ticks}
      yTick={v => (String(v).length > 7 ? v.toExponential(1) : v) + '%'} label={label + ' · UTC'}
      references={[{ y: 0, color: 'var(--text-tertiary)', dash: '4 3' }]} layers={layers}
      margin={{ top: 12, right: 68, bottom: 28 }} height={170}
      tooltip={(p: CarryPoint) => <><b>{utc(p.time)} UTC</b>
        <div>{p.netPercent == null ? '当日记录不完整' : label + ' ' + percent(p.netPercent)}</div></>} />
  </div>;
});

function Payback({ pair, state, mean, waiting }: { pair: PairConfig; state: State; mean: number | null; waiting: boolean }) {
  const books = useContext(MakerBookContext);
  const [qty, setQty] = useState('');
  const cost = waiting ? '等待组合与历史刷新' : carryCosts(state, pair, books, qty, mean);
  return <div className="cx-carry-cost">
    <div className="cx-line">
      <strong>往返回本试算</strong>
      <label>A 腿数量 · {baseCoinOf(pair.legA.symbol)}
        <input inputMode="decimal" autoComplete="off" maxLength={37} placeholder="输入数量" value={qty}
          onChange={event => setQty(event.target.value)} />
      </label>
      {typeof cost === 'string' ? <small>{cost}</small>
        : cost.days ? <output>{cost.days.lt(0.01) ? '不足 0.01' : '约 ' + cost.days.toFixed(2)} 天</output>
        : <small className="cx-warn">{!cost.daily ? '需完整的 30 天结算' : !cost.daily.gt(0) ? '日均净费差非正' : '往返成本非正'}，不估算天数</small>}
    </div>
    {typeof cost !== 'string' && <>
      <div className="cx-carry-amounts">
        <span>单腿名义 <b>{usd(cost.nominal)}</b> USD</span>
        <span>往返成本 <b>{usd(cost.total)}</b> USD（手续费 {usd(cost.fee)} + 盘口损耗 {usd(cost.loss)}）</span>
        {cost.daily && <span>历史日均 <b>{usd(cost.daily)}</b> USD</span>}
      </div>
      <small className="cx-carry-amounts">
        <span>A {cost.a.qty} {baseCoinOf(pair.legA.symbol)} · {cost.a.rate}</span>
        <span>B {cost.b.qty} {baseCoinOf(pair.legB.symbol)} · {cost.b.rate}</span>
        <span>1 {cost.coin} = {cost.fx} USD</span>
      </small>
    </>}
    <small>按当前普通盘逐档吃单，双腿各开平一次。以两腿中间价名义的均值乘 30 天日均净费差，估算覆盖往返成本所需天数。费率与盘口会变动，不含基差变动。</small>
  </div>;
}

type Props = { vm: CrossExVM; state: State; onExpired: () => void };

function History({ vm, state, onExpired, scope, requestKey }: Props & { scope: string; requestKey: string }) {
  const [interval, setIntervalMs] = useState<number | null>(null);
  const clock = useRef(0);
  clock.current = state.now - (vm.resource.receivedAt ?? Date.now());
  const read = useCallback(async (signal: AbortSignal) => {
    const request: CarryRequest = JSON.parse(requestKey);
    const raw = await api<unknown>(path, { signal, body: { pairs: [request.history] }, timeoutMs: 12_000 });
    return readCarryHistory(raw, request, Date.now() + clock.current);
  }, [requestKey]);
  const { data, error, refresh, status } = useLiveResource(path + scope, { read, intervalMs: interval, clearOnError, onExpired });
  const pending = typeof data === 'string' ? data.startsWith('正在采集') : data?.backfilling;
  const now = Math.max(vm.now, Date.now() + clock.current);
  const stale = !!data && typeof data !== 'string' && now > data.freshUntil;
  useEffect(() => {
    setIntervalMs(error ? (clearOnError(error) ? null : 60_000) : pending ? 5000 : stale || typeof data === 'string' ? 60_000 : 300_000);
  }, [error, pending, stale, data]);
  const failure = status === 'offline' ? '当前离线' : error?.message;
  if (!data || typeof data === 'string' || data.end > now) {
    const warning = failure || (typeof data === 'string' ? data : data ? '历史截止时间超前，等待重新核对' : null);
    return <Callout role="status" tone={warning && !pending ? 'warning' : 'info'}
      action={warning ? { label: '重试', onClick: () => void refresh() } : undefined}>{warning || '正在读取历史结算…'}</Callout>;
  }
  const { month } = data;
  const complete = month.status === 'ready' && month.validDays === 30;
  const stats = [
    ['24 小时', percent(data.dayPercent)], ['7 天', percent(data.weekPercent)], ['30 天', percent(month.total.netPercent)],
    ['30 天正收益占比', month.positiveRatio == null ? '—' : formatDecimal(month.positiveRatio * 100, 1) + '%（' + month.positiveDays + ' 天）'],
    ['最长连续负收益', month.longestNegativeDays == null ? '—' : month.longestNegativeDays + ' 天'],
    ['30 天日均净费差', percent(month.meanDayPercent)],
  ];
  return <>
    <div className="cx-line">
      <small>等单腿名义 · 空收减多付 · 截至 {utc(data.end)} UTC</small>
      <button type="button" className="button secondary" disabled={status === 'loading'} onClick={() => void refresh()}>刷新历史</button>
    </div>
    {(stale || failure) && <strong className="cx-warn" role="status">{failure && failure + ' · '}历史已过期，仅展示上次记录，暂停回本试算。</strong>}
    <dl className="cx-carry-stats">{stats.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
    <div className="cx-line">
      <b>累计净费差 · {month.validDays === 30 ? '逐期结算' : '按完整日分段'}</b>
      <small>完整 {month.validDays} / 30 天 · 多腿 {month.total.longCount} 笔 · 空腿 {month.total.shortCount} 笔</small>
    </div>
    {month.validDays < 30 && <small className="cx-warn">{month.reason}。缺日断线，各段从零起算。</small>}
    <CarryPlot data={data} />
    {!stale && !failure && <Payback pair={vm.activePair} state={state} mean={complete ? month.meanDayPercent : null}
      waiting={vm.unavailable || status !== 'ready'} />}
  </>;
}

export function CrossExCarry(props: Props) {
  const { vm, state } = props;
  const request = carryRequest(vm.activePair, state.market, vm.now);
  if (!request) return null;
  return <CarryDetails request={request} {...props} />;
}

function CarryDetails({ request, ...props }: Props & { request: CarryRequest }) {
  const { vm, state } = props;
  const [open, setOpen] = useState(false);
  const requestKey = JSON.stringify(request);
  const scope = JSON.stringify([state.sessionScope, state.bindingVersion, vm.activeKey, requestKey]);
  const firstLong = vm.activePair.legA.side === 'LONG';
  return <details className="cx-carry" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>历史已结算净资金费差 <small>市场参考 · 不计入账户收益</small></summary>
    {open && <div className="cx-carry-body">
      <div className="cx-carry-amounts">
        <span>{firstLong ? 'A' : 'B'} 多 · {request.history.longKey}</span>
        <span>{firstLong ? 'B' : 'A'} 空 · {request.history.shortKey}</span>
      </div>
      <History key={scope} scope={scope} requestKey={requestKey} {...props} />
    </div>}
  </details>;
}
