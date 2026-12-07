// 原生跨所的 Bitget 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：页面录入经典合约账户的 API Key、Secret 与 Passphrase，
// 存在 <data>/bitget-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对文件身份
// （设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的密钥（L201、L207）。
// Secret 与 Passphrase 只在本文件与连接器的签名调用里出现；视图、日志、错误都只带打码的 API Key 与用户编号。
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { isRecord } from './http.ts';
import { BITGET_PRODUCT_TYPE, type BitgetCredentials } from './bitget-signing.ts';

export const BITGET_ACCOUNT_FILE = 'bitget-account.json';
const MAX_BYTES = 8_192;
/** 两次保存至少隔这么久：每次保存都要向 Bitget 核对凭据（API Key 信息接口限 1 次/秒）。 */
export const BITGET_SAVE_INTERVAL_MS = 3_000;
export const BITGET_USER_ID = /^[0-9A-Za-z_-]{1,64}$/;
const API_KEY = /^[\x21-\x7e]{1,128}$/, API_SECRET = /^[\x21-\x7e]{1,256}$/, PASSPHRASE = /^[\x21-\x7e]{1,128}$/;
const SYNC_RETRY_MS = [1_000, 5_000, 15_000] as const;
const FLUSH_RETRY_MS = 5_000;
const MAX_WARNINGS = 5;
// Windows 没有 O_NOFOLLOW；那里只靠文件身份核对。
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export interface BitgetKey extends BitgetCredentials {
  /** Bitget 用户编号（UID），由核对结果给出，是执行账户的真实身份。 */ userId: string;
  credentialVersion: number;
}
interface Saved extends BitgetKey { savedAt: string; warnings?: string[] }

export type BitgetAccountTarget = { action: 'unregister' } | { action: 'register'; accountId: string; credentialVersion: number };
export interface BitgetAccountView {
  available: true; configured: boolean; status: 'missing' | 'ready';
  apiKeyMasked: string | null; userIdMasked: string | null; savedAt: string | null; credentialVersion: number;
  /** 保存时核对出的提醒（如 API Key 开了提现权限）；不拦截保存。 */ warnings: string[];
  /** 抬升后的凭据版本尚未写回文件。 */ versionUnsaved: boolean;
  error: string;
  accountSync?: 'retrying' | 'failed';
}

/** 交易所明确答复凭据不能用（密钥无效、权限不足、IP 不在白名单、UTA 账户、双向持仓等）；其余错误只表示暂时无法核实。 */
export class BitgetAccountDenied extends Error {}

/** 一次已签名 GET 的应答：HTTP 状态、信封的 code / msg / data。 */
export interface BitgetReply { status: number; code: string | null; msg: string; data: unknown; requestTime: number | null }
export type BitgetSignedGet = (key: BitgetCredentials, path: string, params: Record<string, string>, signal: AbortSignal) => Promise<BitgetReply>;
export interface BitgetVerified { userId: string; warnings: string[] }

/** 明确说明凭据不能用的错误码（官方 REST 错误表）。40085：账户已升级为统一账户（UTA），经典接口不可用。 */
export const BITGET_DENIED_CODES: Readonly<Record<string, string>> = {
  '40001': '请求缺少 ACCESS_KEY', '40002': '请求缺少签名', '40003': '请求缺少时间戳', '40006': 'API Key 无效', '40009': '签名错误，请核对 API Secret',
  '40011': '缺少 Passphrase', '40012': 'API Key 或 Passphrase 不正确', '40014': 'API Key 权限不足', '40018': '请求 IP 无效',
  '40036': 'Passphrase 不正确', '40037': 'API Key 不存在', '40038': '本机 IP 不在该 API Key 的白名单内',
  '40085': '该账户已升级为统一账户（UTA），这里只支持经典合约账户',
};
export const BITGET_UTA_CODE = '40085';
const ORDER_WRITE = 'coow', POSITION_WRITE = 'cpow', POSITION_READ = 'cpor', WITHDRAW = 'wwow';

/**
 * 向 Bitget 核对凭据：API Key 有效并取得用户编号；有合约订单读写与合约持仓读取权限（只读 Key 拒绝）；合约账户是经典账户
 * （UTA 答 40085，拒绝）且为单向持仓。开了提现权限不拦，给提醒。
 */
export async function verifyBitgetAccount(request: BitgetSignedGet, key: BitgetCredentials, signal: AbortSignal): Promise<BitgetVerified> {
  const read = async (path: string, params: Record<string, string>, what: string): Promise<unknown> => {
    let reply: BitgetReply;
    try { reply = await request(key, path, params, signal); } catch { throw new Error(`暂时无法向 Bitget 核实${what}`); }
    if (reply.status === 200 && reply.code === '00000') return reply.data;
    const denied = reply.code !== null && reply.status < 500 && reply.status !== 429 && Object.hasOwn(BITGET_DENIED_CODES, reply.code) ? BITGET_DENIED_CODES[reply.code] : undefined;
    if (denied !== undefined) throw new BitgetAccountDenied(`Bitget 拒绝了这组凭据：${denied}`);
    throw new Error(`暂时无法向 Bitget 核实${what}（HTTP ${reply.status}${reply.code ? `，错误码 ${reply.code}` : ''}）`);
  };
  const info = await read('/api/v2/spot/account/info', {}, ' API Key 信息');
  if (!isRecord(info)) throw new Error('暂时无法向 Bitget 核实 API Key 信息');
  const userId = typeof info.userId === 'number' && Number.isSafeInteger(info.userId) && info.userId > 0 ? String(info.userId) : info.userId;
  if (typeof userId !== 'string' || !BITGET_USER_ID.test(userId)) throw new Error('暂时无法向 Bitget 核实用户编号');
  if (!Array.isArray(info.authorities) || info.authorities.length > 100 || info.authorities.some(item => typeof item !== 'string')) throw new Error('暂时无法向 Bitget 核实 API Key 权限');
  const authorities = new Set((info.authorities as string[]).map(item => item.trim().toLowerCase()));
  if (!authorities.has(ORDER_WRITE)) throw new BitgetAccountDenied('该 API Key 没有合约订单读写权限（只读 Key 不能下单），请在 Bitget 开启「合约订单 读写」后重新保存');
  if (!authorities.has(POSITION_WRITE) && !authorities.has(POSITION_READ)) throw new BitgetAccountDenied('该 API Key 没有合约持仓读取权限，请在 Bitget 开启「合约持仓」后重新保存');
  const warnings = authorities.has(WITHDRAW) ? ['该 API Key 开启了提现权限，本平台不使用提现，建议在 Bitget 关闭'] : [];
  const account = await read('/api/v2/mix/account/account', { symbol: 'BTCUSDT', productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' }, '合约账户');
  if (!isRecord(account)) throw new Error('暂时无法向 Bitget 核实合约账户');
  if (account.posMode === 'hedge_mode') throw new BitgetAccountDenied('Bitget 合约账户是双向持仓，请在 Bitget 合约设置里切换为单向持仓后重新保存');
  if (account.posMode !== 'one_way_mode') throw new Error('暂时无法向 Bitget 核实持仓模式');
  return { userId, warnings };
}

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;
/** 文件身份；文件不在或暂时读不到时为空串。 */
function identityOf(file: string): string {
  try { return stamp(statSync(file, { bigint: true })); } catch { return ''; }
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as Partial<Saved>;
  if (!isRecord(raw) || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.userId !== 'string' || !BITGET_USER_ID.test(raw.userId) || typeof raw.apiKey !== 'string' || !API_KEY.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET.test(raw.apiSecret) || typeof raw.passphrase !== 'string' || !PASSPHRASE.test(raw.passphrase)
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))) throw new Error();
  if (raw.warnings !== undefined && (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_WARNINGS || raw.warnings.some(item => typeof item !== 'string' || item.length > 200))) throw new Error();
  return {
    userId: raw.userId, apiKey: raw.apiKey, apiSecret: raw.apiSecret, passphrase: raw.passphrase, credentialVersion: raw.credentialVersion as number,
    savedAt: raw.savedAt, ...(raw.warnings?.length ? { warnings: [...raw.warnings] } : {}),
  };
}

/** 按给定身份读文件：身份在读的过程中变了就要求稍后重读，内容或权限不对就当作没有。 */
function readFile(file: string, identity: string): { saved: Saved | null; problem: string; retry?: true } {
  if (!identity) return { saved: null, problem: '' };
  const changed = { saved: null, problem: 'Bitget 账户文件正在变更，请稍后刷新。', retry: true as const };
  let descriptor: number | undefined, content: string;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | NOFOLLOW);
    const metadata = fstatSync(descriptor, { bigint: true });
    if (stamp(metadata) !== identity) return changed;
    if (!metadata.isFile() || metadata.size > MAX_BYTES) return { saved: null, problem: '保存的 Bitget 账户文件无效（不是普通文件或过大），已忽略；请重新保存。' };
    if (metadata.mode & 0o077n) return { saved: null, problem: '保存的 Bitget 账户文件权限不是 600，已忽略；请重新保存。' };
    content = readFileSync(descriptor, 'utf8');
    if (identityOf(file) !== identity) return changed;
  } catch (error) {
    // O_NOFOLLOW 打开符号链接失败（ELOOP）：不是普通文件，不是正在变更。
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') return { saved: null, problem: '保存的 Bitget 账户文件无效（不是普通文件或过大），已忽略；请重新保存。' };
    return changed;
  } finally { if (descriptor !== undefined) closeSync(descriptor); }
  try { return { saved: parseSaved(content), problem: '' }; }
  catch { return { saved: null, problem: '保存的 Bitget 账户文件内容无效，已忽略；请重新保存。' }; }
}

const serialize = (next: Saved): string => `${JSON.stringify({
  userId: next.userId, apiKey: next.apiKey, apiSecret: next.apiSecret, passphrase: next.passphrase, credentialVersion: next.credentialVersion, savedAt: next.savedAt,
  ...(next.warnings?.length ? { warnings: next.warnings } : {}),
})}\n`;

async function writeFile(file: string, next: Saved, expect: string, beforeCommit: () => void): Promise<string> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await handle.writeFile(serialize(next), 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close(); handle = null;
    if (identityOf(file) !== expect) throw new ContractError(409, 'bitget_account_changed', 'Bitget 账户文件在核对后被改动，未写入；请刷新后重试');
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
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    writeFileSync(descriptor, serialize(next), 'utf8');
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

/** 打码：长于 8 位的留首尾各 4 位，其余只留首位。 */
export const maskBitget = (value: string | null | undefined): string | null => !value ? null : value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : `${value.slice(0, 1)}…`;

export interface BitgetAccountOptions {
  dir: string;
  /** 向 Bitget 核对凭据；抛 BitgetAccountDenied 表示明确不能用，其他错误表示暂时无法核实。 */
  verify: (key: BitgetCredentials, signal: AbortSignal) => Promise<BitgetVerified>;
  now?: () => number;
  log?: (line: string) => void;
  /** 执行器里已登记的凭据版本：新保存的版本须在它之上（凭据版本不能回退）。 */
  storedVersion?: () => number;
  /** 更换或移除前调用；账户有未结束任务时抛错（HTTP 409）。 */
  beforeChange?: () => void;
  /** 把账户登记到执行器或从中移除。不会在连接器的同步路径里被调用。 */
  onChange?: (target: BitgetAccountTarget) => void;
}
export type BitgetAccount = ReturnType<typeof createBitgetAccount>;

export function createBitgetAccount({ dir, verify, now = Date.now, log = line => process.stderr.write(`${line}\n`), storedVersion, beforeChange, onChange }: BitgetAccountOptions) {
  const file = join(dir, BITGET_ACCOUNT_FILE);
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
  let sync: { failures: number; retryAt: number | null } | null = null, syncTimer: ReturnType<typeof setTimeout> | null = null, stopped = false;
  if (problem) log(`原生跨所：${problem}`);

  const target = (): BitgetAccountTarget => state ? { action: 'register', accountId: state.userId, credentialVersion: state.credentialVersion } : { action: 'unregister' };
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
      log(delay === undefined ? '原生跨所：Bitget 执行账户同步失败，自动重试已结束。' : '原生跨所：Bitget 执行账户同步失败，稍后重试。');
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
    if (!flushWarned) { flushWarned = true; log('原生跨所：Bitget 账户的凭据版本未能写回文件，稍后重试；持续失败请在页面重新保存。'); }
  };

  /** 每个入口先核对文件：不在或无效就清空内存里的密钥；被别人换成另一份有效文件就改用它，凭据版本只升不降。 */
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
      const reason = next.problem || (had ? 'Bitget 账户文件已被删除，已停用该账户。' : '');
      if (reason && reason !== problem) log(`原生跨所：${reason}`);
      problem = next.problem;
      if (had) changed();
      return;
    }
    problem = '';
    const same = had && had.userId === next.saved.userId && had.apiKey === next.saved.apiKey && had.apiSecret === next.saved.apiSecret && had.passphrase === next.saved.passphrase;
    // 外来文件的版本须高于内存与执行器里见过的版本：凭据版本不能回退。
    const version = same ? Math.max(had.credentialVersion, next.saved.credentialVersion) : Math.max(next.saved.credentialVersion, epoch + 1, (storedVersion?.() ?? 0) + 1);
    state = { ...next.saved, credentialVersion: version };
    epoch = Math.max(epoch, version);
    // 不论内容是否相同：文件里的版本低于内存版本就写回，否则下次重启会按「低于登记版本」再抬一次。
    unsaved = version !== next.saved.credentialVersion; flushAt = -Infinity;
    flush();
    // 内容相同但文件里的版本更高（别的写者写回过）：内存跟上，并重新登记，否则内存版本与登记版本不一致。
    if (same && version !== had.credentialVersion) changed();
    if (!same) { log(`原生跨所：已载入数据目录中的 Bitget 账户（用户 ${maskBitget(state.userId)}，凭据版本 ${version}）`); changed(); }
  };

  const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => undefined); return next; };
  const field = (value: unknown, pattern: RegExp, message: string): string => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!pattern.test(text)) throw new ContractError(400, 'bitget_account', message);
    return text;
  };

  return {
    /** 当前可用于签名的凭据；文件不在、无效或正被替换时为 null。 */
    credentials(): BitgetKey | null {
      refresh();
      // 页面正在保存时不接纳新文件，但磁盘身份已变就先停用旧凭据（L207）。
      if (saving && identityOf(file) !== seen) return null;
      if (!state) return null;
      const { userId, apiKey, apiSecret, passphrase, credentialVersion } = state;
      return { userId, apiKey, apiSecret, passphrase, credentialVersion };
    },
    view(): BitgetAccountView {
      refresh();
      if (sync && sync.retryAt !== null && sync.retryAt <= now() && !syncTimer) schedule(0);
      const syncStatus = sync && sync.failures > 0 ? (sync.retryAt === null ? 'failed' as const : 'retrying' as const) : undefined;
      const error = [problem, unsaved ? 'Bitget 账户的凭据版本尚未写回文件，请重新保存。' : '',
        syncStatus === 'retrying' ? 'Bitget 执行账户尚待同步，后台将重试。' : syncStatus === 'failed' ? 'Bitget 执行账户同步失败，请重新保存。' : ''].filter(Boolean).join(' ');
      return {
        available: true, configured: state !== null, status: state ? 'ready' : 'missing',
        apiKeyMasked: maskBitget(state?.apiKey), userIdMasked: maskBitget(state?.userId), savedAt: state?.savedAt ?? null,
        credentialVersion: state?.credentialVersion ?? 0, warnings: [...(state?.warnings ?? [])], versionUnsaved: unsaved,
        error, ...(syncStatus ? { accountSync: syncStatus } : {}),
      };
    },
    /** 保存：核对凭据后写入文件并登记执行账户。任何一步不成立都不改动现有账户。 */
    update(body: unknown): Promise<void> {
      return serial(async () => {
        const raw = exactSecretKeys(body, ['apiKey', 'apiSecret', 'passphrase']);
        const apiKey = field(raw.apiKey, API_KEY, 'API Key 须为 1–128 位可打印字符，不含空格');
        const apiSecret = field(raw.apiSecret, API_SECRET, 'API Secret 须为 1–256 位可打印字符，不含空格');
        const passphrase = field(raw.passphrase, PASSPHRASE, 'Passphrase 须为 1–128 位可打印字符，不含空格');
        if (now() - lastSave < BITGET_SAVE_INTERVAL_MS) throw new ContractError(429, 'bitget_account_rate', '保存过于频繁，请稍后再试');
        lastSave = now();
        refresh();
        beforeChange?.();
        const verifying = new AbortController(), timer = setTimeout(() => verifying.abort(), 20_000);
        let verified: BitgetVerified;
        try { verified = await verify({ apiKey, apiSecret, passphrase }, verifying.signal); }
        catch (error) {
          if (error instanceof BitgetAccountDenied) throw new ContractError(400, 'bitget_denied', error.message);
          throw new ContractError(503, 'bitget_unavailable', error instanceof Error && /^暂时无法/.test(error.message) ? error.message.slice(0, 160) : '暂时无法向 Bitget 核实凭据，请稍后重试');
        } finally { clearTimeout(timer); }
        if (!BITGET_USER_ID.test(verified.userId)) throw new ContractError(503, 'bitget_unavailable', '暂时无法向 Bitget 核实用户编号，请稍后重试');
        refresh();
        const credentialVersion = Math.max(epoch, state?.credentialVersion ?? 0, storedVersion?.() ?? 0) + 1;
        const warnings = verified.warnings.filter(item => typeof item === 'string').map(item => item.slice(0, 200)).slice(0, MAX_WARNINGS);
        const next: Saved = { userId: verified.userId, apiKey, apiSecret, passphrase, credentialVersion, savedAt: new Date(now()).toISOString(), ...(warnings.length ? { warnings } : {}) };
        saving = true;
        try {
          // 改名前再核对一次占用：核对凭据期间可能有任务开始。
          seen = await writeFile(file, next, seen, () => beforeChange?.());
          state = next; problem = ''; retryRead = false; epoch = credentialVersion; unsaved = false; flushWarned = false;
        } finally { saving = false; }
        log(`原生跨所：已保存 Bitget 账户（用户 ${maskBitget(verified.userId)}，API Key ${maskBitget(apiKey)}，凭据版本 ${credentialVersion}）`);
        sync = { failures: 0, retryAt: now() };
        runSync();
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
          await unlink(file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ContractError(500, 'bitget_account_remove', 'Bitget 账户文件删除失败，请稍后重试'); });
          state = null; problem = ''; retryRead = false; unsaved = false; flushWarned = false; seen = identityOf(file);
        } finally { saving = false; }
        log('原生跨所：已移除 Bitget 账户');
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
