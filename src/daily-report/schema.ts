// Schema, types, strict validation, and UTC+8 scheduling helpers for platform-wide daily AI reports (docs/daily-report.md).
import { ContractError, exactKeys } from '../contracts.ts';
import { AI_EFFORTS, MODEL_SLUG_RE, type AiEffort } from '../ai/agy-runner.ts';

export const UTC8_OFFSET_MS = 8 * 3_600_000;
export const DAY_MS = 86_400_000;
export const SCHEDULE_GRACE_MS = 2 * 3_600_000;

export type DailyReportStatus = 'healthy' | 'attention' | 'warning' | 'critical';
export type DailyReportTrigger = 'manual' | 'scheduled';
export type DailyReportRunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'auth_expired';
export type DailyReportDeliveryStatus = 'pending' | 'sent' | 'failed' | 'skipped';
export type DailyReportPriority = 'high' | 'medium' | 'low';

export const OVERALL_STATUSES: readonly DailyReportStatus[] = ['healthy', 'attention', 'warning', 'critical'];
export const ACTION_PRIORITIES: readonly DailyReportPriority[] = ['high', 'medium', 'low'];

export interface DailyReportSettings {
  enabled: boolean;
  scheduleHourUtc8: number;
  scheduleMinuteUtc8: number;
  sendFeishu: boolean;
  includeNews: boolean;
  includeOpportunities: boolean;
  model: string | null;
  effort: AiEffort | null;
  timeoutSeconds: number;
}

export const DEFAULT_DAILY_REPORT_SETTINGS: DailyReportSettings = {
  enabled: false,
  scheduleHourUtc8: 12,
  scheduleMinuteUtc8: 0,
  sendFeishu: true,
  includeNews: true,
  includeOpportunities: true,
  model: null,
  effort: null,
  timeoutSeconds: 240,
};

export interface DailyReportAuthStatus {
  ok: boolean;
  since: number | null;
  message: string | null;
  episode: number;
}

export const okDailyReportAuth = (episode = 0): DailyReportAuthStatus => ({
  ok: true,
  since: null,
  message: null,
  episode,
});

export interface DailyNetWorthSourceFact {
  project: string;
  kind: string;
  changeUsd: number;
  currentUsd: number | null;
}

export interface DailyNetWorthTrendPoint {
  date: string;
  adjustedUsd: number;
  changeUsd: number;
  partial: boolean;
}

export interface DailyNetWorthFact {
  status: 'ok' | 'disabled' | 'not_imported' | 'unavailable';
  error: string | null;
  todayDate: string;
  snapshotDate: string | null;
  previousDate: string | null;
  gapDays: number | null;
  noSnapshot: boolean;
  staleSnapshot: boolean;
  partial: boolean;
  /** Snapshot-aligned measures paired with dailyChangeUsd (or live ledger measures when noSnapshot is true). */
  heldUsd: number | null;
  withdrawnUsd: number | null;
  adjustedUsd: number | null;
  /** Current live ledger measures when they differ from the latest daily snapshot. */
  liveHeldUsd: number | null;
  liveWithdrawnUsd: number | null;
  liveAdjustedUsd: number | null;
  previousAdjustedUsd: number | null;
  dailyChangeUsd: number | null;
  dailyChangePct: number | null;
  heldChangeUsd: number | null;
  withdrawnChangeUsd: number | null;
  knownCashFlowUsd: number | null;
  cashFlowStatus?: 'known' | 'none' | 'incomplete' | 'missing';
  cashFlowPending?: number;
  cashFlowMissingRate?: number;
  knownPositionChangeUsd: number | null;
  unexplainedUsd: number | null;
  topSources: DailyNetWorthSourceFact[];
  recentTrend: DailyNetWorthTrendPoint[];
}

export interface DailyReportSourceStatus {
  id: string;
  label: string;
  status: 'ok' | 'degraded' | 'disabled' | 'unavailable';
  note: string | null;
}

export interface DailyReportStrategyOverviewItem {
  id: string;
  label: string;
  status: 'ok' | 'warning' | 'degraded' | 'idle';
  activeCount: number | null;
  attentionCount: number;
  summary: string;
}

export interface DailyReportStrategyPnlItem {
  module: string;
  label: string;
  window: string;
  currency?: string | null;
  realizedBasis?: 'gross';
  realizedUsd: number | null;
  unrealizedUsd: number | null;
  fundingUsd: number | null;
  netUsd: number | null;
  note?: string | null;
}

export interface DailyReportExecutionReviewItem {
  module: string;
  label: string;
  kind: 'residual_leg' | 'abnormal_fill' | 'slippage' | 'attention' | 'revert' | 'halt';
  severity: 'high' | 'medium';
  count: number;
  summary: string;
}

export interface DailyReportFacts {
  collectedAt: number;
  reportDate: string;
  netWorth: DailyNetWorthFact;
  moduleCounts: {
    enabled: number;
    ok: number;
    degraded: number;
    unavailable: number;
  };
  problemLogCount24h: number;
  dependencyIncidentsOpen: number;
  sources: DailyReportSourceStatus[];
  /** Optional deterministic rollups added in v0.307+; omitted on archived v1/v2 records. */
  strategyOverview?: DailyReportStrategyOverviewItem[];
  pnlAttribution?: DailyReportStrategyPnlItem[];
  executionReview?: DailyReportExecutionReviewItem[];
}

export interface DailyReportStrategySection {
  module: string;
  status: DailyReportStatus;
  summary: string;
  keyMetrics: string[];
}

export interface DailyReportActionItem {
  priority: DailyReportPriority;
  title: string;
  detail: string;
  issueKey?: string;
}

export interface DailyReportOutput {
  formatVersion?: 2;
  reportDate: string;
  overallStatus: DailyReportStatus;
  headline: string;
  executiveSummary: string;
  netWorthSummary: string;
  yesterdayComparison: string;
  systemHealth: {
    status: DailyReportStatus;
    summary: string;
    highlights: string[];
  };
  strategySections: DailyReportStrategySection[];
  marketAndNews: {
    summary: string;
    opportunities: string[];
    newsHighlights: string[];
  };
  actionItems: DailyReportActionItem[];
  riskNotes: string;
}

export interface DailyReportRecord {
  id: string;
  runId: string;
  reportDate: string;
  createdAt: number;
  trigger: DailyReportTrigger;
  provider: string;
  model: string | null;
  effort: AiEffort | null;
  facts: DailyReportFacts;
  output: DailyReportOutput;
  deliveryStatus: DailyReportDeliveryStatus;
  deliveredAt: number | null;
  deliveryError: string | null;
  deliveryAttempts: number;
}

export interface DailyReportRunRecord {
  id: string;
  trigger: DailyReportTrigger;
  reportDate: string;
  startedAt: number;
  finishedAt: number | null;
  status: DailyReportRunStatus;
  durationMs: number | null;
  provider: string;
  model: string | null;
  reportId: string | null;
  error: string | null;
  promptBytes: number;
  collectedSources: number;
  degradedSources: number;
}

export interface DailyReportMemoryDay {
  date: string;
  overallStatus: DailyReportStatus;
  adjustedUsd: number | null;
  dailyChangeUsd: number | null;
  headline: string;
}

export interface DailyReportIvQuality {
  d365Complete: boolean | null;
  sampleDays365: number | null;
  sourceAt: number | null;
  receivedAt: number | null;
  stale: boolean | null;
  validForExtreme365: boolean;
  invalidReason: string | null;
}

export interface DailyReportMetricsSnapshot {
  reportDate: string;
  netWorth?: {
    snapshotDate: string | null;
    adjustedUsd: number | null;
    liveAdjustedUsd: number | null;
    dailyChangeUsd: number | null;
    dailyChangePct: number | null;
    heldUsd: number | null;
    withdrawnUsd: number | null;
    knownPositionChangeUsd: number | null;
    unexplainedUsd: number | null;
  };
  positions?: {
    totalPositions: number;
    hedgedAssetsCount: number;
    staleOrErrorScopes: number;
  };
  system?: {
    enabledSources: number;
    degradedSources: number;
    problemLogCount24h: number;
    openDependencyIncidents: number;
  };
  dualLeg?: {
    oilHeldCount: number | null;
    oilReviewRules: number | null;
    oilBlockedRules: number | null;
    oilPnlNetUsd: number | null;
    oilPnlRange?: string | null;
    oilPnlCurrency?: string | null;
    oilPnlWindowStart?: number | null;
    oilPnlWindowEnd?: number | null;
    oilPnlCursorAt?: number | null;
    hynixHeldCount: number | null;
    hynixUnpairedVenues: number | null;
    goldoilHeldCount: number | null;
    nativePairCount: number | null;
    nativeUnmatchedCount: number | null;
    nativeReviewRules: number | null;
    nativeUnrealizedPnlUsd: number | null;
  };
  options?: {
    positionCount: number | null;
    totalEquityUsd: number | null;
    maintMarginRate: number | null;
    delta: number | null;
    gamma: number | null;
    vega: number | null;
    theta: number | null;
    btcDvol: number | null;
    btcIvPct365: number | null;
    btcIvQuality?: DailyReportIvQuality | null;
    ethDvol: number | null;
    ethIvPct365: number | null;
    ethIvQuality?: DailyReportIvQuality | null;
  };
  dex?: {
    livePositionCount: number | null;
    liveTodayNetUsd: number | null;
    liveTotalNetUsd: number | null;
    scalpPositionCount: number | null;
    scalpTodayNetUsd: number | null;
    scalpTotalNetUsd: number | null;
    scalpFillRate: number | null;
    scalpSlippageBps: number | null;
    arbActiveCount: number | null;
    orphanCount: number | null;
  };
  mev?: {
    mode: string | null;
    todaySuccess: number | null;
    todayReverted: number | null;
    todayProfitUsd: number | null;
    todayGasEth: number | null;
  };
  apyx?: {
    apxToCrDiscountPct: number | null;
    zone: string | null;
    cappedCr: number | null;
    estimatedLiveCr: number | null;
    execOpenPositions: number | null;
    execTodayPnlUsd: number | null;
    flashActivePositions: number | null;
    flashProjectedLtvPct: number | null;
  };
  fundingbook?: {
    equity: number | null;
    funding: number | null;
    fees: number | null;
    positionCount: number | null;
    expectedApr: number | null;
  };
  market?: {
    varTopFundingGapApr: number | null;
    varTopSymbol: string | null;
    chainArbTopNetBps: number | null;
    chainArbTopSymbol: string | null;
  };
  crossEx?: {
    configured: boolean;
    status: string | null;
    residualShares: number | null;
    pendingConflict: boolean | null;
    iocConflict?: boolean | null;
    ledgerBlocked: boolean | null;
  };
  exdivArb?: {
    activePositions: number | null;
    attentionCount: number | null;
    realizedPnlUsd: number | null;
    realizedBasis?: 'closed_live_gross';
    estimatedPnlUsd: number | null;
  };
  capYt?: {
    effectiveYt: number | null;
    accruedCap: number | null;
    coverageAccruedPct: number | null;
    netPnlUsd: number | null;
    roiPct: number | null;
  };
  fundingArb?: {
    multiVenueAssets: number | null;
    highStabilityPairs: number | null;
    strongGapPairs: number | null;
    bestNetAnn: number | null;
  };
  tokenRegime?: {
    radarCandidates: number | null;
    watchedCount: number | null;
    highRiskOrSqueezeCount: number | null;
    alerts24hCount: number | null;
  };
  crowdsec?: {
    state: string | null;
    activeBans: number | null;
    sshAlerts24h: number | null;
    droppedPackets: number | null;
  };
}

export interface DailyReportTrackedItem {
  key: string;
  source: 'system' | 'action';
  title: string;
  severity: DailyReportPriority;
  firstSeenDate: string;
  lastSeenDate: string;
  /** Last confirmed fault observation for sources that timestamp successful reads. */
  lastSeenAt?: number;
  daysOpen: number;
  remindCount: number;
  lastMetric?: string;
  lastMagnitude?: number;
  cooldownUntilDate?: string;
}

export interface DailyReportMemory {
  updatedAt: number | null;
  lastReportDate: string | null;
  lastOverallStatus: DailyReportStatus | null;
  lastHeadline: string | null;
  openRisks: string[];
  openActions: string[];
  recentDays: DailyReportMemoryDay[];
  metricsSnapshot: DailyReportMetricsSnapshot | null;
  prevDayMetricsSnapshot: DailyReportMetricsSnapshot | null;
  trackedItems: DailyReportTrackedItem[];
}

export const emptyDailyReportMemory = (): DailyReportMemory => ({
  updatedAt: null,
  lastReportDate: null,
  lastOverallStatus: null,
  lastHeadline: null,
  openRisks: [],
  openActions: [],
  recentDays: [],
  metricsSnapshot: null,
  prevDayMetricsSnapshot: null,
  trackedItems: [],
});

export interface DailyReportScheduleState {
  lastScheduledDate: string | null;
  lastAttemptDate: string | null;
  attemptCount: number;
  retryAfter: number | null;
}

export const emptyScheduleState = (): DailyReportScheduleState => ({
  lastScheduledDate: null,
  lastAttemptDate: null,
  attemptCount: 0,
  retryAfter: null,
});

/** UTC+8 calendar date (YYYY-MM-DD), aligned with asset daily-changes.ts. */
export function chinaDateOf(ms: number): string {
  return new Date(ms + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

/** Shifts a YYYY-MM-DD date string by whole days. */
export function shiftChinaDate(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole calendar days between two YYYY-MM-DD dates (toDate - fromDate); returns 0 if invalid. */
export function dateDiffDays(fromDate: string, toDate: string): number {
  if (!isValidCalendarDate(fromDate) || !isValidCalendarDate(toDate)) return 0;
  return Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS);
}

/** Epoch ms for a given UTC+8 YYYY-MM-DD HH:mm. */
export function chinaDueAt(dateStr: string, hour: number, minute: number): number {
  return Date.parse(`${dateStr}T00:00:00Z`) + (hour * 60 + minute) * 60_000 - UTC8_OFFSET_MS;
}

/** Computes the next scheduled timestamp (UTC ms) respecting grace window, completed date, retry backoff and daily cap. */
export function nextScheduledAt(
  nowMs: number,
  hour: number,
  minute: number,
  lastScheduledDate: string | null,
  graceMs = SCHEDULE_GRACE_MS,
  schedule?: Pick<DailyReportScheduleState, 'lastAttemptDate' | 'attemptCount' | 'retryAfter'>,
  maxDailyAttempts = 2,
): number {
  const today = chinaDateOf(nowMs);
  const todayDue = chinaDueAt(today, hour, minute);
  const tomorrowDue = chinaDueAt(shiftChinaDate(today, 1), hour, minute);
  if (lastScheduledDate === today || nowMs > todayDue + graceMs) {
    return tomorrowDue;
  }
  if (schedule && schedule.lastAttemptDate === today) {
    if (schedule.attemptCount >= maxDailyAttempts) return tomorrowDue;
    if (schedule.retryAfter !== null) {
      return schedule.retryAfter <= todayDue + graceMs ? Math.max(todayDue, schedule.retryAfter) : tomorrowDue;
    }
  }
  return todayDue;
}

/** Formats HH:mm in UTC+8. */
export function formatScheduleTime(hour: number, minute: number): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/** JSON Schema passed to headless agy for strict structured output. */
export const DAILY_REPORT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: [
    'reportDate',
    'overallStatus',
    'headline',
    'executiveSummary',
    'netWorthSummary',
    'yesterdayComparison',
    'systemHealth',
    'strategySections',
    'marketAndNews',
    'actionItems',
    'riskNotes',
  ],
  properties: {
    reportDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    overallStatus: { type: 'string', enum: [...OVERALL_STATUSES] },
    headline: { type: 'string', minLength: 1, maxLength: 90 },
    executiveSummary: { type: 'string', minLength: 0, maxLength: 420 },
    netWorthSummary: { type: 'string', minLength: 0, maxLength: 260 },
    yesterdayComparison: { type: 'string', minLength: 0, maxLength: 320 },
    systemHealth: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'summary', 'highlights'],
      properties: {
        status: { type: 'string', enum: [...OVERALL_STATUSES] },
        summary: { type: 'string', minLength: 0, maxLength: 240 },
        highlights: {
          type: 'array',
          maxItems: 4,
          items: { type: 'string', minLength: 1, maxLength: 160 },
        },
      },
    },
    strategySections: {
      type: 'array',
      maxItems: 8,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['module', 'status', 'summary', 'keyMetrics'],
        properties: {
          module: { type: 'string', minLength: 1, maxLength: 60 },
          status: { type: 'string', enum: [...OVERALL_STATUSES] },
          summary: { type: 'string', minLength: 1, maxLength: 240 },
          keyMetrics: {
            type: 'array',
            maxItems: 4,
            items: { type: 'string', minLength: 1, maxLength: 90 },
          },
        },
      },
    },
    marketAndNews: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'opportunities', 'newsHighlights'],
      properties: {
        summary: { type: 'string', minLength: 0, maxLength: 220 },
        opportunities: {
          type: 'array',
          maxItems: 3,
          items: { type: 'string', minLength: 1, maxLength: 160 },
        },
        newsHighlights: {
          type: 'array',
          maxItems: 2,
          items: { type: 'string', minLength: 1, maxLength: 160 },
        },
      },
    },
    actionItems: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['priority', 'title', 'detail', 'issueKey'],
        properties: {
          priority: { type: 'string', enum: [...ACTION_PRIORITIES] },
          title: { type: 'string', minLength: 1, maxLength: 100 },
          detail: { type: 'string', minLength: 1, maxLength: 220 },
          issueKey: { type: 'string', minLength: 0, maxLength: 48 },
        },
      },
    },
    riskNotes: { type: 'string', minLength: 0, maxLength: 240 },
  },
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const isValidCalendarDate = (date: string): boolean => {
  if (!DATE_RE.test(date)) return false;
  const parsed = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === date;
};
const stripControls = (text: string): string => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
const cleanText = (value: unknown, name: string, maxLen: number, allowEmpty = false): string => {
  if (typeof value !== 'string') throw new Error(`日报输出缺少有效字段 ${name}`);
  const cleaned = stripControls(value);
  if (!allowEmpty && !cleaned) throw new Error(`日报输出字段 ${name} 不能为空`);
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
};

const cleanStringList = (value: unknown, name: string, maxItems: number, maxLen: number): string[] => {
  if (!Array.isArray(value)) throw new Error(`日报输出字段 ${name} 须为数组`);
  const out: string[] = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== 'string') throw new Error(`日报输出字段 ${name} 元素须为文本`);
    const cleaned = stripControls(item);
    if (!cleaned) continue;
    out.push(cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned);
  }
  return out;
};

const parseStatus = (value: unknown, name: string): DailyReportStatus => {
  if (typeof value !== 'string' || !OVERALL_STATUSES.includes(value as DailyReportStatus)) {
    throw new Error(`日报输出字段 ${name} 无效：${String(value)}`);
  }
  return value as DailyReportStatus;
};

/** Strictly validates and normalizes the structured JSON output produced by headless agy. */
export function parseDailyReportOutput(raw: unknown, authoritativeDate?: string): DailyReportOutput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('日报输出不是 JSON 对象');
  const item = raw as Record<string, unknown>;
  const rawDate = typeof item.reportDate === 'string' ? stripControls(item.reportDate) : '';
  // Always pin reportDate to the server's authoritative collection date when supplied so model drift cannot corrupt archive/memory.
  const reportDate = authoritativeDate && isValidCalendarDate(authoritativeDate)
    ? authoritativeDate
    : (isValidCalendarDate(rawDate) ? rawDate : '');
  if (!reportDate) throw new Error('日报输出缺少有效的 reportDate');

  const overallStatus = parseStatus(item.overallStatus, 'overallStatus');

  if (typeof item.systemHealth !== 'object' || item.systemHealth === null || Array.isArray(item.systemHealth)) {
    throw new Error('日报输出缺少 systemHealth 对象');
  }
  const sys = item.systemHealth as Record<string, unknown>;
  const systemHealth = {
    status: parseStatus(sys.status, 'systemHealth.status'),
    summary: cleanText(sys.summary, 'systemHealth.summary', 240, true),
    highlights: cleanStringList(sys.highlights, 'systemHealth.highlights', 4, 160),
  };

  if (!Array.isArray(item.strategySections)) throw new Error('日报输出 strategySections 须为数组');
  const strategySections: DailyReportStrategySection[] = [];
  for (const rawSection of item.strategySections.slice(0, 8)) {
    if (typeof rawSection !== 'object' || rawSection === null || Array.isArray(rawSection)) {
      throw new Error('日报输出 strategySections 元素须为对象');
    }
    const sec = rawSection as Record<string, unknown>;
    strategySections.push({
      module: cleanText(sec.module, 'strategySections[].module', 60),
      status: parseStatus(sec.status, 'strategySections[].status'),
      summary: cleanText(sec.summary, 'strategySections[].summary', 240),
      keyMetrics: cleanStringList(sec.keyMetrics, 'strategySections[].keyMetrics', 4, 90),
    });
  }

  if (typeof item.marketAndNews !== 'object' || item.marketAndNews === null || Array.isArray(item.marketAndNews)) {
    throw new Error('日报输出缺少 marketAndNews 对象');
  }
  const mn = item.marketAndNews as Record<string, unknown>;
  const marketAndNews = {
    summary: cleanText(mn.summary, 'marketAndNews.summary', 220, true),
    opportunities: cleanStringList(mn.opportunities, 'marketAndNews.opportunities', 3, 160),
    newsHighlights: cleanStringList(mn.newsHighlights, 'marketAndNews.newsHighlights', 2, 160),
  };

  if (!Array.isArray(item.actionItems)) throw new Error('日报输出 actionItems 须为数组');
  const actionItems: DailyReportActionItem[] = [];
  for (const rawAction of item.actionItems.slice(0, 5)) {
    if (typeof rawAction !== 'object' || rawAction === null || Array.isArray(rawAction)) {
      throw new Error('日报输出 actionItems 元素须为对象');
    }
    const act = rawAction as Record<string, unknown>;
    const priority = act.priority;
    if (typeof priority !== 'string' || !ACTION_PRIORITIES.includes(priority as DailyReportPriority)) {
      throw new Error(`日报输出 actionItems[].priority 无效：${String(priority)}`);
    }
    const issueKeyRaw = typeof act.issueKey === 'string' ? stripControls(act.issueKey).slice(0, 48) : '';
    actionItems.push({
      priority: priority as DailyReportPriority,
      title: cleanText(act.title, 'actionItems[].title', 100),
      detail: cleanText(act.detail, 'actionItems[].detail', 220),
      ...(issueKeyRaw ? { issueKey: issueKeyRaw } : {}),
    });
  }

  return {
    formatVersion: 2,
    reportDate,
    overallStatus,
    headline: cleanText(item.headline, 'headline', 140),
    executiveSummary: cleanText(item.executiveSummary, 'executiveSummary', 420, true),
    netWorthSummary: cleanText(item.netWorthSummary, 'netWorthSummary', 260, true),
    yesterdayComparison: cleanText(item.yesterdayComparison, 'yesterdayComparison', 320, true),
    systemHealth,
    strategySections,
    marketAndNews,
    actionItems,
    riskNotes: cleanText(item.riskNotes, 'riskNotes', 240, true),
  };
}

/** Validates POST /api/daily-report/settings request body with optimistic-lock revision. */
export function parseDailyReportSettingsInput(body: unknown): { expectedRevision: number; settings: DailyReportSettings } {
  const raw = exactKeys(body, [
    'expectedRevision',
    'enabled',
    'scheduleHourUtc8',
    'scheduleMinuteUtc8',
    'sendFeishu',
    'includeNews',
    'includeOpportunities',
    'model',
    'effort',
    'timeoutSeconds',
  ]);
  if (typeof raw.expectedRevision !== 'number' || !Number.isSafeInteger(raw.expectedRevision) || raw.expectedRevision < 0) {
    throw new ContractError(400, 'invalid_settings', '缺少有效的设置版本号 expectedRevision');
  }
  for (const [key, label] of [
    ['enabled', '定时开关'],
    ['sendFeishu', '推送飞书开关'],
    ['includeNews', '包含快讯开关'],
    ['includeOpportunities', '包含市场机会开关'],
  ] as const) {
    if (typeof raw[key] !== 'boolean') throw new ContractError(400, 'invalid_settings', `${label}须为布尔值`);
  }
  if (typeof raw.scheduleHourUtc8 !== 'number' || !Number.isSafeInteger(raw.scheduleHourUtc8) || raw.scheduleHourUtc8 < 0 || raw.scheduleHourUtc8 > 23) {
    throw new ContractError(400, 'invalid_settings', '定时小时（UTC+8）须为 0–23 的整数');
  }
  if (typeof raw.scheduleMinuteUtc8 !== 'number' || !Number.isSafeInteger(raw.scheduleMinuteUtc8) || raw.scheduleMinuteUtc8 < 0 || raw.scheduleMinuteUtc8 > 59) {
    throw new ContractError(400, 'invalid_settings', '定时分钟须为 0–59 的整数');
  }
  let model: string | null = null;
  if (raw.model !== null && raw.model !== '') {
    if (typeof raw.model !== 'string' || !MODEL_SLUG_RE.test(raw.model.trim())) {
      throw new ContractError(400, 'invalid_settings', '模型名格式无效（留空使用 agy 默认模型）');
    }
    model = raw.model.trim();
  }
  let effort: AiEffort | null = null;
  if (raw.effort !== null && raw.effort !== '') {
    if (typeof raw.effort !== 'string' || !AI_EFFORTS.includes(raw.effort as AiEffort)) {
      throw new ContractError(400, 'invalid_settings', '推理档位须为 low / medium / high / xhigh / max 或留空');
    }
    effort = raw.effort as AiEffort;
  }
  if (typeof raw.timeoutSeconds !== 'number' || !Number.isSafeInteger(raw.timeoutSeconds) || raw.timeoutSeconds < 60 || raw.timeoutSeconds > 600) {
    throw new ContractError(400, 'invalid_settings', '超时时间须为 60–600 秒的整数');
  }
  return {
    expectedRevision: raw.expectedRevision,
    settings: {
      enabled: raw.enabled as boolean,
      scheduleHourUtc8: raw.scheduleHourUtc8,
      scheduleMinuteUtc8: raw.scheduleMinuteUtc8,
      sendFeishu: raw.sendFeishu as boolean,
      includeNews: raw.includeNews as boolean,
      includeOpportunities: raw.includeOpportunities as boolean,
      model,
      effort,
      timeoutSeconds: raw.timeoutSeconds,
    },
  };
}
