// Page-based multi-venue credential setup and secure disk persistence for cex-wick (docs/cex-wick.md).
// Credentials live in the service data directory (0o600, atomic temp+fsync+rename), verify file fingerprints (L207),
// and support independent keys OR platform Bitget account reuse with strict L205 conflict checks.
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ContractError, exactSecretKeys, parseBinding, type AccountBinding } from '../contracts.ts';
import { bitgetCredentialsValid, type BitgetCredentials } from '../live/bitget-signing.ts';
import { validCredentials, type LiveCredentials } from '../live/values.ts';
import { matchesWickAccount, unsettledWickReasons, verifyWickAccount, type WickAccount, type WickAccountHint } from './account.ts';
import { WICK_DB_FILE } from './store.ts';
import type { CatchVenueId, VenueSourceKind } from './types.ts';
import { gateCredentialsValid, type GateCredentials } from './venues/gate-rest.ts';

export const CREDENTIALS_FILE = 'cex-wick-credentials.json';
/** Non-secret sidecar recording the last account binding that opened cex-wick.sqlite. */
export const LAST_ACCOUNT_FILE = 'cex-wick-account.json';
export const LEGACY_WICK_DB_FILE = 'aster-wick.sqlite';

const MAX_CREDENTIALS_BYTES = 16 * 1024;
const ACCOUNT_NAME_RE = /^[0-9A-Za-z_-]{1,32}$/;
const UID_RE = /^[0-9A-Za-z_-]{1,64}$/;
const BINANCE_MODES = ['standard', 'portfolio-margin'] as const;
export type CexWickBinanceMode = (typeof BINANCE_MODES)[number];

export interface CexWickStoredBinance {
  accountId: string;
  accountMode: CexWickBinanceMode;
  apiKey: string;
  apiSecret: string;
}

export interface CexWickStoredGate {
  source: VenueSourceKind;
  accountName: string;
  accountId: string;
  apiKey?: string;
  apiSecret?: string;
}

export interface CexWickStoredBitget {
  source: VenueSourceKind;
  accountName: string;
  accountId: string;
  apiKey?: string;
  apiSecret?: string;
  passphrase?: string;
}

export interface CexWickStoredCredentials {
  version: 1;
  gate?: CexWickStoredGate;
  bitget?: CexWickStoredBitget;
  binanceSource: 'oil' | 'dedicated';
  binance?: CexWickStoredBinance;
  updatedAt: number;
}

export type CexWickSetupStage = 'none' | 'starting' | 'ready' | 'error';

export interface CexWickSetupVenueView {
  configured: boolean;
  source: VenueSourceKind | null;
  accountName: string | null;
  accountId: string | null;
}

export interface CexWickSetupView {
  stage: CexWickSetupStage;
  managed: boolean;
  observeOnly: boolean;
  liveReady: boolean;
  gate: CexWickSetupVenueView;
  bitget: CexWickSetupVenueView;
  platformBitgetAvailable: boolean;
  platformBitgetAccountId: string | null;
  binanceSource: 'oil' | 'dedicated' | null;
  binanceAccountId: string | null;
  binanceAccountMode: string | null;
  oilBinanceAvailable: boolean;
  oilBinanceAccountId: string | null;
  oilBinanceAccountMode: string | null;
  storedFileOnDisk: boolean;
  confirmToken: string | null;
  canManage: boolean;
  manageBlockedReasons: string[];
  engineHalted: boolean;
  error: string | null;
  updatedAt: number | null;
}

export interface CexWickSetupConflicts {
  platformGateBinding?: AccountBinding;
  platformGateApiKey?: string;
  platformBitgetBinding?: AccountBinding;
  platformBitgetApiKey?: string;
  oilBinanceBinding?: AccountBinding;
  oilBinanceApiKey?: string;
  /** Cross-check other configured exchange keys (e.g. oil Binance vs dedicated, native-spread Gate vs cex-wick Gate). */
  otherBinanceApiKeys?: readonly string[];
  otherGateApiKeys?: readonly string[];
  otherGateAccountIds?: readonly string[];
}

export type LastAccountInfo = WickAccountHint;

export interface CredentialsFileFingerprint {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

export interface UnsettledDbReport {
  exists: boolean;
  unsettled: boolean;
  unreadable: boolean;
  reasons: string[];
}

export interface ParsedCexWickSetupDraft {
  gate:
    | { present: false }
    | { present: true; source: VenueSourceKind; accountName: string; credentials?: GateCredentials };
  bitget:
    | { present: false }
    | { present: true; source: VenueSourceKind; accountName: string; credentials?: BitgetCredentials };
  binanceSource: 'oil' | 'dedicated';
  binance?: CexWickStoredBinance;
  updatedAt: number;
}

export const maskAccountId = (id: string | null | undefined): string => {
  if (!id) return '';
  return id.length > 4 ? `***${id.slice(-4)}` : id;
};

export function credentialsToWickAccount(creds: CexWickStoredCredentials, resolvedBinanceId?: string): WickAccount {
  return {
    gateAccountId: creds.gate?.accountId ?? null,
    gateSource: creds.gate?.source ?? 'dedicated',
    bitgetAccountId: creds.bitget?.accountId ?? null,
    bitgetSource: creds.bitget?.source ?? 'dedicated',
    binanceSource: creds.binanceSource,
    binanceAccountId: creds.binanceSource === 'dedicated'
      ? (creds.binance?.accountId ?? '')
      : (resolvedBinanceId ?? ''),
  };
}

function validateVenueStored(
  venue: CatchVenueId,
  raw: unknown,
): CexWickStoredGate | CexWickStoredBitget | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 ${venue} 配置无效`);
  }
  const rec = raw as Record<string, unknown>;
  const allowed = venue === 'gate'
    ? new Set(['source', 'accountName', 'accountId', 'apiKey', 'apiSecret'])
    : new Set(['source', 'accountName', 'accountId', 'apiKey', 'apiSecret', 'passphrase']);
  for (const key of Object.keys(rec)) {
    if (!allowed.has(key)) throw new Error(`${CREDENTIALS_FILE} 中的 ${venue} 包含不支持的字段`);
  }
  if (rec.source !== 'dedicated' && rec.source !== 'platform') {
    throw new Error(`${CREDENTIALS_FILE} 中的 ${venue}.source 无效`);
  }
  if (typeof rec.accountName !== 'string' || !ACCOUNT_NAME_RE.test(rec.accountName)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 ${venue}.accountName 无效`);
  }
  if (typeof rec.accountId !== 'string' || !UID_RE.test(rec.accountId)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 ${venue}.accountId 无效`);
  }
  if (rec.source === 'platform') {
    if (rec.apiKey !== undefined || rec.apiSecret !== undefined || rec.passphrase !== undefined) {
      throw new Error(`${CREDENTIALS_FILE} 中 ${venue} 在复用模式下不应存有独立密钥`);
    }
    return { source: 'platform', accountName: rec.accountName, accountId: rec.accountId };
  }
  if (venue === 'gate') {
    const gateCreds = { apiKey: rec.apiKey, apiSecret: rec.apiSecret } as GateCredentials;
    if (!gateCredentialsValid(gateCreds)) {
      throw new Error(`${CREDENTIALS_FILE} 中的 Gate API 密钥无效`);
    }
    return {
      source: 'dedicated',
      accountName: rec.accountName,
      accountId: rec.accountId,
      apiKey: gateCreds.apiKey,
      apiSecret: gateCreds.apiSecret,
    };
  }
  const bitgetCreds = {
    apiKey: rec.apiKey,
    apiSecret: rec.apiSecret,
    passphrase: rec.passphrase,
  } as BitgetCredentials;
  if (!bitgetCredentialsValid(bitgetCreds)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 Bitget API 凭据无效`);
  }
  return {
    source: 'dedicated',
    accountName: rec.accountName,
    accountId: rec.accountId,
    apiKey: bitgetCreds.apiKey,
    apiSecret: bitgetCreds.apiSecret,
    passphrase: bitgetCreds.passphrase,
  };
}

function validateStoredObject(value: unknown): CexWickStoredCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${CREDENTIALS_FILE} 的内容无效`);
  }
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['version', 'gate', 'bitget', 'binanceSource', 'binance', 'updatedAt']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${CREDENTIALS_FILE} 包含不支持的字段`);
  }
  if (raw.version !== 1) throw new Error(`${CREDENTIALS_FILE} 版本不受支持`);
  const gate = validateVenueStored('gate', raw.gate) as CexWickStoredGate | undefined;
  const bitget = validateVenueStored('bitget', raw.bitget) as CexWickStoredBitget | undefined;
  if (!gate && !bitget) {
    throw new Error(`${CREDENTIALS_FILE} 须至少配置 Gate 或 Bitget 其中一个接针账户`);
  }
  if (raw.binanceSource !== 'oil' && raw.binanceSource !== 'dedicated') {
    throw new Error(`${CREDENTIALS_FILE} 中的 binanceSource 无效`);
  }
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) {
    throw new Error(`${CREDENTIALS_FILE} 缺少有效时间戳`);
  }
  if (raw.binanceSource === 'oil') {
    if (raw.binance !== undefined) throw new Error(`${CREDENTIALS_FILE} 在 oil 模式下不应包含独立 Binance 凭据`);
    return {
      version: 1,
      ...(gate ? { gate } : {}),
      ...(bitget ? { bitget } : {}),
      binanceSource: 'oil',
      updatedAt: raw.updatedAt,
    };
  }
  if (!raw.binance || typeof raw.binance !== 'object' || Array.isArray(raw.binance)) {
    throw new Error(`${CREDENTIALS_FILE} 缺少独立 Binance 凭据`);
  }
  const bn = raw.binance as Record<string, unknown>;
  const bnKeys = Object.keys(bn).sort().join(',');
  if (bnKeys !== 'accountId,accountMode,apiKey,apiSecret') {
    throw new Error(`${CREDENTIALS_FILE} 中的独立 Binance 凭据字段无效`);
  }
  if (typeof bn.accountMode !== 'string' || !(BINANCE_MODES as readonly string[]).includes(bn.accountMode)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 Binance 账户模式无效`);
  }
  try {
    parseBinding({
      venue: 'binance',
      environment: 'mainnet',
      accountId: bn.accountId,
      accountMode: bn.accountMode,
      credentialVersion: 1,
    });
  } catch {
    throw new Error(`${CREDENTIALS_FILE} 中的 Binance 账户标识无效`);
  }
  const liveCreds = { apiKey: bn.apiKey, apiSecret: bn.apiSecret } as LiveCredentials;
  if (!validCredentials(liveCreds)) {
    throw new Error(`${CREDENTIALS_FILE} 中的 Binance API 密钥无效`);
  }
  return {
    version: 1,
    ...(gate ? { gate } : {}),
    ...(bitget ? { bitget } : {}),
    binanceSource: 'dedicated',
    binance: {
      accountId: String(bn.accountId),
      accountMode: bn.accountMode as CexWickBinanceMode,
      apiKey: liveCreds.apiKey,
      apiSecret: liveCreds.apiSecret,
    },
    updatedAt: raw.updatedAt,
  };
}

/** Remove orphan temp files left behind by an interrupted write. */
export function cleanCredentialsTemps(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (
      (name.startsWith(`${CREDENTIALS_FILE}.`) || name.startsWith(`${LAST_ACCOUNT_FILE}.`))
      && name.endsWith('.tmp')
    ) {
      rmSync(join(dir, name), { force: true });
    }
  }
}

function statToFingerprint(stat: { ino: number; size: number; mtimeMs: number; ctimeMs: number }): CredentialsFileFingerprint {
  return { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
}

function readBoundedFd(fd: number, maxBytes: number, label: string): string {
  const buf = Buffer.allocUnsafe(maxBytes + 1);
  let total = 0;
  while (total <= maxBytes) {
    const n = readSync(fd, buf, total, maxBytes + 1 - total, null);
    if (n === 0) break;
    total += n;
  }
  if (total > maxBytes) throw new Error(`${label} 文件过大`);
  return buf.subarray(0, total).toString('utf8');
}

function atomicWritePrivate(dir: string, fileName: string, payload: string): CredentialsFileFingerprint {
  const file = join(dir, fileName);
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    const fd = openSync(temp, flags, 0o600);
    let fp: CredentialsFileFingerprint;
    try {
      writeSync(fd, payload);
      fsyncSync(fd);
      fp = statToFingerprint(fstatSync(fd));
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    if (process.platform !== 'win32') {
      try {
        const dirFd = openSync(dir, constants.O_RDONLY);
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch { /* best-effort directory fsync */ }
    }
    try {
      return statToFingerprint(lstatSync(file));
    } catch {
      return fp;
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(`写不了 ${fileName}：${(error as NodeJS.ErrnoException).code ?? '未知错误'}`);
  }
}

/** Check whether the credentials file is present on disk as a non-empty regular non-symlink file (L207). */
export function credentialsFilePresent(dir: string): boolean {
  const file = join(dir, CREDENTIALS_FILE);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_CREDENTIALS_BYTES) return false;
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) return false;
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Read fingerprint of a private 0o600 regular file on disk, or null if absent/invalid. */
export function readFileFingerprint(file: string): CredentialsFileFingerprint | null {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_CREDENTIALS_BYTES) return null;
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) return null;
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    }
    return statToFingerprint(stat);
  } catch {
    return null;
  }
}

/** Verify a private regular non-symlink file on disk matches its loaded/written fingerprint & 600 mode (L207). */
export function fileFingerprintMatches(file: string, expected: CredentialsFileFingerprint): boolean {
  const current = readFileFingerprint(file);
  return current !== null
    && current.ino === expected.ino
    && current.size === expected.size
    && current.mtimeMs === expected.mtimeMs
    && current.ctimeMs === expected.ctimeMs;
}

/** Verify the credentials file on disk still matches the loaded/written fingerprint, ownership, and 600 mode (L207). */
export function credentialsFingerprintMatches(dir: string, expected: CredentialsFileFingerprint): boolean {
  return fileFingerprintMatches(join(dir, CREDENTIALS_FILE), expected);
}

export function readCredentialsWithFingerprint(dir: string): { credentials: CexWickStoredCredentials; fingerprint: CredentialsFileFingerprint } | null {
  const file = join(dir, CREDENTIALS_FILE);
  let text: string;
  let fingerprint: CredentialsFileFingerprint;
  if (process.platform !== 'win32') {
    let fd: number;
    try {
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      fd = openSync(file, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code === 'ELOOP') throw new Error(`${CREDENTIALS_FILE} 不能是符号链接`);
      throw new Error(`读不到 ${CREDENTIALS_FILE}`);
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error(`${CREDENTIALS_FILE} 须为普通文件`);
      if (stat.size > MAX_CREDENTIALS_BYTES) throw new Error(`${CREDENTIALS_FILE} 文件过大`);
      if ((stat.mode & 0o077) !== 0) throw new Error(`${CREDENTIALS_FILE} 权限过于宽泛，须为 600`);
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        throw new Error(`${CREDENTIALS_FILE} 文件属主与当前服务账户不一致`);
      }
      text = readBoundedFd(fd, MAX_CREDENTIALS_BYTES, CREDENTIALS_FILE);
      fingerprint = statToFingerprint(stat);
    } finally {
      closeSync(fd);
    }
  } else {
    let stat;
    try { stat = lstatSync(file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`读不到 ${CREDENTIALS_FILE}`);
    }
    if (stat.isSymbolicLink()) throw new Error(`${CREDENTIALS_FILE} 不能是符号链接`);
    if (!stat.isFile()) throw new Error(`${CREDENTIALS_FILE} 须为普通文件`);
    if (stat.size > MAX_CREDENTIALS_BYTES) throw new Error(`${CREDENTIALS_FILE} 文件过大`);
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY); } catch {
      throw new Error(`读不到 ${CREDENTIALS_FILE}`);
    }
    try {
      text = readBoundedFd(fd, MAX_CREDENTIALS_BYTES, CREDENTIALS_FILE);
      fingerprint = statToFingerprint(fstatSync(fd));
    } finally {
      closeSync(fd);
    }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new Error(`${CREDENTIALS_FILE} 不是有效的 JSON`);
  }
  return { credentials: validateStoredObject(parsed), fingerprint };
}

export function readCredentials(dir: string): CexWickStoredCredentials | null {
  return readCredentialsWithFingerprint(dir)?.credentials ?? null;
}

/** Atomic 0o600 temp-file + fsync + rename write (L201), returning the resulting file fingerprint. */
export function writeCredentials(dir: string, creds: CexWickStoredCredentials): CredentialsFileFingerprint {
  return atomicWritePrivate(dir, CREDENTIALS_FILE, `${JSON.stringify(creds)}\n`);
}

export function removeCredentials(dir: string): void {
  rmSync(join(dir, CREDENTIALS_FILE), { force: true });
  cleanCredentialsTemps(dir);
}

export function hasRawCredentialsFile(dir: string): boolean {
  try {
    lstatSync(join(dir, CREDENTIALS_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Read non-secret sidecar recording the last account binding that opened cex-wick.sqlite. */
export function readLastAccount(dir: string): LastAccountInfo | null {
  const file = join(dir, LAST_ACCOUNT_FILE);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof raw.binanceAccountId !== 'string' || !raw.binanceAccountId.length) return null;
    if (raw.binanceSource !== undefined && raw.binanceSource !== 'oil' && raw.binanceSource !== 'dedicated') return null;
    return {
      gateAccountId: typeof raw.gateAccountId === 'string' && raw.gateAccountId ? raw.gateAccountId : null,
      gateSource: raw.gateSource === 'platform' || raw.gateSource === 'dedicated' ? raw.gateSource : undefined,
      bitgetAccountId: typeof raw.bitgetAccountId === 'string' && raw.bitgetAccountId ? raw.bitgetAccountId : null,
      bitgetSource: raw.bitgetSource === 'platform' || raw.bitgetSource === 'dedicated' ? raw.bitgetSource : undefined,
      binanceAccountId: raw.binanceAccountId,
      binanceSource: raw.binanceSource,
    };
  } catch {
    return null;
  }
}

export function writeLastAccount(dir: string, info: LastAccountInfo): void {
  try {
    atomicWritePrivate(dir, LAST_ACCOUNT_FILE, `${JSON.stringify(info)}\n`);
  } catch {
    /* non-secret hint file; failure never blocks operation */
  }
}

/** Inspect existing cex-wick.sqlite read-only for unsettled live records before permitting cross-account switch. */
export function inspectUnsettledWickDb(dir: string, next?: WickAccount): UnsettledDbReport {
  const file = join(dir, WICK_DB_FILE);
  if (!existsSync(file)) return { exists: false, unsettled: false, unreadable: false, reasons: [] };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const reasons = unsettledWickReasons(db);
    if (next) verifyWickAccount(db, next, readLastAccount(dir), reasons);
    return { exists: true, unsettled: reasons.length > 0, unreadable: false, reasons };
  } catch (error) {
    if (error instanceof ContractError) throw error;
    if (next) {
      const last = readLastAccount(dir);
      if (!last || !matchesWickAccount(next, last)) {
        throw new ContractError(409, 'unsettled_db_account_mismatch', '本地账本无法读取，且原账户归属无法确认');
      }
    }
    return {
      exists: true,
      unsettled: true,
      unreadable: true,
      reasons: ['无法读取既有 cex-wick.sqlite 核对历史未结清状态'],
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Startup-only read-only check of legacy aster-wick.sqlite (docs/cex-wick.md §2.3).
 * Never creates, modifies, or deletes legacy files; alerts operators if old live work remains unsettled.
 */
export function inspectLegacyAsterWickDb(dir: string): UnsettledDbReport {
  const file = join(dir, LEGACY_WICK_DB_FILE);
  if (!existsSync(file)) return { exists: false, unsettled: false, unreadable: false, reasons: [] };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const reasons: string[] = [];
    const hasTable = (name: string): boolean =>
      !!db!.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
    const count = (sql: string): number => Number(db!.prepare(sql).get()?.n ?? 0);
    if (hasTable('wick_positions')) {
      const live = count("SELECT COUNT(*) AS n FROM wick_positions WHERE mode = 'live' AND status != 'closed'");
      const attention = count("SELECT COUNT(*) AS n FROM wick_positions WHERE status = 'attention'");
      if (live) reasons.push(`旧 aster-wick.sqlite 存在 ${live} 笔未平实盘持仓`);
      if (attention) reasons.push(`旧 aster-wick.sqlite 存在 ${attention} 笔待核对仓位`);
    }
    if (hasTable('wick_orders')) {
      const open = count("SELECT COUNT(*) AS n FROM wick_orders WHERE closed_at IS NULL AND mode = 'live'");
      if (open) reasons.push(`旧 aster-wick.sqlite 存在 ${open} 笔未终结实盘挂单`);
    }
    if (hasTable('wick_hedges')) {
      const hedges = count("SELECT COUNT(*) AS n FROM wick_hedges WHERE status IN ('inflight', 'unknown')");
      if (hedges) reasons.push(`旧 aster-wick.sqlite 存在 ${hedges} 笔未结清 Binance 对冲单`);
    }
    return { exists: true, unsettled: reasons.length > 0, unreadable: false, reasons };
  } catch {
    return {
      exists: true,
      unsettled: true,
      unreadable: true,
      reasons: ['无法只读核对旧 aster-wick.sqlite 中的遗留持仓状态'],
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Validate stored/submitted credentials against live service conflicts (shared by save-time and startup). */
export function checkStoredCredentialsConflicts(
  creds: CexWickStoredCredentials,
  conflicts: CexWickSetupConflicts,
): void {
  if (creds.gate) {
    if (creds.gate.source === 'platform') {
      if (!conflicts.platformGateBinding) {
        throw new ContractError(409, 'platform_gate_unavailable', '当前平台尚未配置可复用的 Gate 执行账户，请选择「独立 Gate 密钥」');
      }
      if (creds.gate.accountId !== conflicts.platformGateBinding.accountId) {
        throw new ContractError(409, 'platform_gate_mismatch', '复用平台 Gate 账户 UID 与当前平台 Gate 账户不一致');
      }
    } else {
      if (conflicts.platformGateBinding && conflicts.platformGateBinding.accountId === creds.gate.accountId) {
        throw new ContractError(400, 'shared_gate_account', '独立 Gate 账户 UID 与平台账户相同；如需共用请选择「复用平台账户」');
      }
      if (conflicts.platformGateApiKey && conflicts.platformGateApiKey === creds.gate.apiKey) {
        throw new ContractError(400, 'shared_gate_key', '独立 Gate API Key 不能与平台 Gate 账户相同');
      }
      if (conflicts.otherGateAccountIds?.includes(creds.gate.accountId)) {
        throw new ContractError(400, 'shared_gate_account', '独立 Gate 账户 UID 与「原生跨所套利」Gate 账户冲突，请使用独立的 Gate 子账户');
      }
      if (creds.gate.apiKey && conflicts.otherGateApiKeys?.includes(creds.gate.apiKey)) {
        throw new ContractError(400, 'shared_gate_key', '独立 Gate API Key 与「原生跨所套利」Gate 账户冲突，请使用专用 API Key');
      }
    }
  }

  if (creds.bitget) {
    if (creds.bitget.source === 'platform') {
      if (!conflicts.platformBitgetBinding) {
        throw new ContractError(409, 'platform_bitget_unavailable', '当前尚未配置平台 Bitget 账户（bitget-account.json），请先在「账户接入」配置或改选「独立 Bitget 密钥」');
      }
      if (creds.bitget.accountId !== conflicts.platformBitgetBinding.accountId) {
        throw new ContractError(409, 'platform_bitget_mismatch', '复用平台 Bitget 账户 UID 与当前平台账户不一致，请重新确认绑定');
      }
    } else {
      if (conflicts.platformBitgetBinding && conflicts.platformBitgetBinding.accountId === creds.bitget.accountId) {
        throw new ContractError(400, 'shared_bitget_account', '独立 Bitget 账户 UID 不能与平台已有 Bitget 账户相同；如需共用请选择「复用平台账户」');
      }
      if (conflicts.platformBitgetApiKey && conflicts.platformBitgetApiKey === creds.bitget.apiKey) {
        throw new ContractError(400, 'shared_bitget_key', '独立 Bitget API Key 不能与平台已有 Bitget 账户相同；如需共用请选择「复用平台账户」');
      }
    }
  }

  if (creds.binanceSource === 'oil') {
    if (!conflicts.oilBinanceBinding) {
      throw new ContractError(409, 'oil_binance_unavailable', '当前服务未启用包含 Binance 的执行账户（oil），请先开启执行账户或改选「独立 Binance 账户」');
    }
    return;
  }

  const bn = creds.binance;
  if (!bn) {
    throw new ContractError(400, 'missing_binance', '选择独立 Binance 账户时须填写完整账户信息与 API 密钥');
  }
  if (conflicts.oilBinanceBinding && conflicts.oilBinanceBinding.accountId === bn.accountId) {
    throw new ContractError(400, 'shared_binance_account', '独立 Binance 账户的 accountId 不能与执行账户（oil）相同；如需共用请选择「复用 oil Binance」');
  }
  if (conflicts.oilBinanceApiKey && conflicts.oilBinanceApiKey === bn.apiKey) {
    throw new ContractError(400, 'shared_binance_key', '独立 Binance 账户的 API Key 不能与执行账户（oil）相同；如需共用请选择「复用 oil Binance」');
  }
  if (conflicts.otherBinanceApiKeys?.includes(bn.apiKey)) {
    throw new ContractError(400, 'shared_binance_key', '独立 Binance API Key 与其他运行模块冲突，请使用专用 API Key');
  }
}

export function setupConfirmToken(creds: CexWickStoredCredentials): string {
  const parts: string[] = [];
  if (creds.gate) parts.push(`gate:${creds.gate.accountId}`);
  if (creds.bitget) parts.push(`bitget:${creds.bitget.accountId}`);
  if (parts.length) return parts.join('|');
  return creds.binance?.accountId ?? creds.binanceSource;
}

/** Opaque digest safe for CexWickSetupView.confirmToken without exposing full account UIDs. */
export function setupPublicConfirmToken(rawOrCreds: CexWickStoredCredentials | string): string {
  const raw = typeof rawOrCreds === 'string' ? rawOrCreds : setupConfirmToken(rawOrCreds);
  return `cfg-${createHash('sha256').update(`cex-wick-confirm:${raw}`).digest('hex').slice(0, 16)}`;
}

/**
 * Parse and validate POST /api/cex-wick/setup request body (zero secret echoing).
 * Returns a draft whose dedicated Gate/Bitget keys are ready to be verified against exchange UIDs,
 * and whose platform reuse modes bind directly to platform metadata.
 */
export function parseCexWickSetupDraft(
  body: unknown,
  conflicts: CexWickSetupConflicts,
  options: { existingConfirmTokens?: readonly string[]; now?: () => number } = {},
): ParsedCexWickSetupDraft {
  const raw = exactSecretKeys(
    body,
    ['binanceSource'],
    ['gate', 'bitget', 'binanceAccountId', 'binanceAccountMode', 'binanceApiKey', 'binanceApiSecret', 'confirm'],
  );

  if (options.existingConfirmTokens?.length) {
    const confirm = typeof raw.confirm === 'string' ? raw.confirm.trim() : '';
    if (!confirm || !options.existingConfirmTokens.includes(confirm)) {
      throw new ContractError(409, 'exists', '已配置 CEX 接针账户；若要更换请先确认当前账户标识，或先移除原账户');
    }
  }

  let gate: ParsedCexWickSetupDraft['gate'] = { present: false };
  if (raw.gate !== undefined && raw.gate !== null) {
    const g = exactSecretKeys(raw.gate, ['source'], ['accountName', 'apiKey', 'apiSecret']);
    if (g.source !== 'dedicated' && g.source !== 'platform') {
      throw new ContractError(400, 'invalid_gate_source', 'Gate 账户来源只能是 dedicated 或 platform');
    }
    const accountName = typeof g.accountName === 'string' && g.accountName.trim() ? g.accountName.trim() : 'gate-wick';
    if (!ACCOUNT_NAME_RE.test(accountName)) {
      throw new ContractError(400, 'invalid_account_name', 'Gate 账户展示名须为 1–32 位字母、数字、_ 或 -');
    }
    if (g.source === 'platform') {
      if (!conflicts.platformGateBinding) {
        throw new ContractError(409, 'platform_gate_unavailable', '当前平台尚未配置可复用的 Gate 账户，请选择「独立 Gate 密钥」');
      }
      gate = { present: true, source: 'platform', accountName };
    } else {
      const apiKey = typeof g.apiKey === 'string' ? g.apiKey.trim() : '';
      const apiSecret = typeof g.apiSecret === 'string' ? g.apiSecret.trim() : '';
      if (!gateCredentialsValid({ apiKey, apiSecret })) {
        throw new ContractError(400, 'invalid_gate_credentials', 'Gate API Key 或 Secret 格式无效');
      }
      if (conflicts.otherGateApiKeys?.includes(apiKey)) {
        throw new ContractError(400, 'shared_gate_key', '独立 Gate API Key 与「原生跨所套利」Gate 账户冲突，请使用专用 API Key');
      }
      gate = { present: true, source: 'dedicated', accountName, credentials: { apiKey, apiSecret } };
    }
  }

  let bitget: ParsedCexWickSetupDraft['bitget'] = { present: false };
  if (raw.bitget !== undefined && raw.bitget !== null) {
    const b = exactSecretKeys(raw.bitget, ['source'], ['accountName', 'apiKey', 'apiSecret', 'passphrase']);
    if (b.source !== 'dedicated' && b.source !== 'platform') {
      throw new ContractError(400, 'invalid_bitget_source', 'Bitget 账户来源只能是 dedicated 或 platform');
    }
    const accountName = typeof b.accountName === 'string' && b.accountName.trim() ? b.accountName.trim() : 'bitget-wick';
    if (!ACCOUNT_NAME_RE.test(accountName)) {
      throw new ContractError(400, 'invalid_account_name', 'Bitget 账户展示名须为 1–32 位字母、数字、_ 或 -');
    }
    if (b.source === 'platform') {
      if (!conflicts.platformBitgetBinding) {
        throw new ContractError(409, 'platform_bitget_unavailable', '当前尚未配置平台 Bitget 账户（bitget-account.json），请先配置或改选「独立 Bitget 密钥」');
      }
      bitget = { present: true, source: 'platform', accountName };
    } else {
      const apiKey = typeof b.apiKey === 'string' ? b.apiKey.trim() : '';
      const apiSecret = typeof b.apiSecret === 'string' ? b.apiSecret.trim() : '';
      const passphrase = typeof b.passphrase === 'string' ? b.passphrase.trim() : '';
      if (!bitgetCredentialsValid({ apiKey, apiSecret, passphrase })) {
        throw new ContractError(400, 'invalid_bitget_credentials', 'Bitget API Key、Secret 或 Passphrase 格式无效');
      }
      bitget = { present: true, source: 'dedicated', accountName, credentials: { apiKey, apiSecret, passphrase } };
    }
  }

  if (!gate.present && !bitget.present) {
    throw new ContractError(400, 'missing_catch_venue', '请至少配置 Gate 或 Bitget 其中一个接针账户');
  }

  if (raw.binanceSource !== 'oil' && raw.binanceSource !== 'dedicated') {
    throw new ContractError(400, 'invalid_binance_source', 'Binance 对冲腿来源只能是 oil 或 dedicated');
  }

  let binance: CexWickStoredBinance | undefined;
  if (raw.binanceSource === 'oil') {
    if (!conflicts.oilBinanceBinding) {
      throw new ContractError(409, 'oil_binance_unavailable', '当前服务未启用包含 Binance 的执行账户（oil），请先开启执行账户或改选「独立 Binance 账户」');
    }
    const hasExtraBn = ['binanceAccountId', 'binanceAccountMode', 'binanceApiKey', 'binanceApiSecret'].some(
      key => raw[key] !== undefined && raw[key] !== null && !(typeof raw[key] === 'string' && !raw[key].trim()),
    );
    if (hasExtraBn) {
      throw new ContractError(400, 'unexpected_binance_fields', '复用 oil Binance 时无需填写独立 Binance 账户或密钥字段');
    }
  } else {
    const accountId = typeof raw.binanceAccountId === 'string' ? raw.binanceAccountId.trim() : '';
    const accountMode = typeof raw.binanceAccountMode === 'string' ? raw.binanceAccountMode.trim() : '';
    const apiKey = typeof raw.binanceApiKey === 'string' ? raw.binanceApiKey.trim() : '';
    const apiSecret = typeof raw.binanceApiSecret === 'string' ? raw.binanceApiSecret.trim() : '';
    if (!(BINANCE_MODES as readonly string[]).includes(accountMode)) {
      throw new ContractError(400, 'invalid_binance_mode', '独立 Binance 账户模式须为 standard 或 portfolio-margin');
    }
    try {
      parseBinding({
        venue: 'binance',
        environment: 'mainnet',
        accountId,
        accountMode,
        credentialVersion: 1,
      });
    } catch {
      throw new ContractError(400, 'invalid_binance_account', '独立 Binance 账户 UID 格式无效（1–64 位字母、数字、_ 或 -）');
    }
    if (!validCredentials({ apiKey, apiSecret })) {
      throw new ContractError(400, 'invalid_binance_credentials', '独立 Binance API Key 或 Secret 格式无效');
    }
    binance = { accountId, accountMode: accountMode as CexWickBinanceMode, apiKey, apiSecret };
  }

  return {
    gate,
    bitget,
    binanceSource: raw.binanceSource,
    ...(binance ? { binance } : {}),
    updatedAt: (options.now ?? Date.now)(),
  };
}

/** Combine a validated draft + live exchange-verified UIDs into final stored credentials and run conflict checks. */
export function finalizeCexWickSetup(
  draft: ParsedCexWickSetupDraft,
  verified: { gateAccountId?: string | null; bitgetAccountId?: string | null },
  conflicts: CexWickSetupConflicts,
): CexWickStoredCredentials {
  let gate: CexWickStoredGate | undefined;
  if (draft.gate.present) {
    const accountId = draft.gate.source === 'platform'
      ? (conflicts.platformGateBinding?.accountId ?? '')
      : (verified.gateAccountId?.trim() ?? '');
    if (!UID_RE.test(accountId)) {
      throw new ContractError(400, 'invalid_gate_account', '未能解析 Gate 账户 UID，请检查 API 密钥权限');
    }
    gate = {
      source: draft.gate.source,
      accountName: draft.gate.accountName,
      accountId,
      ...(draft.gate.credentials ? { apiKey: draft.gate.credentials.apiKey, apiSecret: draft.gate.credentials.apiSecret } : {}),
    };
  }

  let bitget: CexWickStoredBitget | undefined;
  if (draft.bitget.present) {
    const accountId = draft.bitget.source === 'platform'
      ? (conflicts.platformBitgetBinding?.accountId ?? '')
      : (verified.bitgetAccountId?.trim() ?? '');
    if (!UID_RE.test(accountId)) {
      throw new ContractError(400, 'invalid_bitget_account', '未能解析 Bitget 账户 UID，请检查 API 密钥与口令');
    }
    bitget = {
      source: draft.bitget.source,
      accountName: draft.bitget.accountName,
      accountId,
      ...(draft.bitget.credentials
        ? {
          apiKey: draft.bitget.credentials.apiKey,
          apiSecret: draft.bitget.credentials.apiSecret,
          passphrase: draft.bitget.credentials.passphrase,
        }
        : {}),
    };
  }

  const stored: CexWickStoredCredentials = {
    version: 1,
    ...(gate ? { gate } : {}),
    ...(bitget ? { bitget } : {}),
    binanceSource: draft.binanceSource,
    ...(draft.binance ? { binance: draft.binance } : {}),
    updatedAt: draft.updatedAt,
  };
  checkStoredCredentialsConflicts(stored, conflicts);
  return stored;
}
