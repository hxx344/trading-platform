// 三所凭据池与 L207 文件身份核验（<dataDir>/exdiv-bitget-koru-accounts.json，0600 原子落盘）。
// 覆盖 Bitget 主号、Binance 单号（standard / portfolio-margin）、OKX 最多 16 专户池 + native/oil 复用。
// 严格隔离资产总账只读 Key；按真实 UID 去重；按字典序持进程锁 + Linux 抽象套接字锁。
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isRecord } from '../../live/http.ts';
import { maskBitget } from '../../live/bitget-account.ts';
import { maskOkx } from '../../live/okx-account.ts';
import { holdAccountLocks } from '../../live/setup.ts';
import type { LiveCredentials } from '../../live/values.ts';
import {
  BitgetKoruError,
  EXDIV_BITGET_KORU_ACCOUNTS_FILE,
  MAX_OKX_POOL_DEDICATED_ACCOUNTS,
  type BinanceAccountLoadValue,
  type BinanceAccountMode,
  type BitgetAccountLoadValue,
  type BitgetKoruAccountLoader,
  type BitgetKoruAccountSource,
  type BitgetKoruVenue,
  type OkxAccountLoadValue,
} from './types.ts';

const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const MAX_FILE_BYTES = 128 * 1024;
const PROCESS_UID_LOCKS = new Map<string, symbol>();

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const statStamp = (st: BigStat): string => `${st.dev}:${st.ino}:${st.mode}:${st.mtimeNs}:${st.size}`;

function identityOf(file: string): string {
  try { return statStamp(lstatSync(file, { bigint: true })); } catch { return ''; }
}

export function maskApiKey(value: string | null | undefined): string | null {
  return maskBitget(value);
}

export function maskUid(venue: BitgetKoruVenue, value: string | null | undefined): string | null {
  if (!value) return null;
  return venue === 'okx' ? maskOkx(value) : maskBitget(value);
}

export interface SavedDedicatedAccount {
  accountId: string;
  venue: BitgetKoruVenue;
  label: string;
  uid: string;
  mainUid: string | null;
  apiKey: string;
  apiSecret: string;
  passphrase?: string;
  uta?: true;
  accountMode: BinanceAccountMode | 'cross';
  posMode: 'one-way' | 'hedge';
  credentialVersion: number;
  savedAt: string;
  warnings: string[];
}

/** 保存时间、标签和提示变化不产生新的签名凭据版本。 */
export function sameDedicatedBinding(old: SavedDedicatedAccount | null | undefined, next: SavedDedicatedAccount): boolean {
  return !!old && old.accountId === next.accountId && old.venue === next.venue && old.uid === next.uid
    && old.mainUid === next.mainUid && old.accountMode === next.accountMode && old.posMode === next.posMode
    && !!old.uta === !!next.uta && old.apiKey === next.apiKey && old.apiSecret === next.apiSecret
    && old.passphrase === next.passphrase;
}

interface SavedAccountsFile {
  schemaVersion: 1;
  fileRevision: number;
  updatedAt: string;
  bitget: SavedDedicatedAccount | null;
  binance: SavedDedicatedAccount | null;
  okx: SavedDedicatedAccount[];
}

export interface ResolvedAccountCredentials {
  accountId: string;
  venue: BitgetKoruVenue;
  source: BitgetKoruAccountSource;
  label: string;
  uid: string;
  mainUid: string | null;
  accountMode: BinanceAccountMode | 'cross';
  posMode: 'one-way' | 'hedge';
  credentialVersion?: number;
  credentials: LiveCredentials & { bitgetUtaUid?: string };
  apiKeyMasked: string;
  uidMasked: string;
}

export interface AccountsManagerOptions {
  dataDir: string;
  now?: () => number;
  nativeBitget?: BitgetKoruAccountLoader<BitgetAccountLoadValue> | null;
  nativeBinance?: BitgetKoruAccountLoader<BinanceAccountLoadValue> | null;
  oilBinance?: BitgetKoruAccountLoader<BinanceAccountLoadValue> | null;
  nativeOkx?: BitgetKoruAccountLoader<OkxAccountLoadValue> | null;
  oilOkx?: BitgetKoruAccountLoader<OkxAccountLoadValue> | null;
  readAssetReadOnlyKeys?: () => { bitgetApiKeys?: string[]; binanceApiKeys?: string[]; okxApiKeys?: string[] };
}

export interface UidLockHandle {
  keys: string[];
  release(): void;
}

function emptyFile(nowMs: number): SavedAccountsFile {
  return {
    schemaVersion: 1,
    fileRevision: 0,
    updatedAt: new Date(nowMs).toISOString(),
    bitget: null,
    binance: null,
    okx: [],
  };
}

function isValidSavedEntry(raw: unknown, expectedVenue: BitgetKoruVenue): raw is SavedDedicatedAccount {
  if (!isRecord(raw)) return false;
  if (raw.venue !== expectedVenue) return false;
  if (raw.uta !== undefined && (expectedVenue !== 'bitget' || raw.uta !== true)) return false;
  if (typeof raw.accountId !== 'string' || !raw.accountId.trim()) return false;
  if (typeof raw.uid !== 'string' || !raw.uid.trim()) return false;
  if (typeof raw.apiKey !== 'string' || !raw.apiKey.trim()) return false;
  if (typeof raw.apiSecret !== 'string' || !raw.apiSecret.trim()) return false;
  if ((expectedVenue === 'bitget' || expectedVenue === 'okx') && (typeof raw.passphrase !== 'string' || !raw.passphrase.trim())) return false;
  return true;
}

export function createBitgetKoruAccounts(options: AccountsManagerOptions) {
  const file = join(options.dataDir, EXDIV_BITGET_KORU_ACCOUNTS_FILE);
  const now = options.now ?? Date.now;
  let seenIdentity = identityOf(file);
  let revokedReason: string | null = null;
  let state: SavedAccountsFile | null = null;

  const isReadOnlyAssetKey = (venue: BitgetKoruVenue, apiKey: string): boolean => {
    const keys = options.readAssetReadOnlyKeys?.();
    if (!keys) return false;
    const list = venue === 'bitget'
      ? keys.bitgetApiKeys
      : venue === 'binance'
        ? keys.binanceApiKeys
        : keys.okxApiKeys;
    return Array.isArray(list) && list.includes(apiKey);
  };

  function readFromDisk(): void {
    const current = identityOf(file);
    if (!current) {
      if (state !== null || seenIdentity !== '') {
        revokedReason = '凭据文件已被删除，已清空内存中的专用密钥（L207）';
      }
      state = null;
      seenIdentity = '';
      return;
    }
    let fd: number | undefined;
    try {
      const link = lstatSync(file, { bigint: true });
      if (link.isSymbolicLink() || !link.isFile()) {
        state = null;
        seenIdentity = current;
        revokedReason = '凭据文件不是普通文件，已清空内存密钥（L207）';
        return;
      }
      fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
      const st = fstatSync(fd, { bigint: true });
      if (statStamp(st) !== current) {
        state = null;
        seenIdentity = '';
        revokedReason = '凭据文件正在变更，已暂清内存密钥（L207）';
        return;
      }
      if (st.size > BigInt(MAX_FILE_BYTES)) {
        state = null;
        seenIdentity = current;
        revokedReason = '凭据文件超过大小上限，已清空内存密钥（L207）';
        return;
      }
      // Linux/macOS 强制 0600 权限校验（Windows NTFS 不提供 POSIX 077 位）
      if (process.platform !== 'win32' && (st.mode & 0o077n) !== 0n) {
        state = null;
        seenIdentity = current;
        revokedReason = '凭据文件权限不是 600，已清空内存密钥（L207）';
        return;
      }
      const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
      let len = 0;
      for (let n; len < buf.length && (n = readSync(fd, buf, len, buf.length - len, null)) > 0;) len += n;
      if (len > MAX_FILE_BYTES) {
        state = null;
        seenIdentity = current;
        revokedReason = '凭据文件超过大小上限，已清空内存密钥（L207）';
        return;
      }
      const raw = JSON.parse(buf.toString('utf8', 0, len)) as unknown;
      if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.okx)) {
        state = null;
        seenIdentity = current;
        revokedReason = '凭据文件格式无效，已清空内存密钥（L207）';
        return;
      }
      const bitget = raw.bitget === null || raw.bitget === undefined ? null : isValidSavedEntry(raw.bitget, 'bitget') ? raw.bitget : (() => { throw new Error('invalid bitget'); })();
      const binance = raw.binance === null || raw.binance === undefined ? null : isValidSavedEntry(raw.binance, 'binance') ? raw.binance : (() => { throw new Error('invalid binance'); })();
      const okx: SavedDedicatedAccount[] = [];
      const seenUids = new Set<string>();
      for (const item of raw.okx) {
        if (!isValidSavedEntry(item, 'okx')) throw new Error('invalid okx');
        if (seenUids.has(item.uid)) throw new Error('duplicate okx uid');
        seenUids.add(item.uid);
        okx.push(item);
      }
      if (okx.length > MAX_OKX_POOL_DEDICATED_ACCOUNTS) throw new Error('too many okx accounts');
      state = {
        schemaVersion: 1,
        fileRevision: Number.isSafeInteger(raw.fileRevision) ? (raw.fileRevision as number) : 0,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(now()).toISOString(),
        bitget,
        binance,
        okx,
      };
      seenIdentity = current;
      revokedReason = null;
    } catch {
      state = null;
      seenIdentity = current;
      revokedReason = '凭据文件损坏或被篡改，已清空内存密钥（L207）';
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  }

  /** L207 核验：每次读取密钥或视图前检查文件身份是否变化；变化即重读或清空密钥。 */
  function checkIdentity(): void {
    const current = identityOf(file);
    if (current !== seenIdentity) {
      readFromDisk();
    }
  }

  // 启动即读取
  readFromDisk();

  async function writeAtomically(next: SavedAccountsFile): Promise<void> {
    const initialIdentity = seenIdentity;
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    const tmp = `${file}.${randomUUID()}.tmp`;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      const st = await handle.stat({ bigint: true });
      await handle.close();
      handle = null;
      if (identityOf(file) !== initialIdentity) throw new BitgetKoruError(409, 'trading_account_changed', '保存期间专户文件已变化，请刷新核实原账户');
      await rename(tmp, file);
      seenIdentity = identityOf(file) || statStamp(st);
      state = next;
      revokedReason = null;
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(tmp).catch(() => undefined);
    }
  }

  function assertNotReadOnlyAssetKey(venue: BitgetKoruVenue, apiKey: string): void {
    if (isReadOnlyAssetKey(venue, apiKey)) {
      throw new BitgetKoruError(
        400,
        'read_only_key_rejected',
        `拒绝录入：该 ${venue} API Key 为资产总账只读密钥，严禁用于交易下单`,
      );
    }
  }

  function getDedicated(venue: 'bitget' | 'binance'): SavedDedicatedAccount | null {
    checkIdentity();
    return state ? state[venue] : null;
  }

  function listDedicatedOkx(): SavedDedicatedAccount[] {
    checkIdentity();
    return state ? [...state.okx] : [];
  }

  function resolveBitget(source: BitgetKoruAccountSource): ResolvedAccountCredentials | null {
    checkIdentity();
    if (source === 'native') {
      const loaded = options.nativeBitget?.load?.();
      if (!loaded?.uid) return null;
      if (isReadOnlyAssetKey('bitget', loaded.apiKey)) return null;
      const uid = loaded.uid;
      return {
        accountId: 'bitget-native',
        venue: 'bitget',
        source: 'native',
        label: loaded.label ?? '复用 native Bitget',
        uid,
        mainUid: null,
        accountMode: 'cross',
        posMode: 'one-way',
        credentials: { apiKey: loaded.apiKey, apiSecret: loaded.apiSecret, passphrase: loaded.passphrase, ...(loaded.uta ? { bitgetUtaUid: uid } : {}) },
        credentialVersion: loaded.credentialVersion,
        apiKeyMasked: maskApiKey(loaded.apiKey) ?? '***',
        uidMasked: maskUid('bitget', uid) ?? '***',
      };
    }
    const saved = getDedicated('bitget');
    if (!saved || isReadOnlyAssetKey('bitget', saved.apiKey)) return null;
    return {
      accountId: saved.accountId,
      venue: 'bitget',
      source: 'dedicated',
      label: saved.label,
      uid: saved.uid,
      mainUid: saved.mainUid,
      accountMode: 'cross',
      posMode: saved.posMode,
      credentials: { apiKey: saved.apiKey, apiSecret: saved.apiSecret, passphrase: saved.passphrase, ...(saved.uta ? { bitgetUtaUid: saved.uid } : {}) },
      credentialVersion: saved.credentialVersion,
      apiKeyMasked: maskApiKey(saved.apiKey) ?? '***',
      uidMasked: maskUid('bitget', saved.uid) ?? '***',
    };
  }

  function resolveBinance(source: BitgetKoruAccountSource): ResolvedAccountCredentials | null {
    checkIdentity();
    if (source === 'native' || source === 'oil') {
      const loader = source === 'native' ? options.nativeBinance : options.oilBinance;
      const loaded = loader?.load?.();
      if (!loaded?.uid) return null;
      if (isReadOnlyAssetKey('binance', loaded.apiKey)) return null;
      const uid = loaded.uid;
      return {
        accountId: `binance-${source}`,
        venue: 'binance',
        source,
        label: loaded.label ?? (source === 'oil' ? '复用 oil Binance' : '复用 native Binance'),
        uid,
        mainUid: null,
        accountMode: loaded.accountType ?? 'standard',
        posMode: 'one-way',
        credentials: { apiKey: loaded.apiKey, apiSecret: loaded.apiSecret },
        credentialVersion: loaded.credentialVersion,
        apiKeyMasked: maskApiKey(loaded.apiKey) ?? '***',
        uidMasked: maskUid('binance', uid) ?? '***',
      };
    }
    const saved = getDedicated('binance');
    if (!saved || isReadOnlyAssetKey('binance', saved.apiKey)) return null;
    return {
      accountId: saved.accountId,
      venue: 'binance',
      source: 'dedicated',
      label: saved.label,
      uid: saved.uid,
      mainUid: saved.mainUid,
      accountMode: saved.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard',
      posMode: saved.posMode,
      credentials: { apiKey: saved.apiKey, apiSecret: saved.apiSecret },
      credentialVersion: saved.credentialVersion,
      apiKeyMasked: maskApiKey(saved.apiKey) ?? '***',
      uidMasked: maskUid('binance', saved.uid) ?? '***',
    };
  }

  function resolveOkxByAccountId(accountId: string, source: BitgetKoruAccountSource): ResolvedAccountCredentials | null {
    checkIdentity();
    if (source === 'native' || source === 'oil') {
      const loader = source === 'native' ? options.nativeOkx : options.oilOkx;
      const loaded = loader?.load?.();
      if (!loaded || isReadOnlyAssetKey('okx', loaded.apiKey)) return null;
      const uid = loaded.uid ?? `${source}-okx`;
      return {
        accountId,
        venue: 'okx',
        source,
        label: loaded.label ?? (source === 'oil' ? '复用 oil OKX' : '复用 native OKX'),
        uid,
        mainUid: null,
        accountMode: 'cross',
        posMode: 'one-way',
        credentials: { apiKey: loaded.apiKey, apiSecret: loaded.apiSecret, passphrase: loaded.passphrase },
        credentialVersion: loaded.credentialVersion,
        apiKeyMasked: maskApiKey(loaded.apiKey) ?? '***',
        uidMasked: maskUid('okx', uid) ?? '***',
      };
    }
    const saved = state?.okx.find(a => a.accountId === accountId);
    if (!saved || isReadOnlyAssetKey('okx', saved.apiKey)) return null;
    return {
      accountId: saved.accountId,
      venue: 'okx',
      source: 'dedicated',
      label: saved.label,
      uid: saved.uid,
      mainUid: saved.mainUid,
      accountMode: 'cross',
      posMode: saved.posMode,
      credentials: { apiKey: saved.apiKey, apiSecret: saved.apiSecret, passphrase: saved.passphrase },
      credentialVersion: saved.credentialVersion,
      apiKeyMasked: maskApiKey(saved.apiKey) ?? '***',
      uidMasked: maskUid('okx', saved.uid) ?? '***',
    };
  }

  async function saveDedicatedSingle(
    venue: 'bitget' | 'binance',
    entry: SavedDedicatedAccount | null,
  ): Promise<void> {
    checkIdentity();
    const base = state ? { ...state, okx: [...state.okx] } : emptyFile(now());
    const old = base[venue];
    const unchanged = entry && sameDedicatedBinding(old, entry);
    if (unchanged && entry.label === old?.label && JSON.stringify(entry.warnings) === JSON.stringify(old.warnings)) return;
    base[venue] = entry && { ...entry, credentialVersion: unchanged ? old!.credentialVersion
      : Math.max(entry.credentialVersion, (old?.credentialVersion ?? 0) + 1) };
    base.fileRevision += 1;
    base.updatedAt = new Date(now()).toISOString();
    await writeAtomically(base);
  }

  async function upsertDedicatedOkx(entry: SavedDedicatedAccount, isRotation = false): Promise<void> {
    checkIdentity();
    const base = state ? { ...state, okx: [...state.okx] } : emptyFile(now());
    const idx = base.okx.findIndex(a => a.accountId === entry.accountId);
    if (idx >= 0) {
      if (!isRotation) {
        throw new BitgetKoruError(409, 'duplicate_account_id', `OKX 账户 ID ${entry.accountId} 已存在`);
      }
      const existing = base.okx[idx]!;
      if (existing.uid !== entry.uid) {
        throw new BitgetKoruError(409, 'uid_mismatch', '轮换凭据解析出的真实 UID 与原账户不一致');
      }
      const unchanged = sameDedicatedBinding(existing, entry);
      if (unchanged && entry.label === existing.label && JSON.stringify(entry.warnings) === JSON.stringify(existing.warnings)) return;
      base.okx[idx] = { ...entry, credentialVersion: unchanged ? existing.credentialVersion
        : Math.max(entry.credentialVersion, existing.credentialVersion + 1) };
    } else {
      if (base.okx.length >= MAX_OKX_POOL_DEDICATED_ACCOUNTS) {
        throw new BitgetKoruError(400, 'okx_pool_limit_exceeded', `OKX 专户池上限为 ${MAX_OKX_POOL_DEDICATED_ACCOUNTS} 个`);
      }
      if (base.okx.some(a => a.uid === entry.uid)) {
        throw new BitgetKoruError(409, 'duplicate_uid', `该 OKX UID（${maskUid('okx', entry.uid)}）已在账户池中`);
      }
      base.okx.push(entry);
    }
    base.fileRevision += 1;
    base.updatedAt = new Date(now()).toISOString();
    await writeAtomically(base);
  }

  async function deleteDedicatedOkx(accountId: string): Promise<boolean> {
    checkIdentity();
    if (!state) return false;
    const nextOkx = state.okx.filter(a => a.accountId !== accountId);
    if (nextOkx.length === state.okx.length) return false;
    const next: SavedAccountsFile = {
      ...state,
      okx: nextOkx,
      fileRevision: state.fileRevision + 1,
      updatedAt: new Date(now()).toISOString(),
    };
    await writeAtomically(next);
    return true;
  }

  /** 按字典序获取多个 venue:uid 的进程锁（Linux 上同时叠加抽象套接字锁）。 */
  async function acquireUidLocks(targets: readonly { venue: BitgetKoruVenue; uid: string }[]): Promise<UidLockHandle> {
    const keys = [...new Set(targets.map(t => `${t.venue}:${t.uid}`))].sort();
    const acquired: { key: string; token: symbol }[] = [];
    let osLock: { release(): void } | null = null;
    try {
      for (const key of keys) {
        if (PROCESS_UID_LOCKS.has(key)) {
          throw new BitgetKoruError(409, 'uid_lock_busy', `账户锁冲突（${key} 正在执行其他任务）`);
        }
        const token = Symbol(key);
        PROCESS_UID_LOCKS.set(key, token);
        acquired.push({ key, token });
      }
      if (process.platform === 'linux' && keys.length > 0) {
        osLock = await holdAccountLocks(
          keys.map(k => {
            const sep = k.indexOf(':');
            return { venue: k.slice(0, sep), accountId: k.slice(sep + 1) };
          }),
          'pa-exdiv-bitget-koru',
        );
      }
    } catch (err) {
      osLock?.release();
      for (const item of acquired) {
        if (PROCESS_UID_LOCKS.get(item.key) === item.token) PROCESS_UID_LOCKS.delete(item.key);
      }
      if (err instanceof BitgetKoruError) throw err;
      throw new BitgetKoruError(409, 'uid_lock_busy', '账户跨进程锁被本机其他进程占用');
    }

    let released = false;
    return {
      keys,
      release(): void {
        if (released) return;
        released = true;
        osLock?.release();
        for (const item of acquired) {
          if (PROCESS_UID_LOCKS.get(item.key) === item.token) PROCESS_UID_LOCKS.delete(item.key);
        }
      },
    };
  }

  return {
    file,
    checkIdentity,
    revokedReason: () => revokedReason,
    assertNotReadOnlyAssetKey,
    getDedicated,
    listDedicatedOkx,
    resolveBitget,
    resolveBinance,
    resolveOkxByAccountId,
    saveDedicatedSingle,
    upsertDedicatedOkx,
    deleteDedicatedOkx,
    acquireUidLocks,
    hasPlatformNative: (venue: BitgetKoruVenue) => {
      if (venue === 'bitget') return Boolean(options.nativeBitget?.load?.());
      if (venue === 'binance') return Boolean(options.nativeBinance?.load?.());
      return Boolean(options.nativeOkx?.load?.());
    },
    hasPlatformOil: (venue: 'binance' | 'okx') => {
      return venue === 'binance' ? Boolean(options.oilBinance?.load?.()) : Boolean(options.oilOkx?.load?.());
    },
  };
}
