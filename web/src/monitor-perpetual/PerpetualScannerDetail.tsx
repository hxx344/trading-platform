import { Bell, X } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { PerpetualFundingLeg } from '../../../src/vendor/perpetual-funding-history.ts';
import type { CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { NativeSpreadImportOptions } from '../native-spread/NativeSpreadImportButton.tsx';
import { CrossExImportButton } from './CrossExImportButton.tsx';
import { NativeSpreadImportButton } from '../native-spread/NativeSpreadImportButton.tsx';
import type { estimatePerpetualHoldingScenario } from './perpetual-opportunity.ts';
import { scannerPercent } from './perpetual-scanner-parts.tsx';
import type { VarPairMeta } from './perpetual-variational.ts';
import { formatPayback } from '../var-screener/var-screener.ts';
import { DelistingNotice, FundingHistory, percent, stamp, type DetailTab, type ScannerRowCapital, type ScannerRowRoc } from './PerpetualShared.tsx';

type HoldingScenario = ReturnType<typeof estimatePerpetualHoldingScenario>;

export interface PerpetualScannerDetailRowProps {
  row: PerpetualSpread;
  detailId: string;
  colSpan: number;
  isVar: boolean;
  varMeta: VarPairMeta | undefined;
  varNativeMeta: {
    varItem: VarPairMeta['varItem'];
    varSide: VarPairMeta['varSide'];
    extVenue: VarPairMeta['extVenue'];
    extSymbol: VarPairMeta['extSymbol'];
    extQuote: VarPairMeta['extQuote'];
    restAt: number | null;
    restStaleAfterMs: number;
  } | undefined;
  detailTab: DetailTab;
  pairLabel: string;
  nativeImportOptions: NativeSpreadImportOptions;
  crossExAvailable: boolean;
  readNow: () => number;
  now: number;
  dataGeneratedAt: number | undefined;
  staleAfterMs: number;
  fundingSpread: number | null;
  annualized: number | null;
  fundingSort: boolean;
  longFundingLeg: PerpetualFundingLeg | undefined;
  shortFundingLeg: PerpetualFundingLeg | undefined;
  rowCapital: ScannerRowCapital;
  rowRoc: ScannerRowRoc;
  capitalAssumptions: CapitalAssumptions;
  fundingScenario: HoldingScenario | undefined;
  detailContent: ReactNode;
  onSelectTab: (tab: DetailTab) => void;
  onCloseInspection: () => void;
  onOpenChart: (row: PerpetualSpread) => void;
  onConfigureAlert: (row: PerpetualSpread) => void;
  onBlockPair: (row: PerpetualSpread) => void;
}

export function PerpetualScannerDetailRow(props: PerpetualScannerDetailRowProps) {
  const {
    row, detailId, colSpan, isVar, varMeta, varNativeMeta, detailTab, pairLabel,
    nativeImportOptions, crossExAvailable, readNow, now, dataGeneratedAt, staleAfterMs,
    fundingSpread, annualized, fundingSort, longFundingLeg, shortFundingLeg,
    rowCapital, rowRoc, capitalAssumptions, fundingScenario, detailContent,
    onSelectTab, onCloseInspection, onOpenChart, onConfigureAlert, onBlockPair,
  } = props;

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>, tabs: readonly DetailTab[], activeTab: DetailTab) => {
    const index = tabs.indexOf(activeTab);
    const next = event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
      : event.key === 'ArrowLeft' ? tabs[(index + tabs.length - 1) % tabs.length]
      : event.key === 'Home' ? tabs[0]
      : event.key === 'End' ? tabs[tabs.length - 1]
      : null;
    if (next) {
      event.preventDefault();
      onSelectTab(next);
      document.getElementById(`${detailId}-tab-${next}`)?.focus();
    }
  };

  const activeVarTab: 'execution' | 'quotes' = detailTab === 'quotes' ? 'quotes' : 'execution';

  return <tr className="perp-detail-row" id={detailId}><td colSpan={colSpan}>
    <div className="perp-inspection-bar"><p role="status"><strong>行情已暂停</strong> · 保留 {stamp(dataGeneratedAt)} 的排名与报价{!isVar && now - row.updatedAt > staleAfterMs ? ' · 报价已过期，仅供核对' : ''}</p><button type="button" onClick={onCloseInspection}>收起并恢复</button></div>
    {isVar ? <>
      <div className="scanner-detail-evidence">
        <p>Variational 跨所资金费组合 · 8h 折算费差 {scannerPercent(fundingSpread === null ? null : fundingSpread * 100)} · 预估年化 {scannerPercent(annualized, 1)}{varMeta!.payback ? ` · Var 点差回本 ${formatPayback(varMeta!.payback, 'current')}` : ''}</p>
        <a className="perp-refresh" href="#/var-screener">前往 Var 标的筛选</a>
      </div>
      <div className="perp-detail-navigation">
        <div role="tablist" aria-label="Variational 组合详情" onKeyDown={event => handleTabKeyDown(event, ['execution', 'quotes'], activeVarTab)}>
          {([{ id: 'execution', label: '资金费历史与稳定度' }, { id: 'quotes', label: '各平台报价' }] as const).map(tab =>
            <button type="button" role="tab" key={tab.id} id={`${detailId}-tab-${tab.id}`} aria-selected={activeVarTab === tab.id} tabIndex={activeVarTab === tab.id ? 0 : -1} aria-controls={`${detailId}-content`} onClick={() => onSelectTab(tab.id)}>{tab.label}</button>
          )}
        </div>
        <div className="perp-detail-actions">
          <NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} varMeta={varNativeMeta}/>
          <button type="button" onClick={() => onBlockPair(row)}><X size={13}/>屏蔽组合</button>
        </div>
      </div>
      <div role="tabpanel" id={`${detailId}-content`} aria-labelledby={`${detailId}-tab-${activeVarTab}`} className="perp-detail-content">{detailContent}</div>
    </> : <>
      <div className="scanner-detail-evidence"><button type="button" className="perp-refresh" onClick={() => onOpenChart(row)}>创建价差图表 · 资金费稳定度</button><DelistingNotice quote={row.long} now={now}/><DelistingNotice quote={row.short} now={now}/><FundingHistory long={longFundingLeg} short={shortFundingLeg} now={now}/><p>所需资本 {rowCapital.capitalPercent === null ? '—' : `${rowCapital.capitalPercent.toFixed(1)}%`} 多腿名义 · ROC（{capitalAssumptions.holdingHours}h）{scannerPercent(rowRoc.rocPercent, 2)} · 资金费年化 ROC {scannerPercent(rowRoc.fundingRocAnnualizedPercent, 1)}{rowRoc.reason ? ` · ${rowRoc.reason}` : ''}</p>{fundingScenario ? <p>未来 24h 资金费 {percent(fundingScenario.fundingPercent, 4)} · 未来 24h 扣费后 {percent(fundingScenario.estimatedNetPercent, 4)}{fundingScenario.reasons.length ? ` · ${fundingScenario.reasons[0]}` : ''}</p> : null}</div>
      <div className="perp-detail-navigation"><div role="tablist" aria-label="组合详情" onKeyDown={event => handleTabKeyDown(event, ['execution', 'quality', 'exit', 'quotes'], detailTab)}>{([{ id: 'execution', label: '成交与持有' }, { id: 'quality', label: '质量依据' }, { id: 'exit', label: '平仓与跟踪' }, { id: 'quotes', label: '各平台报价' }] as const).map(tab => <button type="button" role="tab" key={tab.id} id={`${detailId}-tab-${tab.id}`} aria-selected={detailTab === tab.id} tabIndex={detailTab === tab.id ? 0 : -1} aria-controls={`${detailId}-content`} onClick={() => onSelectTab(tab.id)}>{tab.label}</button>)}</div>
        <div className="perp-detail-actions">
          <NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow}/>
          {crossExAvailable && <CrossExImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} />}
          <button type="button" onClick={() => onConfigureAlert(row)}><Bell size={13}/>{fundingSort ? '设置价差提醒' : '设置提醒'}</button>
          <button type="button" onClick={() => onBlockPair(row)}><X size={13}/>屏蔽组合</button>
        </div>
      </div>
      <div role="tabpanel" id={`${detailId}-content`} aria-labelledby={`${detailId}-tab-${detailTab}`} className="perp-detail-content">{detailContent}</div>
    </>}
  </td></tr>;
}
