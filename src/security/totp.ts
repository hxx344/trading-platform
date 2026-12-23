// RFC 6238 TOTP 两步验证与一次性恢复码（docs/security-audit.md）：
// - 零外部依赖，纯 node:crypto（HMAC-SHA1，30 秒步长，±1 步容差，单调时间步防同码重放）；
// - 8 个一次性恢复码以 scrypt 哈希存储，消费即持久化核销；
// - 独立 0o600 文件 <dataDir>/totp.json，严格遵守 L207：每次读写/校验前核对磁盘身份、权限与符号链接，外部删档立即失效。
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { ContractError } from '../contracts.ts';
import { TOTP_FILE, type TotpSetupPayload, type TotpStatusView } from './types.ts';

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const TOTP_ISSUER = 'TradingPlatform';
export const TOTP_DEFAULT_ACCOUNT = 'operator';
export const RECOVERY_CODE_COUNT = 8;

const MAX_TOTP_FILE_BYTES = 16 * 1024;
const PENDING_SETUP_TTL_MS = 10 * 60_000;
const MAX_PENDING_SETUPS = 16;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Map<string, number>([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Recovery code scrypt params: bounded memory (16 MiB), strong offline resistance.
const RECOVERY_N = 16_384;
const RECOVERY_R = 8;
const RECOVERY_P = 1;
const RECOVERY_KEY_BYTES = 32;
const RECOVERY_SALT_BYTES = 16;
const RECOVERY_MAX_MEM = 32 * 2 ** 20;
const RECOVERY_HASH_RE = /^scrypt:(\d{1,8}):(\d{1,2}):(\d{1,2}):([A-Za-z0-9_-]{22,88}):([A-Za-z0-9_-]{43})$/;

export type TotpAlgorithm = 'sha1' | 'sha256' | 'sha512';

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!;
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!;
  }
  return out;
}

export function decodeBase32(raw: string): Buffer {
  const clean = raw.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/, '');
  if (!clean.length) throw new Error('Base32 密钥不能为空');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_LOOKUP.get(ch);
    if (idx === undefined) throw new Error('Base32 密钥包含无效字符');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 生成 160-bit 随机 Base32 TOTP 密钥（RFC 4226 / RFC 6238 推荐长度）。 */
export function generateTotpSecret(byteLength = 20): string {
  return encodeBase32(randomBytes(byteLength));
}

/** RFC 4226 HOTP 核心计算。 */
export function generateHotp(
  secret: Buffer,
  counter: bigint,
  digits = TOTP_DIGITS,
  algorithm: TotpAlgorithm = 'sha1',
): string {
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
    throw new Error('OTP 位数须为 6–8 位');
  }
  if (counter < 0n) throw new Error('OTP 计数器不能为负');
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter, 0);
  const digest = createHmac(algorithm, secret).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const codeInt = ((digest[offset]! & 0x7f) << 24)
    | ((digest[offset + 1]! & 0xff) << 16)
    | ((digest[offset + 2]! & 0xff) << 8)
    | (digest[offset + 3]! & 0xff);
  return String(codeInt % (10 ** digits)).padStart(digits, '0');
}

/** RFC 6238 TOTP 计算（默认 HMAC-SHA1，30s 步长，6 位）。 */
export function generateTotp(
  secret: Buffer | string,
  timestampMs: number,
  options: { periodSec?: number; digits?: number; algorithm?: TotpAlgorithm } = {},
): string {
  const periodSec = options.periodSec ?? TOTP_PERIOD_SEC;
  const digits = options.digits ?? TOTP_DIGITS;
  const algorithm = options.algorithm ?? 'sha1';
  const key = typeof secret === 'string' ? decodeBase32(secret) : secret;
  const step = BigInt(Math.floor(timestampMs / 1000 / periodSec));
  return generateHotp(key, step, digits, algorithm);
}

export function buildOtpauthUri({
  secretBase32,
  issuer = TOTP_ISSUER,
  accountName = TOTP_DEFAULT_ACCOUNT,
  periodSec = TOTP_PERIOD_SEC,
  digits = TOTP_DIGITS,
}: {
  secretBase32: string;
  issuer?: string;
  accountName?: string;
  periodSec?: number;
  digits?: number;
}): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret: secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(digits),
    period: String(periodSec),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function normalizeTotpInput(raw: string): string {
  return raw.replace(/[\s-]+/g, '');
}

function normalizeRecoveryInput(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export interface TotpCodeCheckResult {
  ok: boolean;
  matchedStep: number | null;
  replayed: boolean;
}

/** 恒定时间窗口校验 TOTP（默认 ±1 步），并按单调时间步拒绝同码或旧步重放。 */
export function verifyTotpWindow(
  secretBase32: string,
  code: string,
  timestampMs: number,
  options: { window?: number; periodSec?: number; digits?: number; lastAcceptedStep?: number | null } = {},
): TotpCodeCheckResult {
  const clean = normalizeTotpInput(code);
  const digits = options.digits ?? TOTP_DIGITS;
  if (!new RegExp(`^\\d{${digits}}$`).test(clean)) {
    return { ok: false, matchedStep: null, replayed: false };
  }
  const periodSec = options.periodSec ?? TOTP_PERIOD_SEC;
  const window = options.window ?? TOTP_WINDOW;
  const currentStep = Math.floor(timestampMs / 1000 / periodSec);
  const key = decodeBase32(secretBase32);
  const givenBuf = Buffer.from(clean, 'utf8');
  let matchedStep: number | null = null;
  for (let delta = -window; delta <= window; delta++) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const expected = generateHotp(key, BigInt(step), digits, 'sha1');
    if (timingSafeEqual(givenBuf, Buffer.from(expected, 'utf8')) && matchedStep === null) {
      matchedStep = step;
    }
  }
  if (matchedStep === null) return { ok: false, matchedStep: null, replayed: false };
  if (options.lastAcceptedStep !== undefined && options.lastAcceptedStep !== null && matchedStep <= options.lastAcceptedStep) {
    return { ok: false, matchedStep, replayed: true };
  }
  return { ok: true, matchedStep, replayed: false };
}

function deriveRecoveryKey(normalized: string, salt: Buffer, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(normalized, salt, RECOVERY_KEY_BYTES, { N: n, r, p, maxmem: RECOVERY_MAX_MEM }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function generateOneRecoveryCode(): string {
  // Rejection-sampled unbiased random index in [0, 32).
  const bytes = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += RECOVERY_ALPHABET[bytes[i]! & 31]!;
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

async function hashRecoveryCode(code: string): Promise<string> {
  const normalized = normalizeRecoveryInput(code);
  const salt = randomBytes(RECOVERY_SALT_BYTES);
  const key = await deriveRecoveryKey(normalized, salt, RECOVERY_N, RECOVERY_R, RECOVERY_P);
  return `scrypt:${RECOVERY_N}:${RECOVERY_R}:${RECOVERY_P}:${salt.toString('base64url')}:${key.toString('base64url')}`;
}

async function verifyRecoveryHash(input: string, storedHash: string): Promise<boolean> {
  const match = RECOVERY_HASH_RE.exec(storedHash);
  if (!match) return false;
  const n = Number(match[1]);
  const r = Number(match[2]);
  const p = Number(match[3]);
  if (n < 2 ** 12 || n > 2 ** 17 || (n & (n - 1)) !== 0 || r < 1 || r > 16 || p < 1 || p > 4 || 128 * n * r > RECOVERY_MAX_MEM / 2) {
    return false;
  }
  const salt = Buffer.from(match[4]!, 'base64url');
  const expected = Buffer.from(match[5]!, 'base64url');
  if (expected.length !== RECOVERY_KEY_BYTES) return false;
  const derived = await deriveRecoveryKey(normalizeRecoveryInput(input), salt, n, r, p);
  return timingSafeEqual(derived, expected);
}

interface StoredRecoveryEntry {
  id: string;
  hash: string;
  usedAt: number | null;
}

interface StoredTotpConfig {
  version: 1;
  enabled: boolean;
  secretBase32: string;
  issuer: string;
  accountName: string;
  createdAt: number;
  enabledAt: number;
  lastAcceptedStep: number | null;
  recoveryCodes: StoredRecoveryEntry[];
}

interface PendingSetup {
  sessionId: string;
  secretBase32: string;
  issuer: string;
  accountName: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

function parseStoredTotp(raw: unknown): StoredTotpConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('totp.json 不是有效的 JSON 对象');
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) throw new Error('totp.json 版本不受支持');
  if (typeof obj.enabled !== 'boolean') throw new Error('totp.json enabled 字段无效');
  if (typeof obj.secretBase32 !== 'string' || obj.secretBase32.length < 16 || obj.secretBase32.length > 128) {
    throw new Error('totp.json 密钥格式无效');
  }
  // Verify Base32 decodability without exposing the secret in any error.
  try {
    const decoded = decodeBase32(obj.secretBase32);
    if (decoded.length < 10) throw new Error('密钥过短');
  } catch {
    throw new Error('totp.json 密钥解码失败');
  }
  if (typeof obj.issuer !== 'string' || !obj.issuer.trim() || obj.issuer.length > 64) {
    throw new Error('totp.json issuer 无效');
  }
  if (typeof obj.accountName !== 'string' || !obj.accountName.trim() || obj.accountName.length > 64) {
    throw new Error('totp.json accountName 无效');
  }
  if (!Number.isSafeInteger(obj.createdAt) || !Number.isSafeInteger(obj.enabledAt)) {
    throw new Error('totp.json 时间戳无效');
  }
  if (obj.lastAcceptedStep !== null && (!Number.isSafeInteger(obj.lastAcceptedStep) || (obj.lastAcceptedStep as number) < 0)) {
    throw new Error('totp.json 防重放步长记录无效');
  }
  if (!Array.isArray(obj.recoveryCodes) || obj.recoveryCodes.length > 16) {
    throw new Error('totp.json 恢复码列表无效');
  }
  const codes: StoredRecoveryEntry[] = [];
  const seenIds = new Set<string>();
  for (const item of obj.recoveryCodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('totp.json 恢复码条目无效');
    const row = item as Record<string, unknown>;
    if (typeof row.id !== 'string' || !/^[0-9a-f]{8}$/.test(row.id) || seenIds.has(row.id)) {
      throw new Error('totp.json 恢复码编号无效');
    }
    if (typeof row.hash !== 'string' || !RECOVERY_HASH_RE.test(row.hash)) {
      throw new Error('totp.json 恢复码哈希格式无效');
    }
    if (row.usedAt !== null && !Number.isSafeInteger(row.usedAt)) {
      throw new Error('totp.json 恢复码使用时间无效');
    }
    seenIds.add(row.id);
    codes.push({ id: row.id, hash: row.hash, usedAt: row.usedAt as number | null });
  }
  return {
    version: 1,
    enabled: obj.enabled,
    secretBase32: obj.secretBase32,
    issuer: obj.issuer,
    accountName: obj.accountName,
    createdAt: obj.createdAt as number,
    enabledAt: obj.enabledAt as number,
    lastAcceptedStep: obj.lastAcceptedStep as number | null,
    recoveryCodes: codes,
  };
}

export interface TotpManagerOptions {
  /** 仅在验证方式即将更改时调用，常规验证码消费不改变授权。 */
  beforeFactorChange?: () => void;
  dir: string;
  now?: () => number;
  issuer?: string;
  accountName?: string;
  log?: (line: string) => void;
}

export interface TotpManager {
  /** 只随验证因子、恢复码集或外部文件变化，正常消费动态码不影响既有会话。 */
  authorizationRevision(): number;
  /** 仅供服务端跨重启核对绑定，正常使用验证码不改变标记。 */
  authorizationEpoch(): string | null;
  status(sessionId?: string): TotpStatusView;
  isEnabled(): boolean;
  loadError(): string | null;
  beginSetup(sessionId: string): TotpSetupPayload;
  confirmSetup(sessionId: string, code: string): Promise<{ enabled: true; enabledAt: number; recoveryCodes: string[] }>;
  verify(code: string): Promise<{ ok: true; method: 'totp' | 'recovery' } | { ok: false; reason: 'disabled' | 'load_error' | 'invalid' | 'replayed' | 'persist_failed' }>;
  disable(): { enabled: false };
  regenerateRecoveryCodes(): Promise<{ recoveryCodes: string[]; remaining: number }>;
}

export function openTotpManager({
  dir,
  beforeFactorChange,
  now = Date.now,
  issuer = TOTP_ISSUER,
  accountName = TOTP_DEFAULT_ACCOUNT,
  log = line => process.stderr.write(`${line}\n`),
}: TotpManagerOptions): TotpManager {
  const filePath = join(dir, TOTP_FILE);
  let stored: StoredTotpConfig | null = null;
  let diskIdentity: string | null = null;
  let revision = 0;
  let loadError: string | null = null;
  const pending = new Map<string, PendingSetup>();

  function clearMemory(): void {
    if (stored !== null) revision++;
    stored = null;
    diskIdentity = null;
  }

  function prunePending(): void {
    const at = now();
    for (const [sid, item] of pending) {
      if (at >= item.expiresAt) pending.delete(sid);
    }
  }

  /** L207：每次读写、校验、开启/关闭前统一核对 totp.json 的磁盘存在性、身份、符号链接与 0600 权限。 */
  function syncFromDisk(): void {
    let lstat;
    try {
      lstat = lstatSync(filePath, { throwIfNoEntry: false, bigint: true });
    } catch {
      clearMemory();
      loadError = '无法核验 totp.json 状态，已停用 2FA 校验并拒绝写回';
      return;
    }
    if (!lstat) {
      if (stored !== null) {
        log('totp.json 已从磁盘删除，2FA 状态已立即失效（L207）');
      }
      clearMemory();
      loadError = null;
      return;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      clearMemory();
      loadError = 'totp.json 为符号链接或非常规文件，已拒绝加载';
      return;
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && Number(lstat.uid) !== process.getuid()) {
        clearMemory();
        loadError = 'totp.json 不属于当前服务用户，已拒绝加载';
        return;
      }
      if ((Number(lstat.mode) & 0o077) !== 0) {
        clearMemory();
        loadError = 'totp.json 权限过宽（须为 0600），已拒绝加载';
        return;
      }
    }
    const id = `${lstat.dev}:${lstat.ino}:${lstat.size}:${lstat.mtimeNs}:${lstat.ctimeNs}`;
    if (stored !== null && diskIdentity === id && loadError === null) return;

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(filePath, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      clearMemory();
      if (code === 'ENOENT') {
        loadError = null;
        return;
      }
      loadError = code === 'ELOOP' ? 'totp.json 为符号链接，已拒绝加载' : `totp.json 无法打开（${code ?? '错误'}）`;
      return;
    }
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.dev !== lstat.dev || stat.ino !== lstat.ino) {
        clearMemory();
        loadError = 'totp.json 在读取期间文件身份变更，已拒绝加载';
        return;
      }
      if (process.platform !== 'win32') {
        if (typeof process.getuid === 'function' && Number(stat.uid) !== process.getuid()) {
          clearMemory();
          loadError = 'totp.json 不属于当前服务用户，已拒绝加载';
          return;
        }
        if ((Number(stat.mode) & 0o077) !== 0) {
          clearMemory();
          loadError = 'totp.json 权限过宽（须为 0600），已拒绝加载';
          return;
        }
      }
      const buf = Buffer.alloc(MAX_TOTP_FILE_BYTES + 1);
      let length = 0;
      for (let read; length < buf.length && (read = readSync(fd, buf, length, buf.length - length, null)) > 0;) {
        length += read;
      }
      if (length > MAX_TOTP_FILE_BYTES) {
        clearMemory();
        loadError = 'totp.json 超过 16 KiB 上限，已拒绝加载';
        return;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(buf.toString('utf8', 0, length));
      } catch {
        clearMemory();
        loadError = 'totp.json 不是有效的 JSON';
        return;
      }
      stored = parseStoredTotp(parsedJson);
      revision++;
      diskIdentity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      loadError = null;
    } catch (error) {
      clearMemory();
      loadError = error instanceof Error ? error.message : 'totp.json 解析失败';
    } finally {
      closeSync(fd);
    }
  }

  function writeAtomic(config: StoredTotpConfig): void {
    const temp = join(dir, `.totp.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
    const payload = `${JSON.stringify(config, null, 2)}\n`;
    const openFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    let fd: number | null = null;
    try {
      fd = openSync(temp, openFlags, 0o600);
      const data = Buffer.from(payload, 'utf8');
      let offset = 0;
      while (offset < data.length) {
        offset += writeSync(fd, data, offset, data.length - offset);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(temp, filePath);
      const stat = lstatSync(filePath, { bigint: true });
      stored = config;
      diskIdentity = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      loadError = null;
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { rmSync(temp, { force: true }); } catch { /* ignore */ }
      throw error;
    }
  }

  async function buildRecoveryEntries(): Promise<{ plain: string[]; entries: StoredRecoveryEntry[] }> {
    const plain: string[] = [];
    const entries: StoredRecoveryEntry[] = [];
    const usedPlain = new Set<string>();
    while (plain.length < RECOVERY_CODE_COUNT) {
      const code = generateOneRecoveryCode();
      if (usedPlain.has(code)) continue;
      usedPlain.add(code);
      plain.push(code);
      entries.push({
        id: randomBytes(4).toString('hex'),
        hash: await hashRecoveryCode(code),
        usedAt: null,
      });
    }
    return { plain, entries };
  }

  let activeMutation = false;
  const mutationWaiters: Array<() => void> = [];
  async function serializeMutation<T>(work: () => Promise<T>): Promise<T> {
    if (activeMutation) {
      await new Promise<void>(resolve => { mutationWaiters.push(resolve); });
    }
    activeMutation = true;
    try {
      return await work();
    } finally {
      const next = mutationWaiters.shift();
      if (next) next();
      else activeMutation = false;
    }
  }

  syncFromDisk();

  return {
    authorizationRevision() {
      syncFromDisk();
      return revision;
    },
    authorizationEpoch() {
      syncFromDisk();
      if (loadError) return null;
      if (!stored?.enabled) return 'disabled';
      return createHash('sha256').update(JSON.stringify([
        stored.enabledAt, stored.secretBase32, stored.recoveryCodes.map(({ id, hash }) => [id, hash]),
      ])).digest('hex');
    },
    status(sessionId?: string): TotpStatusView {
      syncFromDisk();
      prunePending();
      const enabled = Boolean(stored?.enabled && loadError === null);
      const recoveryTotal = stored ? stored.recoveryCodes.length : 0;
      const recoveryRemaining = stored ? stored.recoveryCodes.filter(item => item.usedAt === null).length : 0;
      return {
        enabled,
        loadError,
        enabledAt: enabled && stored ? stored.enabledAt : null,
        recoveryRemaining: enabled ? recoveryRemaining : 0,
        recoveryTotal: enabled ? recoveryTotal : 0,
        hasPendingSetup: Boolean(sessionId && pending.has(sessionId)),
      };
    },

    isEnabled(): boolean {
      syncFromDisk();
      return Boolean(stored?.enabled && loadError === null);
    },

    loadError(): string | null {
      syncFromDisk();
      return loadError;
    },

    beginSetup(sessionId: string): TotpSetupPayload {
      syncFromDisk();
      if (loadError) {
        throw new ContractError(500, 'totp_file_invalid', `现有 totp.json 异常（${loadError}），请先修复或删除后再重新配置`);
      }
      if (stored?.enabled) {
        throw new ContractError(409, 'totp_already_enabled', '两步验证已开启，如需更换密钥请先关闭后再重新绑定');
      }
      prunePending();
      if (pending.size >= MAX_PENDING_SETUPS && !pending.has(sessionId)) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      const at = now();
      const secretBase32 = generateTotpSecret(20);
      const expiresAt = at + PENDING_SETUP_TTL_MS;
      pending.set(sessionId, { sessionId, secretBase32, issuer, accountName, createdAt: at, expiresAt, attempts: 0 });
      return {
        secretBase32,
        otpauthUri: buildOtpauthUri({ secretBase32, issuer, accountName }),
        issuer,
        accountName,
        expiresAt,
      };
    },

    confirmSetup(sessionId: string, code: string) {
      return serializeMutation(async () => {
        syncFromDisk();
        prunePending();
        if (loadError) {
          throw new ContractError(500, 'totp_file_invalid', `现有 totp.json 异常（${loadError}）`);
        }
        if (stored?.enabled) {
          throw new ContractError(409, 'totp_already_enabled', '两步验证已开启');
        }
        const draft = pending.get(sessionId);
        if (!draft || now() >= draft.expiresAt) {
          pending.delete(sessionId);
          throw new ContractError(400, 'totp_setup_expired', '绑定会话已过期，请重新生成 TOTP 密钥');
        }
        const check = verifyTotpWindow(draft.secretBase32, code, now());
        if (!check.ok || check.matchedStep === null) {
          draft.attempts += 1;
          if (draft.attempts >= 5) {
            pending.delete(sessionId);
            throw new ContractError(400, 'totp_setup_expired', '验证码连续错误次数过多，请重新生成 TOTP 密钥');
          }
          throw new ContractError(400, 'totp_invalid_code', '6 位验证码无效，请核对验证器时间后重试');
        }
        const draftSecret = draft.secretBase32;
        const draftIssuer = draft.issuer;
        const draftAccount = draft.accountName;
        const draftCreatedAt = draft.createdAt;
        const { plain, entries } = await buildRecoveryEntries();
        // L207：异步 scrypt 完成后落盘前必须重验磁盘状态与待绑定会话，防止并发或外部写入覆盖。
        syncFromDisk();
        prunePending();
        if (loadError) {
          throw new ContractError(500, 'totp_file_invalid', `现有 totp.json 异常（${loadError}）`);
        }
        if (stored?.enabled) {
          throw new ContractError(409, 'totp_already_enabled', '两步验证已开启');
        }
        const liveDraft = pending.get(sessionId);
        if (!liveDraft || liveDraft.secretBase32 !== draftSecret || now() >= liveDraft.expiresAt) {
          pending.delete(sessionId);
          throw new ContractError(409, 'totp_setup_expired', '绑定会话已变更或过期，请重新生成 TOTP 密钥');
        }
        const at = now();
        const next: StoredTotpConfig = {
          version: 1,
          enabled: true,
          secretBase32: draftSecret,
          issuer: draftIssuer,
          accountName: draftAccount,
          createdAt: draftCreatedAt,
          enabledAt: at,
          lastAcceptedStep: check.matchedStep,
          recoveryCodes: entries,
        };
        beforeFactorChange?.();
        writeAtomic(next);
        revision++;
        pending.clear();
        log('已启用 TOTP 两步验证（totp.json 已以 0600 落盘）');
        return { enabled: true as const, enabledAt: at, recoveryCodes: plain };
      });
    },

    verify(code: string) {
      return serializeMutation(async () => {
        syncFromDisk();
        if (loadError) return { ok: false as const, reason: 'load_error' as const };
        if (!stored || !stored.enabled) return { ok: false as const, reason: 'disabled' as const };
        if (typeof code !== 'string' || !code.trim() || code.length > 64) {
          return { ok: false as const, reason: 'invalid' as const };
        }

        const compact = normalizeTotpInput(code);
        if (/^\d{6}$/.test(compact)) {
          const check = verifyTotpWindow(stored.secretBase32, compact, now(), {
            lastAcceptedStep: stored.lastAcceptedStep,
          });
          if (check.replayed) return { ok: false as const, reason: 'replayed' as const };
          if (!check.ok || check.matchedStep === null) return { ok: false as const, reason: 'invalid' as const };
          // Re-check disk before persisting anti-replay step (L207).
          syncFromDisk();
          if (loadError) return { ok: false as const, reason: 'load_error' as const };
          if (!stored || !stored.enabled) return { ok: false as const, reason: 'disabled' as const };
          if (stored.lastAcceptedStep !== null && check.matchedStep <= stored.lastAcceptedStep) {
            return { ok: false as const, reason: 'replayed' as const };
          }
          try {
            writeAtomic({ ...stored, lastAcceptedStep: check.matchedStep });
          } catch {
            return { ok: false as const, reason: 'persist_failed' as const };
          }
          return { ok: true as const, method: 'totp' as const };
        }

        const recNorm = normalizeRecoveryInput(code);
        if (/^[A-Z2-9]{8}$/.test(recNorm)) {
          const codesSnapshot = stored.recoveryCodes;
          let matchedId: string | null = null;
          for (let i = 0; i < codesSnapshot.length; i++) {
            const entry = codesSnapshot[i]!;
            if (entry.usedAt !== null) continue;
            if (await verifyRecoveryHash(recNorm, entry.hash)) {
              matchedId = entry.id;
              break;
            }
          }
          if (matchedId === null) return { ok: false as const, reason: 'invalid' as const };
          // Re-verify disk state right before consuming recovery code (L207).
          syncFromDisk();
          if (loadError) return { ok: false as const, reason: 'load_error' as const };
          if (!stored || !stored.enabled) return { ok: false as const, reason: 'disabled' as const };
          const liveIdx = stored.recoveryCodes.findIndex(item => item.id === matchedId && item.usedAt === null);
          if (liveIdx < 0) return { ok: false as const, reason: 'invalid' as const };
          const updatedCodes = stored.recoveryCodes.map((item, idx) => idx === liveIdx ? { ...item, usedAt: now() } : item);
          try {
            writeAtomic({ ...stored, recoveryCodes: updatedCodes });
          } catch {
            return { ok: false as const, reason: 'persist_failed' as const };
          }
          log(`已核销一枚一次性恢复码（剩余 ${updatedCodes.filter(item => item.usedAt === null).length} 枚）`);
          return { ok: true as const, method: 'recovery' as const };
        }

        return { ok: false as const, reason: 'invalid' as const };
      });
    },

    disable(): { enabled: false } {
      syncFromDisk();
      beforeFactorChange?.();
      pending.clear();
      try {
        rmSync(filePath, { force: true });
      } catch (error) {
        throw new ContractError(500, 'totp_disable_failed', `无法删除 totp.json：${error instanceof Error ? error.message : '未知错误'}`);
      }
      clearMemory();
      loadError = null;
      log('已关闭 TOTP 两步验证并移除 totp.json');
      return { enabled: false as const };
    },

    regenerateRecoveryCodes() {
      return serializeMutation(async () => {
        syncFromDisk();
        if (loadError) throw new ContractError(500, 'totp_file_invalid', `totp.json 异常：${loadError}`);
        if (!stored || !stored.enabled) throw new ContractError(400, 'totp_not_enabled', '两步验证尚未开启');
        const priorSecret = stored.secretBase32;
        const { plain, entries } = await buildRecoveryEntries();
        // L207：异步生成恢复码哈希后落盘前必须重验磁盘状态，绝不把已删除或已并发关闭的旧凭据写回磁盘。
        syncFromDisk();
        if (loadError) throw new ContractError(500, 'totp_file_invalid', `totp.json 异常：${loadError}`);
        if (!stored || !stored.enabled) {
          throw new ContractError(409, 'totp_not_enabled', '两步验证已关闭或 totp.json 已被移除，已中止写回恢复码');
        }
        if (stored.secretBase32 !== priorSecret) {
          throw new ContractError(409, 'totp_changed', 'totp.json 在操作期间发生变更，请重试');
        }
        beforeFactorChange?.();
        writeAtomic({ ...stored, recoveryCodes: entries });
        revision++;
        log('已重新生成 8 枚一次性恢复码（旧恢复码已全部作废）');
        return { recoveryCodes: plain, remaining: entries.length };
      });
    },
  };
}
