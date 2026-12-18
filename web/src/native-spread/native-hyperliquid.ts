// 原生跨所的 Hyperliquid 下单账户（docs/native-spread.md《Hyperliquid 场所》）：页面只读到打码地址与状态，私钥只在保存时
// 从密码框发给服务端一次，不进 React 状态、浏览器存储或网址。
export const NATIVE_HL_ACCOUNT_ENDPOINT = '/api/native-spread/hl-account';
export const NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT = '/api/native-spread/hl-account/remove';

export type HlAccountStatus = 'missing' | 'ready' | 'expired';
export interface HlAccountView {
  available: boolean;
  configured: boolean;
  status: HlAccountStatus;
  addressMasked: string | null;
  masterMasked: string | null;
  agentMasked: string | null;
  validUntil: string | null;
  updatedAt: string | null;
  error: string;
  accountSync: 'retrying' | 'failed' | null;
}

export const HL_ACCOUNT_STATUS_LABELS: Record<HlAccountStatus, string> = {
  missing: '未配置',
  ready: '已配置',
  expired: 'API 钱包授权已过期',
};

const MASKED = /^0x[0-9a-f]{4}…[0-9a-f]{4}$/;
const masked = (value: unknown): string | null => typeof value === 'string' && MASKED.test(value) ? value : null;
const isoTime = (value: unknown): string | null => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;

/** 服务端视图的形态检查；读不懂就抛错，页面显示读取失败而不是猜一个状态。 */
export function parseHlAccountView(raw: unknown): HlAccountView {
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const status = row?.status;
  if (!row || typeof row.available !== 'boolean' || typeof row.configured !== 'boolean' || (status !== 'missing' && status !== 'ready' && status !== 'expired')) throw new Error('Hyperliquid 账户状态无法识别');
  if (row.configured !== (status !== 'missing')) throw new Error('Hyperliquid 账户状态前后不一致');
  return {
    available: row.available, configured: row.configured, status,
    addressMasked: masked(row.addressMasked), masterMasked: masked(row.masterMasked), agentMasked: masked(row.agentMasked),
    validUntil: isoTime(row.validUntil), updatedAt: isoTime(row.updatedAt),
    error: typeof row.error === 'string' ? row.error.slice(0, 300) : '',
    accountSync: row.accountSync === 'retrying' || row.accountSync === 'failed' ? row.accountSync : null,
  };
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;

export type HlAccountInput = { ok: true; body: { address: string; privateKey: string; master?: string } } | { ok: false; field: 'address' | 'privateKey' | 'master'; message: string };

/** 保存前的本地检查，只为尽早提示；服务端仍会核对格式并向 Hyperliquid 核实授权。 */
export function buildHlAccountBody(address: string, privateKey: string, master: string): HlAccountInput {
  const account = address.trim(), key = privateKey.trim(), owner = master.trim();
  if (!ADDRESS.test(account)) return { ok: false, field: 'address', message: '交易账户地址须为 0x 开头的 40 位十六进制地址。' };
  if (ADDRESS.test(key)) return { ok: false, field: 'privateKey', message: '这里要填 API 钱包的私钥（64 位十六进制），不是地址。' };
  if (!PRIVATE_KEY.test(key)) return { ok: false, field: 'privateKey', message: 'API 钱包私钥须为 64 位十六进制。' };
  if (owner && !ADDRESS.test(owner)) return { ok: false, field: 'master', message: '所属主账户地址须为 0x 开头的 40 位十六进制地址。' };
  if (owner && owner.toLowerCase() === account.toLowerCase()) return { ok: false, field: 'master', message: '主账户自己下单时不要填所属主账户；只有交易账户是子账户时才填。' };
  return { ok: true, body: { address: account, privateKey: key, ...(owner ? { master: owner } : {}) } };
}

/** 授权还剩不到这么久时提醒续期（Hyperliquid 的 API 钱包授权最长 180 天）。 */
export const HL_EXPIRY_WARNING_MS = 7 * 86_400_000;
export function hlExpiryNote(view: Pick<HlAccountView, 'status' | 'validUntil'>, now: number): string | null {
  if (view.status !== 'ready' || !view.validUntil) return null;
  const left = Date.parse(view.validUntil) - now;
  if (!(left < HL_EXPIRY_WARNING_MS)) return null;
  const days = Math.max(0, Math.floor(left / 86_400_000));
  return `API 钱包授权将在 ${days < 1 ? '1 天内' : `${days} 天后`}到期，到期后 Hyperliquid 腿无法下单；请在 Hyperliquid 重新授权并保存新的私钥。`;
}

export function hlAccountSummary(view: HlAccountView | null, failed: boolean): string {
  if (!view) return failed ? '账户状态读取失败' : '读取账户状态中…';
  return `${HL_ACCOUNT_STATUS_LABELS[view.status]}${view.addressMasked ? ` · 账户 ${view.addressMasked}` : ''}${view.accountSync ? ' · 执行账户待同步' : ''}`;
}
