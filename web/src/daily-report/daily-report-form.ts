import { canRoundScaled } from '../shared/fast-format.ts';
// Pure DOM-free form logic, validation, and formatting for the daily AI report page (#/daily-report).
import type {
  AiEffort,
  DailyReportActionItem,
  DailyReportDeliveryStatus,
  DailyReportOutput,
  DailyReportPriority,
  DailyReportRunStatus,
  DailyReportSettings,
  DailyReportStatus,
  DailyReportStrategySection,
} from './daily-report-types.ts';

export const DAILY_REPORT_PATH = '/api/daily-report';
export const DAILY_REPORT_RUN_PATH = '/api/daily-report/run';
export const DAILY_REPORT_CANCEL_PATH = '/api/daily-report/cancel';
export const DAILY_REPORT_SETTINGS_PATH = '/api/daily-report/settings';
export const DAILY_REPORT_ROBOT_PATH = '/api/daily-report/robot';
export const DAILY_REPORT_ROBOT_TEST_PATH = '/api/daily-report/robot/test';
export const DAILY_REPORT_ROBOT_REMOVE_PATH = '/api/daily-report/robot/remove';

export const dailyReportDetailPath = (id: string): string => `/api/daily-report/reports/${encodeURIComponent(id)}`;
export const dailyReportResendPath = (id: string): string => `/api/daily-report/reports/${encodeURIComponent(id)}/resend`;

export const FEISHU_HOOK_RE = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[0-9A-Za-z_-]{8,128}$/;
export const FEISHU_SECRET_RE = /^[\x21-\x7e]{1,128}$/;
export const MODEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

export const DAILY_STATUS_LABEL: Record<DailyReportStatus, string> = {
  healthy: '运行正常',
  attention: '需留意',
  warning: '预警',
  critical: '严重异常',
};

export const DAILY_STATUS_TONE: Record<DailyReportStatus, 'ok' | 'info' | 'warn' | 'err'> = {
  healthy: 'ok',
  attention: 'info',
  warning: 'warn',
  critical: 'err',
};

export const DAILY_DELIVERY_LABEL: Record<DailyReportDeliveryStatus, string> = {
  pending: '待推送',
  sent: '已推送飞书',
  failed: '飞书推送失败',
  skipped: '未推送',
};

export const DAILY_PRIORITY_LABEL: Record<DailyReportPriority, string> = {
  high: '高优',
  medium: '关注',
  low: '提示',
};

export const DAILY_RUN_STATUS_LABEL: Record<DailyReportRunStatus, string> = {
  running: '生成中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已中止',
  auth_expired: '凭据过期',
};

export const DAILY_EFFORT_OPTIONS: readonly { value: '' | AiEffort; label: string }[] = [
  { value: '', label: '跟随 agy 默认' },
  { value: 'low', label: 'low（快）' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high（推荐）' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
];

export interface DailyReportSettingsDraft {
  enabled: boolean;
  scheduleHourUtc8: string;
  scheduleMinuteUtc8: string;
  sendFeishu: boolean;
  includeNews: boolean;
  includeOpportunities: boolean;
  model: string;
  effort: '' | AiEffort;
  timeoutSeconds: string;
}

export function dailySettingsToDraft(settings: DailyReportSettings): DailyReportSettingsDraft {
  return {
    enabled: settings.enabled,
    scheduleHourUtc8: String(settings.scheduleHourUtc8),
    scheduleMinuteUtc8: String(settings.scheduleMinuteUtc8).padStart(2, '0'),
    sendFeishu: settings.sendFeishu,
    includeNews: settings.includeNews,
    includeOpportunities: settings.includeOpportunities,
    model: settings.model ?? '',
    effort: settings.effort ?? '',
    timeoutSeconds: String(settings.timeoutSeconds),
  };
}

export function dailyDraftDirty(draft: DailyReportSettingsDraft, base: DailyReportSettings): boolean {
  const baseline = dailySettingsToDraft(base);
  const hourTrim = draft.scheduleHourUtc8.trim();
  const minTrim = draft.scheduleMinuteUtc8.trim();
  const timeoutTrim = draft.timeoutSeconds.trim();
  const hourSame = /^\d{1,2}$/.test(hourTrim) && Number(hourTrim) === base.scheduleHourUtc8;
  const minSame = /^\d{1,2}$/.test(minTrim) && Number(minTrim) === base.scheduleMinuteUtc8;
  const timeoutSame = /^\d{1,4}$/.test(timeoutTrim) && Number(timeoutTrim) === base.timeoutSeconds;
  return (
    draft.enabled !== baseline.enabled
    || !hourSame
    || !minSame
    || draft.sendFeishu !== baseline.sendFeishu
    || draft.includeNews !== baseline.includeNews
    || draft.includeOpportunities !== baseline.includeOpportunities
    || draft.model.trim() !== baseline.model
    || draft.effort !== baseline.effort
    || !timeoutSame
  );
}

export function parseDailySettingsDraft(
  draft: DailyReportSettingsDraft,
  expectedRevision: number,
): { ok: true; body: DailyReportSettings & { expectedRevision: number } } | { ok: false; error: string } {
  const hourRaw = draft.scheduleHourUtc8.trim();
  const minRaw = draft.scheduleMinuteUtc8.trim();
  const timeoutRaw = draft.timeoutSeconds.trim();
  if (!/^\d{1,2}$/.test(hourRaw)) return { ok: false, error: '定时小时（UTC+8）须为 0–23 的整数' };
  const scheduleHourUtc8 = Number(hourRaw);
  if (scheduleHourUtc8 < 0 || scheduleHourUtc8 > 23) return { ok: false, error: '定时小时（UTC+8）须在 0 到 23 之间' };

  if (!/^\d{1,2}$/.test(minRaw)) return { ok: false, error: '定时分钟须为 0–59 的整数' };
  const scheduleMinuteUtc8 = Number(minRaw);
  if (scheduleMinuteUtc8 < 0 || scheduleMinuteUtc8 > 59) return { ok: false, error: '定时分钟须在 0 到 59 之间' };

  if (!/^\d{2,3}$/.test(timeoutRaw)) return { ok: false, error: '超时时间须为 60–600 秒的整数' };
  const timeoutSeconds = Number(timeoutRaw);
  if (timeoutSeconds < 60 || timeoutSeconds > 600) return { ok: false, error: '超时时间须在 60 到 600 秒之间' };

  const modelTrim = draft.model.trim();
  if (modelTrim && !MODEL_SLUG_RE.test(modelTrim)) {
    return { ok: false, error: '模型名格式无效（留空跟随 agy 默认）' };
  }

  return {
    ok: true,
    body: {
      expectedRevision,
      enabled: draft.enabled,
      scheduleHourUtc8,
      scheduleMinuteUtc8,
      sendFeishu: draft.sendFeishu,
      includeNews: draft.includeNews,
      includeOpportunities: draft.includeOpportunities,
      model: modelTrim || null,
      effort: draft.effort || null,
      timeoutSeconds,
    },
  };
}

export interface DailyRobotDraft {
  webhook: string;
  secret: string;
  keepWebhook: boolean;
  secretMode: 'set' | 'keep' | 'clear';
}

export function emptyRobotDraft(configured: boolean, hasSecret: boolean): DailyRobotDraft {
  return {
    webhook: '',
    secret: '',
    keepWebhook: false,
    secretMode: configured && hasSecret ? 'keep' : 'set',
  };
}

export function parseDailyRobotDraft(
  draft: DailyRobotDraft,
  configured: boolean,
  hasSecret = true,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const body: Record<string, unknown> = {};
  if (draft.keepWebhook) {
    if (!configured) return { ok: false, error: '尚未配置日报机器人，请填写完整 Webhook 地址' };
    body.keepWebhook = true;
  } else {
    const hook = draft.webhook.trim();
    if (!FEISHU_HOOK_RE.test(hook)) {
      return { ok: false, error: '请输入合法的飞书或 Lark 自定义机器人 Webhook 地址（https://open.feishu.cn/open-apis/bot/v2/hook/...）' };
    }
    body.webhook = hook;
  }

  if (draft.secretMode === 'clear') {
    body.clearSecret = true;
  } else if (draft.secretMode === 'keep') {
    if (!configured || !hasSecret) {
      return { ok: false, error: '当前未配置签名密钥，请改选“设置或留空”' };
    }
    body.keepSecret = true;
  } else {
    const sec = draft.secret.trim();
    if (sec) {
      if (!FEISHU_SECRET_RE.test(sec)) {
        return { ok: false, error: '签名密钥格式无效（须为 1–128 位可见 ASCII 字符）' };
      }
      body.secret = sec;
    } else {
      body.secret = null;
    }
  }
  return { ok: true, body };
}

const PRIORITY_RANK: Record<DailyReportPriority, number> = { high: 0, medium: 1, low: 2 };
const STATUS_RANK: Record<DailyReportStatus, number> = { critical: 0, warning: 1, attention: 2, healthy: 3 };

/** Sort action items by severity (`high > medium > low`), preserving original order for ties. */
export function sortDailyActionItems(items: readonly DailyReportActionItem[]): DailyReportActionItem[] {
  return [...items].sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
}

/** Sort strategy sections by severity (`critical > warning > attention > healthy`), preserving order for ties. */
export function sortDailyStrategySections(sections: readonly DailyReportStrategySection[]): DailyReportStrategySection[] {
  return [...sections].sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status]);
}

/**
 * Splits strategy sections into primary visible highlights vs folded routine-healthy sections.
 * v2 reports only include notable modules so all entries stay visible; legacy v1 archives fold healthy modules.
 */
export function partitionDailyStrategySections(
  sections: readonly DailyReportStrategySection[],
  formatVersion?: number,
): { primary: DailyReportStrategySection[]; foldedHealthy: DailyReportStrategySection[] } {
  const sorted = sortDailyStrategySections(sections);
  if (formatVersion === 2) {
    return { primary: sorted, foldedHealthy: [] };
  }
  return {
    primary: sorted.filter(sec => sec.status !== 'healthy'),
    foldedHealthy: sorted.filter(sec => sec.status === 'healthy'),
  };
}

export function hasDailyMarketContent(mn: DailyReportOutput['marketAndNews']): boolean {
  return Boolean(
    mn.summary.trim()
    || mn.opportunities.some(s => s.trim().length > 0)
    || mn.newsHighlights.some(s => s.trim().length > 0),
  );
}

export function dailyMarketHeading(mn: DailyReportOutput['marketAndNews']): string {
  const hasOpps = mn.opportunities.some(s => s.trim().length > 0);
  const hasNews = mn.newsHighlights.some(s => s.trim().length > 0);
  if (hasOpps && !hasNews) return '交易机会';
  if (!hasOpps && hasNews) return '强相关快讯';
  return '交易机会与快讯';
}

export function isDailyReportQuiet(output: Pick<DailyReportOutput, 'overallStatus' | 'actionItems'>): boolean {
  return output.overallStatus === 'healthy' && output.actionItems.length === 0;
}

export function formatScheduleUtc8(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} UTC+8`;
}

const DAILY_USD_FMT = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatChinaDateTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '--';
  const totalMinutes = Math.floor((ms + 8 * 3_600_000) / 60_000);
  const days = Math.floor(totalMinutes / 1_440);
  const minOfDay = totalMinutes - days * 1_440;
  const hour = Math.trunc(minOfDay / 60);
  const minute = minOfDay - hour * 60;
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.trunc((doe - Math.trunc(doe / 1_460) + Math.trunc(doe / 36_524) - Math.trunc(doe / 146_096)) / 365);
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.trunc(yoe / 4) - Math.trunc(yoe / 100));
  const mp = Math.trunc((5 * doy + 2) / 153);
  const day = doy - Math.trunc((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  const two = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${year}-${two(month)}-${two(day)} ${two(hour)}:${two(minute)}`;
}

function pad3Daily(n: number): string {
  return n < 10 ? `00${n}` : n < 100 ? `0${n}` : String(n);
}

function formatGroupedIntDaily(n: number): string {
  if (n < 1_000) return String(n);
  if (n < 1_000_000) {
    const hi = Math.trunc(n / 1_000);
    return `${hi},${pad3Daily(n - hi * 1_000)}`;
  }
  if (n < 1_000_000_000) {
    const hi = Math.trunc(n / 1_000_000);
    const rem = n - hi * 1_000_000;
    const mid = Math.trunc(rem / 1_000);
    return `${hi},${pad3Daily(mid)},${pad3Daily(rem - mid * 1_000)}`;
  }
  const hi = Math.trunc(n / 1_000_000_000);
  const rem1 = n - hi * 1_000_000_000;
  const mid1 = Math.trunc(rem1 / 1_000_000);
  const rem2 = rem1 - mid1 * 1_000_000;
  const mid2 = Math.trunc(rem2 / 1_000);
  return `${hi},${pad3Daily(mid1)},${pad3Daily(mid2)},${pad3Daily(rem2 - mid2 * 1_000)}`;
}

export function formatUsd(value: number | null | undefined, signed = false): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '待同步';
  const abs = Math.abs(value);
  if (abs < 1e12) {
    const scaled = abs * 100;
    if (canRoundScaled(scaled)) {
      const rounded = Math.round(scaled);
      const whole = Math.trunc(rounded / 100);
      const frac = rounded - whole * 100;
      const fracStr = frac < 10 ? `0${frac}` : String(frac);
      const prefix = value < 0 && rounded > 0 ? '-' : signed && value > 0 ? '+' : '';
      return `${prefix}${formatGroupedIntDaily(whole)}.${fracStr}`;
    }
  }
  const sign = signed && value > 0 ? '+' : '';
  return `${sign}${DAILY_USD_FMT.format(value)}`;
}

export function formatPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '--';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '--';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}
