import { Bell } from 'lucide-react';
import type { PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import type { PerpetualFilters } from '../../../src/vendor/perpetual-spreads.ts';
import { RelatedPositions } from '../monitor/MonitorRelated.tsx';
import type { CompiledScannerRanges } from './perpetual-scanner-filters.ts';
import type { ScannerSort } from './perpetual-scanner-sort.ts';
import { SCANNER_COLUMNS } from './perpetual-scanner.ts';
import { stamp } from './PerpetualShared.tsx';
import { RANKING_INTERVAL_SECONDS } from './use-perpetual-ranking-order.ts';

export interface PerpetualStatusNoticesProps {
  paused: boolean;
  interrupted: boolean;
  expired: boolean;
  error: string | null | undefined;
  dataStatus: string | undefined;
  dataGeneratedAt: number | undefined;
  dataStorageError: string | null | undefined;
  statusText: string;
  order: { fixed: boolean; changeFixed: (fixed: boolean) => void; reorder: () => void } | null;
  transportText: string;
  totalItems: number;
  view: 'rank' | 'quotes';
  groupsPresent: boolean;
  liveExchanges: number;
  exchangesLength: number;
  contextBases: string[];
  onExpired: () => void;
  toolsOpen: boolean;
  alertsOpen: boolean;
  onOpenAlerts: () => void;
  ranges: CompiledScannerRanges;
  categoryRankingLength: number;
  opportunityCount: number;
  invalidDays: boolean;
  rankingLength: number;
  rangePending: number;
  rangeMissing: number;
  scannerError: string | null | undefined;
  scannerLoading: boolean;
  scannerProgressDeferred: number;
  sortPending: number;
  children?: React.ReactNode;
  varModeActive: boolean;
  hasSpreadRangeInput: boolean;
  onClearSpreadRange: () => void;
  problem: string;
  equityReviews: readonly string[];
  anomalyReviews: readonly string[];
  truthGuardCount: number;
  truthPending: number;
  curatedPending?: number;
  curatedMissing?: number;
  fundamentalsNotice?: string | null;
  onSwitchToAllMarket?: () => void;
  stabilityFilterActive: boolean;
  stabilityAllowVarSampled?: boolean;
  stabilityPending: number;
  stabilityMissing: number;
  onDisableStabilityFilter: () => void;
  depthVerifyError: string;
  depthDeferred: boolean;
  depthUnavailableReason: string | null;
  effectiveScannerSort: ScannerSort | null;
  sortNeedsFx: boolean;
  fx: PerpetualFxSnapshot | null;
  fxError: string;
  filters: PerpetualFilters;
  fundingHistoryError: string | null | undefined;
  marketMetricsError: string | null | undefined;
  now: number;
}

export function PerpetualStatusNotices(props: PerpetualStatusNoticesProps) {
  const {
    expired, error, dataStatus, dataGeneratedAt, dataStorageError,
    statusText, transportText, totalItems, view, groupsPresent, liveExchanges, exchangesLength,
    contextBases, onExpired, toolsOpen, alertsOpen, onOpenAlerts,
    ranges, categoryRankingLength, rankingLength, rangePending, rangeMissing,
    scannerError, scannerLoading, scannerProgressDeferred, sortPending,
    varModeActive, hasSpreadRangeInput, onClearSpreadRange,
    problem, equityReviews, anomalyReviews, truthGuardCount, truthPending,
    curatedPending = 0, curatedMissing = 0, fundamentalsNotice = null, onSwitchToAllMarket,
    stabilityFilterActive, stabilityAllowVarSampled = false, stabilityPending, stabilityMissing, onDisableStabilityFilter,
    depthVerifyError, depthDeferred, depthUnavailableReason,
    effectiveScannerSort, sortNeedsFx,
    fx, fxError, filters, fundingHistoryError, marketMetricsError, now,
  } = props;
  const rejected = Math.max(0, categoryRankingLength - rankingLength - curatedPending - curatedMissing - rangePending - rangeMissing - stabilityPending - stabilityMissing - truthPending);
  const warning = expired || error || problem || props.interrupted || dataStatus === 'unavailable' || dataStatus === 'snapshot';
  const current = !props.paused && (dataStatus === 'live' || dataStatus === 'partial');

  return <>
    <div className="scanner-status">
      <div className={`perp-connection ${warning ? 'is-warning' : current ? 'is-online' : 'is-idle'}`} role="status">
        <i aria-hidden="true"/>{statusText}<span>{transportText}</span>
      </div>
      <span><b>{totalItems}</b> {view === 'rank' ? groupsPresent ? '币种' : '组合' : '报价'}</span>
      <span><b>{liveExchanges} / {exchangesLength}</b> 平台在线</span>
      <span>更新 {stamp(dataGeneratedAt)} 北京时间</span>
      {props.order && <div className="perp-price-mode" role="group" aria-label="卡片与排行顺序" title="报价继续更新，失效组合及时移除">
        <button type="button" className={!props.order.fixed ? 'active' : ''} aria-pressed={!props.order.fixed}
          onClick={() => props.order?.changeFixed(false)}>每 {RANKING_INTERVAL_SECONDS} 秒重排</button>
        <button type="button" className={props.order.fixed ? 'active' : ''} aria-pressed={props.order.fixed}
          onClick={() => props.order?.changeFixed(true)}>固定顺序</button>
        <button type="button" onClick={props.order.reorder}>立即重排</button>
      </div>}
      <span className="scanner-direction-key"><i className="positive">多</i> 做多腿在上 <i className="negative">空</i> 做空腿在下</span>
    </div>
    {props.children}
    <div className="perp-scan-diagnostics">
    <RelatedPositions market="perpetual" symbols={contextBases} onExpired={onExpired} extra={<button type="button" className="detail-side-action" aria-expanded={toolsOpen && alertsOpen} aria-controls="perpetual-alert-region" onClick={onOpenAlerts}><Bell size={13} aria-hidden="true"/>提醒设置</button>}/>
    {view === 'rank' && (ranges.active.length > 0 || props.opportunityCount > 0 || truthGuardCount > 0 || stabilityFilterActive) ? <div className="scanner-filter-progress" role="status" aria-label="全量筛选状态">
      {!ranges.valid || props.invalidDays ? <span className="scanner-filter-pending">请修正无效范围</span> : <>
        <span>筛选范围：全部 {categoryRankingLength} 个候选组合</span><span>匹配 {rankingLength}</span>
        {rejected > 0 ? <span>未达条件 {rejected}</span> : null}
        {curatedPending > 0 ? <span className="scanner-filter-pending">精选元数据/流动性待补齐 {curatedPending}</span> : null}
        {stabilityPending > 0 ? <span className="scanner-filter-pending">30天稳健待补齐 {stabilityPending}{scannerLoading ? ' · 自动补齐中' : ''}</span> : null}
        {rangePending > 0 ? <span className="scanner-filter-pending">{!ranges.needsMetrics && ranges.historyHours.length === 1 && ranges.historyHours[0] === 720 ? '30天历史待补齐' : '待采集'} {rangePending}{scannerLoading ? ' · 自动补齐中' : ''}</span> : null}
        {truthPending > 0 ? <span className="scanner-filter-pending">真实性核验中 {truthPending}</span> : null}
        {curatedMissing > 0 ? <span>流动性缺失或过期 {curatedMissing}</span> : null}
        {stabilityMissing > 0 ? <span>未满30天或历史缺失 {stabilityMissing}</span> : null}
        {rangeMissing > 0 ? <span>缺失或过期 {rangeMissing}</span> : null}
        {scannerProgressDeferred > 0 ? <span>部分数据稍后重试</span> : null}
      </>}
      {varModeActive && stabilityFilterActive && !stabilityAllowVarSampled ? <span className="scanner-var-spread-note">30天稳健筛选正排除 Variational 组合（无已结算历史接口）<button type="button" onClick={onDisableStabilityFilter}>暂闭30天稳健</button></span> : null}
      {varModeActive && hasSpreadRangeInput ? <span className="scanner-var-spread-note">开仓价差范围正排除 Variational 组合（无实时盘口）<button type="button" onClick={onClearSpreadRange}>清除开仓价差范围</button></span> : null}
    </div> : null}
    {view === 'rank' && fundamentalsNotice ? <div className="perp-notice" role="status">{fundamentalsNotice}{onSwitchToAllMarket ? <> <button type="button" className="scanner-inline-link" onClick={onSwitchToAllMarket}>切全市场</button></> : null}</div> : null}
    {problem ? <div className="perp-notice" role="status">{problem}</div> : null}
    {view === 'rank' && equityReviews.length > 0 ? <details className="perp-notice">
      <summary>每股报价口径待复核 · {equityReviews.length} 个组合暂停排名（类别与多空方向筛选前）</summary>
      <ul>{equityReviews.slice(0, 50).map(reason => <li key={reason}>{reason}</li>)}</ul>
      {equityReviews.length > 50 ? <p>当前列出前 50 项，可按股票代码筛选。</p> : null}
    </details> : null}
    {view === 'rank' && anomalyReviews.length > 0 ? <details className="perp-notice">
      <summary>异价 / 同代码异币熔断 · {anomalyReviews.length} 个组合暂停排名</summary>
      <ul>{anomalyReviews.slice(0, 50).map(reason => <li key={reason}>{reason}</li>)}</ul>
      {anomalyReviews.length > 50 ? <p>当前列出前 50 项，可搜索具体币种核对。</p> : null}
    </details> : null}
    {view === 'rank' && effectiveScannerSort ? <div className="scanner-filter-progress" role="status" aria-label="全量排序状态"><span>排序：{SCANNER_COLUMNS.find(column => column.id === effectiveScannerSort.column)?.label}{effectiveScannerSort.leg ? ` · ${effectiveScannerSort.leg === 'long' ? '多腿' : '空腿'}` : ''} · {effectiveScannerSort.direction === 'desc' ? '从高到低' : '从低到高'}</span><span>{effectiveScannerSort.column === 'fundingStability' ? '按 Var 稳定度排序，常规 11 所与无历史项置后' : effectiveScannerSort.column === 'fundingStability30d' ? '按 30天日均净费 × 30d/7d正日占比并惩罚回撤与连负排序；未满30天、有缺口或过期置后' : `${sortNeedsFx ? '按 USDT 等值比较，显示保留原币；' : ''}缺失或过期置后`}</span>{sortPending > 0 ? <span className="scanner-filter-pending">排序数据待采集 {sortPending}{scannerLoading ? ' · 自动补齐中' : ''}</span> : null}</div> : null}
    </div>
    {dataStorageError ? <div className="perp-notice" role="status">快照保存异常：{dataStorageError}</div> : null}
    {view === 'rank' && scannerError ? <p className="perp-quality-notice" role="status">{scannerError}</p> : null}
    {view === 'rank' && ranges.needsFx && fxError && !filters.crossCurrency ? <p className="perp-quality-notice" role="status">金额筛选所需汇率暂不可用，缺失汇率的组合暂不匹配。</p> : null}
    {view === 'rank' && sortNeedsFx && fxError && !filters.crossCurrency ? <p className="perp-quality-notice" role="status">排序所需汇率暂不可用，缺失汇率的组合排在末尾。</p> : null}
    {view === 'rank' && fundingHistoryError ? <p className="perp-quality-notice" role="status">{fundingHistoryError}</p> : null}
    {view === 'rank' && marketMetricsError ? <p className="perp-quality-notice" role="status">{marketMetricsError}</p> : null}
    {view === 'rank' && depthVerifyError ? <p className="perp-quality-notice" role="status">{depthVerifyError}</p> : null}
    {view === 'rank' && !depthVerifyError && depthUnavailableReason ? <p className="perp-quality-notice" role="status">{depthUnavailableReason}</p> : null}
    {view === 'rank' && !depthVerifyError && !depthUnavailableReason && depthDeferred ? <p className="perp-quality-notice" role="status">当前主机负载偏高，后台自动深度核验已暂缓；可点行手动校验盘口。</p> : null}
    {filters.crossCurrency ? <p className="perp-currency-warning">{fxError || (fx ? `汇率快照 ${stamp(fx.generatedAt)} · 仅纳入有新鲜买卖汇率的组合；USD 等缺失汇率不假定等于 1。换汇手续费另计。` : '正在读取现货汇率，缺失汇率的跨币组合暂不参与排名。')}</p> : null}
    {filters.crossCurrency && fx ? <details className="perp-fx-details"><summary>查看每条汇率的来源时间与买卖价</summary><div>{['USDC', 'USD1', 'USDG', 'USD'].map(currency => { const rate = fx.rates[currency]; return <p key={currency}><strong>{currency} / USDT</strong> · {rate ? <>买 {rate.bid.toFixed(6)} / 卖 {rate.ask.toFixed(6)} · 源时间 {stamp(rate.at)}{now - rate.at > fx.staleAfterMs ? ' · 已过期' : ''}</> : '未纳入'}{fx.reasons?.[currency] ? <span> · {fx.reasons[currency]}</span> : null}</p>; })}</div></details> : null}
  </>;
}
