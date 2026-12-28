// 自适应套利（#/varlighter/arb）每配对参数演化可视化示波器与回测轨迹组件：
// 严格遵守 CSP（零内联 style= / <style>）与全站 design tokens（tokens.css）。
import { useListFilters } from '../shared/use-list-filters.ts';
import { Activity, AlertTriangle, Crosshair, LoaderCircle, RefreshCw, Sparkles, Waves } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { api, ApiError } from '../api.ts';
import { Callout, TableEmpty } from '../StateViews.tsx';
import { SvgPlot, createHoverStore, type HoverStore, type PlotLayer } from '../svg-plot.tsx';
import type { ArbConfig } from '../../../src/varlighter/arb-adaptive.ts';
import type { Regime } from '../../../src/varlighter/model.ts';
import type {
  ArbCandidateView, ArbConfigBounds, ArbHistoryPoint, ArbHistorySummary, ArbHistoryView, ArbSparkPoint,
} from '../../../src/varlighter/views.ts';
import { Badge } from './parts.tsx';
import {
  arbAxisBounds, arbFormulaSegments, arbGaugeArc, arbMiniSparkGeometry, arbRegimeBands,
  buildArbPlotSeries, resolveArbHudState, type ArbHudState, type ArbPlotRow,
} from './varlighter-arb-viz.ts';
import { REGIME_LABELS, VARLIGHTER_BASE, bps, plain, signedUsd, usd, venueShort } from './varlighter-form.ts';
import { arbMinOrderFloorUsd } from './varlighter-arb-form.ts';

const HOURS_OPTIONS = [
  { value: 6, label: '6 小时' },
  { value: 24, label: '24 小时' },
  { value: 72, label: '72 小时' },
  { value: 168, label: '7 天' },
] as const;

const CHART_MARGIN = { top: 12, right: 54, bottom: 26 };

const formatAxisTime = (spanMs: number) => (time: number): string => {
  const d = new Date(time);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (spanMs <= 30 * 3_600_000) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
};

const formatStamp = (time: number): string => {
  const d = new Date(time);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${md} ${hm}`;
};

const REGIME_FILL: Record<Regime, { fill: string; opacity: number }> = {
  rth: { fill: 'var(--emerald)', opacity: 0.05 },
  ext: { fill: 'var(--accent)', opacity: 0.05 },
  overnight: { fill: 'var(--info)', opacity: 0.055 },
  weekend: { fill: 'var(--chart-5)', opacity: 0.055 },
  weekday: { fill: 'var(--emerald)', opacity: 0.045 },
  all: { fill: 'var(--surface-5)', opacity: 0.05 },
};

function regimeLabelOf(regime: Regime | null, names?: Record<Regime, string>): string {
  if (!regime) return '—';
  return names?.[regime] ?? REGIME_LABELS[regime] ?? regime;
}

function signedBps(val: number | null | undefined, digits = 1): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(digits)}`;
}

function formatStepText(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1_000)} 秒`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} 分`;
  return `${(ms / 3_600_000).toFixed(1)} 小时`;
}

function GlowFilter({ id, stdDeviation, box = [-50, -50, 4000, 1000] }: { id: string; stdDeviation: number; box?: readonly [number, number, number, number] }) {
  return (
    <filter id={id} filterUnits="userSpaceOnUse" x={box[0]} y={box[1]} width={box[2]} height={box[3]}>
      <feGaussianBlur stdDeviation={stdDeviation} result="b" />
      <feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge>
    </filter>
  );
}

function HatchPattern({ id }: { id: string }) {
  return (
    <pattern id={id} width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(35)">
      <line x1="0" y1="0" x2="0" y2="8" stroke="var(--error)" strokeOpacity="0.24" strokeWidth="2" />
    </pattern>
  );
}

const buildArbConfigBounds = (
  config: ArbConfig, livePerTradeUsd: number, liveSlippageBps: number, minFloorUsd: number,
): ArbConfigBounds => ({
  minEntryBps: config.minEntryBps, maxEntryBps: config.maxEntryBps,
  minExitBps: config.minExitBps, maxExitBps: config.maxExitBps,
  minIocSlippageBps: config.minIocSlippageBps, maxIocSlippageBps: config.maxIocSlippageBps,
  clipUsd: config.clipUsd, livePerTradeUsd, liveSlippageBps,
  maxPairNotionalUsd: config.maxPairNotionalUsd, maxClipsPerPair: config.maxClipsPerPair,
  clipStepBps: config.clipStepBps, maxFundingTiltBps: config.maxFundingTiltBps,
  minFloorUsd, openMode: config.openMode,
  profile: config.profile ?? 'standard',
  inventoryMode: config.inventoryMode ?? 'discrete',
});

/** 候选配对行内迷你入场阈值曲线或范围指示 */
export function ArbMiniSpark({ row }: { row: ArbCandidateView }) {
  const uid = useId().replace(/:/g, '');
  const geom = useMemo(() => arbMiniSparkGeometry(row.spark, 88, 22), [row.spark]);
  if (geom) {
    const richColor = row.adaptive?.ready ? 'var(--accent)' : 'var(--warning)';
    const delta = geom.deltaRich;
    return (
      <div className="vl-arb-spark-cell" aria-label={`${row.symbol} 近阶段入场阈值变化`}>
        <svg className="vl-arb-spark-svg" viewBox="0 0 88 22" width="88" height="22" aria-hidden="true">
          <defs><GlowFilter id={`sp-${uid}`} stdDeviation={1.1} box={[-10, -10, 108, 42]} /></defs>
          {geom.cheapPath ? (
            <polyline points={geom.cheapPath} fill="none" stroke="var(--emerald)" strokeWidth="1.2" strokeOpacity="0.7" />
          ) : null}
          {geom.richPath ? (
            <polyline points={geom.richPath} fill="none" stroke={richColor} strokeWidth="1.5" filter={`url(#sp-${uid})`} />
          ) : null}
        </svg>
        <small className="vl-arb-spark-delta">
          {delta === null || Math.abs(delta) < 0.05 ? `${plain(geom.min)}–${plain(geom.max)}` : `${delta > 0 ? '↑' : '↓'} ${Math.abs(delta).toFixed(1)}`}
        </small>
      </div>
    );
  }
  const adapt = row.adaptive;
  if (!adapt || !adapt.breakdown) return null;
  const costRatio = adapt.entryBpsRich > 0 ? Math.min(100, Math.max(0, Math.round((adapt.breakdown.costFloorBps / adapt.entryBpsRich) * 100))) : 0;
  return (
    <div className="vl-arb-spark-cell" aria-label="成本底线占比">
      <svg className="vl-arb-spark-bar" viewBox="0 0 88 6" width="88" height="6" aria-hidden="true">
        <rect x="0" y="1" width="88" height="4" rx="2" fill="var(--surface-5)" />
        <rect x="0" y="1" width={(costRatio * 0.88).toFixed(1)} height="4" rx="2" fill="var(--warning)" />
      </svg>
      <small className="vl-arb-spark-delta">底线 {plain(adapt.breakdown.costFloorBps)}</small>
    </div>
  );
}

/** 220° 发光弧形仪表 */
function ArbGaugeCard({
  title,
  valueText,
  unit,
  subText,
  value,
  min,
  max,
  tone,
  bipolar = false,
}: {
  title: string;
  valueText: string;
  unit: string;
  subText: string;
  value: number | null;
  min: number;
  max: number;
  tone: 'accent' | 'emerald' | 'purple' | 'warning' | 'muted';
  bipolar?: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const glowId = `gg-${uid}`;
  const geom = useMemo(
    () => arbGaugeArc(value, min, max, bipolar ? { bipolar: true, pivot: 0 } : undefined),
    [value, min, max, bipolar],
  );

  return (
    <div className={`vl-arb-gauge tone-${tone}`}>
      <div className="vl-arb-gauge-title">{title}</div>
      <div className="vl-arb-gauge-ring">
        <svg viewBox="0 0 124 74" width="124" height="74" aria-hidden="true">
          <defs><GlowFilter id={glowId} stdDeviation={2.2} box={[-16, -16, 156, 106]} /></defs>
          <path d={geom.trackPath} fill="none" stroke="var(--surface-5)" strokeWidth="6" strokeLinecap="round" />
          {geom.valuePath ? (
            <path d={geom.valuePath} fill="none" stroke={`var(--gauge-${tone})`} strokeWidth="6" strokeLinecap="round" filter={`url(#${glowId})`} />
          ) : null}
          {geom.pivotMark ? (
            <circle cx={geom.pivotMark.x} cy={geom.pivotMark.y} r="2" fill="var(--text-tertiary)" />
          ) : null}
          {geom.needle ? (
            <circle cx={geom.needle.x} cy={geom.needle.y} r="3.2" fill={`var(--gauge-${tone})`} stroke="var(--surface-1)" strokeWidth="1.5" />
          ) : null}
        </svg>
        <div className="vl-arb-gauge-center">
          <strong>{valueText}</strong>
          <span>{unit}</span>
        </div>
      </div>
      <div className="vl-arb-gauge-sub">{subText}</div>
    </div>
  );
}

/** 公式能量拆解条（标签放 CSS Flex，几何条用纯 SVG viewBox 渲染，零内联 style） */
function ArbFormulaBar({
  hud,
  maxFundingTiltBps,
}: {
  hud: ArbHudState;
  maxFundingTiltBps: number;
}) {
  const seg = useMemo(() => arbFormulaSegments(hud.breakdown, maxFundingTiltBps), [hud.breakdown, maxFundingTiltBps]);
  const bd = hud.breakdown;

  return (
    <div className="vl-arb-formula">
      <div className="vl-arb-formula-head">
        <span className="vl-arb-formula-title">
          <Waves size={14} aria-hidden="true" />
          参数合成能量拆解（基准 = max(成本底线, {bd?.profile === 'l2_band' ? 'L2 P90/σ 穿档' : bd?.profile === 'thin_edge' ? 'P90/σ 薄边际统计' : 'P90/95 统计'}) + 遥测惩罚 ± 资金费倾斜）
        </span>
        {bd ? (
          <span className="vl-arb-formula-badge">
            主导源：{seg.dominantSource === 'cost' ? '成本底线保护' : '统计分布目标'}（{plain(seg.effectiveTargetBps)} bps）
          </span>
        ) : (
          <span className="vl-arb-formula-badge blocked">当前点缺少统计拆解</span>
        )}
      </div>

      {bd ? (
        <div className="vl-arb-formula-body">
          <div className="vl-arb-formula-lane">
            <div className="vl-arb-formula-labels">
              <span>成本底线 <b>{plain(seg.costFloorBps)} bps</b></span>
              <span className="vl-arb-formula-parts">
                {bd.profile === 'l2_band' ? (
                  <>
                    <i className="dot fee" />单边毛费 {plain(seg.feeRtBps)}
                    <i className="dot slip" />L2 免 4×滑点
                    <i className="dot net" />净利 {plain(seg.minNetBps)}
                  </>
                ) : (
                  <>
                    <i className="dot book" />半盘口 {plain(seg.halfBookBps)}
                    <i className="dot fee" />往返费 {plain(seg.feeRtBps)}
                    <i className="dot slip" />4×滑点 {plain(seg.slip4xBps)}
                    <i className="dot net" />净利 {plain(seg.minNetBps)}
                  </>
                )}
              </span>
            </div>
            <svg className="vl-arb-energy-svg" viewBox="0 0 400 10" preserveAspectRatio="none" height="10" aria-label="成本底线组成能量条">
              <rect x="0" y="1" width="400" height="8" rx="4" fill="var(--surface-4)" />
              {(() => {
                const totalW = Math.max(0, Math.min(400, seg.floorRatio * 400));
                const w1 = totalW * seg.floorShares.halfBook;
                const w2 = totalW * seg.floorShares.feeRt;
                const w3 = totalW * seg.floorShares.slip4x;
                const w4 = Math.max(0, totalW - w1 - w2 - w3);
                return (
                  <g>
                    <rect x="0" y="1" width={w1.toFixed(1)} height="8" fill="var(--chart-2)" />
                    <rect x={w1.toFixed(1)} y="1" width={w2.toFixed(1)} height="8" fill="var(--accent)" />
                    <rect x={(w1 + w2).toFixed(1)} y="1" width={w3.toFixed(1)} height="8" fill="var(--warning)" />
                    <rect x={(w1 + w2 + w3).toFixed(1)} y="1" width={w4.toFixed(1)} height="8" fill="var(--emerald)" />
                  </g>
                );
              })()}
            </svg>
          </div>

          <div className="vl-arb-formula-lane">
            <div className="vl-arb-formula-labels">
              <span>统计 &amp; 惩罚 <b>{plain(seg.statTargetBps + seg.telemetryAdjBps)} bps</b></span>
              <span className="vl-arb-formula-parts">
                <i className="dot stat" />{bd.profile === 'l2_band' ? 'L2 P90/σ' : bd.profile === 'thin_edge' ? 'P90/σ 统计' : 'P90/95 统计'} {plain(seg.statTargetBps)}
                <i className="dot tel" />遥测惩罚 +{plain(seg.telemetryAdjBps)}
                <i className="dot imp" />1k 冲击 {bd.impact1kBps === null ? '—' : `${plain(bd.impact1kBps)} bps`}
              </span>
            </div>
            <svg className="vl-arb-energy-svg" viewBox="0 0 400 10" preserveAspectRatio="none" height="10" aria-label="统计目标与遥测惩罚能量条">
              <rect x="0" y="1" width="400" height="8" rx="4" fill="var(--surface-4)" />
              {(() => {
                const wStat = Math.max(0, Math.min(400, seg.statRatio * 400));
                const wTel = Math.max(0, Math.min(400 - wStat, seg.telemetryRatio * 400));
                return (
                  <g>
                    <rect x="0" y="1" width={wStat.toFixed(1)} height="8" fill="var(--info)" />
                    <rect x={wStat.toFixed(1)} y="1" width={wTel.toFixed(1)} height="8" fill="var(--error)" />
                  </g>
                );
              })()}
            </svg>
          </div>

          <div className="vl-arb-formula-tilt">
            <div className="vl-arb-formula-labels">
              <span>资金费倾斜（卖A↔买A）</span>
              <span className="vl-arb-formula-parts">
                费差 {signedBps(bd.hourlyCarryRichBps, 2)}/h · 卖A {signedBps(bd.fundingTiltRichBps)} / 买A {signedBps(bd.fundingTiltCheapBps)} bps
              </span>
            </div>
            <svg className="vl-arb-tilt-svg" viewBox="0 0 240 14" preserveAspectRatio="none" height="14" aria-label="资金费双向倾斜条">
              <rect x="0" y="2" width="240" height="10" rx="4" fill="var(--surface-4)" />
              <line x1="120" y1="0" x2="120" y2="14" stroke="var(--surface-6)" strokeWidth="1.5" />
              {(() => {
                const drawHalf = (ratio: number, y: number, color: string) => {
                  const mag = Math.abs(ratio) * 116;
                  if (mag < 1) return null;
                  const x = ratio >= 0 ? 120 : 120 - mag;
                  return <rect x={x.toFixed(1)} y={y} width={mag.toFixed(1)} height="3.5" rx="1.5" fill={color} />;
                };
                return (
                  <g>
                    {drawHalf(seg.tiltRichRatio, 3, 'var(--accent)')}
                    {drawHalf(seg.tiltCheapRatio, 7.5, 'var(--emerald)')}
                  </g>
                );
              })()}
            </svg>
          </div>
        </div>
      ) : (
        <p className="vl-note err">
          {hud.mode === 'hover' ? '该历史时刻因受阻条件未生成成本与统计能量拆解（详情见上方告警栏）' : '受阻期间未生成成本与统计能量拆解（详情见上方告警栏）'}
        </p>
      )}

      {bd && hud.reasons.length ? (
        <ul className="vl-arb-reasons">
          {hud.reasons.map((reason, idx) => <li key={idx}>{reason}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

type TrackLegendItem = readonly [swatch: string, label: string];

const TRACK1_LEGEND: readonly TrackLegendItem[] = [
  ['accent glow', '卖A入场'], ['emerald glow', '买A入场'], ['warning dashed', '成本底线'],
  ['purple dashed', '过冲出场'], ['info', '实时偏离脉冲'], ['blocked', '受阻区'],
];
const TRACK2_LEGEND: readonly TrackLegendItem[] = [
  ['info', 'P90/95 统计'], ['warning dashed', '成本底线'], ['error', '遥测惩罚'],
  ['accent', '卖A倾斜'], ['emerald dashed', '买A倾斜'],
];
const TRACK3A_LEGEND: readonly TrackLegendItem[] = [
  ['warning glow', 'IOC 滑点'], ['error', '有效滑点'], ['purple', '1k 冲击'], ['muted dashed', '盘口宽'],
];
const ZERO_REF = [{ y: 0, color: 'var(--surface-6)', dash: '2 3' }];
const bpsYTick = (v: number) => `${plain(v, 0)}`;
const usdYTick = (v: number) => `${Math.round(v)}`;

interface ArbTrackSpec {
  title: string;
  legend: readonly TrackLegendItem[];
  boxClass: 'tall' | 'mid' | 'low';
  height: number;
  axis: { domain: [number, number]; ticks: number[] };
  yTick: (value: number) => string;
  layers: PlotLayer[];
  references: { y: number; color: string; dash?: string }[];
  hatchId: string;
  glows?: readonly [id: string, stdDeviation: number][];
  label: string;
  tooltip: (row: ArbPlotRow) => ReactNode;
}

function ArbTrackCard({ spec, series, xDomain, xTick, hover, makeUnderlay }: {
  spec: ArbTrackSpec;
  series: ReturnType<typeof buildArbPlotSeries>;
  xDomain: [number, number];
  xTick: (time: number) => string;
  hover: HoverStore;
  makeUnderlay: (patternId: string) => (scales: { x: (t: number) => number }, rect: { y: number; height: number }) => ReactNode;
}) {
  const underlay = useMemo(() => makeUnderlay(spec.hatchId), [makeUnderlay, spec.hatchId]);
  const defs = useMemo(
    () => <>{spec.glows?.map(([id, sd]) => <GlowFilter key={id} id={id} stdDeviation={sd} />)}<HatchPattern id={spec.hatchId} /></>,
    [spec.glows, spec.hatchId],
  );
  return (
    <div className="vl-arb-track">
      <div className="vl-arb-track-head">
        <strong>{spec.title}</strong>
        <div className="vl-arb-legend-inline">
          {spec.legend.map(([swatch, label]) => <span key={label}><i className={`sw ${swatch}`} />{label}</span>)}
        </div>
      </div>
      <div className={`vl-arb-plot-box ${spec.boxClass}`}>
        <SvgPlot
          rows={series.rows} hoverRows={series.hoverRows} xDomain={xDomain}
          yDomain={spec.axis.domain} yTicks={spec.axis.ticks} yTick={spec.yTick} xTick={xTick}
          layers={spec.layers} references={spec.references} underlay={underlay} defs={defs}
          margin={CHART_MARGIN} height={spec.height} label={spec.label} hover={hover}
          tooltip={row => spec.tooltip(row as ArbPlotRow)}
        />
      </div>
    </div>
  );
}

/** 共享 HoverStore 的三轨联动示波器（同时用于实时页面演化和回测轨迹） */
export function ArbOscilloscopeCharts({
  points,
  configBounds,
  from,
  to,
  regimeNames,
  hover,
  labelPrefix,
}: {
  points: readonly ArbHistoryPoint[];
  configBounds: ArbConfigBounds;
  from: number;
  to: number;
  regimeNames?: Record<Regime, string>;
  hover?: HoverStore;
  labelPrefix: string;
}) {
  const uid = useId().replace(/:/g, '');
  const [localHover] = useState(createHoverStore);
  const store = hover ?? localHover;
  const xSpan = Math.max(60_000, to - from);
  const xTick = useMemo(() => formatAxisTime(xSpan), [xSpan]);

  const series = useMemo(() => buildArbPlotSeries(points), [points]);
  const bands = useMemo(() => arbRegimeBands(points, [from, to]), [points, from, to]);

  const track1Axis = useMemo(() => arbAxisBounds([
    ...points.flatMap(p => [p.entryBpsRich, p.entryBpsCheap, p.exitBpsRich, p.exitBpsCheap, p.costFloorBps, p.richDeviation, p.cheapDeviation]),
  ], { minSpan: 10, includeZero: true, fallback: [-6, 25] }), [points]);

  const track2Axis = useMemo(() => arbAxisBounds([
    ...points.flatMap(p => [p.statTargetBps, p.costFloorBps, p.telemetryAdjBps, p.fundingTiltRichBps, p.fundingTiltCheapBps]),
  ], { minSpan: 6, includeZero: true, fallback: [-3, 20] }), [points]);

  const track3SlipAxis = useMemo(() => arbAxisBounds([
    ...points.flatMap(p => [p.iocSlippageBps, p.effSlippageBps, p.bookCostBps, p.impact1kBps]),
  ], { minSpan: 8, floor: 0, fallback: [0, 35] }), [points]);

  const track3ClipAxis = useMemo(() => arbAxisBounds([
    ...points.map(p => p.clipUsd),
    configBounds.minFloorUsd,
    Math.min(configBounds.clipUsd, configBounds.livePerTradeUsd, configBounds.maxPairNotionalUsd),
  ], { minSpan: 40, floor: 0, fallback: [0, Math.max(100, configBounds.clipUsd)] }), [points, configBounds]);

  const glowAccent = `ga-${uid}`;
  const glowEmerald = `ge-${uid}`;
  const glowWarn = `gw-${uid}`;
  const glowEmerald3b = `ge3b-${uid}`;

  const track1Layers: PlotLayer[] = useMemo(() => [
    { kind: 'area', key: 'entryBpsRich', lower: 'entryBpsCheap', fill: 'var(--accent)', opacity: 0.1 },
    { kind: 'area', key: 'entryBpsCheap', lower: 'costFloorBps', fill: 'var(--emerald)', opacity: 0.05 },
    { kind: 'line', key: 'richDeviation', color: 'var(--info)', width: 0.9, opacity: 0.48 },
    { kind: 'line', key: 'cheapDeviation', color: 'var(--chart-2)', width: 0.9, dash: '2 2', opacity: 0.45 },
    { kind: 'line', key: 'costFloorBps', color: 'var(--warning)', width: 1.2, dash: '5 3', opacity: 0.9 },
    { kind: 'line', key: 'exitBpsRich', color: 'var(--chart-5)', width: 1.25, dash: '4 3', opacity: 0.9 },
    { kind: 'line', key: 'exitBpsCheap', color: 'var(--chart-5)', width: 1.1, dash: '2 3', opacity: 0.72 },
    { kind: 'line', key: 'entryBpsCheap', color: 'var(--emerald)', width: 1.8, active: true, filter: `url(#${glowEmerald})` },
    { kind: 'line', key: 'entryBpsRich', color: 'var(--accent)', width: 2.1, active: true, filter: `url(#${glowAccent})` },
  ], [glowAccent, glowEmerald]);

  const track2Layers: PlotLayer[] = useMemo(() => [
    { kind: 'area', key: 'telemetryAdjBps', lower: 0, fill: 'var(--error)', opacity: 0.16 },
    { kind: 'line', key: 'costFloorBps', color: 'var(--warning)', width: 1.2, dash: '4 3' },
    { kind: 'line', key: 'statTargetBps', color: 'var(--info)', width: 1.7, active: true },
    { kind: 'line', key: 'telemetryAdjBps', color: 'var(--error)', width: 1.4, active: true },
    { kind: 'line', key: 'fundingTiltRichBps', color: 'var(--accent)', width: 1.35 },
    { kind: 'line', key: 'fundingTiltCheapBps', color: 'var(--emerald)', width: 1.35, dash: '3 2' },
  ], []);

  const track3SlipLayers: PlotLayer[] = useMemo(() => [
    { kind: 'line', key: 'bookCostBps', color: 'var(--chart-2)', width: 1.15, dash: '3 3', opacity: 0.85 },
    { kind: 'line', key: 'effSlippageBps', color: 'var(--error)', width: 1.3 },
    { kind: 'line', key: 'impact1kBps', color: 'var(--chart-5)', width: 1.3, active: true },
    { kind: 'line', key: 'iocSlippageBps', color: 'var(--warning)', width: 1.9, active: true, filter: `url(#${glowWarn})` },
  ], [glowWarn]);

  const track3ClipLayers: PlotLayer[] = useMemo(() => [
    { kind: 'area', key: 'clipUsd', lower: 0, fill: 'var(--emerald)', opacity: 0.13 },
    { kind: 'line', key: 'clipUsd', color: 'var(--emerald)', width: 1.9, active: true, step: true, filter: `url(#${glowEmerald3b})` },
  ], [glowEmerald3b]);

  const makeUnderlay = useCallback(
    (patternId: string) =>
      (scales: { x: (t: number) => number }, rect: { y: number; height: number }) => (
        <g aria-hidden="true">
          {bands.regimes.map(band => {
            const x1 = scales.x(band.from);
            const x2 = scales.x(band.to);
            const cfg = REGIME_FILL[band.regime] ?? REGIME_FILL.all;
            return (
              <rect
                key={`r-${band.index}`}
                x={x1}
                y={rect.y}
                width={Math.max(0, x2 - x1)}
                height={rect.height}
                fill={cfg.fill}
                fillOpacity={cfg.opacity}
              />
            );
          })}
          {bands.blocked.map((blk, i) => {
            const x1 = scales.x(blk.from);
            const x2 = scales.x(blk.to);
            return (
              <rect
                key={`b-${i}`}
                x={x1}
                y={rect.y}
                width={Math.max(1, x2 - x1)}
                height={rect.height}
                fill={`url(#${patternId})`}
              />
            );
          })}
        </g>
      ),
    [bands],
  );

  const track1Glows = useMemo<readonly [string, number][]>(() => [[glowAccent, 2.1], [glowEmerald, 1.9]], [glowAccent, glowEmerald]);
  const track3aGlows = useMemo<readonly [string, number][]>(() => [[glowWarn, 1.9]], [glowWarn]);
  const track3bGlows = useMemo<readonly [string, number][]>(() => [[glowEmerald3b, 1.9]], [glowEmerald3b]);

  if (!points.length || !track1Axis) {
    return <TableEmpty>当前时间窗口内暂无可绘制的参数演化轨迹</TableEmpty>;
  }

  const xDomain: [number, number] = [from, to];
  const effCapUsd = Math.min(configBounds.clipUsd, configBounds.livePerTradeUsd, configBounds.maxPairNotionalUsd);
  const track3ClipRefs = Math.abs(effCapUsd - configBounds.minFloorUsd) < 1e-6
    ? [{ y: configBounds.minFloorUsd, color: 'var(--error)', dash: '4 3' }]
    : [{ y: configBounds.minFloorUsd, color: 'var(--error)', dash: '4 3' }, { y: effCapUsd, color: 'var(--surface-6)', dash: '2 4' }];

  const tracks: readonly [ArbTrackSpec, ArbTrackSpec, ArbTrackSpec, ArbTrackSpec] = [
    {
      title: '轨 1 · 双方向自适应阈值通道 & 成本底线（bps）', legend: TRACK1_LEGEND,
      boxClass: 'tall', height: 220, axis: track1Axis, yTick: bpsYTick,
      layers: track1Layers, references: ZERO_REF, hatchId: `h1-${uid}`, glows: track1Glows,
      label: `${labelPrefix} 入场出场阈值与成本底线演化`,
      tooltip: r => {
        const raw = series.pointByTime.get(r.time);
        return (
          <div className="vl-tip">
            <b>{formatStamp(r.time)} · {regimeLabelOf(raw?.regime ?? null, regimeNames)}</b>
            <span>状态</span><span>{raw?.ready ? '就绪' : raw?.blockedReason ?? '受阻'}</span>
            <span>卖A / 买A 入场</span><span>{plain(r.entryBpsRich)} / {plain(r.entryBpsCheap)} bps</span>
            <span>卖A / 买A 出场</span><span>{bps(r.exitBpsRich)} / {bps(r.exitBpsCheap)} bps</span>
            <span>成本底线 / 止损</span><span>{plain(r.costFloorBps)} / {plain(r.stopBps, 0)} bps</span>
            <span>实时偏离（卖A/买A）</span><span>{bps(r.richDeviation)} / {bps(r.cheapDeviation)} bps</span>
          </div>
        );
      },
    },
    {
      title: '轨 2 · 统计目标、遥测惩罚与资金费非对称倾斜（bps）', legend: TRACK2_LEGEND,
      boxClass: 'mid', height: 145, axis: track2Axis ?? track1Axis, yTick: bpsYTick,
      layers: track2Layers, references: ZERO_REF, hatchId: `h2-${uid}`,
      label: `${labelPrefix} 驱动因子与资金费倾斜`,
      tooltip: r => {
        const raw = series.pointByTime.get(r.time);
        return (
          <div className="vl-tip">
            <b>{formatStamp(r.time)} · 驱动因子</b>
            <span>统计目标</span><span>{plain(r.statTargetBps)} bps（样本 {raw?.samples ?? '—'}）</span>
            <span>成本底线 / 惩罚</span><span>{plain(r.costFloorBps)} / +{plain(r.telemetryAdjBps)} bps</span>
            <span>费差（卖A买B）</span><span>{raw?.hourlyCarryRichBps === null || raw?.hourlyCarryRichBps === undefined ? '—' : `${signedBps(raw.hourlyCarryRichBps, 2)}/h`}</span>
            <span>卖A / 买A 倾斜</span><span>{signedBps(r.fundingTiltRichBps)} / {signedBps(r.fundingTiltCheapBps)} bps</span>
          </div>
        );
      },
    },
    {
      title: `轨 3A · ${configBounds.openMode === 'sequential' ? '计算保护滑点（当前顺序模式按实盘限价执行）' : 'IOC 保护滑点、EWMA 滑点与盘口冲击'}（bps）`,
      legend: TRACK3A_LEGEND, boxClass: 'low', height: 138,
      axis: track3SlipAxis ?? { domain: [0, 35], ticks: [0, 10, 20, 30] }, yTick: bpsYTick,
      layers: track3SlipLayers, references: [{ y: configBounds.liveSlippageBps, color: 'var(--error)', dash: '2 4' }],
      hatchId: `h3a-${uid}`, glows: track3aGlows, label: `${labelPrefix} 保护滑点与盘口冲击`,
      tooltip: r => (
        <div className="vl-tip">
          <b>{formatStamp(r.time)} · 滑点与冲击</b>
          <span>计算 IOC 滑点</span><span>{plain(r.iocSlippageBps)} bps（实盘上限 {configBounds.liveSlippageBps}）</span>
          <span>有效滑点（EWMA）</span><span>{plain(r.effSlippageBps)} bps</span>
          <span>1k 盘口冲击 / 盘口宽</span><span>{r.impact1kBps === null ? '—' : `${plain(r.impact1kBps)} bps`} / {plain(r.bookCostBps)} bps</span>
        </div>
      ),
    },
    {
      title: '轨 3B · 动态自适应切片额度 & 最小下单底线（USD）',
      legend: [['emerald glow', '有效切片'], ['error dashed', `最小下单底线 (${configBounds.minFloorUsd} USD)`]],
      boxClass: 'low', height: 138, axis: track3ClipAxis ?? { domain: [0, 500], ticks: [0, 250, 500] }, yTick: usdYTick,
      layers: track3ClipLayers, references: track3ClipRefs,
      hatchId: `h3b-${uid}`, glows: track3bGlows, label: `${labelPrefix} 动态切片额度演化`,
      tooltip: r => (
        <div className="vl-tip">
          <b>{formatStamp(r.time)} · 切片额度</b>
          <span>自适应切片</span><span>{usd(r.clipUsd, 0)}（名义上限 {usd(effCapUsd, 0)}）</span>
          <span>最小下单底线</span><span>{usd(configBounds.minFloorUsd, 0)}</span>
          <span>1k 盘口冲击</span><span>{r.impact1kBps === null ? '—' : `${plain(r.impact1kBps)} bps`}</span>
        </div>
      ),
    },
  ];

  const shared = { series, xDomain, xTick, hover: store, makeUnderlay };
  return (
    <div className="vl-arb-tracks">
      <ArbTrackCard spec={tracks[0]} {...shared} />
      <ArbTrackCard spec={tracks[1]} {...shared} />
      <div className="vl-arb-track-pair">
        <ArbTrackCard spec={tracks[2]} {...shared} />
        <ArbTrackCard spec={tracks[3]} {...shared} />
      </div>
    </div>
  );
}

function ArbSummaryFooter({
  summary,
  configBounds,
  sampleCount,
  telemetryTrades24h,
  note,
}: {
  summary: ArbHistorySummary;
  configBounds: ArbConfigBounds;
  sampleCount: number;
  telemetryTrades24h?: number;
  note?: string;
}) {
  const readyPct = summary.totalPoints > 0 ? Math.round((summary.readyPoints / summary.totalPoints) * 100) : 0;
  const fmtRange = (r: [number, number] | null, unit = '') => r ? `${plain(r[0])}–${plain(r[1])}${unit}` : '—';
  return (
    <div className="vl-arb-viz-footer">
      <div className="vl-arb-viz-stats">
        <span>评估点 <b>{summary.totalPoints}</b>（就绪 {readyPct}% · EMA 平滑 {summary.smoothedPoints} 次 · 切换时段 {summary.regimeTransitions} 次）</span>
        <span>卖A入场范围 <b>{fmtRange(summary.entryRichRange, ' bps')}</b> · 变化 <b>{signedBps(summary.deltaEntryRich)} bps</b></span>
        <span>买A入场范围 <b>{fmtRange(summary.entryCheapRange, ' bps')}</b> · 切片范围 <b>{summary.clipUsdRange ? `${usd(summary.clipUsdRange[0], 0)}–${usd(summary.clipUsdRange[1], 0)}` : '—'}</b></span>
        <span>样本 <b>{sampleCount}</b> 条{telemetryTrades24h !== undefined ? ` · 24h 自适应平仓 ${telemetryTrades24h} 笔` : ''} · {configBounds.profile === 'l2_band' ? `连续净仓上限 ${usd(configBounds.maxPairNotionalUsd, 0)}` : `上限 ${usd(configBounds.maxPairNotionalUsd, 0)} / ${configBounds.maxClipsPerPair} 笔`}</span>
      </div>
      {note ? <p className="vl-arb-viz-note">{note}</p> : null}
    </div>
  );
}

/** 回测结果中的因果自适应参数演化轨迹面板 */
export function ArbBacktestTraceChart({
  symbol,
  trace,
  from,
  to,
  config,
  livePerTradeUsd,
  liveSlippageBps,
  minFloorUsd = 15,
  regimeNames,
}: {
  symbol: string;
  trace: readonly ArbHistoryPoint[];
  from: number;
  to: number;
  config: ArbConfig;
  livePerTradeUsd: number;
  liveSlippageBps: number;
  minFloorUsd?: number;
  regimeNames?: Record<Regime, string>;
}) {
  const [hover] = useState(createHoverStore);
  const bounds: ArbConfigBounds = useMemo(
    () => buildArbConfigBounds(config, livePerTradeUsd, liveSlippageBps, minFloorUsd),
    [config, livePerTradeUsd, liveSlippageBps, minFloorUsd],
  );

  const summary = useMemo<ArbHistorySummary>(() => {
    let readyPoints = 0, blockedPoints = 0, regimeTransitions = 0, smoothedPoints = 0;
    const vals = (pick: (p: ArbHistoryPoint) => number | null): [number, number] | null => {
      const f = trace.map(pick).filter((v): v is number => v !== null && Number.isFinite(v));
      return f.length ? [Math.min(...f), Math.max(...f)] : null;
    };
    const delta = (pick: (p: ArbHistoryPoint) => number | null): number | null => {
      const f = trace.map(pick).filter((v): v is number => v !== null && Number.isFinite(v));
      return f.length >= 2 ? Math.round((f.at(-1)! - f[0]!) * 10) / 10 : null;
    };
    for (let i = 0; i < trace.length; i++) {
      const p = trace[i]!;
      if (p.ready) readyPoints++; else blockedPoints++;
      if (p.smoothed) smoothedPoints++;
      if (i > 0 && p.regime !== trace[i - 1]!.regime) regimeTransitions++;
    }
    return {
      totalPoints: trace.length,
      readyPoints,
      blockedPoints,
      regimeTransitions,
      smoothedPoints,
      entryRichRange: vals(p => p.entryBpsRich),
      entryCheapRange: vals(p => p.entryBpsCheap),
      exitRichRange: vals(p => p.exitBpsRich),
      exitCheapRange: vals(p => p.exitBpsCheap),
      iocSlippageRange: vals(p => p.iocSlippageBps),
      clipUsdRange: vals(p => p.clipUsd),
      deltaEntryRich: delta(p => p.entryBpsRich),
      deltaEntryCheap: delta(p => p.entryBpsCheap),
      deltaIocSlippage: delta(p => p.iocSlippageBps),
      deltaClipUsd: delta(p => p.clipUsd),
    };
  }, [trace]);

  if (trace.length < 2) return null;

  return (
    <div className="vl-arb-viz-bt">
      <div className="panel-heading">
        <h3><Activity size={14} aria-hidden="true" /> 回测期内自适应参数演化轨迹（{trace.length} 次重算）</h3>
        <span className="muted">回测引擎每 {config.refreshSec}s 或时段切换时按纯因果窗口同步重算</span>
      </div>
      <div className="vl-arb-viz-canvas">
        <ArbOscilloscopeCharts
          points={trace}
          configBounds={bounds}
          from={from}
          to={to}
          regimeNames={regimeNames}
          hover={hover}
          labelPrefix={`${symbol} 回测`}
        />
        <ArbSummaryFooter summary={summary} configBounds={bounds} sampleCount={trace.length} />
      </div>
    </div>
  );
}

/** 主面板：自适应套利每配对参数演化示波器 */
export function ArbAdaptivePanel({
  candidates,
  selectedKey,
  onSelectKey,
  config,
  livePerTradeUsd,
  liveSlippageBps,
  regimeNames,
  arbEnabled = true,
  onExpired,
  onSparkHydrated,
}: {
  candidates: readonly ArbCandidateView[];
  selectedKey: string;
  onSelectKey: (key: string) => void;
  config: ArbConfig;
  livePerTradeUsd: number;
  liveSlippageBps: number;
  regimeNames: Record<Regime, string>;
  arbEnabled?: boolean;
  onExpired: () => void;
  onSparkHydrated?: (symbol: string, spark: ArbSparkPoint[]) => void;
}) {
  const [{ hours, showAllRail }, changeDisplay] = useListFilters('dex.adaptiveChart', {
    hours: [24, ...HOURS_OPTIONS.map(item => item.value)], showAllRail: false,
  });
  const [historyState, setHistoryState] = useState<{ scopeKey: string; view: ArbHistoryView } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hover] = useState(createHoverStore);
  const hoverTime = useSyncExternalStore(hover.subscribe, hover.get, hover.get);
  const abortRef = useRef<AbortController | null>(null);
  const onExpiredRef = useRef(onExpired);
  onExpiredRef.current = onExpired;
  const onSparkHydratedRef = useRef(onSparkHydrated);
  onSparkHydratedRef.current = onSparkHydrated;

  const selectedCandidates = useMemo(
    () => (arbEnabled ? candidates.filter(c => c.arbSelected) : []),
    [arbEnabled, candidates],
  );
  const selectedRow = useMemo(
    () => candidates.find(c => c.key === selectedKey) ?? selectedCandidates[0] ?? candidates[0] ?? null,
    [candidates, selectedCandidates, selectedKey],
  );
  const railCandidates = useMemo(() => {
    if (!selectedCandidates.length || showAllRail) return candidates;
    if (selectedRow && !selectedCandidates.some(c => c.key === selectedRow.key)) {
      return [...selectedCandidates, selectedRow];
    }
    return selectedCandidates;
  }, [candidates, selectedCandidates, selectedRow, showAllRail]);
  const targetKey = selectedRow?.key ?? '';
  const scopeKey = JSON.stringify([
    targetKey, hours,
    config.refreshSec, config.openMode, config.profile, config.inventoryMode, config.l2HedgeMode, config.l2PreSendGuard,
    config.clipUsd, config.maxPairNotionalUsd, config.maxClipsPerPair, config.clipCooldownSec, config.clipStepBps,
    config.minEntryBps, config.maxEntryBps, config.minExitBps, config.maxExitBps,
    config.minIocSlippageBps, config.maxIocSlippageBps, config.fundingWeight,
    config.maxFundingTiltBps, config.requireGrowthMode,
    config.l2TakeFraction, config.l2MinOrderUsd, config.l2InvFloorFrac, config.l2InvScaleBps,
    config.l2UpperBps, config.l2LowerBps,
    livePerTradeUsd, liveSlippageBps,
    selectedRow?.a.growthMode ?? null, selectedRow?.b.growthMode ?? null,
    selectedRow?.feeRoundTripBps ?? null,
  ]);
  const latestRevKey = `${scopeKey}|${selectedRow?.adaptive?.at ?? ''}`;

  const fetchHistory = useCallback(async (sym: string, hrs: number, scope: string) => {
    if (!sym) {
      setHistoryState(null);
      setError(null);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ symbol: sym, hours: String(hrs), points: '240' });
      const res = await api<ArbHistoryView>(`${VARLIGHTER_BASE}/arb/history?${qs}`, {
        signal: ctrl.signal,
        timeoutMs: 18_000,
      });
      if (ctrl.signal.aborted) return;
      if (res.symbol !== sym || res.hours !== hrs) throw new Error('返回的配对或时间窗与当前选择不符');
      setHistoryState({ scopeKey: scope, view: res });
      if (onSparkHydratedRef.current && res.points.length) {
        onSparkHydratedRef.current(
          sym,
          res.points.slice(-24).map(p => ({
            t: p.t,
            ready: p.ready,
            regime: p.regime,
            entryBpsRich: p.entryBpsRich,
            entryBpsCheap: p.entryBpsCheap,
            exitBpsRich: p.exitBpsRich,
            exitBpsCheap: p.exitBpsCheap,
            iocSlippageBps: p.iocSlippageBps,
            clipUsd: p.clipUsd,
          })),
        );
      }
    } catch (err) {
      if (ctrl.signal.aborted) return;
      if (err instanceof ApiError) {
        if (err.status === 401) {
          onExpiredRef.current();
          return;
        }
        if (err.status === 404) {
          setHistoryState(null);
          setError('服务端暂未升级参数演化接口（当前仅展示最新快照）');
          return;
        }
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  }, []);

  useEffect(() => {
    hover.set(null);
    void fetchHistory(targetKey, hours, scopeKey);
    return () => {
      abortRef.current?.abort();
    };
  }, [targetKey, hours, scopeKey, latestRevKey, fetchHistory, hover]);

  const history = historyState && historyState.scopeKey === scopeKey && historyState.view.symbol === targetKey
    ? historyState.view
    : null;
  const points = useMemo(
    () => (history?.symbol === targetKey ? history.points : []),
    [history, targetKey],
  );
  const liveAdaptive = selectedRow?.adaptive ?? null;
  const histAdaptive = history?.symbol === targetKey ? history.current : null;
  const activeCurrent =
    liveAdaptive && histAdaptive
      ? (liveAdaptive.at >= histAdaptive.at ? liveAdaptive : histAdaptive)
      : (liveAdaptive ?? histAdaptive);
  const hud = useMemo(
    () => resolveArbHudState(activeCurrent, points, hoverTime),
    [activeCurrent, points, hoverTime],
  );

  const bounds: ArbConfigBounds = useMemo(() => {
    const minQuoteA = selectedRow?.a.minQuote ?? 10;
    const minQuoteB = selectedRow?.b.minQuote ?? 10;
    const minFloor = arbMinOrderFloorUsd(minQuoteA, minQuoteB, config);
    const liveBounds = buildArbConfigBounds(config, livePerTradeUsd, liveSlippageBps, minFloor);
    return selectedRow ? liveBounds : (history?.symbol === targetKey ? history.configBounds : liveBounds);
  }, [history, targetKey, selectedRow, config, livePerTradeUsd, liveSlippageBps]);

  if (!candidates.length || !selectedRow) {
    return null;
  }

  const effEntryUpper = Math.max(bounds.maxEntryBps, (hud.entryBpsRich ?? 0) * 1.15, 25);
  const effClipCap = Math.max(10, Math.min(bounds.clipUsd, bounds.livePerTradeUsd, bounds.maxPairNotionalUsd));
  const summary = history?.symbol === targetKey ? history.summary : null;
  const xFrom = history?.symbol === targetKey ? history.from : Date.now() - hours * 3_600_000;
  const xTo = history?.symbol === targetKey ? history.to : Date.now();
  const hudWarming = !activeCurrent && !points.length;

  return (
    <section className="panel vl-arb-viz" aria-label="配对自适应参数演化示波器">
      <div className="vl-arb-viz-top">
        <div className="vl-arb-viz-headline">
          <div className="vl-arb-viz-title">
            <Sparkles size={16} className="vl-arb-viz-icon" aria-hidden="true" />
            <h2>自适应参数量化示波器</h2>
            <Badge tone={hudWarming ? '' : hud.ready ? 'ok' : hud.blockedReason?.includes('growthMode') ? 'bad' : 'warn'}>
              {hudWarming ? '参数预热中' : hud.ready ? '自适应就绪' : '当前受阻'}
            </Badge>
            <Badge tone={hud.mode === 'hover' ? 'info' : ''}>
              {hud.mode === 'hover' ? <><Crosshair size={11} aria-hidden="true" /> 历史回放 {hud.at ? formatStamp(hud.at) : '—'}</> : `实时快照 ${hud.at ? formatStamp(hud.at) : '—'}`}
            </Badge>
            <Badge>{regimeLabelOf(hud.regime, regimeNames)}{hud.fallback ? '（全天回退）' : ''}</Badge>
            {hud.smoothed ? <Badge tone="info">EMA 平滑中</Badge> : null}
          </div>
          <div className="vl-arb-viz-controls">
            <div className="vl-seg" role="group" aria-label="演化时间窗">
              {HOURS_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={hours === opt.value}
                  onClick={() => changeDisplay({ hours: opt.value })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={loading || !targetKey}
              onClick={() => void fetchHistory(targetKey, hours, scopeKey)}
            >
              {loading ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}
              刷新轨迹
            </button>
          </div>
        </div>

        <div className="vl-arb-pair-rail" role="tablist" aria-label="切换监控配对">
          {railCandidates.map(row => {
            const active = row.key === selectedRow.key;
            const rAdapt = row.adaptive;
            return (
              <button
                key={row.key}
                type="button"
                role="tab"
                aria-selected={active}
                className={`vl-arb-pair-pill${active ? ' active' : ''}`}
                onClick={() => onSelectKey(row.key)}
              >
                <span className={`vl-arb-dot${!rAdapt ? '' : rAdapt.ready ? ' ok' : rAdapt.blockedReason?.includes('growthMode') ? ' bad' : ' warn'}`} />
                <b>{row.symbol}</b>
                <small>{venueShort(row.a.venue)}↔{venueShort(row.b.venue)}</small>
                <em>{!rAdapt ? '预热中' : rAdapt.breakdown ? `${plain(rAdapt.entryBpsRich)}/${plain(rAdapt.entryBpsCheap)}` : '受阻'}</em>
              </button>
            );
          })}
          {selectedCandidates.length > 0 && selectedCandidates.length < candidates.length ? (
            <button
              type="button"
              className="vl-arb-rail-toggle"
              onClick={() => changeDisplay({ showAllRail: !showAllRail })}
            >
              {showAllRail ? `只看已启用 (${selectedCandidates.length})` : `全部候选 (${candidates.length})`}
            </button>
          ) : null}
        </div>
      </div>

      {!hud.ready && hud.blockedReason ? (
        <div className="vl-arb-viz-alert">
          <Callout tone={hud.blockedReason.includes('growthMode') ? 'error' : 'warning'} role="status">
            <AlertTriangle size={14} aria-hidden="true" /> {hud.blockedReason}
          </Callout>
        </div>
      ) : null}

      <div className="vl-arb-hud-grid" aria-label="核心自适应参数 HUD 仪表">
        <ArbGaugeCard
          title="卖 A 入场阈值 (Rich)"
          valueText={plain(hud.entryBpsRich)}
          unit="bps"
          subText={hud.breakdown ? `资金费倾斜 ${signedBps(hud.breakdown.fundingTiltRichBps)} · 区间 [${bounds.minEntryBps}, ${bounds.maxEntryBps}]` : hudWarming ? '参数预热中…' : '当前点受阻无拆解'}
          value={hud.entryBpsRich}
          min={bounds.minEntryBps}
          max={effEntryUpper}
          tone="accent"
        />
        <ArbGaugeCard
          title="买 A 入场阈值 (Cheap)"
          valueText={plain(hud.entryBpsCheap)}
          unit="bps"
          subText={hud.breakdown ? `资金费倾斜 ${signedBps(hud.breakdown.fundingTiltCheapBps)} · 样本 ${hud.samples}` : hudWarming ? '参数预热中…' : '当前点受阻无拆解'}
          value={hud.entryBpsCheap}
          min={bounds.minEntryBps}
          max={effEntryUpper}
          tone="emerald"
        />
        <ArbGaugeCard
          title={bounds.profile === 'l2_band' ? '对侧双轨出场线' : '回归过冲出场 & 止损'}
          valueText={hud.exitBpsRich === null ? '—' : bps(hud.exitBpsRich)}
          unit="bps (卖A)"
          subText={
            bounds.profile === 'l2_band'
              ? `买A ${bps(hud.exitBpsCheap)} · 纯双轨（仅对侧减仓/翻仓，无止损与超时）`
              : hud.stopBps !== null
                ? `买A ${bps(hud.exitBpsCheap)} · 止损 ${plain(hud.stopBps, 0)} · ≤${hud.maxHoldMinutesRich ?? '—'}/${hud.maxHoldMinutesCheap ?? '—'}m`
                : '止损与最长持仓待就绪'
          }
          value={hud.exitBpsRich}
          min={bounds.minExitBps}
          max={Math.max(bounds.minExitBps + 4, bounds.maxExitBps)}
          tone="purple"
          bipolar
        />
        <ArbGaugeCard
          title="动态切片 & 保护滑点"
          valueText={hud.clipUsd === null ? '—' : usd(hud.clipUsd, 0)}
          unit="USD"
          subText={
            bounds.openMode === 'sequential'
              ? `顺序模式（按实盘限价 ${bounds.liveSlippageBps} bps）· 底线 ${bounds.minFloorUsd}`
              : hud.iocSlippageBps !== null
                ? `IOC 保护滑点 ${plain(hud.iocSlippageBps)} bps（实盘上限 ${bounds.liveSlippageBps}）`
                : `最小底线 ${bounds.minFloorUsd} USD`
          }
          value={hud.clipUsd}
          min={0}
          max={effClipCap}
          tone="warning"
        />
      </div>

      <ArbFormulaBar hud={hud} maxFundingTiltBps={bounds.maxFundingTiltBps} />

      <div className="vl-arb-viz-canvas">
        {error ? <Callout tone="warning" role="status">{error}{history ? '，仍显示该窗口上次成功读取的轨迹' : ''}</Callout> : null}
        {error && !history ? null : loading && !points.length ? (
          <div className="vl-arb-viz-loading"><LoaderCircle size={16} className="spin" aria-hidden="true" /> 正在因果重放 {hours} 小时参数轨迹…</div>
        ) : (
          <ArbOscilloscopeCharts
            points={points}
            configBounds={bounds}
            from={xFrom}
            to={xTo}
            regimeNames={regimeNames}
            hover={hover}
            labelPrefix={selectedRow.symbol}
          />
        )}
        {summary && history?.symbol === targetKey ? (
          <ArbSummaryFooter
            summary={summary}
            configBounds={bounds}
            sampleCount={history.sampleCount}
            telemetryTrades24h={history.telemetryTrades24h}
            note={`${history.note} 重算周期 ${history.refreshSec}s，当前画布步长 ${formatStepText(history.evalStepMs)}。`}
          />
        ) : null}
      </div>
    </section>
  );
}
