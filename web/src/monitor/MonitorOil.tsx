import { useListFilters } from '../shared/use-list-filters.ts';
import { Activity, ArrowDownRight, ArrowUpRight, ChevronDown, Clock3, Info, MoveRight, RefreshCw } from 'lucide-react';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { OIL_CANDLE_MS, oilSpread } from '../../../src/vendor/oil-market.mjs';
import { SpreadChart, date, stamp } from './MonitorChart.tsx';
import { dailyPoints, rangeGaps, ranges, selectRange, type ChartMode, type Point } from './monitor-history.ts';
import { OIL_SPREAD_CHART, OIL_WARMUP_DAYS, oilQuote, type OilQuote } from './monitor-oil.ts';
import type { createMonitorCandleReader } from './monitor-candle-cache.ts';
import { oilCandles, useMonitorCandles } from './use-monitor-candles.ts';
import { ExchangeComparison } from './MonitorExchanges.tsx';
import { OilFundingPanel } from './MonitorFunding.tsx';
import { AlertSettings } from './MonitorAlerts.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { mainQuoteDisplay, mainQuoteRetention, monitorReadError } from './monitor-display.ts';
import { useFills } from './MonitorTrades.tsx';
import { DetailLayout, RelatedPositions } from './MonitorRelated.tsx';
import type { VenueSpreads } from './monitor-related.ts';

const QUOTE_PATH = '/api/monitor/oil/quote';
const QUOTE_MS = 10_000, READ_TIMEOUT_MS = 10_000;
const EMPTY_POINTS: Point[] = [];
const usdt = (v: number | null | undefined) => v == null ? '—' : v.toFixed(3);
const signedUsdt = (v: number | null | undefined) => v == null ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(3)}`;
const observation = (value: string) => value.length > 10 ? stamp(value) : value.replaceAll('-', '.');

export interface DualLegMonitorStats { mean: number; min: number; max: number }
type MainQuote = Parameters<typeof mainQuoteRetention.fresh>[0];
type MonitorCandleData = { windowDays: number | null; points: Point[]; fetchedAt: string; status: string; lastError?: string | null };

/** Shared dual-leg monitor detail panel shell used by OilPanel and HynixPanel. */
export function DualLegMonitorPanel<Q extends MainQuote, D extends MonitorCandleData>({
  market, quotePath, parseQuote, candles, warmupDays, defaultRange, defaultMode,
  errorPrefix, errorFallback, chartConfig, chartFootnote, statValue, extraNotices,
  eyebrow, title, smallTag, subtitle, statusRight,
  renderMetrics, renderFunding, recentSubtitle, recentHead, recentColSpan, renderRecentRow,
  methodPanel, renderSource, footerLeft, onExpired,
}: {
  market: 'oil' | 'hynix';
  quotePath: string;
  parseQuote: (raw: unknown) => Q;
  candles: ReturnType<typeof createMonitorCandleReader<D>>;
  warmupDays: number;
  defaultRange: number | null;
  defaultMode: ChartMode;
  errorPrefix: string;
  errorFallback: string;
  chartConfig: Parameters<typeof SpreadChart>[0]['config'];
  chartFootnote: string;
  statValue: (point: Point) => number;
  extraNotices: (points: Point[], chartPoints: Point[]) => readonly string[];
  eyebrow: ReactNode;
  title: string;
  smallTag: string;
  subtitle: string;
  statusRight: string;
  renderMetrics: (ctx: { quote: Q | null; stats: DualLegMonitorStats | null; rangeLabel: string | undefined }) => ReactNode;
  renderFunding: (ctx: { range: number | null; onRangeChange: (range: number | null) => void; currentQuote: Q | null }) => ReactNode;
  recentSubtitle: string;
  recentHead: ReactNode;
  recentColSpan: number;
  renderRecentRow: (point: Point) => ReactNode;
  methodPanel: ReactNode;
  renderSource: (data: D | null) => ReactNode;
  footerLeft: string;
  onExpired: () => void;
}) {
  const [{ requestedRange, mode }, changeChart] = useListFilters('monitor.' + market, {
    requestedRange: [defaultRange, ...ranges.map(item => item.days)], mode: [defaultMode, ...chartConfig.modes],
  });
  const setRange = (requestedRange: number | null) => changeChart({ requestedRange });
  const [details, setDetails] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const quoteLive = useLiveResource<Q>(quotePath, { intervalMs: QUOTE_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseQuote, retain: mainQuoteRetention, onExpired });
  const candleLive = useMonitorCandles(candles, requestedRange, warmupDays, onExpired, quoteLive.error);
  const { data, range } = candleLive;
  const quote = quoteLive.data;
  const quoteDisplay = mainQuoteDisplay(quoteLive, QUOTE_MS);
  const error = monitorReadError(candleLive.error, data !== null, errorFallback);
  const loading = refreshing || (quote === null && quoteLive.error === null) || (data === null && candleLive.error === null);
  const { refresh: refreshQuote } = quoteLive, { refresh: refreshCandles } = candleLive;
  const refresh = useCallback(() => {
    setRefreshing(true);
    void Promise.all([refreshQuote(), refreshCandles()]).finally(() => setRefreshing(false));
  }, [refreshQuote, refreshCandles]);
  const chartPoints = data ? data.points : EMPTY_POINTS;
  const points = useMemo(() => selectRange(chartPoints, range), [chartPoints, range]);
  const stats = useMemo(() => {
    if (!points.length) return null;
    let sum = 0, min = Infinity, max = -Infinity;
    for (const point of points) { const v = statValue(point); sum += v; min = Math.min(min, v); max = Math.max(max, v); }
    return { mean: sum / points.length, min, max };
  }, [points, statValue]);
  const recent = useMemo(() => dailyPoints(points).slice(-6).reverse(), [points]);
  const notices = useMemo(() => extraNotices(points, chartPoints), [points, chartPoints, extraNotices]);
  const historyPending = data === null && !error;
  const trades = useFills(market, onExpired);
  const [venueSpreads, setVenueSpreads] = useState<VenueSpreads>({});
  const rangeLabel = ranges.find(r => r.days === range)?.label;
  return <DetailLayout side={<RelatedPositions market={market} spreads={venueSpreads} onExpired={onExpired} />}>
    <div className="page-heading detail-toolbar"><div className="toolbar-identity"><div className="eyebrow">{eyebrow}</div><h1>{title}<span className="small-tag">{smallTag}</span></h1><p>{subtitle}</p></div><div className="refresh-area"><button type="button" className="refresh-button" onClick={refresh} disabled={loading}><RefreshCw size={15} className={loading ? 'spinning' : ''} aria-hidden="true" />{loading ? '加载行情' : '刷新行情'}</button><span>每 10 秒自动刷新</span></div></div>
    <div className="data-status" role="status"><span className="status-left"><Clock3 size={14} aria-hidden="true" />{quoteDisplay.label}{quote && ` ${date(quote.fetchedAt, true)} ${new Date(quote.fetchedAt).toISOString().slice(11, 19)} UTC`}</span><span className="status-right">{statusRight}</span></div>
    {quoteDisplay.notice && <div className="notice error" role="alert"><Info size={16} aria-hidden="true" />{quoteDisplay.notice}</div>}
    {error && <div className="notice error" role="alert"><Info size={16} aria-hidden="true" />{errorPrefix}{error}{data ? ' 当前保留上次成功加载的数据。' : ''}</div>}
    {candleLive.notice && <div className="notice" role="status"><Info size={16} aria-hidden="true" />{candleLive.notice}</div>}
    {candleLive.cached && data ? <div className="notice"><Info size={16} aria-hidden="true" />图表显示本地缓存，行情采集于 {stamp(data.fetchedAt)}。</div>
      : data?.status === 'snapshot' && <div className="notice"><Info size={16} aria-hidden="true" />K 线采集暂停{data.lastError ? `（${data.lastError}）` : ''}，图表展示 {stamp(data.fetchedAt)} 保存的行情。</div>}
    {notices.map(text => <div className="notice" key={text}><Info size={16} aria-hidden="true" />{text}</div>)}
    <div className="hynix-chart-group"><section className="metrics readout" aria-label="最新价差概览">{renderMetrics({ quote, stats, rangeLabel })}</section>
    <SpreadChart data={chartPoints} loading={historyPending} range={range} onRangeChange={setRange} mode={mode} onModeChange={mode => changeChart({ mode })} config={chartConfig} trades={trades} tradeMarket={market} />
    <p className="chart-footnote"><Info size={13} aria-hidden="true" />{chartFootnote}</p></div>
    <ExchangeComparison market={market} onExpired={onExpired} onSpreads={setVenueSpreads} />
    {renderFunding({ range: requestedRange, onRangeChange: setRange, currentQuote: quoteDisplay.current ? quote : null })}
    <AlertSettings market={market} onExpired={onExpired} />
    <div className="bottom-grid"><section className="table-panel"><div className="section-heading"><h2>近期观察</h2><span>{recentSubtitle}</span></div><div className="table-scroll"><table><thead>{recentHead}</thead><tbody>{recent.map(renderRecentRow)}{!recent.length && <tr><td colSpan={recentColSpan} className="empty-table">{historyPending ? '正在加载记录…' : '暂无记录'}</td></tr>}</tbody></table></div></section>
    {methodPanel}</div>
    <section className="source-panel"><button type="button" className="source-toggle" aria-expanded={details} onClick={() => setDetails(!details)}><span><Info size={16} aria-hidden="true" />数据来源与覆盖范围</span><ChevronDown size={17} className={details ? 'rotated' : ''} aria-hidden="true" /></button>{details && renderSource(data)}</section>
    <footer><span>{footerLeft}<span className="footer-divider">·</span>同口径，看价差。</span><span>Binance 永续合约数据<span className="footer-divider">/</span>所有时间为 UTC</span></footer>
  </DetailLayout>;
}

const oilStat = (point: Point) => point.spread;
const oilNotices = (points: Point[]): string[] => {
  const missing = rangeGaps(points, OIL_CANDLE_MS).missing;
  return missing > 0 ? [`缺少 ${missing.toLocaleString()} 根共同 15 分钟 K 线，缺口处曲线断开。`] : [];
};

// The oil spread on the monitor page, laid out as the workbench's modules/monitor/app/oil-panel.tsx (9c652bc) inside the
// hub, where its top bar is hidden; the exchange comparison (M-2c) sits under the chart, the settled funding (M-2d) under
// it, sharing the chart's range.
export function OilPanel({ onExpired }: { onExpired: () => void }) {
  return <DualLegMonitorPanel<OilQuote, NonNullable<ReturnType<typeof oilCandles.peek>>>
    market="oil" quotePath={QUOTE_PATH} parseQuote={oilQuote} candles={oilCandles} warmupDays={OIL_WARMUP_DAYS}
    defaultRange={7} defaultMode="spread" errorPrefix="历史更新中断：" errorFallback="15 分钟 K 线校验失败，将在下一轮自动重试。"
    chartConfig={OIL_SPREAD_CHART} chartFootnote="缺失时段曲线断开，不补 0 · 采样 15 分钟"
    statValue={oilStat} extraNotices={oilNotices}
    eyebrow={<>BRENT / WTI <span>/</span> BZUSDT · CLUSDT</>} title="原油价差" smallTag="4 月 1 日以来"
    subtitle="布伦特 − WTI · Binance 永续合约 15 分钟 K 线" statusRight="USDT · 每桶标记价格"
    renderMetrics={({ quote, stats, rangeLabel }) => {
      const spread = quote ? oilSpread(quote.brent.markPx, quote.wti.markPx) : null;
      const direction = spread === null || spread >= 0 ? 'positive' : 'negative';
      return <>
        <article className="metric primary-metric"><div className="metric-label">当前价差<Activity size={16} aria-hidden="true" /></div><div className={`metric-value ${direction}`}>{signedUsdt(spread)}</div><div className="metric-foot">布伦特 − WTI <span>· USDT / 桶</span></div></article>
        <article className="metric"><div className="metric-label"><span className="legend-dot adr" />布伦特<span className="ticker">BZUSDT</span></div><div className="metric-value">{usdt(quote?.brent.markPx)}</div><div className="metric-foot">标记价格 <span>· USDT / 桶</span></div></article>
        <article className="metric"><div className="metric-label"><span className="legend-dot ordinary" />WTI<span className="ticker">CLUSDT</span></div><div className="metric-value">{usdt(quote?.wti.markPx)}</div><div className="metric-foot">标记价格 <span>· USDT / 桶</span></div></article>
        <article className="metric"><div className="metric-label">区间平均价差<span className="ticker">{rangeLabel}</span></div><div className="metric-value">{signedUsdt(stats?.mean)}</div><div className="metric-foot">{stats ? `${signedUsdt(stats.min)} 至 ${signedUsdt(stats.max)} USDT / 桶` : '等待行情数据'}</div></article>
      </>;
    }}
    renderFunding={({ range, onRangeChange, currentQuote }) => <OilFundingPanel range={range} onRangeChange={onRangeChange} quote={currentQuote} onExpired={onExpired} />}
    recentSubtitle="每日最后共同 15 分钟 K 线 · 起点 UTC" recentHead={<tr><th>日期</th><th>布伦特</th><th>WTI</th><th>价差</th></tr>} recentColSpan={4}
    renderRecentRow={p => <tr key={p.time}><td>{date(p.time, true)}<small>{new Date(p.time).toISOString().slice(11, 16)}</small></td><td>{usdt(p.adr)}</td><td>{usdt(p.equivalent)}</td><td><span className={`premium-pill ${p.spread >= 0 ? 'positive' : 'negative'}`}>{p.spread >= 0 ? <ArrowUpRight size={13} aria-hidden="true" /> : <ArrowDownRight size={13} aria-hidden="true" />}{signedUsdt(p.spread)}</span></td></tr>}
    methodPanel={<aside className="method-panel"><div className="section-heading"><h2>如何比较</h2><span className="info-icon"><Info size={17} aria-hidden="true" /></span></div><div className="conversion"><div><span className="instrument-label">布伦特原油</span><strong>1 <small>桶</small></strong><span>BZUSDT · Binance</span></div><MoveRight size={22} aria-hidden="true" /><div><span className="instrument-label">WTI 原油</span><strong>1 <small>桶</small></strong><span>CLUSDT · Binance</span></div></div><div className="formula"><span>价差</span><code>布伦特 − WTI（USDT / 桶）</code></div><p className="method-note">正数表示布伦特较贵。做空价差对应空布伦特、多 WTI；等桶数配仓时，每桶价格损益等于价差变化，资金费另行计算。两条行情均为 USDT 计价的永续合约，价差包含合约基差。</p><div className="listing-note"><span>历史起点</span><b>2026.04.01</b></div></aside>}
    renderSource={data => <div className="source-content"><div><h3>行情来源</h3><p>Binance U 本位永续合约 BZUSDT（布伦特）与 CLUSDT（WTI），按 USDT/桶报价。服务后台每 10 秒读取一次实时报价，使用标记价格，时间标注为交易所给出的报价时刻；两腿报价时刻相差超过 15 秒时本轮作废。历史图每 60 秒检查更新，使用两合约同一 UTC 时段已收盘的 15 分钟 K 线收盘价，仅匹配双方都有报价的时段；不补齐缺失报价。图中时间为该 K 线起点。</p><a href="https://www.binance.com/en/futures/BZUSDT" target="_blank" rel="noopener noreferrer">BZUSDT <ArrowUpRight size={13} aria-hidden="true" /></a><a className="second-source" href="https://www.binance.com/en/futures/CLUSDT" target="_blank" rel="noopener noreferrer">CLUSDT <ArrowUpRight size={13} aria-hidden="true" /></a><a className="second-source" href="https://www.binance.com/en/support/faq/detail/360033525031" target="_blank" rel="noopener noreferrer">资金费规则 <ArrowUpRight size={13} aria-hidden="true" /></a></div><div><h3>历史覆盖</h3><p>从 2026 年 4 月 1 日回补，后台持续保存到 monitor.sqlite 并与新 K 线合并展示，最多保留 400 天。{data ? `当前共同可用行情 ${observation(data.coverage.firstCommonObservation)} 至 ${observation(data.coverage.lastCommonObservation)}，共 ${data.coverage.pairedObservationRows.toLocaleString()} 根；取数时间：${stamp(data.fetchedAt)}。` : '正在检查历史覆盖范围。'} 合约换月按 Binance 展期规则处理。</p><a href="https://www.binance.com/en/support/faq/detail/0675298e133640f48aab7e3bb4ae1d38" target="_blank" rel="noopener noreferrer">展期规则 <ArrowUpRight size={13} aria-hidden="true" /></a><a className="second-source" href="https://www.binance.com/en/support/announcement/detail/e7a10ca855524655ab3dea73add40ef4" target="_blank" rel="noopener noreferrer">合约规格 <ArrowUpRight size={13} aria-hidden="true" /></a></div></div>}
    footerLeft="OIL / SPREAD" onExpired={onExpired}
  />;
}
