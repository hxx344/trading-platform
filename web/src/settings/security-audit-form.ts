// 安全加固设置与操作审计页纯逻辑（无 DOM 依赖，便于单测验证；docs/security-audit.md）。
import type {
  AuditOutcome,
  KeyRotationItem,
  KeyRotationKind,
  StepUpMethod,
} from '../../../src/security/types.ts';
import {
  clearStepUpToken,
  getStepUpToken,
  setStepUpToken,
} from '../shared/step-up-client.ts';

export const SECURITY_STATUS_PATH = '/api/security/status';
export const KEY_ROTATION_PATH = '/api/security/key-rotation';
export const AUDIT_LOG_PATH = '/api/security/audit';

export type AuditTimeWindow = 'all' | '1h' | '24h' | '7d' | '30d';

export interface AuditFilterState {
  q: string;
  action: string;
  outcome: '' | AuditOutcome;
  window: AuditTimeWindow;
}

export const DEFAULT_AUDIT_FILTERS: AuditFilterState = {
  q: '',
  action: '',
  outcome: '',
  window: 'all',
};

export const AUDIT_ACTION_PRESETS: readonly { value: string; label: string }[] = [
  { value: '', label: '全部操作' },
  { value: 'auth', label: '登录与认证 (auth.*)' },
  { value: 'security', label: '安全加固与审计 (security.*)' },
  { value: 'session', label: '会话管理 (session.*)' },
  { value: 'read_token', label: '只读令牌 (read_token.*)' },
  { value: 'alert', label: '备用告警通道 (alert.*)' },
  { value: 'trade', label: '实盘确认下单 (trade.*)' },
  { value: 'apyx', label: 'Apyx 执行与金库 (apyx.*)' },
  { value: 'mev', label: 'MEV 执行与部署 (mev.*)' },
  { value: 'crossex', label: 'CrossEx (crossex.*)' },
];

export function timeWindowToFromMs(window: AuditTimeWindow, nowMs: number): number | undefined {
  switch (window) {
    case '1h': return Math.max(0, nowMs - 3_600_000);
    case '24h': return Math.max(0, nowMs - 86_400_000);
    case '7d': return Math.max(0, nowMs - 7 * 86_400_000);
    case '30d': return Math.max(0, nowMs - 30 * 86_400_000);
    case 'all': return undefined;
  }
}

export function buildAuditQueryUrl(
  filters: AuditFilterState,
  options: { nowMs?: number; before?: number | null; limit?: number } = {},
): string {
  const params = new URLSearchParams();
  if (filters.q.trim()) params.set('q', filters.q.trim());
  if (filters.action.trim()) params.set('action', filters.action.trim());
  if (filters.outcome) params.set('outcome', filters.outcome);
  const from = timeWindowToFromMs(filters.window, options.nowMs ?? Date.now());
  if (from !== undefined) params.set('from', String(from));
  if (options.before !== undefined && options.before !== null) params.set('before', String(options.before));
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  const qs = params.toString();
  return qs ? `${AUDIT_LOG_PATH}?${qs}` : AUDIT_LOG_PATH;
}

export function buildAuditExportUrl(
  filters: AuditFilterState,
  format: 'csv' | 'json',
  nowMs = Date.now(),
): string {
  const params = new URLSearchParams({ format });
  if (filters.q.trim()) params.set('q', filters.q.trim());
  if (filters.action.trim()) params.set('action', filters.action.trim());
  if (filters.outcome) params.set('outcome', filters.outcome);
  const from = timeWindowToFromMs(filters.window, nowMs);
  if (from !== undefined) params.set('from', String(from));
  return `/api/security/audit/export?${params.toString()}`;
}

export function shortHash(hash: string | null | undefined, head = 12): string {
  if (!hash) return '—';
  return hash.length <= head ? hash : `${hash.slice(0, head)}…`;
}

export function outcomeLabel(outcome: AuditOutcome): string {
  if (outcome === 'ok') return '成功';
  if (outcome === 'denied') return '已拒绝';
  return '异常';
}

export function outcomeBadgeClass(outcome: AuditOutcome): string {
  if (outcome === 'ok') return 'sec-badge ok';
  if (outcome === 'denied') return 'sec-badge warn';
  return 'sec-badge err';
}

export function keyKindLabel(kind: KeyRotationKind): string {
  return kind === 'hot_wallet' ? '热钱包' : 'API Key';
}

export function rotationStatus(item: Pick<KeyRotationItem, 'overdue' | 'warnSoon' | 'daysUntilDue'>): {
  label: string;
  badgeClass: string;
} {
  if (item.overdue) {
    const over = Math.max(1, Math.abs(item.daysUntilDue));
    return { label: `已超期 ${over} 天`, badgeClass: 'sec-badge err' };
  }
  if (item.warnSoon) {
    return { label: `剩余 ${Math.max(1, item.daysUntilDue)} 天`, badgeClass: 'sec-badge warn' };
  }
  return { label: `正常（余 ${Math.max(1, item.daysUntilDue)} 天）`, badgeClass: 'sec-badge ok' };
}

export function stepUpMethodLabel(method: StepUpMethod | null): string {
  if (method === 'totp') return 'TOTP 动态码';
  if (method === 'recovery') return '一次性恢复码';
  if (method === 'password') return '登录密码';
  return '未校验';
}

export function stepUpRemainingText(expiresAt: number | null, nowMs: number): string | null {
  if (expiresAt === null) return null;
  const leftMs = expiresAt - nowMs;
  if (leftMs <= 0) return null;
  const sec = Math.ceil(leftMs / 1000);
  if (sec >= 3_600) {
    const hours = Math.floor(sec / 3_600);
    const mins = Math.floor((sec % 3_600) / 60);
    return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  }
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return mins > 0 ? `${mins} 分 ${rem} 秒` : `${rem} 秒`;
}

export function tradingModeCompactRemaining(expiresAt: number | null, nowMs: number): { hours: string; mins: string | null } | null {
  if (expiresAt === null) return null;
  const leftMs = expiresAt - nowMs;
  if (leftMs <= 0) return null;
  const totalMins = Math.max(1, Math.ceil(leftMs / 60_000));
  if (totalMins >= 60) {
    const hours = Math.floor(totalMins / 60);
    const remMins = totalMins % 60;
    return { hours: `${hours}h`, mins: remMins > 0 ? `${String(remMins).padStart(2, '0')}m` : null };
  }
  return { hours: `${totalMins}m`, mins: null };
}

export function validateCycleDaysInput(raw: string, label: string): { value: number } | { error: string } {
  const trimmed = raw.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return { error: `${label}须为 7–365 的整数天数` };
  const n = Number(trimmed);
  if (n < 7 || n > 365) return { error: `${label}须为 7–365 的整数天数` };
  return { value: n };
}

/** 归一并校验 6 位 TOTP 动态验证码（允许用户输入空格或连字符并在提交前剥离）。 */
export function normalizeTotpConfirmCode(raw: string): string | null {
  const normalized = raw.trim().replace(/[\s-]+/g, '');
  return /^\d{6}$/.test(normalized) ? normalized : null;
}

// 复用全局 step-up-client.ts 内存令牌（严禁落盘至 localStorage / sessionStorage / cookie）。
export function getCachedStepUp(nowMs = Date.now()): { token: string; expiresAt: number; method: StepUpMethod } | null {
  return getStepUpToken(nowMs);
}

export function setCachedStepUp(token: string, expiresAt: number, method: StepUpMethod): void {
  setStepUpToken(token, expiresAt, method);
}

export function clearCachedStepUp(): void {
  clearStepUpToken();
}
