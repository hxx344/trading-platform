// 原生跨所下单账户文件的公共存储与生命周期（L201、L207）：
// 0600 原子写入（O_CREAT | O_EXCL | O_NOFOLLOW + fsync + 改名前身份复核 + rename）、每次读写核对文件身份（不跟随符号链接，
// 删除即吊销、内容/权限不对忽略、外来文件凭据版本只升不降）、租约后的同步写回与 5 秒退避、执行账户异步登记与 [1s, 5s, 15s] 重试、
// 保存串行队列与节流。密钥只留在内存状态与连接器签名路径里，不进入日志、错误与视图。
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError, exactSecretKeys } from '../contracts.ts';

const SYNC_RETRY_MS = [1_000, 5_000, 15_000] as const;
const FLUSH_RETRY_MS = 5_000;
const VERIFY_TIMEOUT_MS = 20_000;
// macOS 与 Linux 都有；Windows 没有这个标志，那里只靠 lstat 排除符号链接与文件身份核对。
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;

/** 文件身份（不跟随符号链接）；文件不在或暂时读不到时为空串。 */
function identityOf(file: string): string {
  try { return stamp(lstatSync(file, { bigint: true })); } catch { return ''; }
}

/** 掩码地址：保留前 6 位与后 4 位（0x1234…abcd）。 */
export const maskAddress = (address: string | null | undefined): string | null => address ? `${address.slice(0, 6)}…${address.slice(-4)}` : null;

export type VenueAccountSyncStatus = 'retrying' | 'failed';

export interface VenueAccountErrorCodes {
  rate: string;
  denied: string;
  unavailable: string;
  changed: string;
  remove: string;
}

export interface VenueAccountChangeIntent<TTarget = unknown> {
  readonly action: 'update' | 'remove';
  readonly target?: TTarget;
}

export interface VenueAccountBaseOptions<TTarget> {
  dir: string;
  now?: () => number;
  log?: (line: string) => void;
  /** 执行器里已登记的凭据版本：新保存的版本须在它之上（凭据版本不能回退）。 */
  storedVersion?: () => number;
  /** 更换或移除前调用；账户有未结束任务或活动规则跨 UID 换绑/删号时抛错（HTTP 409）。 */
  beforeChange?: (intent?: VenueAccountChangeIntent<TTarget>) => void;
  /** 把账户登记到执行器或从中移除。不会在连接器的同步路径里被调用。 */
  onChange?: (target: TTarget) => void;
}

export interface VenueAccountViewContext<TSaved> {
  state: TSaved | null;
  unsaved: boolean;
  syncStatus: VenueAccountSyncStatus | undefined;
  error: string;
  nowMs: number;
}

export interface VenueAccountStoreConfig<
  TSaved extends { credentialVersion: number },
  TKey,
  TView,
  TTarget,
  TInput,
  TVerified,
> extends VenueAccountBaseOptions<TTarget> {
  venueName: string;
  fileName: string;
  maxBytes: number;
  saveIntervalMs: number;
  codes: VenueAccountErrorCodes;
  unavailableFallback: string;
  maxUnavailableLength?: number;
  parseSaved: (content: string) => TSaved;
  serialize: (saved: TSaved) => string;
  isSameCredentials: (previous: TSaved, next: TSaved) => boolean;
  toTarget: (state: TSaved | null) => TTarget;
  toCredentials: (state: TSaved, nowMs: number) => TKey | null;
  extraError?: (state: TSaved | null, nowMs: number) => string;
  buildView: (context: VenueAccountViewContext<TSaved>) => TView;
  parseInput: (body: unknown) => TInput;
  wrapUpdate?: (input: TInput, run: () => Promise<void>) => Promise<void>;
  beforeRateLimit?: (input: TInput) => void;
  verifyInput: (input: TInput, signal: AbortSignal) => Promise<TVerified>;
  isDeniedError: (error: Error) => boolean;
  afterVerify?: (input: TInput, verified: TVerified) => void;
  buildSaved: (input: TInput, verified: TVerified, credentialVersion: number, timestamp: string) => TSaved;
  formatLoadedLog: (saved: TSaved) => string;
  formatSavedLog: (saved: TSaved, verified: TVerified) => string;
}

export interface VenueAccountHandle<TKey, TView> {
  credentials(): TKey | null;
  view(): TView;
  update(body: unknown): Promise<void>;
  remove(body: unknown): Promise<void>;
  syncTradingAccount(): void;
  stop(): void;
}

export interface VenueAccountStore<TSaved, TKey, TView> {
  account: VenueAccountHandle<TKey, TView>;
  currentState(): TSaved | null;
}

/** 按给定身份读文件：身份在读的过程中变了就要求稍后重读，内容或权限不对就当作没有。 */
function readAccountFile<TSaved>(
  file: string,
  identity: string,
  maxBytes: number,
  venueName: string,
  parseSaved: (content: string) => TSaved,
): { saved: TSaved | null; problem: string; retry?: true } {
  if (!identity) return { saved: null, problem: '' };
  const changed = { saved: null, problem: `${venueName} 账户文件正在变更，请稍后刷新。`, retry: true as const };
  const invalid = { saved: null, problem: `保存的 ${venueName} 账户文件无效（不是普通文件或过大），已忽略；请重新保存。` };
  let descriptor: number | undefined, content: string;
  try {
    const link = lstatSync(file, { bigint: true });
    if (link.isSymbolicLink() || !link.isFile()) return invalid;
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
    const metadata = fstatSync(descriptor, { bigint: true });
    if (stamp(metadata) !== identity) return changed;
    if (!metadata.isFile() || metadata.size > maxBytes) return invalid;
    if (metadata.mode & 0o077n) return { saved: null, problem: `保存的 ${venueName} 账户文件权限不是 600，已忽略；请重新保存。` };
    // Bounded read: the file could still grow after fstat (TOCTOU guard).
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (let read; length < buffer.length && (read = readSync(descriptor, buffer, length, buffer.length - length, null)) > 0;) length += read;
    if (length > maxBytes) return invalid;
    content = buffer.toString('utf8', 0, length);
    if (identityOf(file) !== identity) return changed;
  } catch (error) {
    // O_NOFOLLOW 打开符号链接失败（ELOOP）：不是普通文件，不是正在变更。
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return invalid;
    return changed;
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
  try { return { saved: parseSaved(content), problem: '' }; }
  catch { return { saved: null, problem: `保存的 ${venueName} 账户文件内容无效，已忽略；请重新保存。` }; }
}

async function writeAccountFile(
  file: string,
  content: string,
  expect: string,
  changedCode: string,
  venueName: string,
  beforeCommit: () => void,
): Promise<string> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close(); handle = null;
    if (identityOf(file) !== expect) throw new ContractError(409, changedCode, `${venueName} 账户文件在核对后被改动，未写入；请刷新后重试`);
    beforeCommit();
    await rename(temporary, file);
    return written;
  } finally { await handle?.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
}

/** 同步版的改名写入：只用来把抬升后的凭据版本写回已接纳的文件。文件在此期间被改动或写入失败时返回 null，不抛错。 */
function rewriteAccountFile(file: string, content: string, expect: string): string | null {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    writeFileSync(descriptor, content, 'utf8');
    fsyncSync(descriptor);
    const written = stamp(fstatSync(descriptor, { bigint: true }));
    closeSync(descriptor); descriptor = undefined;
    if (identityOf(file) !== expect) return null;
    renameSync(temporary, file);
    return written;
  } catch { return null; }
  finally {
    if (descriptor !== undefined) try { closeSync(descriptor); } catch { /* 已关闭 */ }
    try { unlinkSync(temporary); } catch { /* 已改名或未创建 */ }
  }
}

export function createVenueAccountStore<
  TSaved extends { credentialVersion: number },
  TKey,
  TView,
  TTarget,
  TInput,
  TVerified,
>(config: VenueAccountStoreConfig<TSaved, TKey, TView, TTarget, TInput, TVerified>): VenueAccountStore<TSaved, TKey, TView> {
  const {
    dir, now = Date.now, log = line => process.stderr.write(`${line}\n`), storedVersion, beforeChange, onChange,
    venueName, fileName, maxBytes, saveIntervalMs, codes, unavailableFallback, maxUnavailableLength,
    parseSaved, serialize, isSameCredentials, toTarget, toCredentials, extraError, buildView,
    parseInput, wrapUpdate, beforeRateLimit, verifyInput, isDeniedError, afterVerify, buildSaved, formatLoadedLog, formatSavedLog,
  } = config;
  const file = join(dir, fileName);
  let seen = identityOf(file);
  const loaded = readAccountFile(file, seen, maxBytes, venueName, parseSaved);
  let state: TSaved | null = loaded.saved, problem = loaded.problem, retryRead = loaded.retry === true;
  /** 内存里的凭据版本高于文件里的版本、尚未写回。 */
  let unsaved = false, flushAt = -Infinity, flushWarned = false;
  /** syncTradingAccount 之后才为真：那时进程已拿到写入租约。此前任何入口（含 view、credentials）都不写文件。 */
  let leased = false;
  // 启动时读到的文件版本低于执行器里登记过的版本，说明文件被换成了旧的或外来的一份：抬到登记版本之上，否则登记会按「凭据版本不能回退」被拒。
  // 这里只改内存；写回等到 syncTradingAccount 之后（进程已拿到写入租约），不在构造时动文件。
  if (state) {
    const stored = storedVersion?.() ?? 0;
    if (state.credentialVersion < stored) { state = { ...state, credentialVersion: stored + 1 }; unsaved = true; }
  }
  let saving = false, queue: Promise<unknown> = Promise.resolve(), lastSave = -Infinity, epoch = state?.credentialVersion ?? 0;
  let sync: { failures: number; retryAt: number | null } | null = null, syncTimer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  if (problem) log(`原生跨所：${problem}`);

  /** 登记或移除执行账户；失败按 1、5、15 秒重试三次，之后等下一次变更或页面保存。 */
  const runSync = (): void => {
    const attempt = sync;
    if (!onChange || !attempt || stopped || saving) return;
    try {
      onChange(toTarget(state));
      if (sync === attempt) sync = null;
    } catch {
      if (sync !== attempt) return;
      const delay = SYNC_RETRY_MS[attempt.failures];
      sync = { failures: attempt.failures + 1, retryAt: delay === undefined ? null : now() + delay };
      log(delay === undefined ? `原生跨所：${venueName} 执行账户同步失败，自动重试已结束。` : `原生跨所：${venueName} 执行账户同步失败，稍后重试。`);
      if (delay !== undefined) schedule(delay);
    }
  };
  /** 总是延后到当前调用栈之外：连接器在执行器的写事务里读凭据时不能回写执行器。 */
  function schedule(delay: number): void {
    if (stopped || !onChange) return;
    if (syncTimer) clearTimeout(syncTimer);
    syncTimer = setTimeout(() => { syncTimer = null; runSync(); }, delay);
    (syncTimer as { unref?: () => void }).unref?.();
  }
  const changed = (): void => { sync = { failures: 0, retryAt: now() }; schedule(0); };

  /**
   * 内存版本与文件版本不一致时把内存版本写回文件（600、改名写入、改名前核对身份）：文件、内存与执行器登记三者一致，
   * 之后的重启才是「版本相等、无需重新登记」。失败时页面视图给提示，至多每 5 秒重试一次。
   */
  const flush = (): void => {
    if (!leased || !unsaved || saving || !state || now() < flushAt) return;
    const written = rewriteAccountFile(file, serialize(state), seen);
    if (written) { seen = written; unsaved = false; flushWarned = false; return; }
    flushAt = now() + FLUSH_RETRY_MS;
    if (!flushWarned) { flushWarned = true; log(`原生跨所：${venueName} 账户的凭据版本未能写回文件，稍后重试；持续失败请在页面重新保存。`); }
  };

  /** 每个入口先核对文件：不在或无效就清空内存里的密钥；被别人换成另一份有效文件就改用它，凭据版本只升不降。 */
  const refresh = (): void => {
    if (saving) return;
    const current = identityOf(file);
    if (current === seen && !retryRead) { flush(); return; }
    seen = current;
    const next = readAccountFile(file, current, maxBytes, venueName, parseSaved);
    retryRead = next.retry === true;
    const had = state;
    if (!next.saved) {
      state = null; unsaved = false; flushWarned = false;
      const reason = next.problem || (had ? `${venueName} 账户文件已被删除，已停用该账户。` : '');
      if (reason && reason !== problem) log(`原生跨所：${reason}`);
      problem = next.problem;
      if (had) changed();
      return;
    }
    problem = '';
    const same = had !== null && isSameCredentials(had, next.saved);
    // 外来文件的版本须高于内存与执行器里见过的版本：凭据版本不能回退。
    const version = same ? Math.max(had.credentialVersion, next.saved.credentialVersion) : Math.max(next.saved.credentialVersion, epoch + 1, (storedVersion?.() ?? 0) + 1);
    state = { ...next.saved, credentialVersion: version };
    epoch = Math.max(epoch, version);
    // 不论内容是否相同：文件里的版本低于内存版本就写回，否则下次重启会按「低于登记版本」再抬一次。
    unsaved = version !== next.saved.credentialVersion; flushAt = -Infinity;
    flush();
    // 内容相同但文件里的版本更高（别的写者写回过）：内存跟上，并重新登记，否则内存版本与登记版本不一致。
    if (same && version !== had.credentialVersion) changed();
    if (!same) { log(formatLoadedLog(state)); changed(); }
  };

  const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => undefined); return next; };

  const account: VenueAccountHandle<TKey, TView> = {
    credentials(): TKey | null {
      refresh();
      // 页面正在保存时不接纳新文件，但磁盘身份已变就先停用旧凭据（L207）。
      if (saving && identityOf(file) !== seen) return null;
      if (!state) return null;
      return toCredentials(state, now());
    },
    view(): TView {
      refresh();
      const nowMs = now();
      if (sync && sync.retryAt !== null && sync.retryAt <= nowMs && !syncTimer) schedule(0);
      const syncStatus: VenueAccountSyncStatus | undefined = sync && sync.failures > 0 ? (sync.retryAt === null ? 'failed' : 'retrying') : undefined;
      const error = [
        problem,
        unsaved ? `${venueName} 账户的凭据版本尚未写回文件，请重新保存。` : '',
        extraError ? extraError(state, nowMs) : '',
        syncStatus === 'retrying' ? `${venueName} 执行账户尚待同步，后台将重试。` : syncStatus === 'failed' ? `${venueName} 执行账户同步失败，请重新保存。` : '',
      ].filter(Boolean).join(' ');
      return buildView({ state, unsaved, syncStatus, error, nowMs });
    },
    update(body: unknown): Promise<void> {
      return serial(async () => {
        const input = parseInput(body);
        const run = async (): Promise<void> => {
          beforeRateLimit?.(input);
          if (now() - lastSave < saveIntervalMs) throw new ContractError(429, codes.rate, '保存过于频繁，请稍后再试');
          lastSave = now();
          refresh();
          beforeChange?.({ action: 'update' });
          const verifying = new AbortController(), timer = setTimeout(() => verifying.abort(), VERIFY_TIMEOUT_MS);
          let verified: TVerified;
          try { verified = await verifyInput(input, verifying.signal); }
          catch (error) {
            if (error instanceof ContractError) throw error;
            if (error instanceof Error && isDeniedError(error)) throw new ContractError(400, codes.denied, error.message);
            const message = error instanceof Error && /^暂时无法/.test(error.message)
              ? (maxUnavailableLength !== undefined ? error.message.slice(0, maxUnavailableLength) : error.message)
              : unavailableFallback;
            throw new ContractError(503, codes.unavailable, message);
          } finally { clearTimeout(timer); }
          afterVerify?.(input, verified);
          refresh();
          const credentialVersion = Math.max(epoch, state?.credentialVersion ?? 0, storedVersion?.() ?? 0) + 1;
          const next = buildSaved(input, verified, credentialVersion, new Date(now()).toISOString());
          const nextTarget = toTarget(next);
          saving = true;
          try {
            // 改名前再核对一次占用（含已解析出的新 UID / 账户模式）：核对凭据期间可能有任务或规则开始，跨 UID 换绑在此拦截不落盘。
            seen = await writeAccountFile(file, serialize(next), seen, codes.changed, venueName, () => beforeChange?.({ action: 'update', target: nextTarget }));
            state = next; problem = ''; retryRead = false; epoch = credentialVersion; unsaved = false; flushWarned = false;
          } finally { saving = false; }
          log(formatSavedLog(next, verified));
          sync = { failures: 0, retryAt: now() };
          runSync();
        };
        if (wrapUpdate) await wrapUpdate(input, run);
        else await run();
      });
    },
    remove(body: unknown): Promise<void> {
      return serial(async () => {
        exactSecretKeys(body, []);
        refresh();
        beforeChange?.({ action: 'remove' });
        saving = true;
        try {
          if (identityOf(file) !== seen) throw new ContractError(409, codes.changed, `${venueName} 账户文件在移除前被改动，未删除；请刷新后重试`);
          await unlink(file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ContractError(500, codes.remove, `${venueName} 账户文件删除失败，请稍后重试`); });
          state = null; problem = ''; retryRead = false; unsaved = false; flushWarned = false; seen = identityOf(file);
        } finally { saving = false; }
        log(`原生跨所：已移除 ${venueName} 账户`);
        sync = { failures: 0, retryAt: now() };
        runSync();
      });
    },
    syncTradingAccount(): void {
      leased = true;
      refresh();
      flush();
      sync = { failures: 0, retryAt: now() };
      runSync();
    },
    stop(): void { stopped = true; if (syncTimer) clearTimeout(syncTimer); syncTimer = null; },
  };

  return {
    account,
    currentState(): TSaved | null {
      refresh();
      if (saving && identityOf(file) !== seen) return null;
      return state;
    },
  };
}
