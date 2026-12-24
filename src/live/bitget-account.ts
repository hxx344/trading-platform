// 原生跨所的 Bitget 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：页面录入经典或统一账户的 API Key、Secret 与 Passphrase，
// 存在 <data>/bitget-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对文件身份
// （设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的密钥（L201、L207）。
// Secret 与 Passphrase 只在本文件与连接器的签名调用里出现；视图、日志、错误都只带打码的 API Key 与用户编号。
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { checkUtaSettings } from './bitget-uta.ts';
import { isRecord } from './http.ts';
import { BITGET_PRODUCT_TYPE, type BitgetCredentials } from './bitget-signing.ts';
import { bitgetIpProblem } from './permissions.ts';
import { createVenueAccountStore, type VenueAccountBaseOptions } from './venue-account-store.ts';

export const BITGET_ACCOUNT_FILE = 'bitget-account.json';
const MAX_BYTES = 8_192;
/** 两次保存至少隔这么久：每次保存都要向 Bitget 核对凭据（API Key 信息接口限 1 次/秒）。 */
export const BITGET_SAVE_INTERVAL_MS = 3_000;
export const BITGET_USER_ID = /^[0-9A-Za-z_-]{1,64}$/;
const API_KEY = /^[\x21-\x7e]{1,128}$/, API_SECRET = /^[\x21-\x7e]{1,256}$/, PASSPHRASE = /^[\x21-\x7e]{1,128}$/;
const MAX_WARNINGS = 5;

export interface BitgetKey extends BitgetCredentials {
  /** Bitget 用户编号（UID），由核对结果给出，是执行账户的真实身份。 */ userId: string;
  /** 仅由服务器核实，旧文件无此字段即经典账户。 */ uta?: true;
  credentialVersion: number;
}
interface Saved extends BitgetKey { savedAt: string; warnings?: string[] }

export type BitgetAccountTarget = { action: 'unregister' } | { action: 'register'; accountId: string; credentialVersion: number };
export interface BitgetAccountView {
  available: true; configured: boolean; status: 'missing' | 'ready';
  accountMode: 'classic' | 'uta' | null;
  apiKeyMasked: string | null; userIdMasked: string | null; savedAt: string | null; credentialVersion: number;
  /** 保存时核对出的提醒（如 API Key 开了提现权限）；不拦截保存。 */ warnings: string[];
  /** 抬升后的凭据版本尚未写回文件。 */ versionUnsaved: boolean;
  error: string;
  accountSync?: 'retrying' | 'failed';
}

/** 交易所明确答复凭据不能用（密钥无效、权限不足、IP 不在白名单、双向持仓等）；其余错误只表示暂时无法核实。 */
export class BitgetAccountDenied extends Error {
  readonly code: string;
  constructor(message: string, code = 'bitget_permission_denied') { super(message); this.code = code; }
}

/** 一次已签名 GET 的应答：HTTP 状态、信封的 code / msg / data（以及可选原始载荷用于写拒单校验）。 */
export interface BitgetReply { status: number; code: string | null; msg: string; data: unknown; requestTime: number | null; raw?: unknown }
export type BitgetSignedGet = (key: BitgetCredentials, path: string, params: Record<string, string>, signal: AbortSignal) => Promise<BitgetReply>;
export interface BitgetVerified { uta?: true; userId: string; warnings: string[] }

/** 明确说明凭据不能用的错误码（官方 REST 错误表）。40085：账户已升级为统一账户（UTA），经典接口不可用。 */
export const BITGET_DENIED_CODES: Readonly<Record<string, string>> = {
  '40001': '请求缺少 ACCESS_KEY', '40002': '请求缺少签名', '40003': '请求缺少时间戳', '40006': 'API Key 无效', '40009': '签名错误，请核对 API Secret',
  '40011': '缺少 Passphrase', '40012': 'API Key 或 Passphrase 不正确', '40014': 'API Key 权限不足', '40018': '请求 IP 无效',
  '40036': 'Passphrase 不正确', '40037': 'API Key 不存在', '40038': '本机 IP 不在该 API Key 的白名单内',
  '40085': '该账户已升级为统一账户（UTA），请重新核实并保存',
  '25245': '账户并非统一账户，请重新核实并保存', '25620': '统一账户权限不足',
};
export const BITGET_UTA_CODE = '40085';
const ORDER_WRITE = 'coow', POSITION_WRITE = 'cpow', POSITION_READ = 'cpor', WITHDRAW = 'wwow';

function userIdOf(info: unknown): string {
  if (!isRecord(info)) throw new Error('暂时无法向 Bitget 核实 API Key 信息');
  const uid = typeof info.userId === 'number' && Number.isSafeInteger(info.userId) && info.userId > 0 ? String(info.userId) : info.userId;
  if (typeof uid !== 'string' || !BITGET_USER_ID.test(uid)) throw new Error('暂时无法向 Bitget 核实用户编号');
  return uid;
}

/** 只在保存时依据明确的升级错误转查 V3。已绑定账户的启动核对固定版本，绝不探测或重发交易请求。 */
export async function verifyBitgetAccount(
  request: BitgetSignedGet, key: BitgetCredentials, signal: AbortSignal,
  mode: 'detect' | 'classic' | 'uta' = 'detect', crossSymbols: readonly string[] = [],
): Promise<BitgetVerified> {
  const upgraded = Symbol('upgraded');
  const read = async (path: string, params: Record<string, string>, what: string): Promise<unknown> => {
    let reply: BitgetReply;
    try { reply = await request(key, path, params, signal); } catch { throw new Error(`暂时无法向 Bitget 核实${what}`); }
    if (reply.status === 200 && reply.code === '00000') return reply.data;
    if (mode === 'detect' && path.startsWith('/api/v2/') && reply.code === BITGET_UTA_CODE
      && (reply.status === 400 || reply.status === 200 || reply.status === 403)) return upgraded;
    const denied = reply.code !== null && reply.status < 500 && reply.status !== 429 && Object.hasOwn(BITGET_DENIED_CODES, reply.code) ? BITGET_DENIED_CODES[reply.code] : undefined;
    if (denied !== undefined) throw new BitgetAccountDenied(`Bitget 拒绝了这组凭据：${denied}`);
    throw new Error(`暂时无法向 Bitget 核实${what}（HTTP ${reply.status}${reply.code ? `，错误码 ${reply.code}` : ''}）`);
  };
  const classic = mode === 'uta' ? upgraded : await read('/api/v2/spot/account/info', {}, ' API Key 信息');
  const classicUid = classic === upgraded ? null : userIdOf(classic);
  const account = classic === upgraded ? upgraded : await read('/api/v2/mix/account/account',
    { symbol: 'BTCUSDT', productType: BITGET_PRODUCT_TYPE, marginCoin: 'USDT' }, '合约账户');
  const uta = account === upgraded;
  const info = uta ? await read('/api/v3/account/info', {}, '统一账户 API Key 信息') : classic;
  const userId = userIdOf(info);
  if (!isRecord(info) || (classicUid !== null && classicUid !== userId)) throw new BitgetAccountDenied('Bitget 两次核实的用户编号不一致');
  const permissions = uta ? info.permissions : info.authorities;
  if (!Array.isArray(permissions) || permissions.length > 100 || permissions.some(item => typeof item !== 'string')) throw new Error('暂时无法向 Bitget 核实 API Key 权限');
  const authorities = new Set((permissions as string[]).map(item => item.trim().toLowerCase()));
  if (uta) {
    if ((info.permType !== 'read-and-write' && info.permType !== 'read_and_write') || !authorities.has('uta_trade')) {
      throw new BitgetAccountDenied('请在 Bitget 为统一账户开启交易读写权限（uta_trade），只读 Key 不能下单', 'read_only_key_rejected');
    }
    if (!authorities.has('uta_mgt')) throw new BitgetAccountDenied('请在 Bitget 开启统一账户管理权限（uta_mgt），用于读取账户设置与余额');
  } else {
    if (!authorities.has(ORDER_WRITE)) throw new BitgetAccountDenied('该 API Key 没有合约订单读写权限（只读 Key 不能下单），请在 Bitget 开启「合约订单 读写」后重新保存', 'read_only_key_rejected');
    if (!authorities.has(POSITION_WRITE) && !authorities.has(POSITION_READ)) throw new BitgetAccountDenied('该 API Key 没有合约持仓读取权限，请在 Bitget 开启「合约持仓」后重新保存');
  }
  const ipProblem = bitgetIpProblem(info.ips);
  if (ipProblem) throw new BitgetAccountDenied(`Bitget 拒绝了这组凭据：${ipProblem}`, 'bitget_ip_unrestricted');
  const warnings = authorities.has(uta ? 'withdraw' : WITHDRAW) ? ['该 API Key 开启了提现权限，本平台不使用提现，建议在 Bitget 关闭'] : [];
  const settings = uta ? await read('/api/v3/account/settings', {}, '统一账户设置') : account;
  if (!isRecord(settings)) throw new Error('暂时无法向 Bitget 核实合约账户');
  const posMode = uta ? settings.holdMode : settings.posMode;
  if (posMode === 'hedge_mode') throw new BitgetAccountDenied('Bitget 合约账户是双向持仓，请在 Bitget 合约设置里切换为单向持仓后重新保存', 'bitget_hedge_mode_unsupported');
  if (posMode !== 'one_way_mode') throw new Error('暂时无法向 Bitget 核实持仓模式');
  if (uta) {
    try { checkUtaSettings(settings, userId, crossSymbols); }
    catch (err) { throw new BitgetAccountDenied(err instanceof Error ? err.message : 'Bitget 统一账户设置无法核实'); }
    return { userId, warnings, uta: true };
  }
  if (crossSymbols.length && settings.marginMode !== 'crossed') throw new BitgetAccountDenied('Bitget 合约账户必须为全仓模式', 'bitget_isolated_unsupported');
  return { userId, warnings };
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as Partial<Saved>;
  if (!isRecord(raw) || (raw.uta !== undefined && raw.uta !== true) || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.userId !== 'string' || !BITGET_USER_ID.test(raw.userId) || typeof raw.apiKey !== 'string' || !API_KEY.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET.test(raw.apiSecret) || typeof raw.passphrase !== 'string' || !PASSPHRASE.test(raw.passphrase)
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))) throw new Error();
  if (raw.warnings !== undefined && (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_WARNINGS || raw.warnings.some(item => typeof item !== 'string' || item.length > 200))) throw new Error();
  return {
    ...(raw.uta ? { uta: true } : {}), userId: raw.userId, apiKey: raw.apiKey, apiSecret: raw.apiSecret, passphrase: raw.passphrase, credentialVersion: raw.credentialVersion as number,
    savedAt: raw.savedAt, ...(raw.warnings?.length ? { warnings: [...raw.warnings] } : {}),
  };
}

const serialize = (next: Saved): string => `${JSON.stringify({
  ...(next.uta ? { uta: true } : {}), userId: next.userId, apiKey: next.apiKey, apiSecret: next.apiSecret, passphrase: next.passphrase, credentialVersion: next.credentialVersion, savedAt: next.savedAt,
  ...(next.warnings?.length ? { warnings: next.warnings } : {}),
})}\n`;

/** 打码：长于 8 位的留首尾各 4 位，其余只留首位。 */
export const maskBitget = (value: string | null | undefined): string | null => !value ? null : value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : `${value.slice(0, 1)}…`;

export interface BitgetAccountOptions extends VenueAccountBaseOptions<BitgetAccountTarget> {
  /** 向 Bitget 核对凭据；抛 BitgetAccountDenied 表示明确不能用，其他错误表示暂时无法核实。 */
  verify: (key: BitgetCredentials, signal: AbortSignal) => Promise<BitgetVerified>;
}
export type BitgetAccount = ReturnType<typeof createBitgetAccount>;

export function createBitgetAccount({ verify, ...base }: BitgetAccountOptions) {
  const field = (value: unknown, pattern: RegExp, message: string): string => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!pattern.test(text)) throw new ContractError(400, 'bitget_account', message);
    return text;
  };
  return createVenueAccountStore<Saved, BitgetKey, BitgetAccountView, BitgetAccountTarget, BitgetCredentials, BitgetVerified>({
    ...base,
    venueName: 'Bitget',
    fileName: BITGET_ACCOUNT_FILE,
    maxBytes: MAX_BYTES,
    saveIntervalMs: BITGET_SAVE_INTERVAL_MS,
    codes: { rate: 'bitget_account_rate', denied: 'bitget_denied', unavailable: 'bitget_unavailable', changed: 'bitget_account_changed', remove: 'bitget_account_remove' },
    unavailableFallback: '暂时无法向 Bitget 核实凭据，请稍后重试',
    maxUnavailableLength: 160,
    parseSaved,
    serialize,
    isSameCredentials: (had, next) => had.uta === next.uta && had.userId === next.userId && had.apiKey === next.apiKey && had.apiSecret === next.apiSecret && had.passphrase === next.passphrase,
    toTarget: state => state ? { action: 'register', accountId: state.userId, credentialVersion: state.credentialVersion } : { action: 'unregister' },
    toCredentials: ({ uta, userId, apiKey, apiSecret, passphrase, credentialVersion }) => ({ ...(uta ? { uta } : {}), userId, apiKey, apiSecret, passphrase, credentialVersion }),
    buildView: ({ state, unsaved, syncStatus, error }) => ({
      available: true, configured: state !== null, status: state ? 'ready' : 'missing',
      accountMode: state ? (state.uta ? 'uta' : 'classic') : null,
      apiKeyMasked: maskBitget(state?.apiKey), userIdMasked: maskBitget(state?.userId), savedAt: state?.savedAt ?? null,
      credentialVersion: state?.credentialVersion ?? 0, warnings: [...(state?.warnings ?? [])], versionUnsaved: unsaved,
      error, ...(syncStatus ? { accountSync: syncStatus } : {}),
    }),
    parseInput: body => {
      const raw = exactSecretKeys(body, ['apiKey', 'apiSecret', 'passphrase']);
      return {
        apiKey: field(raw.apiKey, API_KEY, 'API Key 须为 1–128 位可打印字符，不含空格'),
        apiSecret: field(raw.apiSecret, API_SECRET, 'API Secret 须为 1–256 位可打印字符，不含空格'),
        passphrase: field(raw.passphrase, PASSPHRASE, 'Passphrase 须为 1–128 位可打印字符，不含空格'),
      };
    },
    verifyInput: verify,
    isDeniedError: error => error instanceof BitgetAccountDenied,
    afterVerify: (_input, verified) => {
      if (!BITGET_USER_ID.test(verified.userId)) throw new ContractError(503, 'bitget_unavailable', '暂时无法向 Bitget 核实用户编号，请稍后重试');
    },
    buildSaved: (input, verified, credentialVersion, savedAt) => {
      const warnings = verified.warnings.filter(item => typeof item === 'string').map(item => item.slice(0, 200)).slice(0, MAX_WARNINGS);
      return { ...(verified.uta ? { uta: verified.uta } : {}), userId: verified.userId, ...input, credentialVersion, savedAt, ...(warnings.length ? { warnings } : {}) };
    },
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 Bitget 账户（用户 ${maskBitget(state.userId)}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: state => `原生跨所：已保存 Bitget 账户（用户 ${maskBitget(state.userId)}，API Key ${maskBitget(state.apiKey)}，凭据版本 ${state.credentialVersion}）`,
  }).account;
}
