import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../contracts.ts';
import { TRADING_MODE_MS, UPDATE_TTL_MS } from './types.ts';

type Clock = { wall: number; steady: number };
const MAX_GRANTS = 128;
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const digest = (...values: (string | number)[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export interface PersistentGrantOptions {
  readonly table: 'update_grants' | 'trading_grants';
  readonly ttlMs: number;
  readonly boot: Clock;
  readonly epoch: () => string | null;
  readonly log: (line: string) => void;
  readonly failCode: string;
  readonly failMessage: string;
  readonly bootCleanupFailureLog: string;
}

export type PersistentGrantCheck =
  | { readonly ok: true; readonly remainingMs: number }
  | { readonly ok: false; readonly reason: 'missing' | 'expired' | 'revoked' | 'mismatch' };

export interface PersistentGrantStore {
  has(sessionId: string): boolean;
  revoke(sessionId: string): void;
  revokeAll(): void;
  issue(sessionId: string, userAgent: string, at: Clock): string;
  check(
    sessionId: string,
    userAgent: string | undefined,
    proof: string | undefined,
    at: Clock,
    options?: { revokeOnMismatch?: boolean },
  ): PersistentGrantCheck;
  remainingMs(
    sessionId: string,
    userAgent: string | undefined,
    proof: string | undefined,
    at: Clock,
    options?: { revokeOnMismatch?: boolean },
  ): number | null;
  valid(sessionId: string, userAgent: string | undefined, proof: string | undefined, at: Clock): boolean;
}

/** 持久化会话绑定证明表（系统更新与交易模式各自独立）。仅存摘要并恢复剩余期限，进程内双时钟防校时延期。 */
export function createPersistentGrants(db: DatabaseSync, {
  table,
  ttlMs,
  boot,
  epoch,
  log,
  failCode,
  failMessage,
  bootCleanupFailureLog,
}: PersistentGrantOptions): PersistentGrantStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      session_hash TEXT PRIMARY KEY,
      proof_hash TEXT NOT NULL,
      epoch TEXT NOT NULL,
      issued_at INTEGER NOT NULL
    );
  `);
  const save = db.prepare(`INSERT OR REPLACE INTO ${table} (session_hash, proof_hash, epoch, issued_at) VALUES (?, ?, ?, ?)`);
  const find = db.prepare(`SELECT proof_hash, epoch, issued_at FROM ${table} WHERE session_hash = ?`);
  const remove = db.prepare(`DELETE FROM ${table} WHERE session_hash = ?`);
  const clear = db.prepare(`DELETE FROM ${table}`);
  // 单调时钟只在本进程内可比较。每次启动都扣除已用时间，运行中校时不延长有效期。
  const steadyEnds = new Map<string, number>();
  const policy = epoch();
  // 即使过期记录暂时删不掉，也只载入当前策略下尚未到期的授权。
  const eligible = 'epoch = ? AND issued_at <= ? AND issued_at > ?';
  try {
    if (policy === null) clear.run();
    else db.prepare(`DELETE FROM ${table} WHERE NOT (${eligible})`)
      .run(policy, boot.wall, boot.wall - ttlMs);
  } catch {
    log(bootCleanupFailureLog);
  }
  if (policy !== null) {
    const rows = db.prepare(`SELECT session_hash, issued_at FROM ${table} WHERE ${eligible} ORDER BY rowid DESC LIMIT ?`)
      .all(policy, boot.wall, boot.wall - ttlMs, MAX_GRANTS);
    for (const row of rows.reverse()) {
      if (typeof row.session_hash === 'string' && typeof row.issued_at === 'number' && Number.isSafeInteger(row.issued_at)) {
        steadyEnds.set(row.session_hash, boot.steady + (row.issued_at + ttlMs - boot.wall));
      }
    }
  }

  function revoke(sessionId: string): void {
    const key = digest(sessionId);
    // 持久化删除失败也先禁止当前进程继续使用该授权。
    steadyEnds.delete(key);
    remove.run(key);
  }

  function dropSafe(sessionId: string, key: string): void {
    try { revoke(sessionId); } catch { steadyEnds.delete(key); }
  }

  function check(
    sessionId: string,
    userAgent: string | undefined,
    proof: string | undefined,
    at: Clock,
    options?: { revokeOnMismatch?: boolean },
  ): PersistentGrantCheck {
    const key = digest(sessionId);
    const steadyEnd = steadyEnds.get(key);
    if (steadyEnd === undefined) return { ok: false, reason: 'missing' };
    const row = find.get(key);
    if (!row) {
      steadyEnds.delete(key);
      return { ok: false, reason: 'missing' };
    }
    const issued = row.issued_at;
    const currentEpoch = epoch();
    if (typeof issued !== 'number' || !Number.isSafeInteger(issued) || at.wall < issued ||
        typeof row.epoch !== 'string' || currentEpoch === null || row.epoch !== currentEpoch) {
      dropSafe(sessionId, key);
      return { ok: false, reason: 'revoked' };
    }
    if (at.wall >= issued + ttlMs || at.steady >= steadyEnd) {
      dropSafe(sessionId, key);
      return { ok: false, reason: 'expired' };
    }
    if (!userAgent || !proof || !PROOF_PATTERN.test(proof) ||
        row.proof_hash !== digest(key, proof, userAgent, row.epoch, issued)) {
      if (options?.revokeOnMismatch) dropSafe(sessionId, key);
      return { ok: false, reason: 'mismatch' };
    }
    const left = Math.min(issued + ttlMs - at.wall, steadyEnd - at.steady);
    if (left <= 0) {
      dropSafe(sessionId, key);
      return { ok: false, reason: 'expired' };
    }
    return { ok: true, remainingMs: Math.max(1, Math.floor(left)) };
  }

  function remainingMs(
    sessionId: string,
    userAgent: string | undefined,
    proof: string | undefined,
    at: Clock,
    options?: { revokeOnMismatch?: boolean },
  ): number | null {
    const result = check(sessionId, userAgent, proof, at, options);
    return result.ok ? result.remainingMs : null;
  }

  return {
    has: sessionId => steadyEnds.has(digest(sessionId)),
    revoke,
    revokeAll() {
      steadyEnds.clear();
      clear.run();
    },
    issue(sessionId: string, userAgent: string, at: Clock): string {
      const key = digest(sessionId);
      const proof = randomBytes(32).toString('base64url');
      const policy = epoch();
      if (policy === null) throw new ContractError(403, 'step_up_revoked', '安全设置已变化，请重新验证');
      try {
        if (!steadyEnds.has(key) && steadyEnds.size >= MAX_GRANTS) {
          const oldest = steadyEnds.keys().next().value!;
          remove.run(oldest);
          steadyEnds.delete(oldest);
        }
        save.run(key, digest(key, proof, userAgent, policy, at.wall), policy, at.wall);
      } catch {
        throw new ContractError(503, failCode, failMessage);
      }
      steadyEnds.delete(key);
      steadyEnds.set(key, at.steady + ttlMs);
      return proof;
    },
    check,
    remainingMs,
    valid: (sessionId, userAgent, proof, at) => check(sessionId, userAgent, proof, at).ok,
  };
}

/** 正常更新会重启执行面。只恢复原截止时间，浏览器仍须另持有效的登录会话及更新证明。 */
export function createUpdateGrants(db: DatabaseSync, boot: Clock, epoch: () => string | null, log: (line: string) => void) {
  return createPersistentGrants(db, {
    table: 'update_grants',
    ttlMs: UPDATE_TTL_MS,
    boot,
    epoch,
    log,
    failCode: 'update_grant_failed',
    failMessage: '无法保存系统更新验证，请稍后重试',
    bootCleanupFailureLog: '启动时未能从安全库清理失效的系统更新授权，已排除失效记录',
  });
}

/** 交易模式持久化证明（24 小时，无空闲锁）。与更新证明分表分 Cookie 独立管理。 */
export function createTradingGrants(db: DatabaseSync, boot: Clock, epoch: () => string | null, log: (line: string) => void) {
  return createPersistentGrants(db, {
    table: 'trading_grants',
    ttlMs: TRADING_MODE_MS,
    boot,
    epoch,
    log,
    failCode: 'trading_grant_failed',
    failMessage: '无法保存交易模式验证，请稍后重试',
    bootCleanupFailureLog: '启动时未能从安全库清理失效的交易模式授权，已排除失效记录',
  });
}
