// Apyx 历史走势图卡片：复用项目 SvgPlot，无内联样式，支持 3 组视角与 5 档时间窗口。
import { useMemo } from 'react';
import type { ApyxHistoryRange, ApyxHistoryView } from '../../src/apyx/model.ts';
import {
  APYX_CHART_TABS,
  APYX_RANGE_OPTIONS,
  backfillLabel,
  buildMorphoPlotData,
  buildPricePlotData,
  buildRatioPlotData,
  chartXTick,
  fmtDateTime,
  fmtPct100,
  fmtRatio,
  fmtUsdPrice,
  type ApyxChartTab,
  type PlotRow,
} from './apyx-form.ts';
import { TableEmpty } from './StateViews.tsx';
import { SvgPlot, type PlotLayer } from './svg-plot.tsx';

const RATIO_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'apyToVault', color: 'var(--emerald)', width: 1.75, active: true },
  { kind: 'line', key: 'apyToNav', color: 'var(--chart-5)', width: 1.75, dash: '4 3', active: true },
  { kind: 'line', key: 'apxToCr', color: 'var(--accent)', width: 2.2, active: true },
];

const PRICE_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'strc100', color: 'var(--chart-2)', width: 1.5, dash: '4 3', active: true },
  { kind: 'line', key: 'oracleCr', color: 'var(--warning)', width: 2, step: true, active: true },
  { kind: 'line', key: 'apxUsd', color: 'var(--accent)', width: 2.2, active: true },
];

const MORPHO_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'usdcApy', color: 'var(--warning)', width: 1.75, dash: '4 3', active: true },
  { kind: 'line', key: 'apxApy', color: 'var(--emerald)', width: 1.75, dash: '4 3', active: true },
  { kind: 'line', key: 'apxUtil', color: 'var(--info)', width: 1.8, active: true },
  { kind: 'line', key: 'usdcUtil', color: 'var(--accent)', width: 2.2, active: true },
];

const PLOT_MARGIN = { top: 12, right: 56, bottom: 30 };

export function ApyxCharts({
  history,
  loading,
  error,
  range,
  tab,
  onRangeChange,
  onTabChange,
}: {
  history: ApyxHistoryView | null;
  loading: boolean;
  error: string | null;
  range: ApyxHistoryRange;
  tab: ApyxChartTab;
  onRangeChange: (next: ApyxHistoryRange) => void;
  onTabChange: (next: ApyxChartTab) => void;
}) {
  const plot = useMemo(() => {
    if (!history) return null;
    if (tab === 'ratios') return buildRatioPlotData(history);
    if (tab === 'prices') return buildPricePlotData(history);
    return buildMorphoPlotData(history);
  }, [history, tab]);

  const xTick = useMemo(() => chartXTick(range), [range]);

  const ratioRefs = useMemo(() => {
    if (!history) return [];
    const r = history.reference;
    return [
      { y: r.peg, color: 'var(--surface-6)', dash: '3 4' },
      { y: r.median128d, color: 'var(--emerald-border)', dash: '5 4' },
      { y: r.dipTrigger, color: 'var(--warning)', dash: '4 4' },
      { y: r.extremeDip, color: 'var(--error)', dash: '4 4' },
    ];
  }, [history]);

  const ratioZones = useMemo(() => {
    if (!history) return [];
    return [
      { from: history.reference.extremeDip, to: history.reference.dipTrigger, fill: 'var(--warning)', opacity: 0.06 },
      { from: 0, to: history.reference.extremeDip, fill: 'var(--error)', opacity: 0.08 },
    ];
  }, [history]);

  const morphoRefs = useMemo(() => [{ y: 90, color: 'var(--error)', dash: '4 4' }], []);
  const priceRefs = useMemo(() => [{ y: 1.0, color: 'var(--surface-6)', dash: '3 4' }], []);

  const renderTooltip = (row: { time: number }) => {
    const r = row as PlotRow;
    if (tab === 'ratios') {
      return <div className="apyx-tip">
        <div className="apyx-tip-time">{fmtDateTime(r.time)}</div>
        <div className="apyx-tip-row"><span className="apyx-dot accent" /><span>apxUSD / CR</span><strong>{fmtRatio(r.apxToCr)}</strong></div>
        <div className="apyx-tip-row"><span className="apyx-dot ok" /><span>apyUSD / 金库</span><strong>{fmtRatio(r.apyToVault)}</strong></div>
        <div className="apyx-tip-row"><span className="apyx-dot purple" /><span>apyUSD / 官方净值</span><strong>{fmtRatio(r.apyToNav)}</strong></div>
      </div>;
    }
    if (tab === 'prices') {
      return <div className="apyx-tip">
        <div className="apyx-tip-time">{fmtDateTime(r.time)}</div>
        <div className="apyx-tip-row"><span className="apyx-dot warn" /><span>链上 Capped CR</span><strong>{fmtRatio(r.oracleCr)}</strong></div>
        <div className="apyx-tip-row"><span className="apyx-dot accent" /><span>apxUSD 现货</span><strong>{fmtUsdPrice(r.apxUsd)}</strong></div>
        <div className="apyx-tip-row"><span className="apyx-dot muted" /><span>STRC / 100 对照</span><strong>{fmtUsdPrice(r.strc100)}</strong></div>
      </div>;
    }
    return <div className="apyx-tip">
      <div className="apyx-tip-time">{fmtDateTime(r.time)}</div>
      <div className="apyx-tip-row"><span className="apyx-dot accent" /><span>apyUSD/USDC 利用率</span><strong>{fmtPct100(r.usdcUtil, 1)}</strong></div>
      <div className="apyx-tip-row"><span className="apyx-dot info" /><span>apyUSD/apxUSD 利用率</span><strong>{fmtPct100(r.apxUtil, 1)}</strong></div>
      <div className="apyx-tip-row"><span className="apyx-dot warn" /><span>USDC 借款年化</span><strong>{fmtPct100(r.usdcApy, 1)}</strong></div>
      <div className="apyx-tip-row"><span className="apyx-dot ok" /><span>apxUSD 借款年化</span><strong>{fmtPct100(r.apxApy, 1)}</strong></div>
    </div>;
  };

  return <section className="apyx-card apyx-chart-card" aria-label="历史走势">
    <div className="apyx-card-head">
      <div className="apyx-tabs" role="tablist" aria-label="历史走势视角">
        {APYX_CHART_TABS.map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={`apyx-seg-btn${tab === item.id ? ' active' : ''}`}
            onClick={() => onTabChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      <div className="apyx-ranges" role="group" aria-label="历史时间区间">
        {APYX_RANGE_OPTIONS.map(opt => (
          <button
            key={opt.id}
            type="button"
            aria-pressed={range === opt.id}
            className={`apyx-seg-btn${range === opt.id ? ' active' : ''}`}
            onClick={() => onRangeChange(opt.id)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>

    <div className="apyx-legend-bar">
      {tab === 'ratios' ? <div className="apyx-legend-items">
        <span><i className="apyx-swatch accent" />apxUSD / CR</span>
        <span><i className="apyx-swatch ok" />apyUSD / 金库净值</span>
        <span><i className="apyx-swatch purple dashed" />apyUSD / 官方净值</span>
        <span className="apyx-legend-ref">参考线：1.00 · 0.9865 中位 · 0.94 关注 · 0.92 极端</span>
      </div> : tab === 'prices' ? <div className="apyx-legend-items">
        <span><i className="apyx-swatch warn" />链上 Capped CR（阶梯）</span>
        <span><i className="apyx-swatch accent" />apxUSD 现货</span>
        <span><i className="apyx-swatch muted dashed" />STRC / 100（对照）</span>
      </div> : <div className="apyx-legend-items">
        <span><i className="apyx-swatch accent" />apyUSD/USDC 利用率</span>
        <span><i className="apyx-swatch info" />apyUSD/apxUSD 利用率</span>
        <span><i className="apyx-swatch warn dashed" />USDC 借款年化</span>
        <span><i className="apyx-swatch ok dashed" />apxUSD 借款年化</span>
        <span className="apyx-legend-ref">红虚线：90% 高利用率警戒</span>
      </div>}
      {history ? <span className="apyx-storage-meta">
        预言机 {history.storage.oracleRounds} 轮（{backfillLabel(history.storage.backfillState)}）· 采样 {history.storage.sampleCount} 条
      </span> : null}
    </div>

    {error ? <p className="panel-note err">历史数据拉取失败：{error}</p> : null}

    <div className="apyx-chart-box">
      {!history && loading ? (
        <TableEmpty>正在加载历史走势…</TableEmpty>
      ) : plot && plot.hasData ? (
        <SvgPlot
          rows={plot.rows}
          hoverRows={plot.hoverRows}
          xDomain={plot.xDomain}
          yDomain={plot.yDomain}
          yTicks={plot.yTicks}
          yTick={tab === 'morpho' ? v => `${v.toFixed(0)}%` : v => v.toFixed(3)}
          xTick={xTick}
          layers={tab === 'ratios' ? RATIO_LAYERS : tab === 'prices' ? PRICE_LAYERS : MORPHO_LAYERS}
          references={tab === 'ratios' ? ratioRefs : tab === 'prices' ? priceRefs : morphoRefs}
          zones={tab === 'ratios' ? ratioZones : []}
          margin={PLOT_MARGIN}
          label={tab === 'ratios' ? 'Apyx 核心比率历史走势' : tab === 'prices' ? 'Chainlink Capped CR 与 apxUSD 价格走势' : 'Morpho 利用率与借款年化走势'}
          height={264}
          tooltip={renderTooltip}
        />
      ) : (
        <TableEmpty>
          {tab === 'prices'
            ? '尚无链上预言机轮次或采样数据，首次采集完成后会自动填充。'
            : '当前窗口尚无 5 分钟采样点（服务运行后会持续累积；可先切换「CR 与价格」查看链上历史回填曲线）。'}
        </TableEmpty>
      )}
    </div>
  </section>;
}
