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
  DiscoveredSourceView,
  ExternalArbLookbackDays,
  ExternalArbRange,
  ExternalArbReport,
  ExternalArbScope,
  ExternalArbSnapshotNote,
  ExternalArbStrategy,
  ExternalArbVenueBreakdown,
  OnchainProtocolBreakdown,
  SyncCursorRecord,
  SyncStreamStatus,
  WatchWalletView,
} from '../../../src/service/analytics/external-arb/types.ts';
import { fixedAxis, niceAxis } from '../svg-plot-geometry.ts';

export type {
  AnalyticsExportFormat,
  AnalyticsExportKind,
  AnalyticsOverviewReport,
  AnalyticsRange,
  DataQualityLevel,
  DiscoveredSourceView,
  ExternalArbLookbackDays,
  ExternalArbRange,
  ExternalArbReport,
  ExternalArbScope,
  ExternalArbSnapshotNote,
  ExternalArbStrategy,
  ExternalArbVenueBreakdown,
  ModuleExecutionQualityRow,
  OnchainProtocolBreakdown,
  PortfolioDailyPoint,
  StrategyAttributionRow,
  SyncCursorRecord,
  SyncStreamStatus,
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

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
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
  return Math.trunc(value).toLocaleString('en-US');
}

export function formatQty(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function formatSignedQty(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : value < 0 ? '-' : '';
  return `${sign}${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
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
  const shifted = new Date(time + 8 * 3_600_000);
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${m}/${d}`;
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
