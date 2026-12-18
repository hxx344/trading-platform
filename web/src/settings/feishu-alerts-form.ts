// 飞书告警与值班治理页的纯逻辑（FeishuAlertsPage.tsx, docs/feishu-alerts.md）：
// 视图类型、分组计数、确认文案、策略表单校验、Ack 请求与备用通道脱敏表单校验。零 DOM 依赖。

export const FEISHU_ALERTS_PATH = '/api/feishu-alerts';
export const FEISHU_ALERTS_CONSOLE_PATH = '/api/feishu-alerts/console';
export const FEISHU_ALERTS_POLICY_PATH = '/api/feishu-alerts/policy';
export const FEISHU_ALERTS_ACK_PATH = '/api/feishu-alerts/ack';
export const FEISHU_ALERTS_FALLBACK_PATH = '/api/feishu-alerts/fallback';
export const FEISHU_ALERTS_FALLBACK_TEST_PATH = '/api/feishu-alerts/fallback/test';
export const FEISHU_ALERTS_FALLBACK_REMOVE_PATH = '/api/feishu-alerts/fallback/remove';
export const FEISHU_ALERTS_REFRESH_MS = 10_000;

export type AlertSeverity = 'P0' | 'P1' | 'P2';
export type AlertCategoryView = { id: string; name: string; detail: string; critical: boolean; enabled: boolean; updatedAt: number | null };
export type AlertGroupView = { id: string; name: string; categories: AlertCategoryView[] };
export type AlertSettingsView = { available: boolean; error: string | null; robot: boolean; groups: AlertGroupView[] };

export interface AlertPolicyConfigView {
  quietUntil: number | null;
  dailyQuietEnabled: boolean;
  dailyQuietStart: string | null;
  dailyQuietEnd: string | null;
  quietAllowP0: boolean;
  quietReason: string;
  stormWindowSec: number;
  stormThreshold: number;
  restartCoalesceEnabled: boolean;
  restartWindowSec: number;
  restartSuppressStop: boolean;
}

export interface AlertPolicyView {
  available: boolean;
  error: string | null;
  now: number;
  config: AlertPolicyConfigView;
  updatedAt: number | null;
  quiet: {
    active: boolean;
    mode: 'none' | 'temporary' | 'daily';
    until: number | null;
    reason: string;
    allowP0: boolean;
  };
  primaryHealth: {
    consecutiveFailures: number;
    consecutiveRateLimits: number;
    rateLimited: boolean;
    rateLimitedUntil: number | null;
    lastFailureAt: number | null;
    lastFailureError: string | null;
  };
  stats: {
    stormFoldedTotal: number;
    restartCoalescedTotal: number;
    quietMutedTotal: number;
  };
  minSummaryMinutes: number;
}

export interface AlertHistoryItemView {
  id: number;
  createdAt: number;
  severity: AlertSeverity;
  category: string | null;
  title: string;
  text: string;
  status: 'queued' | 'muted_switch' | 'muted_quiet' | 'folded_storm' | 'coalesced_restart' | 'logged_only';
  foldedCount: number;
  outboxId: number | null;
  fallbackDelivered: boolean;
  ackRequired: boolean;
  ackedAt: number | null;
  ackedBy: string | null;
  ackNote: string | null;
}

export interface AlertFallbackView {
  available: boolean;
  error: string | null;
  triggerOnP0: boolean;
  triggerOnPrimaryFailure: boolean;
  failureThreshold: number;
  allowedWebhookHosts: readonly string[];
  telegram: {
    configured: boolean;
    enabled: boolean;
    chatIdMasked: string | null;
    tokenHint: string | null;
    lastSentAt: number | null;
    lastError: string | null;
  };
  webhook: {
    configured: boolean;
    enabled: boolean;
    urlMasked: string | null;
    hasSecret: boolean;
    lastSentAt: number | null;
    lastError: string | null;
  };
  updatedAt: number | null;
}

export interface AlertConsoleView {
  policy: AlertPolicyView;
  unacked: AlertHistoryItemView[];
  unackedCounts: { total: number; p0: number; p1: number };
  recentHistory: AlertHistoryItemView[];
  fallback: AlertFallbackView;
}

export const groupSummary = (group: AlertGroupView): string => {
  const on = group.categories.filter(item => item.enabled).length;
  return on === group.categories.length ? `${on} 类全部开启` : `已开启 ${on} / ${group.categories.length} 类`;
};

/** The categories switched off across the page, critical ones counted apart for the heading's warning. */
export function mutedCount(view: AlertSettingsView): { muted: number; critical: number } {
  const off = view.groups.flatMap(group => group.categories).filter(item => !item.enabled);
  return { muted: off.length, critical: off.filter(item => item.critical).length };
}

/** Asked before a funds-or-safety category is switched off; null when the change needs no confirm. */
export function switchConfirm(group: AlertGroupView, item: AlertCategoryView, enabled: boolean): string | null {
  if (enabled || !item.critical) return null;
  return `关闭「${group.name} · ${item.name}」的飞书通知？这一类属于资金与安全相关告警（${item.detail}）。关闭后这些消息只写入「日志」页，不再发到飞书。`;
}

export const switchBody = (item: AlertCategoryView, enabled: boolean): { category: string; enabled: boolean } => ({ category: item.id, enabled });

export const SEVERITY_LABEL: Readonly<Record<AlertSeverity, string>> = {
  P0: 'P0 紧急',
  P1: 'P1 告警',
  P2: 'P2 常规',
};

export const HISTORY_STATUS_LABEL: Readonly<Record<AlertHistoryItemView['status'], string>> = {
  queued: '已入队',
  muted_switch: '开关关闭',
  muted_quiet: '静默窗拦截',
  folded_storm: '风暴折叠',
  coalesced_restart: '重启合并',
  logged_only: '仅写日志',
};

export interface PolicyDraft {
  dailyQuietEnabled: boolean;
  dailyQuietStart: string;
  dailyQuietEnd: string;
  quietAllowP0: boolean;
  quietReason: string;
  stormWindowSec: string;
  stormThreshold: string;
  restartCoalesceEnabled: boolean;
  restartWindowSec: string;
  restartSuppressStop: boolean;
}

export function policyDraftFromConfig(cfg: AlertPolicyConfigView): PolicyDraft {
  return {
    dailyQuietEnabled: cfg.dailyQuietEnabled,
    dailyQuietStart: cfg.dailyQuietStart ?? '',
    dailyQuietEnd: cfg.dailyQuietEnd ?? '',
    quietAllowP0: cfg.quietAllowP0,
    quietReason: cfg.quietReason,
    stormWindowSec: String(cfg.stormWindowSec),
    stormThreshold: String(cfg.stormThreshold),
    restartCoalesceEnabled: cfg.restartCoalesceEnabled,
    restartWindowSec: String(cfg.restartWindowSec),
    restartSuppressStop: cfg.restartSuppressStop,
  };
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function parsePolicyDraft(draft: PolicyDraft): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const start = draft.dailyQuietStart.trim();
  const end = draft.dailyQuietEnd.trim();
  if ((start === '') !== (end === '')) {
    return { ok: false, error: '每日免打扰起止时间须同时填写或同时留空' };
  }
  if (start && (!HHMM_RE.test(start) || !HHMM_RE.test(end))) {
    return { ok: false, error: '每日免打扰时间须为 HH:MM（00:00–23:59）' };
  }
  if (start && start === end) {
    return { ok: false, error: '每日免打扰起止时间不能相同' };
  }
  if (draft.dailyQuietEnabled && (!start || !end)) {
    return { ok: false, error: '启用每日免打扰前须填写起止时间（UTC+8）' };
  }
  const reason = draft.quietReason.trim();
  if (CONTROL_RE.test(reason) || [...reason].length > 80) {
    return { ok: false, error: '静默原因最多 80 字且不含控制字符' };
  }
  const stormWindowSec = Number(draft.stormWindowSec.trim());
  if (!/^\d{1,4}$/.test(draft.stormWindowSec.trim()) || stormWindowSec < 10 || stormWindowSec > 600) {
    return { ok: false, error: '风暴折叠窗口须为 10–600 的整数秒' };
  }
  const stormThreshold = Number(draft.stormThreshold.trim());
  if (!/^\d{1,3}$/.test(draft.stormThreshold.trim()) || stormThreshold < 2 || stormThreshold > 50) {
    return { ok: false, error: '风暴折叠阈值须为 2–50 的整数条' };
  }
  const restartWindowSec = Number(draft.restartWindowSec.trim());
  if (!/^\d{1,4}$/.test(draft.restartWindowSec.trim()) || restartWindowSec < 10 || restartWindowSec > 180) {
    return { ok: false, error: '重启合并窗口须为 10–180 的整数秒' };
  }
  return {
    ok: true,
    body: {
      dailyQuietEnabled: draft.dailyQuietEnabled,
      dailyQuietStart: start || null,
      dailyQuietEnd: end || null,
      quietAllowP0: draft.quietAllowP0,
      quietReason: reason,
      stormWindowSec,
      stormThreshold,
      restartCoalesceEnabled: draft.restartCoalesceEnabled,
      restartWindowSec,
      restartSuppressStop: draft.restartSuppressStop,
    },
  };
}

export function quietPresetBody(minutes: number, reason?: string): Record<string, unknown> {
  return {
    quietMinutes: minutes,
    ...(reason !== undefined ? { quietReason: reason.trim().slice(0, 80) } : {}),
  };
}

export function ackSingleBody(id: number, note?: string): { id: number; note?: string } {
  const clean = note?.trim() ?? '';
  return clean ? { id, note: clean } : { id };
}

export function ackAllBody(note?: string): { all: true; note?: string } {
  const clean = note?.trim() ?? '';
  return clean ? { all: true, note: clean } : { all: true };
}

export function ackAllConfirm(counts: { total: number; p0: number; p1: number }): string {
  return `确认全部 ${counts.total} 条未确认告警${counts.p0 ? `（含 ${counts.p0} 条 P0 紧急告警）` : ''}？确认后将从未处理列表中移除并记入审计日志。`;
}

export interface FallbackTriggerDraft {
  triggerOnP0: boolean;
  triggerOnPrimaryFailure: boolean;
  failureThreshold: string;
}

export function parseFallbackTriggerDraft(draft: FallbackTriggerDraft): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const threshold = Number(draft.failureThreshold.trim());
  if (!/^\d{1,2}$/.test(draft.failureThreshold.trim()) || threshold < 1 || threshold > 10) {
    return { ok: false, error: '主通道连续失败阈值须为 1–10 的整数' };
  }
  return {
    ok: true,
    body: {
      triggerOnP0: draft.triggerOnP0,
      triggerOnPrimaryFailure: draft.triggerOnPrimaryFailure,
      failureThreshold: threshold,
    },
  };
}

export function parseTelegramDraft(input: { enabled: boolean; botToken: string; chatId: string; configured: boolean }): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const token = input.botToken.trim();
  const chatId = input.chatId.trim();
  if (!input.configured && !token) return { ok: false, error: '首次配置须填写 Telegram Bot Token' };
  if (!input.configured && !chatId) return { ok: false, error: '首次配置须填写 Telegram Chat ID' };
  if (token && !/^\d{5,16}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
    return { ok: false, error: 'Telegram Bot Token 格式无效（应形如 123456:ABC...）' };
  }
  if (chatId && !/^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/.test(chatId)) {
    return { ok: false, error: 'Telegram Chat ID 须为数字会话 ID 或 @channel' };
  }
  return {
    ok: true,
    body: {
      telegram: {
        enabled: input.enabled,
        ...(token ? { botToken: token } : {}),
        ...(chatId ? { chatId } : {}),
      },
    },
  };
}

export function parseWebhookDraft(input: {
  enabled: boolean;
  url: string;
  secret: string;
  clearSecret: boolean;
  configured: boolean;
  allowedHosts: readonly string[];
}): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const rawUrl = input.url.trim();
  const rawSecret = input.secret.trim();
  if (!input.configured && !rawUrl) return { ok: false, error: '首次配置须填写备用 HTTPS Webhook 地址' };
  if (rawUrl) {
    let parsed: URL;
    try { parsed = new URL(rawUrl); } catch {
      return { ok: false, error: 'Webhook 地址格式无效' };
    }
    if (parsed.protocol !== 'https:') return { ok: false, error: '备用 Webhook 仅允许 https:// 协议' };
    if (parsed.username || parsed.password) return { ok: false, error: 'Webhook 地址不能包含用户名或密码' };
    if (parsed.port && parsed.port !== '443') return { ok: false, error: '备用 Webhook 仅允许默认 443 端口' };
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (input.allowedHosts.length > 0 && !input.allowedHosts.includes(host)) {
      return { ok: false, error: `域名 ${host} 不在防 SSRF 白名单内` };
    }
    if (!parsed.pathname || parsed.pathname === '/') {
      return { ok: false, error: 'Webhook 地址缺少有效路径' };
    }
  }
  if (rawSecret && !/^[\x21-\x7e]{8,256}$/.test(rawSecret)) {
    return { ok: false, error: '签名密钥须为 8–256 位可见 ASCII 字符' };
  }
  return {
    ok: true,
    body: {
      webhook: {
        enabled: input.enabled,
        ...(rawUrl ? { url: rawUrl } : {}),
        ...(input.clearSecret ? { clearSecret: true } : rawSecret ? { secret: rawSecret } : {}),
      },
    },
  };
}
