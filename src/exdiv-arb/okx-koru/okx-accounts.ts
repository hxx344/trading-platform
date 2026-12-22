// OKX 原生全仓交易账户解析、多账户凭据池 0600 落盘、L207 文件身份核验与同/多 UID 唯一写者锁。
// 明确隔离资产总账只读 OKX Key；仅允许全仓（cross）账户用于本模块交易；无损兼容一期 v1 单户与二期 v2 凭据池文件。
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { anySignal } from '../../any-signal.mjs';
import { ContractError, exactSecretKeys, type AccountBinding } from '../../contracts.ts';
import { isRecord } from '../../live/http.ts';
import {
  OKX_SAVE_INTERVAL_MS,
  OKX_USER_ID,
  OkxAccountDenied,
  maskOkx,
} from '../../live/okx-account.ts';
import { holdAccountLocks } from '../../live/setup.ts';
import {
  sameLiveCredentials,
  validCredentials,
  validPassphrase,
  type LiveCredentials,
} from '../../live/values.ts';
import { OkxReadOnlyKeyError, type OkxKoruClient } from './okx-client.ts';
import {
  EXDIV_OKX_ACCOUNT_FILE,
  MAX_POOL_DEDICATED_ACCOUNTS,
  type OkxKoruAccountSource,
  type OkxKoruAccountSourceInfo,
  type OkxKoruAccountView,
  type OkxKoruBalanceSummary,
  type OkxKoruNativeAccountSnapshot,
  type OkxKoruUidLock,
  type OkxPosMode,
} from './types.ts';

export const READ_ONLY_ASSET_NOTE =
  '资产总账 OKX Key 为只读用途，永不用于本模块交易；本策略仅支持全仓（cross）模式的主/子账户交易 API Key。';

const MAX_ACCOUNT_FILE_BYTES = 65_536;
const VERIFY_TIMEOUT_MS = 20_000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const API_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const API_SECRET_RE = /^[\x21-\x7e]{1,256}$/;
const ACCOUNT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_DEDICATED_ACCOUNT_ID = 'dedicated';
const DEFAULT_DEDICATED_LABEL = '专用全仓账户';
const RESERVED_SLOT_IDS = new Set(['slot-native', 'slot-oil']);

/** 进程级同 UID 互斥锁表（Windows/非 Linux 主锁；Linux 上同时叠加抽象套接字跨进程锁）。 */
const PROCESS_UID_LOCKS = new Map<string, symbol>();

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const statStamp = (st: BigStat): string => `${st.dev}:${st.ino}:${st.mode}:${st.mtimeNs}:${st.size}`;

function identityOf(file: string): string {
  try {
    return statStamp(lstatSync(file, { bigint: true }));
  } catch {
    return '';
  }
}

interface SavedDedicatedOkx {
  userId: string;
  mainUid?: string | null;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: 'cross';
  posMode: OkxPosMode;
  credentialVersion: number;
  savedAt: string;
  warnings?: string[];
}

interface SavedDedicatedPoolEntry {
  accountId: string;
  label: string;
  userId: string;
  mainUid: string | null;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: 'cross';
  posMode: OkxPosMode;
  credentialVersion: number;
  savedAt: string;
  warnings?: string[];
}

interface SavedDedicatedPoolFile {
  schemaVersion: 2;
  fileRevision: number;
  updatedAt: string;
  accounts: SavedDedicatedPoolEntry[];
}

interface SavedDedicatedPoolState {
  format: 'v1' | 'v2';
  fileRevision: number;
  updatedAt: string;
  accounts: SavedDedicatedPoolEntry[];
}

export interface DedicatedOkxEntryMeta {
  accountId: string;
  label: string;
  uid: string;
  mainUid: string | null;
  uidMasked: string;
  apiKeyMasked: string;
  posMode: OkxPosMode;
  savedAt: string;
  credentialVersion: number;
  warnings: string[];
}

export type PlatformOkxSourceInspection = OkxKoruAccountSourceInfo & { uid: string | null };

export interface PlatformOkxSourcesInspection {
  native: PlatformOkxSourceInspection;
  oil: PlatformOkxSourceInspection;
}

export interface ResolveOkxEntryInput {
  accountId: string;
  kind: OkxKoruAccountSource;
  expectedUid?: string;
}

export interface AddDedicatedOkxEntryInput {
  accountId: string;
  label: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  existingUids: ReadonlySet<string>;
  canMutate?: () => void;
}

export interface RotateDedicatedOkxEntryInput {
  accountId: string;
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  expectedUid: string;
  canMutate?: () => void;
}

export interface DedicatedOkxMutationResult {
  accountId: string;
  label: string;
  uid: string;
  mainUid: string | null;
  posMode: OkxPosMode;
  savedAt: string;
  warnings: string[];
}

export interface ResolvedOkxAccount {
  source: OkxKoruAccountSource;
  accountId?: string;
  label?: string;
  uid: string;
  mainUid?: string | null;
  uidMasked: string;
  apiKeyMasked: string | null;
  accountMode: 'cross';
  posMode: OkxPosMode | null;
  credentials: LiveCredentials;
  savedAt: string | null;
  /** 发单/签名前立即复核 L207 文件身份或来源有效性与凭据一致性，异常则抛错阻断发送。 */
  assertStillValid: () => void;
}

export interface SaveDedicatedOkxOptions {
  existingUids?: ReadonlySet<string>;
  canMutate?: () => void;
  onCommitted?: (entry: DedicatedOkxEntryMeta) => void;
}

export interface ResetDedicatedOkxOptions {
  canMutate?: () => void;
}

export interface OkxKoruAccountsOptions {
  dataDir: string;
  client: Pick<OkxKoruClient, 'verifyCredentials'>;
  now?: () => number;
  log?: (line: string) => void;
  assertWriter?: () => void;
  activePositionOrJob: () => boolean;
  nativeOkxAccount?: () => OkxKoruNativeAccountSnapshot | null;
  oilOkxBinding?: AccountBinding;
  oilOkxCredentials?: LiveCredentials;
  acquireUidLock?: (uid: string) => OkxKoruUidLock;
  acquireUidLocks?: (uids: readonly string[]) => OkxKoruUidLock;
}

export interface OkxKoruAccounts {
  resolve(source: OkxKoruAccountSource): ResolvedOkxAccount;
  tryResolve(source: OkxKoruAccountSource): ResolvedOkxAccount | null;
  peekUid(source: OkxKoruAccountSource): string | null;
  saveDedicated(body: unknown, signal: AbortSignal, opts?: SaveDedicatedOkxOptions): Promise<OkxKoruAccountView>;
  resetDedicated(activeSource?: OkxKoruAccountSource, opts?: ResetDedicatedOkxOptions): OkxKoruAccountView;
  view(
    activeSource: OkxKoruAccountSource,
    runtime?: { posMode?: OkxPosMode | null; balance?: OkxKoruBalanceSummary | null },
  ): OkxKoruAccountView;
  acquireUidLock(uid: string): Promise<OkxKoruUidLock>;
  listDedicatedEntries(): DedicatedOkxEntryMeta[];
  inspectPlatformSources(): PlatformOkxSourcesInspection;
  resolveEntry(entry: ResolveOkxEntryInput): ResolvedOkxAccount;
  tryResolveEntry(entry: ResolveOkxEntryInput): ResolvedOkxAccount | null;
  addDedicatedEntry(input: AddDedicatedOkxEntryInput, signal: AbortSignal): Promise<DedicatedOkxMutationResult>;
  rotateDedicatedEntry(input: RotateDedicatedOkxEntryInput, signal: AbortSignal): Promise<DedicatedOkxMutationResult>;
  updateDedicatedEntryLabel(accountId: string, label: string, canMutate?: () => void): Promise<void>;
  removeDedicatedEntry(accountId: string, canMutate?: () => void): Promise<boolean>;
  acquireUidLocks(uids: readonly string[]): Promise<OkxKoruUidLock>;
}

function parseWarnings(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('invalid_saved_dedicated_okx');
  const warnings = raw
    .filter((w): w is string => typeof w === 'string')
    .map(w => w.slice(0, 200))
    .slice(0, 5);
  return warnings.length > 0 ? warnings : undefined;
}

function parseOptionalSavedMainUid(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !OKX_USER_ID.test(raw)) {
    throw new Error('invalid_saved_dedicated_okx');
  }
  return raw;
}

function parseV1Dedicated(raw: Record<string, unknown>): SavedDedicatedPoolState {
  if (
    typeof raw.userId !== 'string' || !OKX_USER_ID.test(raw.userId)
    || typeof raw.apiKey !== 'string' || !API_KEY_RE.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET_RE.test(raw.apiSecret)
    || !validPassphrase(raw.passphrase)
    || raw.accountMode !== 'cross'
    || (raw.posMode !== 'one-way' && raw.posMode !== 'hedge')
    || typeof raw.credentialVersion !== 'number' || !Number.isSafeInteger(raw.credentialVersion) || raw.credentialVersion < 1
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))
  ) {
    throw new Error('invalid_saved_dedicated_okx');
  }
  const mainUid = parseOptionalSavedMainUid(raw.mainUid);
  const warnings = parseWarnings(raw.warnings);
  return {
    format: 'v1',
    fileRevision: raw.credentialVersion,
    updatedAt: raw.savedAt,
    accounts: [{
      accountId: DEFAULT_DEDICATED_ACCOUNT_ID,
      label: DEFAULT_DEDICATED_LABEL,
      userId: raw.userId,
      mainUid,
      apiKey: raw.apiKey,
      apiSecret: raw.apiSecret,
      passphrase: raw.passphrase,
      accountMode: 'cross',
      posMode: raw.posMode,
      credentialVersion: raw.credentialVersion,
      savedAt: raw.savedAt,
      ...(warnings ? { warnings } : {}),
    }],
  };
}

function parseV2DedicatedPool(raw: Record<string, unknown>): SavedDedicatedPoolState {
  if (
    raw.schemaVersion !== 2
    || typeof raw.fileRevision !== 'number' || !Number.isSafeInteger(raw.fileRevision) || raw.fileRevision < 0
    || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))
    || !Array.isArray(raw.accounts)
    || raw.accounts.length > MAX_POOL_DEDICATED_ACCOUNTS
  ) {
    throw new Error('invalid_saved_dedicated_okx');
  }

  const accounts: SavedDedicatedPoolEntry[] = [];
  const seenAccountIds = new Set<string>();
  const seenUserIds = new Set<string>();

  for (const item of raw.accounts) {
    if (!isRecord(item)) throw new Error('invalid_saved_dedicated_okx');
    const accountId = typeof item.accountId === 'string' ? item.accountId : '';
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    if (
      !ACCOUNT_ID_RE.test(accountId)
      || RESERVED_SLOT_IDS.has(accountId)
      || !label || label.length > 64 || CONTROL_CHAR_RE.test(label)
      || typeof item.userId !== 'string' || !OKX_USER_ID.test(item.userId)
      || typeof item.apiKey !== 'string' || !API_KEY_RE.test(item.apiKey)
      || typeof item.apiSecret !== 'string' || !API_SECRET_RE.test(item.apiSecret)
      || !validPassphrase(item.passphrase)
      || item.accountMode !== 'cross'
      || (item.posMode !== 'one-way' && item.posMode !== 'hedge')
      || typeof item.credentialVersion !== 'number' || !Number.isSafeInteger(item.credentialVersion) || item.credentialVersion < 1
      || typeof item.savedAt !== 'string' || !Number.isFinite(Date.parse(item.savedAt))
    ) {
      throw new Error('invalid_saved_dedicated_okx');
    }
    if (seenAccountIds.has(accountId) || seenUserIds.has(item.userId)) {
      throw new Error('invalid_saved_dedicated_okx');
    }
    seenAccountIds.add(accountId);
    seenUserIds.add(item.userId);
    const mainUid = parseOptionalSavedMainUid(item.mainUid);
    const warnings = parseWarnings(item.warnings);
    accounts.push({
      accountId,
      label,
      userId: item.userId,
      mainUid,
      apiKey: item.apiKey,
      apiSecret: item.apiSecret,
      passphrase: item.passphrase,
      accountMode: 'cross',
      posMode: item.posMode,
      credentialVersion: item.credentialVersion,
      savedAt: item.savedAt,
      ...(warnings ? { warnings } : {}),
    });
  }

  return {
    format: 'v2',
    fileRevision: raw.fileRevision,
    updatedAt: raw.updatedAt,
    accounts,
  };
}

function parseDedicatedFile(content: string): SavedDedicatedPoolState {
  const parsed: unknown = JSON.parse(content);
  if (!isRecord(parsed)) throw new Error('invalid_saved_dedicated_okx');
  if ('schemaVersion' in parsed && parsed.schemaVersion !== undefined) {
    if (parsed.schemaVersion === 2) return parseV2DedicatedPool(parsed);
    throw new Error('invalid_saved_dedicated_okx');
  }
  return parseV1Dedicated(parsed);
}

function serializeV1Single(entry: SavedDedicatedPoolEntry): string {
  const payload: SavedDedicatedOkx = {
    userId: entry.userId,
    ...(entry.mainUid ? { mainUid: entry.mainUid } : {}),
    apiKey: entry.apiKey,
    apiSecret: entry.apiSecret,
    passphrase: entry.passphrase,
    accountMode: 'cross',
    posMode: entry.posMode,
    credentialVersion: entry.credentialVersion,
    savedAt: entry.savedAt,
    ...(entry.warnings && entry.warnings.length > 0 ? { warnings: entry.warnings.slice(0, 5) } : {}),
  };
  return `${JSON.stringify(payload)}\n`;
}

function serializeV2Pool(state: SavedDedicatedPoolState): string {
  const payload: SavedDedicatedPoolFile = {
    schemaVersion: 2,
    fileRevision: state.fileRevision,
    updatedAt: state.updatedAt,
    accounts: state.accounts.map(entry => ({
      accountId: entry.accountId,
      label: entry.label,
      userId: entry.userId,
      mainUid: entry.mainUid,
      apiKey: entry.apiKey,
      apiSecret: entry.apiSecret,
      passphrase: entry.passphrase,
      accountMode: 'cross',
      posMode: entry.posMode,
      credentialVersion: entry.credentialVersion,
      savedAt: entry.savedAt,
      ...(entry.warnings && entry.warnings.length > 0 ? { warnings: entry.warnings.slice(0, 5) } : {}),
    })),
  };
  return `${JSON.stringify(payload)}\n`;
}

function readDedicatedFile(file: string, expectedIdentity: string): { saved: SavedDedicatedPoolState | null; problem: string } {
  if (!expectedIdentity) return { saved: null, problem: '' };
  const invalid = { saved: null, problem: '保存的 OKX 专户文件无效（非普通文件、符号链接或体积超限），已忽略；请重新保存。' };
  const changed = { saved: null, problem: 'OKX 专户文件正在变更，已停用内存密钥；请稍后刷新或重新保存。' };
  let fd: number | undefined;
  let content = '';
  try {
    const link = lstatSync(file, { bigint: true });
    if (link.isSymbolicLink() || !link.isFile()) return invalid;
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
    const meta = fstatSync(fd, { bigint: true });
    if (statStamp(meta) !== expectedIdentity) return changed;
    if (!meta.isFile() || meta.size > MAX_ACCOUNT_FILE_BYTES) return invalid;
    if (process.platform !== 'win32' && (meta.mode & 0o077n) !== 0n) {
      return { saved: null, problem: '保存的 OKX 专户文件权限不是 600，已忽略；请修正权限后重新保存。' };
    }
    const buf = Buffer.alloc(MAX_ACCOUNT_FILE_BYTES + 1);
    let len = 0;
    for (let n: number; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0;) {
      len += n;
    }
    if (len > MAX_ACCOUNT_FILE_BYTES) return invalid;
    content = buf.toString('utf8', 0, len);
    if (identityOf(file) !== expectedIdentity) return changed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return invalid;
    return changed;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  try {
    return { saved: parseDedicatedFile(content), problem: '' };
  } catch {
    return { saved: null, problem: '保存的 OKX 专户文件内容无效，已忽略；请重新保存。' };
  }
}

async function atomicWriteDedicatedFile(
  file: string,
  content: string,
  expectedIdentity: string,
  beforeCommit: () => void,
): Promise<string> {
  if (Buffer.byteLength(content, 'utf8') > MAX_ACCOUNT_FILE_BYTES) {
    throw new ContractError(400, 'okx_account', 'OKX 专户凭据池文件体积超出上限，未写入');
  }
  const tmp = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    const written = statStamp(await handle.stat({ bigint: true }));
    await handle.close();
    handle = null;
    if (identityOf(file) !== expectedIdentity) {
      throw new ContractError(409, 'okx_account_changed', 'OKX 专户文件在核对期间发生改动，未写入；请刷新后重试');
    }
    beforeCommit();
    await rename(tmp, file);
    // rename 后以目标路径真实 lstat 作为 L207 基线（兼容部分平台 rename 更新 ctime/mtime）
    return identityOf(file) || written;
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(tmp).catch(() => undefined);
  }
}

function validateDedicatedAccountId(raw: string): string {
  const accountId = typeof raw === 'string' ? raw.trim() : '';
  if (!ACCOUNT_ID_RE.test(accountId) || RESERVED_SLOT_IDS.has(accountId)) {
    throw new ContractError(400, 'okx_account', '专户 accountId 格式无效或使用了保留槽位名称');
  }
  return accountId;
}

function validateDedicatedLabel(raw: string): string {
  const label = typeof raw === 'string' ? raw.trim() : '';
  if (!label || label.length > 32 || CONTROL_CHAR_RE.test(label)) {
    throw new ContractError(400, 'okx_account', '账户标签须为 1–32 个可见字符，不含控制字符');
  }
  return label;
}

function validateCredentialTriplet(rawApiKey: unknown, rawApiSecret: unknown, rawPassphrase: unknown): {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
} {
  const apiKey = typeof rawApiKey === 'string' ? rawApiKey.trim() : '';
  const apiSecret = typeof rawApiSecret === 'string' ? rawApiSecret.trim() : '';
  if (!API_KEY_RE.test(apiKey)) {
    throw new ContractError(400, 'okx_account', 'API Key 须为 1–128 位可打印字符，不含空格');
  }
  if (!API_SECRET_RE.test(apiSecret)) {
    throw new ContractError(400, 'okx_account', 'API Secret 须为 1–256 位可打印字符，不含空格');
  }
  if (!validPassphrase(rawPassphrase)) {
    throw new ContractError(400, 'okx_account', 'Passphrase 须为 8–128 位可打印字符，且首尾不能有空格');
  }
  return { apiKey, apiSecret, passphrase: rawPassphrase };
}

function primaryDedicatedEntry(pool: SavedDedicatedPoolState | null): SavedDedicatedPoolEntry | null {
  if (!pool || pool.accounts.length === 0) return null;
  return pool.accounts.find(a => a.accountId === DEFAULT_DEDICATED_ACCOUNT_ID) ?? pool.accounts[0] ?? null;
}

function maxCredentialVersion(pool: SavedDedicatedPoolState | null, floor: number): number {
  let maxVer = floor;
  if (pool) {
    for (const entry of pool.accounts) {
      if (entry.credentialVersion > maxVer) maxVer = entry.credentialVersion;
    }
  }
  return maxVer;
}

export function createOkxKoruAccounts(options: OkxKoruAccountsOptions): OkxKoruAccounts {
  const {
    dataDir,
    client,
    now = Date.now,
    log = () => {},
    activePositionOrJob,
    nativeOkxAccount,
    oilOkxBinding,
    oilOkxCredentials,
  } = options;

  const file = join(dataDir, EXDIV_OKX_ACCOUNT_FILE);
  let seen = identityOf(file);
  const initial = readDedicatedFile(file, seen);
  let poolState: SavedDedicatedPoolState | null = initial.saved;
  let problem = initial.problem;
  let revokedByChange = false;
  let fileRevision = poolState?.fileRevision ?? 0;
  let epoch = maxCredentialVersion(poolState, 0);
  let lastSaveAt = -Infinity;
  let saving = false;
  let mutatingCount = 0;
  let saveQueue: Promise<unknown> = Promise.resolve();

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = saveQueue.then(fn, fn);
    saveQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * L207 文件身份核验：
   * - 每次读写/签名均核对 dev:ino:mode:mtimeNs:size；
   * - 若已加载密钥期间文件被删除、替换、改权或修改，立即清空全池专户内存密钥（吊销）；
   * - 启动空目录后续仅通过写路径接纳，或删除后重新建档。
   */
  function verifyDedicatedIdentity(): SavedDedicatedPoolState | null {
    if (saving) {
      if (identityOf(file) !== seen) return null;
      return poolState;
    }
    const current = identityOf(file);
    if (current === seen) return poolState;

    const had = poolState;
    seen = current;
    if (had !== null && had.accounts.length > 0) {
      // 曾持有有效内存密钥，磁盘身份发生任何变化（删/改/换/权限变动）立即清空全池专户内存密钥（L207）
      poolState = null;
      revokedByChange = current !== '';
      problem = current === ''
        ? ''
        : 'OKX 专户凭据池文件身份已发生变更（L207），已立即清空全池专户内存密钥，请核实后重新保存。';
      if (problem) log(`除息 OKX 原生：${problem}`);
      return null;
    }

    if (current === '') {
      poolState = null;
      revokedByChange = false;
      problem = '';
      return null;
    }

    if (revokedByChange) {
      return null;
    }

    const loaded = readDedicatedFile(file, current);
    poolState = loaded.saved;
    problem = loaded.problem;
    if (poolState) {
      fileRevision = Math.max(fileRevision, poolState.fileRevision);
      epoch = maxCredentialVersion(poolState, epoch);
    }
    return poolState;
  }

  async function verifyRemoteCredentials(creds: LiveCredentials, signal: AbortSignal) {
    const verifySignal = anySignal([signal], VERIFY_TIMEOUT_MS);
    try {
      const verified = await client.verifyCredentials(creds, verifySignal);
      if (!OKX_USER_ID.test(verified.uid)) {
        throw new ContractError(503, 'okx_unavailable', '暂时无法向 OKX 核实账户 UID，请稍后重试');
      }
      return verified;
    } catch (err) {
      if (err instanceof ContractError) throw err;
      if (err instanceof OkxReadOnlyKeyError) throw new ContractError(400, 'read_only_key_rejected', err.message);
      if (err instanceof OkxAccountDenied) throw new ContractError(400, 'okx_denied', err.message);
      const msg = err instanceof Error && /^暂时无法/.test(err.message)
        ? err.message.slice(0, 160)
        : '暂时无法向 OKX 核实专户凭据，请稍后重试';
      throw new ContractError(503, 'okx_unavailable', msg);
    }
  }

  function inspectDedicated(): OkxKoruAccountSourceInfo {
    const cur = primaryDedicatedEntry(verifyDedicatedIdentity());
    if (!cur) {
      return {
        available: true,
        configured: false,
        crossOnlyOk: false,
        uidMasked: null,
        apiKeyMasked: null,
        accountMode: null,
        savedAt: null,
        error: problem || null,
      };
    }
    return {
      available: true,
      configured: true,
      crossOnlyOk: true,
      uidMasked: maskOkx(cur.userId),
      apiKeyMasked: maskOkx(cur.apiKey),
      accountMode: 'cross',
      savedAt: cur.savedAt,
      error: null,
    };
  }

  function inspectNative(): { info: OkxKoruAccountSourceInfo; snap: OkxKoruNativeAccountSnapshot | null } {
    const snap = nativeOkxAccount?.() ?? null;
    if (!snap) {
      return {
        snap: null,
        info: {
          available: Boolean(nativeOkxAccount),
          configured: false,
          crossOnlyOk: false,
          uidMasked: null,
          apiKeyMasked: null,
          accountMode: null,
          savedAt: null,
          error: null,
        },
      };
    }
    const credsOk = OKX_USER_ID.test(snap.uid) && validCredentials(snap.credentials) && validPassphrase(snap.credentials.passphrase);
    const crossOk = snap.accountMode === 'cross';
    let error: string | null = null;
    if (!crossOk) {
      error = `平台交易账户（native）当前为${snap.accountMode === 'isolated' ? '逐仓（isolated）' : '非全仓'}模式，本策略仅支持全仓（cross）账户`;
    } else if (!credsOk) {
      error = '平台交易账户（native）OKX 凭据不完整或格式无效';
    }
    return {
      snap,
      info: {
        available: true,
        configured: true,
        crossOnlyOk: crossOk && credsOk,
        uidMasked: maskOkx(snap.uid),
        apiKeyMasked: maskOkx(snap.credentials.apiKey),
        accountMode: snap.accountMode,
        savedAt: snap.savedAt,
        error,
      },
    };
  }

  function inspectOil(): OkxKoruAccountSourceInfo {
    if (!oilOkxBinding || !oilOkxCredentials) {
      return {
        available: false,
        configured: false,
        crossOnlyOk: false,
        uidMasked: null,
        apiKeyMasked: null,
        accountMode: null,
        savedAt: null,
        error: null,
      };
    }
    const mode = oilOkxBinding.accountMode === 'cross' || oilOkxBinding.accountMode === 'isolated'
      ? oilOkxBinding.accountMode
      : null;
    const credsOk = OKX_USER_ID.test(oilOkxBinding.accountId)
      && validCredentials(oilOkxCredentials)
      && validPassphrase(oilOkxCredentials.passphrase);
    const crossOk = mode === 'cross';
    let error: string | null = null;
    if (!crossOk) {
      error = `托管 OKX 账户（oil）当前为${mode === 'isolated' ? '逐仓（isolated）' : '非全仓'}模式，本策略仅支持全仓（cross）账户`;
    } else if (!credsOk) {
      error = '托管 OKX 账户（oil）凭据不完整或格式无效';
    }
    return {
      available: true,
      configured: true,
      crossOnlyOk: crossOk && credsOk,
      uidMasked: maskOkx(oilOkxBinding.accountId),
      apiKeyMasked: maskOkx(oilOkxCredentials.apiKey),
      accountMode: mode,
      savedAt: null,
      error,
    };
  }

  function buildDedicatedResolved(entry: SavedDedicatedPoolEntry): ResolvedOkxAccount {
    const snapshotCreds: LiveCredentials = {
      apiKey: entry.apiKey,
      apiSecret: entry.apiSecret,
      passphrase: entry.passphrase,
    };
    const expectedAccountId = entry.accountId;
    const expectedUid = entry.userId;
    return {
      source: 'dedicated',
      accountId: entry.accountId,
      label: entry.label,
      uid: entry.userId,
      mainUid: entry.mainUid,
      uidMasked: maskOkx(entry.userId) ?? '***',
      apiKeyMasked: maskOkx(entry.apiKey),
      accountMode: 'cross',
      posMode: entry.posMode,
      credentials: { ...snapshotCreds },
      savedAt: entry.savedAt,
      assertStillValid() {
        const latestPool = verifyDedicatedIdentity();
        const latest = latestPool?.accounts.find(a => a.accountId === expectedAccountId) ?? null;
        if (!latest || latest.userId !== expectedUid || !sameLiveCredentials(latest, snapshotCreds)) {
          throw new ContractError(409, 'okx_account_revoked', 'OKX 专户凭据已失效或文件身份变更（L207），拒绝发送');
        }
      },
    };
  }

  function buildNativeResolved(accountId = 'slot-native', expectedUid?: string): ResolvedOkxAccount {
    const { info, snap } = inspectNative();
    if (!snap) {
      throw new ContractError(409, 'account_not_configured', '平台交易账户（native）尚未配置 OKX 账户');
    }
    if (snap.accountMode !== 'cross') {
      throw new ContractError(
        409,
        'okx_not_cross',
        info.error ?? '平台交易账户（native）不是全仓模式，本策略仅支持全仓（cross）账户',
      );
    }
    if (!info.crossOnlyOk) {
      throw new ContractError(409, 'account_not_configured', info.error ?? '平台交易账户（native）OKX 凭据无效');
    }
    if (expectedUid !== undefined && snap.uid !== expectedUid) {
      throw new ContractError(409, 'okx_account_changed', '平台交易账户（native）的真实 UID 已变更，拒绝使用');
    }
    const snapshotCreds: LiveCredentials = { ...snap.credentials };
    const pinnedUid = snap.uid;
    return {
      source: 'native',
      accountId,
      label: '平台原生 OKX 账户',
      uid: snap.uid,
      mainUid: null,
      uidMasked: maskOkx(snap.uid) ?? '***',
      apiKeyMasked: maskOkx(snap.credentials.apiKey),
      accountMode: 'cross',
      posMode: null,
      credentials: { ...snapshotCreds },
      savedAt: snap.savedAt,
      assertStillValid() {
        const latest = nativeOkxAccount?.() ?? null;
        if (!latest || latest.uid !== pinnedUid || latest.accountMode !== 'cross' || !sameLiveCredentials(latest.credentials, snapshotCreds)) {
          throw new ContractError(409, 'okx_account_revoked', '平台交易账户（native）OKX 凭据已变更或失效，拒绝发送');
        }
      },
    };
  }

  function buildOilResolved(accountId = 'slot-oil', expectedUid?: string): ResolvedOkxAccount {
    const oilInfo = inspectOil();
    if (!oilOkxBinding || !oilOkxCredentials) {
      throw new ContractError(409, 'account_not_configured', '平台未配置托管 OKX 账户（oil）');
    }
    if (oilOkxBinding.accountMode !== 'cross') {
      throw new ContractError(
        409,
        'okx_not_cross',
        oilInfo.error ?? '托管 OKX 账户（oil）不是全仓模式，本策略仅支持全仓（cross）账户',
      );
    }
    if (!oilInfo.crossOnlyOk) {
      throw new ContractError(409, 'account_not_configured', oilInfo.error ?? '托管 OKX 账户（oil）凭据无效');
    }
    if (expectedUid !== undefined && oilOkxBinding.accountId !== expectedUid) {
      throw new ContractError(409, 'okx_account_changed', '托管 OKX 账户（oil）的真实 UID 已变更，拒绝使用');
    }
    const snapshotCreds: LiveCredentials = { ...oilOkxCredentials };
    const pinnedUid = oilOkxBinding.accountId;
    return {
      source: 'oil',
      accountId,
      label: '托管 OKX 账户',
      uid: oilOkxBinding.accountId,
      mainUid: null,
      uidMasked: maskOkx(oilOkxBinding.accountId) ?? '***',
      apiKeyMasked: maskOkx(oilOkxCredentials.apiKey),
      accountMode: 'cross',
      posMode: null,
      credentials: { ...snapshotCreds },
      savedAt: null,
      assertStillValid() {
        if (oilOkxBinding.accountMode !== 'cross') {
          throw new ContractError(409, 'okx_not_cross', '托管 OKX 账户（oil）不是全仓模式');
        }
        if (oilOkxBinding.accountId !== pinnedUid || !sameLiveCredentials(oilOkxCredentials, snapshotCreds)) {
          throw new ContractError(409, 'okx_account_revoked', '托管 OKX 账户（oil）凭据已变更或失效，拒绝发送');
        }
      },
    };
  }

  function resolve(source: OkxKoruAccountSource): ResolvedOkxAccount {
    if (source === 'dedicated') {
      const cur = primaryDedicatedEntry(verifyDedicatedIdentity());
      if (!cur) {
        throw new ContractError(
          409,
          'account_not_configured',
          problem || '尚未配置可用的 OKX 专用全仓账户，请先录入并核验专用 API Key',
        );
      }
      return buildDedicatedResolved(cur);
    }
    if (source === 'native') {
      return buildNativeResolved('slot-native');
    }
    return buildOilResolved('slot-oil');
  }

  function tryResolve(source: OkxKoruAccountSource): ResolvedOkxAccount | null {
    try {
      return resolve(source);
    } catch {
      return null;
    }
  }

  function peekUid(source: OkxKoruAccountSource): string | null {
    return tryResolve(source)?.uid ?? null;
  }

  function listDedicatedEntries(): DedicatedOkxEntryMeta[] {
    const curPool = verifyDedicatedIdentity();
    if (!curPool) return [];
    return curPool.accounts.map(entry => ({
      accountId: entry.accountId,
      label: entry.label,
      uid: entry.userId,
      mainUid: entry.mainUid,
      uidMasked: maskOkx(entry.userId) ?? '***',
      apiKeyMasked: maskOkx(entry.apiKey) ?? '***',
      posMode: entry.posMode,
      savedAt: entry.savedAt,
      credentialVersion: entry.credentialVersion,
      warnings: [...(entry.warnings ?? [])],
    }));
  }

  function inspectPlatformSources(): PlatformOkxSourcesInspection {
    const nativeInspected = inspectNative();
    const nativeUid = nativeInspected.snap && OKX_USER_ID.test(nativeInspected.snap.uid)
      ? nativeInspected.snap.uid
      : null;
    const oilInfo = inspectOil();
    const oilUid = oilOkxBinding && oilOkxCredentials && OKX_USER_ID.test(oilOkxBinding.accountId)
      ? oilOkxBinding.accountId
      : null;
    return {
      native: { ...nativeInspected.info, uid: nativeUid },
      oil: { ...oilInfo, uid: oilUid },
    };
  }

  function resolveEntry(entry: ResolveOkxEntryInput): ResolvedOkxAccount {
    if (entry.kind === 'dedicated') {
      const curPool = verifyDedicatedIdentity();
      if (!curPool) {
        if (seen !== '') {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件已失效或变更（L207），请核实后重新保存',
          );
        }
        throw new ContractError(
          409,
          'account_not_configured',
          problem || '尚未配置可用的 OKX 专用全仓账户，请先录入并核验专用 API Key',
        );
      }
      const found = curPool.accounts.find(a => a.accountId === entry.accountId) ?? null;
      if (!found) {
        throw new ContractError(409, 'account_not_found', `凭据池中未找到 OKX 专户 ${entry.accountId}`);
      }
      if (entry.expectedUid !== undefined && found.userId !== entry.expectedUid) {
        throw new ContractError(409, 'okx_account_changed', `OKX 专户 ${entry.accountId} 的真实 UID 已变更，拒绝使用`);
      }
      return buildDedicatedResolved(found);
    }
    if (entry.kind === 'native') {
      return buildNativeResolved(entry.accountId || 'slot-native', entry.expectedUid);
    }
    return buildOilResolved(entry.accountId || 'slot-oil', entry.expectedUid);
  }

  function tryResolveEntry(entry: ResolveOkxEntryInput): ResolvedOkxAccount | null {
    try {
      return resolveEntry(entry);
    } catch {
      return null;
    }
  }

  function view(
    activeSource: OkxKoruAccountSource,
    runtime?: { posMode?: OkxPosMode | null; balance?: OkxKoruBalanceSummary | null },
  ): OkxKoruAccountView {
    const dedicated = inspectDedicated();
    const native = inspectNative().info;
    const oil = inspectOil();
    const sources = { dedicated, native, oil };
    const active = sources[activeSource];
    const resolved = tryResolve(activeSource);
    const posMode = runtime?.posMode ?? resolved?.posMode ?? null;

    return {
      activeSource,
      ready: active.configured && active.crossOnlyOk && resolved !== null,
      uidMasked: active.uidMasked,
      apiKeyMasked: active.apiKeyMasked,
      posMode,
      accountMode: active.accountMode,
      error: active.error,
      readOnlyAssetNote: READ_ONLY_ASSET_NOTE,
      sources,
      balance: runtime?.balance ?? null,
    };
  }

  async function saveDedicated(
    body: unknown,
    signal: AbortSignal,
    opts?: SaveDedicatedOkxOptions,
  ): Promise<OkxKoruAccountView> {
    mutatingCount++;
    try {
      return await serial(async () => {
        const raw = exactSecretKeys(body, ['apiKey', 'apiSecret', 'passphrase'], ['accountMode']);
        if (raw.accountMode !== undefined && raw.accountMode !== 'cross') {
          throw new ContractError(400, 'okx_account', 'OKX 原生 1:3 策略专用账户仅支持全仓（cross）模式');
        }
        const { apiKey, apiSecret, passphrase } = validateCredentialTriplet(raw.apiKey, raw.apiSecret, raw.passphrase);

        options.assertWriter?.();
        opts?.canMutate?.();

        if (now() - lastSaveAt < OKX_SAVE_INTERVAL_MS) {
          throw new ContractError(429, 'okx_account_rate', 'OKX 专户保存过于频繁，请 3 秒后再试');
        }
        lastSaveAt = now();

        verifyDedicatedIdentity();
        if (activePositionOrJob()) {
          throw new ContractError(409, 'account_busy', '存在活跃持仓或未结束任务，禁止覆盖或更换当前在用 OKX 专户');
        }

        const verified = await verifyRemoteCredentials({ apiKey, apiSecret, passphrase }, signal);

        const refreshedPool = verifyDedicatedIdentity();
        const expectedIdentity = seen;
        const prevPoolState = refreshedPool
          ? {
              ...refreshedPool,
              accounts: refreshedPool.accounts.map(a => ({ ...a })),
            }
          : null;
        const prevSerialized = prevPoolState === null
          ? null
          : prevPoolState.format === 'v1' && prevPoolState.accounts.length === 1
            ? serializeV1Single(prevPoolState.accounts[0]!)
            : serializeV2Pool(prevPoolState);
        const prevFileRevision = fileRevision;
        const prevEpoch = epoch;
        const prevProblem = problem;
        const prevRevokedByChange = revokedByChange;

        const credentialVersion = maxCredentialVersion(refreshedPool, epoch) + 1;
        const savedAt = new Date(now()).toISOString();
        const warnings = verified.warnings.slice(0, 5);
        const existingDedicated = refreshedPool?.accounts.find(a => a.accountId === DEFAULT_DEDICATED_ACCOUNT_ID) ?? null;

        const hasExternalDuplicateUid = Boolean(
          opts?.existingUids
          && opts.existingUids.has(verified.uid)
          && existingDedicated?.userId !== verified.uid,
        );
        if (hasExternalDuplicateUid) {
          throw new ContractError(
            409,
            'duplicate_uid',
            `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
          );
        }

        const nextEntry: SavedDedicatedPoolEntry = {
          accountId: DEFAULT_DEDICATED_ACCOUNT_ID,
          label: existingDedicated?.label ?? DEFAULT_DEDICATED_LABEL,
          userId: verified.uid,
          mainUid: verified.mainUid,
          apiKey,
          apiSecret,
          passphrase,
          accountMode: 'cross',
          posMode: verified.posMode,
          credentialVersion,
          savedAt,
          ...(warnings.length > 0 ? { warnings } : {}),
        };

        const keepSingleV1 = refreshedPool === null
          || refreshedPool.format === 'v1'
          || (refreshedPool.accounts.length <= 1 && (!refreshedPool.accounts[0] || refreshedPool.accounts[0].accountId === DEFAULT_DEDICATED_ACCOUNT_ID));

        let nextState: SavedDedicatedPoolState;
        let serialized: string;
        if (keepSingleV1) {
          nextState = {
            format: 'v1',
            fileRevision: Math.max(fileRevision, credentialVersion),
            updatedAt: savedAt,
            accounts: [nextEntry],
          };
          serialized = serializeV1Single(nextEntry);
        } else {
          const otherAccounts = refreshedPool.accounts.filter(a => a.accountId !== DEFAULT_DEDICATED_ACCOUNT_ID);
          if (otherAccounts.some(a => a.userId === verified.uid)) {
            throw new ContractError(
              409,
              'duplicate_uid',
              `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
            );
          }
          if (!existingDedicated && refreshedPool.accounts.length >= MAX_POOL_DEDICATED_ACCOUNTS) {
            throw new ContractError(409, 'pool_full', `OKX 专户凭据池已达上限（最多 ${MAX_POOL_DEDICATED_ACCOUNTS} 个专户）`);
          }
          const nextAccounts = existingDedicated
            ? refreshedPool.accounts.map(a => (a.accountId === DEFAULT_DEDICATED_ACCOUNT_ID ? nextEntry : a))
            : [...refreshedPool.accounts, nextEntry];
          nextState = {
            format: 'v2',
            fileRevision: Math.max(fileRevision, refreshedPool.fileRevision) + 1,
            updatedAt: savedAt,
            accounts: nextAccounts,
          };
          serialized = serializeV2Pool(nextState);
        }

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            options.assertWriter?.();
            opts?.canMutate?.();
            if (activePositionOrJob()) {
              throw new ContractError(409, 'account_busy', '核验期间已有活跃持仓或任务启动，取消覆写 OKX 专户');
            }
            if (
              opts?.existingUids
              && opts.existingUids.has(verified.uid)
              && existingDedicated?.userId !== verified.uid
            ) {
              throw new ContractError(
                409,
                'duplicate_uid',
                `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
              );
            }
          });
          poolState = nextState;
          fileRevision = nextState.fileRevision;
          epoch = credentialVersion;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }

        if (opts?.onCommitted) {
          try {
            opts.onCommitted({
              accountId: nextEntry.accountId,
              label: nextEntry.label,
              uid: nextEntry.userId,
              mainUid: nextEntry.mainUid,
              uidMasked: maskOkx(nextEntry.userId) ?? '***',
              apiKeyMasked: maskOkx(nextEntry.apiKey) ?? '***',
              posMode: nextEntry.posMode,
              savedAt: nextEntry.savedAt,
              credentialVersion: nextEntry.credentialVersion,
              warnings,
            });
          } catch (dbErr) {
            saving = true;
            try {
              // R2-P2-2：若写库失败源于写者失租，严禁再触碰共享凭据磁盘文件
              options.assertWriter?.();
              if (prevSerialized === null) {
                try {
                  unlinkSync(file);
                } catch (unlinkErr) {
                  if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
                }
                poolState = null;
                seen = '';
              } else {
                const curId = seen;
                seen = await atomicWriteDedicatedFile(file, prevSerialized, curId, () => {
                  options.assertWriter?.();
                });
                poolState = prevPoolState;
              }
              fileRevision = prevFileRevision;
              epoch = prevEpoch;
              problem = prevProblem;
              revokedByChange = prevRevokedByChange;
            } catch {
              // 尽力回滚磁盘凭据文件（失租时跳过动盘），绝不掩盖原始写库异常
            } finally {
              saving = false;
            }
            throw dbErr;
          }
        }

        log(`除息 OKX 原生：已保存专用全仓账户（UID ${maskOkx(nextEntry.userId)}，持仓模式 ${nextEntry.posMode}）`);
        return view('dedicated', { posMode: nextEntry.posMode });
      });
    } finally {
      mutatingCount--;
    }
  }

  async function addDedicatedEntry(
    input: AddDedicatedOkxEntryInput,
    signal: AbortSignal,
  ): Promise<DedicatedOkxMutationResult> {
    mutatingCount++;
    try {
      return await serial(async () => {
        const accountId = validateDedicatedAccountId(input.accountId);
        const label = validateDedicatedLabel(input.label);
        const { apiKey, apiSecret, passphrase } = validateCredentialTriplet(
          input.apiKey,
          input.apiSecret,
          input.passphrase,
        );

        options.assertWriter?.();
        input.canMutate?.();

        const prePool = verifyDedicatedIdentity();
        if (seen !== '' && prePool === null) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件已失效或损坏（L207），请核实或重置后再添加',
          );
        }
        const preAccounts = prePool?.accounts ?? [];
        if (preAccounts.length >= MAX_POOL_DEDICATED_ACCOUNTS) {
          throw new ContractError(409, 'pool_full', `OKX 专户凭据池已达上限（最多 ${MAX_POOL_DEDICATED_ACCOUNTS} 个专户）`);
        }
        if (preAccounts.some(a => a.accountId === accountId)) {
          throw new ContractError(409, 'okx_account', `凭据池中已存在专户 ${accountId}`);
        }

        const verified = await verifyRemoteCredentials({ apiKey, apiSecret, passphrase }, signal);

        const refreshedPool = verifyDedicatedIdentity();
        if (seen !== '' && refreshedPool === null) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件在核验期间失效或变更（L207），未写入',
          );
        }
        const baseAccounts = refreshedPool?.accounts ?? [];
        if (baseAccounts.length >= MAX_POOL_DEDICATED_ACCOUNTS) {
          throw new ContractError(409, 'pool_full', `OKX 专户凭据池已达上限（最多 ${MAX_POOL_DEDICATED_ACCOUNTS} 个专户）`);
        }
        if (baseAccounts.some(a => a.accountId === accountId)) {
          throw new ContractError(409, 'okx_account', `凭据池中已存在专户 ${accountId}`);
        }
        if (input.existingUids.has(verified.uid) || baseAccounts.some(a => a.userId === verified.uid)) {
          throw new ContractError(
            409,
            'duplicate_uid',
            `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
          );
        }

        const expectedIdentity = seen;
        const credentialVersion = maxCredentialVersion(refreshedPool, epoch) + 1;
        const nextFileRevision = Math.max(fileRevision, refreshedPool?.fileRevision ?? 0) + 1;
        const savedAt = new Date(now()).toISOString();
        const warnings = verified.warnings.slice(0, 5);
        const newEntry: SavedDedicatedPoolEntry = {
          accountId,
          label,
          userId: verified.uid,
          mainUid: verified.mainUid,
          apiKey,
          apiSecret,
          passphrase,
          accountMode: 'cross',
          posMode: verified.posMode,
          credentialVersion,
          savedAt,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
        const nextState: SavedDedicatedPoolState = {
          format: 'v2',
          fileRevision: nextFileRevision,
          updatedAt: savedAt,
          accounts: [...baseAccounts, newEntry],
        };
        const serialized = serializeV2Pool(nextState);

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            options.assertWriter?.();
            input.canMutate?.();
            if (input.existingUids.has(verified.uid) || baseAccounts.some(a => a.userId === verified.uid)) {
              throw new ContractError(
                409,
                'duplicate_uid',
                `OKX 账户 ${maskOkx(verified.uid) ?? '***'} 已在账户池中，禁止重复接入同一真实 UID`,
              );
            }
          });
          poolState = nextState;
          fileRevision = nextFileRevision;
          epoch = credentialVersion;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }

        log(`除息 OKX 原生：凭据池新增专户 ${label}（${accountId}，UID ${maskOkx(verified.uid)}，持仓模式 ${verified.posMode}）`);
        return {
          accountId: newEntry.accountId,
          label: newEntry.label,
          uid: newEntry.userId,
          mainUid: newEntry.mainUid,
          posMode: newEntry.posMode,
          savedAt: newEntry.savedAt,
          warnings,
        };
      });
    } finally {
      mutatingCount--;
    }
  }

  async function rotateDedicatedEntry(
    input: RotateDedicatedOkxEntryInput,
    signal: AbortSignal,
  ): Promise<DedicatedOkxMutationResult> {
    mutatingCount++;
    try {
      return await serial(async () => {
        const accountId = validateDedicatedAccountId(input.accountId);
        if (typeof input.expectedUid !== 'string' || !OKX_USER_ID.test(input.expectedUid)) {
          throw new ContractError(400, 'invalid_uid', '待轮换专户的预期 OKX UID 格式无效');
        }
        const { apiKey, apiSecret, passphrase } = validateCredentialTriplet(
          input.apiKey,
          input.apiSecret,
          input.passphrase,
        );

        options.assertWriter?.();
        input.canMutate?.();

        const prePool = verifyDedicatedIdentity();
        if (seen !== '' && prePool === null) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件已失效或变更（L207），无法轮换凭据',
          );
        }
        const preTarget = prePool?.accounts.find(a => a.accountId === accountId) ?? null;
        if (!preTarget) {
          throw new ContractError(409, 'account_not_found', `凭据池中未找到 OKX 专户 ${accountId}`);
        }
        if (preTarget.userId !== input.expectedUid) {
          throw new ContractError(409, 'okx_account_changed', '待轮换专户的当前 UID 与预期不一致，拒绝轮换');
        }

        const verified = await verifyRemoteCredentials({ apiKey, apiSecret, passphrase }, signal);
        if (verified.uid !== input.expectedUid) {
          throw new ContractError(
            409,
            'okx_account_changed',
            `新凭据真实 UID（${maskOkx(verified.uid) ?? '***'}）与原账户 UID（${maskOkx(input.expectedUid) ?? '***'}）不一致，拒绝轮换`,
          );
        }

        const refreshedPool = verifyDedicatedIdentity();
        if (!refreshedPool) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件在核验期间失效或变更（L207），未写入',
          );
        }
        const target = refreshedPool.accounts.find(a => a.accountId === accountId) ?? null;
        if (!target) {
          throw new ContractError(409, 'account_not_found', `凭据池中未找到 OKX 专户 ${accountId}`);
        }
        if (target.userId !== input.expectedUid) {
          throw new ContractError(409, 'okx_account_changed', '待轮换专户的真实 UID 在核验期间发生变化，未写入');
        }

        const expectedIdentity = seen;
        const credentialVersion = maxCredentialVersion(refreshedPool, epoch) + 1;
        const nextFileRevision = Math.max(fileRevision, refreshedPool.fileRevision) + 1;
        const savedAt = new Date(now()).toISOString();
        const warnings = verified.warnings.slice(0, 5);
        const updatedEntry: SavedDedicatedPoolEntry = {
          accountId: target.accountId,
          label: target.label,
          userId: verified.uid,
          mainUid: verified.mainUid,
          apiKey,
          apiSecret,
          passphrase,
          accountMode: 'cross',
          posMode: verified.posMode,
          credentialVersion,
          savedAt,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
        const nextState: SavedDedicatedPoolState = {
          format: 'v2',
          fileRevision: nextFileRevision,
          updatedAt: savedAt,
          accounts: refreshedPool.accounts.map(a => (a.accountId === accountId ? updatedEntry : a)),
        };
        const serialized = serializeV2Pool(nextState);

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            options.assertWriter?.();
            input.canMutate?.();
          });
          poolState = nextState;
          fileRevision = nextFileRevision;
          epoch = credentialVersion;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }

        log(`除息 OKX 原生：已轮换专户 ${updatedEntry.label}（${accountId}，UID ${maskOkx(verified.uid)}，持仓模式 ${verified.posMode}）凭据`);
        return {
          accountId: updatedEntry.accountId,
          label: updatedEntry.label,
          uid: updatedEntry.userId,
          mainUid: updatedEntry.mainUid,
          posMode: updatedEntry.posMode,
          savedAt: updatedEntry.savedAt,
          warnings,
        };
      });
    } finally {
      mutatingCount--;
    }
  }

  async function updateDedicatedEntryLabel(
    rawAccountId: string,
    rawLabel: string,
    canMutate?: () => void,
  ): Promise<void> {
    mutatingCount++;
    try {
      await serial(async () => {
        const accountId = validateDedicatedAccountId(rawAccountId);
        const label = validateDedicatedLabel(rawLabel);

        options.assertWriter?.();
        canMutate?.();

        const curPool = verifyDedicatedIdentity();
        if (seen !== '' && curPool === null) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件已失效或变更（L207），无法更新标签',
          );
        }
        const target = curPool?.accounts.find(a => a.accountId === accountId) ?? null;
        if (!curPool || !target) {
          throw new ContractError(409, 'account_not_found', `凭据池中未找到 OKX 专户 ${accountId}`);
        }
        if (target.label === label) return;

        const expectedIdentity = seen;
        const nextFileRevision = Math.max(fileRevision, curPool.fileRevision) + 1;
        const updatedAt = new Date(now()).toISOString();
        const nextState: SavedDedicatedPoolState = {
          format: 'v2',
          fileRevision: nextFileRevision,
          updatedAt,
          accounts: curPool.accounts.map(a => (a.accountId === accountId ? { ...a, label } : a)),
        };
        const serialized = serializeV2Pool(nextState);

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            options.assertWriter?.();
            canMutate?.();
          });
          poolState = nextState;
          fileRevision = nextFileRevision;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }
      });
    } finally {
      mutatingCount--;
    }
  }

  async function removeDedicatedEntry(
    rawAccountId: string,
    canMutate?: () => void,
  ): Promise<boolean> {
    mutatingCount++;
    try {
      return await serial(async () => {
        const accountId = validateDedicatedAccountId(rawAccountId);

        options.assertWriter?.();
        canMutate?.();

        const curPool = verifyDedicatedIdentity();
        if (seen !== '' && curPool === null) {
          throw new ContractError(
            409,
            'okx_account_revoked',
            problem || 'OKX 专户凭据池文件已失效或变更（L207），请核实后重试',
          );
        }
        if (!curPool) return false;
        const target = curPool.accounts.find(a => a.accountId === accountId) ?? null;
        if (!target) return false;

        const remaining = curPool.accounts.filter(a => a.accountId !== accountId);
        const expectedIdentity = seen;

        if (remaining.length === 0) {
          if (identityOf(file) !== expectedIdentity) {
            throw new ContractError(409, 'okx_account_changed', 'OKX 专户文件在移除期间发生改动，请刷新后重试');
          }
          options.assertWriter?.();
          canMutate?.();
          saving = true;
          try {
            try {
              unlinkSync(file);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw new ContractError(500, 'okx_account_remove', 'OKX 专户文件删除失败，请稍后重试');
              }
            }
            poolState = null;
            seen = '';
            problem = '';
            revokedByChange = false;
          } finally {
            saving = false;
          }
          log(`除息 OKX 原生：已从凭据池移除最后一个专户 ${target.label}（${accountId}，UID ${maskOkx(target.userId)}）并删除凭据文件`);
          return true;
        }

        const nextFileRevision = Math.max(fileRevision, curPool.fileRevision) + 1;
        const updatedAt = new Date(now()).toISOString();
        const nextState: SavedDedicatedPoolState = {
          format: 'v2',
          fileRevision: nextFileRevision,
          updatedAt,
          accounts: remaining,
        };
        const serialized = serializeV2Pool(nextState);

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            options.assertWriter?.();
            canMutate?.();
          });
          poolState = nextState;
          fileRevision = nextFileRevision;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }
        log(`除息 OKX 原生：已从凭据池移除专户 ${target.label}（${accountId}，UID ${maskOkx(target.userId)}）`);
        return true;
      });
    } finally {
      mutatingCount--;
    }
  }

  function resetDedicated(
    activeSource: OkxKoruAccountSource = 'dedicated',
    opts?: ResetDedicatedOkxOptions,
  ): OkxKoruAccountView {
    if (mutatingCount > 0 || saving) {
      throw new ContractError(409, 'account_busy', '专户凭据正在核验保存中，请稍后再重置');
    }
    options.assertWriter?.();
    opts?.canMutate?.();
    verifyDedicatedIdentity();
    if (activePositionOrJob()) {
      throw new ContractError(409, 'account_busy', '存在活跃持仓或未结束任务，禁止移除当前在用 OKX 专户');
    }
    options.assertWriter?.();
    opts?.canMutate?.();
    try {
      unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new ContractError(500, 'okx_account_remove', 'OKX 专户文件删除失败，请稍后重试');
      }
    }
    poolState = null;
    seen = '';
    problem = '';
    revokedByChange = false;
    log('除息 OKX 原生：已移除专用 OKX 账户');
    return view(activeSource);
  }

  async function acquireUidLock(uid: string): Promise<OkxKoruUidLock> {
    if (!uid) {
      throw new ContractError(400, 'invalid_uid', 'OKX UID 无效，无法加锁');
    }
    if (PROCESS_UID_LOCKS.has(uid)) {
      throw new ContractError(409, 'uid_lock_busy', `OKX 账户 ${maskOkx(uid) ?? '***'} 已有写任务正在执行，请等待当前任务收敛`);
    }
    const token = Symbol(`okx-uid-${uid}`);
    PROCESS_UID_LOCKS.set(uid, token);

    let outerLock: OkxKoruUidLock | null = null;
    try {
      if (options.acquireUidLock) {
        outerLock = options.acquireUidLock(uid);
      } else if (options.acquireUidLocks) {
        outerLock = options.acquireUidLocks([uid]);
      } else if (process.platform === 'linux') {
        outerLock = await holdAccountLocks([{ venue: 'okx', accountId: uid }], 'pa-exdiv-okx');
      }
    } catch (err) {
      if (PROCESS_UID_LOCKS.get(uid) === token) PROCESS_UID_LOCKS.delete(uid);
      if (err instanceof ContractError) throw err;
      throw new ContractError(
        409,
        'uid_lock_busy',
        err instanceof Error ? err.message : `OKX 账户 ${maskOkx(uid) ?? '***'} 锁占用中`,
      );
    }

    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        try {
          outerLock?.release();
        } finally {
          if (PROCESS_UID_LOCKS.get(uid) === token) PROCESS_UID_LOCKS.delete(uid);
        }
      },
    };
  }

  async function acquireUidLocks(uids: readonly string[]): Promise<OkxKoruUidLock> {
    const unique = new Set<string>();
    for (const rawUid of uids) {
      if (typeof rawUid !== 'string' || !rawUid.trim()) {
        throw new ContractError(400, 'invalid_uid', 'OKX UID 无效，无法加锁');
      }
      unique.add(rawUid);
    }
    if (unique.size === 0) {
      throw new ContractError(400, 'invalid_uid', '至少需要 1 个有效 OKX UID 才能加锁');
    }
    const sorted = [...unique].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const uid of sorted) {
      if (PROCESS_UID_LOCKS.has(uid)) {
        throw new ContractError(
          409,
          'uid_lock_busy',
          `OKX 账户 ${maskOkx(uid) ?? '***'} 已有写任务正在执行，请等待当前任务收敛`,
        );
      }
    }

    const tokens = new Map<string, symbol>();
    for (const uid of sorted) {
      const token = Symbol(`okx-uid-${uid}`);
      PROCESS_UID_LOCKS.set(uid, token);
      tokens.set(uid, token);
    }

    const outerLocks: OkxKoruUidLock[] = [];
    const releaseAll = (): void => {
      let firstErr: unknown = null;
      for (let i = outerLocks.length - 1; i >= 0; i--) {
        try {
          outerLocks[i]!.release();
        } catch (err) {
          if (firstErr === null) firstErr = err;
        }
      }
      for (const [uid, token] of tokens) {
        if (PROCESS_UID_LOCKS.get(uid) === token) {
          PROCESS_UID_LOCKS.delete(uid);
        }
      }
      if (firstErr !== null) throw firstErr;
    };

    try {
      if (options.acquireUidLocks) {
        outerLocks.push(options.acquireUidLocks(sorted));
      } else if (options.acquireUidLock) {
        for (const uid of sorted) {
          outerLocks.push(options.acquireUidLock(uid));
        }
      } else if (process.platform === 'linux') {
        outerLocks.push(
          await holdAccountLocks(
            sorted.map(uid => ({ venue: 'okx', accountId: uid })),
            'pa-exdiv-okx',
          ),
        );
      }
    } catch (err) {
      try {
        releaseAll();
      } catch {
        // 保留原始加锁异常
      }
      if (err instanceof ContractError) throw err;
      throw new ContractError(
        409,
        'uid_lock_busy',
        err instanceof Error ? err.message : `OKX 账户锁占用中（共 ${sorted.length} 个账户）`,
      );
    }

    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        releaseAll();
      },
    };
  }

  return {
    resolve,
    tryResolve,
    peekUid,
    saveDedicated,
    resetDedicated,
    view,
    acquireUidLock,
    listDedicatedEntries,
    inspectPlatformSources,
    resolveEntry,
    tryResolveEntry,
    addDedicatedEntry,
    rotateDedicatedEntry,
    updateDedicatedEntryLabel,
    removeDedicatedEntry,
    acquireUidLocks,
  };
}
