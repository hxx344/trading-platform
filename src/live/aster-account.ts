// 原生跨所的 Aster 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：页面录入账户地址（user）、API 钱包地址（signer）与
// API 钱包私钥，存在 <data>/aster-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对
// 文件身份（设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的私钥（L207）。
// 私钥只在本文件与连接器的签名调用里出现；视图、日志、错误都只带掩码地址。
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { AsterClient, ORDER_REJECTIONS, classify, parseAsterCredentials, type AsterCredentials } from './aster-client.ts';
import { isRecord } from './http.ts';

export const ASTER_ACCOUNT_FILE = 'aster-account.json';
const MAX_BYTES = 4_096;
/** 两次保存至少隔这么久：每次保存都要向 Aster 核对凭据。 */
export const ASTER_SAVE_INTERVAL_MS = 3_000;
const SYNC_RETRY_MS = [1_000, 5_000, 15_000] as const;
const FLUSH_RETRY_MS = 5_000;
// macOS 与 Linux 都有；Windows 没有这个标志，那里只靠 lstat 排除符号链接。
const O_NOFOLLOW = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;

export interface AsterKey extends AsterCredentials { credentialVersion: number }
interface Saved extends AsterKey { savedAt: string }

export type AsterAccountTarget = { action: 'unregister' } | { action: 'register'; address: string; credentialVersion: number };
export interface AsterAccountView {
  available: true; configured: boolean; status: 'missing' | 'ready';
  userMasked: string | null; signerMasked: string | null;
  savedAt: string | null; credentialVersion: number; error: string;
  accountSync?: 'retrying' | 'failed';
}
/** 别的 ASTER 模块（配对、接针、拆单）在用的账户与 API 钱包：原生跨所的账户不能与它们共用。 */
export interface AsterReservedAccount { user: string; signer: string }

/** 交易所明确答复凭据不能用于原生跨所（签名被拒、账户不可交易、持仓或保证金模式不符）；其余错误只表示暂时无法核实。 */
export class AsterAccountDenied extends Error {}

/** 签名或 API 钱包被拒的错误码：-1002 未授权、-1022 签名无效、-2014/-2015 API 钱包无效或无权限。 */
const AUTH_DENIED_CODES: ReadonlySet<number> = new Set([-1002, -1022, -2014, -2015]);

/**
 * 用签名接口向 Aster 核对：凭据能签名读取账户且 canTrade 为真（accountWithJoinMargin，权重 5）；持仓为单向模式
 * （positionSide/dual，权重 30）；多资产保证金模式读得到时须关闭（multiAssetsMargin，权重 30）。
 */
export async function verifyAsterAccount(client: AsterClient, credentials: AsterCredentials, signal: AbortSignal): Promise<void> {
  const read = async (path: string, weight: number, what: string): Promise<Record<string, unknown>> => {
    let reply;
    try { reply = await client.signed(credentials, { method: 'GET', path, params: {}, weight, priority: 'normal', withUser: true }, { signal }); }
    catch { throw new Error(`暂时无法向 Aster 核实${what}`); }
    const failure = classify(reply, ORDER_REJECTIONS, client.requestBudget, 'Aster 账户核对');
    if (failure) {
      if (failure.code !== null && AUTH_DENIED_CODES.has(failure.code) && reply.status < 500) throw new AsterAccountDenied(`Aster 拒绝了该 API 钱包的签名请求，请核对账户地址、API 钱包地址与私钥（${failure.message}）`);
      throw new Error(`暂时无法向 Aster 核实${what}`);
    }
    if (!isRecord(reply.data)) throw new Error(`暂时无法向 Aster 核实${what}`);
    return reply.data;
  };
  const account = await read('/fapi/v3/accountWithJoinMargin', 5, '账户');
  if (account.canTrade === false) throw new AsterAccountDenied('Aster 答复该账户当前不可交易');
  if (account.canTrade !== true) throw new Error('暂时无法向 Aster 核实账户是否可交易');
  const mode = await read('/fapi/v3/positionSide/dual', 30, '持仓模式');
  if (mode.dualSidePosition === true) throw new AsterAccountDenied('Aster 账户须为单向持仓模式，请在 Aster 关闭双向持仓后再保存');
  if (mode.dualSidePosition !== false) throw new Error('暂时无法向 Aster 核实持仓模式');
  let assets: Record<string, unknown> | null = null;
  try { assets = await read('/fapi/v3/multiAssetsMargin', 30, '保证金模式'); }
  catch (error) { if (error instanceof AsterAccountDenied) throw error; }
  if (assets?.multiAssetsMargin === true) throw new AsterAccountDenied('Aster 账户须关闭多资产保证金模式（以 USDT 单独结算），请在 Aster 关闭后再保存');
}

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;
/** 文件身份（不跟随符号链接）；文件不在或暂时读不到时为空串。 */
function identityOf(file: string): string {
  try { return stamp(lstatSync(file, { bigint: true })); } catch { return ''; }
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as unknown;
  if (!isRecord(raw) || Object.keys(raw).sort().join(',') !== 'credentialVersion,privateKey,savedAt,signer,user') throw new Error();
  const { credentialVersion, savedAt } = raw;
  if (!Number.isSafeInteger(credentialVersion) || (credentialVersion as number) < 1 || typeof savedAt !== 'string' || !Number.isFinite(Date.parse(savedAt))) throw new Error();
  const credentials = parseAsterCredentials({ user: raw.user, signer: raw.signer, privateKey: raw.privateKey }, 'Aster 账户');
  // 文件里只存规范形式：小写地址、0x 前缀私钥。
  if (credentials.user !== raw.user || credentials.signer !== raw.signer || credentials.privateKey !== raw.privateKey) throw new Error();
  return { ...credentials, credentialVersion: credentialVersion as number, savedAt };
}

/** 按给定身份读文件：身份在读的过程中变了就要求稍后重读，内容或权限不对就当作没有。 */
function readFile(file: string, identity: string): { saved: Saved | null; problem: string; retry?: true } {
  if (!identity) return { saved: null, problem: '' };
  const changed = { saved: null, problem: 'Aster 账户文件正在变更，请稍后刷新。', retry: true as const };
  const invalid = { saved: null, problem: '保存的 Aster 账户文件无效（不是普通文件或过大），已忽略；请重新保存。' };
  let descriptor: number | undefined, content: string;
  try {
    const link = lstatSync(file, { bigint: true });
    if (link.isSymbolicLink() || !link.isFile()) return invalid;
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | O_NOFOLLOW);
    const metadata = fstatSync(descriptor, { bigint: true });
    if (stamp(metadata) !== identity) return changed;
    if (!metadata.isFile() || metadata.size > MAX_BYTES) return invalid;
    if (metadata.mode & 0o077n) return { saved: null, problem: '保存的 Aster 账户文件权限不是 600，已忽略；请重新保存。' };
    content = readFileSync(descriptor, 'utf8');
    if (identityOf(file) !== identity) return changed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return invalid;
    return changed;
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
  try { return { saved: parseSaved(content), problem: '' }; }
  catch { return { saved: null, problem: '保存的 Aster 账户文件内容无效，已忽略；请重新保存。' }; }
}

const serialized = (saved: Saved): string => `${JSON.stringify({ user: saved.user, signer: saved.signer, privateKey: saved.privateKey, credentialVersion: saved.credentialVersion, savedAt: saved.savedAt })}\n`;

async function writeFile(file: string, next: Saved, expect: string, beforeCommit: () => void): Promise<string> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(serialized(next), 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close(); handle = null;
    if (identityOf(file) !== expect) throw new ContractError(409, 'aster_account_changed', 'Aster 账户文件在核对后被改动，未写入；请刷新后重试');
    beforeCommit();
    await rename(temporary, file);
    return written;
  } finally { await handle?.close().catch(() => undefined); await unlink(temporary).catch(() => undefined); }
}

/** 同步版的改名写入：只用来把抬升后的凭据版本写回已接纳的文件。文件在此期间被改动或写入失败时返回 null，不抛错。 */
function rewriteFile(file: string, next: Saved, expect: string): string | null {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    writeFileSync(descriptor, serialized(next), 'utf8');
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

const mask = (address: string | null | undefined): string | null => address ? `${address.slice(0, 6)}…${address.slice(-4)}` : null;
const RESERVED_MESSAGE = '原生跨所的 Aster 账户须与 ASTER 配对、接针、拆单账户及其 API 钱包分开';

export interface AsterAccountOptions {
  dir: string;
  /** 向 Aster 核对凭据；抛 AsterAccountDenied 表示明确不成立，其他错误表示暂时无法核实。 */
  verify: (credentials: AsterCredentials, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  /** 执行器里已登记的凭据版本：新保存的版本须在它之上（凭据版本不能回退）。 */
  storedVersion?: () => number;
  /** 更换或移除前调用；账户有未结束任务时抛错（HTTP 409）。 */
  beforeChange?: () => void;
  /** 把账户登记到执行器或从中移除。不会在连接器的同步路径里被调用。 */
  onChange?: (target: AsterAccountTarget) => void;
  /** 别的 ASTER 模块在用的账户与 API 钱包（小写地址）。 */
  reserved?: () => readonly AsterReservedAccount[];
}
export type AsterAccount = ReturnType<typeof createAsterAccount>;

export function createAsterAccount({ dir, verify, now = Date.now, log = line => process.stderr.write(`${line}\n`), storedVersion, beforeChange, onChange, reserved }: AsterAccountOptions) {
  const file = join(dir, ASTER_ACCOUNT_FILE);
  let seen = identityOf(file);
  const loaded = readFile(file, seen);
  let state: Saved | null = loaded.saved, problem = loaded.problem, retryRead = loaded.retry === true;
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
  let pending: AsterCredentials | null = null;
  let sync: { failures: number; retryAt: number | null } | null = null, syncTimer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  if (problem) log(`原生跨所：${problem}`);

  /** 与别的 ASTER 模块共用了账户或 API 钱包：任一地址相同即算。读不到保留清单时按冲突处理。 */
  const conflicts = (user: string, signer: string): boolean => {
    let list: readonly AsterReservedAccount[];
    try { list = reserved?.() ?? []; } catch { return true; }
    return list.some(item => [item.user, item.signer].some(address => {
      const lower = typeof address === 'string' ? address.toLowerCase() : '';
      return lower === user || lower === signer;
    }));
  };

  const target = (): AsterAccountTarget => state ? { action: 'register', address: state.user, credentialVersion: state.credentialVersion } : { action: 'unregister' };
  /** 登记或移除执行账户；失败按 1、5、15 秒重试三次，之后等下一次变更或页面保存。 */
  const runSync = (): void => {
    const attempt = sync;
    if (!onChange || !attempt || stopped || saving) return;
    try {
      onChange(target());
      if (sync === attempt) sync = null;
    } catch {
      if (sync !== attempt) return;
      const delay = SYNC_RETRY_MS[attempt.failures];
      sync = { failures: attempt.failures + 1, retryAt: delay === undefined ? null : now() + delay };
      log(delay === undefined ? '原生跨所：Aster 执行账户同步失败，自动重试已结束。' : '原生跨所：Aster 执行账户同步失败，稍后重试。');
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
    const written = rewriteFile(file, state, seen);
    if (written) { seen = written; unsaved = false; flushWarned = false; return; }
    flushAt = now() + FLUSH_RETRY_MS;
    if (!flushWarned) { flushWarned = true; log('原生跨所：Aster 账户的凭据版本未能写回文件，稍后重试；持续失败请在页面重新保存。'); }
  };

  /** 每个入口先核对文件：不在或无效就清空内存里的私钥；被别人换成另一份有效文件就改用它，凭据版本只升不降。 */
  const refresh = (): void => {
    if (saving) return;
    const current = identityOf(file);
    if (current === seen && !retryRead) { flush(); return; }
    seen = current;
    const next = readFile(file, current);
    retryRead = next.retry === true;
    const had = state;
    if (!next.saved) {
      state = null; unsaved = false; flushWarned = false;
      const reason = next.problem || (had ? 'Aster 账户文件已被删除，已停用该账户。' : '');
      if (reason && reason !== problem) log(`原生跨所：${reason}`);
      problem = next.problem;
      if (had) changed();
      return;
    }
    problem = '';
    const same = had && had.user === next.saved.user && had.signer === next.saved.signer && had.privateKey === next.saved.privateKey;
    // 外来文件的版本须高于内存与执行器里见过的版本：凭据版本不能回退。
    const version = same ? Math.max(had.credentialVersion, next.saved.credentialVersion) : Math.max(next.saved.credentialVersion, epoch + 1, (storedVersion?.() ?? 0) + 1);
    state = { ...next.saved, credentialVersion: version };
    epoch = Math.max(epoch, version);
    // 不论内容是否相同：文件里的版本低于内存版本就写回，否则下次重启会按「低于登记版本」再抬一次。
    unsaved = version !== next.saved.credentialVersion; flushAt = -Infinity;
    flush();
    // 内容相同但文件里的版本更高（别的写者写回过）：内存跟上，并重新登记，否则内存版本与登记版本不一致。
    if (same && version !== had.credentialVersion) changed();
    if (!same) { log(`原生跨所：已载入数据目录中的 Aster 账户（${mask(state.user)}，凭据版本 ${version}）`); changed(); }
  };

  const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => undefined); return next; };

  return {
    /** 当前可用于签名的凭据；文件不在、无效、正被替换或与别的 ASTER 模块共用账户时为 null。 */
    credentials(): AsterKey | null {
      refresh();
      // 页面正在保存时不接纳新文件，但磁盘身份已变就先停用旧凭据（L207）。
      if (saving && identityOf(file) !== seen) return null;
      if (!state || conflicts(state.user, state.signer)) return null;
      const { user, signer, privateKey, credentialVersion } = state;
      return { user, signer, privateKey, credentialVersion };
    },
    view(): AsterAccountView {
      refresh();
      if (sync && sync.retryAt !== null && sync.retryAt <= now() && !syncTimer) schedule(0);
      const syncStatus = sync && sync.failures > 0 ? (sync.retryAt === null ? 'failed' as const : 'retrying' as const) : undefined;
      const shared = state !== null && conflicts(state.user, state.signer);
      const error = [problem, unsaved ? 'Aster 账户的凭据版本尚未写回文件，请重新保存。' : '', shared ? `${RESERVED_MESSAGE}，该账户已停用。` : '',
        syncStatus === 'retrying' ? 'Aster 执行账户尚待同步，后台将重试。' : syncStatus === 'failed' ? 'Aster 执行账户同步失败，请重新保存。' : ''].filter(Boolean).join(' ');
      return {
        available: true, configured: state !== null, status: state ? 'ready' : 'missing',
        userMasked: mask(state?.user), signerMasked: mask(state?.signer), savedAt: state?.savedAt ?? null,
        credentialVersion: state?.credentialVersion ?? 0, error, ...(syncStatus ? { accountSync: syncStatus } : {}),
      };
    },
    /** 当前及正在保存的账户与 API 钱包地址，不做冲突过滤，供其他 ASTER 模块同步拒绝共用。 */
    walletAddresses(): string[] {
      refresh();
      return [...new Set([...(state ? [state.user, state.signer] : []), ...(pending ? [pending.user, pending.signer] : [])])];
    },
    /** 保存：核对凭据后写入文件并登记执行账户。任何一步不成立都不改动现有账户。 */
    update(body: unknown): Promise<void> {
      return serial(async () => {
        const raw = exactSecretKeys(body, ['user', 'signer', 'privateKey']);
        let credentials: AsterCredentials;
        try { credentials = parseAsterCredentials({ user: raw.user, signer: raw.signer, privateKey: raw.privateKey }, 'Aster 账户'); }
        catch (error) { throw new ContractError(400, 'aster_account', error instanceof Error ? error.message : 'Aster 账户格式无效'); }
        // 从首次冲突检查前一直预占到登记结束；接针的 otherAddresses 能同时看到活动与预占地址。
        pending = credentials;
        try {
          if (conflicts(credentials.user, credentials.signer)) throw new ContractError(409, 'aster_account_reserved', RESERVED_MESSAGE);
          if (now() - lastSave < ASTER_SAVE_INTERVAL_MS) throw new ContractError(429, 'aster_account_rate', '保存过于频繁，请稍后再试');
          lastSave = now();
          refresh();
          beforeChange?.();
          const verifying = new AbortController(), timer = setTimeout(() => verifying.abort(), 20_000);
          try { await verify(credentials, verifying.signal); }
          catch (error) {
            if (error instanceof AsterAccountDenied) throw new ContractError(400, 'aster_denied', error.message);
            throw new ContractError(503, 'aster_unavailable', error instanceof Error && /^暂时无法/.test(error.message) ? error.message : '暂时无法向 Aster 核实账户，请稍后重试');
          } finally { clearTimeout(timer); }
          // 核对期间别的模块可能换了账户。
          if (conflicts(credentials.user, credentials.signer)) throw new ContractError(409, 'aster_account_reserved', RESERVED_MESSAGE);
          refresh();
          const credentialVersion = Math.max(epoch, state?.credentialVersion ?? 0, storedVersion?.() ?? 0) + 1;
          const next: Saved = { ...credentials, credentialVersion, savedAt: new Date(now()).toISOString() };
          saving = true;
          try {
            // 改名前再核对一次占用：核对凭据期间可能有任务开始。
            seen = await writeFile(file, next, seen, () => beforeChange?.());
            state = next; problem = ''; retryRead = false; epoch = credentialVersion; unsaved = false; flushWarned = false;
          } finally { saving = false; }
          log(`原生跨所：已保存 Aster 账户（${mask(credentials.user)}，API 钱包 ${mask(credentials.signer)}，凭据版本 ${credentialVersion}）`);
          sync = { failures: 0, retryAt: now() };
          runSync();
        } finally { pending = null; }
      });
    },
    /** 移除：删掉文件、清空内存并从执行器移除账户。 */
    remove(body: unknown): Promise<void> {
      return serial(async () => {
        exactSecretKeys(body, []);
        refresh();
        beforeChange?.();
        saving = true;
        try {
          await unlink(file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ContractError(500, 'aster_account_remove', 'Aster 账户文件删除失败，请稍后重试'); });
          state = null; problem = ''; retryRead = false; unsaved = false; flushWarned = false; seen = identityOf(file);
        } finally { saving = false; }
        log('原生跨所：已移除 Aster 账户');
        sync = { failures: 0, retryAt: now() };
        runSync();
      });
    },
    /** 启动时把磁盘上的状态同步到执行器（有账户就登记，没有就移除遗留登记）。 */
    syncTradingAccount(): void {
      leased = true;
      refresh();
      flush();
      sync = { failures: 0, retryAt: now() };
      runSync();
    },
    stop(): void { stopped = true; if (syncTimer) clearTimeout(syncTimer); syncTimer = null; },
  };
}
