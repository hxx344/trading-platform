// 全平台一键全局急停（R3 资金控制边界，docs/global-risk.md）：
// - 独立库 risk-control.sqlite（CREATE TABLE IF NOT EXISTS，WAL + journal_size_limit=4194304，回滚 v0.307.1 无损）
// - 显式确认短语 EMERGENCY-STOP + requestId 幂等单飞去重（L204 / L212 / L229）
// - 并发有界超时执行全策略“暂停自动策略 + 撤销在途挂单”，绝不使用 AbortSignal.any（L206）
// - 逐模块如实收集 paused / cancelled / idle / failed / unknown，任一模块失败或超时绝不谎报全部成功
// - 触发后立即发 P0 飞书/备用通道告警（bypassPolicy: true）
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { openManagedSqlite, type ManagedSqlite } from '../core/sqlite-base.ts';
import { ContractError } from '../contracts.ts';
import { redactDiagnostic } from '../redact-diagnostic.ts';
import { EXECUTION_REQUEST_ID_PREFIX, validTradeRequestId } from '../trade-request.ts';

export const RISK_CONTROL_DB_FILE = 'risk-control.sqlite';
export const KILL_SWITCH_CONFIRM_PHRASE = 'EMERGENCY-STOP';
export const DEFAULT_MODULE_TIMEOUT_MS = 8_000;
export const MAX_REASON_LEN = 160;
const MAX_HISTORY_ROWS = 500;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export type KillSwitchModuleStatus = 'paused' | 'cancelled' | 'idle' | 'failed' | 'unknown';
export type KillSwitchEventStatus = 'in_progress' | 'completed' | 'partial' | 'failed' | 'unknown';

export interface KillSwitchModuleResult {
  module: string;
  label: string;
  enabled: boolean;
  status: KillSwitchModuleStatus;
  pausedCount: number;
  cancelledCount: number;
  durationMs: number;
  message: string;
  error: string | null;
}

export interface KillSwitchSummary {
  total: number;
  paused: number;
  cancelled: number;
  idle: number;
  failed: number;
  unknown: number;
}

export interface KillSwitchEvent {
  id: string;
  requestId: string;
  sessionHash: string;
  reason: string;
  targetModules: string[] | null;
  status: KillSwitchEventStatus;
  allConfirmedStopped: boolean;
  startedAt: number;
  finishedAt: number | null;
  summary: KillSwitchSummary;
  modules: KillSwitchModuleResult[];
  alertSent: boolean;
  persisted: boolean;
  persistError: string | null;
  replayed?: boolean;
}

export interface KillSwitchModuleOutcome {
  status: KillSwitchModuleStatus;
  pausedCount?: number;
  cancelledCount?: number;
  message: string;
  error?: string | null;
}

export interface KillSwitchModuleContext {
  readonly requestId: string;
  readonly sessionId: string;
  readonly reason: string;
  readonly signal: AbortSignal;
  /** 生成确定性 UUID v4 形态子请求编号（供下游模块幂等去重）。 */
  deriveUuid(subKey?: string): string;
  /** 生成确定性版本化执行请求编号（exec-v1-<uuid>，供 executor / oil-rules 使用）。 */
  deriveExecutionRequestId(subKey?: string): string;
}

export interface KillSwitchTarget {
  readonly module: string;
  readonly label: string;
  readonly enabled: () => boolean;
  readonly execute: (context: KillSwitchModuleContext) => Promise<KillSwitchModuleOutcome>;
}

/** 下游模块应答丢失、结果无法判定时抛出此错误，急停协调器将其如实记为 unknown。 */
export class KillSwitchUnknownError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KillSwitchUnknownError';
  }
}

export interface KillSwitchTriggerInput {
  confirmPhrase: unknown;
  requestId: unknown;
  reason?: unknown;
  modules?: unknown;
}

export interface KillSwitchAlertHook {
  notify(text: string): boolean | number | null | void;
  flush?(): Promise<unknown> | void;
}

export interface KillSwitchOptions {
  dir: string;
  targets: readonly KillSwitchTarget[];
  moduleTimeoutMs?: number;
  now?: () => number;
  alert?: KillSwitchAlertHook;
  log?: (line: string) => void;
}

export interface KillSwitchController {
  trigger(input: KillSwitchTriggerInput, sessionId: string): Promise<KillSwitchEvent>;
  history(limit?: number): { items: KillSwitchEvent[]; storeError: string | null };
  snapshot(limit?: number): {
    available: boolean;
    inProgress: boolean;
    lastEvent: KillSwitchEvent | null;
    recentEvents: KillSwitchEvent[];
    storeError: string | null;
  };
  knownModules(): readonly { module: string; label: string; enabled: boolean }[];
  close(): void;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function deriveDeterministicUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const SECRET_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}|(["']?(?:api[_-]?key|secret(?:Base32)?|token|passphrase|password)["']?\s*[=:]\s*["']?)[^\s,;'"&}]+/gi;

function scrubSecrets(text: string): string {
  return text.replace(SECRET_RE, (_m, bearer: string | undefined, kv: string | undefined) => (
    bearer ? `${bearer}[REDACTED]` : `${kv ?? ''}[REDACTED]`
  ));
}

function cleanText(raw: unknown, maxLen = 220): string {
  const text = raw instanceof Error ? raw.message : typeof raw === 'string' ? raw : String(raw ?? '');
  const sanitized = redactDiagnostic(scrubSecrets(text)).replace(/\s+/g, ' ').trim();
  if (sanitized.length <= maxLen) return sanitized;
  return `${sanitized.slice(0, maxLen - 1)}…`;
}

function summarizeModules(modules: readonly KillSwitchModuleResult[]): KillSwitchSummary {
  const summary: KillSwitchSummary = { total: modules.length, paused: 0, cancelled: 0, idle: 0, failed: 0, unknown: 0 };
  for (const item of modules) {
    if (item.status === 'paused') summary.paused += 1;
    else if (item.status === 'cancelled') summary.cancelled += 1;
    else if (item.status === 'idle') summary.idle += 1;
    else if (item.status === 'failed') summary.failed += 1;
    else summary.unknown += 1;
  }
  return summary;
}

function deriveOverallStatus(summary: KillSwitchSummary): { status: KillSwitchEventStatus; allConfirmedStopped: boolean } {
  const unresolved = summary.failed + summary.unknown;
  if (unresolved === 0) return { status: 'completed', allConfirmedStopped: true };
  if (summary.paused > 0 || summary.cancelled > 0) return { status: 'partial', allConfirmedStopped: false };
  return { status: 'failed', allConfirmedStopped: false };
}

function buildAlertText(event: KillSwitchEvent): string {
  const header = event.allConfirmedStopped
    ? '【全局一键急停已执行】'
    : '【全局一键急停存在未确认停止模块】';
  const s = event.summary;
  const parts = [
    `${header}操作会话 #${event.sessionHash}`,
    ...(event.reason ? [`原因：${event.reason}`] : []),
    `结果：暂停 ${s.paused} / 撤单 ${s.cancelled} / 空闲 ${s.idle} / 失败 ${s.failed} / 未知 ${s.unknown}`,
  ];
  const bad = event.modules.filter(m => m.status === 'failed' || m.status === 'unknown');
  if (bad.length > 0) {
    const detail = bad.slice(0, 6).map(m => `${m.label}(${m.status === 'unknown' ? '未知' : '失败'}${m.error ? `:${m.error.slice(0, 60)}` : ''})`).join('；');
    parts.push(`待立即核对：${detail}`);
  }
  if (!event.persisted) {
    parts.push(`审计库未落盘：${event.persistError ?? '写入异常'}`);
  }
  return parts.join('。');
}

interface StoredRow {
  id: string;
  request_id: string;
  payload_hash: string;
  session_id_hash: string;
  reason: string;
  target_modules_json: string | null;
  status: string;
  started_at: number;
  finished_at: number | null;
  summary_json: string;
  modules_json: string;
  alert_sent: number;
}

function parseStoredRow(row: StoredRow): { event: KillSwitchEvent; payloadHash: string } | null {
  try {
    const parsedSummary = JSON.parse(row.summary_json) as Partial<KillSwitchSummary>;
    const parsedModules = JSON.parse(row.modules_json) as unknown;
    const modules: KillSwitchModuleResult[] = Array.isArray(parsedModules)
      ? parsedModules.filter((item): item is KillSwitchModuleResult => (
          item !== null && typeof item === 'object' && typeof (item as { module?: unknown }).module === 'string'
        ))
      : [];
    const summary: KillSwitchSummary = {
      total: Number(parsedSummary.total ?? modules.length),
      paused: Number(parsedSummary.paused ?? 0),
      cancelled: Number(parsedSummary.cancelled ?? 0),
      idle: Number(parsedSummary.idle ?? 0),
      failed: Number(parsedSummary.failed ?? 0),
      unknown: Number(parsedSummary.unknown ?? 0),
    };
    const status = (
      row.status === 'completed' || row.status === 'partial' || row.status === 'failed'
      || row.status === 'unknown' || row.status === 'in_progress'
    ) ? row.status : 'unknown';
    const targetModulesRaw = row.target_modules_json ? JSON.parse(row.target_modules_json) as unknown : null;
    const targetModules = Array.isArray(targetModulesRaw)
      ? targetModulesRaw.filter((v): v is string => typeof v === 'string')
      : null;
    const allConfirmedStopped = status === 'completed' && summary.failed === 0 && summary.unknown === 0;
    return {
      payloadHash: row.payload_hash,
      event: {
        id: row.id,
        requestId: row.request_id,
        sessionHash: row.session_id_hash,
        reason: row.reason,
        targetModules,
        status,
        allConfirmedStopped,
        startedAt: Number(row.started_at),
        finishedAt: row.finished_at === null ? null : Number(row.finished_at),
        summary,
        modules,
        alertSent: row.alert_sent === 1,
        persisted: true,
        persistError: null,
      },
    };
  } catch {
    return null;
  }
}

function isStringRow(value: unknown): value is StoredRow {
  return value !== null && typeof value === 'object' && typeof (value as { request_id?: unknown }).request_id === 'string';
}

export function createKillSwitchController(options: KillSwitchOptions): KillSwitchController {
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const moduleTimeoutMs = Math.max(50, Math.min(30_000, Math.floor(options.moduleTimeoutMs ?? DEFAULT_MODULE_TIMEOUT_MS)));
  const targets = [...options.targets];
  const targetByKey = new Map<string, KillSwitchTarget>(targets.map(t => [t.module, t]));

  let managed: ManagedSqlite | null = null;
  let db: DatabaseSync | null = null;
  let storeError: string | null = null;
  let closed = false;
  const stmts = new Map<string, StatementSync>();
  const stmt = (sql: string): StatementSync => {
    let prepared = stmts.get(sql);
    if (!prepared) {
      prepared = db!.prepare(sql);
      stmts.set(sql, prepared);
    }
    return prepared;
  };

  try {
    const file = join(options.dir, RISK_CONTROL_DB_FILE);
    managed = openManagedSqlite(file, {
      busyTimeoutMs: 5_000,
      initSql: `
      CREATE TABLE IF NOT EXISTS kill_switch_events (
        id TEXT PRIMARY KEY,
        request_id TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,
        session_id_hash TEXT NOT NULL,
        reason TEXT NOT NULL,
        target_modules_json TEXT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        summary_json TEXT NOT NULL,
        modules_json TEXT NOT NULL,
        alert_sent INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_kill_switch_started ON kill_switch_events(started_at DESC);
      `,
    });
    db = managed.db;
    // 启动收敛：上次急停若在进程崩溃时中断，不得永久停在 in_progress，一律诚实标为 unknown。
    const staleRows = stmt("SELECT id, modules_json FROM kill_switch_events WHERE status = 'in_progress'").all();
    if (staleRows.length > 0) {
      const recoveredAt = now();
      const note = '上次急停执行期间进程中断，实际停止状态未知，请以新请求核对并重新执行';
      managed.withImmediateTransaction(() => {
        for (const raw of staleRows) {
          if (!raw || typeof raw !== 'object' || typeof (raw as { id?: unknown }).id !== 'string') continue;
          const id = (raw as { id: string }).id;
          const unknownModule: KillSwitchModuleResult = {
            module: 'system',
            label: '急停协调器',
            enabled: true,
            status: 'unknown',
            pausedCount: 0,
            cancelledCount: 0,
            durationMs: 0,
            message: note,
            error: note,
          };
          const summary = summarizeModules([unknownModule]);
          stmt("UPDATE kill_switch_events SET status = 'unknown', finished_at = ?, summary_json = ?, modules_json = ? WHERE id = ? AND status = 'in_progress'")
            .run(recoveredAt, JSON.stringify(summary), JSON.stringify([unknownModule]), id);
        }
      });
      log(`全局急停：启动收敛 ${staleRows.length} 条上次未决的 in_progress 记录为 unknown`);
    }
  } catch (error) {
    storeError = cleanText(error, 180) || '无法打开 risk-control.sqlite';
    log(`全局急停：状态库打开失败（急停仍可执行但无法持久化）：${storeError}`);
    managed?.close();
    managed = null;
    db = null;
  }

  // 内存近期缓存（与 SQLite 同步并按 PRAGMA data_version 感知外部写入；库不可用时兜底同进程幂等与近期展示）
  const memoryHistory: Array<{ event: KillSwitchEvent; payloadHash: string }> = [];
  let hydratedFromDb = false;
  let cachedDataVersion = -1;
  const inFlight = new Map<string, { payloadHash: string; sessionHash: string; promise: Promise<KillSwitchEvent> }>();
  let activeCount = 0;
  let executionChain: Promise<void> = Promise.resolve();

  function hydrateHistoryFromDb(): void {
    if (!db || closed) return;
    const version = Number((stmt('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? -1);
    if (hydratedFromDb && version === cachedDataVersion) return;
    const rows = stmt('SELECT * FROM kill_switch_events ORDER BY started_at DESC LIMIT 50').all();
    memoryHistory.length = 0;
    for (const raw of rows) {
      if (!isStringRow(raw)) continue;
      const parsed = parseStoredRow(raw);
      if (parsed) memoryHistory.push(parsed);
    }
    hydratedFromDb = true;
    cachedDataVersion = version;
  }
  if (db && !closed) {
    try { hydrateHistoryFromDb(); } catch (error) { storeError = cleanText(error, 180); }
  }

  function lookupByRequestId(requestId: string): { event: KillSwitchEvent; payloadHash: string } | null {
    if (db && !closed) {
      try {
        const raw = stmt('SELECT * FROM kill_switch_events WHERE request_id = ?').get(requestId);
        if (isStringRow(raw)) return parseStoredRow(raw);
      } catch (error) {
        storeError = cleanText(error, 180);
      }
    }
    return memoryHistory.find(entry => entry.event.requestId === requestId) ?? null;
  }

  function rememberInMemory(event: KillSwitchEvent, payloadHash: string): void {
    const idx = memoryHistory.findIndex(entry => entry.event.requestId === event.requestId);
    if (idx >= 0) memoryHistory[idx] = { event, payloadHash };
    else memoryHistory.unshift({ event, payloadHash });
    if (memoryHistory.length > 50) memoryHistory.length = 50;
  }

  function persistInsert(event: KillSwitchEvent, payloadHash: string): { ok: boolean; error: string | null } {
    if (!db || closed) return { ok: false, error: storeError ?? '状态库未打开' };
    try {
      stmt(`INSERT INTO kill_switch_events(
        id, request_id, payload_hash, session_id_hash, reason, target_modules_json,
        status, started_at, finished_at, summary_json, modules_json, alert_sent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          event.id,
          event.requestId,
          payloadHash,
          event.sessionHash,
          event.reason,
          event.targetModules ? JSON.stringify(event.targetModules) : null,
          event.status,
          event.startedAt,
          event.finishedAt,
          JSON.stringify(event.summary),
          JSON.stringify(event.modules),
          event.alertSent ? 1 : 0,
        );
      storeError = null;
      return { ok: true, error: null };
    } catch (error) {
      const msg = cleanText(error, 180) || '写入急停事件失败';
      storeError = msg;
      log(`全局急停：写入初始记录失败（继续执行急停）：${msg}`);
      return { ok: false, error: msg };
    }
  }

  function persistFinish(event: KillSwitchEvent, payloadHash: string): { ok: boolean; error: string | null } {
    if (!db || closed) return { ok: false, error: storeError ?? '状态库未打开' };
    try {
      const updated = stmt(`UPDATE kill_switch_events
        SET status = ?, finished_at = ?, summary_json = ?, modules_json = ?, alert_sent = ?
        WHERE id = ?`)
        .run(
          event.status,
          event.finishedAt,
          JSON.stringify(event.summary),
          JSON.stringify(event.modules),
          event.alertSent ? 1 : 0,
          event.id,
        );
      if (Number(updated.changes) === 0) {
        stmt(`INSERT OR REPLACE INTO kill_switch_events(
          id, request_id, payload_hash, session_id_hash, reason, target_modules_json,
          status, started_at, finished_at, summary_json, modules_json, alert_sent
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            event.id,
            event.requestId,
            payloadHash,
            event.sessionHash,
            event.reason,
            event.targetModules ? JSON.stringify(event.targetModules) : null,
            event.status,
            event.startedAt,
            event.finishedAt,
            JSON.stringify(event.summary),
            JSON.stringify(event.modules),
            event.alertSent ? 1 : 0,
          );
      }
      stmt(`DELETE FROM kill_switch_events WHERE id NOT IN (
        SELECT id FROM kill_switch_events ORDER BY started_at DESC LIMIT ?
      )`).run(MAX_HISTORY_ROWS);
      storeError = null;
      return { ok: true, error: null };
    } catch (error) {
      const msg = cleanText(error, 180) || '更新急停事件失败';
      storeError = msg;
      log(`全局急停：落盘结果失败：${msg}`);
      return { ok: false, error: msg };
    }
  }

  async function executeSingleTarget(
    target: KillSwitchTarget,
    requestId: string,
    sessionId: string,
    reason: string,
  ): Promise<KillSwitchModuleResult> {
    const startMs = performance.now();
    let enabled = false;
    try {
      enabled = target.enabled();
    } catch (error) {
      return {
        module: target.module,
        label: target.label,
        enabled: true,
        status: 'failed',
        pausedCount: 0,
        cancelledCount: 0,
        durationMs: Math.round(performance.now() - startMs),
        message: '检测模块状态失败，无法确认已停止',
        error: cleanText(error, 180),
      };
    }
    if (!enabled) {
      return {
        module: target.module,
        label: target.label,
        enabled: false,
        status: 'idle',
        pausedCount: 0,
        cancelledCount: 0,
        durationMs: Math.round(performance.now() - startMs),
        message: '模块未启用',
        error: null,
      };
    }

    const ctrl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        ctrl.abort(new KillSwitchUnknownError(`执行超时（>${moduleTimeoutMs}ms）`));
        reject(new KillSwitchUnknownError(`急停执行超时（>${moduleTimeoutMs}ms），结果未知`));
      }, moduleTimeoutMs);
      timer.unref?.();
    });

    const ctx: KillSwitchModuleContext = {
      requestId,
      sessionId,
      reason,
      signal: ctrl.signal,
      deriveUuid: (subKey = '') => deriveDeterministicUuid(`ks-v1:${requestId}:${target.module}:${subKey}`),
      deriveExecutionRequestId: (subKey = '') => `${EXECUTION_REQUEST_ID_PREFIX}${deriveDeterministicUuid(`ks-v1:${requestId}:${target.module}:${subKey}`)}`,
    };

    try {
      const rawPromise = Promise.resolve().then(() => target.execute(ctx));
      // 防止超时后晚到的 reject 触发 unhandledRejection
      void rawPromise.catch(() => undefined);
      const outcome = await Promise.race([rawPromise, timeoutPromise]);
      const durationMs = Math.max(0, Math.round(performance.now() - startMs));
      const status = outcome.status;
      const validStatus: KillSwitchModuleStatus = (
        status === 'paused' || status === 'cancelled' || status === 'idle' || status === 'failed' || status === 'unknown'
      ) ? status : 'unknown';
      return {
        module: target.module,
        label: target.label,
        enabled: true,
        status: validStatus,
        pausedCount: Math.max(0, Math.floor(outcome.pausedCount ?? 0)),
        cancelledCount: Math.max(0, Math.floor(outcome.cancelledCount ?? 0)),
        durationMs,
        message: cleanText(outcome.message, 200) || '已执行',
        error: outcome.error ? cleanText(outcome.error, 200) : null,
      };
    } catch (error) {
      const durationMs = Math.max(0, Math.round(performance.now() - startMs));
      const errText = cleanText(error, 200) || '未知错误';
      const isUnknown = timedOut || error instanceof KillSwitchUnknownError;
      return {
        module: target.module,
        label: target.label,
        enabled: true,
        status: isUnknown ? 'unknown' : 'failed',
        pausedCount: 0,
        cancelledCount: 0,
        durationMs,
        message: isUnknown
          ? '急停执行超时或应答丢失，该模块状态未知，请立即人工核对并重试'
          : '急停执行失败，请立即人工核对并重试',
        error: errText,
      };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function validateInput(input: KillSwitchTriggerInput): {
    requestId: string;
    reason: string;
    selectedTargets: KillSwitchTarget[];
    targetModuleNames: string[] | null;
    payloadHash: string;
  } {
    if (input.confirmPhrase !== KILL_SWITCH_CONFIRM_PHRASE) {
      throw new ContractError(400, 'confirm_required', `必须显式输入确认短语 ${KILL_SWITCH_CONFIRM_PHRASE} 才可执行全局急停`);
    }
    if (!validTradeRequestId(input.requestId)) {
      throw new ContractError(400, 'invalid_request_id', '缺少有效的请求编号 requestId');
    }
    const requestId = input.requestId;
    let reason = '';
    if (input.reason !== undefined && input.reason !== null) {
      if (typeof input.reason !== 'string') {
        throw new ContractError(400, 'invalid_reason', '急停原因须为文本');
      }
      if (CONTROL_CHARS_RE.test(input.reason)) {
        throw new ContractError(400, 'invalid_reason', '急停原因不能包含控制字符');
      }
      const trimmed = input.reason.trim();
      if (trimmed.length > MAX_REASON_LEN) {
        throw new ContractError(400, 'invalid_reason', `急停原因最多 ${MAX_REASON_LEN} 个字符`);
      }
      reason = redactDiagnostic(scrubSecrets(trimmed));
    }
    let selectedTargets = targets;
    let targetModuleNames: string[] | null = null;
    if (input.modules !== undefined && input.modules !== null) {
      if (!Array.isArray(input.modules) || input.modules.length === 0 || input.modules.length > targets.length) {
        throw new ContractError(400, 'invalid_modules', '目标模块列表须为非空数组');
      }
      const seen = new Set<string>();
      const chosen: KillSwitchTarget[] = [];
      for (const item of input.modules) {
        if (typeof item !== 'string' || seen.has(item)) {
          throw new ContractError(400, 'invalid_modules', '目标模块列表包含无效或重复项');
        }
        const found = targetByKey.get(item);
        if (!found) {
          throw new ContractError(400, 'invalid_modules', `未知的急停目标模块：${item.slice(0, 32)}`);
        }
        seen.add(item);
        chosen.push(found);
      }
      selectedTargets = chosen;
      targetModuleNames = chosen.map(t => t.module).sort();
    }
    const payloadHash = sha256Hex(JSON.stringify({ reason, modules: targetModuleNames }));
    return { requestId, reason, selectedTargets, targetModuleNames, payloadHash };
  }

  function trigger(input: KillSwitchTriggerInput, sessionId: string): Promise<KillSwitchEvent> {
    if (closed) {
      return Promise.reject(new ContractError(503, 'service_stopping', '服务正在停止，无法受理新的急停请求'));
    }
    let validated: ReturnType<typeof validateInput>;
    try {
      validated = validateInput(input);
    } catch (error) {
      return Promise.reject(error);
    }
    const { requestId, reason, selectedTargets, targetModuleNames, payloadHash } = validated;
    const sessionHash = sha256Hex(sessionId || 'anonymous').slice(0, 12);

    // 1. 并发同编号单飞去重（L204 / L212，跨会话复用同 requestId 返回 409）
    const existingFlight = inFlight.get(requestId);
    if (existingFlight) {
      if (existingFlight.payloadHash !== payloadHash || existingFlight.sessionHash !== sessionHash) {
        return Promise.reject(new ContractError(409, 'request_reused', '该请求编号正用于其他会话或不同参数的急停请求'));
      }
      return existingFlight.promise.then(ev => ({ ...ev, replayed: true }));
    }

    // 2. 已落盘 / 内存历史幂等重放（跨会话复用同 requestId 返回 409）
    const existingStored = lookupByRequestId(requestId);
    if (existingStored) {
      if (existingStored.payloadHash !== payloadHash || existingStored.event.sessionHash !== sessionHash) {
        return Promise.reject(new ContractError(409, 'request_reused', '该请求编号已被其他会话或不同参数的急停请求使用'));
      }
      return Promise.resolve({ ...existingStored.event, replayed: true });
    }

    const id = `ks-${randomUUID()}`;

    const runWork = async (): Promise<KillSwitchEvent> => {
      activeCount += 1;
      try {
        const startedAt = now();
        const initial: KillSwitchEvent = {
          id,
          requestId,
          sessionHash,
          reason,
          targetModules: targetModuleNames,
          status: 'in_progress',
          allConfirmedStopped: false,
          startedAt,
          finishedAt: null,
          summary: { total: selectedTargets.length, paused: 0, cancelled: 0, idle: 0, failed: 0, unknown: 0 },
          modules: [],
          alertSent: false,
          persisted: false,
          persistError: null,
        };
        const inserted = persistInsert(initial, payloadHash);
        initial.persisted = inserted.ok;
        initial.persistError = inserted.error;
        rememberInMemory(initial, payloadHash);

        log(`全局急停开始（id=${id}，会话 #${sessionHash}，目标 ${selectedTargets.length} 个模块${reason ? `，原因：${reason}` : ''}）`);

        // 并发执行全部模块（每个模块独立有界超时，互不阻塞）
        const results = await Promise.all(
          selectedTargets.map(target => executeSingleTarget(target, requestId, sessionId, reason)),
        );
        const summary = summarizeModules(results);
        const { status, allConfirmedStopped } = deriveOverallStatus(summary);
        const finishedAt = now();

        const completed: KillSwitchEvent = {
          ...initial,
          status,
          allConfirmedStopped,
          finishedAt,
          summary,
          modules: results,
        };

        // 先落盘结果，再发 P0 告警并更新 alertSent（若库故障则保留 persisted=false 如实回报）
        const saved = persistFinish(completed, payloadHash);
        completed.persisted = saved.ok;
        completed.persistError = saved.error;

        let alertSent = false;
        if (options.alert) {
          try {
            const out = options.alert.notify(buildAlertText(completed));
            alertSent = out !== false;
            if (options.alert.flush) {
              void Promise.resolve(options.alert.flush()).catch(() => undefined);
            }
          } catch (error) {
            log(`全局急停 P0 告警入队失败：${cleanText(error, 180)}`);
          }
        }
        completed.alertSent = alertSent;
        if (alertSent && completed.persisted) {
          const updatedAlert = persistFinish(completed, payloadHash);
          completed.persisted = updatedAlert.ok;
          completed.persistError = updatedAlert.error;
        }
        rememberInMemory(completed, payloadHash);
        log(`全局急停结束（id=${id}，状态=${completed.status}，暂停=${summary.paused} 撤单=${summary.cancelled} 空闲=${summary.idle} 失败=${summary.failed} 未知=${summary.unknown}）`);
        return completed;
      } finally {
        activeCount = Math.max(0, activeCount - 1);
      }
    };

    // 串行化不同 requestId 的急停批次，避免并发急停互相触发下游 revision/session 冲突
    let releaseQueue!: () => void;
    const prevChain = executionChain;
    executionChain = new Promise<void>(resolve => { releaseQueue = resolve; });

    const promise = prevChain.then(runWork).finally(() => {
      inFlight.delete(requestId);
      releaseQueue();
    });

    inFlight.set(requestId, { payloadHash, sessionHash, promise });
    return promise;
  }

  function history(limit = 10): { items: KillSwitchEvent[]; storeError: string | null } {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    if (db && !closed) {
      try {
        hydrateHistoryFromDb();
        return { items: memoryHistory.slice(0, safeLimit).map(entry => entry.event), storeError };
      } catch (error) {
        hydratedFromDb = false;
        storeError = cleanText(error, 180);
      }
    }
    return {
      items: memoryHistory.slice(0, safeLimit).map(entry => entry.event),
      storeError,
    };
  }

  return {
    trigger,
    history,
    snapshot(limit = 10) {
      const h = history(limit);
      return {
        available: true,
        inProgress: activeCount > 0,
        lastEvent: h.items[0] ?? null,
        recentEvents: h.items,
        storeError: h.storeError,
      };
    },
    knownModules() {
      return targets.map(t => {
        let enabled = false;
        try { enabled = t.enabled(); } catch { enabled = false; }
        return { module: t.module, label: t.label, enabled };
      });
    },
    close() {
      if (closed) return;
      closed = true;
      stmts.clear();
      managed?.close();
      managed = null;
      db = null;
    },
  };
}
