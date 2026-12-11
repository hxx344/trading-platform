// 原生跨所的 Lighter / Lighter RH 下单账户（docs/native-spread.md）：页面录入账户编号（accountIndex）、
// API 密钥编号（apiKeyIndex）与 80 位十六进制 API 私钥，保存于 <data>/lighter-account.json 或 rh-lighter-account.json
// （0600 原子改名写入）。删除文件即吊销，每次读写前核对文件身份（L201、L207）。
// 私钥只在本文件与签名器调用中出现；视图、日志、错误绝不含私钥或鉴权令牌。
import { ContractError, exactSecretKeys } from '../contracts.ts';
import {
  createLighterSigner,
  lighterSignerProblem,
  LighterSignerError,
  type LighterSigner,
  type LighterSignerConfig,
} from '../core/lighter-signer.ts';
import { exchange, isRecord, type FetchLike } from './http.ts';
import { LIGHTER_VENUES, type LighterVenue } from './lighter-market.ts';
import { createVenueAccountStore, type VenueAccountBaseOptions } from './venue-account-store.ts';

export const LIGHTER_ACCOUNT_FILE = 'lighter-account.json';
export const RH_LIGHTER_ACCOUNT_FILE = 'rh-lighter-account.json';
export const LIGHTER_SAVE_INTERVAL_MS = 3_000;

const MAX_BYTES = 4_096;
const MAX_ACCOUNT_INDEX = 2 ** 48 - 2;
const MIN_API_KEY_INDEX = 4;
const MAX_API_KEY_INDEX = 254;
const RH_RESERVED_API_KEY_INDEX = 157;
const PRIVATE_KEY_RE = /^[0-9a-fA-F]{80}$/;
const STORED_PRIVATE_KEY_RE = /^[0-9a-f]{80}$/;
const AUTH_VERIFY_TTL_SEC = 300;
const MAX_WARNINGS = 5;

export const lighterAccountFile = (venue: LighterVenue): string =>
  venue === 'rh-lighter' ? RH_LIGHTER_ACCOUNT_FILE : LIGHTER_ACCOUNT_FILE;

export interface LighterCredentials {
  accountIndex: number;
  apiKeyIndex: number;
  /** 80 位十六进制（40 字节，小写，不带 0x）。 */
  privateKey: string;
}

export interface LighterKey extends LighterCredentials {
  venue: LighterVenue;
  /** 执行器绑定的真实账户身份，固定为 `String(accountIndex)`。 */
  accountId: string;
  credentialVersion: number;
}

interface Saved {
  venue: LighterVenue;
  accountIndex: number;
  apiKeyIndex: number;
  privateKey: string;
  credentialVersion: number;
  savedAt: string;
  warnings?: string[];
}

export type LighterAccountTarget =
  | { action: 'unregister' }
  | { action: 'register'; accountId: string; credentialVersion: number };

export interface LighterAccountView {
  available: true;
  configured: boolean;
  status: 'missing' | 'ready';
  venue: LighterVenue;
  accountIndexMasked: string | null;
  apiKeyIndex: number | null;
  savedAt: string | null;
  credentialVersion: number;
  warnings: string[];
  versionUnsaved: boolean;
  error: string;
  signerProblem: string | null;
  accountSync?: 'retrying' | 'failed';
}

/** 明确说明凭据或签名器不可用；其余错误表示暂时无法向交易所核实。 */
export class LighterAccountDenied extends Error {}

export interface LighterVerified {
  accountId: string;
  warnings: string[];
}

export type LighterSignerFactory = (config: LighterSignerConfig) => Promise<LighterSigner>;

/** 账户编号打码：保留首尾少量位，不暴露完整编号。 */
export function maskLighterAccountIndex(accountIndex: number | null | undefined): string | null {
  if (typeof accountIndex !== 'number' || !Number.isSafeInteger(accountIndex) || accountIndex < 1) return null;
  const text = String(accountIndex);
  if (text.length > 8) return `${text.slice(0, 4)}…${text.slice(-4)}`;
  if (text.length > 4) return `${text.slice(0, 2)}…${text.slice(-2)}`;
  return `${text.slice(0, 1)}…`;
}

export function parseLighterAccountIndex(value: unknown, venueName: string): number {
  const parsed = typeof value === 'string' && /^\d{1,16}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ACCOUNT_INDEX) {
    throw new ContractError(400, 'lighter_account', `${venueName} 账户编号须为 1 到 ${MAX_ACCOUNT_INDEX} 之间的整数`);
  }
  return parsed;
}

export function parseLighterApiKeyIndex(value: unknown, venue: LighterVenue): number {
  const parsed = typeof value === 'string' && /^\d{1,3}$/.test(value.trim()) ? Number(value.trim()) : value;
  if (
    typeof parsed !== 'number'
    || !Number.isSafeInteger(parsed)
    || parsed < MIN_API_KEY_INDEX
    || parsed > MAX_API_KEY_INDEX
    || (venue === 'rh-lighter' && parsed === RH_RESERVED_API_KEY_INDEX)
  ) {
    throw new ContractError(
      400,
      'lighter_account',
      venue === 'rh-lighter'
        ? 'API 密钥编号须为 4 到 254 之间的整数（Lighter RH 上 157 保留）'
        : 'API 密钥编号须为 4 到 254 之间的整数',
    );
  }
  return parsed;
}

function parsePrivateKey(value: unknown, venueName: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!PRIVATE_KEY_RE.test(trimmed)) {
    throw new ContractError(400, 'lighter_account', `${venueName} API 私钥须为 80 位十六进制（不带 0x）`);
  }
  return trimmed.toLowerCase();
}

export interface VerifyLighterAccountOptions {
  venue: LighterVenue;
  key: LighterCredentials;
  signal: AbortSignal;
  fetchImpl?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
  signerFactory?: LighterSignerFactory;
  signerProblem?: () => string | null;
}

/**
 * 向 Lighter / Lighter RH 核对凭据：
 * 1. 检查本地 WASM 签名器就绪；
 * 2. 用配置启动临时签名器（finally 中 close），签发 5 分钟有效期 authToken；
 * 3. GET /api/v1/account 确认账户存在；
 * 4. GET /api/v1/apikeys 确认 apiKeyIndex 已注册；
 * 5. 带 Authorization 请求 GET /api/v1/nextNonce 确认私钥签名通过交易所鉴权。
 */
export async function verifyLighterAccount(options: VerifyLighterAccountOptions): Promise<LighterVerified> {
  const {
    venue,
    key,
    signal,
    fetchImpl = (url, init) => fetch(url, init),
    now = Date.now,
    timeoutMs = 8_000,
    signerFactory = createLighterSigner,
    signerProblem = lighterSignerProblem,
  } = options;
  const config = LIGHTER_VENUES[venue];

  const problem = signerProblem();
  if (problem !== null) throw new LighterAccountDenied(problem);

  if (!Number.isSafeInteger(key.accountIndex) || key.accountIndex < 1 || key.accountIndex > MAX_ACCOUNT_INDEX) {
    throw new LighterAccountDenied(`${config.name} 账户编号无效`);
  }
  if (
    !Number.isSafeInteger(key.apiKeyIndex)
    || key.apiKeyIndex < MIN_API_KEY_INDEX
    || key.apiKeyIndex > MAX_API_KEY_INDEX
    || (venue === 'rh-lighter' && key.apiKeyIndex === RH_RESERVED_API_KEY_INDEX)
  ) {
    throw new LighterAccountDenied(
      venue === 'rh-lighter'
        ? 'API 密钥编号须为 4 到 254 之间的整数（Lighter RH 上 157 保留）'
        : 'API 密钥编号须为 4 到 254 之间的整数',
    );
  }
  if (typeof key.privateKey !== 'string' || !PRIVATE_KEY_RE.test(key.privateKey)) {
    throw new LighterAccountDenied(`${config.name} API 私钥须为 80 位十六进制（不带 0x）`);
  }

  let signer: LighterSigner | null = null;
  let authToken: string;
  try {
    signer = await signerFactory({
      chainId: config.chainId,
      privateKey: key.privateKey.toLowerCase(),
      apiKeyIndex: key.apiKeyIndex,
      accountIndex: key.accountIndex,
    });
    authToken = signer.createAuthToken(Math.floor(now() / 1000) + AUTH_VERIFY_TTL_SEC);
  } catch (error) {
    if (error instanceof LighterSignerError) throw new LighterAccountDenied(error.message);
    throw new LighterAccountDenied(`${config.name} 签名器无法使用该私钥签发鉴权令牌`);
  } finally {
    try { signer?.close?.(); } catch { /* ignore */ }
  }
  if (typeof authToken !== 'string' || !authToken.trim() || /[\r\n\0]/.test(authToken)) {
    throw new LighterAccountDenied(`${config.name} 签名器未能签发有效的鉴权令牌`);
  }

  const get = async (path: string, what: string, headers: Record<string, string> = {}): Promise<{ status: number; data: unknown }> => {
    try {
      return await exchange(fetchImpl, timeoutMs, {
        url: `${config.host}${path}`,
        method: 'GET',
        headers: { accept: 'application/json', ...headers },
        maxBytes: 512 * 1024,
        allowUnparsed: true,
      }, { signal });
    } catch {
      throw new Error(`暂时无法向 ${config.name} 核实${what}`);
    }
  };

  // 1. 核对账户存在
  const acctReply = await get(`/api/v1/account?by=index&value=${key.accountIndex}`, '账户信息');
  const acctBody = isRecord(acctReply.data) ? acctReply.data : null;
  if (acctReply.status === 200 && acctBody?.code === 200 && Array.isArray(acctBody.accounts)) {
    if (acctBody.accounts.length === 0) throw new LighterAccountDenied(`${config.name} 未找到所填账户`);
    const first = acctBody.accounts[0];
    if (!isRecord(first) || Number(first.account_index) !== key.accountIndex) {
      throw new Error(`暂时无法向 ${config.name} 核实账户信息`);
    }
  } else if (
    acctReply.status === 404
    || (acctReply.status < 500 && acctReply.status !== 429 && acctBody && typeof acctBody.code === 'number' && acctBody.code !== 200)
  ) {
    throw new LighterAccountDenied(`${config.name} 未确认所填账户存在`);
  } else {
    throw new Error(`暂时无法向 ${config.name} 核实账户信息（HTTP ${acctReply.status}）`);
  }

  // 2. 核对 apiKeyIndex 已注册
  const keysReply = await get(
    `/api/v1/apikeys?account_index=${key.accountIndex}&api_key_index=${key.apiKeyIndex}`,
    ' API 密钥注册状态',
  );
  const keysBody = isRecord(keysReply.data) ? keysReply.data : null;
  if (keysReply.status === 200 && keysBody?.code === 200 && Array.isArray(keysBody.api_keys)) {
    const matched = (keysBody.api_keys as unknown[]).some(item => {
      if (!isRecord(item)) return false;
      if (Number(item.api_key_index) !== key.apiKeyIndex) return false;
      if (item.account_index !== undefined && Number(item.account_index) !== key.accountIndex) return false;
      const pub = typeof item.public_key === 'string' ? item.public_key.trim().replace(/^0x/i, '') : '';
      return pub.length > 0 && !/^0+$/.test(pub);
    });
    if (!matched) {
      throw new LighterAccountDenied(`${config.name} 该账户下未注册 API 密钥编号 ${key.apiKeyIndex}`);
    }
  } else if (
    keysReply.status === 404
    || (keysReply.status < 500 && keysReply.status !== 429 && keysBody && typeof keysBody.code === 'number' && keysBody.code !== 200)
  ) {
    throw new LighterAccountDenied(`${config.name} 未确认 API 密钥编号 ${key.apiKeyIndex} 已注册`);
  } else {
    throw new Error(`暂时无法向 ${config.name} 核实 API 密钥注册状态（HTTP ${keysReply.status}）`);
  }

  // 3. 带 Authorization 调 nextNonce 核验私钥签名
  const nonceReply = await get(
    `/api/v1/nextNonce?account_index=${key.accountIndex}&api_key_index=${key.apiKeyIndex}`,
    '私钥签名与 Nonce',
    { authorization: authToken },
  );
  const nonceBody = isRecord(nonceReply.data) ? nonceReply.data : null;
  if (
    nonceReply.status === 200
    && nonceBody?.code === 200
    && typeof nonceBody.nonce === 'number'
    && Number.isSafeInteger(nonceBody.nonce)
    && nonceBody.nonce >= 0
  ) {
    return { accountId: String(key.accountIndex), warnings: [] };
  }
  if (
    nonceReply.status === 401
    || nonceReply.status === 403
    || (nonceReply.status < 500 && nonceReply.status !== 429 && nonceBody && typeof nonceBody.code === 'number' && nonceBody.code !== 200)
  ) {
    throw new LighterAccountDenied(`${config.name} 拒绝了该 API 私钥鉴权，请核对私钥、账户编号与 API 密钥编号`);
  }
  throw new Error(`暂时无法向 ${config.name} 核实私钥签名与 Nonce（HTTP ${nonceReply.status}）`);
}

function parseSavedFor(venue: LighterVenue): (content: string) => Saved {
  return (content: string): Saved => {
    const raw = JSON.parse(content) as Partial<Saved>;
    if (
      !isRecord(raw)
      || raw.venue !== venue
      || !Number.isSafeInteger(raw.credentialVersion) || (raw.credentialVersion as number) < 1
      || !Number.isSafeInteger(raw.accountIndex) || (raw.accountIndex as number) < 1 || (raw.accountIndex as number) > MAX_ACCOUNT_INDEX
      || !Number.isSafeInteger(raw.apiKeyIndex) || (raw.apiKeyIndex as number) < MIN_API_KEY_INDEX || (raw.apiKeyIndex as number) > MAX_API_KEY_INDEX
      || (venue === 'rh-lighter' && raw.apiKeyIndex === RH_RESERVED_API_KEY_INDEX)
      || typeof raw.privateKey !== 'string' || !STORED_PRIVATE_KEY_RE.test(raw.privateKey)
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
      venue,
      accountIndex: raw.accountIndex as number,
      apiKeyIndex: raw.apiKeyIndex as number,
      privateKey: raw.privateKey,
      credentialVersion: raw.credentialVersion as number,
      savedAt: raw.savedAt,
      ...(raw.warnings?.length ? { warnings: [...raw.warnings] } : {}),
    };
  };
}

const serialize = (next: Saved): string => `${JSON.stringify({
  venue: next.venue,
  accountIndex: next.accountIndex,
  apiKeyIndex: next.apiKeyIndex,
  privateKey: next.privateKey,
  credentialVersion: next.credentialVersion,
  savedAt: next.savedAt,
  ...(next.warnings?.length ? { warnings: next.warnings } : {}),
})}\n`;

export interface LighterAccountOptions extends VenueAccountBaseOptions<LighterAccountTarget> {
  venue: LighterVenue;
  /** 可选自定义核验函数；省略时使用 `verifyLighterAccount`。 */
  verify?: (key: LighterCredentials, signal: AbortSignal) => Promise<LighterVerified>;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signerFactory?: LighterSignerFactory;
  signerProblem?: () => string | null;
}

export type LighterAccount = ReturnType<typeof createLighterAccount>;

export function createLighterAccount(options: LighterAccountOptions) {
  const { venue, verify, fetchImpl, timeoutMs, signerFactory, signerProblem = lighterSignerProblem, ...base } = options;
  const config = LIGHTER_VENUES[venue];
  const prefix = venue === 'rh-lighter' ? 'rh_lighter' : 'lighter';
  const verifyFn = verify ?? ((key: LighterCredentials, signal: AbortSignal) => verifyLighterAccount({
    venue,
    key,
    signal,
    fetchImpl,
    now: base.now,
    timeoutMs,
    signerFactory,
    signerProblem,
  }));

  return createVenueAccountStore<Saved, LighterKey, LighterAccountView, LighterAccountTarget, LighterCredentials, LighterVerified>({
    ...base,
    venueName: config.name,
    fileName: lighterAccountFile(venue),
    maxBytes: MAX_BYTES,
    saveIntervalMs: LIGHTER_SAVE_INTERVAL_MS,
    codes: {
      rate: `${prefix}_account_rate`,
      denied: `${prefix}_denied`,
      unavailable: `${prefix}_unavailable`,
      changed: `${prefix}_account_changed`,
      remove: `${prefix}_account_remove`,
    },
    unavailableFallback: `暂时无法向 ${config.name} 核实凭据，请稍后重试`,
    maxUnavailableLength: 160,
    parseSaved: parseSavedFor(venue),
    serialize,
    isSameCredentials: (had, next) =>
      had.accountIndex === next.accountIndex
      && had.apiKeyIndex === next.apiKeyIndex
      && had.privateKey === next.privateKey,
    toTarget: state => state
      ? { action: 'register', accountId: String(state.accountIndex), credentialVersion: state.credentialVersion }
      : { action: 'unregister' },
    toCredentials: ({ accountIndex, apiKeyIndex, privateKey, credentialVersion }) => ({
      venue,
      accountIndex,
      apiKeyIndex,
      privateKey,
      accountId: String(accountIndex),
      credentialVersion,
    }),
    buildView: ({ state, unsaved, syncStatus, error }) => ({
      available: true,
      configured: state !== null,
      status: state ? 'ready' : 'missing',
      venue,
      accountIndexMasked: maskLighterAccountIndex(state?.accountIndex),
      apiKeyIndex: state?.apiKeyIndex ?? null,
      savedAt: state?.savedAt ?? null,
      credentialVersion: state?.credentialVersion ?? 0,
      warnings: [...(state?.warnings ?? [])],
      versionUnsaved: unsaved,
      error,
      signerProblem: signerProblem(),
      ...(syncStatus ? { accountSync: syncStatus } : {}),
    }),
    parseInput: body => {
      const raw = exactSecretKeys(body, ['accountIndex', 'apiKeyIndex', 'privateKey']);
      return {
        accountIndex: parseLighterAccountIndex(raw.accountIndex, config.name),
        apiKeyIndex: parseLighterApiKeyIndex(raw.apiKeyIndex, venue),
        privateKey: parsePrivateKey(raw.privateKey, config.name),
      };
    },
    verifyInput: verifyFn,
    isDeniedError: error => error instanceof LighterAccountDenied,
    afterVerify: (input, verified) => {
      if (verified.accountId !== String(input.accountIndex)) {
        throw new ContractError(503, `${prefix}_unavailable`, `暂时无法向 ${config.name} 核实账户身份，请稍后重试`);
      }
    },
    buildSaved: (input, verified, credentialVersion, savedAt) => {
      const warnings = verified.warnings.filter(item => typeof item === 'string').map(item => item.slice(0, 200)).slice(0, MAX_WARNINGS);
      return {
        venue,
        ...input,
        credentialVersion,
        savedAt,
        ...(warnings.length ? { warnings } : {}),
      };
    },
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 ${config.name} 账户（账户 ${maskLighterAccountIndex(state.accountIndex)}，密钥 #${state.apiKeyIndex}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: state => `原生跨所：已保存 ${config.name} 账户（账户 ${maskLighterAccountIndex(state.accountIndex)}，密钥 #${state.apiKeyIndex}，凭据版本 ${state.credentialVersion}）`,
  }).account;
}
