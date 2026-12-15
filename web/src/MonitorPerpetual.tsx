import { Activity, Bell, ChartNoAxesCombined, Check, Star, ChevronDown, ChevronLeft, ChevronRight, RefreshCw, Search, SlidersHorizontal, X } from 'lucide-react';
import { Fragment, lazy, Suspense, useDeferredValue, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
// perpetual.css first: the detail components' own styles load after it, as in the workbench (they are lazy chunks there).
import './perpetual.css';
import { LazyBoundary } from './LazyBoundary.tsx';
import { ApiError } from './api.ts';
import { useLiveResource } from './use-live-resource.ts';
import { usePerpetualFeed } from './use-perpetual-feed.ts';
import { usePerpetualFx } from './use-perpetual-fx.ts';
import { usePerpetualMarketMetrics } from './use-perpetual-market-metrics.ts';
import { usePerpetualFundingHistory } from './use-perpetual-funding-history.ts';
import { usePerpetualScannerData } from './use-perpetual-scanner-data.ts';
import { usePerpetualQuality } from './use-perpetual-quality.ts';
import { fundingReferencePrice, rankingBasis, staleConversion } from './perpetual-preview.ts';
import { evaluateOpportunityQuality, pairQualityHistory, qualityPairKey, type OpportunityQuality, type PairQualityHistory } from '../../src/vendor/perpetual-quality.ts';
import { compileScannerRanges, evaluateScannerRanges, parseScannerRangeInputs, type ScannerRangeId, type ScannerRangeInputs } from './perpetual-scanner-filters.ts';
import { ScannerRangeFilters } from './PerpetualScannerFilters.tsx';
import { createScannerDataPairSelector, scannerDataHistoryForPair } from '../../src/vendor/perpetual-scanner-data.ts';
import { fundingWindowTotal, type PerpetualFundingLeg } from '../../src/vendor/perpetual-funding-history.ts';
import type { PerpetualMarketMetricsLeg } from '../../src/vendor/perpetual-market-metrics.ts';
import { scannerCapitalMetrics } from './perpetual-capital.ts';
import { nextScannerSort, parseScannerSort, scannerSortRequirements, sortScannerRows, type ScannerSort, type ScannerSortColumn } from './perpetual-scanner-sort.ts';
import { DEFAULT_CAPITAL_ASSUMPTIONS, normalizeCapitalAssumptions, parseCapitalAssumptions, type CapitalAssumptions } from '../../src/vendor/capital-metrics.mjs';
import { defaultQualityBudget, parseQualityBudget } from '../../src/vendor/perpetual-fees.ts';
import { estimatePerpetualHoldingScenario } from './perpetual-opportunity.ts';
import { NativeSpreadImportButton, type NativeSpreadImportOptions } from './NativeSpreadImportButton.tsx';
import { perpetualChartUrl, readPerpetualChartSelection, type PerpetualChartSelection } from './perpetual-chart-state.ts';
import { perpetualWorkspaceLink, withoutMonitorLink, type PerpetualWorkspace } from './monitor-link.ts';
import { classifyPerpetualQuote, createPerpetualQuoteSelector, createPerpetualRankingSelector, defaultPerpetualFilters, normalizedFunding8h, parsePerpetualPreferences, perpetualSpreadKey, quotePriceTime, type PerpetualFilters, type PerpetualSpread } from '../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange, PerpetualPairMode, PerpetualPriceMode, PerpetualQuote, PerpetualSnapshot } from '../../src/vendor/perpetual-types.ts';
import { SCANNER_CATEGORIES, SCANNER_COLUMNS, annualizedFundingPercent, defaultScannerPreferences, parseScannerPreferences, scannerPairCategory, scannerQuoteCategory, type ScannerCategoryId, type ScannerColumnId, type ScannerPreferences } from './perpetual-scanner.ts';
import { ScannerFundingRate, ScannerHistory, ScannerLeg, ScannerMarketMetric, ScannerMenu, scannerPercent, scannerPolarity } from './perpetual-scanner-parts.tsx';
import { RelatedPositions } from './MonitorRelated.tsx';
import { groupScannerRows, SCANNER_GROUP_PAGE_SIZE, SCANNER_ROW_BUDGET, type ScannerRowGroup, formatBreakEvenHours, formatRunDuration, fundingStabilityView, normalizeScannerPrincipal, parseScannerPrincipal } from './perpetual-scanner.ts';
import {
  PERPETUAL_VAR_PREFS_KEY,
  VARIATIONAL_EXCHANGE_ID,
  VARIATIONAL_EXCHANGE_NAME,
  defaultVarFundingPreferences,
  isVariationalRow,
  matchesVarStabilityFilter,
  mergeEffectiveMetrics,
  parseVarFundingPreferences,
  partitionMetricPairsForBackend,
  synthesizeVariationalSpreads,
  type VarFundingPreferences,
  type VarPairMeta,
} from './perpetual-variational.ts';
import {
  FUNDING_HISTORY_WINDOWS,
  VAR_SCREENER_FUNDING_STATS_PATH,
  VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
  VAR_SCREENER_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
  formatBps,
  formatFunding,
  formatPayback,
  parseVarFundingStats,
  parseVarScreener,
  stabilityGradeLabel,
  varFundingStatsRetention,
  varScreenerRetention,
  type StabilityFilter,
  type VarScreenerFundingStatsView,
  type VarScreenerView,
} from './var-screener.ts';

const PerpetualHealth = lazy(() => import('./PerpetualHealth.tsx'));
const PerpetualAlerts = lazy(() => import('./PerpetualAlerts.tsx'));
const QualityEvidence = lazy(() => import('./PerpetualQuality.tsx').then(m => ({ default: m.QualityEvidence })));
const PerpetualFeeSettings = lazy(() => import('./PerpetualFeeSettings.tsx'));
const PerpetualExecution = lazy(() => import('./PerpetualExecution.tsx').then(m => ({ default: m.PerpetualExecution })));
const PerpetualExit = lazy(() => import('./PerpetualExit.tsx'));
const PerpetualManualPairs = lazy(() => import('./PerpetualManualPairs.tsx'));
const PerpetualPreferencesTransfer = lazy(() => import('./PerpetualPreferencesTransfer.tsx'));

function QualityCell({ quality, pairLabel, onInspect }: { quality: OpportunityQuality; pairLabel: string; onInspect: () => void }) {
  return <button type="button" className={`perp-quality-grade ${quality.grade}`} aria-label={`查看 ${pairLabel} 聚合质量依据：${quality.label}${quality.score === null ? "" : `，${quality.score} 分`}，数据覆盖 ${quality.coverage}%`} onClick={onInspect}>
    <strong>{quality.label}<b>{quality.score === null ? "—" : quality.score}<small>{quality.score === null ? "" : "/100"}</small></b></strong>
    <span>数据覆盖 {quality.coverage}%</span>
    <span className="perp-quality-signals">{Object.entries(quality.profiles).map(([key, profile]) => <span key={key} className={profile.status} title={profile.detail}>{profile.label}</span>)}</span>
  </button>;
}
// Ported from modules/monitor/app/perpetual-panel.tsx at workbench 7745181.
type DetailTab = "execution" | "quality" | "exit" | "quotes";

const scannerPreferencesKey = "market-monitor:perpetual-scanner:v1";
const scannerRangesKey = "market-monitor:perpetual-scanner-ranges:v1";
const scannerSortKey = "market-monitor:perpetual-scanner-sort:v1";
const capitalAssumptionsKey = "market-monitor:perpetual-capital-assumptions:v1";
const principalKey = "market-monitor:perpetual-principal:v1";
const sortableScannerColumns = new Set<string>(["fundingSpread", "annualized", "volume", "openInterest", "quote", "spread", "capital", "roc", "history24h", "history7d", "history30d"]);
const preferencesKey = "market-monitor:perpetual:v1";
const qualityBudgetKey = "market-monitor:perpetual-quality-budget:v1";
const pageSize = 30;
// Keep the comparison fields in view before the wider set of optional metrics.
const primaryColumns: readonly ScannerColumnId[] = ["pair", "spread", "fundingSpread", "quote"];
const rankColumns = [
  ...primaryColumns.map(id => SCANNER_COLUMNS.find(column => column.id === id)!),
  { id: "tradeEntry" } as const,
  ...SCANNER_COLUMNS.filter(column => !primaryColumns.includes(column.id)),
];
const emptyQuotes: PerpetualQuote[] = [];
const emptyExchanges: PerpetualExchange[] = [];
const emptySpreads: PerpetualSpread[] = [];
const emptyRanking = { ranking: emptySpreads, equityReviews: [] as string[] };
const exchangeLabels = { connecting: "连接中", live: "实时", stale: "已过期", error: "连接异常", disabled: "未启用" };
const clockFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const delistingFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const stamp = (value: number | null | undefined) => value && Number.isFinite(value) ? clockFormat.format(value) : '—';
const percent = (value: number | null, digits = 3) => value === null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}%`;
const ageListeners = new Set<() => void>();
let ageTimer: ReturnType<typeof setInterval> | undefined;
function subscribeAge(listener: () => void) {
  ageListeners.add(listener);
  ageTimer ??= setInterval(() => { if (!document.hidden) ageListeners.forEach(update => update()); }, 1000);
  return () => {
    ageListeners.delete(listener);
    if (!ageListeners.size) { clearInterval(ageTimer); ageTimer = undefined; }
  };
}
function QuoteAge({ at, readNow }: { at: number; readNow: () => number }) {
  const seconds = useSyncExternalStore(subscribeAge, () => Math.max(0, Math.floor((readNow() - at) / 1000)));
  return <>{seconds} 秒前</>;
}
const delistingDue = (quote: PerpetualQuote, now: number) => typeof quote.delistingAt === "number" && quote.delistingAt > 0 && quote.delistingAt <= now;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const priceFormats = [2, 4, 6, 12].map(maximumFractionDigits => new Intl.NumberFormat('en-US', { maximumFractionDigits }));
function price(value: number | null) {
  if (value === null || !Number.isFinite(value) || value <= 0) return '—';
  if (value < 0.00000001) return value.toExponential(4);
  return priceFormats[value >= 1000 ? 0 : value >= 1 ? 1 : value >= 0.01 ? 2 : 3]!.format(value);
}
function pairName(key: string) {
  try { const [base, long, short] = JSON.parse(key) as string[]; return `${base} · 多 ${long} / 空 ${short}`; }
  catch { return key; }
}


function DelistingNotice({ quote, now }: { quote: PerpetualQuote; now: number }) {
  if (!quote.delisting) return null;
  const at = typeof quote.delistingAt === 'number' && Number.isFinite(quote.delistingAt) && quote.delistingAt > 0 ? quote.delistingAt : null;
  const due = at !== null && now >= at;
  return <div className={`perp-delisting${due ? ' is-due' : ''}`}>
    <span className="perp-delisting-label">{due ? '已到下架时间' : '即将下架'}</span>
    <span className="perp-delisting-time">{at === null ? '下架时间待公布' : <><time dateTime={new Date(at).toISOString()}>{delistingFormat.format(at)}</time> <span className="perp-delisting-zone">北京时间</span></>}</span>
  </div>;
}

// From the workbench's perpetual-panel.tsx FundingHistory (commit c84ba27), unchanged.
const fundingHistoryStatus = { pending: '采集中', partial: '历史不足', stale: '已过期', error: '更新失败', unsupported: '不支持', ready: '' };
function FundingHistory({ long, short, now }: { long: PerpetualFundingLeg | undefined; short: PerpetualFundingLeg | undefined; now: number }) {
  const windows = ([24, 72, 168, 720] as const).map(hours => fundingWindowTotal(long, short, hours, now));
  const asOf = windows[0].asOf;
  return <div className="perp-funding-history" aria-label="历史已结算资金费累计">
    <dl>{windows.map(window => <div key={window.hours} data-history-hours={window.hours}>
      <dt>过去 {window.hours / 24} 天</dt><dd className={window.netPercent !== null && window.netPercent < 0 ? 'negative' : window.netPercent !== null && window.netPercent > 0 ? 'positive' : ''}>{percent(window.netPercent, 4)}</dd>
      {window.status !== 'ready' ? <small title={window.reason}>{fundingHistoryStatus[window.status]}</small> : null}
    </div>)}</dl>
    <small className="perp-funding-history-time">{asOf === null ? '等待历史结算' : <>截止 <time dateTime={new Date(asOf).toISOString()}>{delistingFormat.format(asOf)}</time></>}</small>
    <details><summary>双腿累计与次数</summary>{windows.map(window => <div key={window.hours} className="perp-funding-history-evidence">
      <strong>过去 {window.hours / 24} 天</strong>
      <span>多腿费率累计 {percent(window.longPercent, 4)} · {window.longCount} 次</span>
      <span>空腿费率累计 {percent(window.shortPercent, 4)} · {window.shortCount} 次</span>
      {window.reason ? <small>{window.reason}</small> : null}
    </div>)}<p>净累计 = 空腿 − 多腿；按单腿等名义本金，不复利、不含交易成本，不代表账户实赚。截止时间为北京时间。</p></details>
  </div>;
}

function QuoteDetails({ quotes, venues, mode, now, staleAfterMs, standalone = false }: { quotes: PerpetualQuote[]; venues: Map<string, PerpetualExchange>; mode: PerpetualPriceMode; now: number; staleAfterMs: number; standalone?: boolean }) {
  return <div className={`perp-detail ${standalone ? "perp-all-quotes" : ""}`}>{!standalone ? <div className="perp-detail-heading"><strong>各平台报价</strong><span>按交易所展示，过期报价仅供核对</span></div> : null}
    <div className="perp-detail-scroll"><table><thead><tr><th>币种 / 交易所 / 合约</th><th>买一 / 卖一</th><th>标记价</th><th>资金费 / 原周期</th><th>折算 / 8h</th><th>下次结算</th><th>价格状态</th></tr></thead>
      <tbody>{quotes.map(quote => {
        const venue = venues.get(quote.exchange);
        const freshness = classifyPerpetualQuote(quote, mode, now, staleAfterMs);
        const fresh = venue?.status === "live" && freshness === "fresh";
        const priceTime = quotePriceTime(quote, mode);
        const normalized = normalizedFunding8h(quote, now);
        return <tr key={`${quote.exchange}:${quote.symbol}:${quote.quoteCurrency}`} className={fresh ? undefined : "perp-quote-stale"}>
          <th scope="row" className="perp-quote-identity"><strong>{quote.displayBase ?? quote.base}</strong><span>{venue?.name ?? quote.exchange}</span><small>{quote.symbol} · {quote.quoteCurrency}</small>{quote.comparable === false ? <small className="perp-unit-note">独立合约 · 不参与跨所排行</small> : null}{quote.contractUnit || quote.collateralCurrency ? <small>{quote.contractUnit ? `单位 ${quote.contractUnit}` : ""}{quote.collateralCurrency ? ` · 抵押 ${quote.collateralCurrency}` : ""}</small> : null}<DelistingNotice quote={quote} now={now}/></th>
          <td data-label="买一 / 卖一">{price(quote.bid)} / {price(quote.ask)}<small>{quote.quoteCurrency}</small></td>
          <td data-label="标记价">{price(quote.mark)}<small>{quote.quoteCurrency}</small></td>
          <td data-label="资金费 / 原周期">{normalized === null ? "—" : percent(quote.fundingRate! * 100, 4)}<small>{quote.fundingIntervalHours ? `每 ${quote.fundingIntervalHours}h` : "周期未知"}</small></td>
          <td data-label="折算 / 8h">{normalized === null ? "—" : percent(normalized * 100, 4)}</td>
          <td data-label="下次结算">{stamp(quote.nextFundingAt)}<small>北京时间</small></td>
          <td data-label="价格状态">{fresh ? "有效" : freshness === "stale" ? "已过期" : freshness === "unavailable" ? mode === "book" ? "暂无有效盘口" : "暂无标记价" : "平台未在线"}<small>{stamp(priceTime)} · {quote.transport.toUpperCase()}</small></td>
        </tr>;
      })}</tbody></table></div>
  </div>;
}
const PerpetualChart = lazy(() => import('./PerpetualChart.tsx'));
const PerpetualHolding = lazy(() => import('./PerpetualHolding.tsx'));
const PerpetualTrend = lazy(() => import('./PerpetualTrend.tsx'));

function fundingDifference(row: PerpetualSpread, now: number) {
  const long = normalizedFunding8h(row.long, now), short = normalizedFunding8h(row.short, now);
  return long === null || short === null ? null : short - long;
}

function QuotePreview({ row, venues, now, stale, paused, mode, funding, slippage, history, historyError, staleAfterMs, varStaleAfterMs,
  favorite, onFavorite, onInspect, onChart, onAlert }: {
  row: PerpetualSpread;
  venues: Map<string, PerpetualExchange>;
  now: number;
  stale: boolean;
  paused: boolean;
  mode: PerpetualPriceMode;
  funding: boolean;
  slippage: number;
  staleAfterMs: number;
  varStaleAfterMs: number;
  history?: PairQualityHistory;
  historyError: string | null | undefined;
  favorite: boolean;
  onFavorite: () => void;
  onInspect: () => void;
  onChart: () => void;
  onAlert: () => void;
}) {
  const varPair = isVariationalRow(row);
  const carry = fundingDifference(row, now);
  const fundingPct = carry === null ? null : carry * 100;
  const mark = mode === "mark";
  const hasNet = !varPair && !mark && finite(row.netSpreadPercent);
  const grossLabel = mark ? "标记价差" : "开仓毛价差";
  const mainLabel = funding ? "资金费差 / 8h" : hasNet ? "净价差" : grossLabel;
  const mainValue = funding ? fundingPct : hasNet ? row.netSpreadPercent! : row.spreadPercent;
  const showTrend = paused && !varPair;
  const quoteUnit = row.crossCurrency ? `${row.long.quoteCurrency} · ${row.short.quoteCurrency}` : row.long.quoteCurrency;
  return <aside className="scanner-preview" id="perp-preview" aria-label="组合快速查看" tabIndex={-1}>
    <header>
      <h2>{row.base} <span>/ {quoteUnit}</span></h2>
      <button type="button" className={`perp-star${favorite ? " is-favorite" : ""}`} aria-label={favorite ? "移除当前组合自选" : "收藏当前组合"} aria-pressed={favorite} onClick={onFavorite}><Star size={18} fill={favorite ? "currentColor" : "none"}/></button>
    </header>
    <div className="scanner-preview-value">
      <span>{mainLabel}</span>
      <strong className={stale ? "is-stale" : scannerPolarity(mainValue)}>{percent(mainValue, funding ? 4 : 3)}</strong>
    </div>
    <div className="scanner-preview-source">
      <span className={stale || paused ? "is-warning" : ""}>{paused ? "列表已暂停" : "本页首行"}{stale ? " · 已过期，仅供核对" : ""}</span>
      <span>{varPair ? "资金费" : "报价"} {stamp(row.updatedAt)}</span>
    </div>
    {showTrend ? <LazyBoundary key={perpetualSpreadKey(row)} what="价差走势" className="perp-notice">
      <Suspense fallback={<p role="status">正在加载价差走势…</p>}>
        <PerpetualTrend history={history} now={now} crossCurrency={row.crossCurrency} error={historyError}/>
      </Suspense>
    </LazyBoundary> : null}
    <div className="scanner-preview-legs">
      {(["long", "short"] as const).map(side => {
        const quote = row[side];
        const reference = varPair ? fundingReferencePrice(quote, mode, side === "long" ? "buy" : "sell", now,
          quote.exchange === VARIATIONAL_EXCHANGE_ID ? varStaleAfterMs : staleAfterMs) : side === "long" ? row.buyPrice : row.sellPrice;
        const label = quote.exchange === VARIATIONAL_EXCHANGE_ID || mark ? "标记" : varPair ? "参考" : side === "long" ? "卖一" : "买一";
        return <div key={side}>
          <ScannerLeg quote={quote} name={venues.get(quote.exchange)?.name ?? quote.exchange} side={side} now={now}/>
          <span>{label}</span>
          <strong>{price(reference)} <small>{reference === null ? '无有效价格' : quote.quoteCurrency}</small></strong>
        </div>;
      })}
    </div>
    <dl>
      {!varPair ? <><dt>{grossLabel}{row.fxAdjusted ? " · 已换汇" : ""}</dt><dd className={scannerPolarity(row.spreadPercent)}>{percent(row.spreadPercent)}</dd></> : null}
      {hasNet ? <>
        <dt>双腿往返手续费</dt><dd>{finite(row.roundTripFeePercent) ? `${row.roundTripFeePercent.toFixed(3)}%` : "—"}</dd>
        <dt>滑点预算</dt><dd>{slippage.toFixed(3)}%</dd>
        <dt>净价差</dt><dd className={scannerPolarity(row.netSpreadPercent!)}>{percent(row.netSpreadPercent!)}</dd>
      </> : null}
      <dt>资金费差 / 8h</dt><dd className={scannerPolarity(fundingPct)}>{scannerPercent(fundingPct)}</dd>
      {funding ? <><dt>资金费预估年化</dt><dd>{percent(annualizedFundingPercent(carry), 1)}</dd></> : null}
    </dl>
    <p className="scanner-preview-note">{varPair ? "Variational 无实时盘口，仅对比资金费。" : mark ? "标记价仅供参考，不计算净价差。" : hasNet ? "净价差未计资金费和退出价差。" : "成本数据不全，暂不估算净价差。"}{row.fxAdjusted ? "换汇手续费另计。" : ""}</p>
    <footer>
      <button type="button" className="perp-refresh" onClick={onInspect}>{paused ? "恢复列表" : varPair || row.crossCurrency ? "暂停看详情" : "暂停看 1h 走势"}</button>
      {!varPair ? <>
        <button type="button" className="perp-refresh" onClick={onChart}><ChartNoAxesCombined size={15} aria-hidden="true"/>K 线</button>
        <button type="button" className="perp-refresh" onClick={onAlert}><Bell size={14} aria-hidden="true"/>设置提醒</button>
      </> : null}
    </footer>
  </aside>;
}

const PerpetualPaper = lazy(() => import('./PerpetualPaper.tsx'));
const FundingRanking = lazy(() => import('./FundingRanking.tsx'));
const PerpetualVarDetail = lazy(() => import('./PerpetualVarDetail.tsx'));
const PerpetualVarQuoteBanner = lazy(() => import('./PerpetualVarDetail.tsx').then(m => ({ default: m.PerpetualVarQuoteBanner })));
const emptyVarMeta = new Map<string, VarPairMeta>();
const emptyVarMetrics: Record<string, PerpetualMarketMetricsLeg> = {};
const VAR_STABILITY_FILTERS: readonly { id: StabilityFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'sufficient', label: '样本充足' },
  { id: 'medium_plus', label: '较稳+' },
  { id: 'high', label: '仅高稳' },
];

export function PerpetualPanel({ onExpired, nativeSpreadAvailable = false, varScreenerAvailable = false }: {
  onExpired: () => void;
  nativeSpreadAvailable?: boolean;
  varScreenerAvailable?: boolean;
}) {
  const [workspace, setWorkspace] = useState<PerpetualWorkspace | "chart">("opportunities");
  const [chartSelection, setChartSelection] = useState<PerpetualChartSelection | null>(null);
  const [chartLinkError, setChartLinkError] = useState("");
  const opportunitiesActive = workspace === "opportunities";
  const marketActive = opportunitiesActive || workspace === "chart";
  const [inspection, setInspection] = useState<{
    key: string;
    previewOnly: boolean;
    base: string;
    snapshot: PerpetualSnapshot;
    ranking: PerpetualSpread[];
    equityReviews: string[];
    page: number;
    varMetaByKey?: Map<string, VarPairMeta>;
    varMetrics?: Record<string, PerpetualMarketMetricsLeg>;
    varRestAt?: number | null;
    varStaleAfterMs?: number;
  } | null>(null);
  const paused = opportunitiesActive && inspection !== null;
  const { data: liveData, connection, error, now, readNow, refresh } = usePerpetualFeed(onExpired, !marketActive || paused);
  const data = paused ? inspection.snapshot : liveData;
  const [filters, setFilters] = useState<PerpetualFilters>(defaultPerpetualFilters);
  const [preferencesReady, setPreferencesReady] = useState(false);
  const [varPrefs, setVarPrefs] = useState<VarFundingPreferences>(defaultVarFundingPreferences);
  const [varPrefsReady, setVarPrefsReady] = useState(false);
  const [scanner, setScanner] = useState<ScannerPreferences>(defaultScannerPreferences);
  const [scannerReady, setScannerReady] = useState(false);
  const [scannerSort, setScannerSort] = useState<ScannerSort | null>(null);
  const [sortReady, setSortReady] = useState(false);
  const [capitalAssumptions, setCapitalAssumptions] = useState<CapitalAssumptions>(() => ({ ...DEFAULT_CAPITAL_ASSUMPTIONS }));
  const [capitalReady, setCapitalReady] = useState(false);
  const [principal, setPrincipal] = useState(() => normalizeScannerPrincipal(undefined));
  const [principalReady, setPrincipalReady] = useState(false);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [view, setView] = useState<"rank" | "quotes">("rank");
  const varModeActive = opportunitiesActive && view === "rank" && filters.sortBy === "funding" && varScreenerAvailable && varPrefs.includeVariational;
  const effectiveScannerSort = useMemo<ScannerSort | null>(
    () => scannerSort?.column === "fundingStability" && !varModeActive ? null : scannerSort,
    [scannerSort, varModeActive],
  );
  const activeSort = useMemo<ScannerSort>(() => effectiveScannerSort ?? { column: filters.sortBy === "funding" ? "fundingSpread" : "spread", direction: "desc" }, [effectiveScannerSort, filters.sortBy]);
  const sortRequirements = useMemo(() => scannerSortRequirements(effectiveScannerSort), [effectiveScannerSort]);
  const [rangeInputs, setRangeInputs] = useState<ScannerRangeInputs>(() => parseScannerRangeInputs({ spread: { min: "0" } }));
  const [rangesReady, setRangesReady] = useState(false);
  const ranges = useMemo(() => compileScannerRanges(rangeInputs), [rangeInputs]);
  const quoteRanges = useMemo(() => compileScannerRanges(parseScannerRangeInputs({ spread: rangeInputs.spread, fundingSpread: rangeInputs.fundingSpread, annualized: rangeInputs.annualized })), [rangeInputs.spread, rangeInputs.fundingSpread, rangeInputs.annualized]);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsVisited, setToolsVisited] = useState(false);
  const visibleColumns = useMemo(() => rankColumns.filter(column => column.id === "tradeEntry" || scanner.columns.includes(column.id)), [scanner.columns]);
  const categorySet = useMemo(() => new Set(scanner.categories), [scanner.categories]);
  const hasColumn = (id: ScannerColumnId) => scanner.columns.includes(id);
  const [qualityBudget, setQualityBudget] = useState(defaultQualityBudget);
  const [qualityBudgetReady, setQualityBudgetReady] = useState(false);
  const [hubPair, setHubPair] = useState<{ longExchange?: string; shortExchange?: string }>({});
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [healthOpen, setHealthOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [alertsVisited, setAlertsVisited] = useState(false);
  const [detailTab, setDetailTab] = useState<DetailTab>("execution");
  const [alertPair, setAlertPair] = useState<PerpetualSpread | null>(null);
  const expanded = paused ? inspection.key : null;
  const expandedBase = paused ? inspection.base : null;
  const [page, setPage] = useState(1);
  const varFeedActive = varModeActive && !paused;
  const varScreenerLive = useLiveResource<VarScreenerView>(VAR_SCREENER_PATH, {
    intervalMs: 20_000,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarScreener,
    retain: varScreenerRetention,
    enabled: varFeedActive,
    onExpired,
  });
  const varStatsPath = `${VAR_SCREENER_FUNDING_STATS_PATH}?window=${varPrefs.stabilityWindow}`;
  const varStatsNeeded = varFeedActive && (
    varScreenerLive.data !== null
    || varPrefs.stabilityFilter !== 'all'
    || effectiveScannerSort?.column === 'fundingStability'
  );
  const varStatsLive = useLiveResource<VarScreenerFundingStatsView>(varStatsPath, {
    intervalMs: VAR_SCREENER_FUNDING_STATS_REFRESH_MS,
    timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS,
    parse: parseVarFundingStats,
    retain: varFundingStatsRetention,
    enabled: varStatsNeeded,
    onExpired,
  });
  const varStatsUnsupported = varStatsLive.error instanceof ApiError && varStatsLive.error.status === 501;
  const varStatsData = varStatsUnsupported ? null : varStatsLive.data;
  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== PERPETUAL_VAR_PREFS_KEY) return;
      setInspection(null);
      try { setVarPrefs(parseVarFundingPreferences(localStorage.getItem(PERPETUAL_VAR_PREFS_KEY))); } catch { /* Storage is optional. */ }
      setVarPrefsReady(true);
    };
    restore();
    window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
  useEffect(() => {
    if (varPrefsReady) {
      try { localStorage.setItem(PERPETUAL_VAR_PREFS_KEY, JSON.stringify(varPrefs)); } catch { /* Storage is optional. */ }
    }
  }, [varPrefs, varPrefsReady]);
  useEffect(() => {
    if (paused && inspection.varMetaByKey?.has(inspection.key) && !varModeActive) {
      setInspection(null);
    }
  }, [paused, inspection, varModeActive]);
  useEffect(() => {
    const restore = () => {
      const params = new URL(window.location.href).searchParams;
      const chart = readPerpetualChartSelection(params);
      if (params.get('perpView') === 'chart') {
        setChartSelection(chart); setChartLinkError(chart ? '' : '图表链接中的合约或时间范围无效，请从套利组合重新选择。');
        setInspection(null); setWorkspace('chart');
        return;
      }
      const view = params.get('perpView');
      setWorkspace(view === 'positions' || view === 'funding-ranking' ? view : 'opportunities');
      setChartLinkError('');
      if (view === 'positions' || view === 'funding-ranking') { setInspection(null); return; }
      const input = Object.fromEntries(['symbol', 'longExchange', 'shortExchange'].flatMap(key => params.has(key) ? [[key, params.get(key)!]] : []));
      const query = input;
      if (Object.values(query).some(value => !/^[A-Za-z0-9._-]{1,48}$/.test(value))) return;
      if (query.symbol) { setFilters(previous => ({ ...previous, search: query.symbol!, favoritesOnly: false, minSpreadPercent: 0 })); setRangeInputs(previous => ({ ...previous, spread: { min: "0", max: "" } })); setInspection(null); setWorkspace('opportunities'); setView('rank'); setPage(1); }
      setHubPair({ longExchange: query.longExchange, shortExchange: query.shortExchange });
    };
    // Preference hydration runs first; URL selection has priority.
    const timer = setTimeout(restore, 0); window.addEventListener('popstate', restore);
    return () => { clearTimeout(timer); window.removeEventListener('popstate', restore); };
  }, []);

  const search = useDeferredValue(filters.search);
  const quotes = data?.quotes ?? emptyQuotes;
  const exchanges = data?.exchanges ?? emptyExchanges;
  const expired = Boolean(data && now - data.generatedAt > data.staleAfterMs);
  const venues = useMemo(() => new Map(exchanges.map(exchange => [exchange.id, exchange])), [exchanges]);
  const selected = useMemo(() => filters.exchanges === null ? null : new Set(filters.exchanges), [filters.exchanges]);
  const favorites = useMemo(() => new Set(filters.favorites), [filters.favorites]);
  const favoritePairs = useMemo(() => new Set(filters.favoritePairs ?? []), [filters.favoritePairs]);
  const { data: fx, error: fxError } = usePerpetualFx(opportunitiesActive && (filters.crossCurrency || (view === "rank" && ranges.valid && (ranges.needsFx || sortRequirements.needsFx))) && !paused, onExpired);
  const netSort = filters.sortBy === "net";
  const fundingSort = filters.sortBy === "funding";
  const selectRanking = useMemo(() => createPerpetualRankingSelector(), []);
  const selectQuotes = useMemo(() => createPerpetualQuoteSelector(), []);
  const selectScannerPairs = useMemo(() => createScannerDataPairSelector(), []);
  const rankingFilters = useMemo(() => ({ ...filters, search, applyNumericThresholds: false }), [filters, search]);
  const varSynthesis = useMemo(() => {
    if (paused || !varModeActive || !data || !now) {
      return { rows: emptySpreads, metaByKey: emptyVarMeta, varMetrics: {}, stale: false, matchedSymbols: 0 };
    }
    return synthesizeVariationalSpreads(data, varScreenerLive.data, varStatsData, rankingFilters, now, qualityBudget);
  }, [paused, varModeActive, data, varScreenerLive.data, varStatsData, rankingFilters, now, qualityBudget]);
  const activeVarMetaByKey = paused ? (inspection.varMetaByKey ?? emptyVarMeta) : varSynthesis.metaByKey;
  const activeVarMetrics = paused ? (inspection.varMetrics ?? emptyVarMetrics) : varSynthesis.varMetrics;
  const activeVarRestAt = paused ? (inspection.varRestAt ?? null) : (varScreenerLive.data?.rest.at ?? null);
  const activeVarStaleAfterMs = paused ? (inspection.varStaleAfterMs ?? 120_000) : (varScreenerLive.data?.rest.staleAfterMs ?? 120_000);
  const allVenues = useMemo(() => {
    if (!varModeActive && !activeVarMetaByKey.size) return venues;
    const map = new Map(venues);
    const varLive = Boolean(varScreenerLive.data && !varSynthesis.stale);
    map.set(VARIATIONAL_EXCHANGE_ID, {
      id: VARIATIONAL_EXCHANGE_ID,
      name: VARIATIONAL_EXCHANGE_NAME,
      kind: "dex",
      status: varLive ? "live" : "stale",
      marketCount: varScreenerLive.data?.items.length ?? 0,
      quoteCount: varSynthesis.matchedSymbols,
      lastMessageAt: activeVarRestAt,
      error: varScreenerLive.error?.message ?? varScreenerLive.data?.rest.error ?? null,
    });
    return map;
  }, [venues, varModeActive, activeVarMetaByKey, varScreenerLive.data, varScreenerLive.error, varSynthesis.stale, varSynthesis.matchedSymbols, activeVarRestAt]);
  const { ranking: fullRanking, equityReviews } = useMemo(() => {
    if (paused) return inspection;
    if (!opportunitiesActive || view !== "rank" || !data || !now) return emptyRanking;
    const baseRanking = varModeActive && varPrefs.onlyVariational
      ? emptySpreads
      : selectRanking(data, rankingFilters, now, qualityBudget, fx);
    const equityReviews = varModeActive && varPrefs.onlyVariational ? [] : selectRanking.equityReviews();
    if (!varModeActive || varSynthesis.rows.length === 0) {
      return { ranking: baseRanking, equityReviews };
    }
    const merged = [...baseRanking, ...varSynthesis.rows];
    merged.sort((a, b) => {
      const av = typeof a.fundingSpread8h === "number" && Number.isFinite(a.fundingSpread8h) ? a.fundingSpread8h : -Infinity;
      const bv = typeof b.fundingSpread8h === "number" && Number.isFinite(b.fundingSpread8h) ? b.fundingSpread8h : -Infinity;
      if (av !== bv) return bv - av;
      const ak = perpetualSpreadKey(a), bk = perpetualSpreadKey(b);
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    return { ranking: merged, equityReviews };
  }, [paused, inspection, opportunitiesActive, view, data, rankingFilters, now, selectRanking, qualityBudget, fx, varModeActive, varPrefs.onlyVariational, varSynthesis.rows]);
  const categoryRanking = useMemo(() => fullRanking.filter(row => {
    if (!categorySet.has(scannerPairCategory(row))) return false;
    if (hubPair.longExchange && row.long.exchange !== hubPair.longExchange) return false;
    if (hubPair.shortExchange && row.short.exchange !== hubPair.shortExchange) return false;
    if (varModeActive && varPrefs.stabilityFilter !== 'all') {
      const meta = activeVarMetaByKey.get(perpetualSpreadKey(row));
      if (!matchesVarStabilityFilter(meta, varPrefs.stabilityFilter)) return false;
    }
    return true;
  }), [fullRanking, hubPair, categorySet, varModeActive, varPrefs.stabilityFilter, activeVarMetaByKey]);
  // Apply inexpensive quote conditions first; the data queue always sees all
  // remaining candidates, before metric/history filtering and pagination.
  const quoteRangeSelection = useMemo(() => {
    if (paused) return { matching: categoryRanking, missing: 0 };
    const matching: PerpetualSpread[] = [];
    let missing = 0;
    for (const row of categoryRanking) {
      const state = evaluateScannerRanges(row, quoteRanges, { now });
      if (state === "match") matching.push(row);
      else if (state === "missing") missing++;
    }
    return { matching, missing };
  }, [paused, categoryRanking, quoteRanges, now]);
  const candidateRanking = quoteRangeSelection.matching;
  const scannerRequirements = useMemo(() => ({ metrics: ranges.needsMetrics || sortRequirements.metrics, historyHours: [...new Set([...ranges.historyHours, ...sortRequirements.historyHours])].sort((a, b) => a - b) }), [ranges, sortRequirements]);
  const needsScannerData = scannerRequirements.metrics || scannerRequirements.historyHours.length > 0;
  const scannerCandidates = useMemo(() => ranges.valid && needsScannerData ? candidateRanking.filter(row => !delistingDue(row.long, now) && !delistingDue(row.short, now)) : emptySpreads, [candidateRanking, ranges.valid, needsScannerData, now]);
  const quoteByKey = useMemo(() => {
    const map = new Map<string, PerpetualQuote>();
    for (const q of quotes) map.set(`${q.exchange}:${q.symbol}`, q);
    return map;
  }, [quotes]);
  const scannerPartition = useMemo(() => {
    const rawPairs = scannerCandidates.map(row => ({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}` }));
    return partitionMetricPairsForBackend(scannerCandidates, rawPairs, data, { now, includeVarHelpers: scannerRequirements.metrics });
  }, [scannerCandidates, data, now, scannerRequirements.metrics]);
  const scannerPairs = useMemo(() => {
    const hydrated: PerpetualSpread[] = [];
    for (const pair of scannerPartition.backendPairs) {
      const longQuote = quoteByKey.get(pair.longKey);
      const shortQuote = quoteByKey.get(pair.shortKey);
      if (longQuote && shortQuote) {
        hydrated.push({ base: pair.base, long: longQuote, short: shortQuote } as PerpetualSpread);
      }
    }
    return selectScannerPairs(hydrated);
  }, [selectScannerPairs, scannerPartition.backendPairs, quoteByKey]);
  const { report: scannerData, loading: scannerLoading, error: scannerError } = usePerpetualScannerData(scannerPairs, scannerRequirements, opportunitiesActive && view === "rank" && rangesReady && sortReady && ranges.valid && needsScannerData && scannerPairs.length > 0 && !paused, onExpired);
  const effectiveScannerMetrics = useMemo(
    () => varModeActive || activeVarMetaByKey.size
      ? mergeEffectiveMetrics(scannerData?.metrics, activeVarMetrics, scannerPartition.unsupportedExtKeys)
      : scannerData?.metrics,
    [varModeActive, activeVarMetaByKey.size, scannerData?.metrics, activeVarMetrics, scannerPartition.unsupportedExtKeys],
  );
  const rangeSelection = useMemo(() => {
    const matching: PerpetualSpread[] = [];
    let pending = 0, missing = quoteRangeSelection.missing;
    for (const row of candidateRanking) {
      let state = paused ? "match" : evaluateScannerRanges(row, ranges, { metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now });
      if (state === "pending" && (delistingDue(row.long, now) || delistingDue(row.short, now))) state = "missing";
      if (state === "match") matching.push(row);
      else if (state === "pending") pending++;
      else if (state === "missing") missing++;
    }
    return { matching, pending, missing };
  }, [candidateRanking, quoteRangeSelection.missing, paused, ranges, effectiveScannerMetrics, scannerData, fx, now]);
  // Frozen rows keep their order while details are open; sorting always covers
  // the full matching set before the page is selected.
  const ranking = useMemo(() => paused || !effectiveScannerSort ? rangeSelection.matching : sortScannerRows(rangeSelection.matching, effectiveScannerSort, {
    metrics: effectiveScannerMetrics, history: scannerData?.history, fx, now, net: netSort,
    priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs ?? 30_000, capital: capitalAssumptions,
    varMetaByKey: activeVarMetaByKey,
  }), [paused, effectiveScannerSort, rangeSelection.matching, effectiveScannerMetrics, scannerData, fx, now, netSort, filters.priceMode, data?.staleAfterMs, capitalAssumptions, activeVarMetaByKey]);
  if (paused && !ranking.some(row => perpetualSpreadKey(row) === inspection.key)) setInspection(null);
  const categoryQuotes = useMemo(() => quotes.filter(quote => categorySet.has(scannerQuoteCategory(quote))), [quotes, categorySet]);
  const quoteSelection = useMemo(() => selectQuotes(categoryQuotes, rankingFilters), [categoryQuotes, rankingFilters, selectQuotes]);
  const availableBases = quoteSelection.baseCount;
  const liveExchanges = exchanges.filter(exchange => exchange.status === "live").length;
  const quoteQuality = useMemo(() => {
    const counts = { stale: 0, unavailable: 0 };
    if (!opportunitiesActive || !now) return counts;
    for (const key of quoteSelection.keys) {
      const status = classifyPerpetualQuote(quoteSelection.byKey.get(key)!, filters.priceMode, now, data?.staleAfterMs ?? 30_000);
      if (status !== "fresh") counts[status]++;
    }
    return counts;
  }, [opportunitiesActive, quoteSelection, filters.priceMode, now, data?.staleAfterMs]);
  const groups = useMemo(() => view === "rank" && scanner.groupByBase ? groupScannerRows(ranking) : null, [view, scanner.groupByBase, ranking]);
  const itemPageSize = groups ? SCANNER_GROUP_PAGE_SIZE : pageSize;
  const totalItems = view === "rank" ? groups ? groups.length : ranking.length : quoteSelection.keys.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / itemPageSize));
  const visiblePage = Math.max(1, Math.min(paused ? inspection.page : page, totalPages));
  const pageGroups = useMemo(() => groups ? groups.slice((visiblePage - 1) * itemPageSize, visiblePage * itemPageSize) : null, [groups, visiblePage, itemPageSize]);
  // The open group's other combinations share the per-request pair budget with the page's lead rows.
  const openPageGroup = pageGroups?.find(group => group.base === openGroup && group.others.length > 0) ?? null;
  const childLimit = openPageGroup && pageGroups ? Math.max(0, SCANNER_ROW_BUDGET - pageGroups.length) : 0;
  const rows = useMemo(() => pageGroups
    ? pageGroups.flatMap(group => group === openPageGroup ? [group.lead, ...group.others.slice(0, childLimit)] : [group.lead])
    : ranking.slice((visiblePage - 1) * pageSize, visiblePage * pageSize), [pageGroups, openPageGroup, childLimit, ranking, visiblePage]);
  const rowGroups = useMemo(() => {
    const lookup = new Map<string, { group: ScannerRowGroup<PerpetualSpread>; child: boolean }>();
    for (const group of pageGroups ?? []) {
      lookup.set(perpetualSpreadKey(group.lead), { group, child: false });
      for (const row of group.others) lookup.set(perpetualSpreadKey(row), { group, child: true });
    }
    return lookup;
  }, [pageGroups]);
  // Preview follows the current page without opening an inspection or subscribing to extra feeds.
  const preview = view !== "rank" ? null : expanded ? rows.find(row => perpetualSpreadKey(row) === expanded) : rows[0];
  const previewKey = preview ? perpetualSpreadKey(preview) : null;
  const previewStale = Boolean(preview && (isVariationalRow(preview)
    ? !activeVarRestAt || now - activeVarRestAt > activeVarStaleAfterMs || fundingDifference(preview, now) === null
    : expired || now - preview.updatedAt > (data?.staleAfterMs ?? 30_000) || staleConversion(preview, now, fx?.staleAfterMs)));
  const shownChildren = openPageGroup ? Math.min(openPageGroup.others.length, childLimit) : 0;
  const lastShownKey = openPageGroup ? perpetualSpreadKey(shownChildren ? openPageGroup.others[shownChildren - 1] : openPageGroup.lead) : null;
  const qualityPairs = useMemo(() => rows.flatMap(row => isVariationalRow(row) ? [] : [{ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`,
    longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt, ...(perpetualSpreadKey(row) === expanded ? { includeSeries: true } : {}) }]), [rows, expanded]);
  const { report: qualityReport, loading: qualityLoading, error: qualityError } = usePerpetualQuality(qualityPairs, opportunitiesActive && view === "rank" && qualityPairs.length > 0 && (scanner.columns.includes("quality") || scanner.columns.includes("fundingStability") || paused || toolsOpen), onExpired, scanner.columns.includes("quality") || paused || toolsOpen);
  const { report: fundingHistoryReport, error: fundingHistoryError } = usePerpetualFundingHistory(qualityPairs, opportunitiesActive && view === "rank" && qualityPairs.length > 0 && (scanner.columns.some(column => column === "history24h" || column === "history7d" || column === "history30d") || paused), onExpired);
  const pageMetricPartition = useMemo(() => {
    const eligibleRows = rows.filter(row => !delistingDue(row.long, now) && !delistingDue(row.short, now));
    const rawPairs = eligibleRows.map(row => ({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}` }));
    return partitionMetricPairsForBackend(eligibleRows, rawPairs, data, { now });
  }, [rows, now, data]);
  const { report: marketMetricsReport, error: marketMetricsError } = usePerpetualMarketMetrics(pageMetricPartition.backendPairs, opportunitiesActive && view === "rank" && pageMetricPartition.backendPairs.length > 0 && (scanner.columns.includes("volume") || scanner.columns.includes("openInterest")), onExpired);
  const effectivePageMetrics = useMemo(
    () => varModeActive || activeVarMetaByKey.size
      ? mergeEffectiveMetrics(
          scannerRequirements.metrics ? scannerData?.metrics : marketMetricsReport?.legs,
          activeVarMetrics,
          scannerRequirements.metrics ? scannerPartition.unsupportedExtKeys : pageMetricPartition.unsupportedExtKeys,
        )
      : (scannerRequirements.metrics ? scannerData?.metrics : marketMetricsReport?.legs),
    [varModeActive, activeVarMetaByKey.size, scannerRequirements.metrics, scannerData?.metrics, marketMetricsReport?.legs, activeVarMetrics, scannerPartition.unsupportedExtKeys, pageMetricPartition.unsupportedExtKeys],
  );
  const qualities = useMemo(() => new Map(rows.flatMap(row => isVariationalRow(row) ? [] : [[qualityPairKey(row), evaluateOpportunityQuality(row, qualityReport, now, qualityBudget, filters.priceMode)] as const])), [rows, qualityReport, now, qualityBudget, filters.priceMode]);
  const fundingScenarios = useMemo(() => fundingSort ? new Map(rows.flatMap(row => isVariationalRow(row) ? [] : [[perpetualSpreadKey(row), estimatePerpetualHoldingScenario(row, qualityBudget, { holdingHours: 24, exitSpreadPercent: row.spreadPercent, priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs }, now)] as const])) : null, [fundingSort, rows, qualityBudget, filters.priceMode, data?.staleAfterMs, now]);
  const quoteRows = view === "quotes" ? quoteSelection.keys.slice((visiblePage - 1) * pageSize, visiblePage * pageSize).map(key => quoteSelection.byKey.get(key)!) : emptyQuotes;
  // Positions follow the rows currently on screen; the joined key keeps the list stable across quote ticks.
  const contextBaseKey = [...new Set((view === "quotes" ? quoteRows : rows).map(row => row.base.toUpperCase()))].join(",");
  const contextBases = useMemo(() => contextBaseKey ? contextBaseKey.split(",") : [], [contextBaseKey]);
  const detailQuotes = useMemo(() => expandedBase ? quotes.filter(quote => quote.base === expandedBase && (!selected || selected.has(quote.exchange))) : [], [quotes, expandedBase, selected]);
  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== scannerPreferencesKey) return;
      setInspection(null);
      try { setScanner(parseScannerPreferences(localStorage.getItem(scannerPreferencesKey))); } catch { /* Storage is optional. */ }
      setScannerReady(true);
    };
    restore(); window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
  useEffect(() => {
    if (scannerReady) { try { localStorage.setItem(scannerPreferencesKey, JSON.stringify(scanner)); } catch { /* Storage is optional. */ } }
  }, [scanner, scannerReady]);
  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== scannerSortKey) return;
      setInspection(null); setPage(1);
      try { setScannerSort(parseScannerSort(localStorage.getItem(scannerSortKey))); } catch { /* Storage is optional. */ }
      setSortReady(true);
    };
    restore(); window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
  useEffect(() => {
    if (sortReady) { try { localStorage.setItem(scannerSortKey, JSON.stringify(scannerSort)); } catch { /* Sorting remains available without storage. */ } }
  }, [scannerSort, sortReady]);
  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== capitalAssumptionsKey) return;
      setInspection(null);
      try { setCapitalAssumptions(parseCapitalAssumptions(localStorage.getItem(capitalAssumptionsKey))); } catch { /* Storage is optional. */ }
      setCapitalReady(true);
    };
    restore(); window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
  useEffect(() => {
    if (capitalReady) { try { localStorage.setItem(capitalAssumptionsKey, JSON.stringify(capitalAssumptions)); } catch { /* ROC remains available without storage. */ } }
  }, [capitalAssumptions, capitalReady]);
  useEffect(() => {
    const restore = (event?: StorageEvent) => {
      if (event && event.key !== principalKey) return;
      try { setPrincipal(parseScannerPrincipal(localStorage.getItem(principalKey))); } catch { /* Storage is optional. */ }
      setPrincipalReady(true);
    };
    restore(); window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
  useEffect(() => {
    if (principalReady) { try { localStorage.setItem(principalKey, JSON.stringify({ version: 1, principal })); } catch { /* The estimate remains available without storage. */ } }
  }, [principal, principalReady]);
  useEffect(() => {
    function restoreRanges(event?: StorageEvent) {
      if (event && event.key !== scannerRangesKey) return;
      setInspection(null); setPage(1);
      try {
        const saved = localStorage.getItem(scannerRangesKey);
        if (saved !== null) setRangeInputs(parseScannerRangeInputs(saved));
        else {
          // Make the old active threshold visible once, then persist the new
          // independent ranges. Clearing a range really removes its bound.
          const legacy = parsePerpetualPreferences(localStorage.getItem(preferencesKey));
          setRangeInputs(parseScannerRangeInputs(legacy.sortBy === "funding"
            ? { fundingSpread: { min: String(legacy.minFundingSpreadPercent ?? 0) } }
            : { spread: { min: String(legacy.minSpreadPercent) } }));
        }
      } catch { /* Editing remains available without browser storage. */ }
      setRangesReady(true);
    }
    restoreRanges(); window.addEventListener("storage", restoreRanges);
    return () => window.removeEventListener("storage", restoreRanges);
  }, []);
  useEffect(() => {
    if (rangesReady) { try { localStorage.setItem(scannerRangesKey, JSON.stringify(rangeInputs)); } catch { /* Storage is optional. */ } }
  }, [rangeInputs, rangesReady]);

  useEffect(() => {
    function restorePreferences(event?: StorageEvent) {
      if (event && event.key !== preferencesKey) return;
      setInspection(null);
      try { setFilters(rankingBasis(parsePerpetualPreferences(localStorage.getItem(preferencesKey)))); } catch { /* Browser storage is optional. */ }
      setPreferencesReady(true);
    }
    restorePreferences();
    window.addEventListener("storage", restorePreferences);
    return () => window.removeEventListener("storage", restorePreferences);
  }, []);
  useEffect(() => {
    if (!preferencesReady) return;
    try { localStorage.setItem(preferencesKey, JSON.stringify({ version: 2, ...filters })); } catch { /* Filtering remains available with storage disabled. */ }
  }, [filters, preferencesReady]);
  useEffect(() => {
    function restoreBudget(event?: StorageEvent) {
      if (event && event.key !== qualityBudgetKey) return;
      if (event) setInspection(null);
      try { setQualityBudget(parseQualityBudget(localStorage.getItem(qualityBudgetKey))); } catch { /* Budget editing remains available without storage. */ }
      setQualityBudgetReady(true);
    }
    restoreBudget();
    window.addEventListener("storage", restoreBudget);
    return () => window.removeEventListener("storage", restoreBudget);
  }, []);
  useEffect(() => {
    if (!qualityBudgetReady) return;
    try { localStorage.setItem(qualityBudgetKey, JSON.stringify({ version: 2, ...qualityBudget })); } catch { /* Budget editing remains available without storage. */ }
  }, [qualityBudget, qualityBudgetReady]);
  function selectChart(selection: PerpetualChartSelection) {
    // Build the URL first: a rejected selection must not leave chart state and
    // the address bar describing different contracts.
    let next: string;
    try { next = perpetualChartUrl(window.location.href, selection); }
    catch {
      setInspection(null); setChartSelection(null); setChartLinkError("该组合的合约代码无法生成图表链接，请从套利组合重新选择。"); setWorkspace("chart");
      const cleared = perpetualChartUrl(window.location.href, null);
      if (cleared !== window.location.href) window.history.pushState(window.history.state, "", cleared);
      return;
    }
    setInspection(null); setChartSelection(selection); setChartLinkError(""); setWorkspace("chart");
    if (next !== window.location.href) window.history.pushState(window.history.state, "", next);
    requestAnimationFrame(() => { const heading = document.getElementById("perpetual-chart-heading"); heading?.focus({ preventScroll: true }); heading?.scrollIntoView({ block: "nearest" }); });
  }
  function openChart(row: PerpetualSpread) {
    selectChart({ base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`, days: chartSelection?.days ?? 7 });
  }
  function leaveChart(next: PerpetualWorkspace = "opportunities") {
    setInspection(null); setWorkspace(next);
    const url = perpetualWorkspaceLink(window.location.href, next);
    if (url !== window.location.href) window.history.pushState(window.history.state, "", url);
  }
  function inspect(row: PerpetualSpread, toggle = false, tab: DetailTab = "execution", previewOnly = false) {
    const key = perpetualSpreadKey(row), base = row.base;
    if (toggle && expanded === key && (previewOnly || !inspection?.previewOnly)) { setInspection(null); return; }
    setDetailTab(tab);
    if (data) setInspection(previous => previous ? { ...previous, key, base, previewOnly } : {
      key,
      previewOnly,
      base,
      snapshot: data,
      ranking,
      equityReviews,
      page: visiblePage,
      varMetaByKey: new Map(activeVarMetaByKey),
      varMetrics: { ...activeVarMetrics },
      varRestAt: activeVarRestAt,
      varStaleAfterMs: activeVarStaleAfterMs,
    });
    requestAnimationFrame(() => { const table = document.querySelector(".scanner-table-wrap"); if (table) table.scrollLeft = 0; });
  }
  function updateFilters(update: Partial<PerpetualFilters>) {
    setInspection(null); setFilters(previous => rankingBasis({ ...previous, ...update })); setPage(1);
    if (Object.hasOwn(update, "sortBy")) setScannerSort(null);
  }
  function changeScannerSort(column: ScannerSortColumn, leg?: "long" | "short") {
    setInspection(null); setPage(1); setScannerSort(nextScannerSort(activeSort, column, leg));
  }
  function changeCapitalAssumption(update: Partial<CapitalAssumptions>) {
    setInspection(null); setPage(1);
    setCapitalAssumptions(previous => normalizeCapitalAssumptions({ ...previous, ...update }));
  }
  function updateRange(id: ScannerRangeId, bound: "min" | "max", value: string) {
    setInspection(null); setPage(1); setRangeInputs(previous => ({ ...previous, [id]: { ...previous[id], [bound]: value } }));
  }
  function clearRanges() { setInspection(null); setPage(1); setRangeInputs(parseScannerRangeInputs(null)); }
  function closeRanges() { setFiltersOpen(false); document.getElementById("perpetual-filter-toggle")?.focus({ preventScroll: true }); }
  function changeView(next: "rank" | "quotes") { setInspection(null); setView(next); setPage(1); }
  function clearDefaultSpreadBoundIfNeeded() {
    setRangeInputs(previous => previous.spread.min.trim() === "0" && previous.spread.max.trim() === "" && !previous.fundingSpread.min.trim() && !previous.fundingSpread.max.trim()
      ? { ...previous, spread: { min: "", max: "" } }
      : previous);
  }
  function changeOpportunityMode(funding: boolean) {
    changeView("rank");
    if (funding && varScreenerAvailable && varPrefs.includeVariational) clearDefaultSpreadBoundIfNeeded();
    updateFilters({ sortBy: funding ? "funding" : fundingSort ? "gross" : filters.sortBy });
  }
  function toggleIncludeVariational() {
    setInspection(null);
    setPage(1);
    const nextEnabled = !varPrefs.includeVariational;
    if (nextEnabled) clearDefaultSpreadBoundIfNeeded();
    setVarPrefs(previous => ({
      ...previous,
      includeVariational: nextEnabled,
      onlyVariational: nextEnabled ? previous.onlyVariational : false,
    }));
  }
  function updateVarPrefs(patch: Partial<VarFundingPreferences>) {
    setInspection(null);
    setPage(1);
    setVarPrefs(previous => ({ ...previous, ...patch }));
  }
  function changePage(next: number) { setInspection(null); setOpenGroup(null); setPage(next); }
  function toggleGrouping() { setInspection(null); setPage(1); setOpenGroup(null); setScanner(previous => ({ ...previous, groupByBase: !previous.groupByBase })); }
  function toggleGroup(base: string) {
    // Collapsing or switching groups hides the open group's other combinations, so a detail among them closes too.
    if (openPageGroup?.others.some(row => perpetualSpreadKey(row) === expanded)) setInspection(null);
    setOpenGroup(previous => previous === base ? null : base);
  }
  function toggleExchange(id: string) {
    const next = new Set(filters.exchanges ?? exchanges.map(exchange => exchange.id));
    if (next.has(id)) next.delete(id); else next.add(id);
    updateFilters({ exchanges: next.size === exchanges.length ? null : [...next] });
  }
  function toggleFavorite(row: PerpetualSpread) {
    if (filters.favoritesOnly) setInspection(null);
    const key = perpetualSpreadKey(row);
    setFilters(previous => ({ ...previous, favoritePairs: (previous.favoritePairs ?? []).includes(key) ? previous.favoritePairs!.filter(item => item !== key) : [...(previous.favoritePairs ?? []), key].slice(-1000) }));
  }
  function resetFilters() { setHubPair({}); clearRanges(); setScanner(previous => ({ ...previous, categories: defaultScannerPreferences.categories })); setVarPrefs(previous => ({ ...previous, onlyVariational: false, stabilityFilter: 'all' })); updateFilters({ ...defaultPerpetualFilters, favorites: filters.favorites, favoritePairs: filters.favoritePairs, blockedPairs: filters.blockedPairs }); }
  function blockPair(row: PerpetualSpread) { updateFilters({ blockedPairs: [...new Set([...(filters.blockedPairs ?? []), perpetualSpreadKey(row)])].slice(-1000) }); }
  function openTool(tool: "health" | "alerts") {
    setToolsVisited(true);
    setToolsOpen(true);
    if (tool === "health") setHealthOpen(true);
    else { setAlertsVisited(true); setAlertsOpen(true); }
    requestAnimationFrame(() => document.getElementById(tool === "health" ? "perpetual-health-region" : "perpetual-alert-region")?.scrollIntoView({ behavior: "auto", block: "nearest" }));
  }
  function configureAlert(row: PerpetualSpread) {
    setToolsVisited(true); setToolsOpen(true); setAlertPair(row); setAlertsVisited(true); setAlertsOpen(true);
    requestAnimationFrame(() => document.getElementById("perpetual-alert-region")?.scrollIntoView({ behavior: "auto", block: "nearest" }));
  }

  function toggleCategory(id: ScannerCategoryId) {
    setInspection(null); setPage(1);
    setScanner(previous => ({ ...previous, categories: previous.categories.includes(id) ? previous.categories.filter(value => value !== id) : [...previous.categories, id] }));
  }
  function toggleRwa(checked: boolean) {
    setInspection(null); setPage(1);
    const rwa: ScannerCategoryId[] = ["equity", "commodity", "forex", "index"];
    setScanner(previous => ({ ...previous, categories: checked ? [...new Set([...previous.categories, ...rwa])] : previous.categories.filter(id => !rwa.includes(id)) }));
  }
  function toggleColumn(id: ScannerColumnId) {
    setScanner(previous => ({ ...previous, columns: previous.columns.includes(id) ? previous.columns.filter(value => value !== id) : [...previous.columns, id] }));
  }
  const statusText = paused ? "查看详情 · 行情刷新已暂停" : connection === "paused" ? "已暂停更新" : !data ? error ? "行情连接异常" : "正在连接行情" : data.status === "unavailable" ? "采集服务未就绪" : expired ? "快照已过期" : connection === "error" ? "更新中断" : data.status === "snapshot" ? "保留快照" : data.status === "connecting" ? "等待首批报价" : data.status === "partial" ? "部分平台在线" : "行情自动更新";
  const transportText = paused ? "收起后恢复" : connection === "stream" ? "自动刷新 / 20 秒" : connection === "polling" || connection === "error" ? "快照 / 20 秒" : connection === "paused" ? "切回后恢复" : "正在建立连接";
  const problem = error || data?.error || (data?.status === "unavailable" ? data.note || "请启动完整监控后台，连接交易所实时行情。" : "");
  const rangeEmptyMessage = !ranges.valid ? "请修正筛选框中标出的无效范围。" : ranges.active.length && categoryRanking.length > 0 && !ranking.length
    ? scannerError || (rangeSelection.pending > 0 ? `正在为全部候选组合补齐筛选数据，仍有 ${rangeSelection.pending} 个组合待采集，完成后自动显示匹配项。` : rangeSelection.missing > 0 ? "现有有效数据未找到匹配组合；部分组合缺少所需数据或汇率，也可能已经过期。" : "没有组合满足当前范围，可以调整条件或全部清除。") : "";
  const emptyMessage = !scanner.categories.length ? "请选择至少一种资产类别。" : fullRanking.length > 0 && !ranking.length ? "当前类别或指定方向下没有可比较组合；未核验类别可在“类别”中启用“未分类”。" : !data ? "正在获取交易所与合约报价…" : data.status === "unavailable" ? "采集服务启动后，这里会显示实时合约价差。" : quotes.length === 0 ? "交易所正在连接，收到首批有效报价后自动更新。" : varModeActive && selected && selected.size < 1 ? "请至少选择一家外所交易所与 Variational 对比。" : !varModeActive && selected && selected.size < 2 ? "请至少选择两家交易所。" : filters.favoritesOnly && favorites.size + favoritePairs.size === 0 ? "点击组合旁的星标加入自选，再回来查看。" : fundingSort ? "当前筛选下没有可比较的资金费组合，可调整范围或交易所。" : netSort && filters.priceMode === "mark" ? "标记价仅供参考。切换买卖盘口可查看净价差排名。" : netSort ? "当前筛选下没有可比较的净价差组合，可调整范围或切换毛价差核对。" : "当前筛选下没有有效价差。可以调整范围、增加平台或切换报价口径。";

  return <section className={`perpetual-panel${workspace !== "positions" ? " perp-scanner" : ""}${fundingSort && view === "rank" ? " is-funding-mode" : ""}`} aria-label="CEX 与 DEX 合约价差监控">
    <header className="perp-heading"><div><h1>合约价差套利</h1></div><div className="perp-heading-actions" hidden={workspace !== "opportunities"}><button className="perp-refresh" type="button" aria-expanded={toolsOpen && healthOpen} aria-controls="perpetual-health-region" onClick={() => openTool("health")}><Activity size={15}/>报价健康</button><button className="perp-refresh" type="button" aria-expanded={toolsOpen && alertsOpen} aria-controls="perpetual-alert-region" onClick={() => openTool("alerts")}><Bell size={15}/>机会提醒</button><button className="perp-refresh" type="button" onClick={() => paused ? setInspection(null) : refresh()} disabled={!paused && connection === "paused"}><RefreshCw size={15}/>{paused ? "收起并恢复" : "刷新"}</button></div></header>
    <nav className="perp-workspace-nav" aria-label="合约价差工作区"><button type="button" aria-current={workspace === "opportunities" ? "page" : undefined} onClick={() => leaveChart()}>发现机会</button><button type="button" aria-current={workspace === "funding-ranking" ? "page" : undefined} onClick={() => leaveChart("funding-ranking")}>资金费率排行</button><a className="perp-workspace-link" href="#/native-spread" onClick={event => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const url = new URL(withoutMonitorLink(location.href));
      url.hash = '#/native-spread';
      history.pushState(null, '', url);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }}>原生跨所套利</a><button type="button" aria-current={workspace === "chart" ? "page" : undefined} onClick={() => { if (chartSelection) selectChart(chartSelection); else { setInspection(null); setWorkspace("chart"); } }}>创建价差图表</button><button id="perp-positions-tab" type="button" aria-current={workspace === "positions" ? "page" : undefined} onClick={() => leaveChart("positions")}>持仓跟踪</button></nav>
    {workspace === "funding-ranking" ? <LazyBoundary key="funding-ranking" what="资金费率排行" className="perp-notice"><Suspense fallback={<p role="status">正在加载资金费率排行…</p>}><FundingRanking onExpired={onExpired}/></Suspense></LazyBoundary>
      : workspace === "positions" ? <LazyBoundary key="positions" what="持仓跟踪" className="perp-notice"><Suspense fallback={<p role="status">正在加载持仓跟踪…</p>}><PerpetualPaper active onExpired={onExpired}/></Suspense></LazyBoundary> : workspace === "chart" ? chartSelection ? <LazyBoundary key="chart" what="组合图表" className="perp-notice"><Suspense fallback={<p role="status">正在加载组合图表…</p>}><PerpetualChart onExpired={onExpired} key={JSON.stringify([chartSelection.base, chartSelection.longKey, chartSelection.shortKey])} selection={chartSelection} snapshot={data} active={marketActive} now={now} onSelectionChange={selectChart} onBack={() => leaveChart()} connectionError={problem}/></Suspense></LazyBoundary> : <div className="perp-empty"><h3 id="perpetual-chart-heading" tabIndex={-1}>创建价差图表</h3><p>{chartLinkError || "从套利列表点击组合，自动带入做多和做空合约，查看价差与 3、7、30 天资金费稳定度。"}</p><button type="button" onClick={() => leaveChart()}>选择套利组合</button></div> : <>
    <div className="scanner-toolbar">
      <div className="perp-view-tabs" role="group" aria-label="行情视图">
        <button type="button" aria-pressed={view === "rank" && !fundingSort} onClick={() => changeOpportunityMode(false)}>价格套利</button>
        <button type="button" aria-pressed={view === "rank" && fundingSort} onClick={() => changeOpportunityMode(true)}>资金费套利</button>
        <button type="button" aria-pressed={view === "quotes"} onClick={() => changeView("quotes")}>全部报价</button>
      </div>
      {view === "rank" && fundingSort && varScreenerAvailable ? <button type="button" className={`perp-tool-button ${varPrefs.includeVariational ? "is-selected" : ""}`} aria-pressed={varPrefs.includeVariational} data-var-funding-toggle="" title="将 Variational 永续资金费与 15 分钟桶稳定度并入资金费机会表（不计算实时开仓价差）" onClick={toggleIncludeVariational}>含 Variational</button> : null}
      <ScannerMenu label={`交易所（${exchanges.filter(exchange => !selected || selected.has(exchange.id)).length} / ${exchanges.length}）`} className="scanner-exchange-menu">
        <div className="scanner-menu-actions"><button type="button" onClick={() => updateFilters({ exchanges: null })}>全选</button><button type="button" onClick={() => updateFilters({ exchanges: [] })}>清空</button></div>
        {exchanges.map(exchange => <label key={exchange.id}><input type="checkbox" checked={!selected || selected.has(exchange.id)} onChange={() => toggleExchange(exchange.id)}/><span>{exchange.name}</span><small className={exchange.status === "live" && !expired ? "positive" : ""}>{expired ? "快照过期" : exchangeLabels[exchange.status]}</small></label>)}
        {!exchanges.length ? <p>正在读取交易所…</p> : null}
      </ScannerMenu>
      <label className="perp-search"><Search size={14} aria-hidden="true"/><input aria-label="搜索币种" placeholder="筛选币种…" value={filters.search} maxLength={40} onChange={event => updateFilters({ search: event.target.value.toUpperCase() })}/>{filters.search ? <button type="button" aria-label="清空搜索" onClick={() => updateFilters({ search: "" })}><X size={13}/></button> : null}</label>
      <button id="perpetual-filter-toggle" type="button" className={`perp-tool-button ${filtersOpen || ranges.active.length ? "is-selected" : ""}`} aria-expanded={filtersOpen} aria-controls="perpetual-filters" onClick={() => setFiltersOpen(value => !value)}><SlidersHorizontal size={14}/>筛选{ranges.active.length ? <span>{ranges.active.length}</span> : null}<ChevronDown size={12}/></button>
      {view === "rank" ? <ScannerMenu label={`显示列（${scanner.columns.length} / ${SCANNER_COLUMNS.length}）`}>
        <div className="scanner-menu-actions"><button type="button" onClick={() => setScanner(previous => ({ ...previous, columns: defaultScannerPreferences.columns }))}>恢复默认列</button></div>
        {SCANNER_COLUMNS.map(column => <label key={column.id}><input type="checkbox" checked={hasColumn(column.id)} onChange={() => toggleColumn(column.id)}/>{column.label}</label>)}
      </ScannerMenu> : null}
      <label className="scanner-asset-toggle"><input type="checkbox" checked={["equity", "commodity", "forex", "index"].every(id => scanner.categories.includes(id as ScannerCategoryId))} onChange={event => toggleRwa(event.target.checked)}/>RWA</label>
      <label className="scanner-asset-toggle"><input type="checkbox" checked={categorySet.has("crypto")} onChange={() => toggleCategory("crypto")}/>加密</label>
      <ScannerMenu label={`类别（${scanner.categories.length} / ${SCANNER_CATEGORIES.length}）`}>
        <div className="scanner-menu-actions"><button type="button" onClick={() => { setInspection(null); setPage(1); setScanner(previous => ({ ...previous, categories: defaultScannerPreferences.categories })); }}>全部类别</button></div>
        {SCANNER_CATEGORIES.map(category => <label key={category.id}><input type="checkbox" checked={categorySet.has(category.id)} onChange={() => toggleCategory(category.id)}/>{category.label}</label>)}
        <p>按交易所已核验分类；未知或两腿分类不一致归入未分类。</p>
      </ScannerMenu>
      <button type="button" className={`perp-tool-button ${filters.favoritesOnly ? "is-selected" : ""}`} aria-pressed={filters.favoritesOnly} onClick={() => updateFilters({ favoritesOnly: !filters.favoritesOnly })}><Star size={14}/>自选<span>{favoritePairs.size}{favorites.size ? ` + ${favorites.size} 币` : ""}</span></button>
      {view === "rank" ? <button type="button" className={`perp-tool-button ${scanner.groupByBase ? "is-selected" : ""}`} aria-pressed={scanner.groupByBase} title="每个币种只显示当前排序下最靠前的组合，其余组合点击币种旁的数量展开" onClick={toggleGrouping}>按币种聚合</button> : null}
    </div>
    {filtersOpen ? <ScannerRangeFilters inputs={rangeInputs} compiled={ranges} onChange={updateRange} onClear={clearRanges} onClose={closeRanges}/> : null}
    {varModeActive ? <div className="scanner-var-bar" data-scanner-var-bar="" role="region" aria-label="Variational 资金费与稳定度筛选">
      <div className="scanner-var-group">
        <span>稳定度窗口</span>
        <div className="scanner-var-seg" role="group" aria-label="Variational 稳定度窗口">
          {FUNDING_HISTORY_WINDOWS.map(w => <button key={w} type="button" className={varPrefs.stabilityWindow === w ? "is-active" : ""} aria-pressed={varPrefs.stabilityWindow === w} onClick={() => updateVarPrefs({ stabilityWindow: w })}>{w}</button>)}
        </div>
      </div>
      <div className="scanner-var-group">
        <span>Var 稳定度</span>
        <div className="scanner-var-seg" role="group" aria-label="Variational 稳定度筛选">
          {VAR_STABILITY_FILTERS.map(item => <button key={item.id} type="button" className={varPrefs.stabilityFilter === item.id ? "is-active" : ""} aria-pressed={varPrefs.stabilityFilter === item.id} onClick={() => updateVarPrefs({ stabilityFilter: item.id })}>{item.label}</button>)}
        </div>
      </div>
      <button type="button" className={`perp-tool-button scanner-var-only ${varPrefs.onlyVariational ? "is-selected" : ""}`} aria-pressed={varPrefs.onlyVariational} onClick={() => updateVarPrefs({ onlyVariational: !varPrefs.onlyVariational })}>仅看含 Var</button>
      <div className="scanner-var-meta" role="status">
        {varScreenerLive.error ? <span className="scanner-var-warn">Variational 数据暂不可用：{varScreenerLive.error.message}</span>
          : !varScreenerLive.data ? <span>正在加载 Variational 资金费…</span>
          : varSynthesis.stale ? <span className="scanner-var-warn">Variational 统计已过期，暂停纳入排名</span>
          : <span>Var 已匹配 {varSynthesis.matchedSymbols} 标的（{varSynthesis.rows.length} 组合） · 更新 {stamp(activeVarRestAt)}</span>}
        {varStatsUnsupported ? <span className="scanner-var-warn"> · 行情服务暂不支持历史稳定度</span>
          : varStatsLive.error ? <span className="scanner-var-warn"> · 稳定度读取失败</span>
          : varStatsData?.error ? <span className="scanner-var-warn"> · {varStatsData.error}</span>
          : null}
      </div>
    </div> : null}
    <div className="scanner-status"><div className={`perp-connection ${expired || error || data?.status === "unavailable" ? "is-warning" : ""}`} role="status"><i aria-hidden="true"/>{statusText}<span>{transportText}</span></div><span>{totalItems} {view === "rank" ? groups ? "币种" : "组合" : "报价"} · {liveExchanges} / {exchanges.length} 平台在线 · 更新 {stamp(data?.generatedAt)} 北京时间</span><span className="scanner-direction-key"><i className="positive">多</i> 做多腿在上 <i className="negative">空</i> 做空腿在下</span></div>
    <RelatedPositions market="perpetual" symbols={contextBases} onExpired={onExpired} extra={<button type="button" className="detail-side-action" aria-expanded={toolsOpen && alertsOpen} aria-controls="perpetual-alert-region" onClick={() => openTool("alerts")}><Bell size={13} aria-hidden="true"/>提醒设置</button>}/>
    {view === "rank" && ranges.active.length > 0 ? <div className="scanner-filter-progress" role="status" aria-label="全量筛选状态">
      {!ranges.valid ? <span className="scanner-filter-pending">请修正无效范围</span> : <><span>筛选范围：全部 {categoryRanking.length} 个候选组合</span><span>匹配 {ranking.length}</span>{rangeSelection.pending > 0 ? <span className="scanner-filter-pending">{!ranges.needsMetrics && ranges.historyHours.length === 1 && ranges.historyHours[0] === 720 ? "30天历史待补齐" : "待采集"} {rangeSelection.pending}{scannerLoading ? " · 自动补齐中" : ""}</span> : null}{rangeSelection.missing > 0 ? <span>缺失或过期 {rangeSelection.missing}</span> : null}{(scannerData?.progress?.deferred ?? 0) > 0 ? <span>部分数据稍后重试</span> : null}</>}
      {varModeActive && (rangeInputs.spread.min.trim() || rangeInputs.spread.max.trim()) ? <span className="scanner-var-spread-note">开仓价差范围正排除 Variational 组合（无实时盘口）<button type="button" onClick={() => { setInspection(null); setPage(1); setRangeInputs(previous => ({ ...previous, spread: { min: "", max: "" } })); }}>清除开仓价差范围</button></span> : null}
    </div> : null}
    {problem ? <div className="perp-notice" role="status">{problem}</div> : null}
    {view === "rank" && equityReviews.length > 0 ? <details className="perp-notice">
      <summary>每股报价口径待复核 · {equityReviews.length} 个组合暂停排名（类别与多空方向筛选前）</summary>
      <ul>{equityReviews.slice(0, 50).map(reason => <li key={reason}>{reason}</li>)}</ul>
      {equityReviews.length > 50 ? <p>当前列出前 50 项，可按股票代码筛选。</p> : null}
    </details> : null}
    {view === "rank" && effectiveScannerSort ? <div className="scanner-filter-progress" role="status" aria-label="全量排序状态"><span>排序：{SCANNER_COLUMNS.find(column => column.id === effectiveScannerSort.column)?.label}{effectiveScannerSort.leg ? ` · ${effectiveScannerSort.leg === "long" ? "多腿" : "空腿"}` : ""} · {effectiveScannerSort.direction === "desc" ? "从高到低" : "从低到高"}</span><span>{effectiveScannerSort.column === "fundingStability" ? "按 Var 稳定度排序，常规 11 所与无历史项置后" : `${sortRequirements.needsFx ? "按 USDT 等值比较，显示保留原币；" : ""}缺失或过期置后`}</span>{needsScannerData && (scannerData?.progress?.pending ?? 0) > 0 ? <span className="scanner-filter-pending">排序数据待采集 {scannerData?.progress?.pending}{scannerLoading ? " · 自动补齐中" : ""}</span> : null}</div> : null}
    {data?.storageError ? <div className="perp-notice" role="status">快照保存异常：{data.storageError}</div> : null}
    {view === "rank" && scannerError ? <p className="perp-quality-notice" role="status">{scannerError}</p> : null}
    {view === "rank" && ranges.needsFx && fxError && !filters.crossCurrency ? <p className="perp-quality-notice" role="status">金额筛选所需汇率暂不可用，缺失汇率的组合暂不匹配。</p> : null}
    {view === "rank" && sortRequirements.needsFx && fxError && !filters.crossCurrency ? <p className="perp-quality-notice" role="status">排序所需汇率暂不可用，缺失汇率的组合排在末尾。</p> : null}
    {view === "rank" && fundingHistoryError ? <p className="perp-quality-notice" role="status">{fundingHistoryError}</p> : null}
    {view === "rank" && marketMetricsError ? <p className="perp-quality-notice" role="status">{marketMetricsError}</p> : null}
    {filters.crossCurrency ? <p className="perp-currency-warning">{fxError || (fx ? `汇率快照 ${stamp(fx.generatedAt)} · 仅纳入有新鲜买卖汇率的组合；USD 等缺失汇率不假定等于 1。换汇手续费另计。` : "正在读取现货汇率，缺失汇率的跨币组合暂不参与排名。")}</p> : null}
    {filters.crossCurrency && fx ? <details className="perp-fx-details"><summary>查看每条汇率的来源时间与买卖价</summary><div>{["USDC", "USD1", "USDG", "USD"].map(currency => { const rate = fx.rates[currency]; return <p key={currency}><strong>{currency} / USDT</strong> · {rate ? <>买 {rate.bid.toFixed(6)} / 卖 {rate.ask.toFixed(6)} · 源时间 {stamp(rate.at)}{now - rate.at > fx.staleAfterMs ? " · 已过期" : ""}</> : "未纳入"}{fx.reasons?.[currency] ? <span> · {fx.reasons[currency]}</span> : null}</p>; })}</div></details> : null}
    <div className={preview ? "scanner-split" : undefined}>
      {preview && previewKey ? <QuotePreview
        row={preview} venues={allVenues} now={now} stale={previewStale} paused={paused}
        staleAfterMs={data?.staleAfterMs ?? 30_000} varStaleAfterMs={activeVarStaleAfterMs}
        mode={filters.priceMode} funding={fundingSort} slippage={qualityBudget.slippagePercent}
        history={pairQualityHistory(preview, qualityReport)} historyError={qualityError || qualityReport?.error}
        favorite={favoritePairs.has(previewKey)} onFavorite={() => toggleFavorite(preview)}
        onInspect={() => inspect(preview, true, isVariationalRow(preview) ? "execution" : "quality", !isVariationalRow(preview) && !preview.crossCurrency)}
        onChart={() => openChart(preview)} onAlert={() => configureAlert(preview)}/> : null}
      <div className="scanner-rank-list">
      {view === "rank" ? <header className="scanner-rank-head">
        <h2>{fundingSort ? "资金费排行" : "价差排行"} <span>{totalItems}</span></h2>
        <div>
          {!fundingSort && filters.priceMode === "book" ? <select aria-label="排行价差口径" value={netSort ? "net" : "gross"} onChange={event => updateFilters({ sortBy: event.target.value === "net" ? "net" : "gross" })}>
            <option value="gross">毛价差</option><option value="net">净价差</option>
          </select> : null}
          <select aria-label="排行报价口径" value={filters.priceMode} onChange={event => updateFilters({ priceMode: event.target.value as PerpetualPriceMode })}>
            <option value="book">买卖盘口</option><option value="mark">标记价格</option>
          </select>
        </div>
      </header> : null}
    {view === "quotes" ? <><p className="perp-quotes-caption">平台组合与价差阈值仅影响排名。此处保留原始合约单位，独立合约不参与跨所比较。</p><div className="perp-table-wrap"><QuoteDetails quotes={quoteRows} venues={venues} mode={filters.priceMode} now={now} staleAfterMs={data?.staleAfterMs ?? 30_000} standalone/>{!quoteRows.length ? <div className="perp-empty"><strong>暂无符合条件的报价</strong><p>{!data || !quotes.length ? emptyMessage : "可以调整币种搜索或交易所筛选。"}</p></div> : null}</div></> : <div className="perp-table-wrap scanner-table-wrap" tabIndex={0} role="region" aria-label="套利组合表格，可横向滚动"><table className="perp-table perp-scanner-table"><thead><tr><th scope="col">币种</th>{visibleColumns.map(column => {
      if (column.id === "tradeEntry") return <th key={column.id} scope="col" data-column={column.id}>交易入口<small>仅预填合约</small></th>;
      const sortable = (sortableScannerColumns.has(column.id) || (varModeActive && column.id === "fundingStability")) ? column.id as ScannerSortColumn : null;
      const sorted = activeSort.column === column.id;
      const dualLeg = column.id === "volume" || column.id === "openInterest" || column.id === "quote";
      const label = column.id === "spread" ? netSort ? "净价差" : filters.priceMode === "mark" ? "标记价差" : column.label : column.id === "fundingStability" && varModeActive ? `费差稳定（${varPrefs.stabilityWindow}）` : column.label;
      const nextDirection = (leg?: "long" | "short") => sorted && activeSort.direction === "desc" && (!dualLeg || activeSort.leg === (leg ?? "long")) ? "升序" : "降序";
      const arrow = sorted ? activeSort.direction === "desc" ? "↓" : "↑" : "↕";
      return <th scope="col" key={column.id} data-column={column.id} aria-sort={sortable && sorted ? activeSort.direction === "desc" ? "descending" : "ascending" : undefined}>
        {sortable ? <button type="button" className="scanner-sort-column" aria-label={`${label}，${dualLeg ? "多腿，" : ""}点击按${nextDirection()}排序`} onClick={() => changeScannerSort(sortable, dualLeg ? "long" : undefined)}>{label}<span aria-hidden="true">{arrow}</span></button> : label}
        {dualLeg && sortable ? <div className="scanner-sort-legs">{(["long", "short"] as const).map(leg => <button type="button" key={leg} data-sort-leg={leg} aria-pressed={sorted && activeSort.leg === leg} aria-label={`${label}，${leg === "long" ? "多腿" : "空腿"}，点击按${nextDirection(leg)}排序`} onClick={() => changeScannerSort(sortable, leg)}>{leg === "long" ? "多" : "空"}{sorted && activeSort.leg === leg ? <span aria-hidden="true">{arrow}</span> : null}</button>)}</div> : null}
        {column.id === "fundingSpread" ? <small>/ 8h</small> : column.id === "annualized" ? <small>当前费率估算</small> : column.id === "capital" ? <small>占多腿名义</small> : column.id === "roc" ? <small>{capitalAssumptions.holdingHours}h 情景</small> : column.id === "breakEven" ? <small>本金 {principal.toLocaleString("zh-CN")} U · {capitalAssumptions.holdingHours}h</small> : column.id === "fundingStability" ? <small>{varModeActive ? "Var 15m 桶 / 11所 24h" : "均值 · 最高 · 连续为正"}</small> : column.id === "quote" ? <small>{filters.priceMode === "book" ? "多卖一 / 空买一" : "标记价 · 仅供参考"}</small> : null}
      </th>;
    })}<th scope="col"><span className="perp-sr-only">展开组合详情</span></th></tr></thead>
      <tbody>{rows.map(row => {
        const rowKey = perpetualSpreadKey(row), isSelected = expanded === rowKey, isExpanded = isSelected && !inspection?.previewOnly;
        const detailId = `perp-detail-${encodeURIComponent(rowKey)}`;
        const varMeta = activeVarMetaByKey.get(rowKey);
        const isVar = Boolean(varMeta);
        const pairLabel = `${row.base}，做多 ${allVenues.get(row.long.exchange)?.name ?? row.long.exchange} ${row.long.symbol}，做空 ${allVenues.get(row.short.exchange)?.name ?? row.short.exchange} ${row.short.symbol}`;
        const nativeImportOptions: NativeSpreadImportOptions = { connected: nativeSpreadAvailable, now, staleAfterMs: data?.staleAfterMs ?? 30_000, priceMode: filters.priceMode, opportunityKind: fundingSort ? "funding" : "spread" };
        const varNativeMeta = varMeta ? {
          varItem: varMeta.varItem,
          varSide: varMeta.varSide,
          extVenue: varMeta.extVenue,
          extSymbol: varMeta.extSymbol,
          extQuote: varMeta.extQuote,
          restAt: activeVarRestAt,
          restStaleAfterMs: activeVarStaleAfterMs,
        } : undefined;
        const quality = isVar ? null : qualities.get(rowKey)!;
        const primarySpread = isVar ? null : netSort ? row.netSpreadPercent ?? null : row.spreadPercent;
        const isFavorite = favoritePairs.has(rowKey);
        const history = isVar ? undefined : pairQualityHistory(row, qualityReport);
        const historicalDeviation = history && !row.crossCurrency && filters.priceMode === "book" && history.spread.samples >= 30 && history.spread.coverage >= .5 && history.spread.lastAt && now - history.spread.lastAt <= 180_000 && finite(history.spread.mean) ? (row.spreadPercent - history.spread.mean) * 100 : null;
        const fundingSpread = fundingDifference(row, now);
        const fundingScenario = isVar ? undefined : fundingScenarios?.get(rowKey);
        const category = scannerPairCategory(row);
        const categoryLabel = SCANNER_CATEGORIES.find(item => item.id === category)?.label ?? "未分类";
        const annualized = annualizedFundingPercent(fundingSpread);
        const { capital: rowCapital, roc: rowRoc, breakEven } = isVar
          ? { capital: { capitalPercent: null, reason: "Variational 无实时买卖盘口" }, roc: { rocPercent: null, fundingRocAnnualizedPercent: null, fundingAvailable: false, reason: "Variational 无实时买卖盘口" }, breakEven: { status: "unavailable" as const, hours: null, reason: "" } }
          : scannerCapitalMetrics(row, capitalAssumptions, { now, priceMode: filters.priceMode, staleAfterMs: data?.staleAfterMs ?? 30_000 });
        const profit = rowRoc.rocPercent === null ? null : principal * rowRoc.rocPercent / 100;
        const stability = isVar ? null : fundingStabilityView(history?.funding, now);
        const rowGroup = rowGroups.get(rowKey);
        const historyPair = { base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`, longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt };
        const longMetric = effectivePageMetrics?.[historyPair.longKey];
        const shortMetric = effectivePageMetrics?.[historyPair.shortKey];
        const varStab = varMeta?.stability ?? null;
        const cells: Record<ScannerColumnId | "tradeEntry", ReactNode> = {
          tradeEntry: <div className="scanner-trade-entries"><NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} varMeta={varNativeMeta}/></div>,
          type: <span className="scanner-type-tag" title={categoryLabel} aria-label={categoryLabel}>{category === "crypto" ? "C" : category === "unknown" ? "?" : "R"}</span>,
          pair: <button type="button" className="scanner-pair scanner-chart-link" aria-label={isVar ? `展开 Variational 资金费历史与稳定度：${pairLabel}` : `创建价差图表：${pairLabel}`} onClick={() => isVar ? inspect(row, true, "execution") : openChart(row)}><ScannerLeg quote={row.long} name={allVenues.get(row.long.exchange)?.name ?? row.long.exchange} side="long" now={now}/><ScannerLeg quote={row.short} name={allVenues.get(row.short.exchange)?.name ?? row.short.exchange} side="short" now={now}/></button>,
          funding: <><ScannerFundingRate quote={row.long} now={now} inferredInterval={Boolean(varMeta && varMeta.varSide === "long" && varMeta.fundingIntervalInferred)}/><ScannerFundingRate quote={row.short} now={now} inferredInterval={Boolean(varMeta && varMeta.varSide === "short" && varMeta.fundingIntervalInferred)}/></>,
          fundingSpread: <span className={scannerPolarity(fundingSpread)}>{scannerPercent(fundingSpread === null ? null : fundingSpread * 100)}</span>,
          annualized: <span className={scannerPolarity(annualized)} title="当前 8h 资金费差 × 3 × 365；按单腿等名义本金简单外推，未扣费用，不复利">{scannerPercent(annualized, 1)}</span>,
          volume: <ScannerMarketMetric long={longMetric} short={shortMetric} metricName="volume24h" now={now}/>,
          openInterest: <ScannerMarketMetric long={longMetric} short={shortMetric} metricName="openInterest" now={now}/>,
          quote: isVar
            ? <div className="scanner-stack">
                <div title={row.long.exchange === VARIATIONAL_EXCHANGE_ID ? `Variational 参考标记价；点差 Base ${formatBps(varMeta!.varItem.spreadBaseBps)} / 1k ${formatBps(varMeta!.varItem.spread1kBps)} / 100k ${formatBps(varMeta!.varItem.spread100kBps)}` : String(row.buyPrice)}>
                  {price(row.buyPrice)} <small>{row.long.quoteCurrency}{row.long.exchange === VARIATIONAL_EXCHANGE_ID ? " · 标记" : ""}</small>
                </div>
                <div title={row.short.exchange === VARIATIONAL_EXCHANGE_ID ? `Variational 参考标记价；点差 Base ${formatBps(varMeta!.varItem.spreadBaseBps)} / 1k ${formatBps(varMeta!.varItem.spread1kBps)} / 100k ${formatBps(varMeta!.varItem.spread100kBps)}` : String(row.sellPrice)}>
                  {price(row.sellPrice)} <small>{row.short.quoteCurrency}{row.short.exchange === VARIATIONAL_EXCHANGE_ID ? " · 标记" : ""}</small>
                </div>
              </div>
            : <div className="scanner-stack"><div title={String(row.buyPrice)}>{price(row.buyPrice)} <small>{row.long.quoteCurrency}</small></div><div title={String(row.sellPrice)}>{price(row.sellPrice)} <small>{row.short.quoteCurrency}</small></div>{now - row.updatedAt > (data?.staleAfterMs ?? 30_000) ? <small className="scanner-stale">报价已过期</small> : null}</div>,
          spread: isVar
            ? <div title="Variational 公开统计为 30–60 秒缓存，不参与实时开仓价差计算"><strong>—</strong><small className="secondary">{varMeta!.varSpread1kBps !== null ? `Var 1k ${formatBps(varMeta!.varSpread1kBps)}` : "无实时盘口"}</small></div>
            : <div className={scannerPolarity(primarySpread)} title={historicalDeviation === null ? undefined : `较 1h 均值 ${historicalDeviation.toFixed(1)} bp`}><strong>{percent(primarySpread)}</strong>{filters.priceMode === "book" && <small className="secondary">{netSort ? "毛" : "净"} {percent(netSort ? row.spreadPercent : row.netSpreadPercent ?? null)}</small>}</div>,
          capital: <span title={rowCapital.capitalPercent === null ? rowCapital.reason : `按多腿 ${capitalAssumptions.longLeverage}x、空腿 ${capitalAssumptions.shortLeverage}x、缓冲 ${capitalAssumptions.marginBufferPercent}% 估算；资本占做多腿名义 ${rowCapital.capitalPercent.toFixed(1)}%`}>{rowCapital.capitalPercent === null ? "—" : `${rowCapital.capitalPercent.toFixed(1)}%`}</span>,
          roc: rowRoc.rocPercent === null ? <span title={rowCapital.reason || rowRoc.reason}>—</span> : <div className={scannerPolarity(rowRoc.rocPercent)} title={`ROC =（净价差 + ${capitalAssumptions.holdingHours}h 资金费）÷ 所需资本；按同数量双腿名义金额加权，连续外推当前费率，假设退出价差归零。${rowRoc.reason}`}><strong>{scannerPercent(rowRoc.rocPercent, 2)}</strong><small className="secondary">{rowRoc.fundingAvailable ? `资金费年化 ${scannerPercent(rowRoc.fundingRocAnnualizedPercent, 1)}` : "资金费缺失或过期 · 仅价差"}</small></div>,
          fundingStability: isVar
            ? varStab
              ? <div className="scanner-var-stab-cell" title={`Var 自采 15 分钟桶（${varPrefs.stabilityWindow}）：${varStab.samples} 桶 / ${varStab.spanHours.toFixed(1)}h；本方向历史年化均差 ${formatFunding(varMeta!.orientedMeanDiffAnn)}；同向率 ${varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(1)}%` : "—"}；翻转 ${varStab.flips} 次`}>
                  <div className="scanner-var-stab-top">
                    <span className={`scanner-var-stab-badge ${varMeta!.reversedAgainstRow ? "reversed" : varStab.grade}`}>
                      {varMeta!.reversedAgainstRow ? "历史反向" : stabilityGradeLabel(varStab.grade)}
                    </span>
                    {varMeta!.flipped && !varMeta!.reversedAgainstRow ? <span className="scanner-var-stab-badge flipped">已反转</span> : null}
                    <strong className={scannerPolarity(varMeta!.orientedMeanDiff8hPct)}>{scannerPercent(varMeta!.orientedMeanDiff8hPct)}</strong>
                  </div>
                  <small className="secondary">
                    {varStab.sufficient
                      ? `年化 ${formatFunding(varMeta!.orientedMeanDiffAnn)} · 同向 ${varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(0)}%` : "—"} · 翻 ${varStab.flips}`
                      : `${varStab.samples} 桶 / ${varStab.spanHours.toFixed(1)}h`}
                  </small>
                </div>
              : <span title={varStatsUnsupported ? "当前行情服务暂不支持 Var 历史资金费统计" : "暂无 15 分钟桶历史采样"}>—</span>
            : stability ? <div className={scannerPolarity(stability.mean)} title={`近 24h 每 5 分钟采样 ${stability.samples} 个，覆盖 ${Math.round(stability.coverage * 100)}%。数值为按 8h 折算的空腿减多腿预估费率均值与最高值，不是已结算收益；连续为正指最近一段未中断的正费差采样${stability.positiveRunCapped ? "，已达到已保留历史的起点，实际可能更长" : ""}。`}><strong>{scannerPercent(stability.mean)}</strong><small className="secondary">高 {scannerPercent(stability.max)}{stability.positiveRunMs === null ? "" : stability.positiveRunMs === 0 ? " · 当前非正" : ` · 连续为正 ${stability.positiveRunCapped ? "≥" : ""}${formatRunDuration(stability.positiveRunMs)}`}</small></div>
            : <span title={row.crossCurrency ? "跨计价币组合暂无同口径费差历史" : "需近 24h 至少 12 个真实 5 分钟样本且最新样本在 10 分钟内；历史积累中或读取暂停时显示 —"}>—</span>,
          breakEven: isVar
            ? <div className={varMeta!.payback?.hours !== null && varMeta!.payback?.hours !== undefined && Number.isFinite(varMeta!.payback.hours) ? "positive" : ""} title={varMeta!.payback ? `Var 点差回本（外所吃单口径）：总成本 ${formatBps(varMeta!.payback.totalCostBps)}${varMeta!.payback.missingNote ? ` · ${varMeta!.payback.missingNote}` : ""}` : "仅对当前实时净收资金费的方向估算点差回本"}>
                <strong>{varMeta!.payback ? formatPayback(varMeta!.payback, "current") : "—"}</strong>
                <small className="secondary">{varMeta!.payback ? `Var 点差回本${varMeta!.payback.missingNote ? ` · ${varMeta!.payback.missingNote}` : ""}` : "无正费差"}</small>
              </div>
            : <div className={(breakEven.status === "covered" && (profit === null || profit >= 0)) || (breakEven.status === "hours" && breakEven.hours! <= capitalAssumptions.holdingHours) ? "positive" : breakEven.status === "never" ? "negative" : ""} title={`回本时间 = −净价差 ÷ 每 8h 资金费 × 8，与 ROC 同一情景：已扣双腿 taker 往返费与滑点预算，假设退出价差归零、当前费率连续外推；资金费按同数量双腿名义加权。收益 = 本金 ${principal.toLocaleString("zh-CN")} USDT × ${capitalAssumptions.holdingHours}h ROC。${breakEven.reason ? ` ${breakEven.reason}` : ""}`}><strong>{breakEven.status === "covered" ? "已覆盖成本" : breakEven.status === "hours" ? `${formatBreakEvenHours(breakEven.hours!)} 回本` : breakEven.status === "never" ? "不回本" : "—"}</strong><small className={`secondary ${scannerPolarity(profit)}`}>{profit === null ? "收益 —" : `${profit >= 0 ? "+" : "−"}${Math.abs(profit).toLocaleString("zh-CN", { maximumFractionDigits: Math.abs(profit) < 100 ? 2 : 0 })} U / ${capitalAssumptions.holdingHours}h${rowRoc.fundingAvailable ? "" : " · 仅价差"}`}</small></div>,
          history24h: isVar ? <div className="scanner-history" data-history-hours={24} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerRequirements.historyHours.includes(24) ? scannerDataHistoryForPair(scannerData, historyPair, 24) ?? null : undefined} now={now}/>,
          history7d: isVar ? <div className="scanner-history" data-history-hours={168} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerRequirements.historyHours.includes(168) ? scannerDataHistoryForPair(scannerData, historyPair, 168) ?? null : undefined} now={now} hours={168}/>,
          history30d: isVar ? <div className="scanner-history" data-history-hours={720} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerRequirements.historyHours.includes(720) ? scannerDataHistoryForPair(scannerData, historyPair, 720) ?? null : undefined} now={now} hours={720}/>,
          time: <div className="scanner-time"><time dateTime={new Date(row.updatedAt).toISOString()}>{stamp(row.updatedAt)}</time><small><QuoteAge at={row.updatedAt} readNow={readNow}/>{paused ? (!isVar && now - row.updatedAt > (data?.staleAfterMs ?? 30_000) ? " · 已过期" : " · 已暂停") : ""}</small></div>,
          quality: isVar ? <span className="scanner-var-unsupported" title="Variational 无实时盘口 WS，不参与盘口质量评分">—</span> : <QualityCell quality={quality!} pairLabel={pairLabel} onInspect={() => inspect(row, false, "quality")}/>,
        };
        return <Fragment key={rowKey}><tr data-preview={rowKey === previewKey ? "true" : undefined} className={`${isExpanded ? "perp-row-expanded " : ""}${rowGroup?.child ? "scanner-group-child " : ""}${isVar ? "scanner-var-row " : ""}scanner-chart-row`} data-var-row={isVar ? "1" : undefined} onClick={event => { const target = event.target as HTMLElement; if (event.currentTarget.contains(target) && !target.closest('button, a, input, select, summary, [data-native-spread-import]')) { if (isVar) inspect(row, true, "execution"); else openChart(row); } }}>
          <th scope="row" className="perp-base-cell">
            <button type="button" className="scanner-preview-toggle" aria-label={`${isSelected ? "恢复列表" : "暂停列表并查看"} ${pairLabel}`} aria-pressed={isSelected} aria-controls="perp-preview" onClick={() => {
              inspect(row, true, isVar ? "execution" : "quality", !isVar && !row.crossCurrency);
              if (!isSelected) requestAnimationFrame(() => {
                const panel = document.getElementById("perp-preview");
                if (panel && getComputedStyle(panel).position !== "sticky") panel.focus();
              });
            }}><span>{rowKey === previewKey ? <Check size={13} aria-hidden="true"/> : null}</span></button>
            <button type="button" className={`perp-star ${isFavorite ? "is-favorite" : ""}`} aria-label={`${isFavorite ? "移除" : "收藏"}组合：${pairLabel}`} aria-pressed={isFavorite} onClick={() => toggleFavorite(row)}><Star size={15} fill={isFavorite ? "currentColor" : "none"}/></button><div><strong>{row.base}{rowGroup && !rowGroup.child && rowGroup.group.others.length ? <button type="button" className="scanner-group-toggle" aria-expanded={openGroup === row.base} aria-label={`${openGroup === row.base ? "收起" : "展开"} ${row.base} 的其他 ${rowGroup.group.others.length} 个组合`} onClick={() => toggleGroup(row.base)}>+{rowGroup.group.others.length}<ChevronDown size={11} aria-hidden="true"/></button> : null}</strong><small>{row.crossCurrency ? `${row.long.quoteCurrency} / ${row.short.quoteCurrency}` : row.long.quoteCurrency}{row.fxAdjusted ? " · 已换汇" : isVar && row.crossCurrency ? " · 跨币结算" : ""}</small></div></th>
          {visibleColumns.map(column => <td key={column.id} data-column={column.id} className={column.id === "tradeEntry" ? undefined : "scanner-number"}>{cells[column.id]}</td>)}
          <td className="perp-expand-cell"><button type="button" aria-label={`${isExpanded ? "收起" : "展开"} ${pairLabel} ${isVar ? "Variational 历史资金费与报价" : "质量依据与各平台报价"}`} aria-expanded={isExpanded} aria-controls={detailId} onClick={() => inspect(row, true)}><ChevronDown size={16}/></button></td>
        </tr>{isExpanded ? <tr className="perp-detail-row" id={detailId}><td colSpan={visibleColumns.length + 2}>
          <div className="perp-inspection-bar"><p role="status"><strong>行情已暂停</strong> · 保留 {stamp(data?.generatedAt)} 的排名与报价{!isVar && now - row.updatedAt > (data?.staleAfterMs ?? 30_000) ? " · 报价已过期，仅供核对" : ""}</p><button type="button" onClick={() => setInspection(null)}>收起并恢复</button></div>
          {isVar ? <>
            <div className="scanner-detail-evidence">
              <p>Variational 跨所资金费组合 · 8h 折算费差 {scannerPercent(fundingSpread === null ? null : fundingSpread * 100)} · 预估年化 {scannerPercent(annualized, 1)}{varMeta!.payback ? ` · Var 点差回本 ${formatPayback(varMeta!.payback, "current")}` : ""}</p>
              <a className="perp-refresh" href="#/var-screener">前往 Var 标的筛选</a>
            </div>
            <div className="perp-detail-navigation">
              <div role="tablist" aria-label="Variational 组合详情" onKeyDown={event => {
                const tabs: readonly ("execution" | "quotes")[] = ["execution", "quotes"];
                const activeTab = detailTab === "quotes" ? "quotes" : "execution";
                const index = tabs.indexOf(activeTab);
                const next = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length]
                  : event.key === "ArrowLeft" ? tabs[(index + tabs.length - 1) % tabs.length]
                  : event.key === "Home" ? tabs[0]
                  : event.key === "End" ? tabs[tabs.length - 1]
                  : null;
                if (next) {
                  event.preventDefault();
                  setDetailTab(next);
                  document.getElementById(`${detailId}-tab-${next}`)?.focus();
                }
              }}>
                {([{ id: "execution", label: "资金费历史与稳定度" }, { id: "quotes", label: "各平台报价" }] as const).map(tab => {
                  const activeTab = detailTab === "quotes" ? "quotes" : "execution";
                  return <button type="button" role="tab" key={tab.id} id={`${detailId}-tab-${tab.id}`} aria-selected={activeTab === tab.id} tabIndex={activeTab === tab.id ? 0 : -1} aria-controls={`${detailId}-content`} onClick={() => setDetailTab(tab.id)}>{tab.label}</button>;
                })}
              </div>
              <div className="perp-detail-actions">
                <NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} varMeta={varNativeMeta}/>
                <button type="button" onClick={() => blockPair(row)}><X size={13}/>屏蔽组合</button>
              </div>
            </div>
            <div role="tabpanel" id={`${detailId}-content`} aria-labelledby={`${detailId}-tab-${detailTab === "quotes" ? "quotes" : "execution"}`} className="perp-detail-content"><LazyBoundary key={`${rowKey}:${detailTab === "quotes" ? "quotes" : "execution"}`} what="Variational 组合详情" className="perp-notice"><Suspense fallback={<p role="status">正在加载 Variational 组合详情…</p>}>
              {detailTab === "quotes"
                ? <><PerpetualVarQuoteBanner meta={varMeta!} restAt={activeVarRestAt}/><QuoteDetails quotes={detailQuotes} venues={allVenues} mode={filters.priceMode} now={now} staleAfterMs={data?.staleAfterMs ?? 30_000}/></>
                : <PerpetualVarDetail meta={varMeta!} pageWindow={varPrefs.stabilityWindow} restAt={activeVarRestAt} statsUnsupported={varStatsUnsupported} onExpired={onExpired}/>}
            </Suspense></LazyBoundary></div>
          </> : <>
            <div className="scanner-detail-evidence"><button type="button" className="perp-refresh" onClick={() => openChart(row)}>创建价差图表 · 资金费稳定度</button><DelistingNotice quote={row.long} now={now}/><DelistingNotice quote={row.short} now={now}/><FundingHistory long={fundingHistoryReport?.legs[`${row.long.exchange}:${row.long.symbol}`]} short={fundingHistoryReport?.legs[`${row.short.exchange}:${row.short.symbol}`]} now={now}/><p>所需资本 {rowCapital.capitalPercent === null ? "—" : `${rowCapital.capitalPercent.toFixed(1)}%`} 多腿名义 · ROC（{capitalAssumptions.holdingHours}h）{scannerPercent(rowRoc.rocPercent, 2)} · 资金费年化 ROC {scannerPercent(rowRoc.fundingRocAnnualizedPercent, 1)}{rowRoc.reason ? ` · ${rowRoc.reason}` : ""}</p>{fundingScenario ? <p>未来 24h 资金费 {percent(fundingScenario.fundingPercent, 4)} · 未来 24h 扣费后 {percent(fundingScenario.estimatedNetPercent, 4)}{fundingScenario.reasons.length ? ` · ${fundingScenario.reasons[0]}` : ""}</p> : null}</div>
            <div className="perp-detail-navigation"><div role="tablist" aria-label="组合详情" onKeyDown={event => { const tabs: DetailTab[] = ["execution", "quality", "exit", "quotes"]; const index = tabs.indexOf(detailTab); const next = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length] : event.key === "ArrowLeft" ? tabs[(index + tabs.length - 1) % tabs.length] : event.key === "Home" ? tabs[0] : event.key === "End" ? tabs[tabs.length - 1] : null; if (next) { event.preventDefault(); setDetailTab(next); document.getElementById(`${detailId}-tab-${next}`)?.focus(); } }}>{([{ id: "execution", label: "成交与持有" }, { id: "quality", label: "质量依据" }, { id: "exit", label: "平仓与跟踪" }, { id: "quotes", label: "各平台报价" }] as const).map(tab => <button type="button" role="tab" key={tab.id} id={`${detailId}-tab-${tab.id}`} aria-selected={detailTab === tab.id} tabIndex={detailTab === tab.id ? 0 : -1} aria-controls={`${detailId}-content`} onClick={() => setDetailTab(tab.id)}>{tab.label}</button>)}</div><div className="perp-detail-actions"><NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow}/><button type="button" onClick={() => configureAlert(row)}><Bell size={13}/>{fundingSort ? "设置价差提醒" : "设置提醒"}</button><button type="button" onClick={() => blockPair(row)}><X size={13}/>屏蔽组合</button></div></div>
            <div role="tabpanel" id={`${detailId}-content`} aria-labelledby={`${detailId}-tab-${detailTab}`} className="perp-detail-content"><LazyBoundary key={`${rowKey}:${detailTab}`} what="组合详情" className="perp-notice"><Suspense fallback={<p role="status">正在加载组合详情…</p>}>
              {detailTab === "execution" ? <><PerpetualExecution onExpired={onExpired} long={row.long} short={row.short} active={opportunitiesActive} now={now}/><PerpetualHolding row={row} budget={qualityBudget} now={now} mode={filters.priceMode} fundingFocused={fundingSort}/></> : detailTab === "quality" ? <QualityEvidence row={row} report={qualityReport} quality={quality!} venues={venues} now={now} slippagePercent={qualityBudget.slippagePercent}/> : detailTab === "exit" ? <PerpetualExit onExpired={onExpired} long={row.long} short={row.short} budget={qualityBudget} active={opportunitiesActive} now={now} onRegistered={() => { leaveChart("positions"); document.getElementById("perp-positions-tab")?.focus(); }}/> : <QuoteDetails quotes={detailQuotes} venues={venues} mode={filters.priceMode} now={now} staleAfterMs={data?.staleAfterMs ?? 30_000}/>}
            </Suspense></LazyBoundary></div>
          </>}
        </td></tr> : null}{openPageGroup && rowKey === lastShownKey && openPageGroup.others.length > shownChildren ? <tr className="scanner-group-more"><td colSpan={visibleColumns.length + 2}>
          <span>{openPageGroup.base} 还有 {openPageGroup.others.length - shownChildren} 个组合未显示：每页最多同时读取 {SCANNER_ROW_BUDGET} 个组合的历史与指标。</span>
          {filters.search !== openPageGroup.base ? <button type="button" onClick={() => { const base = openPageGroup.base; updateFilters({ search: base }); setOpenGroup(base); }}>只看 {openPageGroup.base}</button> : <button type="button" onClick={toggleGrouping}>关闭聚合后翻页查看</button>}
        </td></tr> : null}</Fragment>;
      })}</tbody></table>
      {!rows.length ? <div className="perp-empty"><span aria-hidden="true">—</span><strong>{!data || data.status === "connecting" ? "等待实时报价" : fundingSort ? "暂无符合条件的资金费机会" : "暂无符合条件的价差"}</strong><p>{rangeEmptyMessage || emptyMessage}</p>{quotes.length > 0 ? <button type="button" onClick={resetFilters}>重置筛选</button> : null}</div> : null}
    </div>}
    <div className="perp-pagination"><span>{totalItems ? `${(visiblePage - 1) * itemPageSize + 1}–${Math.min(visiblePage * itemPageSize, totalItems)} / ${totalItems} ${view === "rank" ? groups ? "币种" : "组合" : "报价"}` : `0 ${view === "rank" ? groups ? "币种" : "组合" : "报价"}`}<small>每页 {itemPageSize} {groups ? "个币种" : "条"}{groups ? ` · 共 ${ranking.length} 组合` : ""}</small></span><div><button type="button" aria-label="上一页" disabled={visiblePage <= 1} onClick={() => changePage(visiblePage - 1)}><ChevronLeft size={16}/></button><span>{visiblePage} / {totalPages}</span><button type="button" aria-label="下一页" disabled={visiblePage >= totalPages} onClick={() => changePage(visiblePage + 1)}><ChevronRight size={16}/></button></div></div>
      </div>
    </div>
    {view === "rank" ? <p className="scanner-data-note">点行看 K 线，勾选行首暂停列表并查看组合。点击数值列表头切换升降序，成交额、持仓量和报价可分别按多腿 / 空腿排序；排序覆盖全部筛选结果。资金费差统一折算 / 8h；年化按当前费率简单外推。24h、7 天和 30 天实际为已结算资金费净累计，非账户盈亏。成交额与持仓金额保留来源计价币，点击数值查看来源时间；指标以 30 秒为更新目标，历史每 5 分钟更新，首次回补期间显示采集状态。展开组合可查看双腿累计与成本估算。</p> : null}
    <details className="scanner-tools" open={toolsOpen} onToggle={event => { const open = event.currentTarget.open; setToolsOpen(open); if (open) setToolsVisited(true); }}><summary>监控工具与设置<ChevronDown size={14}/></summary><div className="scanner-tools-content">
      <details className="scanner-advanced-filters"><summary>更多筛选与排序设置</summary>
        <div className="perp-filter-fields">
          <label>价差排序<select aria-label="价差排序" value={filters.sortBy ?? "gross"} onChange={event => {
            const nextSort = event.target.value as PerpetualFilters["sortBy"];
            if (nextSort === "funding" && varScreenerAvailable && varPrefs.includeVariational) clearDefaultSpreadBoundIfNeeded();
            updateFilters({ sortBy: nextSort });
          }}><option value="gross">{filters.priceMode === "mark" ? "标记价差" : "毛价差"}从高到低</option><option value="net" disabled={filters.priceMode === "mark"}>净价差从高到低</option><option value="funding">资金费差从高到低 / 8h</option></select></label>
          <label>报价口径<select value={filters.priceMode} onChange={event => updateFilters({ priceMode: event.target.value as PerpetualPriceMode })}><option value="book">买卖盘口</option><option value="mark">标记价格 · 仅供参考</option></select></label>
          <label>平台组合<select value={filters.pairMode} onChange={event => updateFilters({ pairMode: event.target.value as PerpetualPairMode })}><option value="all">全部组合</option><option value="cex-dex">CEX ↔ DEX</option><option value="cex-cex">CEX ↔ CEX</option><option value="dex-dex">DEX ↔ DEX</option></select></label>
          <label>计价币范围<select value={filters.crossCurrency ? "cross" : "same"} onChange={event => updateFilters({ crossCurrency: event.target.value === "cross" })}><option value="same">仅相同计价币</option><option value="cross">跨计价币 · 按现货汇率校正</option></select></label>
        </div>
        <div className="perp-filter-fields">
          <label>ROC 杠杆 / 倍<input aria-label="ROC 杠杆" type="number" min={1} max={20} step="0.1" value={capitalAssumptions.longLeverage} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) changeCapitalAssumption({ longLeverage: value, shortLeverage: value }); }}/></label>
          <label>ROC 保证金缓冲 / %<input aria-label="ROC 保证金缓冲" type="number" min={0} max={100} step="1" value={capitalAssumptions.marginBufferPercent} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) changeCapitalAssumption({ marginBufferPercent: value }); }}/></label>
          <label>收益估算本金 / USDT<input aria-label="收益估算本金" type="number" min={1} max={10000000} step="any" value={principal} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) setPrincipal(normalizeScannerPrincipal(value)); }}/></label>
          <label>ROC 持有 / 小时<input aria-label="ROC 持有小时" type="number" min={1} max={168} step="1" value={capitalAssumptions.holdingHours} onChange={event => { const value = event.target.valueAsNumber; if (Number.isFinite(value)) changeCapitalAssumption({ holdingHours: value }); }}/></label>
        </div>
        <p className="scanner-data-note">ROC 假设仅用于估算所需资本与资本回报，不改变交易所实际保证金；默认按两腿 3x、20% 缓冲、24 小时连续外推；资金费按同数量双腿的各自名义金额加权，假设退出价差归零。与按实际结算时点计数的 24h 估算口径不同。</p>
        {favorites.size ? <div className="perp-saved-legacy"><span>旧版币种自选（包含全部组合）</span>{filters.favorites.map(base => <button type="button" key={base} onClick={() => updateFilters({ favorites: filters.favorites.filter(item => item !== base) })}>{base}<X size={12}/><span className="perp-sr-only">移除币种自选</span></button>)}</div> : null}
        {favoritePairs.size ? <details className="perp-blocked"><summary>管理 {favoritePairs.size} 个自选组合</summary><ul>{filters.favoritePairs!.map(key => <li key={key}><span>{pairName(key)}</span><button type="button" onClick={() => updateFilters({ favoritePairs: filters.favoritePairs!.filter(item => item !== key) })}>取消收藏</button></li>)}</ul></details> : null}
        {(filters.blockedPairs?.length ?? 0) > 0 ? <details className="perp-blocked"><summary>已屏蔽 {filters.blockedPairs!.length} 个组合</summary><ul>{filters.blockedPairs!.map(key => <li key={key}><span>{pairName(key)}</span><button type="button" onClick={() => updateFilters({ blockedPairs: filters.blockedPairs!.filter(item => item !== key) })}>恢复</button></li>)}</ul></details> : null}
        <div className="perp-filter-footer"><span>范围、筛选与组合自选保存在当前浏览器</span><button type="button" onClick={resetFilters}>重置全部筛选</button></div>
      </details>
      <div className="scanner-venue-presets">
        <button type="button" className="perp-tool-button" title="仅筛选 Binance、Bybit、OKX 同计价币组合，对应原生跨所套利范围" onClick={() => { changeView("rank"); updateFilters({ exchanges: ["binance", "bybit", "okx"], crossCurrency: false, pairMode: "cex-cex", priceMode: "book", search: "", favoritesOnly: false, sortBy: "gross", minSpreadPercent: 0 }); }}>原生三所</button>
      </div>
      {toolsVisited ? <LazyBoundary what="自选交易对管理" className="perp-notice"><Suspense fallback={<p role="status">正在加载自选交易对管理…</p>}><PerpetualManualPairs onExpired={onExpired} snapshot={data} mode={filters.priceMode} now={now} budget={qualityBudget} active={opportunitiesActive && toolsOpen} paused={paused}/></Suspense></LazyBoundary> : null}
      <div id="perpetual-health-region" hidden={!healthOpen}><LazyBoundary what="报价健康" className="perp-notice"><Suspense fallback={<p role="status">正在加载报价健康…</p>}>{healthOpen ? <PerpetualHealth onExpired={onExpired} active={toolsOpen && healthOpen} defaultOpen/> : null}</Suspense></LazyBoundary></div>
      <div id="perpetual-alert-region" hidden={!alertsOpen}><LazyBoundary what="机会提醒" className="perp-notice"><Suspense fallback={<p role="status">正在加载机会提醒…</p>}>{alertsVisited ? <PerpetualAlerts onExpired={onExpired} active={toolsOpen && alertsOpen} pair={alertPair} budget={qualityBudget} defaultOpen/> : null}</Suspense></LazyBoundary></div>
      {toolsVisited ? <LazyBoundary what="配置导入与导出" className="perp-notice"><Suspense fallback={<p role="status">正在加载配置导入导出…</p>}><PerpetualPreferencesTransfer /></Suspense></LazyBoundary> : null}
      {toolsVisited ? <LazyBoundary what="质量评分与成本设置" className="perp-notice"><Suspense fallback={<p role="status">正在加载质量评分设置…</p>}><PerpetualFeeSettings budget={qualityBudget} onChange={next => { setInspection(null); setQualityBudget(next); }}/></Suspense></LazyBoundary> : null}
      <p className="perp-quality-caption">{qualityLoading ? "质量资料更新中" : qualityReport ? `质量资料最近读取 ${stamp(qualityReport.generatedAt)}` : "质量资料采集中"} · {quoteQuality.stale} 条报价过期 / {quoteQuality.unavailable} 条暂缺</p>
      {qualityError || qualityReport?.error ? <p className="perp-quality-notice" role="status">{qualityError || qualityReport?.error}</p> : null}
    </div></details>
    <details className="perp-method"><summary>计算口径与数据时间</summary><p>毛价差 =（做空平台价格 ÷ 做多平台价格 − 1）× 100%。买卖盘口取买入卖一、卖出买一；标记价格取两平台标记价。做多与做空必须来自不同在线平台，两腿价格时间相差不超过 5 秒；同一币种的所有有效平台与合约组合分别参与排名，按所选毛价差或净价差从高到低排列。净价差扣除双腿 taker 往返费与滑点预算，尚未计持有期资金费和退出价差；缺失费率的组合在净排序中置后，净价差显示缺失状态。</p><p>资金费差 = 做空腿费率 × 8 ÷ 该腿周期小时数 − 做多腿费率 × 8 ÷ 该腿周期小时数。正值表示按当前费率估算的净收入，负值为净支出；不是已结算收益。资金费或实际周期缺失、超过 5 分钟未更新时显示「—」。在「资金费套利」模式下开启「含 Variational」后，Variational 永续合约通过 `/api/var-screener`（30–60 秒公开统计）与 `/api/var-screener/funding-stats`（自采 15 分钟桶）并入跨所资金费比选，支持 24h / 3d / 7d 资费稳定度筛选、表头排序、点差回本与 15 分钟历史曲线；Variational 不提供实时买卖盘口 WS、小时 K 线与历史已结算接口，因此不参与价格套利排名、盘口质量评分与 ROC 估算。</p><p>资金费排序按 8 小时折算费差从高到低排列；开仓价差、资金费差和年化分别使用筛选面板中可见的范围，支持负值。24h 估算以单腿名义金额为基准，按两腿各自下次结算时间及周期计数，假设费率与入场价差不变，扣除往返 taker 手续费和滑点预算；不包含价差收益，也不代表已锁定利润。下次结算时间缺失或已过时，保留折算费差供比较，实际结算估算显示「—」。现有机会提醒仅按净价差触发。</p><p>所需资本按两腿各自名义 ÷ 假设杠杆后相加，再乘以（1 + 保证金缓冲）估算，分母为做多腿名义；ROC =（净价差 + 持有期资金费）÷ 所需资本，资金费按同数量双腿各自名义金额加权，连续外推当前费率，假设退出价差归零。它与按实际结算时点计数的 24h 估算口径不同；缺少资金费时明确标为仅价差情景。年化资金费 ROC 只外推当前两腿费率，不年化一次性价差收敛；综合年化 ROC 未作为表格指标，避免把一次性价差收敛当成可重复收益。假设可在“监控工具与设置 → 更多筛选与排序设置”调整，估算结果不等于交易所实际保证金。</p><p>过去 1 / 3 / 7 / 30 天只累计两腿共同截止时间前对应窗口内的真实结算记录，窗口为（截止 − 时长，截止]。净累计 = 空腿费率累计 − 多腿费率累计，分母为单腿等名义本金，不复利、不含交易成本，也不是账户实际收益。窗口前缺少真实结算、窗口内无记录或按历史周期发现结算缺口时显示「—」，该窗口暂不参与筛选和数值排序；双腿合约与当前行方向一致。历史资料约每 5 分钟更新，过期或刷新失败时保留上次累计并标注状态。</p><p>价格超过 {(data?.staleAfterMs ?? 30_000) / 1000} 秒未更新会退出排名，成交价不会代替缺失盘口。报价时间取两腿较早的价格时间，所有时钟均为北京时间。毛价差未计手续费、滑点、深度和资金费；跨平台对冲仍存在成交差异。</p><p>筛选分权重：市值、市值 / FDV、官方多空拥挤度各 10%，近 1 小时价差持续性 10%，近 24 小时报价收窄证据 40%，资金费收入方向 20%。价差持续存在不代表会收窄；冷启动收窄统计至少积累 12 小时，且需 6 个完整 1h 窗口。只使用真实采样，缺失项不补零；资料不足时暂不评分，分数不代表盈利概率。质量、手续费和资金费差均对应当前行的做多与做空合约组合；净排序依据为扣费后的估算价差，质量分不代表成交容量。1h 历史偏离仅在至少 30 个有效样本、覆盖不低于 50% 时展示，1 bp = 0.01 个百分点。</p><p>每 5 分钟核对交易所公开合约目录；未标记不代表尚未公告，公开接口信息可能不完整。</p><p>最近快照 {stamp(data?.generatedAt)}。展开详情时保留当前列表、页码、平台组合及报价，并暂停本页行情接收；来源时间继续计时，过期值仅供核对。收起、翻页或修改筛选后恢复，后台采集与低频质量资料查询继续运行。页面每 20 秒应用最新行情，首次打开和手动刷新立即显示；已显示的报价即将过期而更新已到达时提前应用，不会因等待刷新而退出排名；后台保留连接，返回显示最新已接收数据。切换监控后暂停本页接收，服务器采集继续运行；推送中断时自动切换为每 20 秒快照，并尝试恢复推送。</p></details>
    </>}
  </section>;
}
