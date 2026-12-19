// 交易安全框架级原语（Layer 0，固化 LESSONS.md L039/L093/L100/L204/L208/L212/L214/L223/L227/L229）：
// 1. CommandOutbox：三态指令发件箱（not_sent -> in_flight -> confirmed | rejected | unknown），
//    网络超时/5xx/断连/崩溃重启自动落入 unknown 并锁定原 clientOrderId/requestId，禁止未查无即静默换号重发。
// 2. HighWaterGuard：单调来源时间与连接代际高水位守卫，拒绝旧代际回调、乱序倒退旧行情与未来时间戳毒化，
//    支持 L223 三层共识自愈通知与 L214 持久化水位种子恢复。
// 3. BrandedUnits：编译期金融数量品牌类型（NotionalUsd / BaseQty / QuotePrice / BasisPoints / UnitDecimal）
//    与基于 src/decimal.ts 18 位定点 BigInt 的定向步长取整、零浮点漂移换算及 L227 最小量余单分批器。
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { DecimalError, decimal, fromUnits, units, type Sign } from '../decimal.ts';
import { formatSanitizedHttpError } from './http-guard.ts';
import {
  openManagedSqlite,
  withImmediateTransaction,
  type ManagedSqlite,
  type ManagedSqliteOptions,
} from './sqlite-base.ts';

// ============================================================================
// 1. 三态指令发件箱 CommandOutbox（L039 / L093 / L204 / L212 / L229）
// ============================================================================

export type OutboxState = 'not_sent' | 'in_flight' | 'confirmed' | 'rejected' | 'unknown';

export type OutboxUnknownFailureKind =
  | 'network_timeout'
  | 'http_5xx'
  | 'connection_drop'
  | 'crash_recovery'
  | 'unknown_error';

export type OutboxRejectionKind = 'local_veto' | 'venue_rejected' | 'not_found_verified';

export type OutboxFailureKind = OutboxUnknownFailureKind | OutboxRejectionKind;

export class OutboxConflictError extends Error {
  readonly commandKey: string;
  constructor(commandKey: string, message: string) {
    super(message);
    this.name = 'OutboxConflictError';
    this.commandKey = commandKey;
  }
}

export class OutboxStateError extends Error {
  readonly commandKey: string;
  readonly currentState: OutboxState;
  constructor(commandKey: string, currentState: OutboxState, message: string) {
    super(message);
    this.name = 'OutboxStateError';
    this.commandKey = commandKey;
    this.currentState = currentState;
  }
}

export class OutboxInvariantError extends Error {
  readonly commandKey: string;
  constructor(commandKey: string, message: string) {
    super(message);
    this.name = 'OutboxInvariantError';
    this.commandKey = commandKey;
  }
}

export interface OutboxRecord {
  readonly key: string;
  readonly clientOrderId: string;
  readonly requestId: string;
  readonly payloadHash: string;
  readonly state: OutboxState;
  readonly attemptCount: number;
  readonly externalOrderId: string | null;
  readonly lastError: string | null;
  readonly lastFailureKind: OutboxFailureKind | null;
  readonly consecutiveEmptyReads: number;
  readonly hasSeenEvidence: boolean;
  readonly evidenceNotes: readonly string[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastSentAt: number | null;
  readonly settledAt: number | null;
}

export interface OutboxRegisterInput {
  readonly key: string;
  readonly clientOrderId?: string;
  readonly requestId?: string;
  readonly payloadHash: string;
  readonly at?: number;
}

export interface OutboxPrepareRetryOptions {
  /** 若调用方试图传入客户端单号，必须与发件箱锁定原号完全一致，否则抛出 OutboxConflictError。 */
  readonly expectedClientOrderId?: string;
  /** 若调用方试图传入请求编号，必须与发件箱锁定原号完全一致，否则抛出 OutboxConflictError。 */
  readonly expectedRequestId?: string;
  /** 若传入负载哈希，必须与原注册指令一致，防止同键偷换下单参数。 */
  readonly expectedPayloadHash?: string;
}

export interface OutboxRetryPlan {
  readonly key: string;
  readonly state: OutboxState;
  readonly clientOrderId: string;
  readonly requestId: string;
  readonly payloadHash: string;
  readonly attemptCount: number;
  readonly canSend: boolean;
  readonly alreadySettled: boolean;
  /** 仅当原指令尚未发送或处于 unknown 锁号态时为 true，强制复用原号。 */
  readonly reuseOriginalId: boolean;
  /** unknown 态重试前必须先按原号核对交易所现状（L039 / L212）。 */
  readonly mustReconcileFirst: boolean;
  /** 仅在明确终态 rejected 后才允许业务层为新意图生成新单号。 */
  readonly canRotateId: boolean;
}

export interface OutboxQueryProbeInput {
  readonly found: boolean;
  /** 本次历史/委托查询是否完整（未截断、未跳坏行、未中途报错，L093）。 */
  readonly readComplete: boolean;
  /** 是否观察到冲突/部分回执/别名证据（L093）。 */
  readonly hasConflict?: boolean;
  readonly evidenceSummary?: string;
  readonly at?: number;
}

export type OutboxSendOutcome =
  | { readonly kind: 'confirmed'; readonly externalOrderId?: string | null }
  | { readonly kind: 'venue_rejected'; readonly reason: string }
  | {
      readonly kind: 'network_timeout' | 'http_5xx' | 'connection_drop' | 'unknown_error';
      readonly error: string;
    };

export interface CommandOutboxOptions {
  readonly now?: () => number;
  readonly minEmptyReadsForNotFound?: number;
  readonly sqliteOptions?: Omit<ManagedSqliteOptions, 'initSql'>;
  readonly idFactory?: () => string;
}

const OUTBOX_DDL = `
  CREATE TABLE IF NOT EXISTS safety_command_outbox (
    command_key TEXT PRIMARY KEY,
    client_order_id TEXT NOT NULL UNIQUE,
    request_id TEXT NOT NULL UNIQUE,
    payload_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    external_order_id TEXT,
    last_error TEXT,
    last_failure_kind TEXT,
    consecutive_empty_reads INTEGER NOT NULL DEFAULT 0,
    has_seen_evidence INTEGER NOT NULL DEFAULT 0,
    evidence_json TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_sent_at INTEGER,
    settled_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_safety_outbox_state ON safety_command_outbox(state, updated_at DESC);
`;

const VALID_OUTBOX_STATES = new Set<OutboxState>(['not_sent', 'in_flight', 'confirmed', 'rejected', 'unknown']);
const VALID_UNKNOWN_FAILURE_KINDS = new Set<OutboxUnknownFailureKind>([
  'network_timeout',
  'http_5xx',
  'connection_drop',
  'crash_recovery',
  'unknown_error',
]);
const VALID_REJECTION_KINDS = new Set<OutboxRejectionKind>([
  'local_veto',
  'venue_rejected',
  'not_found_verified',
]);
const MAX_EVIDENCE_NOTES = 20;

function sanitizeOutboxText(raw: string, maxLen = 240): string {
  return formatSanitizedHttpError(raw, { maxLen });
}

function assertNonEmptyId(value: string, label: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed || trimmed.length > 160 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new TypeError(`${label} 格式无效`);
  }
  return trimmed;
}

function parseEvidenceNotes(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string').slice(-MAX_EVIDENCE_NOTES);
  } catch {
    return [];
  }
}

function decodeOutboxRow(row: Record<string, unknown>): OutboxRecord {
  const rawState = String(row.state ?? '');
  const state: OutboxState = VALID_OUTBOX_STATES.has(rawState as OutboxState)
    ? rawState as OutboxState
    : 'unknown';
  return {
    key: String(row.command_key),
    clientOrderId: String(row.client_order_id),
    requestId: String(row.request_id),
    payloadHash: String(row.payload_hash),
    state,
    attemptCount: Number(row.attempt_count ?? 0),
    externalOrderId: typeof row.external_order_id === 'string' ? row.external_order_id : null,
    lastError: typeof row.last_error === 'string' ? row.last_error : null,
    lastFailureKind: typeof row.last_failure_kind === 'string'
      ? row.last_failure_kind as OutboxFailureKind
      : null,
    consecutiveEmptyReads: Number(row.consecutive_empty_reads ?? 0),
    hasSeenEvidence: Number(row.has_seen_evidence ?? 0) === 1,
    evidenceNotes: parseEvidenceNotes(row.evidence_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    lastSentAt: typeof row.last_sent_at === 'number' ? row.last_sent_at : null,
    settledAt: typeof row.settled_at === 'number' ? row.settled_at : null,
  };
}

function isManagedSqliteHandle(target: string | ManagedSqlite | DatabaseSync): target is ManagedSqlite {
  return typeof target === 'object' && target !== null && 'db' in target && 'withImmediateTransaction' in target;
}

export function openCommandOutbox(
  target: string | ManagedSqlite | DatabaseSync = ':memory:',
  options: CommandOutboxOptions = {},
) {
  const now = options.now ?? Date.now;
  const defaultMinEmptyReads = options.minEmptyReadsForNotFound !== undefined
    && Number.isInteger(options.minEmptyReadsForNotFound)
    && options.minEmptyReadsForNotFound >= 1
    ? options.minEmptyReadsForNotFound
    : 3;
  const idFactory = options.idFactory ?? (() => randomUUID());

  let ownsManaged: ManagedSqlite | null = null;
  let db: DatabaseSync;
  if (typeof target === 'string') {
    ownsManaged = openManagedSqlite(target, {
      ...(options.sqliteOptions ?? {}),
      initSql: OUTBOX_DDL,
    });
    db = ownsManaged.db;
  } else if (isManagedSqliteHandle(target)) {
    db = target.db;
    db.exec(OUTBOX_DDL);
  } else {
    db = target;
    db.exec(OUTBOX_DDL);
  }

  let closed = false;
  const ensureOpen = (): void => {
    if (closed) throw new Error('CommandOutbox 已关闭');
  };

  let stmts!: {
    getByKey: StatementSync;
    getByClientOrderId: StatementSync;
    getByRequestId: StatementSync;
    listPending: StatementSync;
    insert: StatementSync;
    updateInFlight: StatementSync;
    updateUnknown: StatementSync;
    updateConfirmed: StatementSync;
    updateRejected: StatementSync;
    updateProbe: StatementSync;
    convergeInFlight: StatementSync;
  };
  let recoveredInFlightCount = 0;

  try {
    stmts = {
      getByKey: db.prepare('SELECT * FROM safety_command_outbox WHERE command_key = ?'),
      getByClientOrderId: db.prepare('SELECT * FROM safety_command_outbox WHERE client_order_id = ?'),
      getByRequestId: db.prepare('SELECT * FROM safety_command_outbox WHERE request_id = ?'),
      listPending: db.prepare("SELECT * FROM safety_command_outbox WHERE state IN ('not_sent', 'in_flight', 'unknown') ORDER BY created_at ASC"),
      insert: db.prepare(`
        INSERT INTO safety_command_outbox (
          command_key, client_order_id, request_id, payload_hash, state,
          attempt_count, external_order_id, last_error, last_failure_kind,
          consecutive_empty_reads, has_seen_evidence, evidence_json,
          created_at, updated_at, last_sent_at, settled_at
        ) VALUES (?, ?, ?, ?, 'not_sent', 0, NULL, NULL, NULL, 0, 0, '[]', ?, ?, NULL, NULL)
      `),
      // 每次重新发单（in_flight）必须清零上一轮的 consecutive_empty_reads，防止历史空读跨轮复用绕过 L039/L093
      updateInFlight: db.prepare(`
        UPDATE safety_command_outbox
        SET state = 'in_flight', attempt_count = attempt_count + 1, consecutive_empty_reads = 0, last_sent_at = ?, updated_at = ?
        WHERE command_key = ?
      `),
      updateUnknown: db.prepare(`
        UPDATE safety_command_outbox
        SET state = 'unknown', last_failure_kind = ?, last_error = ?, updated_at = ?
        WHERE command_key = ?
      `),
      updateConfirmed: db.prepare(`
        UPDATE safety_command_outbox
        SET state = 'confirmed', external_order_id = COALESCE(?, external_order_id), last_error = NULL,
            updated_at = ?, settled_at = ?
        WHERE command_key = ?
      `),
      updateRejected: db.prepare(`
        UPDATE safety_command_outbox
        SET state = 'rejected', last_failure_kind = ?, last_error = ?, updated_at = ?, settled_at = ?
        WHERE command_key = ?
      `),
      updateProbe: db.prepare(`
        UPDATE safety_command_outbox
        SET consecutive_empty_reads = ?, has_seen_evidence = ?, evidence_json = ?, updated_at = ?
        WHERE command_key = ?
      `),
      convergeInFlight: db.prepare(`
        UPDATE safety_command_outbox
        SET state = 'unknown',
            last_failure_kind = 'crash_recovery',
            last_error = ?,
            updated_at = ?
        WHERE state = 'in_flight'
      `),
    };

    // L212 启动自动收敛：重启时将所有遗留 in_flight 原子转为 unknown，锁定原 clientOrderId / requestId，只查不重发新号。
    recoveredInFlightCount = withImmediateTransaction(db, () => {
      const res = stmts.convergeInFlight.run(
        '进程在指令在途期间重启，结果未知且原订单编号已锁定，须先按原号核对后再决定后续动作',
        now(),
      );
      return Number(res.changes);
    });
  } catch (error) {
    ownsManaged?.close();
    ownsManaged = null;
    throw error;
  }

  function requireRow(key: string): OutboxRecord {
    const raw = stmts.getByKey.get(key) as Record<string, unknown> | undefined;
    if (!raw) throw new OutboxInvariantError(key, `发件箱中不存在指令键：${key}`);
    return decodeOutboxRow(raw);
  }

  function register(input: OutboxRegisterInput): OutboxRecord {
    ensureOpen();
    const key = assertNonEmptyId(input.key, 'commandKey');
    const payloadHash = assertNonEmptyId(input.payloadHash, 'payloadHash');
    const at = input.at ?? now();

    return withImmediateTransaction(db, () => {
      const existingRaw = stmts.getByKey.get(key) as Record<string, unknown> | undefined;
      if (existingRaw) {
        const existing = decodeOutboxRow(existingRaw);
        if (existing.payloadHash !== payloadHash) {
          throw new OutboxConflictError(key, `指令键 ${key} 的负载哈希不匹配，拒绝复用原编号发送不同参数`);
        }
        if (input.clientOrderId !== undefined && input.clientOrderId !== existing.clientOrderId) {
          throw new OutboxConflictError(key, `指令键 ${key} 已锁定原 clientOrderId，禁止静默更换新号`);
        }
        if (input.requestId !== undefined && input.requestId !== existing.requestId) {
          throw new OutboxConflictError(key, `指令键 ${key} 已锁定原 requestId，禁止静默更换新号`);
        }
        return existing;
      }
      const clientOrderId = input.clientOrderId !== undefined
        ? assertNonEmptyId(input.clientOrderId, 'clientOrderId')
        : `cid-${idFactory()}`;
      const requestId = input.requestId !== undefined
        ? assertNonEmptyId(input.requestId, 'requestId')
        : `req-${idFactory()}`;
      if (stmts.getByClientOrderId.get(clientOrderId)) {
        throw new OutboxConflictError(key, `clientOrderId ${clientOrderId} 已被其他指令占用`);
      }
      if (stmts.getByRequestId.get(requestId)) {
        throw new OutboxConflictError(key, `requestId ${requestId} 已被其他指令占用`);
      }
      stmts.insert.run(key, clientOrderId, requestId, payloadHash, at, at);
      return requireRow(key);
    });
  }

  function markInFlight(key: string, at = now()): OutboxRecord {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    return withImmediateTransaction(db, () => {
      const current = requireRow(safeKey);
      if (current.state !== 'not_sent' && current.state !== 'unknown') {
        throw new OutboxStateError(
          safeKey,
          current.state,
          `指令 ${safeKey} 当前处于 ${current.state}，禁止重复进入 in_flight`,
        );
      }
      if (current.hasSeenEvidence) {
        throw new OutboxInvariantError(
          safeKey,
          `指令 ${safeKey} 已观测到交易所活动/成交/冲突证据（L039/L093/L212），禁止再次发单，须继续按原号核对结案`,
        );
      }
      if (current.state === 'unknown' && current.consecutiveEmptyReads < defaultMinEmptyReads) {
        throw new OutboxInvariantError(
          safeKey,
          `指令 ${safeKey} 处于 unknown 且连续完整空读仅 ${current.consecutiveEmptyReads} 次（需 >= ${defaultMinEmptyReads} 次，L039/L093/L212），禁止直接重入 in_flight`,
        );
      }
      stmts.updateInFlight.run(at, at, safeKey);
      return requireRow(safeKey);
    });
  }

  function markUnknown(
    key: string,
    input: { failureKind: OutboxUnknownFailureKind; error: string; at?: number },
  ): OutboxRecord {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    if (!VALID_UNKNOWN_FAILURE_KINDS.has(input.failureKind)) {
      throw new TypeError(`非法的 unknown 失败类型：${String(input.failureKind)}`);
    }
    const at = input.at ?? now();
    const safeErr = sanitizeOutboxText(input.error || '发送结果未知');
    return withImmediateTransaction(db, () => {
      const current = requireRow(safeKey);
      if (current.state !== 'in_flight' && current.state !== 'unknown') {
        throw new OutboxStateError(
          safeKey,
          current.state,
          `指令 ${safeKey} 当前处于 ${current.state}，不能转为 unknown`,
        );
      }
      stmts.updateUnknown.run(input.failureKind, safeErr, at, safeKey);
      return requireRow(safeKey);
    });
  }

  function markConfirmed(
    key: string,
    input: { externalOrderId?: string | null; at?: number } = {},
  ): OutboxRecord {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    const at = input.at ?? now();
    const extId = input.externalOrderId ? assertNonEmptyId(input.externalOrderId, 'externalOrderId') : null;
    return withImmediateTransaction(db, () => {
      const current = requireRow(safeKey);
      if (current.state === 'confirmed') {
        if (extId && current.externalOrderId && current.externalOrderId !== extId) {
          throw new OutboxConflictError(safeKey, `指令 ${safeKey} 已绑定不同交易所订单号，拒绝覆盖`);
        }
        return current;
      }
      if (current.state !== 'in_flight' && current.state !== 'unknown') {
        throw new OutboxStateError(
          safeKey,
          current.state,
          `指令 ${safeKey} 当前处于 ${current.state}，不能直接标记为 confirmed`,
        );
      }
      stmts.updateConfirmed.run(extId, at, at, safeKey);
      return requireRow(safeKey);
    });
  }

  function markRejected(
    key: string,
    input: {
      kind: OutboxRejectionKind;
      reason: string;
      minEmptyReads?: number;
      windowExpired?: boolean;
      at?: number;
    },
  ): OutboxRecord {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    if (!VALID_REJECTION_KINDS.has(input.kind)) {
      throw new TypeError(`非法的拒单结算类型：${String(input.kind)}`);
    }
    if (
      input.minEmptyReads !== undefined
      && (typeof input.minEmptyReads !== 'number' || !Number.isSafeInteger(input.minEmptyReads) || input.minEmptyReads < 1)
    ) {
      throw new TypeError(`minEmptyReads 须为 >= 1 的安全整数，收到：${String(input.minEmptyReads)}`);
    }
    const at = input.at ?? now();
    const safeReason = sanitizeOutboxText(input.reason || '指令已拒绝');
    return withImmediateTransaction(db, () => {
      const current = requireRow(safeKey);
      if (current.state === 'confirmed') {
        throw new OutboxStateError(safeKey, current.state, `指令 ${safeKey} 已确认，禁止改为 rejected`);
      }
      if (current.state === 'rejected') {
        return current;
      }
      if (input.kind === 'local_veto') {
        // L054 / L212 / L229：仅允许从未发出的 not_sent 路径做本地否决
        if (current.state !== 'not_sent') {
          throw new OutboxInvariantError(
            safeKey,
            `指令 ${safeKey} 已进入 ${current.state}，不能按未发出 local_veto 结算`,
          );
        }
      } else if (input.kind === 'venue_rejected') {
        if (current.state !== 'in_flight' && current.state !== 'unknown') {
          throw new OutboxStateError(safeKey, current.state, `指令 ${safeKey} 处于 ${current.state}，不能按交易所拒单结算`);
        }
        if (current.hasSeenEvidence) {
          throw new OutboxInvariantError(
            safeKey,
            `指令 ${safeKey} 已存在部分/冲突回执证据（L093/L212），禁止直接标为 rejected`,
          );
        }
      } else if (input.kind === 'not_found_verified') {
        // L039 / L093 / L212：“查无”结案须排除已见证据、要求窗口过期且满足连续完整空读下限
        if (current.state !== 'unknown') {
          throw new OutboxStateError(safeKey, current.state, `仅 unknown 态指令可走 not_found_verified 核销`);
        }
        const needed = input.minEmptyReads ?? defaultMinEmptyReads;
        if (current.hasSeenEvidence) {
          throw new OutboxInvariantError(
            safeKey,
            `指令 ${safeKey} 曾观测到活动/成交/冲突证据（L093），禁止按查无判 rejected`,
          );
        }
        if (input.windowExpired !== true) {
          throw new OutboxInvariantError(
            safeKey,
            `指令 ${safeKey} 尚未过最晚可能执行窗口（L039/L212），禁止提前按查无判 rejected`,
          );
        }
        if (current.consecutiveEmptyReads < needed) {
          throw new OutboxInvariantError(
            safeKey,
            `指令 ${safeKey} 连续完整空读仅 ${current.consecutiveEmptyReads} 次（需 >= ${needed} 次，L093），禁止判 rejected`,
          );
        }
      } else {
        throw new TypeError(`非法的拒单结算类型：${String(input.kind)}`);
      }
      stmts.updateRejected.run(input.kind, safeReason, at, at, safeKey);
      return requireRow(safeKey);
    });
  }

  function recordSendOutcome(key: string, outcome: OutboxSendOutcome, at = now()): OutboxRecord {
    if (!outcome || typeof outcome !== 'object') {
      throw new TypeError('发送结果 outcome 无效');
    }
    if (outcome.kind === 'confirmed') {
      return markConfirmed(key, { externalOrderId: outcome.externalOrderId, at });
    }
    if (outcome.kind === 'venue_rejected') {
      return markRejected(key, { kind: 'venue_rejected', reason: outcome.reason, at });
    }
    if (VALID_UNKNOWN_FAILURE_KINDS.has(outcome.kind)) {
      return markUnknown(key, { failureKind: outcome.kind, error: outcome.error, at });
    }
    throw new TypeError(`非法的发送结果类型：${String((outcome as { kind?: unknown }).kind)}`);
  }

  function recordQueryProbe(key: string, probe: OutboxQueryProbeInput): OutboxRecord {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    const at = probe.at ?? now();
    return withImmediateTransaction(db, () => {
      const current = requireRow(safeKey);
      if (current.state !== 'unknown' && current.state !== 'in_flight') {
        throw new OutboxStateError(safeKey, current.state, `仅 unknown / in_flight 指令可记录查单探针证据`);
      }
      const notes = [...current.evidenceNotes];
      if (probe.evidenceSummary) {
        notes.push(sanitizeOutboxText(probe.evidenceSummary, 160));
        if (notes.length > MAX_EVIDENCE_NOTES) notes.splice(0, notes.length - MAX_EVIDENCE_NOTES);
      }
      let nextHasEvidence = current.hasSeenEvidence;
      let nextEmpty = current.consecutiveEmptyReads;
      if (probe.found || probe.hasConflict) {
        nextHasEvidence = true;
        nextEmpty = 0;
      } else if (current.state === 'in_flight') {
        // L039 / L212：指令仍在途期间的空读绝不能累加为查无计数，仅保留发现/冲突证据
        nextEmpty = 0;
      } else if (!probe.readComplete) {
        // L093：任一次不完整/截断/报错读取必须清零连续空读计数
        nextEmpty = 0;
      } else if (!nextHasEvidence) {
        nextEmpty += 1;
      } else {
        nextEmpty = 0;
      }
      stmts.updateProbe.run(nextEmpty, nextHasEvidence ? 1 : 0, JSON.stringify(notes), at, safeKey);
      return requireRow(safeKey);
    });
  }

  /**
   * 为原指令准备重试计划：
   * - `unknown` 态强制返回锁定原 `clientOrderId` 与 `requestId`（`canRotateId: false`），
   *   若调用方传入不一致的编号或负载哈希则直接抛出 `OutboxConflictError`，杜绝静默换号双下；
   * - `in_flight` 态直接拒绝并发重发（抛出 `OutboxStateError`）；
   * - 仅在明确 `rejected` 后才返回 `canRotateId: true`。
   */
  function prepareRetry(key: string, opts: OutboxPrepareRetryOptions = {}): OutboxRetryPlan {
    ensureOpen();
    const safeKey = assertNonEmptyId(key, 'commandKey');
    const current = requireRow(safeKey);
    if (opts.expectedPayloadHash !== undefined && opts.expectedPayloadHash !== current.payloadHash) {
      throw new OutboxConflictError(safeKey, `指令 ${safeKey} 重试负载哈希不一致，拒绝复用`);
    }
    if (opts.expectedClientOrderId !== undefined && opts.expectedClientOrderId !== current.clientOrderId) {
      throw new OutboxConflictError(
        safeKey,
        `指令 ${safeKey} 处于 ${current.state} 且已锁定原 clientOrderId，严禁更换新号重发（L204/L212）`,
      );
    }
    if (opts.expectedRequestId !== undefined && opts.expectedRequestId !== current.requestId) {
      throw new OutboxConflictError(
        safeKey,
        `指令 ${safeKey} 处于 ${current.state} 且已锁定原 requestId，严禁更换新号重发（L204/L212）`,
      );
    }
    if (current.state === 'in_flight') {
      throw new OutboxStateError(safeKey, current.state, `指令 ${safeKey} 正在途，禁止并发重试`);
    }
    if (current.state === 'confirmed') {
      return {
        key: current.key,
        state: current.state,
        clientOrderId: current.clientOrderId,
        requestId: current.requestId,
        payloadHash: current.payloadHash,
        attemptCount: current.attemptCount,
        canSend: false,
        alreadySettled: true,
        reuseOriginalId: true,
        mustReconcileFirst: false,
        canRotateId: false,
      };
    }
    if (current.state === 'rejected') {
      return {
        key: current.key,
        state: current.state,
        clientOrderId: current.clientOrderId,
        requestId: current.requestId,
        payloadHash: current.payloadHash,
        attemptCount: current.attemptCount,
        canSend: false,
        alreadySettled: true,
        reuseOriginalId: false,
        mustReconcileFirst: false,
        canRotateId: true,
      };
    }
    return {
      key: current.key,
      state: current.state,
      clientOrderId: current.clientOrderId,
      requestId: current.requestId,
      payloadHash: current.payloadHash,
      attemptCount: current.attemptCount,
      canSend: !current.hasSeenEvidence && (current.state === 'not_sent' || current.consecutiveEmptyReads >= defaultMinEmptyReads),
      alreadySettled: false,
      reuseOriginalId: true,
      mustReconcileFirst: current.state === 'unknown',
      canRotateId: false,
    };
  }

  return {
    recoveredInFlightCount,
    register,
    markInFlight,
    markUnknown,
    markConfirmed,
    markRejected,
    recordSendOutcome,
    recordQueryProbe,
    prepareRetry,
    get(key: string): OutboxRecord | null {
      ensureOpen();
      const raw = stmts.getByKey.get(key) as Record<string, unknown> | undefined;
      return raw ? decodeOutboxRow(raw) : null;
    },
    getByClientOrderId(clientOrderId: string): OutboxRecord | null {
      ensureOpen();
      const raw = stmts.getByClientOrderId.get(clientOrderId) as Record<string, unknown> | undefined;
      return raw ? decodeOutboxRow(raw) : null;
    },
    getByRequestId(requestId: string): OutboxRecord | null {
      ensureOpen();
      const raw = stmts.getByRequestId.get(requestId) as Record<string, unknown> | undefined;
      return raw ? decodeOutboxRow(raw) : null;
    },
    listPending(): OutboxRecord[] {
      ensureOpen();
      const rows = stmts.listPending.all() as Record<string, unknown>[];
      return rows.map(decodeOutboxRow);
    },
    close(): void {
      if (closed) return;
      closed = true;
      ownsManaged?.close();
      ownsManaged = null;
    },
  };
}

export type CommandOutbox = ReturnType<typeof openCommandOutbox>;

// ============================================================================
// 2. 单调来源时间与连接代际高水位守卫 HighWaterGuard（L208 / L214 / L223）
// ============================================================================

export type HighWaterHealthStatus = 'healthy' | 'stale' | 'disconnected' | 'poisoned';

export type HighWaterRejectReason =
  | 'invalid_timestamp'
  | 'invalid_seq'
  | 'stale_generation'
  | 'unknown_generation'
  | 'future_timestamp_poisoned'
  | 'source_ts_regressed'
  | 'seq_regressed'
  | 'source_ts_duplicate'
  | 'recv_ts_regressed'
  | 'source_too_old';

export interface HighWaterSample {
  readonly generation: number;
  readonly sourceTsMs: number;
  readonly recvTsMs?: number;
  readonly seq?: number | null;
}

export interface HighWaterMark {
  readonly generation: number;
  readonly sourceTsMs: number | null;
  readonly recvTsMs: number | null;
  readonly seq: number | null;
}

export interface HighWaterEvaluation {
  readonly accepted: boolean;
  readonly reason: HighWaterRejectReason | null;
  readonly status: HighWaterHealthStatus;
  readonly watermark: HighWaterMark;
}

export interface HighWaterHealInput {
  readonly sourceTsMs: number;
  readonly recvTsMs?: number;
  readonly seq?: number | null;
  /** 达成共识的独立邻节点/来源数（L223）。 */
  readonly corroboratedCount: number;
  readonly reason: string;
}

export interface HighWaterHealEvent {
  readonly generation: number;
  readonly previousSourceTsMs: number | null;
  readonly nextSourceTsMs: number;
  readonly nextSeq: number | null;
  readonly corroboratedCount: number;
  readonly reason: string;
  readonly healedAt: number;
}

export interface HighWaterHealResult {
  readonly healed: boolean;
  readonly reason: string | null;
  readonly event: HighWaterHealEvent | null;
  readonly status: HighWaterHealthStatus;
  readonly watermark: HighWaterMark;
}

export interface HighWaterGuardOptions {
  readonly now?: () => number;
  readonly initialGeneration?: number;
  /** 最大允许陈旧时长（ms，默认 15_000）；同时约束来源时间与接收时间（L100）。 */
  readonly maxStaleMs?: number;
  /** 最大允许来源时间戳领先接收时间的偏移（ms，默认 5_000）；超限立即判定 poisoned 且不推进水位（L223）。 */
  readonly maxFutureSkewMs?: number;
  /** 三层共识自愈所需的最低独立共识来源数（默认 2，L223）。 */
  readonly minHealCorroborated?: number;
  /** 同一 sourceTsMs 缺少 seq 时是否允许接受（默认 false，要求严格单调推进或带递增 seq）。 */
  readonly allowEqualSourceTsWithoutSeq?: boolean;
  /** 到达时来源本身已落后超过 maxStaleMs 的旧行情是否拒收（默认 true）。 */
  readonly rejectStaleIncoming?: boolean;
}

export interface HighWaterSnapshot {
  readonly status: HighWaterHealthStatus;
  readonly watermark: HighWaterMark;
  readonly disconnected: boolean;
  readonly poisoned: boolean;
  readonly lastRejectReason: HighWaterRejectReason | null;
  readonly acceptedCount: number;
  readonly rejectedCount: number;
  readonly poisonedRejectCount: number;
  readonly healedCount: number;
}

export function createHighWaterGuard(options: HighWaterGuardOptions = {}) {
  const now = options.now ?? Date.now;
  const maxStaleMs = options.maxStaleMs !== undefined && Number.isFinite(options.maxStaleMs) && options.maxStaleMs > 0
    ? options.maxStaleMs
    : 15_000;
  const maxFutureSkewMs = options.maxFutureSkewMs !== undefined && Number.isFinite(options.maxFutureSkewMs) && options.maxFutureSkewMs >= 0
    ? options.maxFutureSkewMs
    : 5_000;
  const minHealCorroborated = options.minHealCorroborated !== undefined
    && Number.isInteger(options.minHealCorroborated)
    && options.minHealCorroborated >= 1
    ? options.minHealCorroborated
    : 2;
  const allowEqualSourceTsWithoutSeq = options.allowEqualSourceTsWithoutSeq ?? false;
  const rejectStaleIncoming = options.rejectStaleIncoming ?? true;

  let currentGeneration = options.initialGeneration !== undefined && Number.isInteger(options.initialGeneration) && options.initialGeneration >= 0
    ? options.initialGeneration
    : 0;
  let highWaterSourceTsMs: number | null = null;
  let highWaterRecvTsMs: number | null = null;
  let highWaterSeq: number | null = null;
  let genRecvTsMs: number | null = null;
  let hasAcceptedInCurrentGen = false;
  let disconnected = true;
  let poisoned = false;
  let lastRejectReason: HighWaterRejectReason | null = null;
  let acceptedCount = 0;
  let rejectedCount = 0;
  let poisonedRejectCount = 0;
  let healedCount = 0;

  const healListeners = new Set<(event: HighWaterHealEvent) => void>();

  function currentWatermark(): HighWaterMark {
    return {
      generation: currentGeneration,
      sourceTsMs: highWaterSourceTsMs,
      recvTsMs: highWaterRecvTsMs,
      seq: highWaterSeq,
    };
  }

  function status(at = now()): HighWaterHealthStatus {
    if (poisoned) return 'poisoned';
    if (disconnected || !hasAcceptedInCurrentGen || highWaterSourceTsMs === null || highWaterRecvTsMs === null) {
      return 'disconnected';
    }
    // L100：同时用来源时间与接收时间的较早者核对新鲜度
    const earliest = Math.min(highWaterSourceTsMs, highWaterRecvTsMs);
    if (at - earliest > maxStaleMs) return 'stale';
    return 'healthy';
  }

  function reject(reason: HighWaterRejectReason, at: number, markPoison = false): HighWaterEvaluation {
    rejectedCount += 1;
    lastRejectReason = reason;
    if (markPoison) {
      poisoned = true;
      poisonedRejectCount += 1;
    }
    return {
      accepted: false,
      reason,
      status: status(at),
      watermark: currentWatermark(),
    };
  }

  /**
   * L214：服务重启续录前从持久化存储恢复最后已提交的来源时间水位（不会把状态标为 healthy，仍须等待新代际新鲜样本）。
   */
  function seedPersistedWatermark(input: { sourceTsMs: number; seq?: number | null }): void {
    if (typeof input.sourceTsMs !== 'number' || !Number.isFinite(input.sourceTsMs) || input.sourceTsMs <= 0) {
      throw new TypeError('持久化水位 sourceTsMs 须为正有限毫秒时间戳');
    }
    let seq: number | null = null;
    if (input.seq !== undefined && input.seq !== null) {
      if (typeof input.seq !== 'number' || !Number.isSafeInteger(input.seq) || input.seq < 0) {
        throw new TypeError('持久化水位 seq 须为非负安全整数');
      }
      seq = input.seq;
    }
    if (highWaterSourceTsMs === null || input.sourceTsMs > highWaterSourceTsMs) {
      highWaterSourceTsMs = input.sourceTsMs;
      highWaterSeq = seq;
    } else if (input.sourceTsMs === highWaterSourceTsMs && seq !== null && (highWaterSeq === null || seq > highWaterSeq)) {
      highWaterSeq = seq;
    }
  }

  /** 连接重连或换代时递增代际围栏：旧代际任何在途回调立刻失去写回资格，等待新代际新鲜样本恢复。 */
  function advanceGeneration(nextGen?: number): number {
    if (nextGen !== undefined) {
      if (!Number.isInteger(nextGen) || nextGen <= currentGeneration) {
        throw new RangeError(`新连接代际必须严格大于当前代际 ${currentGeneration}`);
      }
      currentGeneration = nextGen;
    } else {
      currentGeneration += 1;
    }
    genRecvTsMs = null;
    hasAcceptedInCurrentGen = false;
    disconnected = true;
    return currentGeneration;
  }

  function markDisconnected(): void {
    disconnected = true;
    hasAcceptedInCurrentGen = false;
  }

  function evaluate(sample: HighWaterSample): HighWaterEvaluation {
    const rawRecv = sample.recvTsMs ?? now();
    const statusAt = typeof rawRecv === 'number' && Number.isFinite(rawRecv) && rawRecv > 0 ? rawRecv : now();

    // 1. 先检查连接代际围栏（旧代际/未知代际直接拒收且绝不得毒化当前健康代际）
    if (typeof sample.generation !== 'number' || !Number.isInteger(sample.generation) || sample.generation < 0) {
      return reject('stale_generation', statusAt);
    }
    if (sample.generation < currentGeneration) {
      return reject('stale_generation', statusAt);
    }
    if (sample.generation > currentGeneration) {
      return reject('unknown_generation', statusAt);
    }

    // 2. 仅当前代际校验时间戳与未来毒化（L223：严禁 0/缺失/非法或超前时间戳续期锚点）
    if (
      typeof sample.sourceTsMs !== 'number'
      || !Number.isFinite(sample.sourceTsMs)
      || sample.sourceTsMs <= 0
      || typeof rawRecv !== 'number'
      || !Number.isFinite(rawRecv)
      || rawRecv <= 0
    ) {
      return reject('invalid_timestamp', statusAt, true);
    }
    const recvTsMs = rawRecv;

    if (sample.sourceTsMs - recvTsMs > maxFutureSkewMs) {
      return reject('future_timestamp_poisoned', recvTsMs, true);
    }

    // 3. 显式传入非法 seq 直接拒收（不静默降级为 null）
    let seq: number | null = null;
    if (sample.seq !== undefined && sample.seq !== null) {
      if (typeof sample.seq !== 'number' || !Number.isSafeInteger(sample.seq) || sample.seq < 0) {
        return reject('invalid_seq', recvTsMs);
      }
      seq = sample.seq;
    }

    // 4. 来源时间与同毫秒序号单调检查（L214 / L100）
    if (highWaterSourceTsMs !== null) {
      if (sample.sourceTsMs < highWaterSourceTsMs) {
        return reject('source_ts_regressed', recvTsMs);
      }
      if (sample.sourceTsMs === highWaterSourceTsMs) {
        if (seq !== null && highWaterSeq !== null) {
          if (seq <= highWaterSeq) {
            return reject('seq_regressed', recvTsMs);
          }
        } else if (!allowEqualSourceTsWithoutSeq) {
          return reject('source_ts_duplicate', recvTsMs);
        }
      }
    }

    // 5. 同代际接收时间单调检查（防同连接乱序回写）
    if (genRecvTsMs !== null && recvTsMs < genRecvTsMs) {
      return reject('recv_ts_regressed', recvTsMs);
    }

    if (rejectStaleIncoming && recvTsMs - sample.sourceTsMs > maxStaleMs) {
      return reject('source_too_old', recvTsMs);
    }

    // 同毫秒无 seq 样本（allowEqualSourceTsWithoutSeq=true）保留既有 highWaterSeq，防后续乱序 seq 绕过拦截
    const sameSourceTs = highWaterSourceTsMs === sample.sourceTsMs;
    highWaterSourceTsMs = sample.sourceTsMs;
    highWaterRecvTsMs = recvTsMs;
    highWaterSeq = seq !== null ? seq : (sameSourceTs ? highWaterSeq : null);
    genRecvTsMs = recvTsMs;
    hasAcceptedInCurrentGen = true;
    disconnected = false;
    poisoned = false;
    acceptedCount += 1;

    return {
      accepted: true,
      reason: null,
      status: status(recvTsMs),
      watermark: currentWatermark(),
    };
  }

  /**
   * L223 三层同步自愈：仅在满足独立节点共识下限且新锚点带有效非未来、非陈旧时间戳时允许下调高水位，
   * 并同步通知所有已注册监听器（节点层 -> 引擎层 -> 运行态 WS 监听器）。
   */
  function healWatermark(input: HighWaterHealInput): HighWaterHealResult {
    const recvTsMs = input.recvTsMs ?? now();
    if (!Number.isInteger(input.corroboratedCount) || input.corroboratedCount < minHealCorroborated) {
      return {
        healed: false,
        reason: `共识节点不足（当前 ${input.corroboratedCount}，需 >= ${minHealCorroborated}）`,
        event: null,
        status: status(recvTsMs),
        watermark: currentWatermark(),
      };
    }
    if (
      typeof input.sourceTsMs !== 'number'
      || !Number.isFinite(input.sourceTsMs)
      || input.sourceTsMs <= 0
      || !Number.isFinite(recvTsMs)
      || recvTsMs <= 0
    ) {
      return {
        healed: false,
        reason: '自愈锚点缺少有效非零来源时间戳（L223）',
        event: null,
        status: status(now()),
        watermark: currentWatermark(),
      };
    }
    if (input.sourceTsMs - recvTsMs > maxFutureSkewMs) {
      poisoned = true;
      poisonedRejectCount += 1;
      return {
        healed: false,
        reason: '自愈锚点超出未来时间戳硬限，拒绝复毒',
        event: null,
        status: status(recvTsMs),
        watermark: currentWatermark(),
      };
    }
    if (recvTsMs - input.sourceTsMs > maxStaleMs) {
      return {
        healed: false,
        reason: '自愈锚点时间戳已陈旧，拒绝续期',
        event: null,
        status: status(recvTsMs),
        watermark: currentWatermark(),
      };
    }

    let nextSeq: number | null = null;
    if (input.seq !== undefined && input.seq !== null) {
      if (typeof input.seq !== 'number' || !Number.isSafeInteger(input.seq) || input.seq < 0) {
        return {
          healed: false,
          reason: '自愈锚点 seq 非法',
          event: null,
          status: status(recvTsMs),
          watermark: currentWatermark(),
        };
      }
      nextSeq = input.seq;
    }
    const prevSourceTsMs = highWaterSourceTsMs;
    highWaterSourceTsMs = input.sourceTsMs;
    highWaterRecvTsMs = recvTsMs;
    highWaterSeq = nextSeq;
    genRecvTsMs = recvTsMs;
    hasAcceptedInCurrentGen = true;
    disconnected = false;
    poisoned = false;
    healedCount += 1;

    const event: HighWaterHealEvent = {
      generation: currentGeneration,
      previousSourceTsMs: prevSourceTsMs,
      nextSourceTsMs: input.sourceTsMs,
      nextSeq,
      corroboratedCount: input.corroboratedCount,
      reason: sanitizeOutboxText(input.reason || 'consensus_heal', 160),
      healedAt: recvTsMs,
    };
    for (const listener of healListeners) {
      try { listener(event); } catch { /* 单监听器故障不得中断三层同步 */ }
    }
    return {
      healed: true,
      reason: null,
      event,
      status: status(recvTsMs),
      watermark: currentWatermark(),
    };
  }

  function onWatermarkHealed(listener: (event: HighWaterHealEvent) => void): () => void {
    healListeners.add(listener);
    return () => { healListeners.delete(listener); };
  }

  function snapshot(at = now()): HighWaterSnapshot {
    return {
      status: status(at),
      watermark: currentWatermark(),
      disconnected,
      poisoned,
      lastRejectReason,
      acceptedCount,
      rejectedCount,
      poisonedRejectCount,
      healedCount,
    };
  }

  return {
    get generation(): number { return currentGeneration; },
    seedPersistedWatermark,
    advanceGeneration,
    markDisconnected,
    evaluate,
    healWatermark,
    onWatermarkHealed,
    status,
    snapshot,
  };
}

export type HighWaterGuard = ReturnType<typeof createHighWaterGuard>;

// ============================================================================
// 3. 金融数量品牌类型与安全步长数学 BrandedUnits（L100 / L208 / L227）
// ============================================================================

declare const UNIT_DECIMAL_BRAND: unique symbol;
declare const UNIT_KIND_BRAND: unique symbol;

export type UnitDecimal = string & {
  readonly [UNIT_DECIMAL_BRAND]: true;
};

export type NotionalUsd = UnitDecimal & {
  readonly [UNIT_KIND_BRAND]: 'NotionalUsd';
};

export type BaseQty = UnitDecimal & {
  readonly [UNIT_KIND_BRAND]: 'BaseQty';
};

export type QuotePrice = UnitDecimal & {
  readonly [UNIT_KIND_BRAND]: 'QuotePrice';
};

export type BasisPoints = UnitDecimal & {
  readonly [UNIT_KIND_BRAND]: 'BasisPoints';
};

/** 排除严格正值价格 QuotePrice 的品牌集合（防止向下/就近取整产出 0 价，QuotePrice 须显式调用 roundPriceStep）。 */
export type NonPriceUnitDecimal = UnitDecimal & {
  readonly [UNIT_KIND_BRAND]?: 'NotionalUsd' | 'BaseQty' | 'BasisPoints';
};

export type StepRoundingMode = 'floor' | 'ceil' | 'nearest';
export type NearestTieBreaker = 'half_up' | 'half_even';

export class UnitValidationError extends DecimalError {
  constructor(message: string) {
    super(message);
    this.name = 'UnitValidationError';
  }
}

const SCALE_DIGITS = 18;
const SCALE = 10n ** BigInt(SCALE_DIGITS);
const BPS_DENOM = 10_000n * SCALE;

function expandFiniteNumberToDecimalString(value: number): string {
  if (!Number.isFinite(value)) {
    throw new UnitValidationError('金融数值必须为有限数，拒绝 NaN / Infinity');
  }
  if (value === 0) return '0';
  const raw = String(value);
  if (!raw.includes('e') && !raw.includes('E')) {
    return raw;
  }
  const negative = raw.startsWith('-');
  const unsigned = negative ? raw.slice(1) : raw;
  const [mantissa, expText] = unsigned.split(/[eE]/);
  const exp = Number(expText);
  const [intPart, fracPart = ''] = mantissa.split('.');
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;

  let expanded: string;
  if (decimalPos <= 0) {
    expanded = `0.${'0'.repeat(-decimalPos)}${digits}`;
  } else if (decimalPos >= digits.length) {
    expanded = `${digits}${'0'.repeat(decimalPos - digits.length)}`;
  } else {
    expanded = `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
  }
  const dot = expanded.indexOf('.');
  if (dot >= 0) {
    const trimmedFrac = expanded.slice(dot + 1).replace(/0+$/, '');
    if (trimmedFrac.length > SCALE_DIGITS) {
      throw new UnitValidationError(`数值小数位超过 ${SCALE_DIGITS} 位精度上限`);
    }
    expanded = trimmedFrac ? `${expanded.slice(0, dot)}.${trimmedFrac}` : expanded.slice(0, dot);
  }
  return negative ? `-${expanded}` : expanded;
}

function normalizeToCanonicalDecimal(value: unknown, sign: Sign, label: string): string {
  let rawStr: string;
  if (typeof value === 'string') {
    if (!value || value !== value.trim()) {
      throw new UnitValidationError(`${label} 须为无前后空白的规范十进制字符串`);
    }
    rawStr = value;
  } else if (typeof value === 'number') {
    rawStr = expandFiniteNumberToDecimalString(value);
  } else {
    throw new UnitValidationError(`${label} 须为规范十进制字符串或有限数值`);
  }
  try {
    return decimal(rawStr, sign);
  } catch (cause) {
    throw new UnitValidationError(`${label} 无效：${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export function toUnitDecimal(value: unknown, sign: Sign = 'any'): UnitDecimal {
  return normalizeToCanonicalDecimal(value, sign, 'UnitDecimal') as UnitDecimal;
}

export function toNotionalUsd(value: unknown, opts: { allowZero?: boolean } = {}): NotionalUsd {
  const sign: Sign = opts.allowZero === false ? 'positive' : 'nonnegative';
  return normalizeToCanonicalDecimal(value, sign, 'NotionalUsd') as NotionalUsd;
}

export function toBaseQty(value: unknown, opts: { allowZero?: boolean } = {}): BaseQty {
  const sign: Sign = opts.allowZero === false ? 'positive' : 'nonnegative';
  return normalizeToCanonicalDecimal(value, sign, 'BaseQty') as BaseQty;
}

export function toQuotePrice(value: unknown): QuotePrice {
  return normalizeToCanonicalDecimal(value, 'positive', 'QuotePrice') as QuotePrice;
}

export function toBasisPoints(
  value: unknown,
  opts: { allowNegative?: boolean; min?: string | number; max?: string | number } = {},
): BasisPoints {
  const sign: Sign = opts.allowNegative === false ? 'nonnegative' : 'any';
  const canonical = normalizeToCanonicalDecimal(value, sign, 'BasisPoints');
  const scaled = units(canonical);
  if (opts.min !== undefined) {
    const minScaled = units(normalizeToCanonicalDecimal(opts.min, 'any', 'BasisPoints.min'));
    if (scaled < minScaled) throw new UnitValidationError(`BasisPoints 低于下限 ${opts.min}`);
  }
  if (opts.max !== undefined) {
    const maxScaled = units(normalizeToCanonicalDecimal(opts.max, 'any', 'BasisPoints.max'));
    if (scaled > maxScaled) throw new UnitValidationError(`BasisPoints 超出上限 ${opts.max}`);
  }
  return canonical as BasisPoints;
}

function parsePositiveStepUnits(step: string | UnitDecimal): bigint {
  const canonical = normalizeToCanonicalDecimal(step, 'positive', 'step');
  return units(canonical);
}

/** 精确 BigInt 定向整数除法：quotient 满足数学意义上的 floor / ceil / nearest（denominator > 0n）。 */
function divBigIntRounded(
  numerator: bigint,
  denominator: bigint,
  mode: StepRoundingMode,
  tieBreaker: NearestTieBreaker = 'half_up',
): bigint {
  const q = numerator / denominator;
  const r = numerator % denominator;
  if (r === 0n) return q;
  if (mode === 'floor') {
    return numerator < 0n ? q - 1n : q;
  }
  if (mode === 'ceil') {
    return numerator > 0n ? q + 1n : q;
  }
  // nearest
  const absR2 = (r < 0n ? -r : r) * 2n;
  if (absR2 < denominator) return q;
  if (absR2 > denominator) return numerator >= 0n ? q + 1n : q - 1n;
  // 恰好半位
  if (tieBreaker === 'half_even') {
    if (q % 2n === 0n) return q;
    return numerator >= 0n ? q + 1n : q - 1n;
  }
  // half_up：远离零
  return numerator >= 0n ? q + 1n : q - 1n;
}

function roundStepInternal<T extends UnitDecimal>(
  value: T,
  step: string | UnitDecimal,
  mode: StepRoundingMode,
  tieBreaker: NearestTieBreaker = 'half_up',
): T {
  const valUnits = units(normalizeToCanonicalDecimal(value, 'any', 'value'));
  const stepUnits = parsePositiveStepUnits(step);
  const steps = divBigIntRounded(valUnits, stepUnits, mode, tieBreaker);
  return fromUnits(steps * stepUnits) as T;
}

export function roundStepFloor<T extends NonPriceUnitDecimal>(value: T, step: string | UnitDecimal): T {
  return roundStepInternal(value, step, 'floor');
}

export function roundStepCeil<T extends UnitDecimal>(value: T, step: string | UnitDecimal): T {
  return roundStepInternal(value, step, 'ceil');
}

export function roundStepNearest<T extends NonPriceUnitDecimal>(
  value: T,
  step: string | UnitDecimal,
  tieBreaker: NearestTieBreaker = 'half_up',
): T {
  return roundStepInternal(value, step, 'nearest', tieBreaker);
}

/** 价格专用步长取整：保证取整后的价格严格大于零（防止 tick 大于价格时产出 0 价，L100）。 */
export function roundPriceStep(
  price: QuotePrice,
  step: string | UnitDecimal,
  mode: StepRoundingMode = 'nearest',
  tieBreaker: NearestTieBreaker = 'half_up',
): QuotePrice {
  const rounded = roundStepInternal(toQuotePrice(price), step, mode, tieBreaker);
  if (units(rounded) <= 0n) {
    throw new UnitValidationError('步长取整后价格非正（L100）');
  }
  return rounded;
}

export function isStepMultiple(value: UnitDecimal, step: string | UnitDecimal): boolean {
  const valUnits = units(normalizeToCanonicalDecimal(value, 'any', 'value'));
  const stepUnits = parsePositiveStepUnits(step);
  return valUnits % stepUnits === 0n;
}

/** 精确换算 NotionalUsd = BaseQty × QuotePrice（单次 BigInt 定点缩放，零浮点漂移）。 */
export function notionalFromQtyPrice(
  qty: BaseQty,
  price: QuotePrice,
  mode: StepRoundingMode = 'floor',
): NotionalUsd {
  const q = units(toBaseQty(qty));
  const p = units(toQuotePrice(price));
  const scaled = divBigIntRounded(q * p, SCALE, mode);
  return fromUnits(scaled) as NotionalUsd;
}

/**
 * 精确换算 BaseQty = NotionalUsd / QuotePrice，可选定向按步长取整（单次 BigInt 除法，消除中间舍入漂移，L208）。
 */
export function qtyFromNotionalPrice(
  notional: NotionalUsd,
  price: QuotePrice,
  step?: string | UnitDecimal,
  mode: StepRoundingMode = 'floor',
): BaseQty {
  const n = units(toNotionalUsd(notional));
  const p = units(toQuotePrice(price));
  if (step !== undefined) {
    const stepUnits = parsePositiveStepUnits(step);
    const steps = divBigIntRounded(n * SCALE, p * stepUnits, mode);
    return fromUnits(steps * stepUnits) as BaseQty;
  }
  const scaled = divBigIntRounded(n * SCALE, p, mode);
  return fromUnits(scaled) as BaseQty;
}

/**
 * 精确基点价差换算 QuotePrice × (10000 + bps) / 10000，可选定向按 tick 步长取整；
 * 若结果 <= 0 立即抛出 UnitValidationError（L100：防止负界限发单）。
 */
export function applyBasisPoints(
  price: QuotePrice,
  bps: BasisPoints,
  step?: string | UnitDecimal,
  mode: StepRoundingMode = 'nearest',
): QuotePrice {
  const p = units(toQuotePrice(price));
  const b = units(toBasisPoints(bps));
  const factor = BPS_DENOM + b;
  if (factor <= 0n) {
    throw new UnitValidationError('基点偏移导致目标价格非正（L100）');
  }
  let resultUnits: bigint;
  if (step !== undefined) {
    const stepUnits = parsePositiveStepUnits(step);
    const steps = divBigIntRounded(p * factor, BPS_DENOM * stepUnits, mode);
    resultUnits = steps * stepUnits;
  } else {
    resultUnits = divBigIntRounded(p * factor, BPS_DENOM, mode);
  }
  if (resultUnits <= 0n) {
    throw new UnitValidationError('步长取整后目标价格非正（L100）');
  }
  return fromUnits(resultUnits) as QuotePrice;
}

/**
 * L227 分批交易数量规划器：在 `[minQty, maxQty]` 与步长 `step` 约束下拆分 `totalQty`，
 * 严格为每一笔余单预留 `>= minQty`，确保所有批次对齐步长且总和精确等于 `totalQty`；
 * 若在给定约束下无可行无尘拆法（例如 total=5, min=3, max=4, step=1），显式抛错而非静默留下小于最小量的残仓。
 */
export function planSplitBatches(input: {
  readonly totalQty: BaseQty;
  readonly minQty: BaseQty;
  readonly maxQty: BaseQty;
  readonly step: string | UnitDecimal;
}): BaseQty[] {
  const totalU = units(toBaseQty(input.totalQty, { allowZero: false }));
  const minU = units(toBaseQty(input.minQty, { allowZero: false }));
  const maxU = units(toBaseQty(input.maxQty, { allowZero: false }));
  const stepU = parsePositiveStepUnits(input.step);

  if (minU > maxU) throw new UnitValidationError('minQty 不能大于 maxQty');
  if (totalU % stepU !== 0n || minU % stepU !== 0n || maxU % stepU !== 0n) {
    throw new UnitValidationError('totalQty、minQty 与 maxQty 必须均为步长 step 的整数倍');
  }
  if (totalU < minU) {
    throw new UnitValidationError('totalQty 小于交易所最小下单量 minQty');
  }

  const totalSteps = totalU / stepU;
  const minSteps = minU / stepU;
  const maxSteps = maxU / stepU;
  const batchCount = (totalSteps + maxSteps - 1n) / maxSteps;
  if (totalSteps < batchCount * minSteps) {
    throw new UnitValidationError(
      `无法在 minQty=${input.minQty}、maxQty=${input.maxQty} 约束下无残仓拆分 totalQty=${input.totalQty}（L227）`,
    );
  }

  const countNum = Number(batchCount);
  if (!Number.isSafeInteger(countNum) || countNum > 10_000) {
    throw new UnitValidationError('分批笔数超出安全上限（10,000 笔）');
  }

  const basePerBatch = totalSteps / batchCount;
  const remainder = totalSteps % batchCount;
  const batches: BaseQty[] = [];
  for (let i = 0; i < countNum; i++) {
    const batchSteps = basePerBatch + (BigInt(i) < remainder ? 1n : 0n);
    batches.push(fromUnits(batchSteps * stepU) as BaseQty);
  }
  return batches;
}

export function cmpUnits(a: UnitDecimal, b: UnitDecimal): -1 | 0 | 1 {
  const au = units(normalizeToCanonicalDecimal(a, 'any', 'a'));
  const bu = units(normalizeToCanonicalDecimal(b, 'any', 'b'));
  return au < bu ? -1 : au > bu ? 1 : 0;
}

export function addUnits<T extends UnitDecimal>(a: T, b: T): T {
  const au = units(normalizeToCanonicalDecimal(a, 'any', 'a'));
  const bu = units(normalizeToCanonicalDecimal(b, 'any', 'b'));
  return fromUnits(au + bu) as T;
}

export function subUnits(a: UnitDecimal, b: UnitDecimal): UnitDecimal {
  const au = units(normalizeToCanonicalDecimal(a, 'any', 'a'));
  const bu = units(normalizeToCanonicalDecimal(b, 'any', 'b'));
  return fromUnits(au - bu) as UnitDecimal;
}

export function subNonNegative<T extends NotionalUsd | BaseQty>(a: T, b: T): T {
  const au = units(normalizeToCanonicalDecimal(a, 'nonnegative', 'a'));
  const bu = units(normalizeToCanonicalDecimal(b, 'nonnegative', 'b'));
  if (au < bu) throw new UnitValidationError('非负金融数量相减结果不能为负');
  return fromUnits(au - bu) as T;
}

export const BrandedUnits = Object.freeze({
  toUnitDecimal,
  toNotionalUsd,
  toBaseQty,
  toQuotePrice,
  toBasisPoints,
  roundStepFloor,
  roundStepCeil,
  roundStepNearest,
  roundPriceStep,
  isStepMultiple,
  notionalFromQtyPrice,
  qtyFromNotionalPrice,
  applyBasisPoints,
  planSplitBatches,
  cmpUnits,
  addUnits,
  subUnits,
  subNonNegative,
});
