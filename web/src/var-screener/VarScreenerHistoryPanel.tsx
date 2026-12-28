import { useListFilters } from '../shared/use-list-filters.ts';
import { useEffect, useMemo, useState } from 'react';
import type { VarScreenerItem } from '../../../src/var-screener/model.ts';
import { ApiError, api } from '../api.ts';
import { clock } from '../labels.ts';
import { varScreenerNativeHref } from '../native-spread/native-spread-form.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import {
  FUNDING_HISTORY_WINDOWS,
  VAR_SCREENER_HISTORY_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
  buildVarFundingPlotSeries,
  computeBestFundingGap,
  formatBps,
  formatFunding,
  formatFundingGap,
  formatIntervalRate,
  formatPayback,
  fundingGapDirectionText,
  parseVarFundingHistory,
  resolveHistoryPanelState,
  stabilityGradeLabel,
  venueLabel,
  windowToHours,
  type ExternalVenueFunding,
  type FundingHistoryPoint,
  type FundingHistoryWindow,
  type PairFundingStability,
  type PairPayback,
  type VarHistoryPlotRow as HistoryPlotRow,
  type VarScreenerFilters,
  type VarScreenerHistoryView,
} from './var-screener.ts';

const PLOT_MARGIN = { top: 10, right: 54, bottom: 28 };
const PLOT_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'varPct', color: 'var(--info)', width: 1.5, dash: '4 3', opacity: 0.9, active: true },
  { kind: 'line', key: 'extPct', color: 'var(--emerald)', width: 1.5, opacity: 0.9, active: true },
  { kind: 'line', key: 'diffPct', color: 'var(--accent)', width: 2.2, active: true },
];
const ZERO_REF = [{ y: 0, color: 'var(--border)', dash: '4 4' }] as const;

export { buildVarFundingPlotSeries };

export function formatVarHistoryAxisTime(time: number, hours: number): string {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours <= 24) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:00`;
}

export function formatVarHistoryTooltipTime(time: number): string {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function VarPairFundingHistoryChart({
  symbol,
  venue,
  pageWindow,
  fallbackStability,
  statsUnsupported,
  diffSign = 1,
  diffLegendLabel,
  onExpired,
}: {
  symbol: string;
  venue: string;
  pageWindow: FundingHistoryWindow;
  fallbackStability: PairFundingStability | null;
  statsUnsupported: boolean;
  /** 1 表示外所 − Var（多Var/空外所为正）；-1 表示 Var − 外所（空Var/多外所为正）。 */
  diffSign?: 1 | -1;
  diffLegendLabel?: string;
  onExpired?: () => void;
}) {
  const [saved, changeWindow] = useListFilters('varScreener.history', {
    parent: [null, ...FUNDING_HISTORY_WINDOWS], window: [null, ...FUNDING_HISTORY_WINDOWS],
  });
  const chartWindow = saved.parent === pageWindow && saved.window ? saved.window : pageWindow;
  const [history, setHistory] = useState<VarScreenerHistoryView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const hours = windowToHours(chartWindow);

  useEffect(() => {
    if (statsUnsupported) {
      setHistory(null);
      setLoading(false);
      setError('当前行情服务版本暂不支持历史资金费');
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setHistory(null);
    setLoading(true);
    setError(null);
    const path = `${VAR_SCREENER_HISTORY_PATH}?symbol=${encodeURIComponent(symbol)}&venue=${encodeURIComponent(venue)}&hours=${hours}`;
    api(path, { signal: controller.signal, timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS })
      .then(raw => {
        if (cancelled) return;
        setHistory(parseVarFundingHistory(raw));
        setLoading(false);
      })
      .catch(caught => {
        if (cancelled || controller.signal.aborted) return;
        if (caught instanceof ApiError && caught.status === 401 && onExpired) {
          onExpired();
          return;
        }
        const msg = caught instanceof ApiError && caught.status === 501
          ? '当前行情服务版本暂不支持历史资金费'
          : caught instanceof Error ? caught.message : '读取历史资金费失败';
        setError(msg);
        setHistory(null);
        setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [symbol, venue, hours, statsUnsupported, reloadTick, onExpired]);

  const { matchedHistory, detailStats, selectedStats } = resolveHistoryPanelState({
    history,
    symbol,
    selectedVenue: venue,
    hours,
    chartWindow,
    pageWindow,
    loading,
    fallbackStability,
  });
  const plot = useMemo(() => (matchedHistory ? buildVarFundingPlotSeries(matchedHistory.points, diffSign) : null), [matchedHistory, diffSign]);
  const legendLabel = diffLegendLabel ?? (diffSign === 1 ? '净费差（外所 − Var）' : '净费差（Var − 外所）');

  return (
    <div className="var-hist-panel" data-var-history-panel={`${symbol}:${venue}`}>
      <div className="var-hist-head">
        <div className="var-hist-title">
          <strong>历史资金费走势 · Var vs {venueLabel(venue)}（{symbol}）</strong>
          <div className="var-hist-legend">
            <span className="var-hist-legend-item"><i className="var-hist-dot diff" />{legendLabel}</span>
            <span className="var-hist-legend-item"><i className="var-hist-dot var" />Var 年化</span>
            <span className="var-hist-legend-item"><i className="var-hist-dot ext" />{venueLabel(venue)} 年化</span>
          </div>
        </div>
        <div className="var-hist-controls">
          <div className="var-screener-seg" role="group" aria-label="历史曲线窗口">
            {FUNDING_HISTORY_WINDOWS.map(w => (
              <button
                key={w}
                type="button"
                className={chartWindow === w ? 'active' : ''}
                aria-pressed={chartWindow === w}
                onClick={() => changeWindow({ parent: pageWindow, window: w })}
              >
                {w}
              </button>
            ))}
          </div>
          <button type="button" className="var-ext-toggle" onClick={() => setReloadTick(n => n + 1)}>
            刷新曲线
          </button>
        </div>
      </div>

      {selectedStats ? (
        <div className="var-hist-summary">
          <span>状态：<strong className={`var-stab-text ${selectedStats.grade}`}>{stabilityGradeLabel(selectedStats.grade)}</strong></span>
          <span>带符号均差：<strong>{formatFunding(selectedStats.meanDiff * diffSign)}</strong></span>
          <span>中位费差：<strong>{formatFunding(selectedStats.medianDiff * diffSign)}</strong></span>
          <span>同向占比：<strong>{selectedStats.sameDirPct !== null ? `${selectedStats.sameDirPct.toFixed(1)}%` : '—'}</strong></span>
          <span>翻转次数：<strong>{selectedStats.flips}</strong></span>
          <span>标准差：<strong>{selectedStats.stdDiff !== null ? `${(selectedStats.stdDiff * 100).toFixed(1)}%` : '—'}</strong></span>
          {detailStats ? <>
            <span>IQR：<strong>{detailStats.iqrDiff !== null ? `${(detailStats.iqrDiff * 100).toFixed(1)}%` : '—'}</strong></span>
            <span>区间：<strong>{formatFunding(Math.min(detailStats.minDiff * diffSign, detailStats.maxDiff * diffSign))} ~ {formatFunding(Math.max(detailStats.minDiff * diffSign, detailStats.maxDiff * diffSign))}</strong></span>
          </> : null}
          <span>覆盖：<strong>{selectedStats.samples} 桶 / {selectedStats.spanHours.toFixed(1)}h</strong></span>
        </div>
      ) : null}

      {loading && !plot ? (
        <p className="var-hist-empty">正在读取 {symbol} / {venueLabel(venue)} 历史资金费…</p>
      ) : error ? (
        <p className="var-hist-empty err">{error}</p>
      ) : !plot ? (
        <p className="var-hist-empty">
          最近 {chartWindow} 暂无 {symbol} 对 {venueLabel(venue)} 的历史采样桶（每 15 分钟落库一桶）。
        </p>
      ) : (
        <div className="var-hist-chart">
          <SvgPlot
            rows={plot.rows}
            hoverRows={plot.hoverRows}
            xDomain={plot.xDomain}
            yDomain={plot.yDomain}
            yTicks={plot.yTicks}
            yTick={v => `${v >= 0 ? '+' : ''}${v.toFixed(0)}%`}
            xTick={t => formatVarHistoryAxisTime(t, hours)}
            layers={PLOT_LAYERS}
            references={ZERO_REF}
            margin={PLOT_MARGIN}
            height={200}
            label={`${symbol} Var 与 ${venueLabel(venue)} 历史年化资金费率与净费差`}
            tooltip={row => {
              const r = row as HistoryPlotRow;
              const p = r.point;
              if (!p) return null;
              const signedDiff = p.diffAnn * diffSign;
              const dir = Math.abs(p.diffAnn) < 1e-4 ? '基本持平' : p.diffAnn > 0 ? `多Var/空${venueLabel(venue)}` : `空Var/多${venueLabel(venue)}`;
              return <div className="var-hist-tip">
                <strong>{formatVarHistoryTooltipTime(p.at)}</strong>
                <span>净费差：{formatFunding(signedDiff)}（{dir}）</span>
                <span>Var：{formatFunding(p.varAnn)} · {venueLabel(venue)}：{formatFunding(p.extAnn)}</span>
                <span>Var 1k点差：{formatBps(p.varSpread1kBps)} · 外所点差：{formatBps(p.extSpreadBps)}</span>
              </div>;
            }}
          />
        </div>
      )}
    </div>
  );
}

export function VarScreenerHistoryPanel({
  item,
  visibleExternalFunding,
  filters,
  stabilityByVenue,
  paybackByVenue,
  defaultVenue,
  hasNativeSpread,
  statsUnsupported,
  onExpired,
}: {
  item: VarScreenerItem;
  visibleExternalFunding: readonly ExternalVenueFunding[];
  filters: VarScreenerFilters;
  stabilityByVenue: Readonly<Record<string, PairFundingStability>>;
  paybackByVenue: Readonly<Record<string, PairPayback>>;
  defaultVenue: string | null;
  hasNativeSpread: boolean;
  statsUnsupported: boolean;
  onExpired?: () => void;
}) {
  const [{ venue }, changeVenue] = useListFilters('varScreener.historyVenue', { venue: '' });
  const selectedVenue = visibleExternalFunding.find(item => item.venue === venue)?.venue
    ?? visibleExternalFunding.find(item => item.venue === defaultVenue)?.venue
    ?? visibleExternalFunding[0]?.venue ?? null;

  return <div className="var-ext-detail-wrap">
    <div className="var-ext-detail-grid">
      {visibleExternalFunding.map(ext => {
        const pairGap = computeBestFundingGap(item.fundingAnnualized, [ext]);
        const extHref = hasNativeSpread ? varScreenerNativeHref(item, ext.venue) : null;
        const st = stabilityByVenue[ext.venue] ?? null;
        const pb = paybackByVenue[ext.venue] ?? null;
        const flipped = Boolean(
          st && st.sufficient && st.dominantDir !== 'flat'
          && pairGap && pairGap.direction !== 'flat'
          && pairGap.direction !== st.dominantDir,
        );
        const active = selectedVenue === ext.venue;
        return (
          <div key={ext.venue} className={`var-ext-detail-card${active ? ' active' : ''}`} data-ext-venue-card={ext.venue}>
            <div className="var-ext-detail-top">
              <strong>{venueLabel(ext.venue)}</strong>
              <code>{ext.symbol}</code>
              <div className="var-ext-detail-actions">
                <button
                  type="button"
                  className={`var-ext-curve-btn${active ? ' active' : ''}`}
                  onClick={() => changeVenue({ venue: ext.venue })}
                >
                  {active ? '查看中' : '历史曲线'}
                </button>
                {extHref ? <a className="var-native-jump" href={extHref}>去原生跨所</a> : null}
              </div>
            </div>
            <div className="var-ext-detail-mid">
              <span className={ext.annualized > 0 ? 'ok' : ext.annualized < 0 ? 'err' : ''}>
                年化 {formatFunding(ext.annualized)}
              </span>
              <span className="muted">{formatIntervalRate(ext.rate, ext.intervalHours)}</span>
            </div>
            <div className="var-ext-detail-bot">
              <span>
                {pairGap
                  ? `相对 Var ${fundingGapDirectionText(pairGap.direction, ext.venue, false)} · 差 ${formatFundingGap(pairGap.absGapAnnualized)}`
                  : 'Var 费率缺失'}
              </span>
              <span className="muted">下次结算 {ext.nextAt !== null ? clock(ext.nextAt) : '—'}</span>
            </div>
            <div className="var-ext-detail-metrics">
              <span>
                外所点差 {ext.spreadBps !== null && ext.spreadBps !== undefined ? formatBps(ext.spreadBps) : '待补'}
                {' · '}吃单费 {ext.takerFeeBps !== null && ext.takerFeeBps !== undefined ? `${ext.takerFeeBps} bp` : '待核'}
              </span>
              <span>
                回本 <strong>{formatPayback(pb, filters.paybackBasis)}</strong>
                {pb ? `（总成本 ${formatBps(pb.totalCostBps)}${pb.missingNote ? ` · ${pb.missingNote}` : ''}）` : ''}
              </span>
            </div>
            <div className="var-ext-detail-stab">
              {st ? <>
                <span className={`var-stab-badge ${st.grade}`}>{stabilityGradeLabel(st.grade)}</span>
                {flipped ? <span className="var-stab-badge flipped">已反转</span> : null}
                <span className="muted">
                  {st.sufficient
                    ? `均差 ${formatFunding(st.meanDiff)} · 同向 ${st.sameDirPct !== null ? `${st.sameDirPct.toFixed(0)}%` : '—'} · 翻 ${st.flips}次`
                    : `${st.samples} 点 / ${st.spanHours.toFixed(1)}h`}
                </span>
              </> : <span className="muted">暂无历史资金费样本</span>}
            </div>
          </div>
        );
      })}
    </div>

    {selectedVenue ? (
      <VarPairFundingHistoryChart
        symbol={item.symbol}
        venue={selectedVenue}
        pageWindow={filters.historyWindow}
        fallbackStability={stabilityByVenue[selectedVenue] ?? null}
        statsUnsupported={statsUnsupported}
        onExpired={onExpired}
      />
    ) : null}
  </div>;
}
