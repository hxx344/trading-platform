// OKX 原生全仓交易账户解析、专用账户 0600 落盘、L207 文件身份核验与同 UID 唯一写者锁。
// 明确隔离资产总账只读 OKX Key；仅允许全仓（cross）账户用于本模块交易。
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, unlinkSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { anySignal } from '../../any-signal.mjs';
import { ContractError, exactSecretKeys, type AccountBinding } from '../../contracts.ts';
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
import type { OkxKoruClient } from './okx-client.ts';
import {
  EXDIV_OKX_ACCOUNT_FILE,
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

const MAX_ACCOUNT_FILE_BYTES = 8_192;
const VERIFY_TIMEOUT_MS = 20_000;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const API_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const API_SECRET_RE = /^[\x21-\x7e]{1,256}$/;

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
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: 'cross';
  posMode: OkxPosMode;
  credentialVersion: number;
  savedAt: string;
  warnings?: string[];
}

export interface ResolvedOkxAccount {
  source: OkxKoruAccountSource;
  uid: string;
  uidMasked: string;
  apiKeyMasked: string | null;
  accountMode: 'cross';
  posMode: OkxPosMode | null;
  credentials: LiveCredentials;
  savedAt: string | null;
  /** 发单/签名前立即复核 L207 文件身份或来源有效性与凭据一致性，异常则抛错阻断发送。 */
  assertStillValid: () => void;
}

export interface OkxKoruAccountsOptions {
  dataDir: string;
  client: Pick<OkxKoruClient, 'verifyCredentials'>;
  now?: () => number;
  log?: (line: string) => void;
  activePositionOrJob: () => boolean;
  nativeOkxAccount?: () => OkxKoruNativeAccountSnapshot | null;
  oilOkxBinding?: AccountBinding;
  oilOkxCredentials?: LiveCredentials;
  acquireUidLock?: (uid: string) => OkxKoruUidLock;
}

export interface OkxKoruAccounts {
  resolve(source: OkxKoruAccountSource): ResolvedOkxAccount;
  tryResolve(source: OkxKoruAccountSource): ResolvedOkxAccount | null;
  peekUid(source: OkxKoruAccountSource): string | null;
  saveDedicated(body: unknown, signal: AbortSignal): Promise<OkxKoruAccountView>;
  resetDedicated(activeSource?: OkxKoruAccountSource): OkxKoruAccountView;
  view(
    activeSource: OkxKoruAccountSource,
    runtime?: { posMode?: OkxPosMode | null; balance?: OkxKoruBalanceSummary | null },
  ): OkxKoruAccountView;
  acquireUidLock(uid: string): Promise<OkxKoruUidLock>;
}

function parseSavedDedicated(content: string): SavedDedicatedOkx {
  const raw = JSON.parse(content) as Partial<SavedDedicatedOkx>;
  if (
    !raw || typeof raw !== 'object' || Array.isArray(raw)
    || typeof raw.userId !== 'string' || !OKX_USER_ID.test(raw.userId)
    || typeof raw.apiKey !== 'string' || !API_KEY_RE.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET_RE.test(raw.apiSecret)
    || !validPassphrase(raw.passphrase)
    || raw.accountMode !== 'cross'
    || (raw.posMode !== 'one-way' && raw.posMode !== 'hedge')
    || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))
  ) {
    throw new Error('invalid_saved_dedicated_okx');
  }
  const warnings = Array.isArray(raw.warnings)
    ? raw.warnings.filter((w): w is string => typeof w === 'string').map(w => w.slice(0, 200)).slice(0, 5)
    : undefined;
  return {
    userId: raw.userId,
    apiKey: raw.apiKey,
    apiSecret: raw.apiSecret,
    passphrase: raw.passphrase,
    accountMode: 'cross',
    posMode: raw.posMode,
    credentialVersion: raw.credentialVersion as number,
    savedAt: raw.savedAt,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

function readDedicatedFile(file: string, expectedIdentity: string): { saved: SavedDedicatedOkx | null; problem: string } {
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
    return { saved: parseSavedDedicated(content), problem: '' };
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
  let state: SavedDedicatedOkx | null = initial.saved;
  let problem = initial.problem;
  let revokedByChange = false;
  let epoch = state?.credentialVersion ?? 0;
  let lastSaveAt = -Infinity;
  let saving = false;
  let savingDedicatedCount = 0;
  let saveQueue: Promise<unknown> = Promise.resolve();

  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = saveQueue.then(fn, fn);
    saveQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * L207 文件身份核验：
   * - 每次读写/签名均核对 dev:ino:mode:mtimeNs:size；
   * - 若已加载密钥期间文件被删除、替换、改权或修改，立即清空内存密钥（吊销）；
   * - 启动空目录后续仅通过 saveDedicated 写入并接纳。
   */
  function verifyDedicatedIdentity(): SavedDedicatedOkx | null {
    if (saving) {
      if (identityOf(file) !== seen) return null;
      return state;
    }
    const current = identityOf(file);
    if (current === seen) return state;

    const had = state;
    seen = current;
    if (had !== null) {
      // 曾持有有效内存密钥，磁盘身份发生任何变化（删/改/换/权限变动）立即清空内存密钥（L207）
      state = null;
      revokedByChange = current !== '';
      problem = current === ''
        ? ''
        : 'OKX 专户文件身份已发生变更（L207），已立即清空内存密钥，请核实后重新保存。';
      if (problem) log(`除息 OKX 原生：${problem}`);
      return null;
    }

    if (current === '') {
      state = null;
      revokedByChange = false;
      problem = '';
      return null;
    }

    if (revokedByChange) {
      return null;
    }

    const loaded = readDedicatedFile(file, current);
    state = loaded.saved;
    problem = loaded.problem;
    if (state) {
      epoch = Math.max(epoch, state.credentialVersion);
    }
    return state;
  }

  function inspectDedicated(): OkxKoruAccountSourceInfo {
    const cur = verifyDedicatedIdentity();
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

  function resolve(source: OkxKoruAccountSource): ResolvedOkxAccount {
    if (source === 'dedicated') {
      const cur = verifyDedicatedIdentity();
      if (!cur) {
        throw new ContractError(
          409,
          'account_not_configured',
          problem || '尚未配置可用的 OKX 专用全仓账户，请先录入并核验专用 API Key',
        );
      }
      const snapshotCreds: LiveCredentials = {
        apiKey: cur.apiKey,
        apiSecret: cur.apiSecret,
        passphrase: cur.passphrase,
      };
      const expectedUid = cur.userId;
      return {
        source: 'dedicated',
        uid: cur.userId,
        uidMasked: maskOkx(cur.userId) ?? '***',
        apiKeyMasked: maskOkx(cur.apiKey),
        accountMode: 'cross',
        posMode: cur.posMode,
        credentials: { ...snapshotCreds },
        savedAt: cur.savedAt,
        assertStillValid() {
          const latest = verifyDedicatedIdentity();
          if (!latest || latest.userId !== expectedUid || !sameLiveCredentials(latest, snapshotCreds)) {
            throw new ContractError(409, 'okx_account_revoked', 'OKX 专户凭据已失效或文件身份变更（L207），拒绝发送');
          }
        },
      };
    }

    if (source === 'native') {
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
      const snapshotCreds: LiveCredentials = { ...snap.credentials };
      const expectedUid = snap.uid;
      return {
        source: 'native',
        uid: snap.uid,
        uidMasked: maskOkx(snap.uid) ?? '***',
        apiKeyMasked: maskOkx(snap.credentials.apiKey),
        accountMode: 'cross',
        posMode: null,
        credentials: { ...snapshotCreds },
        savedAt: snap.savedAt,
        assertStillValid() {
          const latest = nativeOkxAccount?.() ?? null;
          if (!latest || latest.uid !== expectedUid || latest.accountMode !== 'cross' || !sameLiveCredentials(latest.credentials, snapshotCreds)) {
            throw new ContractError(409, 'okx_account_revoked', '平台交易账户（native）OKX 凭据已变更或失效，拒绝发送');
          }
        },
      };
    }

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
    const snapshotCreds: LiveCredentials = { ...oilOkxCredentials };
    return {
      source: 'oil',
      uid: oilOkxBinding.accountId,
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
      },
    };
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

  async function saveDedicated(body: unknown, signal: AbortSignal): Promise<OkxKoruAccountView> {
    savingDedicatedCount++;
    try {
      return await serial(async () => {
        const raw = exactSecretKeys(body, ['apiKey', 'apiSecret', 'passphrase'], ['accountMode']);
        if (raw.accountMode !== undefined && raw.accountMode !== 'cross') {
          throw new ContractError(400, 'okx_account', 'OKX 原生 1:3 策略专用账户仅支持全仓（cross）模式');
        }
        const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : '';
        const apiSecret = typeof raw.apiSecret === 'string' ? raw.apiSecret.trim() : '';
        if (!API_KEY_RE.test(apiKey)) {
          throw new ContractError(400, 'okx_account', 'API Key 须为 1–128 位可打印字符，不含空格');
        }
        if (!API_SECRET_RE.test(apiSecret)) {
          throw new ContractError(400, 'okx_account', 'API Secret 须为 1–256 位可打印字符，不含空格');
        }
        if (!validPassphrase(raw.passphrase)) {
          throw new ContractError(400, 'okx_account', 'Passphrase 须为 8–128 位可打印字符，且首尾不能有空格');
        }
        const passphrase = raw.passphrase;

        if (now() - lastSaveAt < OKX_SAVE_INTERVAL_MS) {
          throw new ContractError(429, 'okx_account_rate', 'OKX 专户保存过于频繁，请 3 秒后再试');
        }
        lastSaveAt = now();

        verifyDedicatedIdentity();
        if (activePositionOrJob()) {
          throw new ContractError(409, 'account_busy', '存在活跃持仓或未结束任务，禁止覆盖或更换当前在用 OKX 专户');
        }

        const verifySignal = anySignal([signal], VERIFY_TIMEOUT_MS);
        let verified;
        try {
          verified = await client.verifyCredentials({ apiKey, apiSecret, passphrase }, verifySignal);
        } catch (err) {
          if (err instanceof ContractError) throw err;
          if (err instanceof OkxAccountDenied) throw new ContractError(400, 'okx_denied', err.message);
          const msg = err instanceof Error && /^暂时无法/.test(err.message)
            ? err.message.slice(0, 160)
            : '暂时无法向 OKX 核实专户凭据，请稍后重试';
          throw new ContractError(503, 'okx_unavailable', msg);
        }

        if (!OKX_USER_ID.test(verified.uid)) {
          throw new ContractError(503, 'okx_unavailable', '暂时无法向 OKX 核实账户 UID，请稍后重试');
        }

        verifyDedicatedIdentity();
        const expectedIdentity = seen;
        const credentialVersion = Math.max(epoch, state?.credentialVersion ?? 0) + 1;
        const next: SavedDedicatedOkx = {
          userId: verified.uid,
          apiKey,
          apiSecret,
          passphrase,
          accountMode: 'cross',
          posMode: verified.posMode,
          credentialVersion,
          savedAt: new Date(now()).toISOString(),
          ...(verified.warnings.length > 0 ? { warnings: verified.warnings.slice(0, 5) } : {}),
        };
        const serialized = `${JSON.stringify(next)}\n`;

        saving = true;
        try {
          seen = await atomicWriteDedicatedFile(file, serialized, expectedIdentity, () => {
            if (activePositionOrJob()) {
              throw new ContractError(409, 'account_busy', '核验期间已有活跃持仓或任务启动，取消覆写 OKX 专户');
            }
          });
          state = next;
          epoch = credentialVersion;
          problem = '';
          revokedByChange = false;
        } finally {
          saving = false;
        }

        log(`除息 OKX 原生：已保存专用全仓账户（UID ${maskOkx(next.userId)}，持仓模式 ${next.posMode}）`);
        return view('dedicated', { posMode: next.posMode });
      });
    } finally {
      savingDedicatedCount--;
    }
  }

  function resetDedicated(activeSource: OkxKoruAccountSource = 'dedicated'): OkxKoruAccountView {
    if (savingDedicatedCount > 0 || saving) {
      throw new ContractError(409, 'account_busy', '专户凭据正在核验保存中，请稍后再重置');
    }
    verifyDedicatedIdentity();
    if (activePositionOrJob()) {
      throw new ContractError(409, 'account_busy', '存在活跃持仓或未结束任务，禁止移除当前在用 OKX 专户');
    }
    try {
      unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new ContractError(500, 'okx_account_remove', 'OKX 专户文件删除失败，请稍后重试');
      }
    }
    state = null;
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

  return {
    resolve,
    tryResolve,
    peekUid,
    saveDedicated,
    resetDedicated,
    view,
    acquireUidLock,
  };
}
