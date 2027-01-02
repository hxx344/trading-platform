import type { ReactNode } from 'react';
import type { PerpetualDepthVerifyEntry } from '../../../src/monitor/perpetual-depth-verify.ts';
import type { CapitalAssumptions } from '../../../src/vendor/capital-metrics.mjs';
import { effectiveValuationUsd, isOiSupportedVenue, type PerpetualScreenMeta } from '../../../src/vendor/perpetual-curated.ts';
import type { PerpetualFundingHistoryReport } from '../../../src/vendor/perpetual-funding-history.ts';
import { analyzeFundingStabilityPair, type DirectedFundingStability, type FundingStabilityDays } from '../../../src/vendor/perpetual-funding-stability.ts';
import type { PerpetualMarketMetricsLeg } from '../../../src/vendor/perpetual-market-metrics.ts';
import { isShortTermFresh, type OpportunityQuality, type PairQualityHistory, type PairShortTermStats } from '../../../src/vendor/perpetual-quality.ts';
import { scannerDataHistoryForPair, scannerDataStabilityForPair, type PerpetualScannerDataReport } from '../../../src/vendor/perpetual-scanner-data.ts';
import type { PerpetualFilters, PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';
import type { PerpetualExchange } from '../../../src/vendor/perpetual-types.ts';
import { CrossExImportButton } from './CrossExImportButton.tsx';
import { NativeSpreadImportButton, type NativeSpreadImportOptions } from '../native-spread/NativeSpreadImportButton.tsx';
import { ScannerFundingRate, ScannerHistory, ScannerLeg, ScannerMarketMetric, scannerPercent, scannerPolarity } from './perpetual-scanner-parts.tsx';
import { metricForQuote } from './perpetual-scanner-filters.ts';
import { formatBreakEvenHours, formatRunDuration, fundingStabilityView, SCANNER_CATEGORIES, scannerPairCategory, type ScannerColumnId } from './perpetual-scanner.ts';
import type { FundingPayback } from './perpetual-funding-payback.ts';
import { formatCompactUsd, summarizeDepthEntry } from './perpetual-truth.ts';
import { VARIATIONAL_EXCHANGE_ID, type VarFundingPreferences, type VarPairMeta } from './perpetual-variational.ts';
import { formatBps, formatFunding, formatPayback, stabilityGradeLabel } from '../var-screener/var-screener.ts';
import { finite, percent, price, QualityCell, QuoteAge, stamp, type DetailTab, type ScannerRowBreakEven, type ScannerRowCapital, type ScannerRowRoc } from './PerpetualShared.tsx';

export interface BuildScannerCellsArgs {
  row: PerpetualSpread;
  rowKey: string;
  pairLabel: string;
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
  nativeImportOptions: NativeSpreadImportOptions;
  crossExAvailable: boolean;
  readNow: () => number;
  now: number;
  paused: boolean;
  staleAfterMs: number;
  allVenues: Map<string, PerpetualExchange>;
  filters: PerpetualFilters;
  netSort: boolean;
  fundingSort: boolean;
  targetNotional: number;
  fundingPayback: FundingPayback | undefined;
  depthEntry: PerpetualDepthVerifyEntry | undefined;
  quality: OpportunityQuality | null;
  history: PairQualityHistory | undefined;
  shortTerm?: PairShortTermStats | undefined;
  qualityGeneratedAt?: number | null;
  fundingSpread: number | null;
  annualized: number | null;
  rowCapital: ScannerRowCapital;
  rowRoc: ScannerRowRoc;
  breakEven: ScannerRowBreakEven;
  capitalAssumptions: CapitalAssumptions;
  principal: number;
  varPrefs: VarFundingPreferences;
  varStatsWindow?: string | null;
  varStatsUnsupported: boolean;
  effectivePageMetrics: Record<string, PerpetualMarketMetricsLeg> | undefined;
  fundingHistoryReport: PerpetualFundingHistoryReport | null;
  scannerHistoryHours: readonly number[];
  scannerStabilityActive: boolean;
  scannerData: PerpetualScannerDataReport | null;
  screenMeta?: PerpetualScreenMeta | null;
  oiFallback?: boolean;
  onInspect: (row: PerpetualSpread, toggle?: boolean, tab?: DetailTab) => void;
  onOpenChart: (row: PerpetualSpread, days?: 3 | 7 | 30) => void;
}

function resolveDirectedStability(
  scannerData: PerpetualScannerDataReport | null,
  fundingHistoryReport: PerpetualFundingHistoryReport | null,
  pair: { base: string; longKey: string; shortKey: string; longListedAt?: number | null; shortListedAt?: number | null },
  days: FundingStabilityDays,
  now: number,
  scannerStabilityActive: boolean,
  scannerHistoryHours: readonly number[],
): DirectedFundingStability | undefined {
  const hours = (days * 24) as 72 | 168 | 720;
  if (scannerStabilityActive && scannerHistoryHours.includes(hours)) {
    const fromScanner = scannerDataStabilityForPair(scannerData, pair, hours, now);
    if (fromScanner) return fromScanner;
  }
  const longLeg = fundingHistoryReport?.legs[pair.longKey];
  const shortLeg = fundingHistoryReport?.legs[pair.shortKey];
  if (!longLeg || !shortLeg) return undefined;
  const computed = analyzeFundingStabilityPair(longLeg, shortLeg, days, now);
  return {
    days,
    status: computed.status,
    reason: computed.reason,
    validDays: computed.validDays,
    totalDays: computed.totalDays,
    asOf: null,
    netPercent: computed.forward ? computed.forward.meanDayPercent * days : null,
    metrics: computed.forward,
  };
}

export function buildScannerRowCells(args: BuildScannerCellsArgs): Record<ScannerColumnId | 'tradeEntry', ReactNode> {
  const {
    row, pairLabel, isVar, varMeta, varNativeMeta, nativeImportOptions, crossExAvailable, readNow, now, paused,
    staleAfterMs, allVenues, filters, netSort, fundingSort, targetNotional, fundingPayback, depthEntry, quality, history, shortTerm: rowShortTerm, qualityGeneratedAt = null, fundingSpread, annualized,
    rowCapital, rowRoc, breakEven, capitalAssumptions, principal, varPrefs, varStatsWindow = null, varStatsUnsupported,
    effectivePageMetrics, fundingHistoryReport, scannerHistoryHours, scannerStabilityActive, scannerData,
    screenMeta = null, oiFallback = false,
    onInspect, onOpenChart,
  } = args;

  const primarySpread = isVar ? null : netSort ? row.netSpreadPercent ?? null : row.spreadPercent;
  const historicalDeviation = history && !row.crossCurrency && filters.priceMode === 'book' && history.spread.samples >= 30 && history.spread.coverage >= .5 && history.spread.lastAt && now - history.spread.lastAt <= 180_000 && finite(history.spread.mean) ? (row.spreadPercent - history.spread.mean) * 100 : null;
  const category = scannerPairCategory(row);
  const categoryLabel = SCANNER_CATEGORIES.find(item => item.id === category)?.label ?? '未分类';
  const profit = rowRoc.rocPercent === null ? null : principal * rowRoc.rocPercent / 100;
  const stability = isVar ? null : fundingStabilityView(history?.funding, now);
  const historyPair = { base: row.base, longKey: `${row.long.exchange}:${row.long.symbol}`, shortKey: `${row.short.exchange}:${row.short.symbol}`, longListedAt: row.long.listedAt, shortListedAt: row.short.listedAt };
  const longMetric = metricForQuote(row.long, effectivePageMetrics?.[historyPair.longKey]);
  const shortMetric = metricForQuote(row.short, effectivePageMetrics?.[historyPair.shortKey]);
  const varStab = varMeta?.stability ?? null;
  const depthView = isVar ? null : summarizeDepthEntry(depthEntry, row, targetNotional, fundingPayback, now);
  const stability30d = isVar ? undefined : resolveDirectedStability(scannerData, fundingHistoryReport, historyPair, 30, now, scannerStabilityActive, scannerHistoryHours);
  const stability7d = isVar ? undefined : resolveDirectedStability(scannerData, fundingHistoryReport, historyPair, 7, now, scannerStabilityActive, scannerHistoryHours);
  const stability3d = isVar ? undefined : resolveDirectedStability(scannerData, fundingHistoryReport, historyPair, 3, now, scannerStabilityActive, scannerHistoryHours);
  const shortTerm = rowShortTerm ?? history?.shortTerm;
  const shortTermFresh = isShortTermFresh(shortTerm, now, 75_000, qualityGeneratedAt);
  const shortTermSec = shortTermFresh && (fundingSort ? shortTerm!.positiveFundingRatio !== null : shortTerm!.positiveSpreadRatio !== null)
    ? (fundingSort ? shortTerm!.continuousPositiveFundingSec : shortTerm!.continuousPositiveSpreadSec)
    : null;
  const topBookSummary = row.longTopNotionalUsd != null || row.shortTopNotionalUsd != null
    ? `一档 ${formatCompactUsd(row.longTopNotionalUsd)} / ${formatCompactUsd(row.shortTopNotionalUsd)}`
    : null;
  const microTitle = [
    row.longSpreadPct != null ? `多腿点差 ${row.longSpreadPct.toFixed(3)}%` : '',
    row.shortSpreadPct != null ? `空腿点差 ${row.shortSpreadPct.toFixed(3)}%` : '',
    row.longMarkDevPct != null ? `多偏离标记 ${row.longMarkDevPct.toFixed(2)}%` : '',
    row.shortMarkDevPct != null ? `空偏离标记 ${row.shortMarkDevPct.toFixed(2)}%` : '',
  ].filter(Boolean).join(' · ') || undefined;

  const fund = screenMeta?.fundamentals[row.base];
  const fundVal = effectiveValuationUsd(fund);
  const fundRank = fund?.marketCapRank ?? null;
  const hasUnsupportedOiLeg = !isOiSupportedVenue(row.long.exchange) || !isOiSupportedVenue(row.short.exchange);

  return {
    tradeEntry: <div className="scanner-trade-entries">
      <NativeSpreadImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} varMeta={varNativeMeta}/>
      {crossExAvailable && !isVar && <CrossExImportButton row={row} pairLabel={pairLabel} options={nativeImportOptions} readNow={readNow} />}
    </div>,
    type: <span className="scanner-type-tag" title={categoryLabel} aria-label={categoryLabel}>{category === 'crypto' ? 'C' : category === 'unknown' ? '?' : 'R'}</span>,
    pair: <button type="button" className="scanner-pair scanner-chart-link" aria-label={isVar ? `展开 Variational 资金费历史与稳定度：${pairLabel}` : `创建价差图表：${pairLabel}`} onClick={() => isVar ? onInspect(row, true, 'execution') : onOpenChart(row)}><ScannerLeg quote={row.long} name={allVenues.get(row.long.exchange)?.name ?? row.long.exchange} side="long" now={now}/><ScannerLeg quote={row.short} name={allVenues.get(row.short.exchange)?.name ?? row.short.exchange} side="short" now={now}/></button>,
    fdv: <div className="scanner-fdv-cell" title={fund ? `${fund.name} · 市值排名 ${fundRank !== null ? `#${fundRank}` : '未知'} · FDV ${formatCompactUsd(fund.fdvUsd)} · 市值 ${formatCompactUsd(fund.marketCapUsd)}` : category === 'equity' ? '股票 / RWA 合约，不适用 CoinGecko 加密市值排名' : '暂未映射到 CoinGecko 基本面目录'}>
      <strong>{fundVal !== null ? formatCompactUsd(fundVal) : '—'}</strong>
      <small className="secondary">{fundRank !== null ? `#${fundRank}` : fundVal !== null ? (fund?.fdvUsd ? 'FDV' : '市值') : category === 'equity' ? '股票/RWA' : '未映射'}</small>
    </div>,
    funding: <><ScannerFundingRate quote={row.long} now={now} inferredInterval={Boolean(varMeta && varMeta.varSide === 'long' && varMeta.fundingIntervalInferred)}/><ScannerFundingRate quote={row.short} now={now} inferredInterval={Boolean(varMeta && varMeta.varSide === 'short' && varMeta.fundingIntervalInferred)}/></>,
    fundingSpread: <span className={scannerPolarity(fundingSpread)}>{scannerPercent(fundingSpread === null ? null : fundingSpread * 100)}</span>,
    fundingStability30d: (() => {
      if (isVar) {
        const actualVarWindow = varStatsWindow ?? varPrefs.stabilityWindow;
        if (varStab?.sufficient) {
          const stdText = varStab.stdDiff !== null && Number.isFinite(varStab.stdDiff) ? `σ ${(varStab.stdDiff * 100).toFixed(1)}%` : 'σ —';
          const tone = actualVarWindow === '7d' && !varMeta!.reversedAgainstRow && !varMeta!.flipped && (varStab.grade === 'high' || varStab.grade === 'medium')
            ? 'positive' : 'warning';
          return <button
            type="button"
            className={`scanner-stability-cell is-${tone}`}
            title={`Variational 无 30 天已结算接口，当前采用 ${actualVarWindow} 15 分钟采样（30d 精选回退要求 7d 窗口）：年化均差 ${formatFunding(varMeta!.orientedMeanDiffAnn)}，${stdText}，同向率 ${varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(1)}%` : '—'}，翻转 ${varStab.flips} 次`}
            onClick={() => onInspect(row, true, 'execution')}
          >
            <strong>{actualVarWindow}采样 · {varMeta!.reversedAgainstRow ? '反向' : stabilityGradeLabel(varStab.grade)}</strong>
            <small className="secondary">{stdText} · 同向 {varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(0)}%` : '—'}</small>
          </button>;
        }
        return <span className="scanner-var-unsupported" title={`Variational 无公开已结算资金费接口；${actualVarWindow} 15 分钟采样样本暂不足`}>{actualVarWindow}采样 · 样本不足</span>;
      }
      if (stability30d?.status === 'ready' && stability30d.metrics) {
        const m30 = stability30d.metrics;
        const pct30 = Math.round(m30.positiveRatio * 100);
        const pct7 = stability7d?.status === 'ready' && stability7d.metrics ? Math.round(stability7d.metrics.positiveRatio * 100) : null;
        const pct3 = stability3d?.status === 'ready' && stability3d.metrics ? Math.round(stability3d.metrics.positiveRatio * 100) : null;
        const stdText = typeof m30.stdAnnPercent === 'number' && Number.isFinite(m30.stdAnnPercent) ? `σ ${m30.stdAnnPercent.toFixed(1)}%` : '';
        const tone = m30.meanDayPercent > 0 && pct30 >= 80 && m30.longestNegativeDays <= 2 && m30.maxDrawdownPercent <= 0.15
          ? 'positive'
          : m30.meanDayPercent > 0 ? 'warning' : 'negative';
        const stabTitle = [
          `30天正收益日 ${pct30}%（${m30.positiveDays}/30天）· 累计 ${percent(stability30d.netPercent, 4)} · 日均 ${percent(m30.meanDayPercent, 4)}`,
          `最差 24h ${percent(m30.worstDayPercent, 4)} · 最长连续负收益 ${m30.longestNegativeDays} 天 · 累计资金费回撤 ${m30.maxDrawdownPercent.toFixed(4)}%${stdText ? ` · 年化波动 ${stdText}` : ''}`,
          pct7 !== null ? `7天正收益日 ${pct7}%（${stability7d!.metrics!.positiveDays}/7天）· 累计 ${percent(stability7d!.netPercent, 4)}` : '',
          pct3 !== null ? `3天正收益日 ${pct3}%（${stability3d!.metrics!.positiveDays}/3天）· 累计 ${percent(stability3d!.netPercent, 4)}` : '',
          '点击查看 30 天价差与资金费稳定度图表',
        ].filter(Boolean).join('；');
        return <button
          type="button"
          className={`scanner-stability-cell is-${tone}`}
          title={stabTitle}
          aria-label={`${pairLabel} 30天稳健：正收益日 ${pct30}%，日均 ${percent(m30.meanDayPercent, 4)}，最长连负 ${m30.longestNegativeDays} 天，回撤 ${m30.maxDrawdownPercent.toFixed(3)}%${stdText ? `，年化波动 ${stdText}` : ''}，点击查看 30 天图表`}
          onClick={() => onOpenChart(row, 30)}
        >
          <strong>30d {pct30}% · 日均 {percent(m30.meanDayPercent, 4)}</strong>
          <small className="secondary">
            {pct7 !== null ? `7d ${pct7}% · ` : ''}{pct3 !== null ? `3d ${pct3}% · ` : ''}连负 {m30.longestNegativeDays}天 · 回撤 {m30.maxDrawdownPercent.toFixed(3)}%{stdText ? ` · ${stdText}` : ''}
          </small>
        </button>;
      }
      const status = stability30d?.status ?? 'pending';
      const reason = stability30d?.reason || '正在回补 30 天历史已结算资金费';
      const label = status === 'pending' ? '待补齐'
        : status === 'partial' ? (reason.includes('缺口') ? '有缺口' : reason.includes('Kraken') ? '末笔缺失' : '不足30天')
        : status === 'stale' ? '已过期'
        : status === 'error' ? '更新失败'
        : '不支持';
      const sublabel = status === 'pending'
        ? (stability30d && stability30d.validDays > 0 ? `${stability30d.validDays}/30天` : '30天采集中')
        : status === 'partial' ? `${stability30d?.validDays ?? 0}/30天`
        : status === 'stale' && stability30d?.metrics ? `旧 30d ${Math.round(stability30d.metrics.positiveRatio * 100)}%`
        : status === 'error' ? '稍后重试' : '无结算历史';
      const tone = status === 'stale' || status === 'error' ? 'warning' : 'muted';
      return <button
        type="button"
        className={`scanner-stability-cell is-${tone}`}
        title={`${reason}；点击查看 30 天历史结算依据`}
        aria-label={`${pairLabel} 30天稳健：${label}，${sublabel}`}
        onClick={() => onOpenChart(row, 30)}
      >
        <strong>{label}</strong>
        <small className="secondary">{sublabel}</small>
      </button>;
    })(),
    annualized: <span className={scannerPolarity(annualized)} title="当前 8h 资金费差 × 3 × 365；按单腿等名义本金简单外推，未扣费用，不复利">{scannerPercent(annualized, 1)}</span>,
    volume: <ScannerMarketMetric long={longMetric} short={shortMetric} metricName="volume24h" now={now}/>,
    openInterest: <div className="scanner-oi-cell">
      <ScannerMarketMetric long={longMetric} short={shortMetric} metricName="openInterest" now={now}/>
      {oiFallback
        ? <small className="scanner-oi-fallback-badge" title="该场所公开接口未披露持仓量，当前按 24h 成交额 ≥ 门槛核验">OI 未披露·按量核验</small>
        : hasUnsupportedOiLeg ? <small className="secondary">含 OI 未披露场所</small> : null}
    </div>,
    quote: isVar
      ? <div className="scanner-stack">
          <div title={row.long.exchange === VARIATIONAL_EXCHANGE_ID ? `Variational 参考标记价；点差 Base ${formatBps(varMeta!.varItem.spreadBaseBps)} / 1k ${formatBps(varMeta!.varItem.spread1kBps)} / 100k ${formatBps(varMeta!.varItem.spread100kBps)}` : String(row.buyPrice)}>
            {price(row.buyPrice)} <small>{row.long.quoteCurrency}{row.long.exchange === VARIATIONAL_EXCHANGE_ID ? ' · 标记' : ''}</small>
          </div>
          <div title={row.short.exchange === VARIATIONAL_EXCHANGE_ID ? `Variational 参考标记价；点差 Base ${formatBps(varMeta!.varItem.spreadBaseBps)} / 1k ${formatBps(varMeta!.varItem.spread1kBps)} / 100k ${formatBps(varMeta!.varItem.spread100kBps)}` : String(row.sellPrice)}>
            {price(row.sellPrice)} <small>{row.short.quoteCurrency}{row.short.exchange === VARIATIONAL_EXCHANGE_ID ? ' · 标记' : ''}</small>
          </div>
        </div>
      : <div className="scanner-stack" title={microTitle}><div title={String(row.buyPrice)}>{price(row.buyPrice)} <small>{row.long.quoteCurrency}</small></div><div title={String(row.sellPrice)}>{price(row.sellPrice)} <small>{row.short.quoteCurrency}</small></div>{topBookSummary ? <small className="secondary">{topBookSummary}</small> : null}{now - row.updatedAt > staleAfterMs ? <small className="scanner-stale">报价已过期</small> : null}</div>,
    spread: isVar
      ? <div title="Variational 公开统计为 30–60 秒缓存，不参与实时开仓价差计算"><strong>—</strong><small className="secondary">{varMeta!.varSpread1kBps !== null ? `Var 1k ${formatBps(varMeta!.varSpread1kBps)}` : '无实时盘口'}</small></div>
      : <div className={scannerPolarity(primarySpread)} title={historicalDeviation === null ? undefined : `较 1h 均值 ${historicalDeviation.toFixed(1)} bp`}><strong>{percent(primarySpread)}</strong>{filters.priceMode === 'book' && <small className="secondary">{netSort ? '毛' : '净'} {percent(netSort ? row.spreadPercent : row.netSpreadPercent ?? null)}</small>}</div>,
    capital: <span title={rowCapital.capitalPercent === null ? rowCapital.reason : `按多腿 ${capitalAssumptions.longLeverage}x、空腿 ${capitalAssumptions.shortLeverage}x、缓冲 ${capitalAssumptions.marginBufferPercent}% 估算；资本占做多腿名义 ${rowCapital.capitalPercent.toFixed(1)}%`}>{rowCapital.capitalPercent === null ? '—' : `${rowCapital.capitalPercent.toFixed(1)}%`}</span>,
    roc: rowRoc.rocPercent === null ? <span title={rowCapital.reason || rowRoc.reason}>—</span> : <div className={scannerPolarity(rowRoc.rocPercent)} title={`ROC =（净价差 + ${capitalAssumptions.holdingHours}h 资金费）÷ 所需资本；按同数量双腿名义金额加权，连续外推当前费率，假设退出价差归零。${rowRoc.reason}`}><strong>{scannerPercent(rowRoc.rocPercent, 2)}</strong><small className="secondary">{rowRoc.fundingAvailable ? `资金费年化 ${scannerPercent(rowRoc.fundingRocAnnualizedPercent, 1)}` : '资金费缺失或过期 · 仅价差'}</small></div>,
    fundingStability: isVar
      ? varStab
        ? <div className="scanner-var-stab-cell" title={`Var 自采 15 分钟桶（${varPrefs.stabilityWindow}）：${varStab.samples} 桶 / ${varStab.spanHours.toFixed(1)}h；本方向历史年化均差 ${formatFunding(varMeta!.orientedMeanDiffAnn)}；同向率 ${varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(1)}%` : '—'}；翻转 ${varStab.flips} 次`}>
            <div className="scanner-var-stab-top">
              <span className={`scanner-var-stab-badge ${varMeta!.reversedAgainstRow ? 'reversed' : varStab.grade}`}>
                {varMeta!.reversedAgainstRow ? '历史反向' : stabilityGradeLabel(varStab.grade)}
              </span>
              {varMeta!.flipped && !varMeta!.reversedAgainstRow ? <span className="scanner-var-stab-badge flipped">已反转</span> : null}
              <strong className={scannerPolarity(varMeta!.orientedMeanDiff8hPct)}>{scannerPercent(varMeta!.orientedMeanDiff8hPct)}</strong>
            </div>
            <small className="secondary">
              {varStab.sufficient
                ? `年化 ${formatFunding(varMeta!.orientedMeanDiffAnn)} · 同向 ${varStab.sameDirPct !== null ? `${varStab.sameDirPct.toFixed(0)}%` : '—'} · 翻 ${varStab.flips}`
                : `${varStab.samples} 桶 / ${varStab.spanHours.toFixed(1)}h`}
            </small>
          </div>
        : <span title={varStatsUnsupported ? '当前行情服务暂不支持 Var 历史资金费统计' : '暂无 15 分钟桶历史采样'}>—</span>
      : stability ? <div className={scannerPolarity(stability.mean)} title={`近 24h 每 5 分钟采样 ${stability.samples} 个，覆盖 ${Math.round(stability.coverage * 100)}%。数值为按 8h 折算的空腿减多腿预估费率均值与最高值，不是已结算收益；连续为正指最近一段未中断的正费差采样${stability.positiveRunCapped ? '，已达到已保留历史的起点，实际可能更长' : ''}${shortTermSec !== null ? `；秒级连续为正 ${shortTermSec}s` : ''}。`}><strong>{scannerPercent(stability.mean)}</strong><small className="secondary">高 {scannerPercent(stability.max)}{stability.positiveRunMs === null ? '' : stability.positiveRunMs === 0 ? ' · 当前非正' : ` · 连续为正 ${stability.positiveRunCapped ? '≥' : ''}${formatRunDuration(stability.positiveRunMs)}`}</small></div>
      : shortTermSec !== null ? <div className={shortTermSec > 0 ? 'positive' : ''} title={`秒级连续保持正方向 ${shortTermSec} 秒（近 3 分钟共 ${shortTerm!.samples} 秒采样）；24h 5 分钟统计仍在积累`}><strong>连正 {shortTermSec}s</strong><small className="secondary">秒级持续性</small></div>
      : <span title={row.crossCurrency ? '跨计价币组合暂无同口径费差历史' : '需近 24h 至少 12 个真实 5 分钟样本且最新样本在 10 分钟内；历史积累中或读取暂停时显示 —'}>—</span>,
    depth: isVar
      ? <span className="scanner-var-unsupported" title="Variational 无公开 50 档实时深度接口">—</span>
      : <button type="button" className={`scanner-depth-cell is-${depthView!.tone}`} title={depthView!.title} aria-label={`${pairLabel} ${fundingPayback ? "分批一挂一吃" : "深度核验"} ${depthView!.label}，${depthView!.sublabel} ${depthView!.depthNote ?? ""}`} onClick={() => onInspect(row, false, 'execution')}>
          <strong>{depthView!.label}</strong>
          <small className="secondary">{depthView!.sublabel}</small>
          {depthView!.depthNote ? <small className={depthView!.status === 'insufficient' ? 'negative' : 'secondary'}>{depthView!.depthNote}</small> : null}
        </button>,
    breakEven: isVar
      ? <div className={varMeta!.payback?.hours !== null && varMeta!.payback?.hours !== undefined && Number.isFinite(varMeta!.payback.hours) ? 'positive' : ''} title={varMeta!.payback ? `Var 点差回本（外所吃单口径）：总成本 ${formatBps(varMeta!.payback.totalCostBps)}${varMeta!.payback.missingNote ? ` · ${varMeta!.payback.missingNote}` : ''}` : '仅对当前实时净收资金费的方向估算点差回本'}>
          <strong>{varMeta!.payback ? formatPayback(varMeta!.payback, 'current') : '—'}</strong>
          <small className="secondary">{varMeta!.payback ? `Var 点差回本${varMeta!.payback.missingNote ? ` · ${varMeta!.payback.missingNote}` : ''}` : '无正费差'}</small>
        </div>
      : <div className={(breakEven.status === 'covered' && (profit === null || profit >= 0)) || (breakEven.status === 'hours' && breakEven.hours! <= capitalAssumptions.holdingHours) ? 'positive' : breakEven.status === 'never' ? 'negative' : ''} title={`回本时间 = −净价差 ÷ 每 8h 资金费 × 8，与 ROC 同一情景：已扣双腿 taker 往返费与滑点预算，假设退出价差归零、当前费率连续外推；资金费按同数量双腿名义加权。收益 = 本金 ${principal.toLocaleString('zh-CN')} USDT × ${capitalAssumptions.holdingHours}h ROC。${breakEven.reason ? ` ${breakEven.reason}` : ''}`}><strong>{breakEven.status === 'covered' ? '已覆盖成本' : breakEven.status === 'hours' ? `${formatBreakEvenHours(breakEven.hours!)} 回本${breakEven.hours! <= capitalAssumptions.holdingHours ? '（期内）' : ''}` : breakEven.status === 'never' ? '不回本' : '—'}</strong><small className={`secondary ${scannerPolarity(profit)}`}>{profit === null ? '收益 —' : `${profit > 0 ? '+' : profit < 0 ? '−' : ''}${Math.abs(profit).toLocaleString('zh-CN', { maximumFractionDigits: Math.abs(profit) < 100 ? 2 : 0 })} U / ${capitalAssumptions.holdingHours}h${rowRoc.fundingAvailable ? '' : ' · 仅价差'}`}</small></div>,
    history24h: isVar ? <div className="scanner-history" data-history-hours={24} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerHistoryHours.includes(24) ? scannerDataHistoryForPair(scannerData, historyPair, 24) ?? null : undefined} now={now}/>,
    history7d: isVar ? <div className="scanner-history" data-history-hours={168} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerHistoryHours.includes(168) ? scannerDataHistoryForPair(scannerData, historyPair, 168) ?? null : undefined} now={now} hours={168}/>,
    history30d: isVar ? <div className="scanner-history" data-history-hours={720} title="Variational 无公开已结算资金费接口，请展开查看 15 分钟自采历史曲线"><strong>—</strong><small>不支持</small></div> : <ScannerHistory long={fundingHistoryReport?.legs[historyPair.longKey]} short={fundingHistoryReport?.legs[historyPair.shortKey]} total={scannerHistoryHours.includes(720) ? scannerDataHistoryForPair(scannerData, historyPair, 720) ?? null : undefined} now={now} hours={720}/>,
    time: <div className="scanner-time"><time dateTime={new Date(row.updatedAt).toISOString()}>{stamp(row.updatedAt)}</time><small><QuoteAge at={row.updatedAt} readNow={readNow}/>{paused ? (!isVar && now - row.updatedAt > staleAfterMs ? ' · 已过期' : ' · 已暂停') : ''}</small></div>,
    quality: isVar ? <span className="scanner-var-unsupported" title="Variational 无实时盘口 WS，不参与盘口质量评分">—</span> : <QualityCell quality={quality!} pairLabel={pairLabel} onInspect={() => onInspect(row, false, 'quality')}/>,
  };
}
