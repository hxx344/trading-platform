import { canRoundScaled, groupPositiveInt } from '../shared/fast-format.ts';
// 策略归因与组合绩效前端纯模型（无 DOM 依赖，可供单测与页面复用）。
import type {
  AnalyticsExportFormat,
  AnalyticsExportKind,
  AnalyticsOverviewReport,
  AnalyticsRange,
  DataQualityLevel,
  ModuleExecutionQualityRow,
  PortfolioDailyPoint,
  StrategyAttributionRow,
} from '../../../src/service/analytics/types.ts';
import type {
  CalibrationCompleteness,
  DiscoveredSourceView,
  ExternalArbCalibrationSummary,
  ExternalArbLookbackDays,
  ExternalArbRange,
  ExternalArbReport,
  ExternalArbScope,
  ExternalArbSnapshotNote,
  ExternalArbStrategy,
  ExternalArbVenueBreakdown,
  HyperliquidWalletCalibrationView,
  LighterWalletCalibrationView,
  MartingaleRiskLevel,
  OnchainProtocolBreakdown,
  SpotPerpMatchedPair,
  SyncCursorRecord,
  SyncStreamStatus,
  VariationalSettlementPoolView,
  WatchWalletView,
} from '../../../src/service/analytics/external-arb/types.ts';
import { fixedAxis, niceAxis } from '../svg-plot-geometry.ts';

export type {
  AnalyticsExportFormat,
  AnalyticsExportKind,
  AnalyticsOverviewReport,
  AnalyticsRange,
  CalibrationCompleteness,
  DataQualityLevel,
  DiscoveredSourceView,
  ExternalArbCalibrationSummary,
  ExternalArbLookbackDays,
  ExternalArbRange,
  ExternalArbReport,
  ExternalArbScope,
  ExternalArbSnapshotNote,
  ExternalArbStrategy,
  ExternalArbVenueBreakdown,
  HyperliquidWalletCalibrationView,
  LighterWalletCalibrationView,
  MartingaleRiskLevel,
  ModuleExecutionQualityRow,
  OnchainProtocolBreakdown,
  PortfolioDailyPoint,
  SpotPerpMatchedPair,
  StrategyAttributionRow,
  SyncCursorRecord,
  SyncStreamStatus,
  VariationalSettlementPoolView,
  WatchWalletView,
};

export const ANALYTICS_REFRESH_MS = 30_000;
export const ANALYTICS_TIMEOUT_MS = 12_000;

export const ANALYTICS_RANGE_OPTIONS: ReadonlyArray<{ value: AnalyticsRange; label: string }> = [
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: '90d', label: '近 90 天' },
  { value: 'all', label: '全部' },
];

export const QUALITY_LABELS: Record<DataQualityLevel, string> = {
  complete: '完整',
  partial: '部分口径',
  unavailable: '无数据',
};

export const COMPLETENESS_LABELS: Record<CalibrationCompleteness, string> = {
  complete: '全树完整',
  incomplete: '部分残缺 (L093)',
};

export const COMPLETENESS_TONES: Record<CalibrationCompleteness, 'complete' | 'partial'> = {
  complete: 'complete',
  incomplete: 'partial',
};

export const MARTINGALE_RISK_LABELS: Record<MartingaleRiskLevel, string> = {
  none: '有界正常',
  watch: '观察提示 (>1.25x)',
  critical: '高危马丁警告 (>3.0x)',
};

export const MARTINGALE_RISK_TONES: Record<MartingaleRiskLevel, 'complete' | 'partial' | 'danger'> = {
  none: 'complete',
  watch: 'partial',
  critical: 'danger',
};

export function classifyMartingaleRisk(
  potentialLeverage: number | null | undefined,
  restingOpenOrdersUsd = 0,
  equityUsd: number | null | undefined = null,
): MartingaleRiskLevel {
  if (restingOpenOrdersUsd > 0 && (equityUsd === null || equityUsd === undefined || equityUsd <= 0)) {
    return 'critical';
  }
  if (potentialLeverage === null || potentialLeverage === undefined) return 'none';
  if (!Number.isFinite(potentialLeverage) || potentialLeverage > 3.0) return 'critical';
  if (potentialLeverage > 1.25) return 'watch';
  return 'none';
}

export function formatLeverageMultiple(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined) return '—';
  if (!Number.isFinite(value)) return '∞x';
  return `${formatEnUsNonNegative(Math.abs(value), digits)}x`;
}

export function summarizeCalibrationCounts(calibration?: ExternalArbCalibrationSummary | null): {
  totalItems: number;
  hlCount: number;
  lighterCount: number;
  variationalPoolCount: number;
  riskAlertCount: number;
} {
  if (!calibration) {
    return { totalItems: 0, hlCount: 0, lighterCount: 0, variationalPoolCount: 0, riskAlertCount: 0 };
  }
  const hlCount = calibration.hyperliquid.length;
  const lighterCount = calibration.lighter.length;
  const variationalPoolCount = calibration.variationalPools.length;
  let riskAlertCount = 0;
  for (const h of calibration.hyperliquid) {
    if (h.completeness === 'incomplete') riskAlertCount += 1;
    if (h.martingaleRisk === 'critical' || h.martingaleRisk === 'watch') riskAlertCount += 1;
    if (h.spotPerpIllusion) riskAlertCount += 1;
  }
  for (const l of calibration.lighter) {
    if (l.completeness === 'incomplete') riskAlertCount += 1;
    if (l.subaccountLossConcealment) riskAlertCount += 1;
  }
  for (const v of calibration.variationalPools) {
    if (v.completeness === 'incomplete') riskAlertCount += 1;
  }
  return {
    totalItems: hlCount + lighterCount + variationalPoolCount,
    hlCount,
    lighterCount,
    variationalPoolCount,
    riskAlertCount,
  };
}

export function analyticsOverviewPath(range: AnalyticsRange): string {
  return `/api/analytics/overview?range=${encodeURIComponent(range)}`;
}

export function analyticsExternalArbPath(range: ExternalArbRange): string {
  return `/api/analytics/external-arb?range=${encodeURIComponent(range)}`;
}

export function analyticsExportUrl(
  kind: AnalyticsExportKind,
  range: ExternalArbRange,
  format: AnalyticsExportFormat,
): string {
  return `/api/analytics/export?kind=${encodeURIComponent(kind)}&range=${encodeURIComponent(range)}&format=${encodeURIComponent(format)}`;
}

export function analyticsExportFilename(
  kind: AnalyticsExportKind,
  range: ExternalArbRange,
  format: AnalyticsExportFormat,
): string {
  return `analytics-${kind}-${range}.${format}`;
}

export function valueTone(value: number | null | undefined): 'up' | 'down' | '' {
  if (value === null || value === undefined || !Number.isFinite(value) || value === 0) return '';
  return value > 0 ? 'up' : 'down';
}

const EN_US_INT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const EN_US_FIXED_FMTS = new Map<number, Intl.NumberFormat>();
const POW10 = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000] as const;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function formatEnUsNonNegative(abs: number, digits: number): string {
  if (Number.isInteger(digits) && digits >= 0 && digits <= 6 && abs < 1e12) {
    const scale = POW10[digits]!;
    const scaled = abs * scale;
    if (canRoundScaled(scaled)) {
      const rounded = Math.round(scaled);
      if (digits === 0) return groupPositiveInt(rounded);
      const whole = Math.trunc(rounded / scale);
      const frac = rounded - whole * scale;
      const fracStr = digits === 2 ? pad2(frac) : String(frac).padStart(digits, '0');
      return `${groupPositiveInt(whole)}.${fracStr}`;
    }
  }
  let fmt = EN_US_FIXED_FMTS.get(digits);
  if (!fmt) {
    fmt = new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    EN_US_FIXED_FMTS.set(digits, fmt);
  }
  return fmt.format(abs);
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  return `${sign}$${formatEnUsNonNegative(Math.abs(value), 2)}`;
}

export function formatSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}$${formatEnUsNonNegative(Math.abs(value), 2)}`;
}

export function formatDrawdownRecoveryTag(
  portfolio: Pick<AnalyticsOverviewReport['portfolio'], 'maxDrawdownPct' | 'maxDrawdownRecoveredDate'>,
): string {
  if (portfolio.maxDrawdownRecoveredDate) {
    return `已修复 ${portfolio.maxDrawdownRecoveredDate.slice(5)}`;
  }
  if (portfolio.maxDrawdownPct === null || !Number.isFinite(portfolio.maxDrawdownPct)) {
    return '—';
  }
  if (portfolio.maxDrawdownPct >= 0) {
    return '无回撤';
  }
  return '尚未修复';
}

export function formatPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value.toFixed(digits)}%`;
}

export function formatSignedPct(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(digits)}%`;
}

/** 将 0..1 比率格式化为百分比（如 0.625 -> 62.5%）。 */
export function formatRatioPct(ratio: number | null | undefined, digits = 1): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio * 100).toFixed(digits)}%`;
}

export function formatRatioNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(digits);
}

export function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 1_000) return `${(value / 1_000).toFixed(2)} s`;
  return `${value.toFixed(value >= 100 ? 0 : 1)} ms`;
}

export function formatBps(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)} bps`;
}

export function formatInt(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const trunc = Math.trunc(value);
  const abs = Math.abs(trunc);
  if (abs < 1e12) {
    return `${trunc < 0 ? '-' : ''}${groupPositiveInt(abs)}`;
  }
  return EN_US_INT_FMT.format(trunc);
}

export function formatQty(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const formatted = formatEnUsNonNegative(Math.abs(value), digits);
  const sign = value < 0 && /[1-9]/.test(formatted) ? '-' : '';
  return `${sign}${formatted}`;
}

export function formatSignedQty(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${formatEnUsNonNegative(Math.abs(value), digits)}`;
}

export function formatAxisUsd(value: number): string {
  if (!Number.isFinite(value)) return '';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(abs >= 10_000_000 ? 1 : 2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(abs >= 100_000 ? 0 : 1)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

export function formatAxisPct(value: number): string {
  if (!Number.isFinite(value)) return '';
  if (Math.abs(value) < 1e-6) return '0%';
  return `${value.toFixed(Math.abs(value) < 1 ? 2 : 1)}%`;
}

export function shortDayLabel(time: number): string {
  if (!Number.isFinite(time)) return '—';
  const totalDays = Math.floor((time + 8 * 3_600_000) / 86_400_000);
  const z = totalDays + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1_460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const day = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  return `${pad2(month)}/${pad2(day)}`;
}

export function computeEquityAxis(series: readonly PortfolioDailyPoint[]) {
  if (series.length === 0) return { domain: [0, 1] as [number, number], ticks: [0, 1] };
  let min = Infinity;
  let max = -Infinity;
  for (const pt of series) {
    if (pt.equityUsd < min) min = pt.equityUsd;
    if (pt.equityUsd > max) max = pt.equityUsd;
  }
  const span = max - min;
  const pad = span > 0 ? span * 0.08 : Math.max(Math.abs(min) * 0.03, 1);
  return niceAxis(min - pad, max + pad, 4);
}

export function computeDrawdownAxis(series: readonly PortfolioDailyPoint[]) {
  let minPct = 0;
  for (const pt of series) {
    if (pt.drawdownPct !== null && pt.drawdownPct < minPct) {
      minPct = pt.drawdownPct;
    }
  }
  const floor = minPct < 0 ? minPct * 1.15 : -1;
  return fixedAxis(floor, 0, 4);
}

export function computeXDomain(series: readonly PortfolioDailyPoint[]): [number, number] {
  if (series.length === 0) return [0, 1];
  const start = series[0]!.time;
  const end = series[series.length - 1]!.time;
  if (end <= start) return [start - 86_400_000, start + 86_400_000];
  return [start, end];
}

export function filterAttributionRows(
  rows: readonly StrategyAttributionRow[],
  showAll: boolean,
): StrategyAttributionRow[] {
  return showAll ? [...rows] : rows.filter(r => r.enabled);
}

export function filterExecutionRows(
  rows: readonly ModuleExecutionQualityRow[],
  showAll: boolean,
): ModuleExecutionQualityRow[] {
  return showAll ? [...rows] : rows.filter(r => r.enabled);
}
