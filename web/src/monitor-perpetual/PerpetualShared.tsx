import { useSyncExternalStore } from 'react';
import { fundingWindowTotal, type PerpetualFundingLeg } from '../../../src/vendor/perpetual-funding-history.ts';
import { quoteCurrencyFx, type PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import type { PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import type { OpportunityQuality } from '../../../src/vendor/perpetual-quality.ts';
import { classifyPerpetualQuote, isQuoteReduceOnly, normalizedFunding8h, quotePriceTime, quoteTopNotionalUsd, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange, PerpetualPriceMode, PerpetualQuote } from '../../../src/vendor/perpetual-types.ts';
import { SCANNER_COLUMNS, type ScannerColumnId } from './perpetual-scanner.ts';
import { formatCompactUsd } from './perpetual-truth.ts';
import type { scannerCapitalMetrics } from './perpetual-capital.ts';
import type { VarPairMeta } from './perpetual-variational.ts';
import type { StabilityFilter } from '../var-screener/var-screener.ts';

export type DetailTab = 'execution' | 'quality' | 'exit' | 'quotes';
export type ScannerRowCapital = { capitalPercent: number | null; reason: string };
export type ScannerRowRoc = { rocPercent: number | null; fundingRocAnnualizedPercent: number | null; fundingAvailable: boolean; reason: string };
export type ScannerRowBreakEven = ReturnType<typeof scannerCapitalMetrics>['breakEven'];

export const sortableScannerColumns = new Set<string>(['fdv', 'fundingSpread', 'fundingStability30d', 'depth', 'annualized', 'volume', 'openInterest', 'quote', 'spread', 'capital', 'roc', 'history24h', 'history7d', 'history30d', 'quality']);
export const primaryColumns: readonly ScannerColumnId[] = ['pair', 'spread', 'fundingSpread', 'quote'];
export const rankColumns = [
  ...primaryColumns.map(id => SCANNER_COLUMNS.find(column => column.id === id)!),
  { id: 'tradeEntry' } as const,
  ...SCANNER_COLUMNS.filter(column => !primaryColumns.includes(column.id)),
];
export const fundingPrimaryColumns: readonly ScannerColumnId[] = ['pair', 'fundingSpread', 'fundingStability30d', 'depth'];
const fundingSecondaryHistoryColumns: readonly ScannerColumnId[] = ['history30d', 'history7d', 'history24h'];
export const fundingRankColumns = [
  ...fundingPrimaryColumns.map(id => SCANNER_COLUMNS.find(column => column.id === id)!),
  { id: 'tradeEntry' } as const,
  ...fundingSecondaryHistoryColumns.map(id => SCANNER_COLUMNS.find(column => column.id === id)!),
  ...SCANNER_COLUMNS.filter(column => !fundingPrimaryColumns.includes(column.id) && !fundingSecondaryHistoryColumns.includes(column.id)),
];
export const emptyQuotes: PerpetualQuote[] = [];
export const emptyExchanges: PerpetualExchange[] = [];
export const emptySpreads: PerpetualSpread[] = [];
export const emptyRanking = { ranking: emptySpreads, equityReviews: [] as string[], anomalyReviews: [] as string[] };
export const emptyVarMeta = new Map<string, VarPairMeta>();
export const emptyVarMetrics: Record<string, PerpetualMarketMetricsLeg> = {};
export const exchangeLabels = { connecting: '连接中', live: '实时', stale: '已过期', error: '连接异常', disabled: '未启用' };
export const VAR_STABILITY_FILTERS: readonly { id: StabilityFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'sufficient', label: '样本充足' },
  { id: 'medium_plus', label: '较稳+' },
  { id: 'high', label: '仅高稳' },
];

export const clockFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
export const delistingFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
export const stamp = (value: number | null | undefined) => value && Number.isFinite(value) ? clockFormat.format(value) : '—';
export const percent = (value: number | null, digits = 3) => value === null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}%`;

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
export function QuoteAge({ at, readNow }: { at: number; readNow: () => number }) {
  const seconds = useSyncExternalStore(subscribeAge, () => Math.max(0, Math.floor((readNow() - at) / 1000)));
  return <>{seconds} 秒前</>;
}

export const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const priceFormats = [2, 4, 6, 12].map(maximumFractionDigits => new Intl.NumberFormat('en-US', { maximumFractionDigits }));
export function price(value: number | null) {
  if (value === null || !Number.isFinite(value) || value <= 0) return '—';
  if (value < 0.00000001) return value.toExponential(4);
  return priceFormats[value >= 1000 ? 0 : value >= 1 ? 1 : value >= 0.01 ? 2 : 3]!.format(value);
}
export function pairName(key: string) {
  try { const [base, long, short] = JSON.parse(key) as string[]; return `${base} · 多 ${long} / 空 ${short}`; }
  catch { return key; }
}
export function fundingDifference(row: PerpetualSpread, now: number) {
  const long = normalizedFunding8h(row.long, now), short = normalizedFunding8h(row.short, now);
  return long === null || short === null ? null : short - long;
}

export function QualityCell({ quality, pairLabel, onInspect }: { quality: OpportunityQuality; pairLabel: string; onInspect: () => void }) {
  return <button type="button" className={`perp-quality-grade ${quality.grade}`} aria-label={`查看 ${pairLabel} 聚合质量依据：${quality.label}${quality.score === null ? '' : `，${quality.score} 分`}，数据覆盖 ${quality.coverage}%`} onClick={onInspect}>
    <strong>{quality.label}<b>{quality.score === null ? '—' : quality.score}<small>{quality.score === null ? '' : '/100'}</small></b></strong>
    <span>数据覆盖 {quality.coverage}%</span>
    <span className="perp-quality-signals">{Object.entries(quality.profiles).map(([key, profile]) => <span key={key} className={profile.status} title={profile.detail}>{profile.label}</span>)}</span>
  </button>;
}

export function DelistingNotice({ quote, now }: { quote: PerpetualQuote; now: number }) {
  const reduceOnly = isQuoteReduceOnly(quote, now);
  if (!quote.delisting && !reduceOnly) return null;
  if (!quote.delisting && reduceOnly) {
    const roAt = typeof quote.reduceOnlyAt === 'number' && Number.isFinite(quote.reduceOnlyAt) && quote.reduceOnlyAt > 0 ? quote.reduceOnlyAt : null;
    return <div className="perp-delisting is-due">
      <span className="perp-delisting-label">仅平仓 / 只减仓</span>
      {roAt !== null ? <span className="perp-delisting-time"><time dateTime={new Date(roAt).toISOString()}>{delistingFormat.format(roAt)}</time> <span className="perp-delisting-zone">北京时间</span></span> : null}
    </div>;
  }
  const at = typeof quote.delistingAt === 'number' && Number.isFinite(quote.delistingAt) && quote.delistingAt > 0 ? quote.delistingAt : null;
  const due = at !== null && now >= at;
  return <div className={`perp-delisting${due ? ' is-due' : ''}`}>
    <span className="perp-delisting-label">{due ? '已到下架时间' : reduceOnly ? '只减仓 · 即将下架' : '即将下架'}</span>
    <span className="perp-delisting-time">{at === null ? '下架时间待公布' : <><time dateTime={new Date(at).toISOString()}>{delistingFormat.format(at)}</time> <span className="perp-delisting-zone">北京时间</span></>}</span>
  </div>;
}

const fundingHistoryStatus = { pending: '采集中', partial: '历史不足', stale: '已过期', error: '更新失败', unsupported: '不支持', ready: '' };
export function FundingHistory({ long, short, now }: { long: PerpetualFundingLeg | undefined; short: PerpetualFundingLeg | undefined; now: number }) {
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

export function QuoteDetails({ quotes, venues, mode, now, staleAfterMs, standalone = false, fx = null }: { quotes: PerpetualQuote[]; venues: Map<string, PerpetualExchange>; mode: PerpetualPriceMode; now: number; staleAfterMs: number; standalone?: boolean; fx?: PerpetualFxSnapshot | null }) {
  return <div className={`perp-detail ${standalone ? 'perp-all-quotes' : ''}`}>{!standalone ? <div className="perp-detail-heading"><strong>各平台报价</strong><span>按交易所展示，过期报价仅供核对</span></div> : null}
    <div className="perp-detail-scroll"><table><thead><tr><th>币种 / 交易所 / 合约</th><th>买一 / 卖一</th><th>标记价</th><th>资金费 / 原周期</th><th>折算 / 8h</th><th>下次结算</th><th>价格状态</th></tr></thead>
      <tbody>{quotes.map(quote => {
        const venue = venues.get(quote.exchange);
        const freshness = classifyPerpetualQuote(quote, mode, now, staleAfterMs);
        const fresh = venue?.status === 'live' && freshness === 'fresh';
        const priceTime = quotePriceTime(quote, mode);
        const normalized = normalizedFunding8h(quote, now);
        const quoteFx = quoteCurrencyFx(quote.quoteCurrency, fx, now);
        const bidTop = quoteTopNotionalUsd(quote, 'sell', quoteFx);
        const askTop = quoteTopNotionalUsd(quote, 'buy', quoteFx);
        return <tr key={`${quote.exchange}:${quote.symbol}:${quote.quoteCurrency}`} className={fresh ? undefined : 'perp-quote-stale'}>
          <th scope="row" className="perp-quote-identity"><strong>{quote.displayBase ?? quote.base}</strong><span>{venue?.name ?? quote.exchange}</span><small>{quote.symbol} · {quote.quoteCurrency}</small>{quote.comparable === false ? <small className="perp-unit-note">独立合约 · 不参与跨所排行</small> : null}{quote.contractUnit || quote.collateralCurrency ? <small>{quote.contractUnit ? `单位 ${quote.contractUnit}` : ''}{quote.collateralCurrency ? ` · 抵押 ${quote.collateralCurrency}` : ''}</small> : null}<DelistingNotice quote={quote} now={now}/></th>
          <td data-label="买一 / 卖一">{price(quote.bid)} / {price(quote.ask)}<small>{quote.quoteCurrency}{bidTop !== null || askTop !== null ? ` · 一档 ${formatCompactUsd(bidTop)} / ${formatCompactUsd(askTop)}` : ''}</small></td>
          <td data-label="标记价">{price(quote.mark)}<small>{quote.quoteCurrency}</small></td>
          <td data-label="资金费 / 原周期">{normalized === null ? '—' : percent(quote.fundingRate! * 100, 4)}<small>{quote.fundingIntervalHours ? `每 ${quote.fundingIntervalHours}h` : '周期未知'}</small></td>
          <td data-label="折算 / 8h">{normalized === null ? '—' : percent(normalized * 100, 4)}</td>
          <td data-label="下次结算">{stamp(quote.nextFundingAt)}<small>北京时间</small></td>
          <td data-label="价格状态">{fresh ? '有效' : freshness === 'stale' ? '已过期' : freshness === 'unavailable' ? mode === 'book' ? '暂无有效盘口' : '暂无标记价' : '平台未在线'}<small>{stamp(priceTime)} · {quote.transport.toUpperCase()}</small></td>
        </tr>;
      })}</tbody></table></div>
  </div>;
}
