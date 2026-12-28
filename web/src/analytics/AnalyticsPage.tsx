import { useListFilters } from '../shared/use-list-filters.ts';
import {
  Activity,
  BarChart3,
  Download,
  Gauge,
  Info,
  Layers,
  RefreshCw,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ANALYTICS_RANGE_OPTIONS,
  ANALYTICS_REFRESH_MS,
  ANALYTICS_TIMEOUT_MS,
  QUALITY_LABELS,
  analyticsExportFilename,
  analyticsExportUrl,
  analyticsOverviewPath,
  computeDrawdownAxis,
  computeEquityAxis,
  computeXDomain,
  filterAttributionRows,
  filterExecutionRows,
  formatAxisPct,
  formatAxisUsd,
  formatBps,
  formatDrawdownRecoveryTag,
  formatInt,
  formatMs,
  formatPct,
  formatRatioNumber,
  formatRatioPct,
  formatSignedPct,
  formatSignedUsd,
  formatUsd,
  shortDayLabel,
  valueTone,
  type AnalyticsOverviewReport,
  type ModuleExecutionQualityRow,
  type PortfolioDailyPoint,
  type StrategyAttributionRow,
} from './analytics-model.ts';
import { clock } from '../labels.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { SvgPlot, createHoverStore, nearestTimeIndex, type HoverStore, type PlotLayer } from '../svg-plot.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { CapitalAndAccounts } from './CapitalAndAccounts.tsx';
import { ExternalArbPanel, type ExternalArbTab } from './ExternalArbPanel.tsx';
import './analytics.css';

interface AnalyticsPageProps {
  onExpired: () => void;
}

const NO_TIP = () => null;
const CHART_MARGIN = { top: 12, right: 66, bottom: 28 };

const EQUITY_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'equityUsd', lower: 0, fill: 'var(--accent)', opacity: 0.12 },
  { kind: 'line', key: 'equityUsd', color: 'var(--accent)', width: 2, active: true },
];

const DRAWDOWN_LAYERS: readonly PlotLayer[] = [
  { kind: 'area', key: 'drawdownPct', lower: 0, fill: 'var(--error)', opacity: 0.16 },
  { kind: 'line', key: 'drawdownPct', color: 'var(--error)', width: 2, active: true },
];

const DRAWDOWN_REFS = [{ y: 0, color: 'var(--border)', dash: '3 4' }] as const;

type SortDir = 'desc' | 'asc';
const ATTR_SORT_KEYS = ['grossPnlUsd', 'feesUsd', 'fundingUsd', 'slippageUsd', 'netPnlUsd', 'tradeCount', 'winRate'] as const;
const EXEC_SORT_KEYS = ['orderCount', 'fillRate', 'latencyP50Ms', 'latencyP95Ms', 'avgSlippageBps', 'partialFillRate', 'residualLegRate', 'stuckOrderRate'] as const;
type AttrSortKey = typeof ATTR_SORT_KEYS[number];
type ExecSortKey = typeof EXEC_SORT_KEYS[number];

function compareNullableNum(a: number | null | undefined, b: number | null | undefined, dir: SortDir): number {
  const aOk = a !== null && a !== undefined && Number.isFinite(a);
  const bOk = b !== null && b !== undefined && Number.isFinite(b);
  if (!aOk && !bOk) return 0;
  if (!aOk) return 1;
  if (!bOk) return -1;
  return dir === 'desc' ? b - a : a - b;
}

function useActivePoint(series: readonly PortfolioDailyPoint[], hover: HoverStore): { pt: PortfolioDailyPoint | null; inspecting: boolean } {
  const hoverTime = useSyncExternalStore(hover.subscribe, hover.get, hover.get);
  if (series.length === 0) return { pt: null, inspecting: false };
  if (hoverTime === null) return { pt: series[series.length - 1]!, inspecting: false };
  const idx = nearestTimeIndex(series, hoverTime);
  return { pt: idx >= 0 ? series[idx]! : series[series.length - 1]!, inspecting: idx >= 0 };
}

function EquityReadout({ series, hover }: { series: readonly PortfolioDailyPoint[]; hover: HoverStore }) {
  const { pt, inspecting } = useActivePoint(series, hover);
  if (!pt) return null;
  const tone = valueTone(pt.dailyReturnUsd);
  return (
    <div className="an-chart-readout" aria-live="polite">
      <div className="an-chart-readout-vals">
        <span>表内净值 <strong>{formatUsd(pt.equityUsd)}</strong></span>
        <span className={tone === 'up' ? 'an-up' : tone === 'down' ? 'an-down' : ''}>
          日变动 {formatSignedUsd(pt.dailyReturnUsd)}
          {pt.dailyReturnPct !== null ? ` (${formatSignedPct(pt.dailyReturnPct)})` : ''}
        </span>
      </div>
      <span className="an-chart-readout-date">
        <span className={`an-readout-badge${inspecting ? ' inspecting' : ''}`}>{inspecting ? '悬停日期' : '窗口末值'}</span>{' '}
        {pt.date}{pt.partial ? ' · 部分估值' : ''}
      </span>
    </div>
  );
}

function DrawdownReadout({ series, hover }: { series: readonly PortfolioDailyPoint[]; hover: HoverStore }) {
  const { pt, inspecting } = useActivePoint(series, hover);
  if (!pt) return null;
  return (
    <div className="an-chart-readout" aria-live="polite">
      <div className="an-chart-readout-vals">
        <span className={pt.drawdownPct !== null && pt.drawdownPct < 0 ? 'an-down' : ''}>
          回撤幅度 <strong>{formatPct(pt.drawdownPct)}</strong>
        </span>
        <span className={pt.drawdownUsd !== null && pt.drawdownUsd < 0 ? 'an-down' : ''}>
          回撤金额 {formatSignedUsd(pt.drawdownUsd)}
        </span>
      </div>
      <span className="an-chart-readout-date">
        <span className={`an-readout-badge${inspecting ? ' inspecting' : ''}`}>{inspecting ? '悬停日期' : '窗口末值'}</span>{' '}
        {pt.date}
      </span>
    </div>
  );
}

export function AnalyticsPage({ onExpired }: AnalyticsPageProps) {
  const [filters, changeFilters] = useListFilters('analytics', {
    range: ['30d', '7d', '90d', 'all'], extRange: ['30d', '7d', '90d', '180d', '365d', 'all'],
    extTab: ['apyx-onchain-arb', 'ant-arb', 'calibration', 'wallets'], showAllAttr: false, showAllExec: false,
    attrKey: [null, ...ATTR_SORT_KEYS], attrDir: ['desc', 'asc'],
    execKey: [null, ...EXEC_SORT_KEYS], execDir: ['desc', 'asc'],
  });
  const { range, extRange, extTab, showAllAttr, showAllExec, attrKey, attrDir, execKey, execDir } = filters;
  const attrSort = useMemo(() => attrKey && { key: attrKey, dir: attrDir }, [attrKey, attrDir]);
  const execSort = useMemo(() => execKey && { key: execKey, dir: execDir }, [execKey, execDir]);
  const extSectionRef = useRef<HTMLDivElement | null>(null);
  const [hover] = useState(createHoverStore);

  const focusExternalArb = useCallback((tab: ExternalArbTab) => {
    changeFilters({ extRange: range, extTab: tab });
    extSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [range, changeFilters]);

  const path = useMemo(() => analyticsOverviewPath(range), [range]);
  const res = useLiveResource<AnalyticsOverviewReport>(path, {
    intervalMs: ANALYTICS_REFRESH_MS,
    timeoutMs: ANALYTICS_TIMEOUT_MS,
    onExpired,
  });
  const { data, status, error, receivedAt, refresh } = res;
  const handleOverviewRefresh = useCallback(() => {
    void refresh();
  }, [refresh]);

  const series = data?.portfolio.series ?? [];
  const xDomain = useMemo(() => computeXDomain(series), [series]);
  const eqAxis = useMemo(() => computeEquityAxis(series), [series]);
  const ddAxis = useMemo(() => computeDrawdownAxis(series), [series]);

  const equityLayers = useMemo<readonly PlotLayer[]>(() => [
    { kind: 'area', key: 'equityUsd', lower: eqAxis.domain[0], fill: 'var(--accent)', opacity: 0.14 },
    EQUITY_LAYERS[1]!,
  ], [eqAxis.domain]);

  const attrRows = useMemo(() => {
    const base = data ? filterAttributionRows(data.attribution.modules, showAllAttr) : [];
    if (!attrSort) return base;
    return [...base].sort((a: StrategyAttributionRow, b: StrategyAttributionRow) => compareNullableNum(a[attrSort.key], b[attrSort.key], attrSort.dir));
  }, [data, showAllAttr, attrSort]);

  const execRows = useMemo(() => {
    const base = data ? filterExecutionRows(data.execution.modules, showAllExec) : [];
    if (!execSort) return base;
    return [...base].sort((a: ModuleExecutionQualityRow, b: ModuleExecutionQualityRow) => compareNullableNum(a[execSort.key], b[execSort.key], execSort.dir));
  }, [data, showAllExec, execSort]);

  const closedAttribution = useMemo(() => {
    if (!data) return null;
    const live = data.attribution.modules.filter(r => r.enabled && !r.paperOnly);
    const closed = live.filter(r => r.netPnlUsd !== null);
    const partial = live.filter(r => r.netPnlUsd === null && (r.grossPnlUsd !== null || r.feesUsd !== null || r.fundingUsd !== null || r.slippageUsd !== null));
    const sumNullable = (rows: readonly StrategyAttributionRow[], pick: (r: StrategyAttributionRow) => number | null): number | null => {
      let sum = 0, any = false;
      for (const r of rows) {
        const v = pick(r);
        if (v !== null && Number.isFinite(v)) { sum += v; any = true; }
      }
      return any ? sum : null;
    };
    return {
      closedCount: closed.length,
      grossPnlUsd: closed.length > 0 ? sumNullable(closed, r => r.grossPnlUsd) : data.attribution.totals.grossPnlUsd,
      feesUsd: closed.length > 0 ? sumNullable(closed, r => r.feesUsd) : data.attribution.totals.feesUsd,
      fundingUsd: closed.length > 0 ? sumNullable(closed, r => r.fundingUsd) : data.attribution.totals.fundingUsd,
      slippageUsd: closed.length > 0 ? sumNullable(closed, r => r.slippageUsd) : data.attribution.totals.slippageUsd,
      partialRows: partial,
      partialGrossUsd: sumNullable(partial, r => r.grossPnlUsd),
      partialFeesUsd: sumNullable(partial, r => r.feesUsd),
    };
  }, [data]);

  const toggleAttrSort = (key: AttrSortKey) => {
    changeFilters({ attrKey: key, attrDir: attrKey === key && attrDir === 'desc' ? 'asc' : 'desc' });
  };
  const toggleExecSort = (key: ExecSortKey) => {
    changeFilters({ execKey: key, execDir: execKey === key && execDir === 'desc' ? 'asc' : 'desc' });
  };
  const attrAriaSort = (key: AttrSortKey): 'ascending' | 'descending' | 'none' =>
    attrSort?.key === key ? (attrSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  const execAriaSort = (key: ExecSortKey): 'ascending' | 'descending' | 'none' =>
    execSort?.key === key ? (execSort.dir === 'asc' ? 'ascending' : 'descending') : 'none';

  if (!data) {
    if (status === 'error' || status === 'offline') {
      return (
        <section className="an-page" data-analytics-error="">
          <StatePanel kind="error" title="绩效归因与执行质量暂时无法读取" detail={error?.message ?? '网络离线'}>
            <button type="button" className="button primary" onClick={() => void refresh()}>重试读取</button>
          </StatePanel>
        </section>
      );
    }
    return (
      <section className="an-page" data-analytics-loading="">
        <StatePanel kind="loading" title="正在汇聚策略归因、组合净值绩效与执行质量…" />
      </section>
    );
  }

  const { portfolio, attribution, execution, dataQuality } = data;
  const cumTone = valueTone(portfolio.cumulativeReturnUsd);
  const realizedTone = valueTone(attribution.totals.netPnlUsd);

  return (
    <section className="an-page" data-analytics-page="">
      <header className="an-header">
        <div className="an-title-group">
          <div className="an-title-row">
            <h1>绩效归因与执行质量</h1>
            <span className={`an-pill ${dataQuality.partial ? 'partial' : 'complete'}`} data-analytics-quality="">
              {dataQuality.partial ? '部分口径覆盖' : '本地账本完整'}
            </span>
          </div>
          <p className="an-subtitle">
            纯本地只读汇总（0 外网阻塞 · 未记录项如实显示 —） · 更新于 {clock(receivedAt ?? data.generatedAt)}
            {status === 'error' || status === 'offline' ? `（刷新失败：${error?.message ?? '网络离线'}，下方为上次快照）` : ''}
          </p>
        </div>

        <div className="an-controls">
          <div className="an-range-group" role="group" aria-label="统计时间窗口" data-analytics-ranges="">
            {ANALYTICS_RANGE_OPTIONS.map(opt => (
              <button
                key={opt.value}
                type="button"
                className={`an-range-btn${range === opt.value ? ' active' : ''}`}
                aria-pressed={range === opt.value}
                data-analytics-range={opt.value}
                onClick={() => { changeFilters({ range: opt.value, extRange: opt.value }); }}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <button type="button" className="button secondary" onClick={() => void refresh()}>
            <RefreshCw size={14} aria-hidden="true" />
            立即刷新
          </button>
        </div>
      </header>

      {dataQuality.missingSources.length > 0 ? (
        <Callout tone="warning">
          部分数据源读取异常或未就绪（{dataQuality.missingSources.join('、')}），相关分项如实留空，不参与伪造汇总。
        </Callout>
      ) : null}

      {/* 顶部核心组合绩效 KPI 卡片 */}
      <div className="an-kpi-grid" data-analytics-kpis="">
        <article className="an-kpi">
          <div className="an-kpi-head">
            <span className="an-kpi-head-label"><TrendingUp size={14} aria-hidden="true" />区间累计收益</span>
            <span className="an-mono an-kpi-tag">{portfolio.startDate && portfolio.endDate ? `${portfolio.startDate.slice(5)} ~ ${portfolio.endDate.slice(5)}` : '—'}</span>
          </div>
          <div className={`an-kpi-value ${cumTone}`} data-kpi-cum-return="">
            {formatSignedUsd(portfolio.cumulativeReturnUsd)}
          </div>
          <div className="an-kpi-meta">
            <div className="an-kpi-meta-row">
              <span className={cumTone === 'up' ? 'an-up' : cumTone === 'down' ? 'an-down' : ''}>
                收益率 {formatSignedPct(portfolio.cumulativeReturnPct)}
              </span>
              <span>· 期末净值 {formatUsd(portfolio.endEquityUsd)}</span>
            </div>
            <div className="an-kpi-meta-row">
              <span className={realizedTone === 'up' ? 'an-up' : realizedTone === 'down' ? 'an-down' : ''}>
                实盘策略已实现净盈亏 {formatSignedUsd(attribution.totals.netPnlUsd)}
              </span>
            </div>
          </div>
        </article>

        <article className="an-kpi">
          <div className="an-kpi-head">
            <span className="an-kpi-head-label"><TrendingDown size={14} aria-hidden="true" />最大回撤</span>
            <span className="an-mono an-kpi-tag">{formatDrawdownRecoveryTag(portfolio)}</span>
          </div>
          <div className={`an-kpi-value ${portfolio.maxDrawdownPct !== null && portfolio.maxDrawdownPct < 0 ? 'down' : ''}`} data-kpi-max-dd="">
            {formatPct(portfolio.maxDrawdownPct)}
          </div>
          <div className="an-kpi-meta">
            <div className="an-kpi-meta-row">
              <span>金额 {formatSignedUsd(portfolio.maxDrawdownUsd)}</span>
            </div>
            <div className="an-kpi-meta-row">
              <span>峰 {portfolio.maxDrawdownPeakDate ?? '—'} → 谷 {portfolio.maxDrawdownTroughDate ?? '—'}</span>
            </div>
          </div>
        </article>

        <article className="an-kpi">
          <div className="an-kpi-head">
            <span className="an-kpi-head-label"><BarChart3 size={14} aria-hidden="true" />年化夏普 / 索提诺</span>
            <span className="an-mono an-kpi-tag">样本 {portfolio.validDailyReturnCount} 日</span>
          </div>
          <div className="an-kpi-value" data-kpi-sharpe-sortino="">
            {formatRatioNumber(portfolio.sharpeRatio)} / {formatRatioNumber(portfolio.sortinoRatio)}
          </div>
          <div className="an-kpi-meta">
            <span>{portfolio.annualizedNote ?? '365 日历年化（Rf=0）'}</span>
          </div>
        </article>

        <article className="an-kpi">
          <div className="an-kpi-head">
            <span className="an-kpi-head-label"><Gauge size={14} aria-hidden="true" />跨策略执行质量</span>
            <span className="an-mono an-kpi-tag">覆盖 {execution.summary.coveredModules} / {execution.summary.totalEnabledModules}</span>
          </div>
          <div className="an-kpi-value" data-kpi-exec-fill="">
            {formatRatioPct(execution.summary.fillRate)}
          </div>
          <div className="an-kpi-meta">
            <div className="an-kpi-meta-row">
              <span>延迟 P50 {formatMs(execution.summary.latencyP50Ms)}</span>
              <span>· P95 {formatMs(execution.summary.latencyP95Ms)}</span>
            </div>
            <div className="an-kpi-meta-row">
              <span>均滑点 {formatBps(execution.summary.avgSlippageBps)}</span>
              <span>· 残腿 {formatRatioPct(execution.summary.residualLegRate)}</span>
            </div>
          </div>
        </article>
      </div>

      {/* 净值与回撤双 SVG 曲线 */}
      <div className="an-charts-grid" data-analytics-charts="">
        <section className="panel">
          <header className="panel-heading">
            <h2><TrendingUp size={15} aria-hidden="true" />组合表内净值曲线</h2>
            <div className="an-panel-actions">
              <a
                className="an-export-btn"
                href={analyticsExportUrl('daily', range, 'csv')}
                download={analyticsExportFilename('daily', range, 'csv')}
                data-export-link="daily-csv"
              >
                <Download size={13} aria-hidden="true" />日频 CSV
              </a>
              <a
                className="an-export-btn"
                href={analyticsExportUrl('daily', range, 'json')}
                download={analyticsExportFilename('daily', range, 'json')}
                data-export-link="daily-json"
              >
                <Download size={13} aria-hidden="true" />日频 JSON
              </a>
            </div>
          </header>
          <div className="an-chart-body">
            {series.length >= 2 ? (
              <>
                <EquityReadout series={series} hover={hover} />
                <div className="an-plot-box" data-chart="equity">
                  <SvgPlot
                    rows={series}
                    xDomain={xDomain}
                    yDomain={eqAxis.domain}
                    yTicks={eqAxis.ticks}
                    yTick={formatAxisUsd}
                    xTick={shortDayLabel}
                    layers={equityLayers}
                    margin={CHART_MARGIN}
                    label="组合表内净值曲线"
                    height={220}
                    hover={hover}
                    tooltip={NO_TIP}
                  />
                </div>
              </>
            ) : (
              <StatePanel
                kind="empty"
                title={portfolio.imported ? '所选窗口内净值快照不足 2 日' : '资产账本尚未导入历史净值'}
                detail="至少需要 2 个有效净值快照方可绘制净值曲线。"
              />
            )}
          </div>
        </section>

        <section className="panel">
          <header className="panel-heading">
            <h2><TrendingDown size={15} aria-hidden="true" />动态回撤曲线（%）</h2>
            <span className="an-muted an-mono">
              最大回撤 {formatPct(portfolio.maxDrawdownPct)}
            </span>
          </header>
          <div className="an-chart-body">
            {series.length >= 2 ? (
              <>
                <DrawdownReadout series={series} hover={hover} />
                <div className="an-plot-box" data-chart="drawdown">
                  <SvgPlot
                    rows={series}
                    xDomain={xDomain}
                    yDomain={ddAxis.domain}
                    yTicks={ddAxis.ticks}
                    yTick={formatAxisPct}
                    xTick={shortDayLabel}
                    layers={DRAWDOWN_LAYERS}
                    references={DRAWDOWN_REFS}
                    margin={CHART_MARGIN}
                    label="组合动态回撤曲线"
                    height={220}
                    hover={hover}
                    tooltip={NO_TIP}
                  />
                </div>
              </>
            ) : (
              <StatePanel
                kind="empty"
                title="暂无回撤时序数据"
                detail="导入资产净值并积累至少 2 日快照后自动展示回撤曲线。"
              />
            )}
          </div>
        </section>
      </div>

      <CapitalAndAccounts report={data} />

      {/* 策略级 PnL 归因拆解表 */}
      <section className="panel" data-analytics-attribution="">
        <header className="panel-heading">
          <h2><Layers size={15} aria-hidden="true" />策略级 PnL 归因拆解</h2>
          <div className="an-panel-actions">
            <button
              type="button"
              className={`an-toggle-btn${showAllAttr ? ' active' : ''}`}
              onClick={() => changeFilters({ showAllAttr: !showAllAttr })}
            >
              {showAllAttr ? '仅看已启用' : `显示全部 (${attribution.modules.length})`}
            </button>
            <a
              className="an-export-btn"
              href={analyticsExportUrl('attribution', range, 'csv')}
              download={analyticsExportFilename('attribution', range, 'csv')}
              data-export-link="attribution-csv"
            >
              <Download size={13} aria-hidden="true" />归因 CSV
            </a>
            <a
              className="an-export-btn"
              href={analyticsExportUrl('attribution', range, 'json')}
              download={analyticsExportFilename('attribution', range, 'json')}
              data-export-link="attribution-json"
            >
              <Download size={13} aria-hidden="true" />归因 JSON
            </a>
          </div>
        </header>
        <div className="table-wrap">
          <table className="data an-attr-table">
            <thead>
              <tr>
                <th>策略模块</th>
                <th className="num" aria-sort={attrAriaSort('grossPnlUsd')}><button type="button" className={`an-sort-btn${attrSort?.key === 'grossPnlUsd' ? ' active' : ''}`} onClick={() => toggleAttrSort('grossPnlUsd')}>毛盈亏<span>{attrSort?.key === 'grossPnlUsd' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={attrAriaSort('feesUsd')}><button type="button" className={`an-sort-btn${attrSort?.key === 'feesUsd' ? ' active' : ''}`} onClick={() => toggleAttrSort('feesUsd')}>手续费<span>{attrSort?.key === 'feesUsd' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={attrAriaSort('fundingUsd')}><button type="button" className={`an-sort-btn${attrSort?.key === 'fundingUsd' ? ' active' : ''}`} onClick={() => toggleAttrSort('fundingUsd')}>资金费<span>{attrSort?.key === 'fundingUsd' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={attrAriaSort('slippageUsd')}><button type="button" className={`an-sort-btn${attrSort?.key === 'slippageUsd' ? ' active' : ''}`} onClick={() => toggleAttrSort('slippageUsd')}>滑点 (USD)<span>{attrSort?.key === 'slippageUsd' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={attrAriaSort('netPnlUsd')}><button type="button" className={`an-sort-btn${attrSort?.key === 'netPnlUsd' ? ' active' : ''}`} onClick={() => toggleAttrSort('netPnlUsd')}>净盈亏<span>{attrSort?.key === 'netPnlUsd' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={attrAriaSort('winRate')}><button type="button" className={`an-sort-btn${attrSort?.key === 'winRate' ? ' active' : ''}`} onClick={() => toggleAttrSort('winRate')}>笔数 / 胜率<span>{attrSort?.key === 'winRate' ? (attrSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th>模拟 vs 实盘对照</th>
                <th>数据口径与说明</th>
              </tr>
            </thead>
            <tbody>
              {attrRows.length === 0 ? (
                <tr><td colSpan={9}><TableEmpty>暂无已启用的策略归因记录</TableEmpty></td></tr>
              ) : (
                attrRows.map(row => {
                  const grossTone = valueTone(row.grossPnlUsd);
                  const fundTone = valueTone(row.fundingUsd);
                  const netTone = valueTone(row.netPnlUsd);
                  const pvl = row.paperVsLive;
                  const deltaTone = valueTone(pvl?.deltaUsd);
                  return (
                    <tr key={row.module} data-attr-row={row.module}>
                      <td>
                        <div className="an-mod-cell">
                          <div className="an-mod-head">
                            {row.module === 'ant-arb' || row.module === 'apyx-onchain-arb' ? (
                              <>
                                <a
                                  className="an-mod-link"
                                  href={row.href}
                                  onClick={e => {
                                    e.preventDefault();
                                    focusExternalArb(row.module as ExternalArbTab);
                                  }}
                                >
                                  {row.label}
                                </a>
                                <button
                                  type="button"
                                  className="an-ext-focus-btn"
                                  data-attr-focus={row.module}
                                  onClick={() => focusExternalArb(row.module as ExternalArbTab)}
                                >
                                  查看拆解
                                </button>
                              </>
                            ) : (
                              <a className="an-mod-link" href={row.href}>{row.label}</a>
                            )}
                            {row.paperOnly ? <span className="an-pill paper">纯模拟</span> : null}
                            <span className={`an-pill ${row.dataQuality}`}>{QUALITY_LABELS[row.dataQuality]}</span>
                          </div>
                          <span className="an-mod-sub">{row.module}{row.enabled ? '' : ' · 未启用'}</span>
                        </div>
                      </td>
                      <td className={`num an-mono ${grossTone === 'up' ? 'an-up' : grossTone === 'down' ? 'an-down' : ''}`}>
                        {formatSignedUsd(row.grossPnlUsd)}
                      </td>
                      <td className="num an-mono">{formatUsd(row.feesUsd)}</td>
                      <td className={`num an-mono ${fundTone === 'up' ? 'an-up' : fundTone === 'down' ? 'an-down' : ''}`}>
                        {formatSignedUsd(row.fundingUsd)}
                      </td>
                      <td className="num an-mono">{formatSignedUsd(row.slippageUsd)}</td>
                      <td className={`num an-mono ${netTone === 'up' ? 'an-up' : netTone === 'down' ? 'an-down' : ''}`}>
                        {formatSignedUsd(row.netPnlUsd)}
                      </td>
                      <td className="num an-mono">
                        {formatInt(row.tradeCount)} / {formatRatioPct(row.winRate)}
                      </td>
                      <td>
                        {pvl ? (
                          <div className="an-pvl-cell">
                            <span>模拟 {formatSignedUsd(pvl.paperNetPnlUsd)} ({formatInt(pvl.paperTradeCount)})</span>
                            <span>实盘 {formatSignedUsd(pvl.liveNetPnlUsd)} ({formatInt(pvl.liveTradeCount)})</span>
                            <span className={deltaTone === 'up' ? 'an-up' : deltaTone === 'down' ? 'an-down' : 'an-muted'}>
                              偏差 Δ {formatSignedUsd(pvl.deltaUsd)}
                            </span>
                          </div>
                        ) : (
                          <span className="an-muted">—</span>
                        )}
                      </td>
                      <td className="an-note-cell">{row.notes.join('；') || '—'}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
            <tfoot>
              <tr className="an-tfoot-row" data-attr-totals="">
                <td>
                  实盘闭环账本合计（{attribution.totals.coveredModules} / {attribution.totals.totalEnabledModules} 具闭环净额）
                </td>
                <td className={`num an-mono ${valueTone(closedAttribution?.grossPnlUsd ?? attribution.totals.grossPnlUsd) === 'up' ? 'an-up' : valueTone(closedAttribution?.grossPnlUsd ?? attribution.totals.grossPnlUsd) === 'down' ? 'an-down' : ''}`}>{formatSignedUsd(closedAttribution?.grossPnlUsd ?? attribution.totals.grossPnlUsd)}</td>
                <td className="num an-mono">{formatUsd(closedAttribution?.feesUsd ?? attribution.totals.feesUsd)}</td>
                <td className={`num an-mono ${valueTone(closedAttribution?.fundingUsd ?? attribution.totals.fundingUsd) === 'up' ? 'an-up' : valueTone(closedAttribution?.fundingUsd ?? attribution.totals.fundingUsd) === 'down' ? 'an-down' : ''}`}>{formatSignedUsd(closedAttribution?.fundingUsd ?? attribution.totals.fundingUsd)}</td>
                <td className="num an-mono">{formatSignedUsd(closedAttribution?.slippageUsd ?? attribution.totals.slippageUsd)}</td>
                <td className={`num an-mono ${realizedTone === 'up' ? 'an-up' : realizedTone === 'down' ? 'an-down' : ''}`}>
                  {formatSignedUsd(attribution.totals.netPnlUsd)}
                </td>
                <td className="num an-mono">
                  {formatInt(attribution.totals.tradeCount)} / {formatRatioPct(attribution.totals.winRate)}
                </td>
                <td className="an-muted">
                  {attribution.totals.excludedPaperModules.length > 0
                    ? `不含模拟盘：${attribution.totals.excludedPaperModules.join('、')}`
                    : '—'}
                </td>
                <td className="an-note-cell">
                  {[
                    '仅汇总具闭环净盈亏模块以保持「毛盈亏 + 资金费 − 手续费 = 净盈亏」闭合',
                    ...attribution.totals.notes,
                  ].join('；')}
                </td>
              </tr>
              {closedAttribution && closedAttribution.partialRows.length > 0 ? (
                <tr className="an-tfoot-subrow" data-attr-partial-totals="">
                  <td>未闭环局部记账（{closedAttribution.partialRows.length} 项缺资金费，另列）</td>
                  <td className={`num an-mono ${valueTone(closedAttribution.partialGrossUsd) === 'up' ? 'an-up' : valueTone(closedAttribution.partialGrossUsd) === 'down' ? 'an-down' : ''}`}>{formatSignedUsd(closedAttribution.partialGrossUsd)}</td>
                  <td className="num an-mono">{formatUsd(closedAttribution.partialFeesUsd)}</td>
                  <td className="num an-mono">—</td>
                  <td className="num an-mono">—</td>
                  <td className="num an-mono">—</td>
                  <td className="num an-mono">—</td>
                  <td className="an-muted">{closedAttribution.partialRows.map(r => r.label).join('、')}</td>
                  <td className="an-note-cell">局部毛利与手续费未混入上方闭环净盈亏合计，避免会计恒等式失衡</td>
                </tr>
              ) : null}
            </tfoot>
          </table>
        </div>
      </section>

      {/* 外部与链上套利深度拆解面板 */}
      <div ref={extSectionRef}>
        <ExternalArbPanel
          range={extRange}
          onRangeChange={extRange => changeFilters({ extRange })}
          activeTab={extTab}
          onTabChange={extTab => changeFilters({ extTab })}
          onExpired={onExpired}
          onOverviewRefresh={handleOverviewRefresh}
        />
      </div>

      {/* 跨策略执行质量总览表 */}
      <section className="panel" data-analytics-execution="">
        <header className="panel-heading">
          <h2><Activity size={15} aria-hidden="true" />跨策略执行质量总览</h2>
          <div className="an-panel-actions">
            <button
              type="button"
              className={`an-toggle-btn${showAllExec ? ' active' : ''}`}
              onClick={() => changeFilters({ showAllExec: !showAllExec })}
            >
              {showAllExec ? '仅看已启用' : `显示全部 (${execution.modules.length})`}
            </button>
            <a
              className="an-export-btn"
              href={analyticsExportUrl('execution', range, 'csv')}
              download={analyticsExportFilename('execution', range, 'csv')}
              data-export-link="execution-csv"
            >
              <Download size={13} aria-hidden="true" />执行 CSV
            </a>
            <a
              className="an-export-btn"
              href={analyticsExportUrl('execution', range, 'json')}
              download={analyticsExportFilename('execution', range, 'json')}
              data-export-link="execution-json"
            >
              <Download size={13} aria-hidden="true" />执行 JSON
            </a>
          </div>
        </header>
        <div className="table-wrap">
          <table className="data an-exec-table">
            <thead>
              <tr>
                <th>策略模块</th>
                <th className="num" aria-sort={execAriaSort('orderCount')}><button type="button" className={`an-sort-btn${execSort?.key === 'orderCount' ? ' active' : ''}`} onClick={() => toggleExecSort('orderCount')}>委托 / 任务数<span>{execSort?.key === 'orderCount' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('fillRate')}><button type="button" className={`an-sort-btn${execSort?.key === 'fillRate' ? ' active' : ''}`} onClick={() => toggleExecSort('fillRate')}>成交率<span>{execSort?.key === 'fillRate' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('latencyP50Ms')}><button type="button" className={`an-sort-btn${execSort?.key === 'latencyP50Ms' ? ' active' : ''}`} onClick={() => toggleExecSort('latencyP50Ms')}>延迟 P50<span>{execSort?.key === 'latencyP50Ms' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('latencyP95Ms')}><button type="button" className={`an-sort-btn${execSort?.key === 'latencyP95Ms' ? ' active' : ''}`} onClick={() => toggleExecSort('latencyP95Ms')}>延迟 P95<span>{execSort?.key === 'latencyP95Ms' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('avgSlippageBps')}><button type="button" className={`an-sort-btn${execSort?.key === 'avgSlippageBps' ? ' active' : ''}`} onClick={() => toggleExecSort('avgSlippageBps')}>平均滑点<span>{execSort?.key === 'avgSlippageBps' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('partialFillRate')}><button type="button" className={`an-sort-btn${execSort?.key === 'partialFillRate' ? ' active' : ''}`} onClick={() => toggleExecSort('partialFillRate')}>部分成交<span>{execSort?.key === 'partialFillRate' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('residualLegRate')}><button type="button" className={`an-sort-btn${execSort?.key === 'residualLegRate' ? ' active' : ''}`} onClick={() => toggleExecSort('residualLegRate')}>残腿占比<span>{execSort?.key === 'residualLegRate' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th className="num" aria-sort={execAriaSort('stuckOrderRate')}><button type="button" className={`an-sort-btn${execSort?.key === 'stuckOrderRate' ? ' active' : ''}`} onClick={() => toggleExecSort('stuckOrderRate')}>卡单占比<span>{execSort?.key === 'stuckOrderRate' ? (execSort.dir === 'desc' ? '↓' : '↑') : '↕'}</span></button></th>
                <th>遥测说明</th>
              </tr>
            </thead>
            <tbody>
              {execRows.length === 0 ? (
                <tr><td colSpan={10}><TableEmpty>暂无已启用的策略执行遥测</TableEmpty></td></tr>
              ) : (
                execRows.map(row => (
                  <tr key={row.module} data-exec-row={row.module}>
                    <td>
                      <div className="an-mod-cell">
                        <div className="an-mod-head">
                          <a className="an-mod-link" href={row.href}>{row.label}</a>
                          <span className={`an-pill ${row.dataQuality}`}>{QUALITY_LABELS[row.dataQuality]}</span>
                        </div>
                        <span className="an-mod-sub">{row.module}{row.enabled ? '' : ' · 未启用'}</span>
                      </div>
                    </td>
                    <td className="num an-mono">{formatInt(row.orderCount)}</td>
                    <td className="num an-mono">{formatRatioPct(row.fillRate)}</td>
                    <td className="num an-mono">{formatMs(row.latencyP50Ms)}</td>
                    <td className="num an-mono">{formatMs(row.latencyP95Ms)}</td>
                    <td className="num an-mono">{formatBps(row.avgSlippageBps)}</td>
                    <td className="num an-mono">{formatRatioPct(row.partialFillRate)}</td>
                    <td className="num an-mono">{formatRatioPct(row.residualLegRate)}</td>
                    <td className="num an-mono">{formatRatioPct(row.stuckOrderRate)}</td>
                    <td className="an-note-cell">{row.notes.join('；') || '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
            <tfoot>
              <tr className="an-tfoot-row" data-exec-summary="">
                <td>跨策略汇总（{execution.summary.coveredModules} / {execution.summary.totalEnabledModules} 活跃）</td>
                <td className="num an-mono">{formatInt(execution.summary.totalOrders)}</td>
                <td className="num an-mono">{formatRatioPct(execution.summary.fillRate)}</td>
                <td className="num an-mono">{formatMs(execution.summary.latencyP50Ms)}</td>
                <td className="num an-mono">{formatMs(execution.summary.latencyP95Ms)}</td>
                <td className="num an-mono">{formatBps(execution.summary.avgSlippageBps)}</td>
                <td className="num an-mono">{formatRatioPct(execution.summary.partialFillRate)}</td>
                <td className="num an-mono">{formatRatioPct(execution.summary.residualLegRate)}</td>
                <td className="num an-mono">{formatRatioPct(execution.summary.stuckOrderRate)}</td>
                <td className="an-note-cell">池化原始样本计算 P50 / P95 与均滑点，无遥测字段的模块不填 0 稀释</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </section>

      {/* 口径与数据质量说明 */}
      {dataQuality.notes.length > 0 ? (
        <section className="panel" data-analytics-notes="">
          <header className="panel-heading">
            <h2><Info size={15} aria-hidden="true" />口径与数据完整度说明</h2>
          </header>
          <ul className="an-notes-list">
            {portfolio.strategyRealizedNote ? <li>{portfolio.strategyRealizedNote}</li> : null}
            {dataQuality.notes.map((note, idx) => <li key={idx}>{note}</li>)}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
