// 原生跨所的 Hyperliquid 下单账户（docs/native-spread.md《Hyperliquid 场所》）：页面录入交易账户地址与主账户授权的 API 钱包私钥，
// 存在 <data>/hyperliquid-account.json（服务账户、600、临时文件改名写入）。从磁盘删除该文件即吊销：每个读写入口都先核对
// 文件身份（设备、inode、权限、修改时间、大小），文件不在或被换过就清空内存里的私钥（L207）。
// 私钥只在本文件与连接器的签名调用里出现；视图、日志、错误都只带掩码地址。
import { addressOf } from '../core/secp256k1.ts';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import { isRecord } from './http.ts';
import { createVenueAccountStore, maskAddress, type VenueAccountBaseOptions } from './venue-account-store.ts';

export const HYPERLIQUID_ACCOUNT_FILE = 'hyperliquid-account.json';
export const HL_XYZ_ACCOUNT_FILE = 'hl-xyz-account.json';
const MAX_BYTES = 4_096;
/** 两次保存至少隔这么久：每次保存都要向 Hyperliquid 核对授权。 */
export const HYPERLIQUID_SAVE_INTERVAL_MS = 3_000;
const ADDRESS = /^0x[0-9a-f]{40}$/, PRIVATE_KEY = /^0x[0-9a-f]{64}$/;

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

type HyperliquidInput = Pick<HyperliquidKey, 'address' | 'master' | 'privateKey'>;
type HyperliquidVerified = { agent: string; validUntil: number };

export interface HyperliquidAccountOptions extends VenueAccountBaseOptions<HyperliquidAccountTarget> {
  /** 向 Hyperliquid 核对授权；抛 HyperliquidAgentDenied 表示明确不成立，其他错误表示暂时无法核实。 */
  verify: (key: HyperliquidInput, signal: AbortSignal) => Promise<HyperliquidVerified>;
  /** 账户文件名；默认 hyperliquid-account.json。 */
  fileName?: string;
  /** 日志与错误提示使用的场所名；默认 Hyperliquid。 */
  venueName?: string;
  /** 跨场所/跨模块账户与 API 钱包冲突检测；返回非空冲突原因时拒绝保存（409 hl_account_reserved）并在运行期停用。 */
  reserved?: (candidate: { address: string; agent: string }) => string | null;
}
export type HyperliquidAccount = ReturnType<typeof createHyperliquidAccount>;

export function createHyperliquidAccount({
  verify,
  fileName = HYPERLIQUID_ACCOUNT_FILE,
  venueName = 'Hyperliquid',
  reserved,
  ...base
}: HyperliquidAccountOptions) {
  let pending: { address: string; agent: string | null } | null = null;
  const lowerAddress = (value: unknown, name: string): string => {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!ADDRESS.test(text)) throw new ContractError(400, 'hl_account', `${name}须为 0x 开头的 40 位十六进制地址`);
    return text;
  };
  const deriveAgent = (privateKey: string): string | null => {
    try { return addressOf(privateKey).toLowerCase(); } catch { return null; }
  };
  const conflictReason = (candidate: { address: string; agent: string }): string | null => {
    if (!reserved) return null;
    try {
      const reason = reserved(candidate);
      return typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    } catch {
      return `${venueName} 账户冲突校验暂时不可用`;
    }
  };
  const assertNotReserved = (candidate: { address: string; agent: string }): void => {
    const reason = conflictReason(candidate);
    if (reason) throw new ContractError(409, 'hl_account_reserved', reason);
  };
  const store = createVenueAccountStore<Saved, HyperliquidKey, HyperliquidAccountView, HyperliquidAccountTarget, HyperliquidInput, HyperliquidVerified>({
    ...base,
    venueName,
    fileName,
    maxBytes: MAX_BYTES,
    saveIntervalMs: HYPERLIQUID_SAVE_INTERVAL_MS,
    codes: { rate: 'hl_account_rate', denied: 'hl_agent', unavailable: 'hl_unavailable', changed: 'hl_account_changed', remove: 'hl_account_remove' },
    unavailableFallback: '暂时无法向 Hyperliquid 核实 API 钱包授权，请稍后重试',
    parseSaved,
    serialize: next => `${JSON.stringify(next)}\n`,
    isSameCredentials: (had, next) => had.address === next.address && had.privateKey === next.privateKey && had.master === next.master,
    toTarget: state => state ? { action: 'register', address: state.address, credentialVersion: state.credentialVersion } : { action: 'unregister' },
    toCredentials: (state, nowMs) => {
      if (nowMs >= state.validUntil) return null;
      if (conflictReason({ address: state.address, agent: state.agent })) return null;
      const { address, master, privateKey, credentialVersion, validUntil } = state;
      return { address, ...(master === undefined ? {} : { master }), privateKey, credentialVersion, validUntil };
    },
    extraError: (state, nowMs) => {
      if (state === null) return '';
      if (nowMs >= state.validUntil) return 'API 钱包授权已过期，请在 Hyperliquid 重新授权后保存新的私钥。';
      const conflict = conflictReason({ address: state.address, agent: state.agent });
      return conflict ? `${conflict}，该账户已停用。` : '';
    },
    buildView: ({ state, syncStatus, error, nowMs }) => {
      const expired = state !== null && nowMs >= state.validUntil;
      return {
        available: true, configured: state !== null, status: !state ? 'missing' : expired ? 'expired' : 'ready',
        addressMasked: maskAddress(state?.address), masterMasked: maskAddress(state?.master), agentMasked: maskAddress(state?.agent),
        validUntil: state ? new Date(state.validUntil).toISOString() : null, updatedAt: state?.updatedAt ?? null,
        credentialVersion: state?.credentialVersion ?? 0, error, ...(syncStatus ? { accountSync: syncStatus } : {}),
      };
    },
    parseInput: body => {
      const raw = exactSecretKeys(body, ['address', 'privateKey'], ['master']);
      const address = lowerAddress(raw.address, '交易账户地址');
      const master = raw.master === undefined || raw.master === null || raw.master === '' ? undefined : lowerAddress(raw.master, '主账户地址');
      const keyText = typeof raw.privateKey === 'string' ? raw.privateKey.trim().toLowerCase() : '';
      const privateKey = keyText.startsWith('0x') ? keyText : `0x${keyText}`;
      if (!PRIVATE_KEY.test(privateKey)) throw new ContractError(400, 'hl_account', 'API 钱包私钥须为 64 位十六进制');
      if (master !== undefined && master === address) throw new ContractError(400, 'hl_account', '子账户地址不能与所属主账户相同；主账户自己下单时不要填主账户地址');
      return { address, ...(master === undefined ? {} : { master }), privateKey };
    },
    wrapUpdate: async (input, run) => {
      pending = { address: input.address, agent: deriveAgent(input.privateKey) };
      try { await run(); } finally { pending = null; }
    },
    beforeRateLimit: input => {
      const agent = deriveAgent(input.privateKey);
      if (agent !== null) assertNotReserved({ address: input.address, agent });
    },
    verifyInput: verify,
    isDeniedError: error => error instanceof HyperliquidAgentDenied,
    afterVerify: (input, verified) => {
      assertNotReserved({ address: input.address, agent: verified.agent });
    },
    buildSaved: (input, verified, credentialVersion, updatedAt) => ({
      version: 1, credentialVersion, address: input.address, ...(input.master === undefined ? {} : { master: input.master }),
      privateKey: input.privateKey, agent: verified.agent, validUntil: verified.validUntil, updatedAt,
    }),
    formatLoadedLog: state => `原生跨所：已载入数据目录中的 ${venueName} 账户（${maskAddress(state.address)}，凭据版本 ${state.credentialVersion}）`,
    formatSavedLog: (state, verified) => `原生跨所：已保存 ${venueName} 账户（${maskAddress(state.address)}，凭据版本 ${state.credentialVersion}，授权到期 ${new Date(verified.validUntil).toISOString()}）`,
  });
  return {
    ...store.account,
    /** 当前已加载及正在保存中的交易账户地址与 API 钱包地址（小写，去重），不做冲突过滤，供其他 Hyperliquid 模块互查冲突。 */
    addresses(): string[] {
      const current = store.currentState();
      const items: string[] = [];
      if (current) items.push(current.address, current.agent);
      if (pending) {
        items.push(pending.address);
        if (pending.agent) items.push(pending.agent);
      }
      return [...new Set(items)];
    },
    /** 正在保存中的预占地址（交易账户地址与 API 钱包地址，小写，去重），用于并发保存互斥检查。 */
    pendingAddresses(): string[] {
      if (!pending) return [];
      return [...new Set(pending.agent ? [pending.address, pending.agent] : [pending.address])];
    },
    /** 仅返回用于公开只读资产查询的主账户 0x 地址与版本（绝不暴露私钥，按磁盘状态复检遵循 L207）。 */
    publicAddress(): { walletAddress: string; revision: string } | null {
      const current = store.currentState();
      if (!current) return null;
      return {
        walletAddress: current.master ?? current.address,
        revision: `${current.credentialVersion}:${current.updatedAt}`,
      };
    },
  };
}

export type HlXyzAccountOptions = Omit<HyperliquidAccountOptions, 'fileName' | 'venueName'> & {
  fileName?: string;
  venueName?: string;
};
export type HlXyzAccount = ReturnType<typeof createHlXyzAccount>;

export function createHlXyzAccount(options: HlXyzAccountOptions) {
  return createHyperliquidAccount({
    fileName: HL_XYZ_ACCOUNT_FILE,
    venueName: 'Hyperliquid XYZ',
    ...options,
  });
}
