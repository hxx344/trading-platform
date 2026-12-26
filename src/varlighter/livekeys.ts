// DEX 价差实盘的交易凭据（docs/dexspread.md 第 13 节）：在实盘准备页录入，存在 DEX 价差服务自己的数据目录里
// （live-keys.json，服务账户所有、权限 600）。私钥只在本进程内存与这个文件里：不进环境变量（L211）、日志、接口应答与报错，
// 页面只能看到「哪个场所已配置」。删除文件或在页面移除即吊销，每次取用都核对文件仍在（L207）。
// 这里放的应当是不能提币的交易密钥：Lighter 的 API 私钥、Hyperliquid 的 API 钱包（agent）私钥，不是主钱包私钥。
import { closeSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { addressOf } from '../aster/eip712.ts';
import {
  KEY_VENUES,
  lighterAccountIndicesOf,
  normalizeLighterAccountIndices,
  parseEntropyAccount,
  parseLighterAccount,
  type DexAccounts,
  type KeyVenue,
} from '../dex/keys.ts';
import type { LiveVenue } from './model.ts';

export const LIVE_KEYS_FILE = 'live-keys.json';
const VERSION = 1;

export const keyVenueOf = (venue: LiveVenue | KeyVenue, keys?: LiveKeys | DexAccounts | null): KeyVenue =>
  venue === 'xyz' ? (keys?.xyz ? 'xyz' : 'entropy') : venue;

export interface LighterKey {
  accountIndex: number;
  /** 可选同 L1 钱包下的 1..4 个 standard 子账户分片（每个分片 > 0 且 <= 2^48 - 2）。 */
  accountIndices?: readonly number[];
  apiKeyIndex: number;
  /** 40 字节，十六进制，不带 0x。 */
  privateKey: string;
}
export interface EntropyKey {
  /** 交易账户地址（小写）：通常是主账户；填了 master 时是它名下的子账户。 */ address: string;
  /** API 钱包私钥，0x 加 64 位十六进制。 */ privateKey: string;
  /** 子账户所属的主账户地址（小写，xyz / entropy_scalp / hl 可填）。API 钱包由这个主账户授权，下单时以 address 作 vaultAddress。 */ master?: string;
}
export interface LiveKeys {
  lighter?: LighterKey;
  rh?: LighterKey;
  entropy?: EntropyKey;
  xyz?: EntropyKey;
  entropy_scalp?: EntropyKey;
  /** 可选 Hyperliquid 主盘交易凭据（供策略 3 主盘实盘读取，向后兼容）。 */
  hl?: EntropyKey;
}
/** 解析 Hyperliquid 系场所（entropy / xyz / hl）生效的实盘凭据；未单独配置 xyz 或 hl 时回退复用主 entropy。 */
export const effectiveEntropyKey = (venue: 'entropy' | 'xyz' | 'hl', keys: LiveKeys): EntropyKey | undefined =>
  venue === 'xyz' ? (keys.xyz ?? keys.entropy) : venue === 'hl' ? (keys.hl ?? keys.entropy) : keys.entropy;
/** 提取 Lighter 凭据生效的子账户分片数组（1..4 个）：未配置 accountIndices 时回退为 [accountIndex]。 */
export const lighterKeyAccountIndices = (key: Pick<LighterKey, 'accountIndex' | 'accountIndices'>): readonly number[] =>
  lighterAccountIndicesOf(key);
export type AccountHashVenue = LiveVenue | 'entropy_scalp' | 'hl';
const ACCOUNT_HASH_VENUES: readonly AccountHashVenue[] = ['lighter', 'rh', 'entropy', 'xyz', 'entropy_scalp', 'hl'];
const accountHashByObject = new WeakMap<DexAccounts, Partial<Record<AccountHashVenue, { raw: string | number | undefined; hash: string | null }>>>();

function accountHashRaw(venue: AccountHashVenue, accounts: DexAccounts): string | number | undefined {
  if (venue === 'entropy_scalp') return accounts.entropy_scalp?.address.toLowerCase();
  if (venue === 'hl') return (accounts.hl?.address ?? accounts.entropy?.address)?.toLowerCase();
  if (venue === 'xyz') return (accounts.xyz?.address ?? accounts.entropy?.address)?.toLowerCase();
  if (venue === 'entropy') return accounts.entropy?.address.toLowerCase();
  const acc = accounts[venue];
  if (!acc) return undefined;
  const shards = lighterAccountIndicesOf(acc);
  return shards.length > 1 ? shards.join(',') : acc.accountIndex;
}

/** 指纹只跟随实际账户和场所，同账户更换 API 密钥或密钥编号不改变它。未配独立 XYZ 或 HL 时复用主 Entropy 地址并带独立前缀。 */
export function accountHashOf(venue: AccountHashVenue, accounts: DexAccounts): string | null {
  const raw = accountHashRaw(venue, accounts);
  if (raw === undefined) return null;
  let perVenue = accountHashByObject.get(accounts);
  const hit = perVenue?.[venue];
  if (hit && hit.raw === raw) return hit.hash;
  const hash = createHash('sha256').update(`${venue}:${raw}`).digest('hex').slice(0, 16);
  if (!perVenue) { perVenue = {}; accountHashByObject.set(accounts, perVenue); }
  perVenue[venue] = { raw, hash };
  return hash;
}
/** 页面能看到的：每个场所是否已配置，不带任何标识。 */
export type LiveKeysView = Record<Exclude<KeyVenue, 'xyz'>, boolean> & { xyz?: boolean; hl?: boolean };

export class LiveKeysError extends Error {}
const fail = (message: string): never => { throw new LiveKeysError(message); };
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: string[], what: string) => { for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${what}含有不认识的字段`); };

/** Lighter 的 API 密钥编号：0 到 3 留给官方前端，RH 上 157 也保留，255 只用于查询。 */
function apiKeyIndex(value: unknown, venue: 'lighter' | 'rh'): number {
  const index = typeof value === 'string' && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 4 || index > 254 || (venue === 'rh' && index === 157)) return fail(venue === 'rh' ? 'API 密钥编号须为 4 到 254 的整数（Lighter RH 上 157 保留）' : 'API 密钥编号须为 4 到 254 的整数');
  return index;
}
function lighterKey(value: unknown, venue: 'lighter' | 'rh'): LighterKey {
  const name = venue === 'rh' ? 'Lighter RH' : 'Lighter';
  if (!isRecord(value)) return fail(`${name} 凭据格式无效`);
  only(value, ['accountIndex', 'accountIndices', 'apiKeyIndex', 'privateKey'], `${name} 凭据`);
  const hasPrimary = value.accountIndex !== undefined;
  const hasShards = value.accountIndices !== undefined;
  if (!hasPrimary && !hasShards) return fail(`${name} 账户编号无效`);
  let primary: number | undefined;
  if (hasPrimary) {
    try { primary = parseLighterAccount(String(value.accountIndex ?? '').trim(), name).accountIndex; } catch (error) { return fail(error instanceof Error ? error.message : `${name} 账户编号无效`); }
    // 签名器要求账户编号大于 0。
    if (primary === 0) return fail(`${name} 账户编号须大于 0`);
  }
  let accountIndices: readonly number[] | undefined;
  if (hasShards) {
    try {
      accountIndices = normalizeLighterAccountIndices(value.accountIndices, name, {
        ...(primary !== undefined ? { primaryAccountIndex: primary } : {}),
        requirePositive: true,
        allowNumericString: true,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : `${name} 账户分片无效`);
    }
  }
  const accountIndex = accountIndices ? accountIndices[0]! : primary!;
  const key = typeof value.privateKey === 'string' ? value.privateKey.trim().replace(/^0x/i, '').toLowerCase() : '';
  if (!/^[0-9a-f]{80}$/.test(key)) return fail(`${name} API 私钥须为 80 位十六进制（40 字节）；这是 API 密钥的私钥，不是钱包私钥`);
  const parsedApiKeyIndex = apiKeyIndex(value.apiKeyIndex, venue);
  return accountIndices
    ? { accountIndex, accountIndices, apiKeyIndex: parsedApiKeyIndex, privateKey: key }
    : { accountIndex, apiKeyIndex: parsedApiKeyIndex, privateKey: key };
}
export function entropyKey(value: unknown, venue: 'entropy' | 'xyz' | 'entropy_scalp' | 'hl' = 'entropy'): EntropyKey {
  const name = venue === 'entropy_scalp' ? 'Entropy 剥头皮' : venue === 'xyz' ? 'XYZ' : venue === 'hl' ? 'HL 主盘' : 'Entropy';
  if (!isRecord(value)) return fail(`${name} 凭据格式无效`);
  const allowMaster = venue === 'entropy_scalp' || venue === 'xyz' || venue === 'hl';
  only(value, allowMaster ? ['address', 'privateKey', 'master'] : ['address', 'privateKey'], `${name} 凭据`);
  let address: string;
  try { address = parseEntropyAccount(String(value.address ?? '').trim(), name).address; } catch (error) { return fail(error instanceof Error ? error.message : `${name} 账户地址无效`); }
  // 所属主账户留空表示 address 本身就是主账户（独立钱包）。
  const masterText = value.master === undefined || value.master === null ? '' : String(value.master).trim();
  let master: string | undefined;
  if (masterText) {
    try { master = parseEntropyAccount(masterText, `${name} 所属主账户`).address; } catch (error) { return fail(error instanceof Error ? error.message : `${name} 所属主账户地址无效`); }
    if (master === address) return fail(`${name} 的子账户地址不能与所属主账户相同；不用子账户时请把所属主账户留空`);
  }
  const raw = typeof value.privateKey === 'string' ? value.privateKey.trim().toLowerCase() : '';
  const key = /^[0-9a-f]{64}$/.test(raw) ? '0x' + raw : raw;
  if (!/^0x[0-9a-f]{64}$/.test(key)) return fail(`${name} API 钱包私钥须为 64 位十六进制`);
  let agent: string;
  try { agent = addressOf(key); } catch { return fail(`${name} API 钱包私钥无效`); }
  // 主钱包私钥能提币，不该放在服务器上：填的私钥对应的地址就是主账户地址时拒绝。
  if (agent === address || agent === master) return fail('这把私钥就是主账户的钱包私钥。请在 Hyperliquid 的 API 页面生成 API 钱包，填 API 钱包的私钥');
  return master ? { address, privateKey: key, master } : { address, privateKey: key };
}

export function parseLiveKeys(value: unknown): LiveKeys {
  if (!isRecord(value) || value.version !== VERSION) return fail('实盘凭据文件格式无效');
  only(value, ['version', ...KEY_VENUES, 'hl'], '实盘凭据文件');
  const keys: LiveKeys = {};
  if (value.lighter !== undefined) keys.lighter = lighterKey(value.lighter, 'lighter');
  if (value.rh !== undefined) keys.rh = lighterKey(value.rh, 'rh');
  if (value.entropy !== undefined) keys.entropy = entropyKey(value.entropy, 'entropy');
  if (value.xyz !== undefined) keys.xyz = entropyKey(value.xyz, 'xyz');
  if (value.entropy_scalp !== undefined) keys.entropy_scalp = entropyKey(value.entropy_scalp, 'entropy_scalp');
  if (value.hl !== undefined) keys.hl = entropyKey(value.hl, 'hl');
  return keys;
}

type Mark = { ino: number; size: number; mtimeMs: number; ctimeMs: number };
export interface LiveKeysStore {
  /** 当前可用的凭据；文件不在、读不懂时为空并给出原因。每次调用都核对文件。 */
  read(): { keys: LiveKeys; problem: string | null };
  view(): LiveKeysView;
  /** 只读用的账户标识（不含私钥）。 */
  accounts(): DexAccounts;
  /** 按文件 Mark 绑定缓存的场所账户指纹（不含私钥）；仍遵守每次核对文件或当前同步快照作用域。 */
  accountHash?(venue: AccountHashVenue): string | null;
  /** 同轮同步只读快照作用域：仅在同一同步调用栈内缓存第一次真实 lstat + read 结果，finally 中同步立即销毁（严禁跨异步/await 存活）。 */
  withSyncSnapshot?<T>(fn: () => T): T;
  /** 录入或替换一个场所的凭据。 */
  set(venue: KeyVenue, value: unknown): void;
  remove(venue: KeyVenue): void;
  /** 可选：录入或替换 Hyperliquid 主盘交易凭据（策略 3 主盘实盘读取，向后兼容，旧实现可不提供）。 */
  setHl?(value: unknown): void;
  removeHl?(): void;
}

function fsyncParentDir(file: string): void {
  if (process.platform === 'win32') return;
  let dirFd: number | null = null;
  try {
    dirFd = openSync(dirname(file), 'r');
    fsyncSync(dirFd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EINVAL' && code !== 'EBADF' && code !== 'EPERM' && code !== 'EACCES' && code !== 'EROFS' && code !== 'EISDIR') {
      throw error;
    }
  } finally {
    if (dirFd !== null) try { closeSync(dirFd); } catch { /* 已关闭 */ }
  }
}

export interface LiveKeysStoreOptions {
  lstat?: typeof lstatSync;
}

export function createLiveKeysStore(dir: string, options?: LiveKeysStoreOptions): LiveKeysStore {
  const file = join(dir, LIVE_KEYS_FILE);
  const lstat = options?.lstat ?? lstatSync;
  let cache: { mark: Mark; keys: LiveKeys; hashes: Record<AccountHashVenue, string | null> } | null = null;
  let syncScope: { hasResult: boolean; result: { keys: LiveKeys; problem: string | null } } | null = null;
  const computeHashes = (keys: LiveKeys): Record<AccountHashVenue, string | null> => {
    const hashes = {} as Record<AccountHashVenue, string | null>;
    for (const venue of ACCOUNT_HASH_VENUES) hashes[venue] = accountHashOf(venue, keys);
    return hashes;
  };
  const markOf = (): { kind: 'missing' } | { kind: 'file'; mark: Mark } | { kind: 'problem'; problem: string } => {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstat(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'missing' };
      return { kind: 'problem', problem: `无法读取实盘凭据文件状态（${code ?? 'I/O 错误'}），未使用` };
    }
    if (info.isSymbolicLink()) return { kind: 'problem', problem: '实盘凭据文件不能是符号链接，已拒绝使用' };
    if (!info.isFile()) return { kind: 'problem', problem: '实盘凭据路径不是普通文件，已拒绝使用' };
    return { kind: 'file', mark: { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs } };
  };
  const same = (a: Mark, b: Mark) => a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
  function readUncached(): { keys: LiveKeys; problem: string | null } {
    const state = markOf();
    if (state.kind === 'missing') { cache = null; return { keys: {}, problem: null }; }
    if (state.kind === 'problem') { cache = null; return { keys: {}, problem: state.problem }; }
    const { mark } = state;
    if (cache && same(cache.mark, mark)) return { keys: cache.keys, problem: null };
    try {
      const keys = parseLiveKeys(JSON.parse(readFileSync(file, 'utf8')));
      // 读完再看一眼：读的过程中被换过就下次再读。
      const after = markOf();
      if (after.kind === 'file' && same(after.mark, mark)) {
        cache = { mark, keys, hashes: computeHashes(keys) };
      }
      return { keys, problem: null };
    } catch (error) {
      cache = null;
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code && code !== 'ENOENT') return { keys: {}, problem: `实盘凭据文件无法读取（${code}），未使用` };
      return { keys: {}, problem: `实盘凭据文件读不懂，未使用：${error instanceof LiveKeysError ? error.message : '不是有效的 JSON'}` };
    }
  }
  function read(): { keys: LiveKeys; problem: string | null } {
    if (syncScope) {
      if (!syncScope.hasResult) {
        syncScope.result = readUncached();
        syncScope.hasResult = true;
      }
      return syncScope.result;
    }
    return readUncached();
  }
  /**
   * 同轮同步只读快照作用域（L207 边界说明）：
   * - 仅在同一同步调用栈内复用首次真实 lstatSync + read() 结果，finally 同步立即销毁（严禁跨轮/跨 await 存活）；
   * - 同进程 write()/set()/remove()/setHl()/removeHl() 会立即清空 cache 与 syncScope.hasResult；
   * - 跨进程直接删除或替换 live-keys.json 在退出本同步栈后的下一次调用边界立即生效。
   */
  function withSyncSnapshot<T>(fn: () => T): T {
    const prev = syncScope;
    syncScope = prev ?? { hasResult: false, result: { keys: {}, problem: null } };
    try {
      return fn();
    } finally {
      syncScope = prev;
    }
  }
  function write(keys: LiveKeys): void {
    cache = null;
    if (syncScope) syncScope.hasResult = false;
    if (!KEY_VENUES.some(venue => keys[venue] !== undefined) && keys.hl === undefined) {
      rmSync(file, { force: true });
      fsyncParentDir(file);
      return;
    }
    const temp = join(dirname(file), `.live-keys.${randomBytes(6).toString('hex')}.tmp`);
    const handle = openSync(temp, 'wx', 0o600);
    try {
      try {
        if (process.platform !== 'win32') fchmodSync(handle, 0o600);
        writeSync(handle, JSON.stringify({ version: VERSION, ...keys }) + '\n');
        fsyncSync(handle);
      } finally { closeSync(handle); }
      renameSync(temp, file);
      fsyncParentDir(file);
    } catch (error) { rmSync(temp, { force: true }); throw error; }
  }
  /** 改之前的现状：文件读不懂时拒绝改动，不悄悄丢掉其他场所的凭据。 */
  const current = (): LiveKeys => { const { keys, problem } = read(); if (problem) fail(`${problem}。请先在服务器上删除 ${LIVE_KEYS_FILE} 再重新录入`); return keys; };
  return {
    read,
    withSyncSnapshot,
    accountHash: venue => {
      const { keys, problem } = read();
      if (problem) return null;
      if (cache && cache.keys === keys) return cache.hashes[venue];
      return accountHashOf(venue, keys);
    },
    view: () => {
      const { keys } = read();
      return {
        lighter: !!keys.lighter,
        rh: !!keys.rh,
        entropy: !!keys.entropy,
        xyz: !!keys.xyz,
        entropy_scalp: !!keys.entropy_scalp,
        ...(keys.hl ? { hl: true } : {}),
      };
    },
    accounts: () => {
      const { keys } = read(), accounts: DexAccounts = {};
      if (keys.lighter) {
        accounts.lighter = keys.lighter.accountIndices
          ? { accountIndex: keys.lighter.accountIndex, accountIndices: keys.lighter.accountIndices }
          : { accountIndex: keys.lighter.accountIndex };
      }
      if (keys.rh) {
        accounts.rh = keys.rh.accountIndices
          ? { accountIndex: keys.rh.accountIndex, accountIndices: keys.rh.accountIndices }
          : { accountIndex: keys.rh.accountIndex };
      }
      if (keys.entropy) accounts.entropy = { address: keys.entropy.address };
      if (keys.xyz) accounts.xyz = { address: keys.xyz.address };
      if (keys.entropy_scalp) accounts.entropy_scalp = { address: keys.entropy_scalp.address };
      if (keys.hl) accounts.hl = { address: keys.hl.address };
      return accounts;
    },
    set(venue, value) {
      const keys = { ...current() };
      if (venue === 'entropy' || venue === 'xyz' || venue === 'entropy_scalp') keys[venue] = entropyKey(value, venue);
      else keys[venue] = lighterKey(value, venue);
      write(keys);
    },
    remove(venue) { const keys = { ...current() }; delete keys[venue]; write(keys); },
    setHl(value) {
      const keys = { ...current() };
      keys.hl = entropyKey(value, 'hl');
      write(keys);
    },
    removeHl() { const keys = { ...current() }; delete keys.hl; write(keys); },
  };
}
