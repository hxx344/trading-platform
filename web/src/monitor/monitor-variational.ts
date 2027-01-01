// The Var token form's data rules (MonitorVariationalSession.tsx, M-3d-1), copied from the project-aggregation workbench's
// modules/monitor/app/variational-session.tsx (8470785): the status labels, the answer check (parseView) and the status the
// form shows, which counts a token past its declared expiry as expired before the service's next read says so.
// Changed: the save goes through api() (POST with the page request header instead of PUT); a refused save keeps the
// service's message, an answer without the service's code counts as unknown; a 409 asks for a reload like the workbench.
import { ApiError } from '../api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';

export const VARIATIONAL_SESSION_ENDPOINT = '/api/monitor/oil/exchanges/variational/session';
export const VARIATIONAL_SESSION_REFRESH_ENDPOINT = '/api/monitor/oil/exchanges/variational/session/refresh';
export const NATIVE_VAR_SESSION_ENDPOINTS = {
  session: '/api/native-spread/var-session',
  refresh: '/api/native-spread/var-session/refresh',
  remove: '/api/native-spread/var-session/remove',
} as const;
export const ASSET_VAR_SESSION_ENDPOINTS = {
  session: '/api/asset/variational/session',
  refresh: '/api/asset/variational/session/refresh',
  remove: '/api/asset/variational/session/remove',
} as const;
export type SessionStatus = 'missing' | 'ready' | 'expired' | 'rejected' | 'unavailable';
export type AutoRefreshStatus = 'disabled' | 'ready' | 'rejected' | 'unavailable';
export type AutoRefreshView = {
  configured: boolean; status: AutoRefreshStatus; updatedAt: string | null; expiresAt: string | null; lastRefreshedAt: string | null; error: string;
};
export type SessionView = {
  available: boolean; configured: boolean; revision: number; expiresAt: string | null; updatedAt: string | null; status: SessionStatus; error: string;
  autoRefresh: AutoRefreshView;
  addressMasked?: string | null;
  canRemove?: boolean;
};

export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = { missing: '尚未配置', ready: '已配置 · 有效性以后台采集结果为准', expired: '已过期，请更新 token', rejected: '会话已失效，请更新 token', unavailable: '认证行情暂不可用' };
export const AUTO_REFRESH_LABELS: Record<AutoRefreshStatus, string> = {
  disabled: '未配置（到期需手动更新）',
  ready: '已启用（到期前自动续期）',
  rejected: 'vr-ll-token 已失效，请重新保存',
  unavailable: '自动续期暂不可用',
};

const isOptionalDate = (input: unknown) => input === null || (typeof input === 'string' && Number.isFinite(Date.parse(input)));

function parseAutoRefreshView(value: unknown): AutoRefreshView {
  if (value === undefined) return { configured: false, status: 'disabled', updatedAt: null, expiresAt: null, lastRefreshedAt: null, error: '' };
  const data = value as Partial<AutoRefreshView> | null;
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.configured !== 'boolean'
    || typeof data.status !== 'string' || !Object.hasOwn(AUTO_REFRESH_LABELS, data.status)
    || !isOptionalDate(data.updatedAt) || !isOptionalDate(data.expiresAt) || !isOptionalDate(data.lastRefreshedAt)
    || typeof data.error !== 'string') {
    throw new Error('配置返回格式不正确，请刷新配置。');
  }
  return {
    configured: data.configured, status: data.status, updatedAt: data.updatedAt!,
    expiresAt: data.expiresAt!, lastRefreshedAt: data.lastRefreshedAt!, error: data.error,
  };
}

export function parseSessionView(value: unknown): SessionView {
  const data = value as Partial<SessionView> | null;
  if (!data || typeof data !== 'object' || typeof data.available !== 'boolean' || typeof data.configured !== 'boolean' || !Number.isSafeInteger(data.revision) || Number(data.revision) < 0 || !isOptionalDate(data.expiresAt) || !isOptionalDate(data.updatedAt) || typeof data.status !== 'string' || !Object.hasOwn(SESSION_STATUS_LABELS, data.status) || typeof data.error !== 'string') throw new Error('配置返回格式不正确，请刷新配置。');
  return {
    available: data.available,
    configured: data.configured,
    revision: data.revision!,
    expiresAt: data.expiresAt!,
    updatedAt: data.updatedAt!,
    status: data.status,
    error: data.error,
    autoRefresh: parseAutoRefreshView(data.autoRefresh),
    ...(typeof data.addressMasked === 'string' || data.addressMasked === null ? { addressMasked: data.addressMasked } : {}),
    ...(typeof data.canRemove === 'boolean' ? { canRemove: data.canRemove } : {}),
  };
}

export function parseRefreshReply(value: unknown): { view: SessionView; rotated: boolean } {
  const view = parseSessionView(value);
  const rotated = (value as { rotated?: unknown } | null)?.rotated;
  if (typeof rotated !== 'boolean') throw new Error('续期返回格式不正确，请刷新配置。');
  return { view, rotated };
}

export function buildSessionSaveBody(token: string, llToken: string, revision: number): { token: string; revision: number; llToken?: string } {
  const trimmedToken = token.trim(), trimmedLl = llToken.trim();
  return trimmedLl ? { token: trimmedToken, llToken: trimmedLl, revision } : { token: trimmedToken, revision };
}

/** The status shown: a ready token whose declared expiry has passed is shown as expired. */
export const shownStatus = (view: SessionView, now: number): SessionStatus => view.status === 'ready' && view.expiresAt && Date.parse(view.expiresAt) <= now ? 'expired' : view.status;

/** What a failed save means for the form: the text to show and whether the state must be read again before another save. */
export function saveFailure(error: unknown): { message: string; reload: boolean } {
  if (error instanceof StepUpCancelledError || error instanceof StepUpUnavailableError) {
    return { message: error.message, reload: false };
  }
  // The service always answers a refused save with a code; an answer without one (a gateway's 502 / 504 page) says nothing
  // about whether the save went through.
  if (error instanceof ApiError && error.code) {
    if (error.status === 409 && error.code === 'session_conflict') return { message: '配置已被其他页面更新，请先刷新配置，再确认后保存。', reload: true };
    const raw = error.message.trim();
    const message = raw && raw !== error.code
      ? raw
      : error.code === 'account_busy'
        ? '该 Variational 钱包仍有未结束任务、ADL 同步减仓或人工接管待核原单，请先完成核对后再更换或移除钱包。'
        : '保存失败，请稍后重试。';
    return { message, reload: false };
  }
  // No answer (timeout, network), a gateway's answer, or one that cannot be checked: the outcome is unknown.
  return { message: '保存结果未确认，请刷新配置后再重试。', reload: true };
}
