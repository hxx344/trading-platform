// Page-based credential setup and secure disk persistence for aster-wick (docs/aster-wick.md).
// Modeled on src/mev/setup.ts: credentials live in the service data directory (0o600, atomic temp+fsync+rename),
// never touch config.json/secrets.json, and NEVER echo private keys or API secrets in errors, logs, or views.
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
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parseAsterCredentials, type AsterCredentials } from '../aster/client.ts';
import { addressOf } from '../aster/eip712.ts';
import { ContractError, exactSecretKeys, parseBinding, type AccountBinding } from '../contracts.ts';
import { validCredentials, type LiveCredentials } from '../live/values.ts';
import { WICK_DB_FILE } from './store.ts';

export const CREDENTIALS_FILE = 'aster-wick-credentials.json';
/** Non-secret sidecar recording the last active account to guard cross-account unsettled DB reuse. */
export const LAST_ACCOUNT_FILE = 'aster-wick-account.json';
const MAX_CREDENTIALS_BYTES = 16 * 1024;
const ACCOUNT_NAME_RE = /^[0-9A-Za-z_-]{1,32}$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const BINANCE_MODES = ['standard', 'portfolio-margin'] as const;
export type AsterWickBinanceMode = (typeof BINANCE_MODES)[number];

export interface AsterWickStoredBinance {
  accountId: string;
  accountMode: AsterWickBinanceMode;
  apiKey: string;
  apiSecret: string;
}

export interface AsterWickStoredCredentials {
  version: 1;
  asterAccountName: string;
  aster: AsterCredentials;
  binanceSource: 'oil' | 'dedicated';
  binance?: AsterWickStoredBinance;
  updatedAt: number;
}

export type AsterWickSetupStage = 'none' | 'starting' | 'ready' | 'error';

export interface AsterWickSetupView {
  stage: AsterWickSetupStage;
  managed: boolean;
  asterAccountName: string | null;
  asterUser: string | null;
  asterSigner: string | null;
  binanceSource: 'oil' | 'dedicated' | null;
  binanceAccountId: string | null;
  binanceAccountMode: string | null;
  oilBinanceAvailable: boolean;
  oilBinanceAccountId: string | null;
  oilBinanceAccountMode: string | null;
  storedFileOnDisk: boolean;
  canManage: boolean;
  manageBlockedReasons: string[];
  engineHalted: boolean;
  error: string | null;
  updatedAt: number | null;
}

export interface AsterWickSetupConflicts {
  /** Wallet/signer addresses belonging to transferPairs, secrets.accounts, or MEV hot wallet. */
  otherAddresses: readonly string[];
  /** Names the owner of a lower-cased address in otherAddresses for the rejection text only; never decides a conflict. */
  describeAddress?: (address: string) => string | null;
  /** Active oil Binance account binding, if oil module is active with Binance. */
  oilBinanceBinding?: AccountBinding;
  /** Active oil Binance API key (never returned or logged) to block key reuse under a forged UID. */
  oilBinanceApiKey?: string;
}

export interface LastAccountInfo {
  asterUser: string;
  binanceAccountId: string;
}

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

export const shortWallet = (address: string): string =>
  address.length >= 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

export const maskAccountId = (id: string): string =>
  id.length > 4 ? `***${id.slice(-4)}` : id;

function validateStoredObject(value: unknown): AsterWickStoredCredentials {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${CREDENTIALS_FILE} 的内容无效`);
  }
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['version', 'asterAccountName', 'aster', 'binanceSource', 'binance', 'updatedAt']);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`${CREDENTIALS_FILE} 包含不支持的字段`);
  }
  if (raw.version !== 1) throw new Error(`${CREDENTIALS_FILE} 版本不受支持`);
  if (typeof raw.asterAccountName !== 'string' || !ACCOUNT_NAME_RE.test(raw.asterAccountName)) {
    throw new Error(`${CREDENTIALS_FILE} 中的账户名无效`);
  }
  let aster: AsterCredentials;
  try {
    aster = parseAsterCredentials(raw.aster, 'Aster 接针专用账户');
  } catch {
    throw new Error(`${CREDENTIALS_FILE} 中的 Aster 凭据无效`);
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
      asterAccountName: raw.asterAccountName,
      aster,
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
    asterAccountName: raw.asterAccountName,
    aster,
    binanceSource: 'dedicated',
    binance: {
      accountId: String(bn.accountId),
      accountMode: bn.accountMode as AsterWickBinanceMode,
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

/** Verify the credentials file on disk still matches the loaded/written fingerprint, ownership, and 600 mode (L207). */
export function credentialsFingerprintMatches(dir: string, expected: CredentialsFileFingerprint): boolean {
  const file = join(dir, CREDENTIALS_FILE);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_CREDENTIALS_BYTES) return false;
    if (process.platform !== 'win32') {
      if ((stat.mode & 0o077) !== 0) return false;
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    }
    return stat.ino === expected.ino
      && stat.size === expected.size
      && stat.mtimeMs === expected.mtimeMs
      && stat.ctimeMs === expected.ctimeMs;
  } catch {
    return false;
  }
}

/** Returns null when file does not exist; throws a sanitized error (never quoting contents) if invalid or unsafe. */
export function readCredentialsWithFingerprint(dir: string): { credentials: AsterWickStoredCredentials; fingerprint: CredentialsFileFingerprint } | null {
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

/** Returns null when file does not exist; throws a sanitized error (never quoting contents) if invalid or unsafe. */
export function readCredentials(dir: string): AsterWickStoredCredentials | null {
  return readCredentialsWithFingerprint(dir)?.credentials ?? null;
}

/** Atomic 0o600 temp-file + fsync + rename write (L201), returning the resulting file fingerprint. */
export function writeCredentials(dir: string, creds: AsterWickStoredCredentials): CredentialsFileFingerprint {
  return atomicWritePrivate(dir, CREDENTIALS_FILE, `${JSON.stringify(creds)}\n`);
}

export function removeCredentials(dir: string): void {
  rmSync(join(dir, CREDENTIALS_FILE), { force: true });
  cleanCredentialsTemps(dir);
}

/** Check whether any file (including broken/conflicted) is currently sitting at CREDENTIALS_FILE. */
export function hasRawCredentialsFile(dir: string): boolean {
  try {
    lstatSync(join(dir, CREDENTIALS_FILE));
    return true;
  } catch {
    return false;
  }
}

/** Read non-secret sidecar recording the last account that opened aster-wick.sqlite. */
export function readLastAccount(dir: string): LastAccountInfo | null {
  const file = join(dir, LAST_ACCOUNT_FILE);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 4096) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (typeof raw.asterUser === 'string' && ADDRESS_RE.test(raw.asterUser) && typeof raw.binanceAccountId === 'string' && raw.binanceAccountId.length > 0) {
      return { asterUser: raw.asterUser.toLowerCase(), binanceAccountId: raw.binanceAccountId };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeLastAccount(dir: string, info: LastAccountInfo): void {
  try {
    atomicWritePrivate(
      dir,
      LAST_ACCOUNT_FILE,
      `${JSON.stringify({ asterUser: info.asterUser.toLowerCase(), binanceAccountId: info.binanceAccountId })}\n`,
    );
  } catch {
    /* non-secret hint file; failure never blocks operation */
  }
}

/** Inspect existing aster-wick.sqlite read-only for unsettled live records before permitting cross-account switch. */
export function inspectUnsettledWickDb(dir: string): UnsettledDbReport {
  const file = join(dir, WICK_DB_FILE);
  if (!existsSync(file)) return { exists: false, unsettled: false, unreadable: false, reasons: [] };
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const reasons: string[] = [];
    const hasTable = (name: string): boolean =>
      Boolean(db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
    if (hasTable('wick_positions')) {
      const livePos = (db.prepare("SELECT COUNT(*) AS n FROM wick_positions WHERE status != 'closed' AND mode = 'live'").get() as { n: number }).n;
      const attn = (db.prepare("SELECT COUNT(*) AS n FROM wick_positions WHERE status = 'attention'").get() as { n: number }).n;
      if (livePos > 0) reasons.push(`本地账本存在 ${livePos} 笔未平实盘持仓`);
      if (attn > 0) reasons.push(`本地账本存在 ${attn} 笔待人工核对仓位`);
    }
    if (hasTable('wick_orders')) {
      const liveOrders = (db.prepare("SELECT COUNT(*) AS n FROM wick_orders WHERE closed_at IS NULL AND mode = 'live'").get() as { n: number }).n;
      if (liveOrders > 0) reasons.push(`本地账本存在 ${liveOrders} 笔未终结实盘挂单`);
    }
    if (hasTable('wick_hedges')) {
      const hedges = (db.prepare("SELECT COUNT(*) AS n FROM wick_hedges WHERE status IN ('inflight', 'unknown')").get() as { n: number }).n;
      if (hedges > 0) reasons.push(`本地账本存在 ${hedges} 笔未结清 Binance 对冲单`);
    }
    return { exists: true, unsettled: reasons.length > 0, unreadable: false, reasons };
  } catch {
    return {
      exists: true,
      unsettled: true,
      unreadable: true,
      reasons: ['无法读取既有 aster-wick.sqlite 核对历史未结清状态'],
    };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** Validate stored/submitted credentials against live service conflicts (shared by save-time and startup). */
export function checkStoredCredentialsConflicts(
  creds: AsterWickStoredCredentials,
  conflicts: AsterWickSetupConflicts,
): void {
  const others = new Set(conflicts.otherAddresses.map(a => a.trim().toLowerCase()).filter(Boolean));
  const owner = (address: string): string => conflicts.describeAddress?.(address) ?? '其他账户或模块在用的地址';
  const user = creds.aster.user.toLowerCase();
  if (others.has(user)) {
    throw new ContractError(400, 'shared_wallet', `填写的 Aster 账户地址是本平台${owner(user)}，接针不能与它共用同一个账户。若想用同一主钱包名下的子账号，请新开一个子账号并填该子账号自己的地址，不要填主钱包地址`);
  }
  const signer = creds.aster.signer.toLowerCase();
  if (others.has(signer)) {
    throw new ContractError(400, 'shared_signer', `这把私钥对应的 API 钱包是本平台${owner(signer)}；为防队列争抢 ADL/划转，请给接针账户单独授权一个新的 API 钱包`);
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
}

/** Parse and validate POST /api/aster-wick/setup request body (zero secret echoing). */
export function parseAsterWickSetup(
  body: unknown,
  conflicts: AsterWickSetupConflicts,
  options: { existingAsterUser?: string | null; now?: () => number } = {},
): AsterWickStoredCredentials {
  const raw = exactSecretKeys(
    body,
    ['asterUser', 'asterPrivateKey', 'binanceSource'],
    ['asterAccountName', 'asterSigner', 'binanceAccountId', 'binanceAccountMode', 'binanceApiKey', 'binanceApiSecret', 'confirm'],
  );

  if (options.existingAsterUser) {
    const confirm = typeof raw.confirm === 'string' ? raw.confirm.trim().toLowerCase() : '';
    if (confirm !== options.existingAsterUser.toLowerCase()) {
      throw new ContractError(409, 'exists', '已配置 Aster 接针账户；若要更换请先确认当前账户地址，或先移除原账户');
    }
  }

  const rawName = raw.asterAccountName === undefined || raw.asterAccountName === null || (typeof raw.asterAccountName === 'string' && !raw.asterAccountName.trim())
    ? 'wick'
    : typeof raw.asterAccountName === 'string'
      ? raw.asterAccountName.trim()
      : '';
  if (!ACCOUNT_NAME_RE.test(rawName)) {
    throw new ContractError(400, 'invalid_account_name', '账户展示名须为 1–32 位字母、数字、_ 或 -');
  }

  const rawUser = typeof raw.asterUser === 'string' ? raw.asterUser.trim() : '';
  if (!ADDRESS_RE.test(rawUser) || /^0x0{40}$/i.test(rawUser)) {
    throw new ContractError(400, 'invalid_user', 'Aster 账户地址须为 0x 开头的 40 位十六进制地址');
  }

  const rawKey = typeof raw.asterPrivateKey === 'string' ? raw.asterPrivateKey.trim() : '';
  const normalizedKey = /^[0-9a-fA-F]{64}$/.test(rawKey) ? `0x${rawKey}` : rawKey;
  let derivedSigner: string;
  try {
    if (!PRIVATE_KEY_RE.test(normalizedKey)) throw new Error('format');
    derivedSigner = addressOf(normalizedKey).toLowerCase();
  } catch {
    throw new ContractError(400, 'invalid_key', 'Aster API 私钥格式无效：须为 64 位十六进制（可带 0x）');
  }

  if (raw.asterSigner !== undefined && raw.asterSigner !== null && !(typeof raw.asterSigner === 'string' && !raw.asterSigner.trim())) {
    const rawSigner = typeof raw.asterSigner === 'string' ? raw.asterSigner.trim() : '';
    if (!ADDRESS_RE.test(rawSigner)) {
      throw new ContractError(400, 'invalid_signer', 'Aster API 钱包地址（signer）须为 0x 开头的 40 位十六进制地址');
    }
    if (rawSigner.toLowerCase() !== derivedSigner) {
      throw new ContractError(400, 'signer_mismatch', '填写的 API 钱包地址（signer）与私钥推导出的地址不一致');
    }
  }

  let aster: AsterCredentials;
  try {
    aster = parseAsterCredentials(
      { user: rawUser, signer: derivedSigner, privateKey: normalizedKey },
      'Aster 接针专用账户',
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : 'Aster 凭据无效';
    throw new ContractError(400, 'invalid_aster_credentials', msg);
  }

  if (raw.binanceSource !== 'oil' && raw.binanceSource !== 'dedicated') {
    throw new ContractError(400, 'invalid_binance_source', 'Binance 对冲腿来源只能是 oil 或 dedicated');
  }

  let stored: AsterWickStoredCredentials;
  if (raw.binanceSource === 'oil') {
    const hasExtraBn = ['binanceAccountId', 'binanceAccountMode', 'binanceApiKey', 'binanceApiSecret'].some(
      key => raw[key] !== undefined && raw[key] !== null && !(typeof raw[key] === 'string' && !raw[key].trim()),
    );
    if (hasExtraBn) {
      throw new ContractError(400, 'unexpected_binance_fields', '复用 oil Binance 时无需填写独立 Binance 账户或密钥字段');
    }
    stored = {
      version: 1,
      asterAccountName: rawName,
      aster,
      binanceSource: 'oil',
      updatedAt: (options.now ?? Date.now)(),
    };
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
    stored = {
      version: 1,
      asterAccountName: rawName,
      aster,
      binanceSource: 'dedicated',
      binance: {
        accountId,
        accountMode: accountMode as AsterWickBinanceMode,
        apiKey,
        apiSecret,
      },
      updatedAt: (options.now ?? Date.now)(),
    };
  }

  checkStoredCredentialsConflicts(stored, conflicts);
  return stored;
}
