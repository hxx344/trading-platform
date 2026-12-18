// 告警值班治理引擎（docs/feishu-alerts.md）：
// - P0/P1/P2 严重级别判定
// - 维护/免打扰静默窗（一次性截止窗 + 每日 UTC+8 周期窗，可配置是否放行 P0）
// - 告警风暴折叠与周期汇总
// - 正常更新/重启窗口合并（抑制重启 4 连刷屏，绝不延迟故障与自动恢复拦截）
// - 飞书限流（code 11233 / HTTP 429）退避与主通道健康计数
// - notify.sqlite 只加不改增量表：alert_policy_config / alert_runtime_state / alert_history（Ack 闭环）
import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openManagedSqlite, type ManagedSqlite } from '../core/sqlite-base.ts';
import { ContractError, exactKeys } from '../contracts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { alertCategoryMeta, type AlertCategory } from './feishu-alerts.ts';
import { classifyAlertSeverity, parseAlertText, type AlertSeverity } from './feishu-card.ts';

/** 定时运行摘要非零间隔安全下限（分钟），避免 10 分钟高频叠加告警触发飞书 code 11233 群限流。 */
export const MIN_SUMMARY_MINUTES = 15;
export const DEFAULT_STORM_WINDOW_SEC = 60;
export const MIN_STORM_WINDOW_SEC = 10;
export const MAX_STORM_WINDOW_SEC = 600;
export const DEFAULT_STORM_THRESHOLD = 5;
export const MIN_STORM_THRESHOLD = 2;
export const MAX_STORM_THRESHOLD = 50;
export const DEFAULT_RESTART_WINDOW_SEC = 45;
export const MIN_RESTART_WINDOW_SEC = 10;
export const MAX_RESTART_WINDOW_SEC = 180;
export const RESTART_GAP_MAX_MS = 120_000;
export const MAX_QUIET_DURATION_MS = 30 * 86_400_000;
export const MAX_QUIET_REASON_LEN = 80;
export const MAX_ACK_NOTE_LEN = 120;
export const ALERT_HISTORY_RETENTION_MS = 30 * 86_400_000;
export const ALERT_HISTORY_MAX_ROWS = 2_000;
const MAX_STORM_BUCKETS = 512;
const RATE_LIMIT_BASE_MS = 30_000;
const RATE_LIMIT_MAX_MS = 5 * 60_000;
const UTC8_OFFSET_MS = 8 * 3_600_000;
const CLOCK_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** 非恢复类消息归入 P0 的核心资金与安全故障类别。 */
const P0_CATEGORIES = new Set<AlertCategory>([
  'service-fault',
  'job-fault',
  'apyx-fault',
  'cex-wick-fault',
  'exdiv-arb-fault',
  'dex-live',
  'mev-fault',
  'crossex-fault',
]);

export function resolveAlertSeverity(text: string, category?: AlertCategory): AlertSeverity {
  const meta = category ? alertCategoryMeta(category) : null;
  return classifyAlertSeverity(text, {
    categoryCritical: meta?.critical ?? false,
    forceP0Category: category !== undefined && P0_CATEGORIES.has(category),
  });
}

export interface AlertPolicyConfig {
  /** 一次性维护静默截止时间（UTC ms）；null 表示未设置临时静默。 */
  quietUntil: number | null;
  /** 是否启用每日 UTC+8 免打扰静默窗。 */
  dailyQuietEnabled: boolean;
  /** 每日免打扰起始（UTC+8 HH:MM），null 表示未设。 */
  dailyQuietStart: string | null;
  /** 每日免打扰结束（UTC+8 HH:MM），null 表示未设。 */
  dailyQuietEnd: string | null;
  /** 静默期间是否放行 P0 资金与安全紧急告警（默认 true）。 */
  quietAllowP0: boolean;
  /** 静默备注（不含控制字符，最多 80 字）。 */
  quietReason: string;
  /** 风暴折叠滑动窗口（秒）。 */
  stormWindowSec: number;
  /** 同一告警签名在窗口内放行的上限条数，超出则折叠。 */
  stormThreshold: number;
  /** 是否启用正常更新/重启窗口合并。 */
  restartCoalesceEnabled: boolean;
  /** 启动后合并自动恢复进度的窗口（秒）。 */
  restartWindowSec: number;
  /** 收到常规 SIGTERM 停服信号时是否也抑制独立【服务停止】推送（在线更新重启默认自动抑制）。 */
  restartSuppressStop: boolean;
}

export const DEFAULT_ALERT_POLICY_CONFIG: Readonly<AlertPolicyConfig> = Object.freeze({
  quietUntil: null,
  dailyQuietEnabled: false,
  dailyQuietStart: null,
  dailyQuietEnd: null,
  quietAllowP0: true,
  quietReason: '',
  stormWindowSec: DEFAULT_STORM_WINDOW_SEC,
  stormThreshold: DEFAULT_STORM_THRESHOLD,
  restartCoalesceEnabled: true,
  restartWindowSec: DEFAULT_RESTART_WINDOW_SEC,
  // 生产分离部署（控制面/执行面解耦）与常规 systemctl restart 默认抑制独立停服刷屏，实现重启 4->1 合并；
  // 真实异常停服与崩溃走 service-fault (P0) 绝不抑制，手工长停由副服 main-watch 巡检告警兜底。
  restartSuppressStop: true,
});

export interface QuietStatus {
  active: boolean;
  mode: 'none' | 'temporary' | 'daily';
  until: number | null;
  reason: string;
  allowP0: boolean;
}

export interface PrimaryChannelHealth {
  consecutiveFailures: number;
  consecutiveRateLimits: number;
  rateLimited: boolean;
  rateLimitedUntil: number | null;
  lastFailureAt: number | null;
  lastFailureError: string | null;
}

export interface AlertPolicyView {
  available: boolean;
  error: string | null;
  now: number;
  config: AlertPolicyConfig;
  updatedAt: number | null;
  quiet: QuietStatus;
  primaryHealth: PrimaryChannelHealth;
  stats: {
    stormFoldedTotal: number;
    restartCoalescedTotal: number;
    quietMutedTotal: number;
  };
  minSummaryMinutes: number;
}

export type AlertHistoryStatus =
  | 'queued'
  | 'muted_switch'
  | 'muted_quiet'
  | 'folded_storm'
  | 'coalesced_restart'
  | 'logged_only';

export interface AlertHistoryItem {
  id: number;
  createdAt: number;
  severity: AlertSeverity;
  category: string | null;
  title: string;
  text: string;
  status: AlertHistoryStatus;
  foldedCount: number;
  outboxId: number | null;
  fallbackDelivered: boolean;
  ackRequired: boolean;
  ackedAt: number | null;
  ackedBy: string | null;
  ackNote: string | null;
}

export interface UnackedCounts {
  total: number;
  p0: number;
  p1: number;
}

export interface PolicyEvaluation {
  action: 'allow' | 'mute_quiet' | 'fold_storm' | 'coalesce_restart';
  severity: AlertSeverity;
  title: string;
  foldedCount?: number;
  quietMode?: QuietStatus['mode'];
}

export interface PendingDigest {
  kind: 'restart_digest' | 'storm_digest';
  text: string;
  category?: AlertCategory;
  severity: AlertSeverity;
}

function parseClockMinutes(hhmm: string): number {
  const match = CLOCK_HHMM_RE.exec(hhmm);
  if (!match) throw new ContractError(400, 'alert_policy_time', '免打扰时间须为 HH:MM（00:00–23:59）');
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 计算给定 UTC 毫秒时间戳在当前配置下是否处于维护/免打扰静默窗内。 */
export function evaluateQuietWindow(config: AlertPolicyConfig, at: number): QuietStatus {
  if (config.quietUntil !== null && at < config.quietUntil) {
    return {
      active: true,
      mode: 'temporary',
      until: config.quietUntil,
      reason: config.quietReason,
      allowP0: config.quietAllowP0,
    };
  }
  if (config.dailyQuietEnabled && config.dailyQuietStart && config.dailyQuietEnd) {
    const startMin = parseClockMinutes(config.dailyQuietStart);
    const endMin = parseClockMinutes(config.dailyQuietEnd);
    const utc8Ms = at + UTC8_OFFSET_MS;
    const dayStartUtc8Ms = Math.floor(utc8Ms / 86_400_000) * 86_400_000;
    const minuteOfDay = Math.floor((utc8Ms - dayStartUtc8Ms) / 60_000);
    const inRange = startMin < endMin
      ? minuteOfDay >= startMin && minuteOfDay < endMin
      : minuteOfDay >= startMin || minuteOfDay < endMin;
    if (inRange) {
      const endDayOffset = startMin < endMin || minuteOfDay < endMin ? 0 : 86_400_000;
      const until = dayStartUtc8Ms + endDayOffset + endMin * 60_000 - UTC8_OFFSET_MS;
      return {
        active: true,
        mode: 'daily',
        until,
        reason: config.quietReason || `每日免打扰（${config.dailyQuietStart}–${config.dailyQuietEnd} UTC+8）`,
        allowP0: config.quietAllowP0,
      };
    }
  }
  return { active: false, mode: 'none', until: null, reason: '', allowP0: config.quietAllowP0 };
}

function sanitizeOptionalClock(value: unknown, label: string): string | null {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new ContractError(400, 'alert_policy_time', `${label}须为 HH:MM 字符串或 null`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!CLOCK_HHMM_RE.test(trimmed)) throw new ContractError(400, 'alert_policy_time', `${label}须为 HH:MM（00:00–23:59）`);
  return trimmed;
}

function sanitizeShortText(value: unknown, maxLen: number, code: string, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ContractError(400, code, `${label}须为字符串`);
  const trimmed = value.trim();
  if (CONTROL_RE.test(trimmed)) throw new ContractError(400, code, `${label}不能包含控制字符`);
  if ([...trimmed].length > maxLen) throw new ContractError(400, code, `${label}最多 ${maxLen} 字`);
  return redactDiagnostic(trimmed);
}

function parseIntRange(value: unknown, min: number, max: number, code: string, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ContractError(400, code, `${label}须为 ${min}–${max} 的整数`);
  }
  return value;
}

function parsePolicyPatch(raw: unknown, current: AlertPolicyConfig, at: number): AlertPolicyConfig {
  const input = exactKeys(raw, [], [
    'quietUntil',
    'quietMinutes',
    'dailyQuietEnabled',
    'dailyQuietStart',
    'dailyQuietEnd',
    'quietAllowP0',
    'quietReason',
    'stormWindowSec',
    'stormThreshold',
    'restartCoalesceEnabled',
    'restartWindowSec',
    'restartSuppressStop',
  ]);
  if (input.quietUntil !== undefined && input.quietMinutes !== undefined) {
    throw new ContractError(400, 'alert_policy_quiet', 'quietUntil 与 quietMinutes 不能同时提供');
  }
  let quietUntil = current.quietUntil;
  if (input.quietMinutes !== undefined) {
    if (input.quietMinutes === null || input.quietMinutes === 0) {
      quietUntil = null;
    } else {
      const mins = parseIntRange(input.quietMinutes, 1, 43_200, 'alert_policy_quiet', '临时静默分钟数');
      quietUntil = at + mins * 60_000;
    }
  } else if (input.quietUntil !== undefined) {
    if (input.quietUntil === null) {
      quietUntil = null;
    } else if (typeof input.quietUntil !== 'number' || !Number.isSafeInteger(input.quietUntil) || input.quietUntil < 0) {
      throw new ContractError(400, 'alert_policy_quiet', 'quietUntil 须为毫秒时间戳或 null');
    } else if (input.quietUntil > at + MAX_QUIET_DURATION_MS) {
      throw new ContractError(400, 'alert_policy_quiet', '临时静默最长不超过 30 天');
    } else {
      quietUntil = input.quietUntil <= at ? null : input.quietUntil;
    }
  }
  const dailyQuietEnabled = input.dailyQuietEnabled === undefined ? current.dailyQuietEnabled : (() => {
    if (typeof input.dailyQuietEnabled !== 'boolean') throw new ContractError(400, 'alert_policy_bool', 'dailyQuietEnabled 须为布尔值');
    return input.dailyQuietEnabled;
  })();
  const dailyQuietStart = input.dailyQuietStart === undefined ? current.dailyQuietStart : sanitizeOptionalClock(input.dailyQuietStart, '每日免打扰开始时间');
  const dailyQuietEnd = input.dailyQuietEnd === undefined ? current.dailyQuietEnd : sanitizeOptionalClock(input.dailyQuietEnd, '每日免打扰结束时间');
  if ((dailyQuietStart === null) !== (dailyQuietEnd === null)) {
    throw new ContractError(400, 'alert_policy_time', '每日免打扰起止时间须同时设置或同时留空');
  }
  if (dailyQuietStart !== null && dailyQuietStart === dailyQuietEnd) {
    throw new ContractError(400, 'alert_policy_time', '每日免打扰起止时间不能相同');
  }
  if (dailyQuietEnabled && (!dailyQuietStart || !dailyQuietEnd)) {
    throw new ContractError(400, 'alert_policy_time', '启用每日免打扰前须填写起止时间');
  }
  const boolField = (val: unknown, fallback: boolean, name: string): boolean => {
    if (val === undefined) return fallback;
    if (typeof val !== 'boolean') throw new ContractError(400, 'alert_policy_bool', `${name} 须为布尔值`);
    return val;
  };
  return {
    quietUntil,
    dailyQuietEnabled,
    dailyQuietStart,
    dailyQuietEnd,
    quietAllowP0: boolField(input.quietAllowP0, current.quietAllowP0, 'quietAllowP0'),
    quietReason: input.quietReason === undefined ? current.quietReason : sanitizeShortText(input.quietReason, MAX_QUIET_REASON_LEN, 'alert_policy_reason', '静默原因'),
    stormWindowSec: input.stormWindowSec === undefined ? current.stormWindowSec : parseIntRange(input.stormWindowSec, MIN_STORM_WINDOW_SEC, MAX_STORM_WINDOW_SEC, 'alert_policy_storm', '风暴窗口秒数'),
    stormThreshold: input.stormThreshold === undefined ? current.stormThreshold : parseIntRange(input.stormThreshold, MIN_STORM_THRESHOLD, MAX_STORM_THRESHOLD, 'alert_policy_storm', '风暴阈值'),
    restartCoalesceEnabled: boolField(input.restartCoalesceEnabled, current.restartCoalesceEnabled, 'restartCoalesceEnabled'),
    restartWindowSec: input.restartWindowSec === undefined ? current.restartWindowSec : parseIntRange(input.restartWindowSec, MIN_RESTART_WINDOW_SEC, MAX_RESTART_WINDOW_SEC, 'alert_policy_restart', '重启合并窗口秒数'),
    restartSuppressStop: boolField(input.restartSuppressStop, current.restartSuppressStop, 'restartSuppressStop'),
  };
}

function loadStoredConfig(raw: string): AlertPolicyConfig {
  const parsed = JSON.parse(raw) as Partial<AlertPolicyConfig>;
  return {
    quietUntil: typeof parsed.quietUntil === 'number' && Number.isSafeInteger(parsed.quietUntil) ? parsed.quietUntil : null,
    dailyQuietEnabled: typeof parsed.dailyQuietEnabled === 'boolean' ? parsed.dailyQuietEnabled : DEFAULT_ALERT_POLICY_CONFIG.dailyQuietEnabled,
    dailyQuietStart: typeof parsed.dailyQuietStart === 'string' && CLOCK_HHMM_RE.test(parsed.dailyQuietStart) ? parsed.dailyQuietStart : null,
    dailyQuietEnd: typeof parsed.dailyQuietEnd === 'string' && CLOCK_HHMM_RE.test(parsed.dailyQuietEnd) ? parsed.dailyQuietEnd : null,
    quietAllowP0: typeof parsed.quietAllowP0 === 'boolean' ? parsed.quietAllowP0 : DEFAULT_ALERT_POLICY_CONFIG.quietAllowP0,
    quietReason: typeof parsed.quietReason === 'string' ? redactDiagnostic(parsed.quietReason).slice(0, MAX_QUIET_REASON_LEN) : '',
    stormWindowSec: typeof parsed.stormWindowSec === 'number' && Number.isInteger(parsed.stormWindowSec) && parsed.stormWindowSec >= MIN_STORM_WINDOW_SEC && parsed.stormWindowSec <= MAX_STORM_WINDOW_SEC
      ? parsed.stormWindowSec : DEFAULT_STORM_WINDOW_SEC,
    stormThreshold: typeof parsed.stormThreshold === 'number' && Number.isInteger(parsed.stormThreshold) && parsed.stormThreshold >= MIN_STORM_THRESHOLD && parsed.stormThreshold <= MAX_STORM_THRESHOLD
      ? parsed.stormThreshold : DEFAULT_STORM_THRESHOLD,
    restartCoalesceEnabled: typeof parsed.restartCoalesceEnabled === 'boolean' ? parsed.restartCoalesceEnabled : DEFAULT_ALERT_POLICY_CONFIG.restartCoalesceEnabled,
    restartWindowSec: typeof parsed.restartWindowSec === 'number' && Number.isInteger(parsed.restartWindowSec) && parsed.restartWindowSec >= MIN_RESTART_WINDOW_SEC && parsed.restartWindowSec <= MAX_RESTART_WINDOW_SEC
      ? parsed.restartWindowSec : DEFAULT_RESTART_WINDOW_SEC,
    restartSuppressStop: typeof parsed.restartSuppressStop === 'boolean' ? parsed.restartSuppressStop : DEFAULT_ALERT_POLICY_CONFIG.restartSuppressStop,
  };
}

function isAutoResumeProgress(title: string, category?: AlertCategory): boolean {
  if (category !== 'apyx-progress' && category !== 'cex-wick-progress' && category !== 'health-recovery') return false;
  return /(?:已自动恢复|已重启)$/.test(title);
}

function extractResumedLabel(title: string): string {
  return title.replace(/已自动恢复$/, '').replace(/已重启$/, '（已重启）').trim() || title;
}

const SEVERITY_RANK: Readonly<Record<AlertSeverity, number>> = { P0: 3, P1: 2, P2: 1 };

interface StormBucket {
  fingerprint: string;
  title: string;
  category?: AlertCategory;
  severity: AlertSeverity;
  timestamps: number[];
  suppressedCount: number;
  firstSuppressedAt: number;
  lastText: string;
  lastAt: number;
}

interface RestartWindowState {
  startedAt: number;
  endsAt: number;
  isNormalRestart: boolean;
  suppressedStop: boolean;
  startupLine: string | null;
  resumedModules: string[];
  coalescedCount: number;
}

export interface AlertPolicyOptions {
  now?: () => number;
  log?: (line: string) => void;
  onChange?: (text: string) => void;
}

export function openAlertPolicy(file: string, { now = Date.now, log = line => process.stderr.write(`${line}\n`), onChange }: AlertPolicyOptions = {}) {
  let managed: ManagedSqlite | null = null;
  let db: DatabaseSync | null = null;
  let error: string | null = null;
  let config: AlertPolicyConfig = { ...DEFAULT_ALERT_POLICY_CONFIG };
  let updatedAt: number | null = null;
  let dataVersionStmt: StatementSync | null = null;
  let unackedCountsStmt: StatementSync | null = null;
  let listUnackedDefaultStmt: StatementSync | null = null;
  let historyWriteSeq = 0;
  let unackedCache: { version: number; writeSeq: number; limit: number; value: { items: AlertHistoryItem[]; counts: UnackedCounts } } | null = null;
  const invalidateHistoryCache = () => { historyWriteSeq += 1; unackedCache = null; };

  try {
    managed = openManagedSqlite(file, {
      busyTimeoutMs: 2_000,
      cacheSize: -256,
      initSql: `
      CREATE TABLE IF NOT EXISTS alert_policy_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_runtime_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at INTEGER NOT NULL,
        severity TEXT NOT NULL,
        category TEXT,
        title TEXT NOT NULL,
        text TEXT NOT NULL,
        status TEXT NOT NULL,
        folded_count INTEGER NOT NULL DEFAULT 1,
        outbox_id INTEGER,
        fallback_delivered INTEGER NOT NULL DEFAULT 0,
        ack_required INTEGER NOT NULL DEFAULT 0,
        acked_at INTEGER,
        acked_by TEXT,
        ack_note TEXT
      );
      CREATE INDEX IF NOT EXISTS alert_history_created ON alert_history(created_at DESC);
      CREATE INDEX IF NOT EXISTS alert_history_unacked ON alert_history(ack_required, acked_at, id DESC);`,
    });
    db = managed.db;
    dataVersionStmt = db.prepare('PRAGMA data_version');
    unackedCountsStmt = db.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN severity = 'P0' THEN 1 ELSE 0 END), 0) AS p0,
              COALESCE(SUM(CASE WHEN severity = 'P1' THEN 1 ELSE 0 END), 0) AS p1
       FROM alert_history
       WHERE ack_required = 1 AND acked_at IS NULL`,
    );
    listUnackedDefaultStmt = db.prepare(
      `SELECT id, created_at AS createdAt, severity, category, title, text, status, folded_count AS foldedCount,
              outbox_id AS outboxId, fallback_delivered AS fallbackDelivered, ack_required AS ackRequired,
              acked_at AS ackedAt, acked_by AS ackedBy, ack_note AS ackNote
       FROM alert_history
       WHERE ack_required = 1 AND acked_at IS NULL
       ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END, id DESC
       LIMIT ?`,
    );
    const row = db.prepare('SELECT json, updated_at AS updatedAt FROM alert_policy_config WHERE id = 1').get() as { json: string; updatedAt: number } | undefined;
    if (row) {
      config = loadStoredConfig(row.json);
      updatedAt = row.updatedAt;
    }
  } catch (failure) {
    try { managed?.close(); } catch { /* ignore */ }
    managed = null;
    db = null;
    error = `告警策略库无法打开，已降级为放行全部告警：${failure instanceof Error ? redactDiagnostic(failure.message).slice(0, 200) : String(failure)}`;
    log(error);
  }

  const stormBuckets = new Map<string, StormBucket>();
  let restartWindow: RestartWindowState | null = null;
  let stormFoldedTotal = 0;
  let restartCoalescedTotal = 0;
  let quietMutedTotal = 0;

  let consecutiveFailures = 0;
  let consecutiveRateLimits = 0;
  let rateLimitedUntil: number | null = null;
  let lastFailureAt: number | null = null;
  let lastFailureError: string | null = null;

  const readRuntimeState = (key: string): { value: string; updatedAt: number } | null => {
    if (!db) return null;
    try {
      const row = db.prepare('SELECT value, updated_at AS updatedAt FROM alert_runtime_state WHERE key = ?').get(key) as { value: string; updatedAt: number } | undefined;
      return row ?? null;
    } catch { return null; }
  };
  const writeRuntimeState = (key: string, value: string, at: number): void => {
    if (!db) return;
    try {
      db.prepare('INSERT INTO alert_runtime_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at').run(key, value, at);
    } catch { /* best effort */ }
  };
  const deleteRuntimeState = (key: string): void => {
    if (!db) return;
    try { db.prepare('DELETE FROM alert_runtime_state WHERE key = ?').run(key); } catch { /* best effort */ }
  };

  function primaryHealth(at = now()): PrimaryChannelHealth {
    const activeLimit = rateLimitedUntil !== null && at < rateLimitedUntil;
    return {
      consecutiveFailures,
      consecutiveRateLimits,
      rateLimited: activeLimit,
      rateLimitedUntil: activeLimit ? rateLimitedUntil : null,
      lastFailureAt,
      lastFailureError,
    };
  }

  function view(at = now()): AlertPolicyView {
    return {
      available: db !== null,
      error,
      now: at,
      config: { ...config },
      updatedAt,
      quiet: evaluateQuietWindow(config, at),
      primaryHealth: primaryHealth(at),
      stats: {
        stormFoldedTotal,
        restartCoalescedTotal,
        quietMutedTotal,
      },
      minSummaryMinutes: MIN_SUMMARY_MINUTES,
    };
  }

  function save(body: unknown): AlertPolicyView {
    const at = now();
    const next = parsePolicyPatch(body, config, at);
    if (!db) throw new ContractError(503, 'policy_unavailable', error ?? '告警策略库不可用');
    try {
      db.prepare('INSERT INTO alert_policy_config (id, json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
        .run(JSON.stringify(next), at);
    } catch (failure) {
      throw new ContractError(503, 'policy_unavailable', `告警策略保存失败：${failure instanceof Error ? redactDiagnostic(failure.message).slice(0, 200) : String(failure)}`);
    }
    const prevQuiet = evaluateQuietWindow(config, at);
    config = next;
    updatedAt = at;
    const nextQuiet = evaluateQuietWindow(config, at);
    const notes: string[] = [];
    if (nextQuiet.active && !prevQuiet.active) notes.push(`维护静默已生效（${nextQuiet.allowP0 ? '放行 P0' : '静默全部级别'}${nextQuiet.reason ? `，原因：${nextQuiet.reason}` : ''}）`);
    else if (!nextQuiet.active && prevQuiet.active) notes.push('维护静默已解除');
    notes.push(`风暴折叠 ${config.stormWindowSec}s/${config.stormThreshold} 条`);
    notes.push(`重启合并 ${config.restartCoalesceEnabled ? `开启（${config.restartWindowSec}s）` : '关闭'}`);
    const notice = `【飞书告警策略】已更新：${notes.join('；')}`;
    try { onChange?.(notice); } catch { /* 策略已落盘，审计通知失败不回滚 */ }
    return view(at);
  }

  function recordGracefulStop(input: { at?: number; isUpdateRestart?: boolean } = {}): { sendStopAlert: boolean } {
    const at = input.at ?? now();
    const isUpdateRestart = Boolean(input.isUpdateRestart);
    writeRuntimeState('last_graceful_stop', JSON.stringify({ at, isUpdateRestart }), at);
    if (config.restartCoalesceEnabled && (isUpdateRestart || config.restartSuppressStop)) {
      restartCoalescedTotal += 1;
      return { sendStopAlert: false };
    }
    return { sendStopAlert: true };
  }

  function beginStartup(input: { at?: number; hadCrash?: boolean } = {}): void {
    const at = input.at ?? now();
    const hadCrash = Boolean(input.hadCrash);
    const rawStop = readRuntimeState('last_graceful_stop');
    deleteRuntimeState('last_graceful_stop');
    let lastStop: { at: number; isUpdateRestart: boolean } | null = null;
    if (rawStop) {
      try {
        const parsed = JSON.parse(rawStop.value) as { at?: unknown; isUpdateRestart?: unknown };
        if (typeof parsed.at === 'number' && Number.isSafeInteger(parsed.at)) {
          lastStop = { at: parsed.at, isUpdateRestart: Boolean(parsed.isUpdateRestart) };
        }
      } catch { /* ignore */ }
    }
    const isNormalRestart = !hadCrash && lastStop !== null && at >= lastStop.at && at - lastStop.at <= RESTART_GAP_MAX_MS;
    if (config.restartCoalesceEnabled && !hadCrash) {
      const stopWasSuppressed = isNormalRestart && Boolean(lastStop?.isUpdateRestart || config.restartSuppressStop);
      restartWindow = {
        startedAt: at,
        endsAt: at + config.restartWindowSec * 1000,
        isNormalRestart,
        suppressedStop: stopWasSuppressed,
        startupLine: null,
        resumedModules: [],
        coalescedCount: stopWasSuppressed ? 1 : 0,
      };
    } else {
      restartWindow = null;
    }
  }

  function evaluate(input: { text: string; category?: AlertCategory; at?: number }): PolicyEvaluation {
    const at = input.at ?? now();
    const parsed = parseAlertText(input.text);
    const severity = resolveAlertSeverity(input.text, input.category);
    const title = parsed.title;

    // 1) 维护/免打扰静默窗优先于重启合并，避免静默期结束重启窗口时 P2 摘要穿透静默窗；P0 可按配置穿透。
    const quiet = evaluateQuietWindow(config, at);
    if (quiet.active && !(severity === 'P0' && quiet.allowP0)) {
      quietMutedTotal += 1;
      return { action: 'mute_quiet', severity, title, quietMode: quiet.mode };
    }

    // 2) 重启窗口合并：仅在非故障 P2 生命周期与自动恢复进度上生效，P0/P1 故障绝不延迟。
    if (config.restartCoalesceEnabled && restartWindow && at < restartWindow.endsAt && severity === 'P2') {
      const isNormalStart = input.category === 'service-lifecycle' && title === '服务启动' && restartWindow.isNormalRestart;
      const isAutoResume = isAutoResumeProgress(title, input.category);
      if (isNormalStart || isAutoResume) {
        if (isNormalStart) restartWindow.startupLine = parsed.body || input.text;
        if (isAutoResume) {
          const label = extractResumedLabel(title);
          if (!restartWindow.resumedModules.includes(label)) restartWindow.resumedModules.push(label);
        }
        restartWindow.coalescedCount += 1;
        restartCoalescedTotal += 1;
        return { action: 'coalesce_restart', severity, title };
      }
    }

    // 3) 告警风暴折叠：按 (category, title) 滑动窗口计数；超出阈值后折叠并周期汇总。
    const windowMs = config.stormWindowSec * 1000;
    const fingerprint = `${input.category ?? 'uncategorized'}:${title.slice(0, 80)}`;
    let bucket = stormBuckets.get(fingerprint);
    if (!bucket) {
      if (stormBuckets.size >= MAX_STORM_BUCKETS) {
        const oldestKey = stormBuckets.keys().next().value;
        if (oldestKey !== undefined) stormBuckets.delete(oldestKey);
      }
      bucket = {
        fingerprint,
        title,
        ...(input.category ? { category: input.category } : {}),
        severity,
        timestamps: [],
        suppressedCount: 0,
        firstSuppressedAt: 0,
        lastText: input.text,
        lastAt: at,
      };
      stormBuckets.set(fingerprint, bucket);
    } else {
      // Refresh LRU ordering
      stormBuckets.delete(fingerprint);
      stormBuckets.set(fingerprint, bucket);
    }
    const cutoff = at - windowMs;
    while (bucket.timestamps.length > 0 && bucket.timestamps[0]! < cutoff) bucket.timestamps.shift();
    bucket.timestamps.push(at);
    if (bucket.timestamps.length > config.stormThreshold) {
      bucket.suppressedCount += 1;
      if (bucket.firstSuppressedAt === 0) bucket.firstSuppressedAt = at;
      bucket.lastText = input.text;
      bucket.lastAt = at;
      if (SEVERITY_RANK[severity] > SEVERITY_RANK[bucket.severity]) bucket.severity = severity;
      stormFoldedTotal += 1;
      return { action: 'fold_storm', severity, title, foldedCount: bucket.suppressedCount };
    }

    return { action: 'allow', severity, title };
  }

  function drainPendingDigests(at = now(), force = false): PendingDigest[] {
    const digests: PendingDigest[] = [];
    const quiet = evaluateQuietWindow(config, at);
    if (restartWindow && (force || at >= restartWindow.endsAt)) {
      const current = restartWindow;
      restartWindow = null;
      if (current.startupLine || current.resumedModules.length > 0) {
        const parts: string[] = [];
        if (current.startupLine) parts.push(current.startupLine);
        if (current.resumedModules.length > 0) parts.push(`已自动恢复：${current.resumedModules.join('、')}`);
        const suffix = current.suppressedStop
          ? `（本次更新/重启共合并 ${current.coalescedCount} 条停服、启动与自动恢复通知）`
          : `（重启窗口合并 ${current.coalescedCount} 条启动与自动恢复通知）`;
        const text = `【服务已完成重启】${parts.join('；')}${suffix}`;
        if (quiet.active) {
          quietMutedTotal += 1;
          log(`告警：${text}（维护静默窗生效，重启摘要仅记日志未发送）`);
          recordAlert({ at, severity: 'P2', category: 'service-lifecycle', title: '服务已完成重启', text, status: 'muted_quiet', ackRequired: false });
        } else {
          digests.push({
            kind: 'restart_digest',
            text,
            category: 'service-lifecycle',
            severity: 'P2',
          });
        }
      }
    }
    const windowMs = config.stormWindowSec * 1000;
    for (const [key, bucket] of stormBuckets) {
      if (bucket.suppressedCount > 0 && (force || at - bucket.firstSuppressedAt >= windowMs)) {
        const snippet = redactDiagnostic(bucket.lastText).replace(/\s+/g, ' ').slice(0, 220);
        const digestSeverity: AlertSeverity = bucket.severity === 'P0' ? 'P0' : 'P1';
        const text = `【告警风暴折叠】「${bucket.title}」在近 ${config.stormWindowSec} 秒内高频触发，已折叠 ${bucket.suppressedCount} 条重复告警；最新一条：${snippet}`;
        if (quiet.active && !(digestSeverity === 'P0' && quiet.allowP0)) {
          quietMutedTotal += 1;
          log(`告警：${text}（维护静默窗生效，风暴汇总仅记日志未发送）`);
          recordAlert({ at, severity: digestSeverity, category: bucket.category ?? null, title: '告警风暴折叠', text, status: 'muted_quiet', foldedCount: bucket.suppressedCount, ackRequired: true });
        } else {
          digests.push({
            kind: 'storm_digest',
            text,
            ...(bucket.category ? { category: bucket.category } : {}),
            severity: digestSeverity,
          });
        }
        bucket.suppressedCount = 0;
        bucket.firstSuppressedAt = 0;
      }
      if (bucket.suppressedCount === 0 && at - bucket.lastAt > windowMs * 2) {
        stormBuckets.delete(key);
      }
    }
    return digests;
  }

  function recordPrimarySuccess(): void {
    consecutiveFailures = 0;
    consecutiveRateLimits = 0;
    rateLimitedUntil = null;
  }

  function recordPrimaryFailure(input: { at?: number; rateLimited: boolean; retryAfterMs?: number; error: string }): { cooldownMs: number } {
    const at = input.at ?? now();
    consecutiveFailures += 1;
    lastFailureAt = at;
    lastFailureError = redactDiagnostic(input.error).slice(0, 200);
    if (input.rateLimited) {
      const exp = Math.min(RATE_LIMIT_MAX_MS, RATE_LIMIT_BASE_MS * (2 ** Math.min(consecutiveRateLimits, 4)));
      const wait = Math.min(RATE_LIMIT_MAX_MS, Math.max(exp, input.retryAfterMs ?? 0));
      consecutiveRateLimits += 1;
      rateLimitedUntil = Math.max(rateLimitedUntil ?? 0, at + wait);
      return { cooldownMs: wait };
    }
    return { cooldownMs: 0 };
  }

  function recordAlert(entry: {
    at: number;
    severity: AlertSeverity;
    category?: AlertCategory | null;
    title: string;
    text: string;
    status: AlertHistoryStatus;
    foldedCount?: number;
    outboxId?: number | null;
    fallbackDelivered?: boolean;
    ackRequired?: boolean;
  }): number | null {
    if (!db) return null;
    const safeText = redactDiagnostic(entry.text).slice(0, 1_500);
    const safeTitle = redactDiagnostic(entry.title).slice(0, 120) || '平台通知';
    const ackRequired = entry.ackRequired ?? (entry.severity === 'P0' || entry.severity === 'P1');
    try {
      const res = db.prepare(
        `INSERT INTO alert_history (created_at, severity, category, title, text, status, folded_count, outbox_id, fallback_delivered, ack_required)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.at,
        entry.severity,
        entry.category ?? null,
        safeTitle,
        safeText,
        entry.status,
        entry.foldedCount ?? 1,
        entry.outboxId ?? null,
        entry.fallbackDelivered ? 1 : 0,
        ackRequired ? 1 : 0,
      );
      invalidateHistoryCache();
      return Number(res.lastInsertRowid);
    } catch { return null; }
  }

  function markFallbackDelivered(ref: { historyId?: number | null; outboxId?: number | null }): void {
    if (!db) return;
    try {
      if (typeof ref.historyId === 'number') {
        db.prepare('UPDATE alert_history SET fallback_delivered = 1 WHERE id = ?').run(ref.historyId);
        invalidateHistoryCache();
      } else if (typeof ref.outboxId === 'number') {
        db.prepare('UPDATE alert_history SET fallback_delivered = 1 WHERE outbox_id = ?').run(ref.outboxId);
        invalidateHistoryCache();
      }
    } catch { /* best effort */ }
  }

  const mapHistoryRow = (row: Record<string, unknown>): AlertHistoryItem => ({
    id: Number(row.id),
    createdAt: Number(row.createdAt),
    severity: (row.severity === 'P0' || row.severity === 'P1' ? row.severity : 'P2') as AlertSeverity,
    category: typeof row.category === 'string' ? row.category : null,
    title: redactDiagnostic(String(row.title ?? '')),
    text: redactDiagnostic(String(row.text ?? '')),
    status: String(row.status) as AlertHistoryStatus,
    foldedCount: Number(row.foldedCount ?? 1),
    outboxId: typeof row.outboxId === 'number' ? row.outboxId : null,
    fallbackDelivered: Boolean(row.fallbackDelivered),
    ackRequired: Boolean(row.ackRequired),
    ackedAt: typeof row.ackedAt === 'number' ? row.ackedAt : null,
    ackedBy: typeof row.ackedBy === 'string' ? row.ackedBy : null,
    ackNote: typeof row.ackNote === 'string' ? redactDiagnostic(row.ackNote) : null,
  });

  function unackedCounts(): UnackedCounts {
    if (!db || !unackedCountsStmt) return { total: 0, p0: 0, p1: 0 };
    const row = unackedCountsStmt.get() as { total: number; p0: number; p1: number };
    return { total: Number(row.total), p0: Number(row.p0), p1: Number(row.p1) };
  }

  function listUnacked(options: { limit?: number; severity?: AlertSeverity | null; includeAcked?: boolean } = {}): {
    items: AlertHistoryItem[];
    counts: UnackedCounts;
  } {
    if (!db) return { items: [], counts: { total: 0, p0: 0, p1: 0 } };
    const limit = Math.max(1, Math.min(100, options.limit ?? 50));
    if (!options.includeAcked && !options.severity && listUnackedDefaultStmt && dataVersionStmt) {
      const version = Number((dataVersionStmt.get() as { data_version?: number } | undefined)?.data_version ?? -1);
      if (unackedCache && unackedCache.version === version && unackedCache.writeSeq === historyWriteSeq && unackedCache.limit === limit) {
        return { items: unackedCache.value.items.slice(), counts: { ...unackedCache.value.counts } };
      }
      const rows = listUnackedDefaultStmt.all(limit);
      const value = { items: rows.map(row => mapHistoryRow(row)), counts: unackedCounts() };
      unackedCache = { version, writeSeq: historyWriteSeq, limit, value };
      return { items: value.items.slice(), counts: { ...value.counts } };
    }
    const where: string[] = ['ack_required = 1'];
    const params: (string | number)[] = [];
    if (!options.includeAcked) where.push('acked_at IS NULL');
    if (options.severity) { where.push('severity = ?'); params.push(options.severity); }
    params.push(limit);
    const rows = db.prepare(
      `SELECT id, created_at AS createdAt, severity, category, title, text, status, folded_count AS foldedCount,
              outbox_id AS outboxId, fallback_delivered AS fallbackDelivered, ack_required AS ackRequired,
              acked_at AS ackedAt, acked_by AS ackedBy, ack_note AS ackNote
       FROM alert_history
       WHERE ${where.join(' AND ')}
       ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END, id DESC
       LIMIT ?`,
    ).all(...params);
    return { items: rows.map(row => mapHistoryRow(row)), counts: unackedCounts() };
  }

  function listRecentHistory(limit = 30): AlertHistoryItem[] {
    if (!db) return [];
    const safeLimit = Math.max(1, Math.min(100, limit));
    const rows = db.prepare(
      `SELECT id, created_at AS createdAt, severity, category, title, text, status, folded_count AS foldedCount,
              outbox_id AS outboxId, fallback_delivered AS fallbackDelivered, ack_required AS ackRequired,
              acked_at AS ackedAt, acked_by AS ackedBy, ack_note AS ackNote
       FROM alert_history
       ORDER BY id DESC
       LIMIT ?`,
    ).all(safeLimit);
    return rows.map(row => mapHistoryRow(row));
  }

  function ack(body: unknown, sessionId: string): { acked: number; unacked: AlertHistoryItem[]; unackedCounts: UnackedCounts } {
    const input = exactKeys(body, [], ['id', 'ids', 'all', 'note']);
    const modes = Number(input.id !== undefined) + Number(input.ids !== undefined) + Number(input.all === true);
    if (modes !== 1) throw new ContractError(400, 'alert_ack', '须仅提供 id、ids 或 all: true 之一');
    if (input.all !== undefined && input.all !== true) throw new ContractError(400, 'alert_ack', 'all 须为 true');
    const note = sanitizeShortText(input.note, MAX_ACK_NOTE_LEN, 'alert_ack_note', '确认备注') || null;
    if (!db) throw new ContractError(503, 'policy_unavailable', error ?? '告警策略库不可用');
    const at = now();
    const actor = `sess-${createHash('sha256').update(sessionId || 'session').digest('hex').slice(0, 10)}`;
    let acked = 0;
    if (input.all === true) {
      acked = Number(db.prepare('UPDATE alert_history SET acked_at = ?, acked_by = ?, ack_note = COALESCE(?, ack_note) WHERE ack_required = 1 AND acked_at IS NULL').run(at, actor, note).changes);
    } else if (input.id !== undefined) {
      if (typeof input.id !== 'number' || !Number.isSafeInteger(input.id) || input.id <= 0) {
        throw new ContractError(400, 'alert_ack', '告警编号须为正整数');
      }
      const existing = db.prepare('SELECT id, acked_at AS ackedAt FROM alert_history WHERE id = ?').get(input.id) as { id: number; ackedAt: number | null } | undefined;
      if (!existing) throw new ContractError(404, 'alert_not_found', `未找到编号为 ${input.id} 的告警记录`);
      if (existing.ackedAt === null) {
        acked = Number(db.prepare('UPDATE alert_history SET acked_at = ?, acked_by = ?, ack_note = ? WHERE id = ? AND acked_at IS NULL').run(at, actor, note, input.id).changes);
      }
    } else {
      if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.length > 100 || !input.ids.every(id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) {
        throw new ContractError(400, 'alert_ack', 'ids 须为 1–100 个正整数');
      }
      const update = db.prepare('UPDATE alert_history SET acked_at = ?, acked_by = ?, ack_note = ? WHERE id = ? AND acked_at IS NULL');
      managed!.withImmediateTransaction(() => {
        for (const id of input.ids as number[]) {
          acked += Number(update.run(at, actor, note, id).changes);
        }
      });
    }
    if (acked > 0) {
      invalidateHistoryCache();
      log(`告警确认：已确认 ${acked} 条告警（操作会话 ${actor}${note ? `，备注：${note}` : ''}）`);
    }
    const next = listUnacked({ limit: 50 });
    return { acked, unacked: next.items, unackedCounts: next.counts };
  }

  function pruneHistory(at = now()): void {
    if (!db) return;
    try {
      db.prepare('DELETE FROM alert_history WHERE created_at < ?').run(at - ALERT_HISTORY_RETENTION_MS);
      const count = (db.prepare('SELECT COUNT(*) AS n FROM alert_history').get() as { n: number }).n;
      if (count > ALERT_HISTORY_MAX_ROWS) {
        const excess = count - ALERT_HISTORY_MAX_ROWS;
        db.prepare(
          `DELETE FROM alert_history WHERE id IN (
             SELECT id FROM alert_history
             ORDER BY CASE WHEN ack_required = 1 AND acked_at IS NULL THEN 1 ELSE 0 END ASC, id ASC
             LIMIT ?
           )`,
        ).run(excess);
      }
      invalidateHistoryCache();
    } catch { /* best effort */ }
  }

  return {
    view,
    save,
    config: (): AlertPolicyConfig => ({ ...config }),
    evaluate,
    drainPendingDigests,
    recordGracefulStop,
    beginStartup,
    recordPrimarySuccess,
    recordPrimaryFailure,
    primaryHealth,
    recordAlert,
    markFallbackDelivered,
    listUnacked,
    listRecentHistory,
    unackedCounts,
    ack,
    pruneHistory,
    close: (): void => { invalidateHistoryCache(); dataVersionStmt = null; unackedCountsStmt = null; listUnackedDefaultStmt = null; managed?.close(); managed = null; db = null; },
  };
}

export type AlertPolicy = ReturnType<typeof openAlertPolicy>;
