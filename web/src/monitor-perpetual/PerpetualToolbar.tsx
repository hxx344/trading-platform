import { ChevronDown, Search, SlidersHorizontal, Star, X } from 'lucide-react';
import type { PerpetualFilters } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange } from '../../../src/vendor/perpetual-types.ts';
import { ScannerRangeFilters } from './PerpetualScannerFilters.tsx';
import { breakEvenLimitHours, opportunityFilterCount } from './perpetual-opportunity-filters.ts';
import type { CompiledScannerRanges, ScannerRangeId, ScannerRangeInputs } from './perpetual-scanner-filters.ts';
import { ScannerMenu } from './perpetual-scanner-parts.tsx';
import {
  defaultScannerPreferences, SCANNER_CATEGORIES, SCANNER_COLUMNS,
  type OpportunityFilters, type ScannerCategoryId, type ScannerColumnId, type ScannerPreferences,
} from './perpetual-scanner.ts';
import {
  countActiveTruthGuards, formatNotionalTag, isCuratedPresetActive, normalizeTargetNotional,
  type PerpetualTruthPreferences, type TruthPresetId,
} from './perpetual-truth.ts';
import type { VarFundingPreferences } from './perpetual-variational.ts';
import { FUNDING_HISTORY_WINDOWS } from '../var-screener/var-screener.ts';
import { exchangeLabels, stamp, VAR_STABILITY_FILTERS } from './PerpetualShared.tsx';

export interface PerpetualToolbarProps {
  view: 'rank' | 'quotes';
  fundingSort: boolean;
  crossExAvailable: boolean;
  truthPrefs: PerpetualTruthPreferences;
  varScreenerAvailable: boolean;
  varPrefs: VarFundingPreferences;
  varModeActive: boolean;
  exchanges: readonly PerpetualExchange[];
  allVenues: ReadonlyMap<string, PerpetualExchange>;
  onUpdateOpportunity: (patch: Partial<OpportunityFilters>) => void;
  selected: ReadonlySet<string> | null;
  expired: boolean;
  filters: PerpetualFilters;
  filtersOpen: boolean;
  ranges: CompiledScannerRanges;
  rangeInputs: ScannerRangeInputs;
  scanner: ScannerPreferences;
  categorySet: ReadonlySet<ScannerCategoryId>;
  favoritesSize: number;
  favoritePairsSize: number;
  varScreenerError: string | null;
  varScreenerLoaded: boolean;
  varSynthesisStale: boolean;
  varMatchedSymbols: number;
  varRowCount: number;
  activeVarRestAt: number | null;
  varStatsUnsupported: boolean;
  varStatsError: boolean;
  varStatsDataError: string | null;
  onChangeOpportunityMode: (funding: boolean) => void;
  onChangeView: (next: 'rank' | 'quotes') => void;
  onToggleIncludeVariational: () => void;
  onUpdateFilters: (update: Partial<PerpetualFilters>) => void;
  onToggleExchange: (id: string) => void;
  onToggleFiltersOpen: () => void;
  onResetColumns: () => void;
  onToggleColumn: (id: ScannerColumnId) => void;
  onToggleRwa: (checked: boolean) => void;
  onToggleCategory: (id: ScannerCategoryId) => void;
  onResetCategories: () => void;
  onToggleGrouping: () => void;
  onUpdateRange: (id: ScannerRangeId, bound: 'min' | 'max', value: string) => void;
  onClearRanges: () => void;
  onCloseRanges: () => void;
  onUpdateVarPrefs: (patch: Partial<VarFundingPreferences>) => void;
  onApplyPreset: (preset: TruthPresetId) => void;
  onSwitchToAllMarket: () => void;
  onClearTruthGuards: () => void;
  onUpdateTruthPrefs: (patch: Partial<PerpetualTruthPreferences>) => void;
  onToggleCrossExHyperliquid: (checked: boolean) => void;
  onToggleFundingStability: () => void;
}

export function PerpetualToolbar(props: PerpetualToolbarProps) {
  const {
    view, fundingSort, crossExAvailable, truthPrefs, varScreenerAvailable, varPrefs, varModeActive,
    exchanges, selected, expired, filters, filtersOpen, ranges, rangeInputs,
    scanner, categorySet, favoritesSize, favoritePairsSize,
    varScreenerError, varScreenerLoaded, varSynthesisStale, varMatchedSymbols, varRowCount,
    activeVarRestAt, varStatsUnsupported, varStatsError, varStatsDataError,
    onChangeOpportunityMode, onChangeView, onToggleIncludeVariational, onUpdateFilters,
    onToggleExchange, onToggleFiltersOpen, onResetColumns, onToggleColumn, onToggleRwa,
    onToggleCategory, onResetCategories, onToggleGrouping, onUpdateRange, onClearRanges,
    onCloseRanges, onUpdateVarPrefs, onApplyPreset, onSwitchToAllMarket, onClearTruthGuards, onUpdateTruthPrefs,
    onToggleCrossExHyperliquid, onToggleFundingStability,
  } = props;
  const hasColumn = (id: ScannerColumnId) => scanner.columns.includes(id);
  const curatedActive = isCuratedPresetActive(truthPrefs, fundingSort);
  const truthGuardCount = countActiveTruthGuards(truthPrefs, fundingSort);
  const { entry, breakEvenDays, customDays, longExchange, shortExchange } = scanner.opportunity;
  const totalFilterCount = ranges.active.length + truthGuardCount + (view === 'rank' ? opportunityFilterCount(scanner.opportunity) : 0);
  const activeConditions = [
    breakEvenDays !== 'all' && (breakEvenLimitHours(scanner.opportunity) === undefined ? '请修正回本天数' : `${fundingSort ? "分批回本" : "回本"} ≤ ${breakEvenDays === 'custom' ? customDays.trim() : breakEvenDays} 天`),
    longExchange && `多 ${props.allVenues.get(longExchange)?.name ?? longExchange}`,
    shortExchange && `空 ${props.allVenues.get(shortExchange)?.name ?? shortExchange}`,
  ].filter(Boolean).join(' · ');
  const notionalTag = formatNotionalTag(truthPrefs.targetNotional);
  const fs = truthPrefs.fundingStability;
  const stabilityTag = [
    fs.minPositiveRatio30d !== null ? `≥${fs.minPositiveRatio30d}%` : '',
    fs.maxLongestNegativeDays30d !== null ? `≤${fs.maxLongestNegativeDays30d}天` : '',
    fs.maxStdAnnPercent !== null ? `σ≤${fs.maxStdAnnPercent}%` : '',
  ].filter(Boolean).join('/') || '已开启';
  const presetLabel = truthPrefs.activePreset === 'curated-high-fdv-low-vol'
    ? '精选 · 高FDV低波'
    : truthPrefs.activePreset === 'crossex-funding-20k' && crossExAvailable
    ? `CrossEx ${notionalTag} 稳健`
    : truthPrefs.activePreset === 'crossex-spread-20k' && crossExAvailable
      ? `CrossEx ${notionalTag} 价差`
      : truthPrefs.activePreset === 'funding-20k'
        ? `${notionalTag} 稳健资金费`
        : `预设 · ${notionalTag}`;

  const rwaAllChecked = ['equity', 'commodity', 'forex', 'index'].every(id => scanner.categories.includes(id as ScannerCategoryId));
  const onlyCrypto = scanner.categories.length === 1 && categorySet.has('crypto');
  const onlyRwa = rwaAllChecked && !categorySet.has('crypto') && !categorySet.has('unknown');
  const categoryFiltered = scanner.categories.length < SCANNER_CATEGORIES.length;
  const categoryMenuLabel = !categoryFiltered
    ? `类别（${SCANNER_CATEGORIES.length} / ${SCANNER_CATEGORIES.length}）`
    : onlyCrypto
      ? '类别 · 仅加密'
      : onlyRwa
        ? '类别 · 仅 RWA'
        : `类别（${scanner.categories.length} / ${SCANNER_CATEGORIES.length}）`;

  return <>
    {view === 'rank' ? <div className="scanner-curated-bar" role="region" aria-label="精选筛选预设">
      <div className="scanner-var-seg" role="group" aria-label="行情筛选模式">
        <button
          type="button"
          className={curatedActive ? 'is-active' : ''}
          aria-pressed={curatedActive}
          data-curated-preset-toggle="curated"
          onClick={() => onApplyPreset('curated-high-fdv-low-vol')}
        >精选：高FDV低波强流动</button>
        <button
          type="button"
          className={!curatedActive ? 'is-active' : ''}
          aria-pressed={!curatedActive}
          data-curated-preset-toggle="all"
          onClick={onSwitchToAllMarket}
        >全市场</button>
      </div>
      <span className="scanner-curated-summary">
        {curatedActive
          ? (fundingSort
              ? 'Top100 或 FDV≥$1B · 弱腿量/OI≥$5M · 30d稳健 + σ≤10% · 排除 Kraken（Var 7d采样）'
              : 'Top100 或 FDV≥$1B · 弱腿量/OI≥$5M · 排除 Kraken')
          : '全市场模式：不限市值/FDV、流动性与波动门槛，可点「精选」一键聚焦主流高流动性标的'}
      </span>
    </div> : null}
    <div className="scanner-toolbar" role="group" aria-label="行情筛选" id="spread-filters" tabIndex={-1}>
      <div className="perp-view-tabs" role="group" aria-label="行情视图">
        <button type="button" aria-pressed={view === 'rank' && fundingSort} onClick={() => onChangeOpportunityMode(true)}>资金费套利</button>
        <button type="button" aria-pressed={view === 'rank' && !fundingSort} onClick={() => onChangeOpportunityMode(false)}>价格套利</button>
        <button type="button" aria-pressed={view === 'quotes'} onClick={() => onChangeView('quotes')}>全部报价</button>
      </div>
      {view === 'rank' && fundingSort ? <button
        type="button"
        className={`perp-tool-button perp-stability-toggle${fs.enabled ? ' is-selected' : ''}`}
        aria-pressed={fs.enabled}
        data-funding-stability-toggle=""
        title="仅保留 30 天完整已结算且正收益日、连续负收益与回撤均达标的资金费套利组合；可在「筛选」面板微调门槛"
        onClick={onToggleFundingStability}
      >30天稳健{fs.enabled ? <span>{stabilityTag}</span> : null}</button> : null}
      {view === 'rank' ? <ScannerMenu label={presetLabel} className={`scanner-preset-menu${truthPrefs.activePreset || truthGuardCount ? ' is-active' : ''}`}>
        <div className="scanner-preset-list">
          <button type="button" className={truthPrefs.activePreset === 'curated-high-fdv-low-vol' ? 'is-selected' : ''} onClick={() => onApplyPreset('curated-high-fdv-low-vol')}>精选：高FDV低波强流动<small>Top100 / FDV≥$1B · 弱腿量/OI≥$5M · σ≤10% · 排除 Kraken</small></button>
          {crossExAvailable ? <>
            <button type="button" className={truthPrefs.activePreset === 'crossex-funding-20k' ? 'is-selected' : ''} onClick={() => onApplyPreset('crossex-funding-20k')}>CrossEx · {notionalTag} 稳定资金费<small>{truthPrefs.includeHyperliquidInCrossEx ? 5 : 4} 所全执行 · 30天稳健 + 过滤宽点差 / 下架 / 短闪</small></button>
            <button type="button" className={truthPrefs.activePreset === 'crossex-spread-20k' ? 'is-selected' : ''} onClick={() => onApplyPreset('crossex-spread-20k')}>CrossEx · {notionalTag} 价差<small>{truthPrefs.includeHyperliquidInCrossEx ? 5 : 4} 所净价差 · 过滤宽点差与偏离</small></button>
            <label className="scanner-preset-toggle"><input type="checkbox" checked={truthPrefs.includeHyperliquidInCrossEx} onChange={event => onToggleCrossExHyperliquid(event.target.checked)}/><span>含 Hyperliquid<small>主盘限价交易 · 启用跨币换算</small></span></label>
          </> : null}
          <button type="button" className={truthPrefs.activePreset === 'funding-20k' ? 'is-selected' : ''} onClick={() => onApplyPreset('funding-20k')}>全所 · {notionalTag} 稳定资金费<small>全交易所 30天稳健 · 排除下架与闪现</small></button>
        </div>
        <div className="scanner-preset-notional">
          <span>目标单腿规模</span>
          <div className="scanner-preset-chips">
            {[20_000, 50_000, 100_000].map(size => <button key={size} type="button" className={truthPrefs.targetNotional === size ? 'is-selected' : ''} onClick={() => onUpdateTruthPrefs({ targetNotional: size })}>{formatNotionalTag(size)}</button>)}
          </div>
          <input aria-label="目标单腿规模 USDT" type="number" min={100} max={10000000} step={1000} value={truthPrefs.targetNotional} onChange={event => { const n = event.target.valueAsNumber; if (Number.isFinite(n) && n >= 100) onUpdateTruthPrefs({ targetNotional: normalizeTargetNotional(n) }); }}/>
        </div>
        {truthGuardCount > 0 || truthPrefs.activePreset ? <div className="scanner-menu-actions"><button type="button" onClick={onClearTruthGuards}>清除真实性过滤</button></div> : null}
      </ScannerMenu> : null}
      {view === 'rank' && fundingSort && varScreenerAvailable ? <button type="button" className={`perp-tool-button ${varPrefs.includeVariational ? 'is-selected' : ''}`} aria-pressed={varPrefs.includeVariational} data-var-funding-toggle="" title="将 Variational 永续资金费与 15 分钟桶稳定度并入资金费机会表（不计算实时开仓价差）" onClick={onToggleIncludeVariational}>含 Variational</button> : null}
      <ScannerMenu label={`交易所（${exchanges.filter(exchange => !selected || selected.has(exchange.id)).length} / ${exchanges.length}）`} className="scanner-exchange-menu">
        <div className="scanner-menu-actions"><button type="button" onClick={() => onUpdateFilters({ exchanges: null })}>全选</button><button type="button" onClick={() => onUpdateFilters({ exchanges: [] })}>清空</button></div>
        {exchanges.map(exchange => <label key={exchange.id}><input type="checkbox" checked={!selected || selected.has(exchange.id)} onChange={() => onToggleExchange(exchange.id)}/><span>{exchange.name}</span><small className={exchange.status === 'live' && !expired ? 'positive' : ''}>{expired ? '快照过期' : exchangeLabels[exchange.status]}</small></label>)}
        {!exchanges.length ? <p>正在读取交易所…</p> : null}
      </ScannerMenu>
      {view === 'rank' && <label className={`perp-tool-button scanner-entry-filter${entry === 'all' ? '' : ' is-selected'}`}>
        交易入口
        <select aria-label="交易入口" value={entry} onChange={event => props.onUpdateOpportunity({ entry: event.target.value as OpportunityFilters['entry'] })}>
          <option value="all">不限</option>
          <option value="native">原生可用</option>
          {crossExAvailable ? <option value="crossex">CrossEx 可用</option> : entry === 'crossex' && <option value="crossex" disabled>所选入口未启用</option>}
          <option value="either">任一可用</option>
        </select>
      </label>}
      <label className="perp-search"><Search size={14} aria-hidden="true"/><input aria-label="搜索币种" placeholder="筛选币种…" value={filters.search} maxLength={40} onChange={event => onUpdateFilters({ search: event.target.value.toUpperCase() })}/>{filters.search ? <button type="button" aria-label="清空搜索" onClick={() => onUpdateFilters({ search: '' })}><X size={13}/></button> : null}</label>
      <button id="perpetual-filter-toggle" type="button" className={`perp-tool-button ${filtersOpen || totalFilterCount ? 'is-selected' : ''}`} aria-expanded={filtersOpen} aria-controls="perpetual-filters" onClick={onToggleFiltersOpen}><SlidersHorizontal size={14}/>筛选{totalFilterCount ? <span>{totalFilterCount}</span> : null}<ChevronDown size={12}/></button>
      {view === 'rank' ? <ScannerMenu label={`显示列（${scanner.columns.length} / ${SCANNER_COLUMNS.length}）`}>
        <div className="scanner-menu-actions"><button type="button" onClick={onResetColumns}>恢复默认列</button></div>
        {SCANNER_COLUMNS.map(column => <label key={column.id}><input type="checkbox" checked={hasColumn(column.id)} onChange={() => onToggleColumn(column.id)}/>{column.label}</label>)}
      </ScannerMenu> : null}
      <ScannerMenu label={categoryMenuLabel} className={categoryFiltered ? 'is-active' : undefined}>
        <div className="scanner-menu-actions">
          <button type="button" onClick={onResetCategories}>全部类别</button>
          <button type="button" onClick={() => onToggleRwa(!rwaAllChecked)}>{rwaAllChecked ? '取消 RWA' : '勾选 RWA'}</button>
          <button type="button" onClick={() => onToggleCategory('crypto')}>{categorySet.has('crypto') ? '取消加密' : '勾选加密'}</button>
        </div>
        {SCANNER_CATEGORIES.map(category => <label key={category.id}><input type="checkbox" checked={categorySet.has(category.id)} onChange={() => onToggleCategory(category.id)}/>{category.label}</label>)}
        <p>按交易所已核验分类；未知或两腿分类不一致归入未分类。</p>
      </ScannerMenu>
      <button type="button" className={`perp-tool-button ${filters.favoritesOnly ? 'is-selected' : ''}`} aria-pressed={filters.favoritesOnly} onClick={() => onUpdateFilters({ favoritesOnly: !filters.favoritesOnly })}><Star size={14}/>自选<span>{favoritePairsSize}{favoritesSize ? ` + ${favoritesSize} 币` : ''}</span></button>
      {view === 'rank' ? <button type="button" className={`perp-tool-button ${scanner.groupByBase ? 'is-selected' : ''}`} aria-pressed={scanner.groupByBase} title="每个币种只显示当前排序下最靠前的组合，其余组合点击币种旁的数量展开" onClick={onToggleGrouping}>按币种聚合</button> : null}
    </div>
    {view === 'rank' && !filtersOpen && activeConditions && <button type="button" className="scanner-active-conditions" onClick={onToggleFiltersOpen} aria-controls="perpetual-filters">{activeConditions}<ChevronDown size={12} aria-hidden="true"/></button>}
    {filtersOpen ? <ScannerRangeFilters inputs={rangeInputs} compiled={ranges} truthPrefs={truthPrefs} fundingMode={fundingSort}
      opportunity={view === 'rank' ? scanner.opportunity : undefined} venues={props.allVenues} selected={selected}
      onUpdateOpportunity={props.onUpdateOpportunity} onChange={onUpdateRange} onUpdateTruth={onUpdateTruthPrefs} onClear={onClearRanges} onClose={onCloseRanges}/> : null}
    {varModeActive ? <div className="scanner-var-bar" data-scanner-var-bar="" role="region" aria-label="Variational 资金费与稳定度筛选">
      <div className="scanner-var-group">
        <span>稳定度窗口</span>
        <div className="scanner-var-seg" role="group" aria-label="Variational 稳定度窗口">
          {FUNDING_HISTORY_WINDOWS.map(w => <button key={w} type="button" className={varPrefs.stabilityWindow === w ? 'is-active' : ''} aria-pressed={varPrefs.stabilityWindow === w} onClick={() => onUpdateVarPrefs({ stabilityWindow: w })}>{w}</button>)}
        </div>
      </div>
      <div className="scanner-var-group">
        <span>Var 稳定度</span>
        <div className="scanner-var-seg" role="group" aria-label="Variational 稳定度筛选">
          {VAR_STABILITY_FILTERS.map(item => <button key={item.id} type="button" className={varPrefs.stabilityFilter === item.id ? 'is-active' : ''} aria-pressed={varPrefs.stabilityFilter === item.id} onClick={() => onUpdateVarPrefs({ stabilityFilter: item.id })}>{item.label}</button>)}
        </div>
      </div>
      <button type="button" className={`perp-tool-button scanner-var-only ${varPrefs.onlyVariational ? 'is-selected' : ''}`} aria-pressed={varPrefs.onlyVariational} onClick={() => onUpdateVarPrefs({ onlyVariational: !varPrefs.onlyVariational })}>仅看含 Var</button>
      <div className="scanner-var-meta" role="status">
        {varScreenerError ? <span className="scanner-var-warn">Variational 数据暂不可用：{varScreenerError}</span>
          : !varScreenerLoaded ? <span>正在加载 Variational 资金费…</span>
          : varSynthesisStale ? <span className="scanner-var-warn">Variational 统计已过期，暂停纳入排名</span>
          : <span>Var 已匹配 {varMatchedSymbols} 标的（{varRowCount} 组合） · 更新 {stamp(activeVarRestAt)}</span>}
        {varStatsUnsupported ? <span className="scanner-var-warn"> · 行情服务暂不支持历史稳定度</span>
          : varStatsError ? <span className="scanner-var-warn"> · 稳定度读取失败</span>
          : varStatsDataError ? <span className="scanner-var-warn"> · {varStatsDataError}</span>
          : null}
      </div>
    </div> : null}
  </>;
}
export { defaultScannerPreferences };
