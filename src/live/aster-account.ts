// 原生跨所的 Aster 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：页面录入账户地址（user）、API 钱包地址（signer）与
// API 钱包私钥，存在 <data>/aster-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对
// 文件身份（设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的私钥（L207）。
// 私钥只在本文件与连接器的签名调用里出现；视图、日志、错误都只带掩码地址。
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { AsterClient, ORDER_REJECTIONS, classify, parseAsterCredentials, type AsterCredentials } from './aster-client.ts';
import { isRecord } from './http.ts';
import { createVenueAccountStore, maskAddress, type VenueAccountBaseOptions } from './venue-account-store.ts';

export const ASTER_ACCOUNT_FILE = 'aster-account.json';
const MAX_BYTES = 4_096;
/** 两次保存至少隔这么久：每次保存都要向 Aster 核对凭据。 */
export const ASTER_SAVE_INTERVAL_MS = 3_000;

export interface AsterKey extends AsterCredentials { credentialVersion: number }
interface Saved extends AsterKey { savedAt: string }

export type AsterAccountTarget = { action: 'unregister' } | { action: 'register'; address: string; credentialVersion: number };
export interface AsterAccountView {
  available: true; configured: boolean; status: 'missing' | 'ready';
  userMasked: string | null; signerMasked: string | null;
  savedAt: string | null; credentialVersion: number; error: string;
  accountSync?: 'retrying' | 'failed';
}
/** 别的 ASTER 模块（接针，及已下线配对保留供回退的账户）在用的账户与 API 钱包：原生跨所的账户不能与它们共用。 */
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

const serialized = (saved: Saved): string => `${JSON.stringify({ user: saved.user, signer: saved.signer, privateKey: saved.privateKey, credentialVersion: saved.credentialVersion, savedAt: saved.savedAt })}\n`;
const RESERVED_MESSAGE = '原生跨所的 Aster 账户须与 Aster 接针账户、已下线配对保留的账户及其 API 钱包分开';

export interface AsterAccountOptions extends VenueAccountBaseOptions<AsterAccountTarget> {
  /** 向 Aster 核对凭据；抛 AsterAccountDenied 表示明确不成立，其他错误表示暂时无法核实。 */
  verify: (credentials: AsterCredentials, signal: AbortSignal) => Promise<void>;
  /** 别的 ASTER 模块在用的账户与 API 钱包（小写地址）。 */
  reserved?: () => readonly AsterReservedAccount[];
}
export type AsterAccount = ReturnType<typeof createAsterAccount>;

export function createAsterAccount({ verify, reserved, ...base }: AsterAccountOptions) {
  let pending: AsterCredentials | null = null;
  /** 与别的 ASTER 模块共用了账户或 API 钱包：任一地址相同即算。读不到保留清单时按冲突处理。 */
  const conflicts = (user: string, signer: string): boolean => {
    let list: readonly AsterReservedAccount[];
    try { list = reserved?.() ?? []; } catch { return true; }
    return list.some(item => [item.user, item.signer].some(address => {
      const lower = typeof address === 'string' ? address.toLowerCase() : '';
      return lower === user || lower === signer;
    }));
  };
  const assertNotReserved = (credentials: AsterCredentials): void => {
    if (conflicts(credentials.user, credentials.signer)) throw new ContractError(409, 'aster_account_reserved', RESERVED_MESSAGE);
  };
  const store = createVenueAccountStore<Saved, AsterKey, AsterAccountView, AsterAccountTarget, AsterCredentials, void>({
    ...base,
    venueName: 'Aster',
    fileName: ASTER_ACCOUNT_FILE,
    maxBytes: MAX_BYTES,
    saveIntervalMs: ASTER_SAVE_INTERVAL_MS,
    codes: { rate: 'aster_account_rate', denied: 'aster_denied', unavailable: 'aster_unavailable', changed: 'aster_account_changed', remove: 'aster_account_remove' },
    unavailableFallback: '暂时无法向 Aster 核实账户，请稍后重试',
    parseSaved,
    serialize: serialized,
    isSameCredentials: (had, next) => had.user === next.user && had.signer === next.signer && had.privateKey === next.privateKey,
    toTarget: state => state ? { action: 'register', address: state.user, credentialVersion: state.credentialVersion } : { action: 'unregister' },
    toCredentials: state => {
      if (conflicts(state.user, state.signer)) return null;
      const { user, signer, privateKey, credentialVersion } = state;
      return { user, signer, privateKey, credentialVersion };
    },
    extraError: state => state !== null && conflicts(state.user, state.signer) ? `${RESERVED_MESSAGE}，该账户已停用。` : '',
    buildView: ({ state, syncStatus, error }) => ({
      available: true, configured: state !== null, status: state ? 'ready' : 'missing',
      userMasked: maskAddress(state?.user), signerMasked: maskAddress(state?.signer), savedAt: state?.savedAt ?? null,
      credentialVersion: state?.credentialVersion ?? 0, error, ...(syncStatus ? { accountSync: syncStatus } : {}),
    }),
    parseInput: body => {
      const raw = exactSecretKeys(body, ['user', 'signer', 'privateKey']);
      try { return parseAsterCredentials({ user: raw.user, signer: raw.signer, privateKey: raw.privateKey }, 'Aster 账户'); }
      catch (error) { throw new ContractError(400, 'aster_account', error instanceof Error ? error.message : 'Aster 账户格式无效'); }
    },
    // 从首次冲突检查前一直预占到登记结束；接针的 otherAddresses 能同时看到活动与预占地址。
    wrapUpdate: async (credentials, run) => { pending = credentials; try { await run(); } finally { pending = null; } },
    beforeRateLimit: assertNotReserved,
    verifyInput: verify,
    isDeniedError: error => error instanceof AsterAccountDenied,
    // 核对期间别的模块可能换了账户。
    afterVerify: assertNotReserved,
    buildSaved: (credentials, _verified, credentialVersion, savedAt) => ({ ...credentials, credentialVersion, savedAt }),
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 Aster 账户（${maskAddress(state.user)}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: state => `原生跨所：已保存 Aster 账户（${maskAddress(state.user)}，API 钱包 ${maskAddress(state.signer)}，凭据版本 ${state.credentialVersion}）`,
  });
  return {
    ...store.account,
    /** 当前及正在保存的账户与 API 钱包地址，不做冲突过滤，供其他 ASTER 模块同步拒绝共用。 */
    walletAddresses(): string[] {
      const current = store.currentState();
      return [...new Set([...(current ? [current.user, current.signer] : []), ...(pending ? [pending.user, pending.signer] : [])])];
    },
  };
}
