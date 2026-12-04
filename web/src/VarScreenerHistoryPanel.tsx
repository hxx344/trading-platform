import { useEffect, useMemo, useState } from 'react';
import type { VarScreenerItem } from '../../src/var-screener/model.ts';
import { ApiError, api } from './api.ts';
import { clock } from './labels.ts';
import { varScreenerNativeHref } from './native-spread-form.ts';
import { SvgPlot, type PlotLayer } from './svg-plot.tsx';
import {
  FUNDING_HISTORY_WINDOWS,
  VAR_SCREENER_HISTORY_PATH,
  VAR_SCREENER_READ_TIMEOUT_MS,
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
  type VarScreenerFilters,
  type VarScreenerHistoryView,
} from './var-screener.ts';

const GAP_BREAK_MS = 30 * 60_000;
const PLOT_MARGIN = { top: 10, right: 54, bottom: 28 };
const PLOT_LAYERS: readonly PlotLayer[] = [
  { kind: 'line', key: 'varPct', color: 'var(--info)', width: 1.5, dash: '4 3', opacity: 0.9, active: true },
  { kind: 'line', key: 'extPct', color: 'var(--emerald)', width: 1.5, opacity: 0.9, active: true },
  { kind: 'line', key: 'diffPct', color: 'var(--accent)', width: 2.2, active: true },
];
const ZERO_REF = [{ y: 0, color: 'var(--border)', dash: '4 4' }] as const;

interface HistoryPlotRow {
  time: number;
  varPct: number | null;
  extPct: number | null;
  diffPct: number | null;
  point?: FundingHistoryPoint;
}

function buildPlotSeries(points: readonly FundingHistoryPoint[]): {
  rows: HistoryPlotRow[];
  hoverRows: HistoryPlotRow[];
  xDomain: [number, number];
  yDomain: [number, number];
  yTicks: number[];
} | null {
  if (points.length === 0) return null;
  const rows: HistoryPlotRow[] = [];
  const hoverRows: HistoryPlotRow[] = [];
  let minVal = 0;
  let maxVal = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    if (i > 0 && p.at - points[i - 1]!.at > GAP_BREAK_MS) {
      rows.push({ time: points[i - 1]!.at + 1, varPct: null, extPct: null, diffPct: null });
    }
    const varPct = p.varAnn * 100;
    const extPct = p.extAnn * 100;
    const diffPct = p.diffAnn * 100;
    minVal = Math.min(minVal, varPct, extPct, diffPct);
    maxVal = Math.max(maxVal, varPct, extPct, diffPct);
    const row: HistoryPlotRow = { time: p.at, varPct, extPct, diffPct, point: p };
    rows.push(row);
    hoverRows.push(row);
  }
  const span = Math.max(10, maxVal - minVal);
  const pad = span * 0.14;
  const yMin = minVal - pad;
  const yMax = maxVal + pad;
  const yTicks = Array.from({ length: 5 }, (_, idx) => yMin + ((yMax - yMin) * idx) / 4);
  const firstAt = points[0]!.at;
  const lastAt = points[points.length - 1]!.at;
  const xDomain: [number, number] = firstAt === lastAt ? [firstAt - 900_000, lastAt + 900_000] : [firstAt, lastAt];
  return { rows, hoverRows, xDomain, yDomain: [yMin, yMax], yTicks };
}

function formatAxisTime(time: number, hours: number): string {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours <= 24) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:00`;
}

function formatTooltipTime(time: number): string {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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
}: {
  item: VarScreenerItem;
  visibleExternalFunding: readonly ExternalVenueFunding[];
  filters: VarScreenerFilters;
  stabilityByVenue: Readonly<Record<string, PairFundingStability>>;
  paybackByVenue: Readonly<Record<string, PairPayback>>;
  defaultVenue: string | null;
  hasNativeSpread: boolean;
  statsUnsupported: boolean;
}) {
  const [selectedVenue, setSelectedVenue] = useState<string | null>(
    () => defaultVenue ?? visibleExternalFunding[0]?.venue ?? null,
  );
  const [chartWindow, setChartWindow] = useState<FundingHistoryWindow>(filters.historyWindow);
  const [history, setHistory] = useState<VarScreenerHistoryView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    setChartWindow(filters.historyWindow);
  }, [filters.historyWindow]);

  useEffect(() => {
    if (selectedVenue && visibleExternalFunding.some(e => e.venue === selectedVenue)) return;
    setSelectedVenue(defaultVenue ?? visibleExternalFunding[0]?.venue ?? null);
  }, [selectedVenue, defaultVenue, visibleExternalFunding]);

  const hours = windowToHours(chartWindow);

  useEffect(() => {
    if (!selectedVenue || statsUnsupported) {
      setHistory(null);
      setLoading(false);
      setError(statsUnsupported ? '当前行情服务版本暂不支持历史资金费' : null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    setHistory(null);
    setLoading(true);
    setError(null);
    const path = `${VAR_SCREENER_HISTORY_PATH}?symbol=${encodeURIComponent(item.symbol)}&venue=${encodeURIComponent(selectedVenue)}&hours=${hours}`;
    api(path, { signal: controller.signal, timeoutMs: VAR_SCREENER_READ_TIMEOUT_MS })
      .then(raw => {
        if (cancelled) return;
        setHistory(parseVarFundingHistory(raw));
        setLoading(false);
      })
      .catch(caught => {
        if (cancelled || controller.signal.aborted) return;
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
  }, [item.symbol, selectedVenue, hours, statsUnsupported, reloadTick]);

  const { matchedHistory, detailStats, selectedStats } = resolveHistoryPanelState({
    history,
    symbol: item.symbol,
    selectedVenue,
    hours,
    chartWindow,
    pageWindow: filters.historyWindow,
    loading,
    fallbackStability: selectedVenue ? (stabilityByVenue[selectedVenue] ?? null) : null,
  });
  const plot = useMemo(() => (matchedHistory ? buildPlotSeries(matchedHistory.points) : null), [matchedHistory]);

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
                  onClick={() => setSelectedVenue(ext.venue)}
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
      <div className="var-hist-panel" data-var-history-panel={`${item.symbol}:${selectedVenue}`}>
        <div className="var-hist-head">
          <div className="var-hist-title">
            <strong>历史资金费走势 · Var vs {venueLabel(selectedVenue)}（{item.symbol}）</strong>
            <div className="var-hist-legend">
              <span className="var-hist-legend-item"><i className="var-hist-dot diff" />净费差（外所 − Var）</span>
              <span className="var-hist-legend-item"><i className="var-hist-dot var" />Var 年化</span>
              <span className="var-hist-legend-item"><i className="var-hist-dot ext" />{venueLabel(selectedVenue)} 年化</span>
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
                  onClick={() => setChartWindow(w)}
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
            <span>带符号均差：<strong>{formatFunding(selectedStats.meanDiff)}</strong></span>
            <span>中位费差：<strong>{formatFunding(selectedStats.medianDiff)}</strong></span>
            <span>同向占比：<strong>{selectedStats.sameDirPct !== null ? `${selectedStats.sameDirPct.toFixed(1)}%` : '—'}</strong></span>
            <span>翻转次数：<strong>{selectedStats.flips}</strong></span>
            <span>标准差：<strong>{selectedStats.stdDiff !== null ? `${(selectedStats.stdDiff * 100).toFixed(1)}%` : '—'}</strong></span>
            {detailStats ? <>
              <span>IQR：<strong>{detailStats.iqrDiff !== null ? `${(detailStats.iqrDiff * 100).toFixed(1)}%` : '—'}</strong></span>
              <span>区间：<strong>{formatFunding(detailStats.minDiff)} ~ {formatFunding(detailStats.maxDiff)}</strong></span>
            </> : null}
            <span>覆盖：<strong>{selectedStats.samples} 桶 / {selectedStats.spanHours.toFixed(1)}h</strong></span>
          </div>
        ) : null}

        {loading && !plot ? (
          <p className="var-hist-empty">正在读取 {item.symbol} / {venueLabel(selectedVenue)} 历史资金费…</p>
        ) : error ? (
          <p className="var-hist-empty err">{error}</p>
        ) : !plot ? (
          <p className="var-hist-empty">
            最近 {chartWindow} 暂无 {item.symbol} 对 {venueLabel(selectedVenue)} 的历史采样桶（每 15 分钟落库一桶）。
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
              xTick={t => formatAxisTime(t, hours)}
              layers={PLOT_LAYERS}
              references={ZERO_REF}
              margin={PLOT_MARGIN}
              height={200}
              label={`${item.symbol} Var 与 ${venueLabel(selectedVenue)} 历史年化资金费率与净费差`}
              tooltip={row => {
                const r = row as HistoryPlotRow;
                const p = r.point;
                if (!p) return null;
                const dir = Math.abs(p.diffAnn) < 1e-4 ? '基本持平' : p.diffAnn > 0 ? `多Var/空${venueLabel(selectedVenue)}` : `空Var/多${venueLabel(selectedVenue)}`;
                return <div className="var-hist-tip">
                  <strong>{formatTooltipTime(p.at)}</strong>
                  <span>净费差：{formatFunding(p.diffAnn)}（{dir}）</span>
                  <span>Var：{formatFunding(p.varAnn)} · {venueLabel(selectedVenue)}：{formatFunding(p.extAnn)}</span>
                  <span>Var 1k点差：{formatBps(p.varSpread1kBps)} · 外所点差：{formatBps(p.extSpreadBps)}</span>
                </div>;
              }}
            />
          </div>
        )}
      </div>
    ) : null}
  </div>;
}
