import { CEX_VENUES, VENUE_SETTLE_ASSET, type CexVenue, type SettleAsset } from '../../../src/contracts.ts';
import { ApiError } from '../api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';

// 「交易账户」页面录入的下单账户（OKX / Aster / Bitget / Gate / Lighter / Lighter RH / Hyperliquid XYZ）：
// 页面只读到打码标识与状态，私钥与 API 密钥只在保存时从密码框发给服务端一次，不进 React 状态、浏览器存储或网址。
export const NATIVE_ACCOUNT_VENUES = ['okx', 'aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
export type NativeAccountVenue = typeof NATIVE_ACCOUNT_VENUES[number];

export interface VenueAccountField {
  key: string;
  label: string;
  /** 密码框（不回显、不参与自动填充）。 */
  secret: boolean;
  inputMode?: 'text' | 'numeric';
  maxLength: number;
  placeholder: string;
  required?: boolean;
  /** 可选下拉选项（如 OKX 的全仓 / 逐仓保证金模式）。 */
  options?: readonly { value: string; label: string }[];
  defaultValue?: string;
}
export type VenueAccountInput = { ok: true; body: Record<string, string | number> } | { ok: false; field: string; message: string };

export interface VenueAccountSpec {
  venue: NativeAccountVenue;
  name: string;
  settle: SettleAsset;
  endpoint: string;
  removeEndpoint: string;
  /** 服务端视图里的打码字段与页面上的叫法。 */
  masked: readonly (readonly [key: string, label: string])[];
  fields: readonly VenueAccountField[];
  help: string;
  /** 展开表单时显著展示的风险/隔离提醒（如 Lighter / RH 与 DEX 价差独立子账户提示）。 */
  notice?: string;
  saved: string;
  removeConfirm: string;
  /** 保存前的本地检查，只为尽早提示；服务端仍会核对格式并向交易所核实。 */
  build: (values: Readonly<Record<string, string>>) => VenueAccountInput;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY = /^(?:0x)?[0-9a-fA-F]{64}$/;
const LIGHTER_PRIVATE_KEY = /^[0-9a-fA-F]{80}$/;
const LIGHTER_MAX_ACCOUNT_INDEX = 2 ** 48 - 2;
const TOKEN = /^[\x21-\x7e]+$/;
const OKX_PASSPHRASE = /^[\x21-\x7e](?:[\x20-\x7e]{6,126})[\x21-\x7e]$/;

export const OKX_ACCOUNT_MODE_LABELS: Readonly<Record<string, string>> = {
  cross: '全仓（cross）',
  isolated: '逐仓（isolated）',
};

function buildOkx(values: Readonly<Record<string, string>>): VenueAccountInput {
  const apiKey = (values.apiKey ?? '').trim(), apiSecret = (values.apiSecret ?? '').trim(), passphrase = values.passphrase ?? '';
  const accountMode = (values.accountMode ?? 'cross').trim();
  if (!TOKEN.test(apiKey) || apiKey.length > 128) return { ok: false, field: 'apiKey', message: 'API Key 不能为空，且不能含空格或非 ASCII 字符。' };
  if (!TOKEN.test(apiSecret) || apiSecret.length > 256) return { ok: false, field: 'apiSecret', message: 'API Secret 不能为空，且不能含空格或非 ASCII 字符。' };
  if (!OKX_PASSPHRASE.test(passphrase)) return { ok: false, field: 'passphrase', message: 'Passphrase 须为 8–128 位可打印字符，且首尾不能有空格。' };
  if (accountMode !== 'cross' && accountMode !== 'isolated') return { ok: false, field: 'accountMode', message: '保证金模式须为全仓或逐仓。' };
  return { ok: true, body: { apiKey, apiSecret, passphrase, accountMode } };
}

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

function buildGate(values: Readonly<Record<string, string>>): VenueAccountInput {
  const apiKey = (values.apiKey ?? '').trim(), apiSecret = (values.apiSecret ?? '').trim();
  if (!TOKEN.test(apiKey) || apiKey.length > 128) return { ok: false, field: 'apiKey', message: 'API Key 不能为空，且不能含空格或非 ASCII 字符。' };
  if (!TOKEN.test(apiSecret) || apiSecret.length > 256) return { ok: false, field: 'apiSecret', message: 'API Secret 不能为空，且不能含空格或非 ASCII 字符。' };
  return { ok: true, body: { apiKey, apiSecret } };
}

function buildLighter(venue: 'lighter' | 'rh-lighter') {
  return (values: Readonly<Record<string, string>>): VenueAccountInput => {
    const rawAccount = (values.accountIndex ?? '').trim();
    const accountIndex = /^\d{1,16}$/.test(rawAccount) ? Number(rawAccount) : Number.NaN;
    if (!Number.isSafeInteger(accountIndex) || accountIndex < 1 || accountIndex > LIGHTER_MAX_ACCOUNT_INDEX) {
      return { ok: false, field: 'accountIndex', message: `账户编号须为 1 到 ${LIGHTER_MAX_ACCOUNT_INDEX} 之间的正整数。` };
    }
    const rawKeyIdx = (values.apiKeyIndex ?? '').trim();
    const apiKeyIndex = /^\d{1,3}$/.test(rawKeyIdx) ? Number(rawKeyIdx) : Number.NaN;
    if (!Number.isSafeInteger(apiKeyIndex) || apiKeyIndex < 4 || apiKeyIndex > 254 || (venue === 'rh-lighter' && apiKeyIndex === 157)) {
      return {
        ok: false,
        field: 'apiKeyIndex',
        message: venue === 'rh-lighter'
          ? 'API 密钥编号须为 4 到 254 之间的整数（Lighter RH 上 157 为保留编号）。'
          : 'API 密钥编号须为 4 到 254 之间的整数。',
      };
    }
    const privateKey = (values.privateKey ?? '').trim();
    if (!LIGHTER_PRIVATE_KEY.test(privateKey)) {
      return { ok: false, field: 'privateKey', message: 'API 私钥须为 80 位十六进制（不带 0x）。' };
    }
    return { ok: true, body: { accountIndex, apiKeyIndex, privateKey: privateKey.toLowerCase() } };
  };
}

function buildHlXyz(values: Readonly<Record<string, string>>): VenueAccountInput {
  const address = (values.address ?? '').trim();
  const master = (values.master ?? '').trim();
  const privateKey = (values.privateKey ?? '').trim();
  if (!ADDRESS.test(address)) return { ok: false, field: 'address', message: '交易账户地址须为 0x 开头的 40 位十六进制地址。' };
  if (master && !ADDRESS.test(master)) return { ok: false, field: 'master', message: '所属主账户地址须为 0x 开头的 40 位十六进制地址（主账户直接下单时留空）。' };
  if (master && master.toLowerCase() === address.toLowerCase()) return { ok: false, field: 'master', message: '子账户地址不能与所属主账户地址相同；主账户直接下单时请将所属主账户留空。' };
  if (ADDRESS.test(privateKey)) return { ok: false, field: 'privateKey', message: '这里要填 API 钱包私钥（64 位十六进制），不是地址。' };
  if (!PRIVATE_KEY.test(privateKey)) return { ok: false, field: 'privateKey', message: 'API 钱包私钥须为 64 位十六进制。' };
  return { ok: true, body: master ? { address, master, privateKey } : { address, privateKey } };
}

export const VENUE_ACCOUNT_SPECS: Record<NativeAccountVenue, VenueAccountSpec> = {
  okx: {
    venue: 'okx', name: 'OKX', settle: VENUE_SETTLE_ASSET.okx,
    endpoint: '/api/native-spread/okx-account', removeEndpoint: '/api/native-spread/okx-account/remove',
    masked: [['userIdMasked', '账户 UID'], ['apiKeyMasked', 'API Key']],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: false, maxLength: 128, placeholder: 'OKX API v5 Key' },
      { key: 'apiSecret', label: 'API Secret', secret: true, maxLength: 256, placeholder: '创建 API Key 时显示一次的密钥' },
      { key: 'passphrase', label: '口令（Passphrase）', secret: true, maxLength: 128, placeholder: '8–128 位创建 API 时设置的口令' },
      {
        key: 'accountMode', label: '保证金模式', secret: false, maxLength: 16, placeholder: '',
        options: [
          { value: 'cross', label: '全仓（cross）' },
          { value: 'isolated', label: '逐仓（isolated）' },
        ],
        defaultValue: 'cross',
      },
    ],
    help: '在 OKX「API 管理」创建主网 API v5 密钥，仅开启「读取」与「交易」权限（关闭提现），并绑定本机出口 IP。账户须为合约模式或跨币种保证金模式（acctLv 2/3）。若服务器已通过工作台导入原油 OKX 账户，将自动保持只读托管以防冲突。密钥只存在服务器数据目录的 0600 文件里，保存时会向 OKX 核实。',
    saved: '已保存 OKX 账户，API 权限、IP 白名单与账户模式已核实。',
    removeConfirm: '移除后立即删除服务器上的 OKX API 密钥并停用原生跨所 OKX 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildOkx,
  },
  aster: {
    venue: 'aster', name: 'Aster', settle: VENUE_SETTLE_ASSET.aster,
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
    venue: 'bitget', name: 'Bitget', settle: VENUE_SETTLE_ASSET.bitget,
    endpoint: '/api/native-spread/bitget-account', removeEndpoint: '/api/native-spread/bitget-account/remove',
    masked: [['userIdMasked', '账户 UID'], ['apiKeyMasked', 'API Key']],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: false, maxLength: 128, placeholder: 'bg_…' },
      { key: 'apiSecret', label: 'Secret Key', secret: true, maxLength: 256, placeholder: '创建 API Key 时显示一次的密钥' },
      { key: 'passphrase', label: '口令（Passphrase）', secret: true, maxLength: 128, placeholder: '创建 API Key 时自己设置的口令' },
    ],
    help: '保存时自动识别 Bitget 经典账户或统一账户（UTA）。统一账户请开启「统一账户交易」读写和「统一账户管理」权限，经典账户请开启合约订单读写和持仓读取权限。请绑定服务器出口 IP，关闭提币和划转权限，USDT 合约保持单向持仓、全仓。密钥仅保存在服务器 0600 文件中。',
    saved: '已保存 Bitget 账户，API 权限与账户模式已核实。',
    removeConfirm: '移除后立即删除服务器上的 Bitget API 密钥并停用 Bitget 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildBitget,
  },
  gate: {
    venue: 'gate', name: 'Gate', settle: VENUE_SETTLE_ASSET.gate,
    endpoint: '/api/native-spread/gate-account', removeEndpoint: '/api/native-spread/gate-account/remove',
    masked: [['userIdMasked', '账户 UID'], ['apiKeyMasked', 'API Key']],
    fields: [
      { key: 'apiKey', label: 'API Key', secret: false, maxLength: 128, placeholder: 'Gate APIv4 Key' },
      { key: 'apiSecret', label: 'API Secret', secret: true, maxLength: 256, placeholder: '创建 APIv4 Key 时显示的密钥' },
    ],
    help: '在 Gate「API 管理」创建 APIv4 密钥，只开「永续合约」读写权限、不开提币权限并建议绑定服务器 IP。须使用经典合约账户（不支持统一账户）且单向持仓。密钥只存在服务器 0600 文件，保存时会向 Gate 核实。',
    saved: '已保存 Gate 账户，API 权限、经典账户与单向持仓模式已核实。',
    removeConfirm: '移除后立即删除服务器上的 Gate API 密钥并停用 Gate 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildGate,
  },
  lighter: {
    venue: 'lighter', name: 'Lighter', settle: VENUE_SETTLE_ASSET.lighter,
    endpoint: '/api/native-spread/lighter-account', removeEndpoint: '/api/native-spread/lighter-account/remove',
    masked: [['accountIndexMasked', '账户编号']],
    fields: [
      { key: 'accountIndex', label: '账户编号（Account Index）', secret: false, inputMode: 'numeric', maxLength: 16, placeholder: '正整数，例如 12345' },
      { key: 'apiKeyIndex', label: 'API 密钥编号（API Key Index）', secret: false, inputMode: 'numeric', maxLength: 3, placeholder: '4–254 之间的整数' },
      { key: 'privateKey', label: 'API 私钥（80 位十六进制）', secret: true, maxLength: 80, placeholder: '80 位十六进制（不带 0x）' },
    ],
    notice: '重要提醒：若本机同时运行「DEX 价差」服务，请务必为原生跨所单独创建 Lighter 主网子账户与专用 API 密钥编号，切勿与 DEX 价差共用同一账户或密钥编号，以免 nonce 冲突与仓位互相覆盖。',
    help: 'Lighter 主网以 USDC 结算，仅支持 IOC 滑点保护市价单（不可撤单）。私钥仅存在服务器 0600 文件中，由本地 WASM 签名器在执行进程内签名。保存时会向 Lighter 核实账户、密钥注册与鉴权。',
    saved: '已保存 Lighter 账户，账户、密钥编号与鉴权已核实。',
    removeConfirm: '移除后立即删除服务器上的 Lighter API 私钥并停用 Lighter 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildLighter('lighter'),
  },
  'rh-lighter': {
    venue: 'rh-lighter', name: 'Lighter RH', settle: VENUE_SETTLE_ASSET['rh-lighter'],
    endpoint: '/api/native-spread/rh-lighter-account', removeEndpoint: '/api/native-spread/rh-lighter-account/remove',
    masked: [['accountIndexMasked', '账户编号']],
    fields: [
      { key: 'accountIndex', label: '账户编号（Account Index）', secret: false, inputMode: 'numeric', maxLength: 16, placeholder: '正整数，例如 12345' },
      { key: 'apiKeyIndex', label: 'API 密钥编号（API Key Index）', secret: false, inputMode: 'numeric', maxLength: 3, placeholder: '4–254（157 保留不可用）' },
      { key: 'privateKey', label: 'API 私钥（80 位十六进制）', secret: true, maxLength: 80, placeholder: '80 位十六进制（不带 0x）' },
    ],
    notice: '重要提醒：Lighter RH 以 USDG 结算。若本机同时运行「DEX 价差」服务，请务必使用独立的 Lighter RH 子账户与专用 API 密钥编号（4–254，157 保留），切勿共用同一账户以免 nonce 与持仓冲突。',
    help: 'Lighter RH（Robinhood Chain）以 USDG 结算，仅支持 IOC 滑点保护市价单（不可撤单）。私钥仅存在服务器 0600 文件中，由本地 WASM 签名器在执行进程内签名。保存时会向 Lighter RH 核实账户、密钥注册与鉴权。',
    saved: '已保存 Lighter RH 账户，账户、密钥编号与鉴权已核实。',
    removeConfirm: '移除后立即删除服务器上的 Lighter RH API 私钥并停用 Lighter RH 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildLighter('rh-lighter'),
  },
  'hl-xyz': {
    venue: 'hl-xyz', name: 'Hyperliquid XYZ', settle: VENUE_SETTLE_ASSET['hl-xyz'],
    endpoint: '/api/native-spread/hl-xyz-account', removeEndpoint: '/api/native-spread/hl-xyz-account/remove',
    masked: [['addressMasked', '交易账户'], ['masterMasked', '所属主账户'], ['agentMasked', 'API 钱包']],
    fields: [
      { key: 'address', label: '交易账户地址', secret: false, maxLength: 42, placeholder: '0x…（独立的 Hyperliquid 子账户或主账户）' },
      { key: 'master', label: '所属主账户地址（子账户时必填）', secret: false, maxLength: 42, placeholder: '0x…（主账户直接下单时留空）', required: false },
      { key: 'privateKey', label: 'API 钱包私钥', secret: true, maxLength: 66, placeholder: '64 位十六进制；须与 Hyperliquid 主盘及除息套利分开' },
    ],
    notice: '重要提醒：Hyperliquid XYZ 专用于 trade.xyz HIP-3 股票/ETF 永续（xyz: 盘，USDC 结算），必须使用与「Hyperliquid」主盘场所及「除息套利」不同的子账户与专用 API 钱包。',
    help: '在 Hyperliquid 授权一个专用 API 钱包给独立子账户或主账户，将交易账户地址、可选所属主账户地址与 API 钱包私钥填在这里。私钥只存在服务器 0600 文件中，仅执行进程读取。保存时会核实授权归属与有效期。',
    saved: '已保存 Hyperliquid XYZ 账户，API 钱包授权与有效期已核实。',
    removeConfirm: '移除后立即删除服务器上的 Hyperliquid XYZ 私钥并停用 Hyperliquid XYZ 场所；账户有未结束任务时会被拒绝，须先完成核对。确认移除？',
    build: buildHlXyz,
  },
};

export type VenueAccountStatus = 'missing' | 'ready' | 'expired';
export interface VenueAccountView {
  available: boolean;
  configured: boolean;
  status: VenueAccountStatus;
  /** 由 config.json 的 oil 静态托管（如工作台导入的 OKX 账户），页面只读展示。 */
  managed: boolean;
  oilDisabled: boolean;
  accountMode: string | null;
  masked: { label: string; value: string }[];
  savedAt: string | null;
  /** 可选：API 钱包授权到期时间（如 Hyperliquid XYZ）。 */
  validUntil: string | null;
  /** 可选：本地签名器异常说明（如 Lighter / Lighter RH 缺少 WASM 签名器）。 */
  signerProblem: string | null;
  /** 不阻止保存但需要知道的事（如 Bitget API Key 带提现权限）。 */
  warnings: string[];
  error: string;
  accountSync: 'retrying' | 'failed' | null;
}

export const VENUE_ACCOUNT_STATUS_LABELS: Record<VenueAccountStatus, string> = { missing: '未配置', ready: '已配置', expired: '授权已过期' };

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
    if (!row || typeof row.available !== 'boolean' || typeof row.configured !== 'boolean' || (status !== 'missing' && status !== 'ready' && status !== 'expired')) throw new Error(`${spec.name} 账户状态无法识别`);
    if (row.configured !== (status !== 'missing')) throw new Error(`${spec.name} 账户状态前后不一致`);
    const masked = spec.masked.flatMap(([key, label]) => {
      const value = row[key];
      return typeof value === 'string' && MASKED.test(value) ? [{ label, value }] : [];
    });
    if ((venue === 'lighter' || venue === 'rh-lighter') && typeof row.apiKeyIndex === 'number' && Number.isSafeInteger(row.apiKeyIndex) && row.apiKeyIndex >= 4 && row.apiKeyIndex <= 254) {
      masked.push({ label: '密钥编号', value: `#${row.apiKeyIndex}` });
    }
    const accountMode = typeof row.accountMode === 'string' && row.accountMode.trim() ? row.accountMode.trim().slice(0, 32) : null;
    if (venue === 'bitget' && row.configured && (accountMode === 'classic' || accountMode === 'uta')) {
      masked.push({ label: '账户类型', value: accountMode === 'uta' ? '统一账户（UTA）' : '经典账户' });
    }
    if (venue === 'okx' && accountMode) {
      masked.push({ label: '保证金模式', value: OKX_ACCOUNT_MODE_LABELS[accountMode] ?? accountMode });
    }
    return {
      available: row.available, configured: row.configured, status,
      managed: row.managed === true,
      oilDisabled: row.oilDisabled === true,
      accountMode,
      masked,
      savedAt: savedTime(row.savedAt ?? row.updatedAt),
      validUntil: savedTime(row.validUntil),
      signerProblem: typeof row.signerProblem === 'string' && row.signerProblem.trim() ? row.signerProblem.trim().slice(0, 240) : null,
      warnings: Array.isArray(row.warnings) ? row.warnings.filter((item): item is string => typeof item === 'string').slice(0, 5).map(item => item.slice(0, 200)) : [],
      error: typeof row.error === 'string' ? row.error.slice(0, 300) : '',
      accountSync: row.accountSync === 'retrying' || row.accountSync === 'failed' ? row.accountSync : null,
    };
  };
}

export function venueAccountSummary(venue: NativeAccountVenue, view: VenueAccountView | null, failed: boolean): string {
  if (!view) return failed ? '账户状态读取失败' : '读取账户状态中…';
  const first = view.masked[0];
  const mode = venue === 'okx' && view.accountMode ? (OKX_ACCOUNT_MODE_LABELS[view.accountMode] ?? view.accountMode) : null;
  const details = [first ? `${first.label} ${first.value}` : null, mode ? `模式 ${mode}` : null].filter(Boolean).join(' · ');
  if (view.managed) {
    const stateLabel = view.oilDisabled ? '工作台导入托管（原油模块已关闭）' : '已由执行配置托管（工作台导入）';
    return `${stateLabel}${details ? ` · ${details}` : ''}`;
  }
  return `${VENUE_ACCOUNT_STATUS_LABELS[view.status]}${details ? ` · ${details}` : ''}${view.accountSync ? ' · 执行账户待同步' : ''}`;
}

export interface CexManagedAccount {
  venue: CexVenue;
  managedByOil: boolean;
  oilDisabled: boolean;
  active: boolean;
  accountIdMasked: string | null;
  accountMode: string | null;
}

export type CexAccountsView = Record<CexVenue, CexManagedAccount>;

export const CEX_ACCOUNT_MODE_LABELS: Readonly<Record<string, string>> = {
  standard: '普通单币',
  'portfolio-margin': '组合保证金',
  unified: '统一账户',
  cross: '全仓',
  isolated: '逐仓',
};

export function parseCexAccountsView(raw: unknown): CexAccountsView {
  const root = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!root) throw new Error('主 CEX 执行账户托管状态无法识别');
  const out = {} as CexAccountsView;
  for (const venue of CEX_VENUES) {
    const row = root[venue] && typeof root[venue] === 'object' && !Array.isArray(root[venue]) ? root[venue] as Record<string, unknown> : null;
    if (!row || typeof row.managedByOil !== 'boolean' || typeof row.oilDisabled !== 'boolean' || typeof row.active !== 'boolean') {
      throw new Error(`主 CEX 账户 ${venue} 状态无法识别`);
    }
    const id = typeof row.accountIdMasked === 'string' && MASKED.test(row.accountIdMasked) ? row.accountIdMasked : null;
    const mode = typeof row.accountMode === 'string' && row.accountMode.trim() ? row.accountMode.trim().slice(0, 32) : null;
    out[venue] = { venue, managedByOil: row.managedByOil, oilDisabled: row.oilDisabled, active: row.active, accountIdMasked: id, accountMode: mode };
  }
  return out;
}

/** 仅非 408 的 4xx 且带错误码才属于明确拒收；5xx / 408 / 无错误码按结果未确认处理（L204）。 */
export function isDefinitiveAccountRejection(status: number, code: string | undefined): boolean {
  return Boolean(code) && status >= 400 && status < 500 && status !== 408;
}

/** 统一分类原生跨所账户写操作失败：401 过期、Step-Up 取消/不可用与明确 4xx 拒收不置 needsReload 自锁（#85 P1-2 / P1-4）。 */
export function classifyNativeAccountWriteFailure(
  reason: unknown,
): { expired: true } | { expired: false; message: string; needsReload: boolean } {
  if (reason instanceof ApiError && reason.status === 401) return { expired: true };
  if (reason instanceof StepUpCancelledError || reason instanceof StepUpUnavailableError) {
    return { expired: false, message: reason.message, needsReload: false };
  }
  if (reason instanceof ApiError && isDefinitiveAccountRejection(reason.status, reason.code)) {
    const raw = reason.message.trim();
    const message = raw && raw !== reason.code
      ? raw
      : reason.code === 'account_busy'
        ? '该账户仍有未结束任务、ADL 同步减仓或人工接管待核原单，请先完成核对后再更换或移除账户。'
        : '操作失败，请稍后重试。';
    return { expired: false, message, needsReload: false };
  }
  return { expired: false, message: '操作结果未确认，请刷新状态后再重试。', needsReload: true };
}

export type NativeAccountBusy = 'loading' | 'saving' | 'removing' | null;

const BUSY_REASON: Record<Exclude<NativeAccountBusy, null>, string> = {
  loading: '正在读取账户状态，请稍候',
  saving: '正在核实并保存账户，请稍候',
  removing: '正在移除账户，请稍候',
};

/** 动态生成原生跨所账户「核实并保存」禁用态阻断原因（P2-15）。 */
export function nativeAccountSaveDisabledReason({
  busy,
  view,
  managed,
  needsReload,
  filled,
  missingLabels,
}: {
  busy: NativeAccountBusy;
  view: { available: boolean } | null;
  managed: boolean;
  needsReload: boolean;
  filled: boolean;
  missingLabels?: readonly string[];
}): string | undefined {
  if (busy !== null) return BUSY_REASON[busy];
  if (managed) return '当前账户由执行账户配置托管，无需在此保存';
  if (needsReload) return '上次操作结果未确认或读取失败，请先点击“刷新状态”';
  if (!view) return '尚未读取账户状态，请先点击“刷新状态”';
  if (!view.available) return '当前环境无法配置该交易所账户';
  if (!filled) {
    return missingLabels && missingLabels.length > 0
      ? `请先填写必填项：${missingLabels.join('、')}`
      : '请先完整填写所有必填凭据';
  }
  return undefined;
}

export function nativeAccountReloadDisabledReason(busy: NativeAccountBusy): string | undefined {
  return busy !== null ? BUSY_REASON[busy] : undefined;
}

export function nativeAccountRemoveDisabledReason({
  busy,
  needsReload,
}: {
  busy: NativeAccountBusy;
  needsReload: boolean;
}): string | undefined {
  if (busy !== null) return BUSY_REASON[busy];
  if (needsReload) return '上次操作结果未确认，请先点击“刷新状态”核对后再移除';
  return undefined;
}
