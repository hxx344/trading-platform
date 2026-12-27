// 策略级归因分析、组合绩效与统一执行质量共享类型及基础纯工具（docs/analytics.md）。
// - 纯本地只读聚合，不发起外网请求，不修改任何现有交易主库表结构
// - 任一模块未记录的分项诚实输出 null，并在 dataQuality / notes 注明口径，绝不编造或静默填 0 冒充实测
import { anySignal } from '../../any-signal.mjs';
import { redactClientAddresses, redactDiagnostic } from '../../redact-diagnostic.ts';
import type { ExternalArbOverviewBadge, ExternalArbRange } from './external-arb/types.ts';

export const ANALYTICS_RANGES = ['7d', '30d', '90d', 'all'] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export const ANALYTICS_EXPORT_KINDS = ['attribution', 'daily', 'execution', 'external-arb', 'positions'] as const;
export type AnalyticsExportKind = (typeof ANALYTICS_EXPORT_KINDS)[number];

export const ANALYTICS_EXPORT_FORMATS = ['csv', 'json'] as const;
export type AnalyticsExportFormat = (typeof ANALYTICS_EXPORT_FORMATS)[number];

export const ANALYTICS_MODULE_KEYS = [
  'oil',
  'hynix',
  'goldoil',
  'native-spread',
  'crossex',
  'exdiv-arb',
  'exdiv-bitget-koru',
  'apyx-exec',
  'apyx-flash-loop',
  'options',
  'fundingbook',
  'mev',
  'dex-live',
  'dex-scalp',
  'dex-maker',
  'ant-arb',
  'apyx-onchain-arb',
] as const;
export type AnalyticsModuleKey = (typeof ANALYTICS_MODULE_KEYS)[number];

export type DataQualityLevel = 'complete' | 'partial' | 'unavailable';

export interface AnalyticsDataQuality {
  partial: boolean;
  missingSources: string[];
  notes: string[];
}

export interface PaperVsLiveComparison {
  paperNetPnlUsd: number | null;
  liveNetPnlUsd: number | null;
  paperTradeCount: number | null;
  liveTradeCount: number | null;
  /** 实盘净盈亏 - 模拟/观察盘净盈亏；仅当两者均有有限值时计算，否则为 null。 */
  deltaUsd: number | null;
  note: string;
}

export interface CapitalEfficiency {
  trades: number;
  principalUsd: number;
  averageUsd: number;
  peakUsd: number;
  capitalDays: number;
  dailyPer10k: number;
  simpleAnnualPct: number;
  returnPct: number;
  realizedDrawdownUsd: number;
  netUsd: number;
}

export interface OilAccountSettlement {
  account: string;
  contract: string;
  start: number | null;
  through: number | null;
  realized: string | null;
  feeCost: string | null;
  funding: string | null;
  unassigned: string | null;
  note: string;
}

export interface StrategyLegBalance {
  references?: string[];
  account: string;
  contract: string;
  side: 'long' | 'short';
  held: string;
  cost: number | null;
  grossUsd: number | null;
  turnoverUsd: number | null;
  uncertain: boolean;
}

export interface SharedHolding {
  account: string;
  contract: string;
  side: 'long' | 'short';
  oil: string;
  goldoil: string;
  actual: string | null;
  external: string | null;
  uncertain: boolean;
  sampledAt: number | null;
}

/**
 * 策略级 PnL 归因口径：
 * - grossPnlUsd：扣手续费与资金费前的已实现交易毛盈亏（正盈利、负亏损）
 * - feesUsd：手续费/燃气/贿赂成本（正数表示支出成本，负数表示净返佣）
 * - fundingUsd：资金费净收支（正数表示收取，负数表示支付）
 * - slippageUsd：已实现美元滑点成本（仅当账本单独记录美元滑点时输出；仅记录 bps 的模块输出 null）
 * - netPnlUsd：已实现净盈亏（满足 gross + funding - fees 口径或直接取模块权威净值）
 */
export interface StrategyAttributionRow {
  balances?: StrategyLegBalance[];
  efficiency?: CapitalEfficiency;
  turnoverUsd?: number | null;
  afterFeesUsd?: number | null;
  unrealizedUsd?: number | null;
  marginUsd?: number | null;
  sampledAt?: number;
  module: AnalyticsModuleKey;
  label: string;
  href: string;
  enabled: boolean;
  paperOnly: boolean;
  grossPnlUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  slippageUsd: number | null;
  netPnlUsd: number | null;
  tradeCount: number | null;
  winCount: number | null;
  /** 0..1 胜率（仅当 tradeCount > 0 且 winCount 已知时计算，否则 null）。 */
  winRate: number | null;
  paperVsLive: PaperVsLiveComparison | null;
  dataQuality: DataQualityLevel;
  notes: string[];
}

export interface AttributionTotals {
  grossPnlUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  slippageUsd: number | null;
  netPnlUsd: number | null;
  tradeCount: number | null;
  winCount: number | null;
  winRate: number | null;
  coveredModules: number;
  totalEnabledModules: number;
  excludedPaperModules: string[];
  partial: boolean;
  notes: string[];
}

export interface AttributionReport {
  sharedHoldings?: SharedHolding[];
  oilSettlements?: OilAccountSettlement[];
  generatedAt: number;
  range: AnalyticsRange;
  windowStartMs: number | null;
  windowEndMs: number;
  currency: 'USD';
  totals: AttributionTotals;
  modules: StrategyAttributionRow[];
  dataQuality: AnalyticsDataQuality;
}

export interface PortfolioDailyPoint {
  date: string;
  time: number;
  equityUsd: number;
  heldUsd: number | null;
  dailyReturnUsd: number | null;
  /** 百分比口径（例如 1.25 表示 +1.25%）。 */
  dailyReturnPct: number | null;
  cumReturnUsd: number | null;
  /** 百分比口径（例如 5.40 表示 +5.40%）。 */
  cumReturnPct: number | null;
  /** 非正数（<= 0，0 表示创新高）。 */
  drawdownUsd: number | null;
  /** 百分比口径非正数（<= 0，例如 -4.25 表示回撤 4.25%）。 */
  drawdownPct: number | null;
  partial: boolean;
}

export interface PortfolioMetricsReport {
  generatedAt: number;
  range: AnalyticsRange;
  windowStartMs: number | null;
  windowEndMs: number;
  available: boolean;
  imported: boolean;
  dataKind: 'personal' | 'example' | null;
  startDate: string | null;
  endDate: string | null;
  startEquityUsd: number | null;
  endEquityUsd: number | null;
  cumulativeReturnUsd: number | null;
  /** 百分比口径（例如 5.40 表示 +5.40%）。 */
  cumulativeReturnPct: number | null;
  /** 非正数（<= 0）。 */
  maxDrawdownUsd: number | null;
  /** 百分比口径非正数（<= 0）。 */
  maxDrawdownPct: number | null;
  maxDrawdownPeakDate: string | null;
  maxDrawdownTroughDate: string | null;
  maxDrawdownRecoveredDate: string | null;
  /** 年化夏普比率（365 日历年，Rf=0）；有效日收益点 < 3 或波动率为 0 时为 null。 */
  sharpeRatio: number | null;
  /** 年化索提诺比率（365 日历年，MAR=0）；有效日收益点 < 3 或无下行波动时为 null。 */
  sortinoRatio: number | null;
  validDailyReturnCount: number;
  annualizedNote: string | null;
  strategyRealizedNetPnlUsd: number | null;
  strategyRealizedNote: string | null;
  series: PortfolioDailyPoint[];
  dataQuality: AnalyticsDataQuality;
}

export interface ModuleExecutionQualityRow {
  module: AnalyticsModuleKey;
  label: string;
  href: string;
  enabled: boolean;
  orderCount: number | null;
  /** 0..1 成交率（无数据时 null）。 */
  fillRate: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  avgSlippageBps: number | null;
  /** 0..1 部分成交占比（无数据时 null）。 */
  partialFillRate: number | null;
  /** 0..1 残腿/单腿异常占比（无数据时 null）。 */
  residualLegRate: number | null;
  /** 0..1 卡单/在途未知占比（无数据时 null）。 */
  stuckOrderRate: number | null;
  dataQuality: DataQualityLevel;
  notes: string[];
}

export interface ExecutionQualitySummary {
  totalOrders: number | null;
  fillRate: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  avgSlippageBps: number | null;
  partialFillRate: number | null;
  residualLegRate: number | null;
  stuckOrderRate: number | null;
  coveredModules: number;
  totalEnabledModules: number;
}

export interface ExecutionQualityReport {
  generatedAt: number;
  range: AnalyticsRange;
  windowStartMs: number | null;
  windowEndMs: number;
  summary: ExecutionQualitySummary;
  modules: ModuleExecutionQualityRow[];
  dataQuality: AnalyticsDataQuality;
}

export interface AnalyticsOverviewReport {
  generatedAt: number;
  range: AnalyticsRange;
  windowStartMs: number | null;
  windowEndMs: number;
  portfolio: PortfolioMetricsReport;
  attribution: AttributionReport;
  execution: ExecutionQualityReport;
  externalArbSummary?: ExternalArbOverviewBadge;
  dataQuality: AnalyticsDataQuality;
}

export const DAY_MS = 86_400_000;

export function rangeDays(range: ExternalArbRange): number | null {
  if (range === '7d') return 7;
  if (range === '30d') return 30;
  if (range === '90d') return 90;
  if (range === '180d') return 180;
  if (range === '365d') return 365;
  return null;
}

export function rangeHours(range: AnalyticsRange): number {
  if (range === '7d') return 7 * 24;
  if (range === '30d') return 30 * 24;
  if (range === '90d') return 90 * 24;
  return 365 * 24;
}

export function windowBounds(range: ExternalArbRange, nowMs: number): { windowStartMs: number | null; windowEndMs: number } {
  const days = rangeDays(range);
  return {
    // 标准窗口与资产日净值同取北京时间日界，外部专项长窗口保留滚动口径。
    windowStartMs: days === null ? null : (days > 90 ? nowMs : Math.floor((nowMs + 28_800_000) / DAY_MS) * DAY_MS - 28_800_000) - days * DAY_MS,
    windowEndMs: nowMs,
  };
}

export function isAnalyticsRange(value: string): value is AnalyticsRange {
  return (ANALYTICS_RANGES as readonly string[]).includes(value);
}

export function isAnalyticsModuleKey(value: string): value is AnalyticsModuleKey {
  return (ANALYTICS_MODULE_KEYS as readonly string[]).includes(value);
}

export function isAnalyticsExportKind(value: string): value is AnalyticsExportKind {
  return (ANALYTICS_EXPORT_KINDS as readonly string[]).includes(value);
}

export function isAnalyticsExportFormat(value: string): value is AnalyticsExportFormat {
  return (ANALYTICS_EXPORT_FORMATS as readonly string[]).includes(value);
}

export type JsonObj = Record<string, unknown>;

export const isObj = (value: unknown): value is JsonObj =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// 远端 Worker 失联后仍可提供上次完整画面，供排障使用。两张统计表必须同步撤下该快照。
export function currentMevState(raw: unknown): unknown {
  if (isObj(raw) && isObj(raw.worker)) {
    const { stale, status } = raw.worker;
    if (stale === true || status === 'offline' || status === 'incompatible') {
      throw new Error('远端 Worker 已断联、协议不兼容或状态过期，等待新的完整状态');
    }
  }
  return raw;
}

export const finiteNum = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function parseDecimalNum(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export const strOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

export const round2 = (value: number): number => Math.round(value * 100) / 100;
export const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;

export function percentile(values: readonly number[], p: number): number | null {
  const valid = values.filter(v => Number.isFinite(v));
  if (valid.length === 0) return null;
  valid.sort((a, b) => a - b);
  const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil(p * valid.length) - 1));
  return round2(valid[idx]!);
}

export function meanFinite(values: readonly number[]): number | null {
  const valid = values.filter(v => Number.isFinite(v));
  if (valid.length === 0) return null;
  let total = 0;
  for (const v of valid) total += v;
  return round2(total / valid.length);
}

/**
 * 脱敏文本：剥离可能的凭据、完整钱包地址、绝对路径及过长片段，保证页面与导出零敏感泄露。
 */
export function sanitizeNote(raw: string, maxLen = 200): string {
  const collapsed = raw.replace(/[\r\n\0]+/g, ' ').trim();
  const redacted = redactClientAddresses(redactDiagnostic(collapsed))
    // 剥离完整 EVM 地址/私钥哈希、凭据键值、Bearer 令牌、标注型完整 UID 以及 Windows/POSIX 绝对路径片段
    .replace(/\b0x[0-9a-fA-F]{40,64}\b/g, '[addr]')
    .replace(/\bBearer\s+[^\s,;'"()]+/gi, 'Bearer [redacted]')
    .replace(/\b(api[_-]?key|api[_-]?secret|secret|password|passphrase|private[_-]?key|token|uid|accountId|account_id)\s*[:=]\s*[^\s,;'"()]+/gi, '$1=[redacted]')
    .replace(/[A-Za-z]:\\[^\s,;'"()]+/g, '[path]')
    .replace(/(^|[\s(])\/(?:var|etc|home|root|tmp|opt|usr|srv|Users|mnt)\/[^\s,;'"()]+/g, '$1[path]');
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

export function errorSummary(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeNote(raw || 'unknown_error', 140);
}

/**
 * 带上限的本地 IPC / 异步读取（遵守 L206：复用仓库 anySignal，并在调用完成后立即释放计时器与父信号监听）。
 */
export async function boundedLocalRead<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<T> {
  const safeTimeoutMs = Math.max(100, Math.trunc(timeoutMs));
  const done = new AbortController();
  const sig = anySignal([parentSignal, done.signal], safeTimeoutMs);
  let onAbort: (() => void) | null = null;
  try {
    return await new Promise<T>((resolve, reject) => {
      if (sig.aborted) {
        reject(sig.reason ?? new Error('aborted'));
        return;
      }
      onAbort = () => reject(sig.reason ?? new Error('aborted'));
      sig.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => fn(sig)).then(resolve, reject);
    });
  } catch (error) {
    const reason = sig.reason;
    const isTimeout = (reason instanceof DOMException && reason.name === 'TimeoutError')
      || (error instanceof DOMException && error.name === 'TimeoutError');
    if (isTimeout) {
      throw new Error(`本地读取超时（${safeTimeoutMs}ms）`);
    }
    throw error;
  } finally {
    if (onAbort) sig.removeEventListener('abort', onAbort);
    done.abort();
  }
}
