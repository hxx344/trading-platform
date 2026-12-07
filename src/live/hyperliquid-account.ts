// 原生跨所的 Hyperliquid 下单账户（docs/native-spread.md《Hyperliquid 场所》）：页面录入交易账户地址与主账户授权的 API 钱包私钥，
// 存在 <data>/hyperliquid-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对
// 文件身份（设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的私钥（L207）。
// 私钥只在本文件与连接器的签名调用里出现；视图、日志、错误都只带掩码地址。
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { addressOf } from '../core/secp256k1.ts';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { isRecord } from './http.ts';

export const HYPERLIQUID_ACCOUNT_FILE = 'hyperliquid-account.json';
const MAX_BYTES = 4_096;
/** 两次保存至少隔这么久：每次保存都要向 Hyperliquid 核对授权。 */
export const HYPERLIQUID_SAVE_INTERVAL_MS = 3_000;
const ADDRESS = /^0x[0-9a-f]{40}$/, PRIVATE_KEY = /^0x[0-9a-f]{64}$/;
const SYNC_RETRY_MS = [1_000, 5_000, 15_000] as const;
const FLUSH_RETRY_MS = 5_000;

export interface HyperliquidKey {
  /** 交易账户地址（小写）：主账户或子账户。 */ address: string;
  /** 子账户所属的主账户地址（小写）；主账户自己下单时没有。 */ master?: string;
  privateKey: string;
  credentialVersion: number;
  /** API 钱包授权到期的毫秒时刻。 */ validUntil: number;
}
interface Saved extends HyperliquidKey { version: 1; agent: string; updatedAt: string }

export type HyperliquidAccountTarget = { action: 'unregister' } | { action: 'register'; address: string; credentialVersion: number };
export interface HyperliquidAccountView {
  available: true; configured: boolean; status: 'missing' | 'ready' | 'expired';
  addressMasked: string | null; masterMasked: string | null; agentMasked: string | null;
  validUntil: string | null; updatedAt: string | null; credentialVersion: number; error: string;
  accountSync?: 'retrying' | 'failed';
}

/** 交易所明确答复授权不成立（归属不符、缺失或过期）；其余错误只表示暂时无法核实。 */
export class HyperliquidAgentDenied extends Error {}

type InfoReader = (body: Record<string, unknown>, signal: AbortSignal, maxBytes?: number) => Promise<unknown>;
const ROLES = ['agent', 'user', 'vault', 'subAccount', 'missing'];

/**
 * 向 Hyperliquid 核对三件事：API 钱包确实授权给主账户（userRole）；填了主账户时，交易账户确实是它名下的子账户；授权未过期
 * （具名授权在 extraAgents，默认授权在主账户的 webData2）。返回 API 钱包地址与到期时刻。
 */
export async function verifyHyperliquidAgent(info: InfoReader, key: Pick<HyperliquidKey, 'address' | 'master' | 'privateKey'>, signal: AbortSignal, now: () => number = Date.now): Promise<{ agent: string; validUntil: number }> {
  let agent: string;
  try { agent = addressOf(key.privateKey).toLowerCase(); } catch { throw new HyperliquidAgentDenied('API 钱包私钥无效'); }
  const owner = key.master ?? key.address;
  if (agent === key.address || agent === owner) throw new HyperliquidAgentDenied('请填主账户授权的 API 钱包私钥，不要填账户本身的私钥');
  if (key.master !== undefined && key.master === key.address) throw new HyperliquidAgentDenied('子账户地址不能与所属主账户相同');
  const roleOf = async (user: string, what: string): Promise<Record<string, unknown>> => {
    let role: unknown;
    try { role = await info({ type: 'userRole', user }, signal, 64 * 1024); } catch { throw new Error(`暂时无法向 Hyperliquid 核实${what}`); }
    if (!isRecord(role) || typeof role.role !== 'string' || !ROLES.includes(role.role)) throw new Error(`暂时无法向 Hyperliquid 核实${what}`);
    return role;
  };
  const role = await roleOf(agent, ' API 钱包归属');
  if (role.role !== 'agent') throw new HyperliquidAgentDenied('Hyperliquid 未确认该 API 钱包已获授权');
  if (!isRecord(role.data) || typeof role.data.user !== 'string') throw new Error('暂时无法向 Hyperliquid 核实 API 钱包归属');
  if (role.data.user.toLowerCase() !== owner) throw new HyperliquidAgentDenied(key.master === undefined
    ? 'Hyperliquid 未确认该 API 钱包属于所填账户；交易账户是子账户时请同时填所属主账户地址' : 'Hyperliquid 未确认该 API 钱包属于所填主账户');
  const account = await roleOf(key.address, '交易账户身份');
  if (key.master !== undefined) {
    if (account.role !== 'subAccount') throw new HyperliquidAgentDenied('Hyperliquid 未确认所填交易账户是子账户');
    if (!isRecord(account.data) || typeof account.data.master !== 'string') throw new Error('暂时无法向 Hyperliquid 核实子账户归属');
    if (account.data.master.toLowerCase() !== owner) throw new HyperliquidAgentDenied('Hyperliquid 未确认该子账户属于所填主账户');
  } else if (account.role !== 'user') throw new HyperliquidAgentDenied('所填交易账户不是 Hyperliquid 主账户；子账户请同时填所属主账户地址');
  let expires: unknown;
  try {
    const agents = await info({ type: 'extraAgents', user: owner }, signal, 256 * 1024);
    if (!Array.isArray(agents)) throw new Error();
    const named = agents.find(item => isRecord(item) && typeof item.address === 'string' && item.address.toLowerCase() === agent);
    if (named) expires = (named as Record<string, unknown>).validUntil;
    else {
      const main = await info({ type: 'webData2', user: owner }, signal, 6 * 1024 * 1024);
      if (!isRecord(main) || typeof main.user !== 'string' || main.user.toLowerCase() !== owner) throw new Error();
      if (typeof main.agentAddress !== 'string' || main.agentAddress.toLowerCase() !== agent) throw new HyperliquidAgentDenied('Hyperliquid API 钱包授权缺失或已过期');
      expires = main.agentValidUntil;
    }
  } catch (error) {
    if (error instanceof HyperliquidAgentDenied) throw error;
    throw new Error('暂时无法向 Hyperliquid 核实 API 钱包有效期');
  }
  if (typeof expires !== 'number' || !Number.isSafeInteger(expires) || expires <= 0) throw new Error('暂时无法向 Hyperliquid 核实 API 钱包有效期');
  if (now() >= expires) throw new HyperliquidAgentDenied('Hyperliquid API 钱包授权已过期');
  return { agent, validUntil: expires };
}

type BigStat = { dev: bigint; ino: bigint; mode: bigint; mtimeNs: bigint; size: bigint };
const stamp = (stat: BigStat): string => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.mtimeNs}:${stat.size}`;
/** 文件身份；文件不在或暂时读不到时为空串。 */
function identityOf(file: string): string {
  try { return stamp(statSync(file, { bigint: true })); } catch { return ''; }
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as Partial<Saved>;
  if (!isRecord(raw) || raw.version !== 1 || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.address !== 'string' || !ADDRESS.test(raw.address) || (raw.master !== undefined && (typeof raw.master !== 'string' || !ADDRESS.test(raw.master)))
    || typeof raw.privateKey !== 'string' || !PRIVATE_KEY.test(raw.privateKey) || typeof raw.agent !== 'string' || !ADDRESS.test(raw.agent)
    || !Number.isSafeInteger(raw.validUntil) || (raw.validUntil as number) <= 0 || typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) throw new Error();
  if (addressOf(raw.privateKey).toLowerCase() !== raw.agent) throw new Error();
  return {
    version: 1, credentialVersion: raw.credentialVersion as number, address: raw.address, ...(raw.master === undefined ? {} : { master: raw.master }),
    privateKey: raw.privateKey, agent: raw.agent, validUntil: raw.validUntil as number, updatedAt: raw.updatedAt,
  };
}

/** 按给定身份读文件：身份在读的过程中变了就要求稍后重读，内容或权限不对就当作没有。 */
function readFile(file: string, identity: string): { saved: Saved | null; problem: string; retry?: true } {
  if (!identity) return { saved: null, problem: '' };
  const changed = { saved: null, problem: 'Hyperliquid 账户文件正在变更，请稍后刷新。', retry: true as const };
  let descriptor: number | undefined, content: string;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const metadata = fstatSync(descriptor, { bigint: true });
    if (stamp(metadata) !== identity) return changed;
    if (!metadata.isFile() || metadata.size > MAX_BYTES) return { saved: null, problem: '保存的 Hyperliquid 账户文件无效（不是普通文件或过大），已忽略；请重新保存。' };
    if (metadata.mode & 0o077n) return { saved: null, problem: '保存的 Hyperliquid 账户文件权限不是 600，已忽略；请重新保存。' };
    content = readFileSync(descriptor, 'utf8');
    if (identityOf(file) !== identity) return changed;
  } catch { return changed; }
  finally { if (descriptor !== undefined) closeSync(descriptor); }
  try { return { saved: parseSaved(content), problem: '' }; }
  catch { return { saved: null, problem: '保存的 Hyperliquid 账户文件内容无效，已忽略；请重新保存。' }; }
}

async function writeFile(file: string, next: Saved, expect: string, beforeCommit: () => void): Promise<string> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(next)}\n`, 'utf8');
    await handle.sync();
    const written = stamp(await handle.stat({ bigint: true }));
    await handle.close(); handle = null;
    if (identityOf(file) !== expect) throw new ContractError(409, 'hl_account_changed', 'Hyperliquid 账户文件在核对后被改动，未写入；请刷新后重试');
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
    writeFileSync(descriptor, `${JSON.stringify(next)}\n`, 'utf8');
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

export interface HyperliquidAccountOptions {
  dir: string;
  /** 向 Hyperliquid 核对授权；抛 HyperliquidAgentDenied 表示明确不成立，其他错误表示暂时无法核实。 */
  verify: (key: Pick<HyperliquidKey, 'address' | 'master' | 'privateKey'>, signal: AbortSignal) => Promise<{ agent: string; validUntil: number }>;
  now?: () => number;
  log?: (line: string) => void;
  /** 执行器里已登记的凭据版本：新保存的版本须在它之上（凭据版本不能回退）。 */
  storedVersion?: () => number;
  /** 更换或移除前调用；账户有未结束任务时抛错（HTTP 409）。 */
  beforeChange?: () => void;
  /** 把账户登记到执行器或从中移除。不会在连接器的同步路径里被调用。 */
  onChange?: (target: HyperliquidAccountTarget) => void;
}
export type HyperliquidAccount = ReturnType<typeof createHyperliquidAccount>;

export function createHyperliquidAccount({ dir, verify, now = Date.now, log = line => process.stderr.write(`${line}\n`), storedVersion, beforeChange, onChange }: HyperliquidAccountOptions) {
  const file = join(dir, HYPERLIQUID_ACCOUNT_FILE);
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

  const target = (): HyperliquidAccountTarget => state ? { action: 'register', address: state.address, credentialVersion: state.credentialVersion } : { action: 'unregister' };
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
      log(delay === undefined ? '原生跨所：Hyperliquid 执行账户同步失败，自动重试已结束。' : '原生跨所：Hyperliquid 执行账户同步失败，稍后重试。');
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
    if (!flushWarned) { flushWarned = true; log('原生跨所：Hyperliquid 账户的凭据版本未能写回文件，稍后重试；持续失败请在页面重新保存。'); }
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
      const reason = next.problem || (had ? 'Hyperliquid 账户文件已被删除，已停用该账户。' : '');
      if (reason && reason !== problem) log(`原生跨所：${reason}`);
      problem = next.problem;
      if (had) changed();
      return;
    }
    problem = '';
    const same = had && had.address === next.saved.address && had.privateKey === next.saved.privateKey && had.master === next.saved.master;
    // 外来文件的版本须高于内存与执行器里见过的版本：凭据版本不能回退。
    const version = same ? Math.max(had.credentialVersion, next.saved.credentialVersion) : Math.max(next.saved.credentialVersion, epoch + 1, (storedVersion?.() ?? 0) + 1);
    state = { ...next.saved, credentialVersion: version };
    epoch = Math.max(epoch, version);
    // 不论内容是否相同：文件里的版本低于内存版本就写回，否则下次重启会按「低于登记版本」再抬一次。
    unsaved = version !== next.saved.credentialVersion; flushAt = -Infinity;
    flush();
    // 内容相同但文件里的版本更高（别的写者写回过）：内存跟上，并重新登记，否则内存版本与登记版本不一致。
    if (same && version !== had.credentialVersion) changed();
    if (!same) { log(`原生跨所：已载入数据目录中的 Hyperliquid 账户（${mask(state.address)}，凭据版本 ${version}）`); changed(); }
  };

  const serial = <T>(job: () => Promise<T>): Promise<T> => { const next = queue.then(job, job); queue = next.catch(() => undefined); return next; };
  const lowerAddress = (value: unknown, name: string): string => {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!ADDRESS.test(text)) throw new ContractError(400, 'hl_account', `${name}须为 0x 开头的 40 位十六进制地址`);
    return text;
  };

  return {
    /** 当前可用于签名的凭据；文件不在、无效、正被替换或授权已过期时为 null。 */
    credentials(): HyperliquidKey | null {
      refresh();
      // 页面正在保存时不接纳新文件，但磁盘身份已变就先停用旧凭据（L207）。
      if (saving && identityOf(file) !== seen) return null;
      if (!state || now() >= state.validUntil) return null;
      const { address, master, privateKey, credentialVersion, validUntil } = state;
      return { address, ...(master === undefined ? {} : { master }), privateKey, credentialVersion, validUntil };
    },
    view(): HyperliquidAccountView {
      refresh();
      if (sync && sync.retryAt !== null && sync.retryAt <= now() && !syncTimer) schedule(0);
      const expired = state !== null && now() >= state.validUntil;
      const syncStatus = sync && sync.failures > 0 ? (sync.retryAt === null ? 'failed' as const : 'retrying' as const) : undefined;
      const error = [problem, unsaved ? 'Hyperliquid 账户的凭据版本尚未写回文件，请重新保存。' : '', expired ? 'API 钱包授权已过期，请在 Hyperliquid 重新授权后保存新的私钥。' : '',
        syncStatus === 'retrying' ? 'Hyperliquid 执行账户尚待同步，后台将重试。' : syncStatus === 'failed' ? 'Hyperliquid 执行账户同步失败，请重新保存。' : ''].filter(Boolean).join(' ');
      return {
        available: true, configured: state !== null, status: !state ? 'missing' : expired ? 'expired' : 'ready',
        addressMasked: mask(state?.address), masterMasked: mask(state?.master), agentMasked: mask(state?.agent),
        validUntil: state ? new Date(state.validUntil).toISOString() : null, updatedAt: state?.updatedAt ?? null,
        credentialVersion: state?.credentialVersion ?? 0, error, ...(syncStatus ? { accountSync: syncStatus } : {}),
      };
    },
    /** 保存：核对授权后写入文件并登记执行账户。任何一步不成立都不改动现有账户。 */
    update(body: unknown): Promise<void> {
      return serial(async () => {
        const raw = exactSecretKeys(body, ['address', 'privateKey'], ['master']);
        const address = lowerAddress(raw.address, '交易账户地址');
        const master = raw.master === undefined || raw.master === null || raw.master === '' ? undefined : lowerAddress(raw.master, '主账户地址');
        const keyText = typeof raw.privateKey === 'string' ? raw.privateKey.trim().toLowerCase() : '';
        const privateKey = keyText.startsWith('0x') ? keyText : `0x${keyText}`;
        if (!PRIVATE_KEY.test(privateKey)) throw new ContractError(400, 'hl_account', 'API 钱包私钥须为 64 位十六进制');
        if (master !== undefined && master === address) throw new ContractError(400, 'hl_account', '子账户地址不能与所属主账户相同；主账户自己下单时不要填主账户地址');
        if (now() - lastSave < HYPERLIQUID_SAVE_INTERVAL_MS) throw new ContractError(429, 'hl_account_rate', '保存过于频繁，请稍后再试');
        lastSave = now();
        refresh();
        beforeChange?.();
        const verifying = new AbortController(), timer = setTimeout(() => verifying.abort(), 20_000);
        let verified: { agent: string; validUntil: number };
        try { verified = await verify({ address, ...(master === undefined ? {} : { master }), privateKey }, verifying.signal); }
        catch (error) {
          if (error instanceof HyperliquidAgentDenied) throw new ContractError(400, 'hl_agent', error.message);
          throw new ContractError(503, 'hl_unavailable', error instanceof Error && /^暂时无法/.test(error.message) ? error.message : '暂时无法向 Hyperliquid 核实 API 钱包授权，请稍后重试');
        } finally { clearTimeout(timer); }
        refresh();
        const credentialVersion = Math.max(epoch, state?.credentialVersion ?? 0, storedVersion?.() ?? 0) + 1;
        const next: Saved = { version: 1, credentialVersion, address, ...(master === undefined ? {} : { master }), privateKey, agent: verified.agent, validUntil: verified.validUntil, updatedAt: new Date(now()).toISOString() };
        saving = true;
        try {
          // 改名前再核对一次占用：核对授权期间可能有任务开始。
          seen = await writeFile(file, next, seen, () => beforeChange?.());
          state = next; problem = ''; retryRead = false; epoch = credentialVersion; unsaved = false; flushWarned = false;
        } finally { saving = false; }
        log(`原生跨所：已保存 Hyperliquid 账户（${mask(address)}，凭据版本 ${credentialVersion}，授权到期 ${new Date(verified.validUntil).toISOString()}）`);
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
          await unlink(file).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ContractError(500, 'hl_account_remove', 'Hyperliquid 账户文件删除失败，请稍后重试'); });
          state = null; problem = ''; retryRead = false; unsaved = false; flushWarned = false; seen = identityOf(file);
        } finally { saving = false; }
        log('原生跨所：已移除 Hyperliquid 账户');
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
