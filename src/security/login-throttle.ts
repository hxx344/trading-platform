// 持久化防爆破限速（security-audit.sqlite / login_throttle，docs/security-audit.md）：
// - 将登录密码、2FA 验证码与高危二次校验失败计数及退避锁定落盘，服务重启不丢失锁定状态；
// - 完整保留按来源 IP（IPv6 /64，IPv4-mapped 归并 IPv4）+ 会话摘要桶 + 全局退避与 access-url 一键解锁语义。
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ADDRESS_LOGIN_LIMITS,
  FAILURE_MEMORY_MS,
  GLOBAL_LOGIN_LIMITS,
  type ThrottleLimits,
} from '../login-password.ts';

const GLOBAL_BUCKET = '__global__';
const STEP_UP_GLOBAL_BUCKET = '__stepup_global__';
const IP_PREFIX = 'ip:';
const STEP_UP_PREFIX = 'stepup:';
const STEP_UP_SID_PREFIX = 'stepup-sid:';
const STEP_UP_COMPOSITE_PREFIX = 'su1|';
const MAX_BUCKETS = 2_048;

function decodeStepUpThrottleKey(rawKey: string, explicitSessionId?: string): { ipKey: string; sessionId: string | null } {
  if (rawKey.startsWith(STEP_UP_COMPOSITE_PREFIX)) {
    const rest = rawKey.slice(STEP_UP_COMPOSITE_PREFIX.length);
    const sep = rest.indexOf('|');
    if (sep >= 0) {
      const ipKey = Buffer.from(rest.slice(0, sep), 'base64url').toString('utf8') || rawKey;
      const decodedSid = Buffer.from(rest.slice(sep + 1), 'base64url').toString('utf8');
      const sid = explicitSessionId?.trim() || decodedSid.trim() || null;
      return { ipKey, sessionId: sid };
    }
  }
  return { ipKey: rawKey, sessionId: explicitSessionId?.trim() || null };
}

/** 将来源地址键与登录会话 ID 组合为不含 `.` 与 `:` 的幂等复合限速键（落库仅存会话单向 SHA-256 摘要）。 */
export function encodeStepUpThrottleKey(addressKey: string, sessionId?: string): string {
  const { ipKey, sessionId: resolvedSid } = decodeStepUpThrottleKey(addressKey, sessionId);
  if (!resolvedSid) return ipKey;
  const ipPart = Buffer.from(ipKey, 'utf8').toString('base64url');
  const sidPart = Buffer.from(resolvedSid, 'utf8').toString('base64url');
  return `${STEP_UP_COMPOSITE_PREFIX}${ipPart}|${sidPart}`;
}

interface ThrottleRow {
  bucket: string;
  failures: number;
  locked_until: number;
  last_failure: number;
  updated_at: number;
}

export interface PersistentLoginThrottle {
  /** 登录接口当前来源还需等待的毫秒数（0 表示可尝试）；保留既有本地失败叠加强全局退避语义。 */
  waitMs(addressKey: string): number;
  /** 全局登录退避剩余毫秒数。 */
  globalWaitMs(): number;
  /** 记录一次登录（密码或 2FA）失败。 */
  failed(addressKey: string): void;
  /** 登录成功：清除该来源与全局失败计数。 */
  succeeded(addressKey: string): void;
  /** access-url 应急登录成功：清除全部锁定桶。 */
  clearAll(): void;
  /** 高危二次校验当前来源/会话/全局等待毫秒数。 */
  stepUpWaitMs(addressKey: string, sessionId?: string): number;
  /** 记录一次高危二次校验失败（同时计入来源地址桶、会话摘要桶与全局退避桶）。 */
  stepUpFailed(addressKey: string, sessionId?: string): void;
  /** 高危二次校验成功：清除该来源与会话二次校验失败计数。 */
  stepUpSucceeded(addressKey: string, sessionId?: string): void;
  /** 当前锁定概览（脱敏，不含原 IP 列表）。 */
  summary(): { lockedBuckets: number; totalTracked: number };
}

export function createPersistentLoginThrottle(
  db: DatabaseSync,
  options: {
    now?: () => number;
    addressLimits?: ThrottleLimits;
    globalLimits?: ThrottleLimits;
  } = {},
): PersistentLoginThrottle {
  const now = options.now ?? Date.now;
  const addressLimits = options.addressLimits ?? ADDRESS_LOGIN_LIMITS;
  const globalLimits = options.globalLimits ?? GLOBAL_LOGIN_LIMITS;

  db.exec(`
    CREATE TABLE IF NOT EXISTS login_throttle (
      bucket TEXT PRIMARY KEY,
      failures INTEGER NOT NULL,
      locked_until INTEGER NOT NULL,
      last_failure INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_login_throttle_updated ON login_throttle(updated_at ASC);
  `);

  const selectOne = db.prepare('SELECT bucket, failures, locked_until, last_failure, updated_at FROM login_throttle WHERE bucket = ?');
  const upsertOne = db.prepare(`
    INSERT INTO login_throttle (bucket, failures, locked_until, last_failure, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(bucket) DO UPDATE SET
      failures = excluded.failures,
      locked_until = excluded.locked_until,
      last_failure = excluded.last_failure,
      updated_at = excluded.updated_at
  `);
  const deleteOne = db.prepare('DELETE FROM login_throttle WHERE bucket = ?');
  const deleteAll = db.prepare('DELETE FROM login_throttle');
  const countAll = db.prepare('SELECT COUNT(*) AS cnt FROM login_throttle');
  const deleteStale = db.prepare('DELETE FROM login_throttle WHERE bucket NOT IN (?, ?) AND locked_until <= ? AND last_failure < ?');
  const deleteOldestUnlocked = db.prepare(`
    DELETE FROM login_throttle WHERE bucket IN (
      SELECT bucket FROM login_throttle
      WHERE bucket NOT IN (?, ?) AND locked_until <= ?
      ORDER BY updated_at ASC
      LIMIT ?
    )
  `);
  const countLocked = db.prepare('SELECT COUNT(*) AS cnt FROM login_throttle WHERE locked_until > ?');

  function readBucket(bucket: string): ThrottleRow | null {
    const row = selectOne.get(bucket);
    if (!row) return null;
    return {
      bucket: String(row.bucket),
      failures: Number(row.failures),
      locked_until: Number(row.locked_until),
      last_failure: Number(row.last_failure),
      updated_at: Number(row.updated_at),
    };
  }

  function readCount(row: Record<string, unknown> | undefined): number {
    return row ? Number(row.cnt ?? 0) : 0;
  }

  function hasRecentFailures(row: ThrottleRow | null, at: number): boolean {
    return row !== null && row.failures > 0 && at - row.last_failure <= FAILURE_MEMORY_MS;
  }

  function rowWaitMs(row: ThrottleRow | null, at: number): number {
    return row ? Math.max(0, row.locked_until - at) : 0;
  }

  function recordBucketFailure(bucket: string, limits: ThrottleLimits, at: number): void {
    const prev = readBucket(bucket);
    const prevFailures = prev && at - prev.last_failure <= FAILURE_MEMORY_MS ? prev.failures : 0;
    const failures = prevFailures + 1;
    let lockedUntil = prev ? prev.locked_until : 0;
    if (failures >= limits.freeFailures) {
      const duration = Math.min(limits.maxLockMs, limits.firstLockMs * 2 ** Math.min(30, failures - limits.freeFailures));
      lockedUntil = Math.max(lockedUntil, at + duration);
    }
    upsertOne.run(bucket, failures, lockedUntil, at, at);
  }

  function pruneIfNeeded(at: number): void {
    const total = readCount(countAll.get());
    if (total <= MAX_BUCKETS) return;
    deleteStale.run(GLOBAL_BUCKET, STEP_UP_GLOBAL_BUCKET, at, at - FAILURE_MEMORY_MS);
    const afterStale = readCount(countAll.get());
    if (afterStale > MAX_BUCKETS) {
      deleteOldestUnlocked.run(GLOBAL_BUCKET, STEP_UP_GLOBAL_BUCKET, at, afterStale - MAX_BUCKETS + 64);
    }
  }

  function withTx<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }

  const ipBucket = (key: string) => `${IP_PREFIX}${key}`;
  const stepUpBucket = (key: string) => `${STEP_UP_PREFIX}${key}`;
  const stepUpSessionBucket = (sid: string) =>
    `${STEP_UP_SID_PREFIX}${createHash('sha256').update(`stepup-session:${sid}`).digest('hex').slice(0, 32)}`;

  return {
    waitMs(addressKey: string): number {
      const at = now();
      const local = readBucket(ipBucket(addressKey));
      if (!hasRecentFailures(local, at)) return 0;
      const global = readBucket(GLOBAL_BUCKET);
      return Math.max(rowWaitMs(local, at), rowWaitMs(global, at));
    },

    globalWaitMs(): number {
      const at = now();
      return rowWaitMs(readBucket(GLOBAL_BUCKET), at);
    },

    failed(addressKey: string): void {
      const at = now();
      withTx(() => {
        recordBucketFailure(ipBucket(addressKey), addressLimits, at);
        recordBucketFailure(GLOBAL_BUCKET, globalLimits, at);
        pruneIfNeeded(at);
      });
    },

    succeeded(addressKey: string): void {
      withTx(() => {
        deleteOne.run(ipBucket(addressKey));
        deleteOne.run(GLOBAL_BUCKET);
      });
    },

    clearAll(): void {
      withTx(() => {
        deleteAll.run();
      });
    },

    stepUpWaitMs(addressKey: string, sessionId?: string): number {
      const at = now();
      const { ipKey, sessionId: sid } = decodeStepUpThrottleKey(addressKey, sessionId);
      const ipWait = rowWaitMs(readBucket(stepUpBucket(ipKey)), at);
      const sidWait = sid ? rowWaitMs(readBucket(stepUpSessionBucket(sid)), at) : 0;
      const globalWait = rowWaitMs(readBucket(STEP_UP_GLOBAL_BUCKET), at);
      return Math.max(ipWait, sidWait, globalWait);
    },

    stepUpFailed(addressKey: string, sessionId?: string): void {
      const at = now();
      const { ipKey, sessionId: sid } = decodeStepUpThrottleKey(addressKey, sessionId);
      withTx(() => {
        recordBucketFailure(stepUpBucket(ipKey), addressLimits, at);
        if (sid) recordBucketFailure(stepUpSessionBucket(sid), addressLimits, at);
        recordBucketFailure(STEP_UP_GLOBAL_BUCKET, globalLimits, at);
        pruneIfNeeded(at);
      });
    },

    stepUpSucceeded(addressKey: string, sessionId?: string): void {
      const { ipKey, sessionId: sid } = decodeStepUpThrottleKey(addressKey, sessionId);
      withTx(() => {
        deleteOne.run(stepUpBucket(ipKey));
        if (sid) deleteOne.run(stepUpSessionBucket(sid));
        deleteOne.run(STEP_UP_GLOBAL_BUCKET);
      });
    },

    summary(): { lockedBuckets: number; totalTracked: number } {
      const at = now();
      const lockedBuckets = readCount(countLocked.get(at));
      const totalTracked = readCount(countAll.get());
      return { lockedBuckets, totalTracked };
    },
  };
}
