import { Check, ChevronDown, ChevronLeft, ChevronRight, Star } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import type { PerpetualDepthVerifyReport } from '../../../src/monitor/perpetual-depth-verify.ts';
import type { CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import type { PerpetualScreenMeta } from '../../../src/vendor/perpetual-curated.ts';
import type { PerpetualFundingHistoryReport } from '../../../src/vendor/perpetual-funding-history.ts';
import type { PerpetualFxSnapshot } from '../../../src/vendor/perpetual-fx.ts';
import type { PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import { pairQualityHistory, pairQualityShortTerm, type OpportunityQuality, type PerpetualQualityReport } from '../../../src/vendor/perpetual-quality.ts';
import type { PerpetualScannerDataReport } from '../../../src/vendor/perpetual-scanner-data.ts';
import { perpetualSpreadKey, type PerpetualFilters, type PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange, PerpetualPriceMode, PerpetualQuote } from '../../../src/vendor/perpetual-types.ts';
import type { NativeSpreadImportOptions } from '../native-spread/NativeSpreadImportButton.tsx';
import { scannerCapitalMetrics } from './perpetual-capital.ts';
import type { estimatePerpetualHoldingScenario } from './perpetual-opportunity.ts';
import type { ScannerSort, ScannerSortColumn } from './perpetual-scanner-sort.ts';
import { annualizedFundingPercent, SCANNER_ROW_BUDGET, type ScannerColumnId, type ScannerRowGroup } from './perpetual-scanner.ts';
import { formatNotionalTag } from './perpetual-truth.ts';
import type { VarFundingPreferences, VarPairMeta } from './perpetual-variational.ts';
import { CrossExImportScope } from './CrossExImportButton.tsx';
import { PerpetualScannerDetailRow } from './PerpetualScannerDetail.tsx';
import { buildScannerRowCells } from './PerpetualScannerRowCells.tsx';
import { fundingDifference, QuoteDetails, sortableScannerColumns, type DetailTab } from './PerpetualShared.tsx';

type HoldingScenario = ReturnType<typeof estimatePerpetualHoldingScenario>;

export interface PerpetualScannerTableProps {
  view: 'rank' | 'quotes';
  fundingSort: boolean;
  netSort: boolean;
  filters: PerpetualFilters;
  totalItems: number;
  quotes: readonly PerpetualQuote[];
  quoteRows: PerpetualQuote[];
  rows: readonly PerpetualSpread[];
  venues: Map<string, PerpetualExchange>;
  allVenues: Map<string, PerpetualExchange>;
  fx?: PerpetualFxSnapshot | null;
  now: number;
  readNow: () => number;
  staleAfterMs: number;
  dataStatus: string | undefined;
  dataGeneratedAt: number | undefined;
  paused: boolean;
  previewOnly: boolean;
  expanded: string | null;
  previewKey: string | null;
  visibleColumns: readonly ({ id: ScannerColumnId; label: string } | { id: 'tradeEntry' })[];
  hasPairColumn: boolean;
  activeSort: ScannerSort;
  varModeActive: boolean;
  varPrefs: VarFundingPreferences;
  varStatsWindow?: string | null;
  varStatsUnsupported: boolean;
  activeVarMetaByKey: Map<string, VarPairMeta>;
  activeVarRestAt: number | null;
  activeVarStaleAfterMs: number;
  nativeSpreadAvailable: boolean;
  crossExAvailable: boolean;
  onExpired: () => void;
  depthReport: PerpetualDepthVerifyReport | null;
  targetNotional: number;
  qualities: Map<string, OpportunityQuality>;
  favoritePairs: ReadonlySet<string>;
  qualityReport: PerpetualQualityReport | null;
  fundingScenarios: Map<string, HoldingScenario> | null;
  capitalAssumptions: CapitalAssumptions;
  principal: number;
  rowGroups: Map<string, { group: ScannerRowGroup<PerpetualSpread>; child: boolean }>;
  openGroup: string | null;
  openPageGroup: ScannerRowGroup<PerpetualSpread> | null;
  shownChildren: number;
  lastShownKey: string | null;
  effectivePageMetrics: Record<string, PerpetualMarketMetricsLeg> | undefined;
  fundingHistoryReport: PerpetualFundingHistoryReport | null;
  scannerHistoryHours: readonly number[];
  scannerStabilityActive: boolean;
  scannerData: PerpetualScannerDataReport | null;
  screenMeta?: PerpetualScreenMeta | null;
  curatedOiFallbackKeys?: ReadonlySet<string>;
  groups: ScannerRowGroup<PerpetualSpread>[] | null;
  rankingLength: number;
  visiblePage: number;
  totalPages: number;
  itemPageSize: number;
  rangeEmptyMessage: string;
  emptyMessage: string;
  detailTab: DetailTab;
  renderDetailContent: (ctx: { row: PerpetualSpread; isVar: boolean; varMeta: VarPairMeta | undefined; quality: OpportunityQuality | null }) => ReactNode;
  onUpdateFilters: (update: Partial<PerpetualFilters>) => void;
  onChangeScannerSort: (column: ScannerSortColumn, leg?: 'long' | 'short') => void;
  onInspect: (row: PerpetualSpread, toggle?: boolean, tab?: DetailTab, previewOnly?: boolean) => void;
  onOpenChart: (row: PerpetualSpread, days?: 3 | 7 | 30) => void;
  onToggleFavorite: (row: PerpetualSpread) => void;
  onToggleGroup: (base: string) => void;
  onToggleGrouping: () => void;
  onSelectDetailTab: (tab: DetailTab) => void;
  onCloseInspection: () => void;
  onConfigureAlert: (row: PerpetualSpread) => void;
  onBlockPair: (row: PerpetualSpread) => void;
  onResetFilters: () => void;
  curatedActive?: boolean;
  onSwitchToAllMarket?: () => void;
  stabilityFilterActive?: boolean;
  onDisableStabilityFilter?: () => void;
  onChangePage: (page: number) => void;
  onFocusGroupSearch: (base: string) => void;
}

export function PerpetualScannerTable(props: PerpetualScannerTableProps) {
  const {
    view, fundingSort, netSort, filters, totalItems, quotes, quoteRows, rows, venues, allVenues, fx = null,
    now, readNow, staleAfterMs, dataStatus, dataGeneratedAt, paused, previewOnly, expanded, previewKey,
    visibleColumns, hasPairColumn, activeSort, varModeActive, varPrefs, varStatsWindow = null, varStatsUnsupported,
    activeVarMetaByKey, activeVarRestAt, activeVarStaleAfterMs, nativeSpreadAvailable, crossExAvailable,
    depthReport, targetNotional,
    qualities, favoritePairs, qualityReport, fundingScenarios, capitalAssumptions, principal,
    rowGroups, openGroup, openPageGroup, shownChildren, lastShownKey,
    effectivePageMetrics, fundingHistoryReport, scannerHistoryHours, scannerStabilityActive, scannerData,
    screenMeta = null, curatedOiFallbackKeys,
    groups, rankingLength, visiblePage, totalPages, itemPageSize,
    rangeEmptyMessage, emptyMessage, detailTab, renderDetailContent,
    onUpdateFilters, onChangeScannerSort, onInspect, onOpenChart, onToggleFavorite, onToggleGroup,
    onToggleGrouping, onSelectDetailTab, onCloseInspection, onConfigureAlert, onBlockPair,
    onResetFilters, curatedActive = false, onSwitchToAllMarket, stabilityFilterActive = false, onDisableStabilityFilter, onChangePage, onFocusGroupSearch,
  } = props;

  const nativeImportOptions: NativeSpreadImportOptions = { connected: nativeSpreadAvailable, now, staleAfterMs, priceMode: filters.priceMode, opportunityKind: fundingSort ? 'funding' : 'spread' };
  return <CrossExImportScope expanded={expanded} rows={crossExAvailable && view === 'rank' ? rows : []}
    options={nativeImportOptions} readNow={readNow} onExpired={props.onExpired}>
    <div className="scanner-rank-list" id="spread-results" tabIndex={-1}>
    {view === 'rank' ? <header className="scanner-rank-head">
      <h2>{fundingSort ? (stabilityFilterActive ? '稳定资金费排行' : '资金费排行') : '价差排行'} <span>{totalItems}</span></h2>
      <div>
        {!fundingSort && filters.priceMode === 'book' ? <select aria-label="排行价差口径" value={netSort ? 'net' : 'gross'} onChange={event => onUpdateFilters({ sortBy: event.target.value === 'net' ? 'net' : 'gross' })}>
          <option value="gross">毛价差</option><option value="net">净价差</option>
        </select> : null}
        <select aria-label="排行报价口径" value={filters.priceMode} onChange={event => onUpdateFilters({ priceMode: event.target.value as PerpetualPriceMode })}>
          <option value="book">买卖盘口</option><option value="mark">标记价格</option>
        </select>
      </div>
    </header> : null}
    {view === 'quotes' ? <><p className="perp-quotes-caption">平台组合与价差阈值仅影响排名。此处保留原始合约单位，独立合约不参与跨所比较。</p><div className="perp-table-wrap"><QuoteDetails quotes={quoteRows} venues={venues} mode={filters.priceMode} now={now} staleAfterMs={staleAfterMs} standalone fx={fx}/>{!quoteRows.length ? <div className="perp-empty"><strong>暂无符合条件的报价</strong><p>{!dataStatus || !quotes.length ? emptyMessage : '可以调整币种搜索或交易所筛选。'}</p></div> : null}</div></> : <div className="perp-table-wrap scanner-table-wrap" tabIndex={0} role="region" aria-label="套利组合表格，可横向滚动"><table className="perp-table perp-scanner-table"><thead><tr><th scope="col">币种</th>{visibleColumns.map(column => {
      if (column.id === 'tradeEntry') return <th key={column.id} scope="col" data-column={column.id}>交易入口<small>仅预填合约</small></th>;
      const sortable = (sortableScannerColumns.has(column.id) || (varModeActive && column.id === 'fundingStability')) ? column.id as ScannerSortColumn : null;
      const sorted = activeSort.column === column.id;
      const dualLeg = column.id === 'volume' || column.id === 'openInterest' || column.id === 'quote';
      const label = column.id === 'spread' ? netSort ? '净价差' : filters.priceMode === 'mark' ? '标记价差' : column.label : column.id === 'fundingStability' && varModeActive ? `费差稳定（${varPrefs.stabilityWindow}）` : column.label;
      const nextDirection = (leg?: 'long' | 'short') => sorted && activeSort.direction === 'desc' && (!dualLeg || activeSort.leg === (leg ?? 'long')) ? '升序' : '降序';
      const arrow = sorted ? activeSort.direction === 'desc' ? '↓' : '↑' : '↕';
      return <th scope="col" key={column.id} data-column={column.id} aria-sort={sortable && sorted ? activeSort.direction === 'desc' ? 'descending' : 'ascending' : undefined}>
        {sortable ? <button type="button" className="scanner-sort-column" aria-label={`${label}，${dualLeg ? '多腿，' : ''}点击按${nextDirection()}排序`} onClick={() => onChangeScannerSort(sortable, dualLeg ? 'long' : undefined)}>{label}<span aria-hidden="true">{arrow}</span></button> : label}
        {dualLeg && sortable ? <div className="scanner-sort-legs">{(['long', 'short'] as const).map(leg => <button type="button" key={leg} data-sort-leg={leg} aria-pressed={sorted && activeSort.leg === leg} aria-label={`${label}，${leg === 'long' ? '多腿' : '空腿'}，点击按${nextDirection(leg)}排序`} onClick={() => onChangeScannerSort(sortable, leg)}>{leg === 'long' ? '多' : '空'}{sorted && activeSort.leg === leg ? <span aria-hidden="true">{arrow}</span> : null}</button>)}</div> : null}
        {column.id === 'fdv' ? <small>估值 · 排名</small> : column.id === 'fundingSpread' ? <small>/ 8h</small> : column.id === 'fundingStability30d' ? <small>正日 · 连负 · 回撤 · σ</small> : column.id === 'depth' ? <small>{formatNotionalTag(targetNotional)} 往返</small> : column.id === 'annualized' ? <small>当前费率估算</small> : column.id === 'capital' ? <small>占多腿名义</small> : column.id === 'roc' ? <small>{capitalAssumptions.holdingHours}h 情景</small> : column.id === 'breakEven' ? <small>本金 {principal.toLocaleString('zh-CN')} U · {capitalAssumptions.holdingHours}h</small> : column.id === 'fundingStability' ? <small>{varModeActive ? 'Var 15m 桶 / 11所 24h' : '均值 · 最高 · 连续为正'}</small> : column.id === 'quote' ? <small>{filters.priceMode === 'book' ? '多卖一 / 空买一' : '标记价 · 仅供参考'}</small> : null}
      </th>;
    })}<th scope="col"><span className="perp-sr-only">展开组合详情</span></th></tr></thead>
      <tbody>{rows.map(row => {
        const rowKey = perpetualSpreadKey(row), isSelected = expanded === rowKey, isExpanded = isSelected && !previewOnly;
        const detailId = `perp-detail-${encodeURIComponent(rowKey)}`;
        const varMeta = activeVarMetaByKey.get(rowKey);
        const isVar = Boolean(varMeta);
        const pairLabel = `${row.base}，做多 ${allVenues.get(row.long.exchange)?.name ?? row.long.exchange} ${row.long.symbol}，做空 ${allVenues.get(row.short.exchange)?.name ?? row.short.exchange} ${row.short.symbol}`;
        const varNativeMeta = varMeta ? {
          varItem: varMeta.varItem, varSide: varMeta.varSide, extVenue: varMeta.extVenue,
          extSymbol: varMeta.extSymbol, extQuote: varMeta.extQuote, restAt: activeVarRestAt, restStaleAfterMs: activeVarStaleAfterMs,
        } : undefined;
        const quality = isVar ? null : qualities.get(rowKey)!;
        const isFavorite = favoritePairs.has(rowKey);
        const history = isVar ? undefined : pairQualityHistory(row, qualityReport);
        const shortTerm = isVar ? undefined : pairQualityShortTerm(row, qualityReport);
        const fundingSpread = fundingDifference(row, now);
        const fundingScenario = isVar ? undefined : fundingScenarios?.get(rowKey);
        const annualized = annualizedFundingPercent(fundingSpread);
        const { capital: rowCapital, roc: rowRoc, breakEven } = isVar
          ? { capital: { capitalPercent: null, reason: 'Variational 无实时买卖盘口' }, roc: { rocPercent: null, fundingRocAnnualizedPercent: null, fundingAvailable: false, reason: 'Variational 无实时买卖盘口' }, breakEven: { status: 'unavailable' as const, hours: null, reason: '' } }
          : scannerCapitalMetrics(row, capitalAssumptions, { now, priceMode: filters.priceMode, staleAfterMs });
        const rowGroup = rowGroups.get(rowKey);
        const cells = buildScannerRowCells({
          row, rowKey, pairLabel, isVar, varMeta, varNativeMeta, nativeImportOptions, crossExAvailable, readNow, now, paused,
          staleAfterMs, allVenues, filters, netSort, fundingSort, targetNotional, depthEntry: isVar ? undefined : depthReport?.items[rowKey], quality, history, shortTerm, qualityGeneratedAt: qualityReport?.generatedAt ?? null, fundingSpread, annualized,
          rowCapital, rowRoc, breakEven, capitalAssumptions, principal, varPrefs, varStatsWindow, varStatsUnsupported,
          effectivePageMetrics, fundingHistoryReport, scannerHistoryHours, scannerStabilityActive, scannerData,
          screenMeta, oiFallback: Boolean(curatedOiFallbackKeys?.has(rowKey)),
          onInspect: (target, toggle, tab) => onInspect(target, toggle, tab),
          onOpenChart,
        });
        return <Fragment key={rowKey}><tr data-preview={rowKey === previewKey ? 'true' : undefined} className={`${isExpanded ? 'perp-row-expanded ' : ''}${rowGroup?.child ? 'scanner-group-child ' : ''}${isVar ? 'scanner-var-row ' : ''}scanner-chart-row`} data-var-row={isVar ? '1' : undefined} onClick={event => { const target = event.target as HTMLElement; if (event.currentTarget.contains(target) && !target.closest('button, a, input, select, summary, [data-column=tradeEntry]')) { if (isVar) onInspect(row, true, 'execution'); else onOpenChart(row); } }}>
          <th scope="row" className="perp-base-cell">
            <button type="button" className="scanner-preview-toggle" aria-label={`${isSelected ? '恢复列表' : '暂停列表并查看'} ${pairLabel}`} aria-pressed={isSelected} aria-controls="perp-preview" onClick={() => {
              onInspect(row, true, isVar ? 'execution' : 'quality', !isVar && !row.crossCurrency);
              if (!isSelected) requestAnimationFrame(() => {
                const panel = document.getElementById('perp-preview');
                if (panel && getComputedStyle(panel).position !== 'sticky') panel.focus();
              });
            }}><span>{rowKey === previewKey ? <Check size={13} aria-hidden="true"/> : null}</span></button>
            <button type="button" className={`perp-star ${isFavorite ? 'is-favorite' : ''}`} aria-label={`${isFavorite ? '移除' : '收藏'}组合：${pairLabel}`} aria-pressed={isFavorite} onClick={() => onToggleFavorite(row)}><Star size={15} fill={isFavorite ? 'currentColor' : 'none'}/></button><div><strong>{hasPairColumn ? row.base : <button type="button" className="perp-inline-button" aria-label={isVar ? `展开 Variational 资金费历史与稳定度：${pairLabel}` : `创建价差图表：${pairLabel}`} onClick={() => isVar ? onInspect(row, true, 'execution') : onOpenChart(row)}>{row.base}</button>}{rowGroup && !rowGroup.child && rowGroup.group.others.length ? <button type="button" className="scanner-group-toggle" aria-expanded={openGroup === row.base} aria-label={`${openGroup === row.base ? '收起' : '展开'} ${row.base} 的其他 ${rowGroup.group.others.length} 个组合`} onClick={() => onToggleGroup(row.base)}>+{rowGroup.group.others.length}<ChevronDown size={11} aria-hidden="true"/></button> : null}</strong><small>{row.crossCurrency ? `${row.long.quoteCurrency} / ${row.short.quoteCurrency}` : row.long.quoteCurrency}{row.fxAdjusted ? ' · 已换汇' : isVar && row.crossCurrency ? ' · 跨币结算' : ''}</small></div></th>
          {visibleColumns.map(column => <td key={column.id} data-column={column.id} className={column.id === 'tradeEntry' ? undefined : 'scanner-number'}>{cells[column.id]}</td>)}
          <td className="perp-expand-cell"><button type="button" aria-label={`${isExpanded ? '收起' : '展开'} ${pairLabel} ${isVar ? 'Variational 历史资金费与报价' : '质量依据与各平台报价'}`} aria-expanded={isExpanded} aria-controls={detailId} onClick={() => onInspect(row, true)}><ChevronDown size={16}/></button></td>
        </tr>{isExpanded ? <PerpetualScannerDetailRow
          row={row} detailId={detailId} colSpan={visibleColumns.length + 2} isVar={isVar} varMeta={varMeta} varNativeMeta={varNativeMeta}
          detailTab={detailTab} pairLabel={pairLabel} nativeImportOptions={nativeImportOptions} crossExAvailable={crossExAvailable} readNow={readNow} now={now}
          dataGeneratedAt={dataGeneratedAt} staleAfterMs={staleAfterMs} fundingSpread={fundingSpread} annualized={annualized} fundingSort={fundingSort}
          longFundingLeg={fundingHistoryReport?.legs[`${row.long.exchange}:${row.long.symbol}`]}
          shortFundingLeg={fundingHistoryReport?.legs[`${row.short.exchange}:${row.short.symbol}`]}
          rowCapital={rowCapital} rowRoc={rowRoc} capitalAssumptions={capitalAssumptions} fundingScenario={fundingScenario}
          detailContent={renderDetailContent({ row, isVar, varMeta, quality })}
          onSelectTab={onSelectDetailTab} onCloseInspection={onCloseInspection} onOpenChart={onOpenChart}
          onConfigureAlert={onConfigureAlert} onBlockPair={onBlockPair}
        /> : null}{openPageGroup && rowKey === lastShownKey && openPageGroup.others.length > shownChildren ? <tr className="scanner-group-more"><td colSpan={visibleColumns.length + 2}>
          <span>{openPageGroup.base} 还有 {openPageGroup.others.length - shownChildren} 个组合未显示：每页最多同时读取 {SCANNER_ROW_BUDGET} 个组合的历史与指标。</span>
          {filters.search !== openPageGroup.base ? <button type="button" onClick={() => onFocusGroupSearch(openPageGroup.base)}>只看 {openPageGroup.base}</button> : <button type="button" onClick={onToggleGrouping}>关闭聚合后翻页查看</button>}
        </td></tr> : null}</Fragment>;
      })}</tbody></table>
      {!rows.length ? <div className="perp-empty"><span aria-hidden="true">—</span><strong>{!dataStatus || dataStatus === 'connecting' ? '等待实时报价' : fundingSort ? '暂无符合条件的资金费机会' : '暂无符合条件的价差'}</strong><p>{rangeEmptyMessage || emptyMessage}</p>{quotes.length > 0 ? <div className="perp-empty-actions">{curatedActive && onSwitchToAllMarket ? <button type="button" onClick={onSwitchToAllMarket}>切全市场</button> : null}{stabilityFilterActive && onDisableStabilityFilter ? <button type="button" onClick={onDisableStabilityFilter}>暂闭30天稳健</button> : null}<button type="button" onClick={onResetFilters}>重置筛选</button></div> : null}</div> : null}
    </div>}
    <div className="perp-pagination"><span>{totalItems ? `${(visiblePage - 1) * itemPageSize + 1}–${Math.min(visiblePage * itemPageSize, totalItems)} / ${totalItems} ${view === 'rank' ? groups ? '币种' : '组合' : '报价'}` : `0 ${view === 'rank' ? groups ? '币种' : '组合' : '报价'}`}<small>每页 {itemPageSize} {groups ? '个币种' : '条'}{groups ? ` · 共 ${rankingLength} 组合` : ''}</small></span><div><button type="button" aria-label="上一页" disabled={visiblePage <= 1} onClick={() => onChangePage(visiblePage - 1)}><ChevronLeft size={16}/></button><span>{visiblePage} / {totalPages}</span><button type="button" aria-label="下一页" disabled={visiblePage >= totalPages} onClick={() => onChangePage(visiblePage + 1)}><ChevronRight size={16}/></button></div></div>
    </div>
  </CrossExImportScope>;
}
