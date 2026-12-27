// Read-only disaster-recovery backup & restore drill status monitor (docs/backup.md, R3 #258).
// Reads only sanitized JSON from the root-owned read-only handoff directory (@APP_DIR@/backup-status/status.json
// and optional schedule.json). Never writes any backup status file, never reads backup archives or credentials,
// and never triggers backup or restore operations.
import { createHash } from 'node:crypto';
import { constants, realpathSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BACKUP_STATUS_DIR_NAME = 'backup-status';
export const BACKUP_STATUS_FILE_NAME = 'status.json';
export const BACKUP_SCHEDULE_FILE_NAME = 'schedule.json';
export const BACKUP_STATUS_ENV = 'TP_BACKUP_STATUS_FILE';
export const BACKUP_LOCAL_STALE_HOURS_ENV = 'TP_BACKUP_LOCAL_STALE_HOURS';
export const BACKUP_REMOTE_STALE_HOURS_ENV = 'TP_BACKUP_REMOTE_STALE_HOURS';
export const BACKUP_DRILL_STALE_DAYS_ENV = 'TP_BACKUP_DRILL_STALE_DAYS';

export const MAX_BACKUP_STATUS_BYTES = 16 * 1024;
/** Daily backup runs at 03:15 (+30m jitter); 36h absorbs jitter without missing a skipped day. */
export const DEFAULT_LOCAL_STALE_MS = 36 * 3_600_000;
export const DEFAULT_REMOTE_STALE_MS = 36 * 3_600_000;
/** Monthly restore drill cadence with 5-day grace (docs/backup.md #258). */
export const DEFAULT_DRILL_STALE_MS = 35 * 86_400_000;

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const BACKUP_ID_RE = /^tp-backup-[0-9]{8}T[0-9]{6}Z$/;
const VERSION_RE = /^[A-Za-z0-9._-]{1,32}$/;
const REASON_RE = /^[a-z0-9_-]{1,48}$/;
const MIN_EPOCH_MS = Date.UTC(2020, 0, 1);
const MAX_EPOCH_MS = Date.UTC(2100, 0, 1);

export type BackupStageHealthState = 'ok' | 'warn' | 'error' | 'unknown' | 'disabled';

export type BackupReadErrorCode =
  | 'symlink_or_non_regular'
  | 'insecure_owner'
  | 'insecure_mode'
  | 'multiple_links'
  | 'too_large'
  | 'nul_bytes'
  | 'invalid_json'
  | 'invalid_schema'
  | 'read_error';

export interface BackupLocalStatus {
  lastAttemptAt: string;
  lastAttemptAtMs: number;
  lastSuccessAt: string | null;
  lastSuccessAtMs: number | null;
  firstSuccessAt: string | null;
  firstSuccessAtMs: number | null;
  ok: boolean;
  exitCode: number | null;
  version: string | null;
  backupId: string | null;
  lastSuccessBackupId: string | null;
  entryCount: number | null;
  reason: string | null;
}

export interface BackupRemoteStatus {
  enabled: boolean;
  mode: 'off' | 'rclone' | 'rsync';
  lastAttemptAt: string | null;
  lastAttemptAtMs: number | null;
  lastSuccessAt: string | null;
  lastSuccessAtMs: number | null;
  ok: boolean | null;
  exitCode: number | null;
  version: string | null;
  backupId: string | null;
  lastSuccessBackupId: string | null;
  reason: string | null;
}

export interface BackupDrillStatus {
  mode: 'dry-run' | 'drill';
  lastAttemptAt: string;
  lastAttemptAtMs: number;
  lastSuccessAt: string | null;
  lastSuccessAtMs: number | null;
  ok: boolean;
  exitCode: number | null;
  version: string | null;
  backupId: string | null;
  lastSuccessBackupId: string | null;
  sqliteCount: number | null;
  reason: string | null;
}

export interface BackupStatusDocument {
  schemaVersion: 1;
  updatedAt: string;
  updatedAtMs: number;
  local: BackupLocalStatus | null;
  remote: BackupRemoteStatus | null;
  drill: BackupDrillStatus | null;
}

export interface BackupScheduleDocument {
  schemaVersion: 1;
  enabled: boolean;
  enabledAt: string | null;
  enabledAtMs: number | null;
  disabledAt: string | null;
  disabledAtMs: number | null;
}

export type BackupFileReadResult<T> =
  | { state: 'ok'; data: T }
  | { state: 'missing' }
  | { state: 'error'; errorCode: BackupReadErrorCode; fingerprint?: string };

export interface BackupIncidentReport {
  key: 'backup:status' | 'backup:local' | 'backup:remote' | 'backup:drill';
  title: string;
  subject: string;
  problem: string | null;
  forget?: boolean;
  eventId?: string;
  recoveryKey?: string;
  recoveryDetail?: string;
}

export interface BackupHealthView {
  state: BackupStageHealthState;
  checkedAt: number;
  statusFileState: 'ok' | 'missing' | 'error';
  scheduleEnabled: boolean | null;
  updatedAt: string | null;
  summary: string;
  local: {
    state: BackupStageHealthState;
    ok: boolean | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    backupId: string | null;
    lastSuccessBackupId: string | null;
    version: string | null;
    exitCode: number | null;
    reason: string | null;
    detail: string;
  };
  remote: {
    state: BackupStageHealthState;
    enabled: boolean;
    mode: 'off' | 'rclone' | 'rsync';
    ok: boolean | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    backupId: string | null;
    lastSuccessBackupId: string | null;
    exitCode: number | null;
    reason: string | null;
    detail: string;
  };
  drill: {
    state: BackupStageHealthState;
    mode: 'dry-run' | 'drill' | null;
    ok: boolean | null;
    lastAttemptAt: string | null;
    lastSuccessAt: string | null;
    backupId: string | null;
    lastSuccessBackupId: string | null;
    version: string | null;
    sqliteCount: number | null;
    exitCode: number | null;
    reason: string | null;
    detail: string;
  };
}

export interface BackupHealthThresholds {
  localStaleAfterMs: number;
  remoteStaleAfterMs: number;
  drillStaleAfterMs: number;
}

export interface BackupHealthOptions {
  statusFile: string;
  /** Optional schedule.json path; defaults to sibling schedule.json beside statusFile. Set null to disable reading it. */
  scheduleFile?: string | null;
  /** Enforce POSIX uid === 0 on status directory and files (default true on POSIX production paths). */
  requireRootOwner?: boolean;
  /** Treat a missing status file as an error even without schedule.json (for explicit monitoring or tests). */
  expectEnabled?: boolean;
  localStaleAfterMs?: number;
  remoteStaleAfterMs?: number;
  drillStaleAfterMs?: number;
  now?: () => number;
}

export interface BackupHealthEvaluation {
  view: BackupHealthView;
  reports: BackupIncidentReport[];
}

const LOCAL_REASON_TEXT: Readonly<Record<string, string>> = {
  config_invalid: '备份配置或目录权限校验未通过',
  scan_failed: '源目录扫描或安全校验未通过',
  snapshot_failed: 'SQLite 在线快照或文件流读取失败',
  empty_backup: '未发现可备份的配置或数据库文件',
  pack_failed: '归档打包或校验清单生成失败',
  publish_failed: '归档原子发布或目录同步失败',
  rotate_failed: '本地保留轮换失败',
  stamp_taken: '指定备份时间戳已存在',
  local_backup_failed: '本地备份执行失败',
};

const REMOTE_REASON_TEXT: Readonly<Record<string, string>> = {
  remote_config_invalid: '异地同步目标或凭据权限校验未通过',
  remote_tool_missing: '缺少 rclone 或 rsync 命令',
  remote_sync_failed: '异地同步传输失败或超时',
};

const DRILL_REASON_TEXT: Readonly<Record<string, string>> = {
  verify_failed: '归档校验和、结构安全或 SQLite 完整性核验未通过',
  drill_target_invalid: '隔离演练目标目录无效、非空或与生产目录重叠',
  drill_materialize_failed: '隔离恢复落盘或复验未通过',
  drill_failed: '恢复演练未通过',
};

const READ_ERROR_TEXT: Readonly<Record<BackupReadErrorCode, string>> = {
  symlink_or_non_regular: '路径为符号链接或非普通文件',
  insecure_owner: '文件或目录属主不是 root',
  insecure_mode: '文件或目录权限过宽（组或其他人可写）',
  multiple_links: '文件包含多个硬链接',
  too_large: '文件大小超过 16 KiB 上限',
  nul_bytes: '文件包含非法 NUL 字节',
  invalid_json: 'JSON 语法损坏',
  invalid_schema: '状态字段缺失或格式非法',
  read_error: '文件读取失败',
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseIsoTimestamp(value: unknown): { iso: string; ms: number } | null {
  if (typeof value !== 'string' || !ISO_UTC_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < MIN_EPOCH_MS || ms > MAX_EPOCH_MS) return null;
  return { iso: value, ms };
}

function parseOptionalIso(value: unknown): { ok: true; iso: string | null; ms: number | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, iso: null, ms: null };
  const parsed = parseIsoTimestamp(value);
  return parsed ? { ok: true, iso: parsed.iso, ms: parsed.ms } : { ok: false };
}

function parseOptionalMatch(value: unknown, pattern: RegExp): { ok: true; value: string | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'string' || !pattern.test(value)) return { ok: false };
  return { ok: true, value };
}

function parseOptionalInt(value: unknown, min: number, max: number): { ok: true; value: number | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return { ok: false };
  return { ok: true, value };
}

export function stableBackupEventId(stage: 'status' | 'local' | 'remote' | 'drill', anchor: string): string {
  const hash = createHash('sha256').update(`backup:${stage}:${anchor}`).digest('hex').slice(0, 8);
  return `bk-${stage}-${hash}`;
}

export function formatBackupAge(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${Math.max(1, Math.round(safe / 1000))} 秒`;
  if (safe < 3_600_000) return `${Math.round(safe / 60_000)} 分钟`;
  if (safe < 48 * 3_600_000) return `${(safe / 3_600_000).toFixed(1).replace(/\.0$/, '')} 小时`;
  return `${(safe / 86_400_000).toFixed(1).replace(/\.0$/, '')} 天`;
}

export function resolveBackupThresholds(
  overrides: Partial<BackupHealthThresholds> = {},
  env: NodeJS.ProcessEnv = process.env,
): BackupHealthThresholds {
  const parseEnvInt = (raw: string | undefined, min: number, max: number): number | null => {
    if (!raw || !/^[1-9][0-9]*$/.test(raw.trim())) return null;
    const n = Number(raw.trim());
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };
  const envLocalHours = parseEnvInt(env[BACKUP_LOCAL_STALE_HOURS_ENV], 1, 720);
  const envRemoteHours = parseEnvInt(env[BACKUP_REMOTE_STALE_HOURS_ENV], 1, 720);
  const envDrillDays = parseEnvInt(env[BACKUP_DRILL_STALE_DAYS_ENV], 1, 365);

  const boundedMs = (val: number | undefined, fallback: number): number =>
    typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;

  return {
    localStaleAfterMs: boundedMs(overrides.localStaleAfterMs, envLocalHours ? envLocalHours * 3_600_000 : DEFAULT_LOCAL_STALE_MS),
    remoteStaleAfterMs: boundedMs(overrides.remoteStaleAfterMs, envRemoteHours ? envRemoteHours * 3_600_000 : DEFAULT_REMOTE_STALE_MS),
    drillStaleAfterMs: boundedMs(overrides.drillStaleAfterMs, envDrillDays ? envDrillDays * 86_400_000 : DEFAULT_DRILL_STALE_MS),
  };
}

/**
 * Resolves the default status file path:
 * 1. Explicit TP_BACKUP_STATUS_FILE environment variable (absolute path without control chars).
 * 2. Production release layout `<APP_DIR>/releases/<pkg>` -> `<APP_DIR>/backup-status/status.json`.
 * 3. Returns null in development checkouts / unit tests without explicit configuration.
 */
export function defaultBackupStatusFile(
  root = fileURLToPath(new URL('../..', import.meta.url)),
  env: NodeJS.ProcessEnv = process.env,
): { path: string; requireRootOwner: boolean } | null {
  const envPath = env[BACKUP_STATUS_ENV]?.trim();
  if (envPath) {
    if (!isAbsolute(envPath) || /[\u0000-\u001f\u007f]/.test(envPath)) return null;
    return {
      path: envPath,
      requireRootOwner: process.platform !== 'win32' && env.TP_TEST_MODE !== '1',
    };
  }
  try {
    const real = realpathSync(root);
    if (basename(dirname(real)) === 'releases') {
      return {
        path: join(dirname(dirname(real)), BACKUP_STATUS_DIR_NAME, BACKUP_STATUS_FILE_NAME),
        requireRootOwner: process.platform !== 'win32',
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function parseBackupStatus(raw: unknown): BackupStatusDocument | null {
  if (!isPlainObject(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  const updated = parseIsoTimestamp(raw.updatedAt);
  if (!updated) return null;

  let local: BackupLocalStatus | null = null;
  if (raw.local !== null && raw.local !== undefined) {
    if (!isPlainObject(raw.local) || typeof raw.local.ok !== 'boolean') return null;
    const attempt = parseIsoTimestamp(raw.local.lastAttemptAt);
    const success = parseOptionalIso(raw.local.lastSuccessAt);
    const first = parseOptionalIso(raw.local.firstSuccessAt);
    const exitCode = parseOptionalInt(raw.local.exitCode, 0, 255);
    const version = parseOptionalMatch(raw.local.version, VERSION_RE);
    const backupId = parseOptionalMatch(raw.local.backupId, BACKUP_ID_RE);
    const lastSuccessBackupId = parseOptionalMatch(raw.local.lastSuccessBackupId, BACKUP_ID_RE);
    const entryCount = parseOptionalInt(raw.local.entryCount, 0, 100_000);
    const reason = parseOptionalMatch(raw.local.reason, REASON_RE);
    if (!attempt || !success.ok || !first.ok || !exitCode.ok || !version.ok || !backupId.ok || !lastSuccessBackupId.ok || !entryCount.ok || !reason.ok) {
      return null;
    }
    if (raw.local.ok && success.iso === null) return null;
    local = {
      lastAttemptAt: attempt.iso,
      lastAttemptAtMs: attempt.ms,
      lastSuccessAt: success.iso,
      lastSuccessAtMs: success.ms,
      firstSuccessAt: first.iso ?? success.iso,
      firstSuccessAtMs: first.ms ?? success.ms,
      ok: raw.local.ok,
      exitCode: exitCode.value,
      version: version.value,
      backupId: backupId.value,
      lastSuccessBackupId: lastSuccessBackupId.value ?? (raw.local.ok ? backupId.value : null),
      entryCount: entryCount.value,
      reason: raw.local.ok ? null : reason.value,
    };
  }

  let remote: BackupRemoteStatus | null = null;
  if (raw.remote !== null && raw.remote !== undefined) {
    if (!isPlainObject(raw.remote) || typeof raw.remote.enabled !== 'boolean') return null;
    const mode = raw.remote.mode;
    if (mode !== 'off' && mode !== 'rclone' && mode !== 'rsync') return null;
    const okVal = raw.remote.ok;
    if (okVal !== null && okVal !== undefined && typeof okVal !== 'boolean') return null;
    const attempt = parseOptionalIso(raw.remote.lastAttemptAt);
    const success = parseOptionalIso(raw.remote.lastSuccessAt);
    const exitCode = parseOptionalInt(raw.remote.exitCode, 0, 255);
    const version = parseOptionalMatch(raw.remote.version, VERSION_RE);
    const backupId = parseOptionalMatch(raw.remote.backupId, BACKUP_ID_RE);
    const lastSuccessBackupId = parseOptionalMatch(raw.remote.lastSuccessBackupId, BACKUP_ID_RE);
    const reason = parseOptionalMatch(raw.remote.reason, REASON_RE);
    if (!attempt.ok || !success.ok || !exitCode.ok || !version.ok || !backupId.ok || !lastSuccessBackupId.ok || !reason.ok) {
      return null;
    }
    if (raw.remote.enabled && okVal === true && success.iso === null) return null;
    remote = {
      enabled: raw.remote.enabled,
      mode,
      lastAttemptAt: attempt.iso,
      lastAttemptAtMs: attempt.ms,
      lastSuccessAt: success.iso,
      lastSuccessAtMs: success.ms,
      ok: raw.remote.enabled ? (typeof okVal === 'boolean' ? okVal : null) : null,
      exitCode: raw.remote.enabled ? exitCode.value : null,
      version: version.value,
      backupId: backupId.value,
      lastSuccessBackupId: lastSuccessBackupId.value ?? (raw.remote.enabled && okVal === true ? backupId.value : null),
      reason: raw.remote.enabled && okVal === false ? reason.value : null,
    };
  }

  let drill: BackupDrillStatus | null = null;
  if (raw.drill !== null && raw.drill !== undefined) {
    if (!isPlainObject(raw.drill) || typeof raw.drill.ok !== 'boolean') return null;
    const mode = raw.drill.mode;
    if (mode !== 'dry-run' && mode !== 'drill') return null;
    const attempt = parseIsoTimestamp(raw.drill.lastAttemptAt);
    const success = parseOptionalIso(raw.drill.lastSuccessAt);
    const exitCode = parseOptionalInt(raw.drill.exitCode, 0, 255);
    const version = parseOptionalMatch(raw.drill.version, VERSION_RE);
    const backupId = parseOptionalMatch(raw.drill.backupId, BACKUP_ID_RE);
    const lastSuccessBackupId = parseOptionalMatch(raw.drill.lastSuccessBackupId, BACKUP_ID_RE);
    const sqliteCount = parseOptionalInt(raw.drill.sqliteCount, 0, 100_000);
    const reason = parseOptionalMatch(raw.drill.reason, REASON_RE);
    if (!attempt || !success.ok || !exitCode.ok || !version.ok || !backupId.ok || !lastSuccessBackupId.ok || !sqliteCount.ok || !reason.ok) {
      return null;
    }
    if (raw.drill.ok && success.iso === null) return null;
    drill = {
      mode,
      lastAttemptAt: attempt.iso,
      lastAttemptAtMs: attempt.ms,
      lastSuccessAt: success.iso,
      lastSuccessAtMs: success.ms,
      ok: raw.drill.ok,
      exitCode: exitCode.value,
      version: version.value,
      backupId: backupId.value,
      lastSuccessBackupId: lastSuccessBackupId.value ?? (raw.drill.ok ? backupId.value : null),
      sqliteCount: sqliteCount.value,
      reason: raw.drill.ok ? null : reason.value,
    };
  }

  return {
    schemaVersion: 1,
    updatedAt: updated.iso,
    updatedAtMs: updated.ms,
    local,
    remote,
    drill,
  };
}

export function parseBackupSchedule(raw: unknown): BackupScheduleDocument | null {
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || typeof raw.enabled !== 'boolean') return null;
  const enabledAt = parseOptionalIso(raw.enabledAt);
  const disabledAt = parseOptionalIso(raw.disabledAt);
  if (!enabledAt.ok || !disabledAt.ok) return null;
  if (raw.enabled && enabledAt.iso === null) return null;
  return {
    schemaVersion: 1,
    enabled: raw.enabled,
    enabledAt: enabledAt.iso,
    enabledAtMs: enabledAt.ms,
    disabledAt: disabledAt.iso,
    disabledAtMs: disabledAt.ms,
  };
}

function hashStatFingerprint(
  scope: 'parent' | 'file',
  st: { dev: bigint; ino: bigint; mode: bigint; nlink: bigint; uid: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): string {
  const raw = `${scope}:${st.dev}:${st.ino}:${st.mode}:${st.nlink}:${st.uid}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  return createHash('sha256').update(raw).digest('hex').slice(0, 8);
}

async function readBoundedJson<T>(
  filePath: string,
  parser: (raw: unknown) => T | null,
  requireRootOwner: boolean,
): Promise<BackupFileReadResult<T>> {
  const isPosix = process.platform !== 'win32';
  const parentDir = dirname(filePath);
  try {
    const parentStat = await lstat(parentDir, { bigint: true });
    const parentFp = hashStatFingerprint('parent', parentStat);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      return { state: 'error', errorCode: 'symlink_or_non_regular', fingerprint: parentFp };
    }
    if (isPosix) {
      if (requireRootOwner && parentStat.uid !== 0n) return { state: 'error', errorCode: 'insecure_owner', fingerprint: parentFp };
      if ((parentStat.mode & 0o022n) !== 0n) return { state: 'error', errorCode: 'insecure_mode', fingerprint: parentFp };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'error', errorCode: 'read_error' };
  }

  let lstatFp: string | undefined;
  try {
    const targetLstat = await lstat(filePath, { bigint: true });
    lstatFp = hashStatFingerprint('file', targetLstat);
    if (targetLstat.isSymbolicLink() || !targetLstat.isFile()) {
      return { state: 'error', errorCode: 'symlink_or_non_regular', fingerprint: lstatFp };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'error', errorCode: 'read_error' };
  }

  let flags = constants.O_RDONLY;
  if (typeof constants.O_NOFOLLOW === 'number') flags |= constants.O_NOFOLLOW;
  if (typeof constants.O_NONBLOCK === 'number') flags |= constants.O_NONBLOCK;

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, flags);
    const st = await handle.stat({ bigint: true });
    const fileFp = hashStatFingerprint('file', st);
    if (!st.isFile()) return { state: 'error', errorCode: 'symlink_or_non_regular', fingerprint: fileFp };
    if (isPosix) {
      if (st.nlink !== 1n) return { state: 'error', errorCode: 'multiple_links', fingerprint: fileFp };
      if (requireRootOwner && st.uid !== 0n) return { state: 'error', errorCode: 'insecure_owner', fingerprint: fileFp };
      if ((st.mode & 0o022n) !== 0n) return { state: 'error', errorCode: 'insecure_mode', fingerprint: fileFp };
    }
    if (st.size > BigInt(MAX_BACKUP_STATUS_BYTES)) return { state: 'error', errorCode: 'too_large', fingerprint: fileFp };

    const buf = Buffer.allocUnsafe(MAX_BACKUP_STATUS_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_BACKUP_STATUS_BYTES) return { state: 'error', errorCode: 'too_large', fingerprint: fileFp };
    }
    const payload = buf.subarray(0, total);
    if (payload.includes(0)) return { state: 'error', errorCode: 'nul_bytes', fingerprint: fileFp };

    let parsed: unknown;
    try {
      parsed = JSON.parse(payload.toString('utf8'));
    } catch {
      return { state: 'error', errorCode: 'invalid_json', fingerprint: fileFp };
    }
    const validated = parser(parsed);
    if (!validated) return { state: 'error', errorCode: 'invalid_schema', fingerprint: fileFp };
    return { state: 'ok', data: validated };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { state: 'missing' };
    if (code === 'ELOOP') return { state: 'error', errorCode: 'symlink_or_non_regular', ...(lstatFp ? { fingerprint: lstatFp } : {}) };
    return { state: 'error', errorCode: 'read_error', ...(lstatFp ? { fingerprint: lstatFp } : {}) };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function readBackupStatusFile(
  filePath: string,
  { requireRootOwner = process.platform !== 'win32' }: { requireRootOwner?: boolean } = {},
): Promise<BackupFileReadResult<BackupStatusDocument>> {
  return readBoundedJson(filePath, parseBackupStatus, requireRootOwner);
}

export async function readBackupScheduleFile(
  filePath: string,
  { requireRootOwner = process.platform !== 'win32' }: { requireRootOwner?: boolean } = {},
): Promise<BackupFileReadResult<BackupScheduleDocument>> {
  return readBoundedJson(filePath, parseBackupSchedule, requireRootOwner);
}

function localReasonText(code: string | null): string {
  return (code && LOCAL_REASON_TEXT[code]) || '本地备份执行失败';
}

function remoteReasonText(code: string | null): string {
  return (code && REMOTE_REASON_TEXT[code]) || '异地同步执行失败';
}

function drillReasonText(code: string | null): string {
  return (code && DRILL_REASON_TEXT[code]) || '恢复演练未通过';
}

function emptyView(checkedAt: number, state: BackupStageHealthState, statusFileState: 'ok' | 'missing' | 'error', scheduleEnabled: boolean | null, summary: string): BackupHealthView {
  return {
    state,
    checkedAt,
    statusFileState,
    scheduleEnabled,
    updatedAt: null,
    summary,
    local: {
      state: state === 'disabled' ? 'disabled' : 'unknown',
      ok: null, lastAttemptAt: null, lastSuccessAt: null, backupId: null, lastSuccessBackupId: null,
      version: null, exitCode: null, reason: null,
      detail: state === 'disabled' ? '未启用' : '尚无记录',
    },
    remote: {
      state: 'disabled', enabled: false, mode: 'off', ok: null,
      lastAttemptAt: null, lastSuccessAt: null, backupId: null, lastSuccessBackupId: null,
      exitCode: null, reason: null, detail: '未启用',
    },
    drill: {
      state: state === 'disabled' ? 'disabled' : 'unknown',
      mode: null, ok: null, lastAttemptAt: null, lastSuccessAt: null, backupId: null,
      lastSuccessBackupId: null, version: null, sqliteCount: null, exitCode: null, reason: null,
      detail: state === 'disabled' ? '未启用' : '尚无演练记录',
    },
  };
}

export function evaluateBackupHealth(input: {
  status: BackupFileReadResult<BackupStatusDocument>;
  schedule: BackupFileReadResult<BackupScheduleDocument>;
  now: number;
  thresholds: BackupHealthThresholds;
  /** Whether a schedule.json file is watched alongside status.json (true in production; false only when explicitly disabled via scheduleFile: null). */
  hasScheduleFile?: boolean;
  expectEnabled?: boolean;
  everSeenStatus?: boolean;
  lastKnownUpdatedAt?: string | null;
  /** Optional in-process salt resolver for re-occurring status/schedule errors whose stat fingerprint collided after recovery. */
  statusErrorSalt?: (baseAnchor: string) => string | null;
}): BackupHealthEvaluation & { statusErrorBase?: string | null } {
  const {
    status,
    schedule,
    now,
    thresholds,
    hasScheduleFile = true,
    expectEnabled = false,
    everSeenStatus = false,
    lastKnownUpdatedAt = null,
    statusErrorSalt,
  } = input;
  const localHours = Math.round(thresholds.localStaleAfterMs / 3_600_000);
  const remoteHours = Math.round(thresholds.remoteStaleAfterMs / 3_600_000);
  const drillDays = Math.round(thresholds.drillStaleAfterMs / 86_400_000);
  const withSalt = (baseAnchor: string): { anchor: string; base: string } => {
    const salt = statusErrorSalt?.(baseAnchor);
    return { anchor: salt ? `${baseAnchor}:${salt}` : baseAnchor, base: baseAnchor };
  };

  // 1. Schedule marker read error (corrupt / symlink / bad mode) -> fail closed
  if (schedule.state === 'error') {
    const errText = READ_ERROR_TEXT[schedule.errorCode];
    const problem = `备份调度标记校验失败（${errText}），请检查 backup-status 状态目录权限与文件完整性`;
    const { anchor, base } = withSalt(`schedule:${schedule.errorCode}:${schedule.fingerprint ?? 'none'}`);
    return {
      view: emptyView(now, 'error', status.state, null, `状态异常：调度标记校验失败（${errText}）`),
      reports: [{
        key: 'backup:status',
        title: '备份状态异常',
        subject: '备份状态交接目录',
        problem,
        eventId: stableBackupEventId('status', anchor),
      }],
      statusErrorBase: base,
    };
  }

  // 2. Explicitly disabled via install.sh --disable-backup
  if (schedule.state === 'ok' && !schedule.data.enabled) {
    return {
      view: emptyView(now, 'disabled', status.state, false, '自动备份已停用'),
      reports: [],
      statusErrorBase: null,
    };
  }

  const scheduleEnabled = schedule.state === 'ok' ? schedule.data.enabled : null;
  const enabledAtMs = schedule.state === 'ok' ? schedule.data.enabledAtMs : null;
  const enabledAtIso = schedule.state === 'ok' ? schedule.data.enabledAt : null;
  // Scheduled cadence staleness (36h/35d) & missing-status checks apply only when backup timer is enabled,
  // expectEnabled is set, or scheduleFile tracking is explicitly disabled (offline test mode).
  // A host that never ran --enable-backup (schedule.json missing) and only ran a one-off manual backup.sh
  // still surfaces explicit failures, but never false-alarms on periodic 36h/35d staleness.
  const scheduled = schedule.state === 'ok' ? schedule.data.enabled : (expectEnabled || !hasScheduleFile);

  // 3. Status file missing
  if (status.state === 'missing') {
    if (!scheduled) {
      return {
        view: emptyView(now, 'disabled', 'missing', null, '未启用自动备份'),
        reports: [],
        statusErrorBase: null,
      };
    }
    const seenStatusSinceEnable = everSeenStatus && (
      enabledAtMs === null
      || lastKnownUpdatedAt === null
      || Date.parse(lastKnownUpdatedAt) >= enabledAtMs
    );
    if (schedule.state === 'ok' && schedule.data.enabled && enabledAtMs !== null && !seenStatusSinceEnable) {
      const waitMs = Math.max(0, now - enabledAtMs);
      if (waitMs <= thresholds.localStaleAfterMs) {
        return {
          view: emptyView(now, 'unknown', 'missing', true, `已启用自动备份，等待首次运行（已启用 ${formatBackupAge(waitMs)}）`),
          reports: [{
            key: 'backup:status',
            title: '备份状态异常',
            subject: '备份脱敏状态文件',
            problem: null,
            recoveryKey: 'pending',
            recoveryDetail: '已切换为等待首次运行状态',
          }],
          statusErrorBase: null,
        };
      }
      const problem = `已启用自动备份超过 ${localHours} 小时（已等待 ${formatBackupAge(waitMs)}）仍未生成脱敏状态文件；请检查 trading-platform-backup.timer 与 journalctl -u trading-platform-backup.service`;
      const { anchor, base } = withSalt(`missing:${enabledAtIso ?? 'enabled'}`);
      return {
        view: emptyView(now, 'error', 'missing', true, `状态缺失：启用后已等待 ${formatBackupAge(waitMs)} 仍无状态文件`),
        reports: [{
          key: 'backup:status',
          title: '备份状态异常',
          subject: '备份脱敏状态文件',
          problem,
          eventId: stableBackupEventId('status', anchor),
        }],
        statusErrorBase: base,
      };
    }
    const problem = '脱敏状态文件缺失，无法核验最近本地备份与演练状态；请检查 trading-platform-backup.service 与 backup-status 状态目录';
    const { anchor, base } = withSalt(`missing:${lastKnownUpdatedAt ?? 'expected'}`);
    return {
      view: emptyView(now, 'error', 'missing', scheduleEnabled, '状态缺失：脱敏状态文件不存在'),
      reports: [{
        key: 'backup:status',
        title: '备份状态异常',
        subject: '备份脱敏状态文件',
        problem,
        eventId: stableBackupEventId('status', anchor),
      }],
      statusErrorBase: base,
    };
  }

  // 4. Status file corrupt / symlink / bad mode / oversized / schema error
  if (status.state === 'error') {
    const errText = READ_ERROR_TEXT[status.errorCode];
    const problem = `脱敏状态文件不可用（${errText}），无法确认最近备份状态；请检查 backup-status 目录权限并重跑一次备份或演练`;
    const { anchor, base } = withSalt(`corrupt:${status.errorCode}:${status.fingerprint ?? 'none'}`);
    return {
      view: emptyView(now, 'error', 'error', scheduleEnabled, `状态损坏：${errText}`),
      reports: [{
        key: 'backup:status',
        title: '备份状态异常',
        subject: '备份脱敏状态文件',
        problem,
        eventId: stableBackupEventId('status', anchor),
      }],
      statusErrorBase: base,
    };
  }

  // 5. Status file is valid: evaluate local, remote, and drill stages independently
  const doc = status.data;
  const reports: BackupIncidentReport[] = [{
    key: 'backup:status',
    title: '备份状态异常',
    subject: '备份脱敏状态文件',
    problem: null,
    recoveryKey: doc.updatedAt,
    recoveryDetail: `状态文件已恢复可读（更新时间 ${doc.updatedAt}）`,
  }];

  const stageAnchor = (lastSuccessAt: string | null, lastSuccessAtMs: number | null): string => {
    const base = lastSuccessAt ?? 'never';
    if (enabledAtMs !== null && enabledAtIso !== null && (lastSuccessAtMs === null || lastSuccessAtMs < enabledAtMs)) {
      return `${base}:en:${enabledAtIso}`;
    }
    return base;
  };

  // ---- Stage A: Local backup ----
  let localState: BackupStageHealthState = 'unknown';
  let localDetail = '尚无本地备份记录';
  const local = doc.local;
  if (!local) {
    const waitBaseMs = enabledAtMs;
    const overdue = scheduled && (waitBaseMs !== null
      ? Math.max(0, now - waitBaseMs) > thresholds.localStaleAfterMs
      : expectEnabled);
    if (overdue) {
      localState = 'error';
      localDetail = `尚无本地备份记录（已超过 ${localHours} 小时阈值）`;
      reports.push({
        key: 'backup:local',
        title: '本地备份异常',
        subject: '本地全量备份',
        problem: `尚无本地备份记录（超过 ${localHours} 小时阈值）；请检查 trading-platform-backup.timer 并手工触发一次备份验证`,
        eventId: stableBackupEventId('local', `missing:${enabledAtIso ?? 'never'}`),
      });
    } else {
      localState = 'unknown';
      localDetail = '等待首次本地备份';
      reports.push({
        key: 'backup:local',
        title: '本地备份异常',
        subject: '本地全量备份',
        problem: null,
        forget: true,
      });
    }
  } else if (!local.ok) {
    const preEnableFailure = scheduled && enabledAtMs !== null && local.lastAttemptAtMs < enabledAtMs;
    const waitSinceEnableMs = enabledAtMs !== null ? Math.max(0, now - enabledAtMs) : Infinity;
    if (preEnableFailure && waitSinceEnableMs <= thresholds.localStaleAfterMs) {
      localState = 'unknown';
      localDetail = `等待启用后首轮运行（已启用 ${formatBackupAge(waitSinceEnableMs)}；启用前存在旧失败记录）`;
      reports.push({
        key: 'backup:local',
        title: '本地备份异常',
        subject: '本地全量备份',
        problem: null,
        forget: true,
      });
    } else {
      localState = 'error';
      const why = localReasonText(local.reason);
      const lastSuccessInfo = local.lastSuccessAt && local.lastSuccessAtMs !== null
        ? `最近成功于 ${local.lastSuccessAt}（距今 ${formatBackupAge(now - local.lastSuccessAtMs)}，归档 ${local.lastSuccessBackupId ?? '未知'}）`
        : '尚无成功记录';
      localDetail = preEnableFailure
        ? `启用后已等待 ${formatBackupAge(waitSinceEnableMs)}（超过 ${localHours} 小时）仍未完成新备份；启用前最近失败（${why}，退出码 ${local.exitCode ?? 1}）；${lastSuccessInfo}`
        : `最近失败（${why}，退出码 ${local.exitCode ?? 1}）；${lastSuccessInfo}`;
      const failurePrefix = preEnableFailure
        ? `重新启用自动备份已超过 ${localHours} 小时（已等待 ${formatBackupAge(waitSinceEnableMs)}）仍未执行新备份，且启用前最近一次执行失败`
        : '最近一次执行失败';
      reports.push({
        key: 'backup:local',
        title: '本地备份异常',
        subject: '本地全量备份',
        problem: `${failurePrefix}（${why}，退出码 ${local.exitCode ?? 1}${local.version ? `，版本 ${local.version}` : ''}）；${lastSuccessInfo}；已有历史归档未被删除，请查看 journalctl -u trading-platform-backup.service`,
        eventId: stableBackupEventId('local', stageAnchor(local.lastSuccessAt, local.lastSuccessAtMs)),
      });
    }
  } else {
    const realAgeMs = local.lastSuccessAtMs !== null ? Math.max(0, now - local.lastSuccessAtMs) : Infinity;
    const staleBaseMs = local.lastSuccessAtMs !== null
      ? (enabledAtMs !== null ? Math.max(local.lastSuccessAtMs, enabledAtMs) : local.lastSuccessAtMs)
      : null;
    const staleAgeMs = staleBaseMs !== null ? Math.max(0, now - staleBaseMs) : Infinity;
    const awaitingPostEnableRun = scheduled && enabledAtMs !== null && local.lastSuccessAtMs !== null && local.lastSuccessAtMs < enabledAtMs;
    if (scheduled && staleAgeMs > thresholds.localStaleAfterMs) {
      localState = 'error';
      localDetail = `已超期（最近成功于 ${local.lastSuccessAt}，距今 ${formatBackupAge(realAgeMs)}，超过 ${localHours} 小时）`;
      reports.push({
        key: 'backup:local',
        title: '本地备份异常',
        subject: '本地全量备份',
        problem: `本地备份已超期（最近成功于 ${local.lastSuccessAt}，距今 ${formatBackupAge(realAgeMs)}，超过 ${localHours} 小时阈值；归档 ${local.lastSuccessBackupId ?? local.backupId ?? '未知'}）；请检查 trading-platform-backup.timer 是否正常运行`,
        eventId: stableBackupEventId('local', stageAnchor(local.lastSuccessAt, local.lastSuccessAtMs)),
      });
    } else {
      localState = 'ok';
      localDetail = !scheduled
        ? `手工备份（最近成功在 ${formatBackupAge(realAgeMs)}前，归档 ${local.backupId ?? local.lastSuccessBackupId ?? '未知'}，未启用定时备份）`
        : awaitingPostEnableRun
          ? `正常（等待启用后首轮运行；历史最近成功在 ${formatBackupAge(realAgeMs)}前，归档 ${local.backupId ?? local.lastSuccessBackupId ?? '未知'}）`
          : `正常（最近成功在 ${formatBackupAge(realAgeMs)}前，归档 ${local.backupId ?? local.lastSuccessBackupId ?? '未知'}）`;
      if (awaitingPostEnableRun) {
        reports.push({
          key: 'backup:local',
          title: '本地备份异常',
          subject: '本地全量备份',
          problem: null,
          forget: true,
        });
      } else {
        reports.push({
          key: 'backup:local',
          title: '本地备份异常',
          subject: '本地全量备份',
          problem: null,
          recoveryKey: local.lastSuccessAt ?? doc.updatedAt,
          recoveryDetail: `本地全量备份已成功（归档 ${local.backupId ?? local.lastSuccessBackupId ?? '未知'}${local.version ? `，版本 ${local.version}` : ''}，时间 ${local.lastSuccessAt}）`,
        });
      }
    }
  }

  // ---- Stage B: Remote sync ----
  let remoteState: BackupStageHealthState = 'disabled';
  let remoteDetail = '未启用';
  const remote = doc.remote;
  const localReassurance = localState === 'ok' && (local?.lastSuccessBackupId || local?.backupId)
    ? `本地备份已成功保留（归档 ${local.lastSuccessBackupId ?? local.backupId}），仅异地同步异常`
    : local?.lastSuccessBackupId
      ? `最近本地归档 ${local.lastSuccessBackupId} 仍在本地保留（本地备份当前亦需关注）`
      : '本地备份状态另见本地备份项';

  if (!remote || !remote.enabled || remote.mode === 'off') {
    remoteState = 'disabled';
    remoteDetail = '未启用';
    reports.push({
      key: 'backup:remote',
      title: '异地备份同步异常',
      subject: '异地备份同步',
      problem: null,
      forget: true,
    });
  } else if (remote.ok === false) {
    const preEnableFailure = scheduled && enabledAtMs !== null && (remote.lastAttemptAtMs === null || remote.lastAttemptAtMs < enabledAtMs);
    const waitSinceEnableMs = enabledAtMs !== null ? Math.max(0, now - enabledAtMs) : Infinity;
    if (preEnableFailure && waitSinceEnableMs <= thresholds.remoteStaleAfterMs) {
      remoteState = 'unknown';
      remoteDetail = `${remote.mode} 等待启用后首轮同步（已启用 ${formatBackupAge(waitSinceEnableMs)}；启用前存在旧失败记录）`;
      reports.push({
        key: 'backup:remote',
        title: '异地备份同步异常',
        subject: `异地同步（${remote.mode}）`,
        problem: null,
        forget: true,
      });
    } else {
      remoteState = 'warn';
      const why = remoteReasonText(remote.reason);
      const lastSuccessInfo = remote.lastSuccessAt && remote.lastSuccessAtMs !== null
        ? `最近异地成功于 ${remote.lastSuccessAt}（距今 ${formatBackupAge(now - remote.lastSuccessAtMs)}）`
        : '尚无异地成功记录';
      remoteDetail = preEnableFailure
        ? `${remote.mode} 启用后已等待 ${formatBackupAge(waitSinceEnableMs)}（超过 ${remoteHours} 小时）仍未完成新同步；启用前失败（${why}，退出码 ${remote.exitCode ?? 3}）；${localReassurance}`
        : `${remote.mode} 同步失败（${why}，退出码 ${remote.exitCode ?? 3}）；${localReassurance}`;
      const failurePrefix = preEnableFailure
        ? `重新启用自动备份已超过 ${remoteHours} 小时（已等待 ${formatBackupAge(waitSinceEnableMs)}）仍未完成新异地同步，且启用前最近一次同步失败`
        : '最近一次异地同步失败';
      reports.push({
        key: 'backup:remote',
        title: '异地备份同步异常',
        subject: `异地同步（${remote.mode}）`,
        problem: `${failurePrefix}（${why}，退出码 ${remote.exitCode ?? 3}${remote.backupId ? `，待同步归档 ${remote.backupId}` : ''}）；${localReassurance}；${lastSuccessInfo}；请检查网络放行配置与 journalctl -u trading-platform-backup.service`,
        eventId: stableBackupEventId('remote', stageAnchor(remote.lastSuccessAt, remote.lastSuccessAtMs)),
      });
    }
  } else if (remote.ok === true) {
    const realAgeMs = remote.lastSuccessAtMs !== null ? Math.max(0, now - remote.lastSuccessAtMs) : Infinity;
    const staleBaseMs = remote.lastSuccessAtMs !== null
      ? (enabledAtMs !== null ? Math.max(remote.lastSuccessAtMs, enabledAtMs) : remote.lastSuccessAtMs)
      : null;
    const staleAgeMs = staleBaseMs !== null ? Math.max(0, now - staleBaseMs) : Infinity;
    const awaitingPostEnableSync = scheduled && enabledAtMs !== null && remote.lastSuccessAtMs !== null && remote.lastSuccessAtMs < enabledAtMs;
    if (scheduled && staleAgeMs > thresholds.remoteStaleAfterMs) {
      remoteState = 'warn';
      remoteDetail = `${remote.mode} 同步已超期（距今 ${formatBackupAge(realAgeMs)}，超过 ${remoteHours} 小时）`;
      reports.push({
        key: 'backup:remote',
        title: '异地备份同步异常',
        subject: `异地同步（${remote.mode}）`,
        problem: `异地同步已超期（最近成功于 ${remote.lastSuccessAt}，距今 ${formatBackupAge(realAgeMs)}，超过 ${remoteHours} 小时阈值）；${localReassurance}；请检查异地同步配置与网络状态`,
        eventId: stableBackupEventId('remote', stageAnchor(remote.lastSuccessAt, remote.lastSuccessAtMs)),
      });
    } else {
      remoteState = 'ok';
      remoteDetail = awaitingPostEnableSync
        ? `${remote.mode} 正常（等待启用后首轮同步；历史最近同步在 ${formatBackupAge(realAgeMs)}前）`
        : `${remote.mode} 正常（最近同步在 ${formatBackupAge(realAgeMs)}前）`;
      if (awaitingPostEnableSync) {
        reports.push({
          key: 'backup:remote',
          title: '异地备份同步异常',
          subject: `异地同步（${remote.mode}）`,
          problem: null,
          forget: true,
        });
      } else {
        reports.push({
          key: 'backup:remote',
          title: '异地备份同步异常',
          subject: `异地同步（${remote.mode}）`,
          problem: null,
          recoveryKey: remote.lastSuccessAt ?? doc.updatedAt,
          recoveryDetail: `异地同步（${remote.mode}）已恢复成功（归档 ${remote.backupId ?? remote.lastSuccessBackupId ?? '未知'}，时间 ${remote.lastSuccessAt}）`,
        });
      }
    }
  } else {
    remoteState = 'unknown';
    remoteDetail = `${remote.mode} 已启用，等待首次同步`;
  }

  // ---- Stage C: Restore drill ----
  let drillState: BackupStageHealthState = 'unknown';
  let drillDetail = '尚未执行过恢复演练';
  const drill = doc.drill;
  if (!drill) {
    const baselineMs = enabledAtMs !== null
      ? (local?.firstSuccessAtMs !== null && local?.firstSuccessAtMs !== undefined ? Math.max(local.firstSuccessAtMs, enabledAtMs) : enabledAtMs)
      : (local?.firstSuccessAtMs ?? null);
    if (scheduled && baselineMs !== null && Math.max(0, now - baselineMs) > thresholds.drillStaleAfterMs) {
      const waitMs = Math.max(0, now - baselineMs);
      drillState = 'warn';
      drillDetail = `已超期（已运行 ${formatBackupAge(waitMs)}，超过 ${drillDays} 天未演练）`;
      reports.push({
        key: 'backup:drill',
        title: '灾备演练异常',
        subject: '备份恢复演练',
        problem: `灾备演练已超期（距启用或首次成功备份已 ${formatBackupAge(waitMs)}，超过 ${drillDays} 天阈值，尚无演练通过记录）；不会自动执行恢复，请人工执行 restore.sh --dry-run 或 --drill 核验最新归档`,
        eventId: stableBackupEventId('drill', stageAnchor(null, null)),
      });
    } else {
      drillState = 'unknown';
      drillDetail = '尚未执行演练（建议定期执行 restore.sh --dry-run / --drill）';
      reports.push({
        key: 'backup:drill',
        title: '灾备演练异常',
        subject: '备份恢复演练',
        problem: null,
        forget: true,
      });
    }
  } else if (!drill.ok) {
    const preEnableFailure = scheduled && enabledAtMs !== null && drill.lastAttemptAtMs < enabledAtMs;
    const waitSinceEnableMs = enabledAtMs !== null ? Math.max(0, now - enabledAtMs) : Infinity;
    if (preEnableFailure && waitSinceEnableMs <= thresholds.drillStaleAfterMs) {
      drillState = 'unknown';
      drillDetail = `等待启用后首轮演练（已启用 ${formatBackupAge(waitSinceEnableMs)}；启用前存在旧失败记录）`;
      reports.push({
        key: 'backup:drill',
        title: '灾备演练异常',
        subject: `备份恢复演练（${drill.mode}）`,
        problem: null,
        forget: true,
      });
    } else {
      drillState = 'warn';
      const why = drillReasonText(drill.reason);
      const lastSuccessInfo = drill.lastSuccessAt && drill.lastSuccessAtMs !== null
        ? `最近通过于 ${drill.lastSuccessAt}（距今 ${formatBackupAge(now - drill.lastSuccessAtMs)}）`
        : '尚无演练通过记录';
      drillDetail = preEnableFailure
        ? `启用后已等待 ${formatBackupAge(waitSinceEnableMs)}（超过 ${drillDays} 天）仍未完成新演练；启用前演练（${drill.mode}）失败（${why}）；${lastSuccessInfo}`
        : `最近演练（${drill.mode}）失败（${why}）；${lastSuccessInfo}`;
      const failurePrefix = preEnableFailure
        ? `重新启用自动备份已超过 ${drillDays} 天（已等待 ${formatBackupAge(waitSinceEnableMs)}）仍未通过新演练，且启用前最近一次演练校验未通过`
        : '最近一次演练校验未通过';
      reports.push({
        key: 'backup:drill',
        title: '灾备演练异常',
        subject: `备份恢复演练（${drill.mode}）`,
        problem: `${failurePrefix}（${why}，退出码 ${drill.exitCode ?? 1}${drill.backupId ? `，归档 ${drill.backupId}` : ''}）；${lastSuccessInfo}；未改动任何生产目录且不会自动执行恢复，请人工核查归档后重新演练`,
        eventId: stableBackupEventId('drill', stageAnchor(drill.lastSuccessAt, drill.lastSuccessAtMs)),
      });
    }
  } else {
    const realAgeMs = drill.lastSuccessAtMs !== null ? Math.max(0, now - drill.lastSuccessAtMs) : Infinity;
    const staleBaseMs = drill.lastSuccessAtMs !== null
      ? (enabledAtMs !== null ? Math.max(drill.lastSuccessAtMs, enabledAtMs) : drill.lastSuccessAtMs)
      : null;
    const staleAgeMs = staleBaseMs !== null ? Math.max(0, now - staleBaseMs) : Infinity;
    const awaitingPostEnableDrill = scheduled && enabledAtMs !== null && drill.lastSuccessAtMs !== null && drill.lastSuccessAtMs < enabledAtMs;
    if (scheduled && staleAgeMs > thresholds.drillStaleAfterMs) {
      drillState = 'warn';
      drillDetail = `演练已超期（最近通过于 ${drill.lastSuccessAt}，距今 ${formatBackupAge(realAgeMs)}，超过 ${drillDays} 天）`;
      reports.push({
        key: 'backup:drill',
        title: '灾备演练异常',
        subject: `备份恢复演练（${drill.mode}）`,
        problem: `灾备演练已超期（最近通过于 ${drill.lastSuccessAt}，距今 ${formatBackupAge(realAgeMs)}，超过 ${drillDays} 天阈值；归档 ${drill.lastSuccessBackupId ?? drill.backupId ?? '未知'}）；不会自动执行恢复，请人工执行 restore.sh --dry-run 或 --drill 核验最新归档`,
        eventId: stableBackupEventId('drill', stageAnchor(drill.lastSuccessAt, drill.lastSuccessAtMs)),
      });
    } else {
      drillState = 'ok';
      drillDetail = awaitingPostEnableDrill
        ? `已通过（${drill.mode}，等待启用后首轮演练；历史演练在 ${formatBackupAge(realAgeMs)}前，归档 ${drill.backupId ?? drill.lastSuccessBackupId ?? '未知'}）`
        : `已通过（${drill.mode}，${formatBackupAge(realAgeMs)}前，归档 ${drill.backupId ?? drill.lastSuccessBackupId ?? '未知'}）`;
      if (awaitingPostEnableDrill) {
        reports.push({
          key: 'backup:drill',
          title: '灾备演练异常',
          subject: `备份恢复演练（${drill.mode}）`,
          problem: null,
          forget: true,
        });
      } else {
        reports.push({
          key: 'backup:drill',
          title: '灾备演练异常',
          subject: `备份恢复演练（${drill.mode}）`,
          problem: null,
          recoveryKey: drill.lastSuccessAt ?? doc.updatedAt,
          recoveryDetail: `灾备演练（${drill.mode}）已通过（归档 ${drill.backupId ?? drill.lastSuccessBackupId ?? '未知'}${typeof drill.sqliteCount === 'number' ? `，已验 ${drill.sqliteCount} 个 SQLite 库` : ''}，时间 ${drill.lastSuccessAt}）`,
        });
      }
    }
  }

  // ---- Overall state aggregation ----
  let overall: BackupStageHealthState;
  if (localState === 'error') overall = 'error';
  else if (remoteState === 'warn' || drillState === 'warn') overall = 'warn';
  else if (localState === 'ok') overall = 'ok';
  else overall = 'unknown';

  const summaryParts = [`本地：${localDetail}`];
  if (remoteState !== 'disabled') summaryParts.push(`异地：${remoteDetail}`);
  summaryParts.push(`演练：${drillDetail}`);

  const view: BackupHealthView = {
    state: overall,
    checkedAt: now,
    statusFileState: 'ok',
    scheduleEnabled,
    updatedAt: doc.updatedAt,
    summary: summaryParts.join('；'),
    local: {
      state: localState,
      ok: local?.ok ?? null,
      lastAttemptAt: local?.lastAttemptAt ?? null,
      lastSuccessAt: local?.lastSuccessAt ?? null,
      backupId: local?.backupId ?? null,
      lastSuccessBackupId: local?.lastSuccessBackupId ?? null,
      version: local?.version ?? null,
      exitCode: local?.exitCode ?? null,
      reason: local?.reason ?? null,
      detail: localDetail,
    },
    remote: {
      state: remoteState,
      enabled: remote?.enabled ?? false,
      mode: remote?.mode ?? 'off',
      ok: remote?.ok ?? null,
      lastAttemptAt: remote?.lastAttemptAt ?? null,
      lastSuccessAt: remote?.lastSuccessAt ?? null,
      backupId: remote?.backupId ?? null,
      lastSuccessBackupId: remote?.lastSuccessBackupId ?? null,
      exitCode: remote?.exitCode ?? null,
      reason: remote?.reason ?? null,
      detail: remoteDetail,
    },
    drill: {
      state: drillState,
      mode: drill?.mode ?? null,
      ok: drill?.ok ?? null,
      lastAttemptAt: drill?.lastAttemptAt ?? null,
      lastSuccessAt: drill?.lastSuccessAt ?? null,
      backupId: drill?.backupId ?? null,
      lastSuccessBackupId: drill?.lastSuccessBackupId ?? null,
      version: drill?.version ?? null,
      sqliteCount: drill?.sqliteCount ?? null,
      exitCode: drill?.exitCode ?? null,
      reason: drill?.reason ?? null,
      detail: drillDetail,
    },
  };

  return { view, reports, statusErrorBase: null };
}

export function createBackupHealthMonitor(options: BackupHealthOptions) {
  const now = options.now ?? Date.now;
  const requireRootOwner = options.requireRootOwner ?? (process.platform !== 'win32');
  const scheduleFile = options.scheduleFile === undefined
    ? join(dirname(options.statusFile), BACKUP_SCHEDULE_FILE_NAME)
    : options.scheduleFile;
  const hasScheduleFile = scheduleFile !== null;
  const thresholds = resolveBackupThresholds({
    ...(options.localStaleAfterMs !== undefined ? { localStaleAfterMs: options.localStaleAfterMs } : {}),
    ...(options.remoteStaleAfterMs !== undefined ? { remoteStaleAfterMs: options.remoteStaleAfterMs } : {}),
    ...(options.drillStaleAfterMs !== undefined ? { drillStaleAfterMs: options.drillStaleAfterMs } : {}),
  });

  let everSeenStatus = false;
  let lastKnownUpdatedAt: string | null = null;
  let lastView: BackupHealthView | null = null;
  let activeStatusErrorBase: string | null = null;
  const recoveredStatusErrors = new Map<string, number>();

  const rememberRecoveredError = (base: string): void => {
    const next = (recoveredStatusErrors.get(base) ?? 0) + 1;
    recoveredStatusErrors.delete(base);
    recoveredStatusErrors.set(base, next);
    if (recoveredStatusErrors.size > 256) {
      const oldest = recoveredStatusErrors.keys().next().value;
      if (oldest !== undefined) recoveredStatusErrors.delete(oldest);
    }
  };

  async function check(): Promise<BackupHealthEvaluation> {
    const at = now();
    let status: BackupFileReadResult<BackupStatusDocument>;
    let schedule: BackupFileReadResult<BackupScheduleDocument>;
    try {
      [status, schedule] = await Promise.all([
        readBackupStatusFile(options.statusFile, { requireRootOwner }),
        scheduleFile
          ? readBackupScheduleFile(scheduleFile, { requireRootOwner })
          : Promise.resolve<BackupFileReadResult<BackupScheduleDocument>>({ state: 'missing' }),
      ]);
    } catch {
      status = { state: 'error', errorCode: 'read_error' };
      schedule = { state: 'missing' };
    }
    if (schedule.state === 'ok' && !schedule.data.enabled) {
      everSeenStatus = false;
      lastKnownUpdatedAt = null;
      if (activeStatusErrorBase !== null) {
        rememberRecoveredError(activeStatusErrorBase);
        activeStatusErrorBase = null;
      }
    } else if (status.state === 'ok') {
      everSeenStatus = true;
      lastKnownUpdatedAt = status.data.updatedAt;
    }
    const evaluated = evaluateBackupHealth({
      status,
      schedule,
      now: at,
      thresholds,
      hasScheduleFile,
      expectEnabled: options.expectEnabled,
      everSeenStatus,
      lastKnownUpdatedAt,
      statusErrorSalt: base => {
        const count = recoveredStatusErrors.get(base) ?? 0;
        return count > 0 ? `r${count}` : null;
      },
    });
    if (evaluated.view.state === 'disabled') {
      everSeenStatus = false;
      lastKnownUpdatedAt = null;
    }
    if (evaluated.statusErrorBase) {
      if (activeStatusErrorBase !== null && activeStatusErrorBase !== evaluated.statusErrorBase) {
        rememberRecoveredError(activeStatusErrorBase);
      }
      activeStatusErrorBase = evaluated.statusErrorBase;
    } else if (activeStatusErrorBase !== null) {
      rememberRecoveredError(activeStatusErrorBase);
      activeStatusErrorBase = null;
    }
    lastView = evaluated.view;
    return { view: evaluated.view, reports: evaluated.reports };
  }

  return {
    check,
    view: (): BackupHealthView | null => lastView,
  };
}

export type BackupHealthMonitor = ReturnType<typeof createBackupHealthMonitor>;
