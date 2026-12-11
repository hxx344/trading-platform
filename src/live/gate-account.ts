// 原生跨所的 Gate 下单账户（docs/native-spread.md）：页面录入经典 USDT 永续账户的 API Key 与 Secret，
// 存在 <data>/gate-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对文件身份
// （设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的密钥（L201、L207）。
// Secret 只在本文件与连接器的签名调用里出现；视图、日志、错误都只带打码的 API Key 与用户编号。
// 支持与「CEX 接针」等其他 Gate 模块严格互斥：保存前按 apiKey 预检，核验取得 userId 后复检，并在运行时实时停用冲突账户。
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { gateAuthHeaders, type GateCredentials } from '../vendor/gate.mjs';
import { GATE_FUTURES_PREFIX, GATE_HOST } from './gate-market.ts';
import { exchange, isRecord, type FetchLike, type HttpReply } from './http.ts';
import { createVenueAccountStore, type VenueAccountBaseOptions } from './venue-account-store.ts';

export type { GateCredentials };

export const GATE_ACCOUNT_FILE = 'gate-account.json';
const MAX_BYTES = 8_192;
/** 两次保存至少隔这么久：每次保存都要向 Gate 核对凭据与账户模式。 */
export const GATE_SAVE_INTERVAL_MS = 3_000;
export const GATE_USER_ID = /^[0-9A-Za-z_-]{1,64}$/;
const API_KEY = /^[\x21-\x7e]{1,128}$/;
const API_SECRET = /^[\x21-\x7e]{1,256}$/;
const MAX_WARNINGS = 5;
const DEFAULT_VERIFY_TIMEOUT_MS = 8_000;

export interface GateKey extends GateCredentials {
  /** Gate 用户编号（UID），由核对结果给出，是执行账户的真实身份。 */ userId: string;
  credentialVersion: number;
}
interface Saved extends GateKey {
  savedAt: string;
  warnings?: string[];
}

export type GateAccountTarget =
  | { action: 'unregister' }
  | { action: 'register'; accountId: string; credentialVersion: number };

export interface GateAccountView {
  available: true;
  configured: boolean;
  status: 'missing' | 'ready';
  apiKeyMasked: string | null;
  userIdMasked: string | null;
  savedAt: string | null;
  credentialVersion: number;
  warnings: string[];
  versionUnsaved: boolean;
  error: string;
  accountSync?: 'retrying' | 'failed';
}

/** 交易所明确答复凭据不能用（密钥无效、权限不足、IP 不在白名单、统一账户、双向持仓等）；其余错误只表示暂时无法核实。 */
export class GateAccountDenied extends Error {}

export interface GateVerified {
  userId: string;
  warnings: string[];
}

export interface GateReservedCandidate {
  apiKey: string;
  userId?: string;
}

/** Gate APIv4 明确表示凭据/权限/账户本身不可用的错误标签。 */
export const GATE_DENIED_LABELS: Readonly<Record<string, string>> = {
  INVALID_CREDENTIALS: 'API Key 或 Secret 无效',
  INVALID_KEY: 'API Key 无效',
  INVALID_SIGNATURE: '签名错误，请核对 API Secret',
  IP_FORBIDDEN: '本机 IP 不在该 API Key 的白名单内',
  FORBIDDEN: 'API Key 权限不足',
  ACCOUNT_LOCKED: '账户已被锁定',
  READ_ONLY: '该 API Key 为只读权限，不能下单',
  USER_NOT_FOUND: '该账户尚未开通 USDT 永续合约账户',
};

/** 明确表示未开通统一账户的标签（与 HTTP 404 一并视为经典账户）。 */
const UNIFIED_NOT_OPENED_LABELS = new Set(['USER_NOT_FOUND', 'UNIFIED_ACCOUNT_NOT_EXIST', 'ACCOUNT_NOT_FOUND']);

const scrub = (text: unknown): string =>
  typeof text === 'string' ? text.replace(/[\x00-\x1f\x7f]/g, '').replace(/[A-Za-z0-9_+/=-]{24,}/g, '…').slice(0, 120) : '';

function extractGateError(reply: HttpReply): { label: string | null; message: string } {
  const body = isRecord(reply.data) ? reply.data : null;
  const label = typeof body?.label === 'string' && /^[A-Z0-9_]{1,64}$/.test(body.label) ? body.label : null;
  return { label, message: scrub(body?.message ?? body?.detail ?? '') };
}

export interface VerifyGateAccountOptions {
  fetchImpl?: FetchLike;
  host?: string;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * 向 Gate 核对凭据：
 * 1. 用 `gateAuthHeaders` 调 `GET /api/v4/futures/usdt/accounts` 校验鉴权、读取 `user`（作为 `userId`）并拒绝双向持仓（`in_dual_mode === true`）；
 * 2. 查 `GET /api/v4/unified/unified_mode`：返回 200 且 `mode !== 'classic'`（如 `multi_currency` / `portfolio` / `single_currency`）则拒绝统一账户；
 *    返回 404 或明确未开通统一账户则视为经典账户放行。
 */
export async function verifyGateAccount(
  key: GateCredentials,
  signal: AbortSignal,
  options: VerifyGateAccountOptions = {},
): Promise<GateVerified> {
  if (!API_KEY.test(key.apiKey) || !API_SECRET.test(key.apiSecret)) {
    throw new GateAccountDenied('Gate API Key 或 Secret 格式无效');
  }
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const host = options.host ?? GATE_HOST;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;

  const signedGet = async (path: string, what: string): Promise<HttpReply> => {
    let headers: Record<string, string>;
    try {
      const ts = String(Math.floor(now() / 1000));
      headers = {
        Accept: 'application/json',
        ...gateAuthHeaders(key, { method: 'GET', path, query: '', body: '', timestamp: ts }),
      };
    } catch {
      throw new GateAccountDenied('Gate API Key 或 Secret 无法生成有效签名');
    }
    try {
      return await exchange(fetchImpl, timeoutMs, { url: `${host}${path}`, method: 'GET', headers, allowUnparsed: true }, { signal });
    } catch {
      throw new Error(`暂时无法向 Gate 核实${what}`);
    }
  };

  const accountReply = await signedGet(`${GATE_FUTURES_PREFIX}/accounts`, '合约账户');
  if (accountReply.status !== 200) {
    const { label } = extractGateError(accountReply);
    const denied = label !== null && Object.hasOwn(GATE_DENIED_LABELS, label) ? GATE_DENIED_LABELS[label] : undefined;
    if (accountReply.status === 401 || accountReply.status === 403 || (accountReply.status < 500 && accountReply.status !== 429 && denied !== undefined)) {
      throw new GateAccountDenied(`Gate 拒绝了这组凭据：${denied ?? `HTTP ${accountReply.status}`}`);
    }
    throw new Error(`暂时无法向 Gate 核实合约账户（HTTP ${accountReply.status}${label ? `，${label}` : ''}）`);
  }
  if (!isRecord(accountReply.data)) throw new Error('暂时无法向 Gate 核实合约账户');
  const account = accountReply.data;
  const userId = typeof account.user === 'number' && Number.isSafeInteger(account.user) && account.user > 0
    ? String(account.user)
    : typeof account.user === 'string'
      ? account.user.trim()
      : '';
  if (!GATE_USER_ID.test(userId)) throw new Error('暂时无法向 Gate 核实用户编号');
  if (account.in_dual_mode === true) {
    throw new GateAccountDenied('Gate 合约账户当前为双向持仓，请在 Gate 合约设置里切换为单向持仓后重新保存');
  }
  if (typeof account.in_dual_mode !== 'boolean') {
    throw new Error('暂时无法向 Gate 核实持仓模式');
  }
  if (account.enable_credit === true) {
    throw new GateAccountDenied('该 Gate 账户已开启统一账户模式，这里只支持经典合约账户');
  }

  const unifiedReply = await signedGet('/api/v4/unified/unified_mode', '统一账户模式');
  if (unifiedReply.status === 200) {
    if (!isRecord(unifiedReply.data) || typeof unifiedReply.data.mode !== 'string' || unifiedReply.data.mode.trim() === '') {
      throw new Error('暂时无法向 Gate 核实统一账户模式');
    }
    const mode = unifiedReply.data.mode.trim();
    if (mode !== 'classic') {
      throw new GateAccountDenied(`该 Gate 账户当前为统一账户模式（${scrub(mode)}），这里只支持经典合约账户（classic）`);
    }
  } else {
    const { label } = extractGateError(unifiedReply);
    const notOpened = unifiedReply.status === 404
      || (unifiedReply.status === 400 && label !== null && UNIFIED_NOT_OPENED_LABELS.has(label));
    if (!notOpened) {
      const denied = label !== null && Object.hasOwn(GATE_DENIED_LABELS, label) ? GATE_DENIED_LABELS[label] : undefined;
      if (unifiedReply.status === 401 || unifiedReply.status === 403 || (unifiedReply.status < 500 && unifiedReply.status !== 429 && denied !== undefined)) {
        throw new GateAccountDenied(`Gate 拒绝了账户模式核验：${denied ?? `HTTP ${unifiedReply.status}`}`);
      }
      throw new Error(`暂时无法向 Gate 核实统一账户模式（HTTP ${unifiedReply.status}${label ? `，${label}` : ''}）`);
    }
  }

  return { userId, warnings: [] };
}

function parseSaved(content: string): Saved {
  const raw = JSON.parse(content) as Partial<Saved>;
  if (
    !isRecord(raw)
    || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
    || typeof raw.userId !== 'string' || !GATE_USER_ID.test(raw.userId)
    || typeof raw.apiKey !== 'string' || !API_KEY.test(raw.apiKey)
    || typeof raw.apiSecret !== 'string' || !API_SECRET.test(raw.apiSecret)
    || typeof raw.savedAt !== 'string' || !Number.isFinite(Date.parse(raw.savedAt))
  ) {
    throw new Error();
  }
  if (
    raw.warnings !== undefined
    && (!Array.isArray(raw.warnings) || raw.warnings.length > MAX_WARNINGS || raw.warnings.some(item => typeof item !== 'string' || item.length > 200))
  ) {
    throw new Error();
  }
  return {
    userId: raw.userId,
    apiKey: raw.apiKey,
    apiSecret: raw.apiSecret,
    credentialVersion: raw.credentialVersion as number,
    savedAt: raw.savedAt,
    ...(raw.warnings?.length ? { warnings: [...raw.warnings] } : {}),
  };
}

const serialize = (next: Saved): string => `${JSON.stringify({
  userId: next.userId,
  apiKey: next.apiKey,
  apiSecret: next.apiSecret,
  credentialVersion: next.credentialVersion,
  savedAt: next.savedAt,
  ...(next.warnings?.length ? { warnings: next.warnings } : {}),
})}\n`;

/** 打码：长于 8 位的留首尾各 4 位，其余只留首位。 */
export const maskGate = (value: string | null | undefined): string | null =>
  !value ? null : value.length > 8 ? `${value.slice(0, 4)}…${value.slice(-4)}` : `${value.slice(0, 1)}…`;

const DEFAULT_RESERVED_FALLBACK = '原生跨所的 Gate 账户须与其他模块分开，当前无法确认账户冲突状态';

export interface GateAccountOptions extends VenueAccountBaseOptions<GateAccountTarget> {
  /** 向 Gate 核对凭据；抛 GateAccountDenied 表示明确不能用，其他错误表示暂时无法核实。 */
  verify: (key: GateCredentials, signal: AbortSignal) => Promise<GateVerified>;
  /** 互斥检测（如与 CEX 接针互斥）：返回非空原因字符串表示冲突并拒绝/停用。 */
  reserved?: (candidate: GateReservedCandidate) => string | null;
}

export type GateAccount = ReturnType<typeof createGateAccount>;

export function createGateAccount({ verify, reserved, ...base }: GateAccountOptions) {
  let pending: GateReservedCandidate | null = null;

  const field = (value: unknown, pattern: RegExp, message: string): string => {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!pattern.test(text)) throw new ContractError(400, 'gate_account', message);
    return text;
  };

  /** 读不到保留清单或回调抛错时按冲突处理（fail-closed）。 */
  const conflictReason = (candidate: GateReservedCandidate): string | null => {
    if (!reserved) return null;
    try {
      const reason = reserved(candidate);
      return typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null;
    } catch {
      return DEFAULT_RESERVED_FALLBACK;
    }
  };

  const assertNotReserved = (candidate: GateReservedCandidate): void => {
    const reason = conflictReason(candidate);
    if (reason !== null) throw new ContractError(409, 'gate_account_reserved', reason);
  };

  const store = createVenueAccountStore<Saved, GateKey, GateAccountView, GateAccountTarget, GateCredentials, GateVerified>({
    ...base,
    venueName: 'Gate',
    fileName: GATE_ACCOUNT_FILE,
    maxBytes: MAX_BYTES,
    saveIntervalMs: GATE_SAVE_INTERVAL_MS,
    codes: {
      rate: 'gate_account_rate',
      denied: 'gate_denied',
      unavailable: 'gate_unavailable',
      changed: 'gate_account_changed',
      remove: 'gate_account_remove',
    },
    unavailableFallback: '暂时无法向 Gate 核实凭据，请稍后重试',
    maxUnavailableLength: 160,
    parseSaved,
    serialize,
    isSameCredentials: (had, next) =>
      had.userId === next.userId && had.apiKey === next.apiKey && had.apiSecret === next.apiSecret,
    toTarget: state =>
      state ? { action: 'register', accountId: state.userId, credentialVersion: state.credentialVersion } : { action: 'unregister' },
    toCredentials: state => {
      if (conflictReason({ apiKey: state.apiKey, userId: state.userId }) !== null) return null;
      const { userId, apiKey, apiSecret, credentialVersion } = state;
      return { userId, apiKey, apiSecret, credentialVersion };
    },
    extraError: state => {
      if (state === null) return '';
      const reason = conflictReason({ apiKey: state.apiKey, userId: state.userId });
      return reason !== null ? `${reason}，该账户已停用。` : '';
    },
    buildView: ({ state, unsaved, syncStatus, error }) => ({
      available: true,
      configured: state !== null,
      status: state ? 'ready' : 'missing',
      apiKeyMasked: maskGate(state?.apiKey),
      userIdMasked: maskGate(state?.userId),
      savedAt: state?.savedAt ?? null,
      credentialVersion: state?.credentialVersion ?? 0,
      warnings: [...(state?.warnings ?? [])],
      versionUnsaved: unsaved,
      error,
      ...(syncStatus ? { accountSync: syncStatus } : {}),
    }),
    parseInput: body => {
      const raw = exactSecretKeys(body, ['apiKey', 'apiSecret']);
      return {
        apiKey: field(raw.apiKey, API_KEY, 'API Key 须为 1–128 位可打印字符，不含空格'),
        apiSecret: field(raw.apiSecret, API_SECRET, 'API Secret 须为 1–256 位可打印字符，不含空格'),
      };
    },
    // 从首次冲突检查前一直预占到落盘登记结束，供其他模块并发检查时看到在途保存的 apiKey / userId。
    wrapUpdate: async (input, run) => {
      pending = { apiKey: input.apiKey };
      try { await run(); } finally { pending = null; }
    },
    beforeRateLimit: input => assertNotReserved({ apiKey: input.apiKey }),
    verifyInput: verify,
    isDeniedError: error => error instanceof GateAccountDenied,
    afterVerify: (input, verified) => {
      if (!GATE_USER_ID.test(verified.userId)) {
        throw new ContractError(503, 'gate_unavailable', '暂时无法向 Gate 核实用户编号，请稍后重试');
      }
      if (pending && pending.apiKey === input.apiKey) {
        pending = { apiKey: input.apiKey, userId: verified.userId };
      }
      assertNotReserved({ apiKey: input.apiKey, userId: verified.userId });
    },
    buildSaved: (input, verified, credentialVersion, savedAt) => {
      const warnings = verified.warnings.filter(item => typeof item === 'string').map(item => item.slice(0, 200)).slice(0, MAX_WARNINGS);
      return { userId: verified.userId, ...input, credentialVersion, savedAt, ...(warnings.length ? { warnings } : {}) };
    },
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 Gate 账户（用户 ${maskGate(state.userId)}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: state => `原生跨所：已保存 Gate 账户（用户 ${maskGate(state.userId)}，API Key ${maskGate(state.apiKey)}，凭据版本 ${state.credentialVersion}）`,
  });

  return {
    ...store.account,
    /** 当前已载入及正在保存预占中的账户标识，供其他模块（如 CEX 接针）双向互斥检查。 */
    activeIdentities(): GateReservedCandidate[] {
      const current = store.currentState();
      const list: GateReservedCandidate[] = [];
      if (current) list.push({ apiKey: current.apiKey, userId: current.userId });
      if (pending) list.push({ ...pending });
      return list;
    },
  };
}
