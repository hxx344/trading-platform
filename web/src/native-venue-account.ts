import { VENUE_SETTLE_ASSET, type SettleAsset } from '../../src/contracts.ts';

// 原生跨所页面录入的下单账户（Aster / Bitget / Gate / Lighter / Lighter RH / Hyperliquid XYZ）：
// 页面只读到打码标识与状态，私钥与 API 密钥只在保存时从密码框发给服务端一次，不进 React 状态、浏览器存储或网址。
export const NATIVE_ACCOUNT_VENUES = ['aster', 'bitget', 'gate', 'lighter', 'rh-lighter', 'hl-xyz'] as const;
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
    help: '在 Bitget「API 管理」创建一个只开「合约交易」读写权限、不开提币与划转权限的 API Key，建议绑定服务器出口 IP。账户须是经典合约账户（非统一交易账户），USDT 合约保持单向持仓、全仓。密钥只存在服务器数据目录的 0600 文件里，仅执行进程读取。保存时会向 Bitget 核实。',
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
    help: '在 Gate「API 管理」创建 APIv4 密钥，只开「永续合约」读写权限、不开提币权限并建议绑定服务器 IP。须使用经典合约账户（不支持统一账户）且单向持仓；严禁与「CEX 接针」共用同一 Gate 账户或 API Key。密钥只存在服务器 0600 文件，保存时会向 Gate 核实。',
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
    return {
      available: row.available, configured: row.configured, status,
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
  return `${VENUE_ACCOUNT_STATUS_LABELS[view.status]}${first ? ` · ${first.label} ${first.value}` : ''}${view.accountSync ? ' · 执行账户待同步' : ''}`;
}
