// 当日亏损熔断（docs/loss-breaker.md）的前端纯函数：接口视图校验、文案、表单到请求体的转换。不依赖 DOM。
// 视图字段与 src/service/loss-breaker.ts 的 LossBreakerView 对齐，在 web 侧单独定义以免页面随服务端内部类型漂移。
import type { RiskLevel } from '../../../src/service/global-risk.ts';
import { formatUsd } from './overview-model.ts';

export const LOSS_BREAKER_PATH = '/api/risk/loss-breaker';
export const LOSS_BREAKER_CONFIG_PATH = '/api/risk/loss-breaker/config';
export const LOSS_BREAKER_RELEASE_PATH = '/api/risk/loss-breaker/release';
export const LOSS_BREAKER_REFRESH_MS = 10_000;
export const LOSS_BREAKER_WRITE_TIMEOUT_MS = 12_000;
export const LOSS_BREAKER_MAX_LIMIT_USD = 10_000_000;

export type LossBreakerStatus = 'disabled' | 'monitoring' | 'partial' | 'tripped' | 'unknown';
export type LossBreakerCoverage = 'complete' | 'partial' | 'missing' | 'uncovered';
export type LossBreakerEventKind = 'enabled' | 'disabled' | 'limit' | 'tripped' | 'released';
export type LossGateLinkStatus = 'controlled' | 'expired' | 'uncontrolled' | 'disconnected' | 'disabled';

export interface LossBreakerSource {
  module: string;
  label: string;
  coverage: LossBreakerCoverage;
  /** 当日已实现净额，正为盈利；缺数据时为 null。 */
  netUsd: number | null;
  note: string | null;
  stale: boolean;
  asOf: number | null;
}

export interface LossBreakerEvent {
  id: string;
  at: number;
  kind: LossBreakerEventKind | string;
  detail: string;
}

export interface LossBreakerView {
  status: LossBreakerStatus;
  revision: number;
  limitUsd: number | null;
  /** 正数为亏损，负数为盈利；没有任何已知来源时为 null。 */
  lossUsd: number | null;
  thresholdUsd: number | null;
  day: string;
  evaluatedAt: number | null;
  stale: boolean;
  covered: number;
  total: number;
  sources: LossBreakerSource[];
  trip: { id: string; at: number; lossUsd: number; thresholdUsd: number } | null;
  baselineUsd: number | null;
  error: string | null;
  events: LossBreakerEvent[];
  receivers?: { dex: LossGateLinkStatus; mev: LossGateLinkStatus };
}

const STATUSES: readonly LossBreakerStatus[] = ['disabled', 'monitoring', 'partial', 'tripped', 'unknown'];
const COVERAGES: readonly LossBreakerCoverage[] = ['complete', 'partial', 'missing', 'uncovered'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v: unknown): number | null => (finite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const RECEIVER_STATUSES: readonly LossGateLinkStatus[] = ['controlled', 'expired', 'uncontrolled', 'disconnected', 'disabled'];
const parseReceiverStatus = (value: unknown): LossGateLinkStatus => RECEIVER_STATUSES.includes(value as LossGateLinkStatus) ? value as LossGateLinkStatus : 'disconnected';

/** 接口边界校验。状态字段无法识别时按「状态未知」处理，绝不降级成未启用或正常。 */
export function parseLossBreakerView(raw: unknown): LossBreakerView {
  if (!isObj(raw)) throw new Error('熔断状态响应无法解析');
  if (!Number.isSafeInteger(raw.revision)) throw new Error('熔断状态缺少版本号');
  const status = STATUSES.includes(raw.status as LossBreakerStatus) ? raw.status as LossBreakerStatus : 'unknown';
  const sources: LossBreakerSource[] = Array.isArray(raw.sources) ? raw.sources.filter(isObj).map(item => ({
    module: typeof item.module === 'string' ? item.module : 'unknown',
    label: typeof item.label === 'string' && item.label ? item.label : String(item.module ?? '未知来源'),
    coverage: COVERAGES.includes(item.coverage as LossBreakerCoverage) ? item.coverage as LossBreakerCoverage : 'missing',
    netUsd: numOrNull(item.netUsd),
    note: strOrNull(item.note),
    stale: item.stale === true,
    asOf: numOrNull(item.asOf),
  })) : [];
  const trip = isObj(raw.trip) && typeof raw.trip.id === 'string' && finite(raw.trip.at)
    ? { id: raw.trip.id, at: raw.trip.at, lossUsd: numOrNull(raw.trip.lossUsd) ?? 0, thresholdUsd: numOrNull(raw.trip.thresholdUsd) ?? 0 }
    : null;
  const events: LossBreakerEvent[] = Array.isArray(raw.events) ? raw.events.filter(isObj)
    .filter(item => typeof item.id === 'string' && finite(item.at))
    .map(item => ({ id: item.id as string, at: item.at as number, kind: String(item.kind ?? ''), detail: typeof item.detail === 'string' ? item.detail : '' })) : [];
  return {
    status: status === 'tripped' || trip === null ? status : 'tripped',
    revision: raw.revision as number,
    limitUsd: numOrNull(raw.limitUsd),
    lossUsd: numOrNull(raw.lossUsd),
    thresholdUsd: numOrNull(raw.thresholdUsd),
    day: typeof raw.day === 'string' ? raw.day : '',
    evaluatedAt: numOrNull(raw.evaluatedAt),
    stale: raw.stale === true,
    covered: finite(raw.covered) ? raw.covered : 0,
    total: finite(raw.total) ? raw.total : sources.length,
    sources,
    trip,
    baselineUsd: numOrNull(raw.baselineUsd),
    error: strOrNull(raw.error),
    events,
    ...(isObj(raw.receivers) ? { receivers: {
      dex: parseReceiverStatus(raw.receivers.dex),
      mev: parseReceiverStatus(raw.receivers.mev),
    } } : {}),
  };
}

export const LOSS_BREAKER_STATUS_LABELS: Readonly<Record<LossBreakerStatus, string>> = {
  disabled: '未启用',
  monitoring: '监控中',
  partial: '覆盖不全',
  tripped: '已熔断',
  unknown: '状态未知',
};

/** 徽章样式沿用 overview.css 的 ov-pill；只有完整监控才用绿色，覆盖不全和未知都不能显示为正常。 */
export const LOSS_BREAKER_STATUS_TONE: Readonly<Record<LossBreakerStatus, 'idle' | 'normal' | 'warn' | 'danger'>> = {
  disabled: 'idle',
  monitoring: 'normal',
  partial: 'warn',
  tripped: 'danger',
  unknown: 'danger',
};

export const LOSS_BREAKER_EVENT_LABELS: Readonly<Record<string, string>> = {
  enabled: '启用',
  disabled: '关闭',
  limit: '修改上限',
  tripped: '熔断',
  released: '手动解除',
};

export function sourceCoverageLabel(source: Pick<LossBreakerSource, 'coverage' | 'stale'>): string {
  if (source.stale) return '沿用旧值';
  return { complete: '完整', partial: '部分', missing: '缺失', uncovered: '未覆盖' }[source.coverage];
}

export function sourceCoverageTone(source: Pick<LossBreakerSource, 'coverage' | 'stale'>): 'normal' | 'warn' | 'danger' | 'idle' {
  if (source.stale) return 'warn';
  return ({ complete: 'normal', partial: 'warn', missing: 'danger', uncovered: 'idle' } as const)[source.coverage];
}

/** 来源净额：正为盈利、负为亏损。缺失显示「缺失」，未覆盖显示「未覆盖」，都不显示 0。 */
export function sourceNetText(source: Pick<LossBreakerSource, 'coverage' | 'netUsd'>): string {
  if (source.netUsd === null) return source.coverage === 'uncovered' ? '未覆盖' : '缺失';
  if (source.netUsd > 0) return `盈利 ${formatUsd(source.netUsd)}`;
  if (source.netUsd < 0) return `亏损 ${formatUsd(-source.netUsd)}`;
  return '$0（持平）';
}

/** 汇总口径的 lossUsd 正为亏损、负为盈利，文案里写明方向，避免把负数读成亏损。 */
export function lossText(view: Pick<LossBreakerView, 'lossUsd' | 'status'>): string {
  if (view.lossUsd === null) return view.status === 'disabled' ? '未统计（未启用）' : '缺失（暂无已知来源）';
  if (view.lossUsd > 0) return `净亏损 ${formatUsd(view.lossUsd)}`;
  if (view.lossUsd < 0) return `净盈利 ${formatUsd(-view.lossUsd)}`;
  return '$0（持平）';
}

/** 已熔断或状态未知时整体为高危；覆盖不全至少为预警。 */
export function lossBreakerRiskLevel(base: RiskLevel, status: LossBreakerStatus | null | undefined): RiskLevel {
  if (status === 'tripped' || status === 'unknown') return 'danger';
  if (status === 'partial' && base === 'normal') return 'warn';
  return base;
}

export type LimitParse = { ok: true; value: number } | { ok: false; message: string };

export function parseLimitInput(text: string): LimitParse {
  const trimmed = text.trim().replace(/,/g, '');
  if (!trimmed) return { ok: false, message: '请填写当日亏损上限（美元）' };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) return { ok: false, message: '上限须为正数，最多两位小数' };
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 1 || value > LOSS_BREAKER_MAX_LIMIT_USD) {
    return { ok: false, message: `上限须在 1 到 ${LOSS_BREAKER_MAX_LIMIT_USD.toLocaleString('en-US')} 美元之间` };
  }
  return { ok: true, value };
}

export interface ConfigInput { enabled: boolean; limitUsd: number; revision: number }
export interface ReleaseInput { tripId: string; revision: number }

export function buildConfigBody(input: ConfigInput, requestId: string) {
  return { enabled: input.enabled, limitUsd: input.limitUsd, revision: input.revision, requestId };
}

export function buildReleaseBody(input: ReleaseInput, requestId: string) {
  return { tripId: input.tripId, revision: input.revision, requestId, confirm: true as const };
}

/** 请求编号按内容分配：内容一致的重试沿用原编号，内容变化才换号。 */
export const configFingerprint = (input: ConfigInput): string => JSON.stringify([input.enabled, input.limitUsd, input.revision]);
export const releaseFingerprint = (input: ReleaseInput): string => JSON.stringify([input.tripId, input.revision]);

/**
 * 是否拿到了服务端的明确答复。网络断开、超时、网关 502/504 以及没有业务错误码的 503 都算结果未知，
 * 重试必须沿用原请求编号；服务端自己的 503（loss_breaker_store_unavailable）表示没有保存，可以换号。
 */
export function writeAnswered(error: unknown): boolean {
  const e = error as { status?: unknown; code?: unknown } | null;
  if (typeof e?.status !== 'number') return false;
  if (e.status === 502 || e.status === 504) return false;
  if (e.status === 503) return typeof e.code === 'string' && e.code.startsWith('loss_breaker_');
  return true;
}

/** 解除后的下一次触发线：同日须在解除时的亏损上再亏一个上限。 */
export function nextThresholdAfterRelease(view: Pick<LossBreakerView, 'lossUsd' | 'limitUsd'>): number | null {
  if (view.limitUsd === null) return null;
  const loss = Math.max(0, view.lossUsd ?? 0);
  return Math.round(Math.max(view.limitUsd, loss + view.limitUsd) * 100) / 100;
}

export function releaseConfirmText(view: Pick<LossBreakerView, 'lossUsd' | 'limitUsd' | 'day'>): string {
  const next = nextThresholdAfterRelease(view);
  const loss = Math.max(0, view.lossUsd ?? 0);
  return [
    '解除后，受控策略恢复新开仓。',
    `今日（${view.day || '北京时间当日'}）已知亏损 ${formatUsd(loss)}。同一天内须再亏一个上限（${formatUsd(view.limitUsd)}），即累计已知亏损达到 ${formatUsd(next)} 才会再次触发；次日恢复为上限。`,
    '请先核对各策略的亏损原因和在途仓位，再确认解除。',
  ].join('\n');
}

export const LOSS_BREAKER_RECEIVER_LABELS: Readonly<Record<LossGateLinkStatus, string>> = {
  controlled: '受控', expired: '过期', uncontrolled: '未受控', disconnected: '断开', disabled: '未启用',
};

export const LOSS_BREAKER_SCOPE_NOTE = '不含浮亏；DEX 与 MEV 按各自推送租约受控；未覆盖策略自身亏损不会触发熔断。';
