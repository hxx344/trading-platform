// 原生跨所的 Aster / Bitget 下单账户（docs/native-spread.md《Aster 与 Bitget 场所》）：页面只读到打码标识与状态，私钥与
// API 密钥只在保存时从密码框发给服务端一次，不进 React 状态、浏览器存储或网址。
export const NATIVE_ACCOUNT_VENUES = ['aster', 'bitget'] as const;
export type NativeAccountVenue = typeof NATIVE_ACCOUNT_VENUES[number];

export interface VenueAccountField {
  key: string;
  label: string;
  /** 密码框（不回显、不参与自动填充）。 */
  secret: boolean;
  maxLength: number;
  placeholder: string;
}
export type VenueAccountInput = { ok: true; body: Record<string, string> } | { ok: false; field: string; message: string };

export interface VenueAccountSpec {
  venue: NativeAccountVenue;
  name: string;
  endpoint: string;
  removeEndpoint: string;
  /** 服务端视图里的打码字段与页面上的叫法。 */
  masked: readonly (readonly [key: string, label: string])[];
  fields: readonly VenueAccountField[];
  help: string;
  saved: string;
  removeConfirm: string;
  /** 保存前的本地检查，只为尽早提示；服务端仍会核对格式并向交易所核实。 */
  build: (values: Readonly<Record<string, string>>) => VenueAccountInput;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const TOKEN = /^[\x21-\x7e]+$/;

function buildAster(values: Readonly<Record<string, string>>): VenueAccountInput {
  const user = (values.user ?? '').trim(), signer = (values.signer ?? '').trim(), key = (values.privateKey ?? '').trim();
  if (!ADDRESS.test(user)) return { ok: false, field: 'user', message: '交易账户地址须为 0x 开头的 40 位十六进制地址。' };
  if (!ADDRESS.test(signer)) return { ok: false, field: 'signer', message: 'API 钱包地址须为 0x 开头的 40 位十六进制地址。' };
  if (signer.toLowerCase() === user.toLowerCase()) return { ok: false, field: 'signer', message: 'API 钱包地址不能与交易账户地址相同；请在 Aster 为该账户单独授权一个 API 钱包。' };
  if (ADDRESS.test(key)) return { ok: false, field: 'privateKey', message: '这里要填 API 钱包的私钥（64 位十六进制），不是地址。' };
  if (!PRIVATE_KEY.test(key)) return { ok: false, field: 'privateKey', message: 'API 钱包私钥须为 64 位十六进制。' };
  return { ok: true, body: { user, signer, privateKey: key } };
}

function buildBitget(values: Readonly<Record<string, string>>): VenueAccountInput {
  const apiKey = (values.apiKey ?? '').trim(), apiSecret = (values.apiSecret ?? '').trim(), passphrase = values.passphrase ?? '';
  if (!TOKEN.test(apiKey) || apiKey.length > 128) return { ok: false, field: 'apiKey', message: 'API Key 不能为空，且不能含空格或非 ASCII 字符。' };
  if (!TOKEN.test(apiSecret) || apiSecret.length > 256) return { ok: false, field: 'apiSecret', message: 'Secret Key 不能为空，且不能含空格或非 ASCII 字符。' };
  if (!TOKEN.test(passphrase) || passphrase.length > 128) return { ok: false, field: 'passphrase', message: '口令（Passphrase）不能为空，且不能含空格或非 ASCII 字符。' };
  return { ok: true, body: { apiKey, apiSecret, passphrase } };
}

export const VENUE_ACCOUNT_SPECS: Record<NativeAccountVenue, VenueAccountSpec> = {
  aster: {
    venue: 'aster', name: 'Aster',
    endpoint: '/api/native-spread/aster-account', removeEndpoint: '/api/native-spread/aster-account/remove',
    masked: [['userMasked', '交易账户'], ['signerMasked', 'API 钱包']],
    fields: [
      { key: 'user', label: '交易账户地址', secret: false, maxLength: 42, placeholder: '0x…（Aster 合约账户地址）' },
      { key: 'signer', label: 'API 钱包地址', secret: false, maxLength: 42, placeholder: '0x…（为该账户授权的 API 钱包）' },
      { key: 'privateKey', label: 'API 钱包私钥', secret: true, maxLength: 66, placeholder: '64 位十六进制；不要填交易账户私钥' },
    ],
    help: '在 Aster「API 管理」为交易账户授权一个专用 API 钱包，把交易账户地址、API 钱包地址和它的私钥填在这里。这个账户须与 ASTER 配对、接针、拆单使用的账户及 API 钱包分开，并保持单向持仓、关闭多资产模式。私钥只存在服务器数据目录的 0600 文件里，仅执行进程读取。保存时会向 Aster 核实。',
    saved: '已保存 Aster 账户，API 钱包与账户模式已核实。',
    removeConfirm: '移除后立即删除服务器上的 API 钱包私钥并停用 Aster 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildAster,
  },
  bitget: {
    venue: 'bitget', name: 'Bitget',
    endpoint: '/api/native-spread/bitget-account', removeEndpoint: '/api/native-spread/bitget-account/remove',
    masked: [['userIdMasked', '账户 UID'], ['apiKeyMasked', 'API Key']],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: false, maxLength: 128, placeholder: 'bg_…' },
      { key: 'apiSecret', label: 'Secret Key', secret: true, maxLength: 256, placeholder: '创建 API Key 时显示一次的密钥' },
      { key: 'passphrase', label: '口令（Passphrase）', secret: true, maxLength: 128, placeholder: '创建 API Key 时自己设置的口令' },
    ],
    help: '在 Bitget「API 管理」创建一个只开「合约交易」读写权限、不开提币与划转权限的 API Key，建议绑定服务器出口 IP。账户须是经典合约账户（非统一交易账户），USDT 合约保持单向持仓、全仓。密钥只存在服务器数据目录的 0600 文件里，仅执行进程读取。保存时会向 Bitget 核实。',
    saved: '已保存 Bitget 账户，API 权限与账户模式已核实。',
    removeConfirm: '移除后立即删除服务器上的 Bitget API 密钥并停用 Bitget 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildBitget,
  },
};

export type VenueAccountStatus = 'missing' | 'ready';
export interface VenueAccountView {
  available: boolean;
  configured: boolean;
  status: VenueAccountStatus;
  masked: { label: string; value: string }[];
  savedAt: string | null;
  /** 不阻止保存但需要知道的事（如 Bitget API Key 带提现权限）。 */
  warnings: string[];
  error: string;
  accountSync: 'retrying' | 'failed' | null;
}

export const VENUE_ACCOUNT_STATUS_LABELS: Record<VenueAccountStatus, string> = { missing: '未配置', ready: '已配置' };

// 打码值必须带省略号或星号：服务端若误把完整标识放进视图，页面不显示它。
const MASKED = /^[0-9A-Za-z_.-]{0,12}[…*]+[0-9A-Za-z_.-]{0,12}$/;
const savedTime = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value).toISOString();
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null;
};

/** 服务端视图的形态检查；读不懂就抛错，页面显示读取失败而不是猜一个状态。 */
export function parseVenueAccountView(venue: NativeAccountVenue): (raw: unknown) => VenueAccountView {
  const spec = VENUE_ACCOUNT_SPECS[venue];
  return raw => {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    const status = row?.status;
    if (!row || typeof row.available !== 'boolean' || typeof row.configured !== 'boolean' || (status !== 'missing' && status !== 'ready')) throw new Error(`${spec.name} 账户状态无法识别`);
    if (row.configured !== (status === 'ready')) throw new Error(`${spec.name} 账户状态前后不一致`);
    return {
      available: row.available, configured: row.configured, status,
      masked: spec.masked.flatMap(([key, label]) => {
        const value = row[key];
        return typeof value === 'string' && MASKED.test(value) ? [{ label, value }] : [];
      }),
      savedAt: savedTime(row.savedAt),
      warnings: Array.isArray(row.warnings) ? row.warnings.filter((item): item is string => typeof item === 'string').slice(0, 5).map(item => item.slice(0, 200)) : [],
      error: typeof row.error === 'string' ? row.error.slice(0, 300) : '',
      accountSync: row.accountSync === 'retrying' || row.accountSync === 'failed' ? row.accountSync : null,
    };
  };
}

export function venueAccountSummary(venue: NativeAccountVenue, view: VenueAccountView | null, failed: boolean): string {
  if (!view) return failed ? '账户状态读取失败' : '读取账户状态中…';
  const first = view.masked[0];
  return `${VENUE_ACCOUNT_STATUS_LABELS[view.status]}${first ? ` · ${first.label} ${first.value}` : ''}${view.accountSync ? ' · 执行账户待同步' : ''}`;
}
