// 区域三：单币三联同步时间轴叠图（价格 + 按币 OI + 资金费率 + 大额充所锚点）。
import { useListFilters } from '../shared/use-list-filters.ts';
import { useMemo } from 'react';
import {
  DETAIL_TIME_RANGES,
  type DetailTimeRange,
  type PerpHistoryInterval,
  type TokenRegimeDetailView,
} from '../../../src/token-regime/types.ts';

/** 后台实际落盘采集的衍生品历史粒度（1h / 4h）。 */
const COLLECTED_HISTORY_INTERVALS: readonly PerpHistoryInterval[] = ['1h', '4h'];
import { createHoverStore, SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import {
  buildTokenRegimeOverlayData,
  chartXTickForRange,
  fmtCompactCoins,
  fmtDateTime,
  fmtPrice,
  REGIME_PHASE_META,
} from './token-regime-form.ts';
import { PLOT_MARGIN, VENUE_COLORS } from './shared.ts';

interface Props {
  detail: TokenRegimeDetailView;
  detailRange: DetailTimeRange;
  detailInterval: PerpHistoryInterval;
  onChangeRange: (range: DetailTimeRange) => void;
  onChangeInterval: (interval: PerpHistoryInterval) => void;
}

export function TokenRegimeTriplePlot({
  detail,
  detailRange,
  detailInterval,
  onChangeRange,
  onChangeInterval,
}: Props) {
  const [{ oiMode, overlayNormOi }, changePlot] = useListFilters('tokenRegime.plot', {
    oiMode: ['same_set', 'per_venue'], overlayNormOi: true,
  });
  const hoverStore = useMemo(() => createHoverStore(), []);

  const overlay = useMemo(
    () => buildTokenRegimeOverlayData(detail, oiMode),
    [detail, oiMode],
  );
  const xTick = useMemo(() => chartXTickForRange(detailRange), [detailRange]);

  const priceLayers = useMemo<readonly PlotLayer[]>(() => {
    const list: PlotLayer[] = [
      { kind: 'line', key: 'price', color: 'var(--accent)', width: 2.2, active: true },
    ];
    if (overlayNormOi) {
      list.push({ kind: 'line', key: 'oiNormOnPrice', color: 'var(--warning)', width: 1.5, dash: '4 3', opacity: 0.85, active: false });
    }
    return list;
  }, [overlayNormOi]);

  const oiLayers = useMemo<readonly PlotLayer[]>(() => {
    if (!overlay || oiMode === 'same_set') {
      return [
        { kind: 'area', key: 'oiSameSet', lower: overlay?.oiDomain[0] ?? 0, fill: 'var(--emerald)', opacity: 0.12 },
        { kind: 'line', key: 'oiSameSet', color: 'var(--emerald)', width: 2, active: true },
      ];
    }
    return overlay.oiVenueKeys.map((venue, idx) => ({
      kind: 'line' as const,
      key: `oi_${venue}`,
      color: VENUE_COLORS[idx % VENUE_COLORS.length]!,
      width: 1.8,
      active: true,
    }));
  }, [overlay, oiMode]);

  const fundingLayers = useMemo<readonly PlotLayer[]>(() => {
    if (!overlay || overlay.fundingVenueKeys.length <= 1) {
      return [{ kind: 'line', key: 'funding8hPct', color: 'var(--chart-5)', width: 2, active: true }];
    }
    return overlay.fundingVenueKeys.map((venue, idx) => ({
      kind: 'line' as const,
      key: `fr_${venue}`,
      color: VENUE_COLORS[idx % VENUE_COLORS.length]!,
      width: 1.6,
      active: true,
    }));
  }, [overlay]);

  const fundingRefs = useMemo(() => [{ y: 0, color: 'var(--text-tertiary)', dash: '4 4' }], []);

  return (
    <div className="panel token-regime-panel">
      <div className="token-regime-chart-head">
        <div>
          <h3>三联同步时间轴叠图（价格 + 按币 OI + 资金费率 + 大额充所锚点）</h3>
          <p className="token-regime-meta">移动鼠标或使用键盘方向键，三层图表同步联动高亮同一时刻</p>
        </div>
        <div className="token-regime-chart-controls">
          <div className="token-regime-seg" role="group" aria-label="时间范围">
            {DETAIL_TIME_RANGES.map(r => (
              <button
                key={r}
                type="button"
                className={`token-regime-seg-btn ${detailRange === r ? 'active' : ''}`}
                aria-pressed={detailRange === r}
                onClick={() => onChangeRange(r)}
              >
                {r}
              </button>
            ))}
          </div>
          <div className="token-regime-seg" role="group" aria-label="采样粒度">
            {COLLECTED_HISTORY_INTERVALS.map(iv => (
              <button
                key={iv}
                type="button"
                className={`token-regime-seg-btn ${detailInterval === iv ? 'active' : ''}`}
                aria-pressed={detailInterval === iv}
                onClick={() => onChangeInterval(iv)}
              >
                {iv}
              </button>
            ))}
          </div>
          <div className="token-regime-seg" role="group" aria-label="OI 显示模式">
            <button
              type="button"
              className={`token-regime-seg-btn ${oiMode === 'same_set' ? 'active' : ''}`}
              aria-pressed={oiMode === 'same_set'}
              onClick={() => changePlot({ oiMode: 'same_set' })}
            >
              同集合合计
            </button>
            <button
              type="button"
              className={`token-regime-seg-btn ${oiMode === 'per_venue' ? 'active' : ''}`}
              aria-pressed={oiMode === 'per_venue'}
              onClick={() => changePlot({ oiMode: 'per_venue' })}
            >
              分所对比
            </button>
          </div>
          <label className="token-regime-check">
            <input type="checkbox" checked={overlayNormOi} onChange={e => changePlot({ overlayNormOi: e.target.checked })} />
            <span>主图叠 OI 归一化</span>
          </label>
        </div>
      </div>

      {overlay ? (
        <div className="token-regime-plots">
          {/* 上层主图：价格 + 阶段底色带 + 大额充所锚点 */}
          <div className="token-regime-plot-wrap">
            <div className="token-regime-plot-caption">
              <span>上层主图 · 价格（USD）+ 阶段背景色带 + 链上大额充所/提币</span>
              <span className="token-regime-meta">
                红▼ 充所 / 绿▲ 提币（从最近 150 笔中剔除内部归集，图内最多 40 个锚点）
              </span>
            </div>
            <div className="token-regime-chart-box token-regime-chart-lg">
              <SvgPlot
                rows={overlay.rows}
                xDomain={overlay.xDomain}
                yDomain={overlay.priceDomain}
                yTicks={overlay.priceTicks}
                yTick={v => fmtPrice(v)}
                xTick={xTick}
                layers={priceLayers}
                margin={PLOT_MARGIN}
                label={`${detail.token.symbol} 价格与阶段叠图`}
                height={220}
                hover={hoverStore}
                underlay={(scales, rect) => (
                  <g>
                    {overlay.regimeBands.map((band, idx) => {
                      const x1 = scales.x(band.from);
                      const x2 = scales.x(band.to);
                      return (
                        <rect
                          key={idx}
                          x={Math.min(x1, x2)}
                          y={rect.y}
                          width={Math.max(1, Math.abs(x2 - x1))}
                          height={rect.height}
                          fill={band.fill}
                        />
                      );
                    })}
                  </g>
                )}
                overlay={scales => (
                  <g>
                    {overlay.transferMarkers.map((m, idx) => {
                      const cx = scales.x(m.time);
                      const cy = m.flowType === 'cex_inflow' ? 22 : 178;
                      const color = m.flowType === 'cex_inflow'
                        ? (m.isMmOrTreasury ? 'var(--error)' : 'var(--warning)')
                        : 'var(--emerald)';
                      return (
                        <g key={`${m.txHash}-${idx}`}>
                          <line x1={cx} x2={cx} y1={14} y2={192} stroke={color} strokeOpacity={0.35} strokeDasharray="2 3" />
                          <circle cx={cx} cy={cy} r={m.isMmOrTreasury ? 5 : 3.5} fill={color} />
                        </g>
                      );
                    })}
                  </g>
                )}
                tooltip={rawRow => {
                  const row = rawRow as typeof overlay.rows[number];
                  return (
                    <div className="token-regime-tip">
                      <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                      <div className="token-regime-tip-row"><span>价格</span><strong className="mono">{fmtPrice(row.price)}</strong></div>
                      <div className="token-regime-tip-row"><span>按币 OI</span><strong className="mono">{fmtCompactCoins(row.oiSameSet)}</strong></div>
                      <div className="token-regime-tip-row"><span>8h 费率</span><strong className="mono">{row.funding8hPct !== null ? `${row.funding8hPct.toFixed(3)}%` : '—'}</strong></div>
                      {row.regime ? <div className="token-regime-tip-row"><span>阶段</span><strong>{REGIME_PHASE_META[row.regime].shortLabel}</strong></div> : null}
                    </div>
                  );
                }}
              />
            </div>
          </div>

          {/* 中层副图：按币计 OI 曲线 */}
          <div className="token-regime-plot-wrap">
            <div className="token-regime-plot-caption">
              <span>
                中层副图 · 按币计 OI（{oiMode === 'same_set' ? `同集合：${detail.token.oiSharedVenues.join('+') || '默认'}` : overlay.oiVenueKeys.join(' / ')}）
              </span>
              {detail.effectiveInterval && detail.effectiveInterval !== detail.interval ? (
                <span className="token-regime-meta">
                  当前暂缺 {detail.interval} 细粒度桶，已自动以 {detail.effectiveInterval} 主粒度回落展示
                </span>
              ) : null}
            </div>
            <div className="token-regime-chart-box token-regime-chart-sm">
              <SvgPlot
                rows={overlay.rows}
                xDomain={overlay.xDomain}
                yDomain={overlay.oiDomain}
                yTicks={overlay.oiTicks}
                yTick={v => fmtCompactCoins(v)}
                xTick={xTick}
                layers={oiLayers}
                margin={PLOT_MARGIN}
                label={`${detail.token.symbol} 按币计 OI 走势`}
                height={150}
                hover={hoverStore}
                overlay={scales => (
                  <g>
                    {overlay.transferMarkers.filter(m => m.flowType === 'cex_inflow').map((m, idx) => (
                      <line key={idx} x1={scales.x(m.time)} x2={scales.x(m.time)} y1={12} y2={122} stroke="var(--error)" strokeOpacity={0.3} strokeDasharray="2 3" />
                    ))}
                  </g>
                )}
                tooltip={rawRow => {
                  const row = rawRow as typeof overlay.rows[number];
                  return (
                    <div className="token-regime-tip">
                      <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                      <div className="token-regime-tip-row"><span>同集合 OI</span><strong className="mono">{fmtCompactCoins(row.oiSameSet)}</strong></div>
                      {oiMode === 'per_venue'
                        ? overlay.oiVenueKeys.map(v => (
                          <div key={v} className="token-regime-tip-row">
                            <span>{v}</span>
                            <strong className="mono">{fmtCompactCoins(typeof row[`oi_${v}`] === 'number' ? (row[`oi_${v}`] as number) : null)}</strong>
                          </div>
                        ))
                        : null}
                    </div>
                  );
                }}
              />
            </div>
          </div>

          {/* 下层副图：资金费率曲线 */}
          <div className="token-regime-plot-wrap">
            <div className="token-regime-plot-caption">
              <span>下层副图 · 8h 折算资金费率（%，0% 虚线参考）</span>
            </div>
            <div className="token-regime-chart-box token-regime-chart-sm">
              <SvgPlot
                rows={overlay.rows}
                xDomain={overlay.xDomain}
                yDomain={overlay.fundingDomain}
                yTicks={overlay.fundingTicks}
                yTick={v => `${v.toFixed(3)}%`}
                xTick={xTick}
                layers={fundingLayers}
                references={fundingRefs}
                margin={PLOT_MARGIN}
                label={`${detail.token.symbol} 8h 资金费率走势`}
                height={150}
                hover={hoverStore}
                overlay={scales => (
                  <g>
                    {overlay.transferMarkers.filter(m => m.flowType === 'cex_inflow').map((m, idx) => (
                      <line key={idx} x1={scales.x(m.time)} x2={scales.x(m.time)} y1={12} y2={122} stroke="var(--error)" strokeOpacity={0.3} strokeDasharray="2 3" />
                    ))}
                  </g>
                )}
                tooltip={rawRow => {
                  const row = rawRow as typeof overlay.rows[number];
                  return (
                    <div className="token-regime-tip">
                      <div className="token-regime-tip-time">{fmtDateTime(row.time)}</div>
                      <div className="token-regime-tip-row"><span>8h 费率</span><strong className="mono">{row.funding8hPct !== null ? `${row.funding8hPct.toFixed(3)}%` : '—'}</strong></div>
                    </div>
                  );
                }}
              />
            </div>
          </div>
        </div>
      ) : (
        <p className="token-regime-meta">暂无足够历史序列绘制三联叠图，待衍生品历史采样完成后自动呈现。</p>
      )}
    </div>
  );
}
