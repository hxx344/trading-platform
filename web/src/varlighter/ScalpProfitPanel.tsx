// Entropy 单边剥头皮实盘盈利曲线与同步回撤面板（docs/dexspread.md 第 61 节）：
// - 主图：含返佣净盈亏（实线+渐变面积）、返佣前现金净盈亏（虚线对比）与可选叠加毛盈亏；
// - 副图：共享 HoverStore 同步水中回撤曲线（含返佣主口径面积+返前虚线）；
// - 严格遵守 CSP（零内联 style=），支持旧版服务 404 自动降级为内存最近 50 笔退化曲线。
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { LoaderCircle, TrendingUp } from 'lucide-react';
import { ApiError } from '../api.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { SvgPlot, createHoverStore, type PlotLayer } from '../svg-plot.tsx';
import { readFailure } from '../live-resource.ts';
import { useLiveResource } from '../use-live-resource.ts';
import type { ScalpLiveView, ScalpProfitView } from '../../../src/varlighter/views.ts';
import { Metric, stampMsText, stampText, timeTick } from './parts.tsx';
import { bps, holdText, signedUsd, tone, usd } from './varlighter-form.ts';
import {
  DEFAULT_SCALP_PROFIT_HOURS,
  SCALP_PROFIT_RANGES,
  buildLegacyScalpProfitView,
  buildScalpProfitPlotModel,
  formatScalpProfitFactor,
  mergeScalpProfitPairs,
  parseScalpProfitView,
  scalpProfitCoverageNote,
  scalpProfitRangeLabel,
  scalpProfitTickDigits,
  scalpProfitUrl,
  scalpReasonLabel,
  type ScalpProfitHours,
  type ScalpProfitPlotRow,
} from './varlighter-scalp-form.ts';

const SCALP_PROFIT_REFRESH_MS = 15_000;
const READ_TIMEOUT_MS = 15_000;
const PROFIT_MARGIN = { top: 12, right: 64, bottom: 28 };
const DD_MARGIN = { top: 8, right: 64, bottom: 26 };

const DD_LAYERS: PlotLayer[] = [
  { kind: 'area', key: 'drawdownNetUsd', lower: 0, fill: 'var(--error)', opacity: 0.18, step: true },
  { kind: 'line', key: 'drawdownBeforeRebateUsd', color: 'var(--warning)', width: 1.15, dash: '4 3', opacity: 0.75, active: true, step: true },
  { kind: 'line', key: 'drawdownNetUsd', color: 'var(--error)', width: 1.6, active: true, step: true },
];

export function ScalpProfitPanel({
  liveData,
  onExpired,
}: {
  liveData: ScalpLiveView;
  onExpired: () => void;
}) {
  const [hours, setHours] = useState<ScalpProfitHours>(DEFAULT_SCALP_PROFIT_HOURS);
  const [symbol, setSymbol] = useState<string>('');
  const [showGross, setShowGross] = useState<boolean>(false);
  const [profitLegacy, setProfitLegacy] = useState<boolean>(false);
  const [cachedView, setCachedView] = useState<ScalpProfitView | null>(null);
  const [hover] = useState(createHoverStore);
  const gradId = `scalp-net-${useId().replace(/:/g, '')}`;

  const selectedSymbol = symbol || null;
  const profitPath = scalpProfitUrl(hours, selectedSymbol);
  const profit = useLiveResource<ScalpProfitView>(profitPath, {
    intervalMs: SCALP_PROFIT_REFRESH_MS,
    timeoutMs: READ_TIMEOUT_MS,
    parse: parseScalpProfitView,
    enabled: !profitLegacy,
    onExpired,
  });

  const isLegacy = profitLegacy || (profit.error instanceof ApiError && profit.error.status === 404);
  const profitRefreshRef = useRef(profit.refresh);
  profitRefreshRef.current = profit.refresh;
  const profitPathRef = useRef(profitPath);
  const prevTradesRef = useRef<number | null>(null);

  useEffect(() => {
    if (profit.error instanceof ApiError && profit.error.status === 404) {
      setProfitLegacy(true);
    }
  }, [profit.error]);

  // 2 秒实盘轮询发现总成交笔数变化时立即触发曲线刷新；切窗口/切标的当帧 useLiveResource 已发起新请求，跳过重复刷新。
  const lifetimeTrades = liveData.totals.trades;
  useEffect(() => {
    const pathChanged = profitPathRef.current !== profitPath;
    profitPathRef.current = profitPath;
    const prev = prevTradesRef.current;
    prevTradesRef.current = lifetimeTrades;
    if (!pathChanged && prev !== null && prev !== lifetimeTrades && !isLegacy) {
      void profitRefreshRef.current();
    }
  }, [lifetimeTrades, profitPath, isLegacy]);

  const legacyView = useMemo(
    () => (isLegacy ? buildLegacyScalpProfitView(liveData, hours, selectedSymbol) : null),
    [isLegacy, liveData, hours, selectedSymbol],
  );

  // 严格匹配当前选中条件，切换窗口或标的期间通过 cachedView 保留上一份完整视图并标记切换中；若新窗口报错则不伪装展示旧窗口曲线（L089）。
  const matchedLive = !isLegacy && profit.data && profit.data.hours === hours && profit.data.symbol === selectedSymbol
    ? profit.data
    : null;
  useEffect(() => {
    if (matchedLive) setCachedView(matchedLive);
  }, [matchedLive]);
  const profitFailure = !isLegacy ? readFailure(profit) : null;
  const view: ScalpProfitView | null = isLegacy ? legacyView : (matchedLive ?? (profitFailure ? null : cachedView));
  const switching = !isLegacy && Boolean(view && !matchedLive);
  const loading = !isLegacy && !view && profit.status === 'loading';

  const pairOptions = useMemo(
    () => mergeScalpProfitPairs(view?.availablePairs ?? [], liveData.byPair, liveData.candidates, symbol),
    [view?.availablePairs, liveData.byPair, liveData.candidates, symbol],
  );

  const plot = useMemo(
    () => (view ? buildScalpProfitPlotModel(view.points, view.from, showGross) : null),
    [view, showGross],
  );

  const mainLayers = useMemo<PlotLayer[]>(() => [
    { kind: 'area', key: 'cumNetUsd', lower: 0, fill: `url(#${gradId})`, step: true },
    ...(showGross ? [{ kind: 'line' as const, key: 'cumGrossUsd', color: 'var(--text-secondary)', width: 1.25, dash: '2 3', active: true, step: true }] : []),
    { kind: 'line', key: 'cumNetBeforeRebateUsd', color: 'var(--warning)', width: 1.5, dash: '5 3', active: true, step: true },
    { kind: 'line', key: 'cumNetUsd', color: 'var(--accent)', width: 2, active: true, step: true },
  ], [gradId, showGross]);

  const rangeLabel = scalpProfitRangeLabel(hours);
  const shownRangeLabel = view ? scalpProfitRangeLabel(view.hours) : rangeLabel;
  const coverageNote = !isLegacy && view ? scalpProfitCoverageNote(view, lifetimeTrades, stampText) : null;
  const summary = view?.summary ?? null;
  const xSpan = plot ? Math.max(60_000, plot.xDomain[1] - plot.xDomain[0]) : 86_400_000;
  const xTick = useMemo(() => timeTick(xSpan), [xSpan]);
  const yDigits = plot ? scalpProfitTickDigits(plot.yStep) : 2;
  const ddDigits = plot ? scalpProfitTickDigits(plot.ddStep) : 2;
  const pfText = summary ? formatScalpProfitFactor(summary) : '—';
  const showTop5 = Boolean(summary && summary.trades >= 6);

  const headRight = isLegacy && summary
    ? `近 50 笔降级 · ${shownRangeLabel} ${summary.trades} 笔 · ${signedUsd(summary.netUsd)}`
    : summary
      ? `${view!.symbol ? `${view!.symbol} · ` : ''}${shownRangeLabel} ${view!.tradesTotal.toLocaleString()} 笔 · 含返 ${signedUsd(summary.netUsd)}`
      : loading
        ? '读取中…'
        : '—';

  const statusText = (() => {
    if (switching || loading) return null;
    if (!view) return null;
    const parts: string[] = [];
    if (coverageNote) parts.push(coverageNote);
    else if (!isLegacy) parts.push(view.hours === 0 ? `保留 ${view.retentionDays} 天` : `近 ${shownRangeLabel}（保留 ${view.retentionDays} 天）`);
    if (view.downsampled) parts.push(`保峰谷压缩至 ${view.pointsShown} 点`);
    return parts.join(' · ') || null;
  })();

  const netFillDef = (
    <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.2} />
      <stop offset="100%" stopColor="var(--accent)" stopOpacity={0.02} />
    </linearGradient>
  );

  return (
    <section className="panel" aria-label="剥头皮盈利曲线与回撤">
      <div className="panel-heading">
        <h2><TrendingUp size={15} aria-hidden="true" /> 剥头皮盈利曲线与回撤</h2>
        <span className="muted">{headRight}</span>
      </div>

      <div className="vl-toolbar">
        <div className="vl-seg" role="group" aria-label="盈利曲线时间范围">
          {SCALP_PROFIT_RANGES.map(item => (
            <button
              type="button"
              key={item.hours}
              aria-pressed={hours === item.hours}
              onClick={() => setHours(item.hours)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <select
          className="vl-scalp-profit-select"
          aria-label="盈利曲线标的筛选"
          value={symbol}
          onChange={e => setSymbol(e.target.value)}
        >
          <option value="">全部配对</option>
          {pairOptions.map(key => (
            <option key={key} value={key}>{key}</option>
          ))}
        </select>

        <label className="vl-check">
          <input type="checkbox" checked={showGross} onChange={e => setShowGross(e.target.checked)} />
          <span>叠加毛盈亏</span>
        </label>

        <span className="grow" />
        {switching || loading ? (
          <span className="muted"><LoaderCircle size={13} className="spin" aria-hidden="true" /> {switching ? '切换中…' : '读取中…'}</span>
        ) : statusText ? (
          <span className="muted">{statusText}</span>
        ) : null}
      </div>

      {isLegacy ? (
        <p className="vl-note">当前服务版本不支持历史盈利曲线查询，仅基于内存最近 {liveData.trades.length} 笔成交绘制。</p>
      ) : null}
      {profitFailure ? (
        <div className="vl-actions vl-pause"><Callout tone="warning" role="status">读取盈利曲线失败：{profitFailure}</Callout></div>
      ) : null}
      {summary?.truncated ? (
        <p className="vl-note">所选窗口共 {view!.tradesTotal.toLocaleString()} 笔，超出单次扫描上限，曲线与汇总按最新 {summary.trades.toLocaleString()} 笔统计。</p>
      ) : null}

      {summary ? (
        <div className="vl-metrics inset" aria-label="盈利曲线区间指标">
          <Metric
            label="区间净盈亏（含返佣）"
            value={summary.trades > 0 ? signedUsd(summary.netUsd) : '—'}
            tone={summary.trades > 0 ? tone(summary.netUsd) : ''}
            foot={summary.trades > 0
              ? (summary.rebateUsd > 0
                ? `返前 ${signedUsd(summary.netBeforeRebateUsd)} · 预期返 +${usd(summary.rebateUsd, 2)} · 毛 ${signedUsd(summary.grossUsd)}`
                : `毛盈亏 ${signedUsd(summary.grossUsd)} · 净费 ${usd(summary.feesUsd, 2)}`)
              : '所选窗口暂无平仓成交'}
          />
          <Metric
            label="区间最大回撤"
            value={summary.trades > 0 ? usd(summary.maxDrawdownUsd, 2) : '—'}
            tone={summary.maxDrawdownUsd > 0 ? 'down' : ''}
            foot={summary.trades > 0
              ? `返前最大回撤 ${usd(summary.maxDrawdownBeforeRebateUsd, 2)} · 持有中位 ${holdText(summary.medianHoldMs)}`
              : '自窗口峰值起算'}
          />
          <Metric
            label="胜率与盈亏比"
            value={summary.winRate === null ? '—' : `${(summary.winRate * 100).toFixed(1)}% · ${summary.trades} 笔`}
            foot={summary.trades > 0
              ? `盈亏比 ${pfText} · 均笔 ${signedUsd(summary.avgNetUsd, 2)}（${bps(summary.avgNetBps)} bps）`
              : '盈亏比 = 总盈利 / 总亏损'}
          />
          <Metric
            label={showTop5 ? '去 Top5 净盈亏' : '单笔最佳盈亏'}
            value={summary.trades > 0 ? signedUsd(showTop5 ? summary.withoutTop5Usd : summary.bestTradeUsd) : '—'}
            tone={summary.trades > 0 ? tone(showTop5 ? summary.withoutTop5Usd : summary.bestTradeUsd) : ''}
            foot={summary.trades > 0
              ? `最好 ${signedUsd(summary.bestTradeUsd)} · 最差 ${signedUsd(summary.worstTradeUsd)} · 实扣费 ${usd(summary.grossFeesUsd, 2)}`
              : '成交 ≥ 6 笔后展示去 Top5 稳健性'}
          />
        </div>
      ) : null}

      {plot && summary ? (
        <>
          <div className="vl-scalp-profit-main">
            <SvgPlot
              rows={plot.rows}
              xDomain={plot.xDomain}
              yDomain={plot.yDomain}
              yTicks={plot.yTicks}
              yTick={val => signedUsd(Math.abs(val) < plot.yStep / 1e6 ? 0 : val, yDigits)}
              xTick={xTick}
              layers={mainLayers}
              defs={netFillDef}
              references={[{ y: 0, color: 'var(--surface-6)', dash: '4 3' }]}
              margin={PROFIT_MARGIN}
              height={240}
              hover={hover}
              label={`剥头皮${shownRangeLabel}累计盈利曲线`}
              tooltip={raw => {
                const row = raw as ScalpProfitPlotRow;
                if (row.isAnchor) {
                  return (
                    <div className="vl-tip">
                      <b>区间起点（{stampText(row.time)}）</b>
                      <span>含返佣净盈亏</span><span>$0.00</span>
                      <span>返佣前净盈亏</span><span>$0.00</span>
                    </div>
                  );
                }
                return (
                  <div className="vl-tip">
                    <b>{stampMsText(row.time)}</b>
                    {row.isCompressedStep ? (
                      <>
                        <span>压缩节点</span>
                        <span>截至第 {row.cumTrades} 笔（较上点 {row.stepTrades} 笔 {signedUsd(row.stepDeltaNetUsd)}）</span>
                      </>
                    ) : row.count > 1 ? (
                      <>
                        <span>同刻成交</span>
                        <span>{row.count} 笔合计 {signedUsd(row.deltaNetUsd)}</span>
                      </>
                    ) : (
                      <>
                        <span>配对 · 方向</span>
                        <span>{row.pairKey ?? '—'} · {row.side === 'buy' ? '做多' : '做空'}{row.estimated ? ' · 估价' : ''}</span>
                        <span>平仓 · 单笔</span>
                        <span>{scalpReasonLabel(row.reason ?? '')} · {signedUsd(row.deltaNetUsd)}（{bps(row.netBps)} bps）</span>
                      </>
                    )}
                    <span>累计净盈亏（含返）</span><span>{signedUsd(row.cumNetUsd)}</span>
                    <span>累计返前净盈亏</span><span>{signedUsd(row.cumNetBeforeRebateUsd)}</span>
                    <span>累计预期返佣</span><span>+{usd(row.cumRebateUsd, 2)}</span>
                    <span>累计毛盈亏</span><span>{signedUsd(row.cumGrossUsd)}</span>
                    <span>当前回撤（含返 / 返前）</span><span>{signedUsd(row.drawdownNetUsd)} / {signedUsd(row.drawdownBeforeRebateUsd)}</span>
                    <span>累计笔数</span><span>第 {row.cumTrades} 笔</span>
                  </div>
                );
              }}
            />
          </div>

          <div className="vl-scalp-profit-dd-head">
            <span>水中回撤（自窗口峰值，含返佣主口径）</span>
            <span className="muted">最大回撤 {usd(summary.maxDrawdownUsd, 2)}（返前 {usd(summary.maxDrawdownBeforeRebateUsd, 2)}）</span>
          </div>
          <div className="vl-scalp-profit-dd">
            <SvgPlot
              rows={plot.rows}
              xDomain={plot.xDomain}
              yDomain={plot.ddDomain}
              yTicks={plot.ddTicks}
              yTick={val => signedUsd(Math.abs(val) < plot.ddStep / 1e6 ? 0 : val, ddDigits)}
              xTick={xTick}
              layers={DD_LAYERS}
              references={[{ y: 0, color: 'var(--surface-6)' }]}
              margin={DD_MARGIN}
              height={110}
              hover={hover}
              label={`剥头皮${shownRangeLabel}水中回撤曲线`}
              tooltip={raw => {
                const row = raw as ScalpProfitPlotRow;
                return (
                  <div className="vl-tip">
                    <b>{row.isAnchor ? `区间起点（${stampText(row.time)}）` : stampMsText(row.time)}</b>
                    <span>含返佣回撤</span><span>{signedUsd(row.drawdownNetUsd)}</span>
                    <span>返佣前回撤</span><span>{signedUsd(row.drawdownBeforeRebateUsd)}</span>
                    <span>累计笔数</span><span>{row.isAnchor ? '0 笔' : `第 ${row.cumTrades} 笔`}</span>
                  </div>
                );
              }}
            />
          </div>

          <div className="vl-legend">
            <span><i className="scalp-net" />含返佣净盈亏</span>
            <span><i className="scalp-before" />返佣前现金净盈亏</span>
            {showGross ? <span><i className="scalp-gross" />毛盈亏</span> : null}
            <span><i className="scalp-dd" />水中回撤（含返）</span>
            <span><i className="scalp-dd-before" />回撤（返前）</span>
            <span>窗口起点归零 · 仅计已平仓剥头皮成交</span>
          </div>
        </>
      ) : (
        <TableEmpty>
          {loading
            ? `正在加载${rangeLabel}盈利曲线…`
            : switching
              ? `正在切换至${selectedSymbol ? `${selectedSymbol} ` : ''}${rangeLabel}盈利曲线…`
              : profitFailure
                ? '盈利曲线读取失败，稍后自动重试'
                : `${view?.symbol ? `${view.symbol} ` : ''}${shownRangeLabel}内暂无已平仓的剥头皮成交记录`}
        </TableEmpty>
      )}
    </section>
  );
}
