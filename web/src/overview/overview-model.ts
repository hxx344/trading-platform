// 总览驾驶舱与一键全局急停的前端纯数据模型与格式化工具（无 DOM 依赖，可供 Node 单测直接验证）。
import type {
  GlobalRiskOverview,
  L205OverviewSummary,
  RiskLevel,
  StrategyRunState,
} from '../../../src/service/global-risk.ts';
import type {
  KillSwitchEvent,
  KillSwitchEventStatus,
  KillSwitchModuleResult,
  KillSwitchModuleStatus,
} from '../../../src/service/kill-switch.ts';

export type {
  GlobalRiskOverview,
  KillSwitchEvent,
  KillSwitchEventStatus,
  KillSwitchModuleResult,
  KillSwitchModuleStatus,
  L205OverviewSummary,
  RiskLevel,
  StrategyRunState,
};

export const OVERVIEW_PATH = '/api/risk/overview';
export const KILL_SWITCH_PATH = '/api/risk/kill-switch';
export const L205_RISK_PATH = '/api/risk/l205';
export const KILL_SWITCH_PHRASE = 'EMERGENCY-STOP';
export const OVERVIEW_REFRESH_MS = 5_000;
export const OVERVIEW_TIMEOUT_MS = 10_000;
export const KILL_SWITCH_TIMEOUT_MS = 28_000;
export const MAX_KILL_SWITCH_REASON = 160;

const USD_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 0 });
const USD_FIXED2_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 });
const PCT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 1 });
const PCT_SIGNED_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 1, signDisplay: 'exceptZero' });

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `$${USD_FMT.format(value)}`;
}

/** 总览驾驶舱统一固定两位小数美元展示（$1,234.50）。 */
export function formatUsd2(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `$${USD_FIXED2_FMT.format(value)}`;
}

export function formatSignedUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value === 0) return '$0';
  const sign = value > 0 ? '+' : '-';
  return `${sign}$${USD_FMT.format(Math.abs(value))}`;
}

/** 总览驾驶舱统一固定两位小数正负美元展示（+$1,234.50 / -$1,234.50 / $0.00）。 */
export function formatSignedUsd2(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (Math.abs(value) < 0.005) return '$0.00';
  const sign = value > 0 ? '+' : '-';
  return `${sign}$${USD_FIXED2_FMT.format(Math.abs(value))}`;
}

export function formatSignedDelta(value: number | null | undefined): string {
  return formatSignedUsd2(value);
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${PCT_FMT.format(value)}%`;
}

export function formatSignedPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${PCT_SIGNED_FMT.format(value)}%`;
}

export function formatHealthFactor(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

export const RISK_LEVEL_LABELS: Readonly<Record<RiskLevel, string>> = {
  normal: '正常',
  warn: '预警',
  danger: '高危',
};

export const GATE_ACCOUNT_MODE_LABELS: Readonly<Record<string, string>> = {
  'unified-multi': '统一多币种',
  'unified-portfolio': '统一组合',
  'unified-single': '统一单币种',
  classic: '经典永续',
  crossex: 'CrossEx 独立池',
};

export const MARGIN_REUSE_SOURCE_LABELS: Readonly<Record<string, string>> = {
  crossex: '复用 CrossEx',
  'asset:gate': '复用资产只读',
};

export function formatVenueModeLabel(accountMode: string | null | undefined): string | null {
  if (!accountMode) return null;
  return GATE_ACCOUNT_MODE_LABELS[accountMode] ?? accountMode;
}

export function formatMarginReuseLabel(reuseSource: string | null | undefined): string | null {
  if (!reuseSource) return null;
  return MARGIN_REUSE_SOURCE_LABELS[reuseSource] ?? reuseSource;
}

export const STRATEGY_STATE_LABELS: Readonly<Record<StrategyRunState, string>> = {
  running: '运行中',
  paused: '已暂停',
  stopped: '已停机',
  error: '异常',
  attention: '待人工',
  idle: '空闲',
};

export const KILL_MODULE_STATUS_LABELS: Readonly<Record<KillSwitchModuleStatus, string>> = {
  paused: '已暂停',
  cancelled: '已撤单',
  idle: '空闲',
  failed: '失败',
  unknown: '未知',
};

export const KILL_EVENT_STATUS_LABELS: Readonly<Record<KillSwitchEventStatus, string>> = {
  in_progress: '执行中',
  completed: '全部确认停止',
  partial: '部分未确认',
  failed: '执行失败',
  unknown: '状态未知',
};

export function isConfirmPhraseReady(input: string): boolean {
  return input.trim() === KILL_SWITCH_PHRASE;
}

export function buildKillSwitchBody(params: {
  confirmPhrase: string;
  requestId: string;
  reason?: string;
  modules?: readonly string[] | null;
}): {
  confirmPhrase: string;
  requestId: string;
  reason?: string;
  modules?: string[];
} {
  const trimmedReason = (params.reason ?? '').trim().slice(0, MAX_KILL_SWITCH_REASON);
  const cleanedModules = params.modules && params.modules.length > 0 ? [...params.modules] : undefined;
  return {
    confirmPhrase: params.confirmPhrase.trim(),
    requestId: params.requestId,
    ...(trimmedReason ? { reason: trimmedReason } : {}),
    ...(cleanedModules ? { modules: cleanedModules } : {}),
  };
}

export function unresolvedKillSwitchModules(event: KillSwitchEvent | null | undefined): string[] {
  if (!event) return [];
  return event.modules
    .filter(item => item.status === 'failed' || item.status === 'unknown')
    .map(item => item.module);
}

type JsonObj = Record<string, unknown>;
const isObj = (v: unknown): v is JsonObj => v !== null && typeof v === 'object' && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 将外部 GET /api/risk/l205 响应归一为与 overview.l205 完全一致的只读视图（兼容缺席平滑降级）。 */
export function parseExternalL205(raw: unknown): L205OverviewSummary | null {
  if (!isObj(raw)) return null;
  const hasContract = Array.isArray(raw.conflicts)
    || Array.isArray(raw.claims)
    || Array.isArray(raw.providers)
    || typeof raw.failClosed === 'boolean';
  if (!hasContract) return null;
  const providers = Array.isArray(raw.providers) ? raw.providers.filter(isObj) : [];
  const claims = Array.isArray(raw.claims) ? raw.claims : [];
  const quotas = Array.isArray(raw.quotas) ? raw.quotas : [];
  const rawConflicts = Array.isArray(raw.conflicts) ? raw.conflicts.filter(isObj) : [];
  return {
    available: true,
    updatedAt: numOrNull(raw.updatedAt),
    failClosed: raw.failClosed === true,
    degradedProviderCount: providers.filter(p => p.status !== 'ok').length,
    providerCount: providers.length,
    claimCount: claims.length,
    conflictCount: rawConflicts.length,
    quotaCount: quotas.length,
    activeReservationCount: numOrNull(raw.activeReservationCount) ?? 0,
    conflicts: rawConflicts.slice(0, 12).map(c => {
      const k = strOrNull(c.kind);
      return {
        kind: k === 'overlap' || k === 'provider_fault' || k === 'quota_exceeded' ? k : 'other',
        venue: strOrNull(c.venue) ?? 'unknown',
        accountMasked: strOrNull(c.accountMasked),
        symbol: strOrNull(c.symbol) ?? 'UNKNOWN',
        modules: Array.isArray(c.modules) ? c.modules.filter((m): m is string => typeof m === 'string').slice(0, 6) : [],
        reason: strOrNull(c.reason) ?? '存在同账户标的占用冲突',
      };
    }),
  };
}

export function effectiveL205(overview: GlobalRiskOverview, external: L205OverviewSummary | null): L205OverviewSummary {
  if (overview.l205.available) return overview.l205;
  if (external && external.available) return external;
  return overview.l205;
}

export function effectiveOverallLevel(overview: GlobalRiskOverview, l205: L205OverviewSummary): RiskLevel {
  if (overview.overallLevel === 'danger') return 'danger';
  if (l205.available && (l205.conflictCount > 0 || l205.failClosed)) return 'danger';
  if (overview.overallLevel === 'warn') return 'warn';
  if (l205.available && l205.degradedProviderCount > 0) return 'warn';
  return 'normal';
}

export type OverviewStrategyItem = GlobalRiskOverview['strategies'][number];

/** 策略卡是否属于异常/待关注状态（模拟/观察模块不计入实盘异常）。 */
export function isAbnormalStrategy(item: OverviewStrategyItem): boolean {
  if (item.simulated) return false;
  return item.level === 'danger'
    || item.level === 'warn'
    || item.state === 'error'
    || item.state === 'attention'
    || item.attentionCount > 0
    || item.pendingCount > 0;
}

/** 策略卡默认风险排序权重（数值越小越靠前）：高危待人工 > 高危运行 > 故障/待人工 > 警告/未决 > 运行中 > 暂停 > 空闲 > 模拟。 */
export function strategyRiskRank(item: OverviewStrategyItem): number {
  if (item.simulated) return 7;
  const needsAttention = item.state === 'error' || item.state === 'attention' || item.attentionCount > 0;
  if (item.level === 'danger' && needsAttention) return 0;
  if (item.level === 'danger') return 1;
  if (needsAttention) return 2;
  if (item.level === 'warn' || item.pendingCount > 0) return 3;
  if (item.state === 'running') return 4;
  if (item.state === 'paused') return 5;
  return 6;
}

export type OverviewDefiHealthItem = GlobalRiskOverview['risk']['defiHealth'][number];

/** 按严重度优先（danger > warn > normal）、同水位按最小健康因子选取最危险 DeFi 仓位，防止 HF 为 null 的高危项被正常仓位掩盖。 */
export function pickWorstDefiPosition(items: readonly OverviewDefiHealthItem[]): OverviewDefiHealthItem | null {
  if (items.length === 0) return null;
  const rank: Record<RiskLevel, number> = { normal: 0, warn: 1, danger: 2 };
  let worst = items[0]!;
  for (let i = 1; i < items.length; i++) {
    const item = items[i]!;
    const levelDiff = rank[item.level] - rank[worst.level];
    if (levelDiff > 0) {
      worst = item;
      continue;
    }
    if (levelDiff === 0) {
      const itemHf = item.healthFactor !== null && Number.isFinite(item.healthFactor) ? item.healthFactor : Number.POSITIVE_INFINITY;
      const worstHf = worst.healthFactor !== null && Number.isFinite(worst.healthFactor) ? worst.healthFactor : Number.POSITIVE_INFINITY;
      if (itemHf < worstHf) {
        worst = item;
      }
    }
  }
  return worst;
}

/** 总览驾驶舱策略矩阵按风险水位置顶稳定排序（UX-4）。 */
export function sortStrategiesByRisk(strategies: readonly OverviewStrategyItem[]): OverviewStrategyItem[] {
  return strategies
    .map((item, index) => ({ item, index, rank: strategyRiskRank(item) }))
    .sort((a, b) => (
      a.rank - b.rank
      || (b.item.attentionCount - a.item.attentionCount)
      || (b.item.pendingCount - a.item.pendingCount)
      || (a.index - b.index)
    ))
    .map(entry => entry.item);
}
