// 原生跨所的 OKX 下单账户（docs/native-spread.md《独立「交易账户」模块与 OKX 页面账户配置》）：
// 当 config.json 的 oil 未静态托管 OKX 时，页面录入 API Key、Secret、Passphrase 与保证金模式（全仓 cross / 逐仓 isolated），
// 存在 <data>/okx-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对文件身份
// （设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的密钥（L201、L207）。
// Secret 与 Passphrase 只在本文件与连接器的签名调用里出现；视图、日志、错误都只带打码的 API Key 与用户编号。
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { okxAuthHeaders } from '../vendor/okx.mjs';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { okxAccountProblem, okxIpProblem, okxPermissionProblem } from './permissions.ts';
import { validPassphrase } from './values.ts';
import { createVenueAccountStore, type VenueAccountBaseOptions } from './venue-account-store.ts';

export const OKX_ACCOUNT_FILE = 'okx-account.json';
const MAX_BYTES = 8_192;
const HOST = 'https://www.okx.com';
const VERIFY_HTTP_TIMEOUT_MS = 10_000;
const MAX_CLOCK_OFFSET_MS = 300_000;
/** 两次保存至少隔这么久：每次保存都要向 OKX 核对凭据。 */
export const OKX_SAVE_INTERVAL_MS = 3_000;
export const OKX_USER_ID = /^[1-9]\d{0,39}$/;
export const OKX_ACCOUNT_MODES = ['cross', 'isolated'] as const;
export type OkxAccountMode = typeof OKX_ACCOUNT_MODES[number];
const API_KEY = /^[\x21-\x7e]{1,128}$/, API_SECRET = /^[\x21-\x7e]{1,256}$/;
const MAX_WARNINGS = 5;

export interface OkxCredentialsInput {
  apiKey: string;
  apiSecret: string;
  passphrase: string;
  accountMode: OkxAccountMode;
}

export interface OkxKey extends OkxCredentialsInput {
  /** OKX 账户 UID，由 /api/v5/account/config 返回，是执行账户的真实身份。 */
  userId: string;
  credentialVersion: number;
}
interface Saved extends OkxKey { savedAt: string; warnings?: string[] }

export type OkxAccountTarget =
  | { action: 'unregister' }
  | { action: 'register'; accountId: string; accountMode: OkxAccountMode; credentialVersion: number };

export interface OkxAccountView {
  available: true;
  configured: boolean;
  status: 'missing' | 'ready';
  managed?: boolean;
  managedBy?: 'oil';
  oilDisabled?: boolean;
  apiKeyMasked: string | null;
  userIdMasked: string | null;
  accountMode: OkxAccountMode | null;
  savedAt: string | null;
  credentialVersion: number;
  warnings: string[];
  versionUnsaved: boolean;
  error: string;
  accountSync?: 'retrying' | 'failed';
}

/** 交易所明确答复凭据不能用（密钥/口令错误、权限不足、未绑 IP、账户模式不符等）；其余错误只表示暂时无法核实。 */
export class OkxAccountDenied extends Error {}

export interface OkxVerified { userId: string; warnings: string[] }

/** 明确说明 OKX 凭据不能用的错误码（官方 v5 REST 错误表）。 */
export const OKX_DENIED_CODES: Readonly<Record<string, string>> = {
  '50101': 'API Key 与当前环境不匹配（请使用实盘主网 API Key）',
  '50103': '请求缺少 OK-ACCESS-KEY',
  '50104': '请求缺少 OK-ACCESS-PASSPHRASE',
  '50105': 'Passphrase 不正确',
  '50106': '请求缺少 OK-ACCESS-SIGN',
  '50107': '请求缺少 OK-ACCESS-TIMESTAMP',
  '50108': '当前账户不支持该 API',
  '50109': 'API Key 无效或已失效',
  '50110': '本机出口 IP 不在该 API Key 的白名单内',
  '50111': 'API Key 无效',
  '50113': '签名错误，请核对 API Secret',
  '50114': 'API Key 鉴权方式不匹配',
  '50119': 'API Key 不存在',
  '50120': 'API Key 权限不足',
  '50124': 'API Key 与当前环境不匹配',
  '50125': 'Passphrase 格式无效',
  '50138': 'API Key 已过期，请在 OKX 重新创建或续期',
};
const TIMESTAMP_CODE = '50102';

/** 打码：长于 8 位的留首尾各 4 位，其余只留首位。 */
export const maskOkx = (value: string | null | undefined): string | null =>
  !value ? null : value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : `${value.slice(0, 1)}…`;

function extractOkxCode(reply: HttpReply): { code: string | null; data: unknown } {
  const root = isRecord(reply.data) ? reply.data : null;
  const code = typeof root?.code === 'string' && /^\d{1,8}$/.test(root.code) ? root.code : null;
  return { code, data: root?.data };
}

async function readOkxServerOffset(fetchImpl: FetchLike, timeoutMs: number, now: () => number, signal: AbortSignal): Promise<number> {
  const before = now();
  const reply = await exchange(fetchImpl, timeoutMs, { url: `${HOST}/api/v5/public/time`, method: 'GET', maxBytes: 4096 }, { signal });
  const after = now();
  const { code, data } = extractOkxCode(reply);
  const first = Array.isArray(data) && data.length === 1 && isRecord(data[0]) ? data[0] : null;
  const ts = first?.ts;
  if (reply.status < 200 || reply.status >= 300 || code !== '0' || typeof ts !== 'string' || !/^\d{1,16}$/.test(ts) || after - before > 5_000) {
    throw new Error('暂时无法向 OKX 同步服务器时间');
  }
  const offset = Math.round(Number(ts) - (before + after) / 2);
  if (!Number.isSafeInteger(offset) || Math.abs(offset) > MAX_CLOCK_OFFSET_MS) {
    throw new Error(`本机时钟与 OKX 相差 ${offset} 毫秒，超过允许范围`);
  }
  return offset;
}

/**
 * 向 OKX 核对凭据：通过 /api/v5/account/config 核实 UID、权限（仅允许读取与交易，关闭提现）、
 * IP 白名单以及账户级别与持仓模式（与 OKX 实盘连接器 preflight 保持同一口径）。
 */
export async function verifyOkxAccount(
  key: Pick<OkxCredentialsInput, 'apiKey' | 'apiSecret' | 'passphrase'>,
  signal: AbortSignal,
  options: { fetchImpl?: FetchLike; now?: () => number; timeoutMs?: number } = {},
): Promise<OkxVerified> {
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? VERIFY_HTTP_TIMEOUT_MS;
  const requestPath = '/api/v5/account/config';
  let offset = 0;

  for (let attempt = 0; attempt < 2; attempt++) {
    let headers: Record<string, string>;
    try {
      headers = okxAuthHeaders(key, { timestamp: new Date(now() + offset).toISOString(), method: 'GET', requestPath, body: '' });
    } catch {
      throw new OkxAccountDenied('OKX 凭据签名失败，请核对 API Key、Secret 与 Passphrase');
    }
    let reply: HttpReply;
    try {
      reply = await exchange(fetchImpl, timeoutMs, { url: `${HOST}${requestPath}`, method: 'GET', headers }, { signal });
    } catch {
      throw new Error('暂时无法向 OKX 核实账户配置');
    }
    const { code, data } = extractOkxCode(reply);
    if (reply.status >= 200 && reply.status < 300 && code === '0') {
      const row = Array.isArray(data) && data.length === 1 && isRecord(data[0]) ? data[0] : null;
      if (!row) throw new Error('暂时无法向 OKX 核实账户配置');
      const uid = typeof row.uid === 'string' ? row.uid.trim() : '';
      if (!OKX_USER_ID.test(uid)) throw new Error('暂时无法向 OKX 核实账户 UID');
      const permOrIp = okxPermissionProblem(row.perm) ?? okxIpProblem(row.ip);
      if (permOrIp) throw new OkxAccountDenied(`OKX 密钥权限或 IP 不符合要求：${permOrIp}`);
      const accountProblem = okxAccountProblem(row.acctLv, row.posMode);
      if (accountProblem) throw new OkxAccountDenied(accountProblem);
      return { userId: uid, warnings: [] };
    }
    if (code === TIMESTAMP_CODE && attempt === 0) {
      offset = await readOkxServerOffset(fetchImpl, timeoutMs, now, signal);
      continue;
    }
    const denied = code !== null && reply.status < 500 && reply.status !== 429 && Object.hasOwn(OKX_DENIED_CODES, code)
      ? OKX_DENIED_CODES[code] : undefined;
    if (denied !== undefined) throw new OkxAccountDenied(`OKX 拒绝了这组凭据：${denied}`);
    throw new Error(`暂时无法向 OKX 核实账户配置（HTTP ${reply.status}${code ? `，错误码 ${code}` : ''}）`);
  }
  throw new Error('暂时无法向 OKX 核实账户配置');
}

function parseAccountMode(value: unknown): OkxAccountMode {
  if (value === 'cross' || value === 'isolated') return value;
  throw new ContractError(400, 'okx_account', '保证金模式须为全仓（cross）或逐仓（isolated）');
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as Partial<Saved>;
  if (!isRecord(raw) || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.userId !== 'string' || !OKX_USER_ID.test(raw.userId)
    || typeof raw.apiKey !== 'string' || !API_KEY.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET.test(raw.apiSecret)
    || !validPassphrase(raw.passphrase)
    || (raw.accountMode !== 'cross' && raw.accountMode !== 'isolated')
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))) throw new Error();
  if (raw.warnings !== undefined && (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_WARNINGS || raw.warnings.some(item => typeof item !== 'string' || item.length > 200))) throw new Error();
  return {
    userId: raw.userId, apiKey: raw.apiKey, apiSecret: raw.apiSecret, passphrase: raw.passphrase,
    accountMode: raw.accountMode, credentialVersion: raw.credentialVersion as number,
    savedAt: raw.savedAt, ...(raw.warnings?.length ? { warnings: [...raw.warnings] } : {}),
  };
}

const serialize = (next: Saved): string => `${JSON.stringify({
  userId: next.userId, apiKey: next.apiKey, apiSecret: next.apiSecret, passphrase: next.passphrase,
  accountMode: next.accountMode, credentialVersion: next.credentialVersion, savedAt: next.savedAt,
  ...(next.warnings?.length ? { warnings: next.warnings } : {}),
})}\n`;

export interface OkxAccountOptions extends VenueAccountBaseOptions<OkxAccountTarget> {
  /** 向 OKX 核对凭据；抛 OkxAccountDenied 表示明确不能用，其他错误表示暂时无法核实。 */
  verify: (key: OkxCredentialsInput, signal: AbortSignal) => Promise<OkxVerified>;
}
export type OkxAccount = ReturnType<typeof createOkxAccount>;

export function createOkxAccount({ verify, ...base }: OkxAccountOptions) {
  const field = (value: unknown, pattern: RegExp, message: string): string => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!pattern.test(text)) throw new ContractError(400, 'okx_account', message);
    return text;
  };
  return createVenueAccountStore<Saved, OkxKey, OkxAccountView, OkxAccountTarget, OkxCredentialsInput, OkxVerified>({
    ...base,
    venueName: 'OKX',
    fileName: OKX_ACCOUNT_FILE,
    maxBytes: MAX_BYTES,
    saveIntervalMs: OKX_SAVE_INTERVAL_MS,
    codes: { rate: 'okx_account_rate', denied: 'okx_denied', unavailable: 'okx_unavailable', changed: 'okx_account_changed', remove: 'okx_account_remove' },
    unavailableFallback: '暂时无法向 OKX 核实凭据，请稍后重试',
    maxUnavailableLength: 160,
    parseSaved,
    serialize,
    isSameCredentials: (had, next) =>
      had.userId === next.userId && had.apiKey === next.apiKey && had.apiSecret === next.apiSecret
      && had.passphrase === next.passphrase && had.accountMode === next.accountMode,
    toTarget: state => state
      ? { action: 'register', accountId: state.userId, accountMode: state.accountMode, credentialVersion: state.credentialVersion }
      : { action: 'unregister' },
    toCredentials: ({ userId, apiKey, apiSecret, passphrase, accountMode, credentialVersion }) =>
      ({ userId, apiKey, apiSecret, passphrase, accountMode, credentialVersion }),
    buildView: ({ state, unsaved, syncStatus, error }) => ({
      available: true, configured: state !== null, status: state ? 'ready' : 'missing',
      managed: false,
      apiKeyMasked: maskOkx(state?.apiKey), userIdMasked: maskOkx(state?.userId),
      accountMode: state?.accountMode ?? null,
      savedAt: state?.savedAt ?? null, credentialVersion: state?.credentialVersion ?? 0,
      warnings: [...(state?.warnings ?? [])], versionUnsaved: unsaved,
      error, ...(syncStatus ? { accountSync: syncStatus } : {}),
    }),
    parseInput: body => {
      const raw = exactSecretKeys(body, ['apiKey', 'apiSecret', 'passphrase'], ['accountMode']);
      if (!validPassphrase(raw.passphrase)) {
        throw new ContractError(400, 'okx_account', 'Passphrase 须为 8–128 位可打印字符，且首尾不能有空格');
      }
      return {
        apiKey: field(raw.apiKey, API_KEY, 'API Key 须为 1–128 位可打印字符，不含空格'),
        apiSecret: field(raw.apiSecret, API_SECRET, 'API Secret 须为 1–256 位可打印字符，不含空格'),
        passphrase: raw.passphrase,
        accountMode: raw.accountMode === undefined ? 'cross' : parseAccountMode(raw.accountMode),
      };
    },
    verifyInput: verify,
    isDeniedError: error => error instanceof OkxAccountDenied,
    afterVerify: (_input, verified) => {
      if (!OKX_USER_ID.test(verified.userId)) throw new ContractError(503, 'okx_unavailable', '暂时无法向 OKX 核实账户 UID，请稍后重试');
    },
    buildSaved: (input, verified, credentialVersion, savedAt) => {
      const warnings = verified.warnings.filter(item => typeof item === 'string').map(item => item.slice(0, 200)).slice(0, MAX_WARNINGS);
      return { userId: verified.userId, ...input, credentialVersion, savedAt, ...(warnings.length ? { warnings } : {}) };
    },
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 OKX 账户（用户 ${maskOkx(state.userId)}，模式 ${state.accountMode}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: state => `原生跨所：已保存 OKX 账户（用户 ${maskOkx(state.userId)}，模式 ${state.accountMode}，API Key ${maskOkx(state.apiKey)}，凭据版本 ${state.credentialVersion}）`,
  }).account;
}

/** 当 config.json 的 oil 已配置 OKX 时，返回只读托管视图与拒绝覆盖的处理器，避免与原油、海力士、金油冲突。 */
export function createManagedOkxAccountHandler(options: {
  accountId: string;
  accountMode: OkxAccountMode;
  active: boolean;
  oilDisabled: boolean;
}): { view(): OkxAccountView; update(body: unknown): Promise<never>; remove(body: unknown): Promise<never> } {
  const rejectManaged = (): Promise<never> => Promise.reject(new ContractError(
    409,
    'okx_managed_by_oil',
    'OKX 账户已由执行账户配置（工作台导入）托管，与原油、海力士、金油共用，不能在页面单独覆盖或移除',
  ));
  return {
    view: () => ({
      available: true,
      configured: options.active,
      status: options.active ? 'ready' : 'missing',
      managed: true,
      managedBy: 'oil',
      oilDisabled: options.oilDisabled,
      apiKeyMasked: null,
      userIdMasked: maskOkx(options.accountId),
      accountMode: options.accountMode,
      savedAt: null,
      credentialVersion: 0,
      warnings: [],
      versionUnsaved: false,
      error: options.oilDisabled ? '原油模块已在模块开关中关闭，托管的 OKX 账户当前未启用' : '',
    }),
    update: rejectManaged,
    remove: rejectManaged,
  };
}
