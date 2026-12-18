// The service's two operator files. config.json chooses the listen address and port, the request budget and the modules;
// secrets.json holds each account's wallet triple and the Feishu robot. Both are read through the same owner-and-mode
// check as the live canary files, and no message built here carries a key or a webhook.
import { parseListenConfig, urlHost } from './listen-config.ts';
export { DEFAULT_PORT, parseListenHost, urlHost } from './listen-config.ts';
import { isAbsolute } from 'node:path';
import { ContractError, VENUES, exactKeys, exactSecretKeys, integer } from '../contracts.ts';
import { IP_CEILING, parseAsterCredentials, type AsterCredentials } from '../aster/client.ts';
import { parsePrivateJson, readPrivateFile } from '../live/setup.ts';
import type { Venue } from '../contracts.ts';
import type { LiveCredentials } from '../live/values.ts';
import { parseOilConfig, parseOilSecrets, type OilConfig } from './oil-config.ts';
import { parseMonitorConfig, type MonitorConfig } from './monitor-config.ts';
import { parseAssetConfig, type AssetConfig } from './asset-config.ts';
import { parseOptionsConfig, parseOptionsSecrets, type OptionsConfig } from './options-config.ts';
import { parseCexWickConfig, parseCexWickSecrets, type CexWickServiceConfig } from './cex-wick-config.ts';
import { assertDedicatedWallet, parseMevConfig, parseMevSecrets, type MevSecrets, type MevServiceConfig } from './mev-config.ts';
import { parseWatchConfig, parseWatchSecret, type WatchConfig, type WatchSecret } from './watch.ts';
import {
  DISABLED_DEFAULT_MODULES,
  DISABLED_MODULE_KEYS,
  MODULE_FLAGS,
  MODULE_KEYS,
  PARKABLE_MODULES,
  type DisabledDefaultModule,
  type DisabledModuleKey,
  type ParkableModule,
} from './module-config.ts';

export {
  DISABLED_DEFAULT_MODULE_KEYS,
  DISABLED_MODULE_KEYS,
  MODULE_KEYS,
  PARKABLE_MODULES,
  type DisabledDefaultModule,
  type DisabledModuleKey,
  type ParkableModule,
} from './module-config.ts';

const ACCOUNT_NAME = /^[0-9A-Za-z_-]{1,64}$/;
export const FEISHU_HOOK = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[0-9A-Za-z_-]{8,128}$/;
export const FEISHU_SECRET_RE = /^[!-~]{1,128}$/;
/** The main process's shared Aster client limit when config.json has no budget (docs/pair-removal.md 第 5 节第 3 步). */
export const DEFAULT_ASTER_LIMIT_PER_MINUTE = 1_200;
export interface ServiceConfig {
  port: number;
  /** One more address listened on besides 127.0.0.1 (say the server's Tailscale IP); null for loopback only. */
  host: string | null;
  /**
   * The main process's shared Aster client (native-spread / asset / crash cleanup); all normal priority.
   * Legacy `pairs`, `budget.adlReserve`, `asterWick` and `ondo` in config.json stay silently ignored for upgrade safety.
   */
  budget: { limitPerMinute: number };
  secretsFile: string;
  /** The oil module's Binance/Bybit/OKX execution accounts and caps; absent means the service runs as before (oil-config.ts). */
  oil?: OilConfig;
  /** The read-only market monitors (monitor-config.ts); absent means no monitor page. */
  monitor?: MonitorConfig;
  /** The read-only asset ledger (asset-config.ts); absent means no asset page and no /api/asset reads. */
  asset?: AssetConfig;
  /** The options module's Bybit account and limits; absent means no options module (options-config.ts). */
  options?: OptionsConfig;
  /** Optional CEX 接针（Gate + Bitget -> Binance，docs/cex-wick.md）；没有仍可在页面动态配置。 */
  cexWick?: CexWickServiceConfig;
  /** MEV 套利（以太坊主网同链 DEX 原子套利，支持本地托管与远端节点 Worker，docs/mev.md）；没有就不开。 */
  mev?: MevServiceConfig;
  /** The scheduled summary card (summary.ts); absent: every 60 minutes. 0 turns it off. */
  summary?: { intervalMinutes: number };
  /** Where the heartbeat for the second server's main-watch goes (watch.ts); absent: none is pushed. */
  watch?: WatchConfig;
  /** EQN 快讯与异动行情（docs/news.md）；不写为开启，`"news": false` 关闭。 */
  news?: boolean;
  /** Var 标的筛选（docs/var-screener.md）；不写为开启，`"varScreener": false` 关闭。 */
  varScreener?: boolean;
  /** 独立 CrossEx 模块开关。旧 crossex 配置仍拒绝载入。 */
  crossExKoru?: boolean;
  /** Var 与 Lighter（RH、主网）价差采集与模拟盘（docs/varlighter.md）；不写为开启，`"varLighter": false` 关闭，`"varLighter": "external"` 由外部实盘原型接管并保持平台 DEX 待机。 */
  varLighter?: boolean | 'external';
  /**
   * Modules switched off from the settings page. Their blocks above are still parsed and their keys still checked, so
   * switching one on again cannot fail on a stale block; the service runs on `activeConfig`, which leaves them out.
   */
  disabledModules?: DisabledModuleKey[];
  /**
   * Runtime-resolved default-on modules disabled via `disabledModules` (populated by `activeConfig`, never read as a
   * top-level config.json key).
   */
  disabledDefaults?: DisabledDefaultModule[];
}
export interface FeishuSecret { webhook: string; secret: string | null }
export interface ServiceSecrets {
  accounts: Map<string, AsterCredentials>; feishu: FeishuSecret | null;
  /** The robot for the scheduled summary (the workbench's 定时 channel); without one the summary goes to `feishu`. */
  feishuScheduled?: FeishuSecret | null;
  /** The robot for the market monitor's threshold alerts (the workbench's 统一飞书告警 robot); without one they go to `feishu`. */
  feishuMonitor?: FeishuSecret | null;
  /** Keys of the oil accounts' venues; only with oil configured. */ exchanges?: Map<Venue, LiveCredentials>;
  /** The options module's Bybit key; only with options configured. */ bybitOptions?: LiveCredentials;
  /** CEX 接针独立 Gate/Bitget/Binance 密钥（仅对应 leg 在 config.json cexWick 选择 dedicated 时必填）。 */
  cexWickGate?: { apiKey: string; apiSecret: string };
  cexWickBitget?: { apiKey: string; apiSecret: string; passphrase: string };
  cexWickBinance?: LiveCredentials;
  /** MEV 套利的节点密钥（本地模式为 rpcUrl/privateKey，远端模式为 controlToken）；config.json 配了 mev 时必须有。 */ mev?: MevSecrets;
  /** The heartbeat's shared token; needed with config.json `watch`. */ watch?: WatchSecret;
}

const CONFIG_SUMMARY_MODULES = [
  ['oil', '原油'],
  ['options', '期权'],
  ['monitor', '行情监控'],
  ['asset', '资产账本'],
  ['cexWick', 'CEX 接针'],
  ['mev', 'MEV'],
  ['watch', '巡检心跳'],
] as const;

/** Compact single-line summary for `--check-config` (stays well under update-helper's 300-char line cap). */
export function formatConfigSummary(
  config: ServiceConfig,
  info: { accountCount: number; feishu: boolean; password: boolean; assetCount: number },
): string {
  const disabled = new Set<string>(config.disabledModules ?? []);
  const enabled: string[] = [];
  const off: string[] = [];
  for (const [key, label] of CONFIG_SUMMARY_MODULES) {
    if (config[key] === undefined) continue;
    (disabled.has(key) ? off : enabled).push(label);
  }
  for (const mod of DISABLED_DEFAULT_MODULES) {
    if (disabled.has(mod.id)) off.push(mod.shortLabel);
  }
  const dex = config.varLighter === 'external' ? '，DEX 待机' : config.varLighter === false ? '，DEX 已关闭' : '';
  return `配置有效：${info.accountCount} 个账户，端口 ${config.port}，飞书${info.feishu ? '已配置' : '未配置'}，监听 127.0.0.1${config.host ? ` 与 ${urlHost(config.host)}` : ''}，登录密码${info.password ? '已设置' : '未设置'}，页面 ${info.assetCount} 个文件${enabled.length ? `，模块：${enabled.join('、')}` : ''}${dex}${off.length ? `，已关闭：${off.join('、')}` : ''}`;
}

const fail = (name: string, error: unknown): Error => new Error(`${name}无效：${error instanceof ContractError || error instanceof Error ? error.message : '格式错误'}`);

export function parseServiceConfig(raw: unknown): ServiceConfig {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'crossex') && (raw as Record<string, unknown>).crossex !== undefined) {
    throw new Error('旧版 CrossEx 模块已移除，不支持 config.json 中的 crossex 字段，请先从 config.json 删除该字段后再启动');
  }
  // The retired pairs (docs/pair-removal.md) and the legacy `ondo` block stay tolerated and ignored, so existing servers
  // upgrade without failing boot; no module at all is a valid start too (the page is up, modules come in from the import).
  const modules = raw !== null && typeof raw === 'object' ? MODULE_KEYS.filter(key => Object.hasOwn(raw, key)) : [];
  const value = exactKeys(raw, ['secretsFile'], ['port', 'host', 'budget', 'summary', 'watch', ...MODULE_FLAGS.map(module => module.key), 'disabledModules', 'ondo', 'pairs', 'asterWick', ...modules]);
  const disabledModules = parseDisabledModules(value.disabledModules, modules);
  const oil = modules.includes('oil') ? parseOilConfig(value.oil) : undefined;
  const options = modules.includes('options') ? parseOptionsConfig(value.options) : undefined;
  const monitor = modules.includes('monitor') ? parseMonitorConfig(value.monitor) : undefined;
  const asset = modules.includes('asset') ? parseAssetConfig(value.asset) : undefined;
  const cexWick = modules.includes('cexWick') ? parseCexWickConfig(value.cexWick) : undefined;
  const mev = modules.includes('mev') ? parseMevConfig(value.mev) : undefined;
  if (typeof value.secretsFile !== 'string' || !isAbsolute(value.secretsFile)) throw new Error('secretsFile 必须是绝对路径');
  const { port, host } = parseListenConfig(value);
  const budgetRaw = exactKeys(value.budget ?? {}, [], ['limitPerMinute', 'adlReserve']);
  if (cexWick) {
    if (cexWick.binanceSource === 'oil') {
      if (!(oil && oil.accounts.some(a => a.venue === 'binance'))) {
        throw new Error('cexWick.binanceSource 为 oil，但 config.json 未配置包含 Binance 的 oil.accounts');
      }
      if (disabledModules.includes('oil')) {
        throw new Error('CEX 接针（config.json）正在复用 oil 的 Binance 账户，不能停用 oil；请先移除 cexWick 或改为独立 Binance 账户');
      }
    } else if (cexWick.binanceAccount && oil && oil.accounts.some(a => a.venue === 'binance' && a.accountId === cexWick.binanceAccount!.accountId)) {
      throw new Error(`cexWick.binanceSource 为 dedicated 时，binanceAccount.accountId（${cexWick.binanceAccount.accountId}）不能与 oil.accounts 的 Binance 账户相同；如需共用请将 binanceSource 设为 oil`);
    }
  }
  const limitPerMinute = budgetRaw.limitPerMinute === undefined ? DEFAULT_ASTER_LIMIT_PER_MINUTE : integer(budgetRaw.limitPerMinute, 100, IP_CEILING, '每分钟请求权重上限');
  const summary = value.summary === undefined ? undefined : { intervalMinutes: integer(exactKeys(value.summary, ['intervalMinutes'], []).intervalMinutes, 0, 1_440, '定时摘要间隔（分钟，0 为关闭）') };
  const watch = value.watch === undefined ? undefined : parseWatchConfig(value.watch);
  const flags: Partial<Pick<ServiceConfig, typeof MODULE_FLAGS[number]['key']>> = {};
  for (const { key, description } of MODULE_FLAGS) {
    const setting = value[key];
    if (key === 'varLighter') {
      if (setting !== undefined && typeof setting !== 'boolean' && setting !== 'external') {
        throw new Error(`${key} 须为 true、false 或 "external"（${description}，不写为开启）`);
      }
      if (setting === false || setting === 'external') flags.varLighter = setting;
      continue;
    }
    if (setting !== undefined && typeof setting !== 'boolean') throw new Error(`${key} 须为 true 或 false（${description}，不写为开启）`);
    if (setting === false) flags[key] = false;
  }
  return { port, host, budget: { limitPerMinute }, secretsFile: value.secretsFile, ...(oil ? { oil } : {}), ...(options ? { options } : {}), ...(monitor ? { monitor } : {}), ...(asset ? { asset } : {}), ...(summary ? { summary } : {}), ...(cexWick ? { cexWick } : {}), ...(mev ? { mev } : {}), ...(watch ? { watch } : {}), ...flags, ...(disabledModules.length ? { disabledModules } : {}) };
}

export type DexRuntimeMode = 'on' | 'off' | 'external';

/** Resolves whether DEX runs locally (`on`), is disabled (`off`), or stands by for an external prototype (`external`). */
export function resolveDexRuntimeMode(
  config: Pick<ServiceConfig, 'varLighter'>,
  externalEnv = process.env.TP_DEX_EXTERNAL === '1',
): DexRuntimeMode {
  if (config.varLighter === false) return 'off';
  if (config.varLighter === 'external' || externalEnv) return 'external';
  return 'on';
}

function parseDisabledModules(raw: unknown, configured: readonly string[]): DisabledModuleKey[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((item): item is DisabledModuleKey | 'ondo' | 'asterWick' | 'aster-wick' => item === 'ondo' || item === 'asterWick' || item === 'aster-wick' || (DISABLED_MODULE_KEYS as readonly unknown[]).includes(item))) {
    const hints: string[] = [];
    if (Array.isArray(raw) && raw.includes('crossex')) hints.push('旧版 CrossEx 模块已移除，请先从 config.json 的 disabledModules 中删除 crossex 后再启动');
    throw new Error(`disabledModules 须为列表，只能包含 ${DISABLED_MODULE_KEYS.join('、')}${hints.length ? `（${hints.join('；')}）` : ''}`);
  }
  if (new Set(raw).size !== raw.length) throw new Error('disabledModules 有重复项');
  const active = raw.filter((item): item is DisabledModuleKey => item !== 'ondo' && item !== 'asterWick' && item !== 'aster-wick');
  const missing = active.find(key => (PARKABLE_MODULES as readonly string[]).includes(key) && !configured.includes(key));
  if (missing !== undefined) throw new Error(`disabledModules 里的 ${missing} 没有对应的配置块`);
  return active;
}

/** Whether a default-on toggleable module is switched off in either raw or active ServiceConfig. */
export function isDefaultModuleDisabled(
  config: Pick<ServiceConfig, 'disabledModules' | 'disabledDefaults'>,
  key: DisabledDefaultModule,
): boolean {
  return Boolean(config.disabledDefaults?.includes(key) || config.disabledModules?.includes(key));
}

/** The config the service starts on: the modules switched off are left out, as if their blocks were not there. */
export function activeConfig(config: ServiceConfig): ServiceConfig {
  const { disabledModules, disabledDefaults: previousDefaults, ...active } = config;
  const offDefaults = new Set<DisabledDefaultModule>(previousDefaults ?? []);
  for (const key of disabledModules ?? []) {
    if ((PARKABLE_MODULES as readonly string[]).includes(key)) {
      delete active[key as ParkableModule];
    } else {
      offDefaults.add(key as DisabledDefaultModule);
    }
  }
  return offDefaults.size ? { ...active, disabledDefaults: [...offDefaults] } : active;
}

export function parseServiceSecrets(
  raw: unknown,
  needed: readonly string[],
  oilVenues: readonly Venue[] = [],
  options = false,
  cexWickRequired: { gate: boolean; bitget: boolean; binance: boolean } | boolean = false,
): ServiceSecrets {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'gate') && (raw as Record<string, unknown>).gate !== undefined) {
    throw new Error('旧版 CrossEx 模块已移除，不支持密钥文件中的 gate 字段，请先从 secrets.json 删除该字段后再启动');
  }
  const req = typeof cexWickRequired === 'boolean'
    ? { gate: false, bitget: false, binance: cexWickRequired }
    : cexWickRequired;
  // Legacy `ondo` & `asterWickBinance` secrets stay tolerated and ignored so existing servers upgrade without failing boot.
  const value = exactSecretKeys(
    raw,
    ['accounts'],
    [
      'feishu', 'feishuScheduled', 'feishuMonitor', 'watch', 'mev',
      'asterWickBinance', 'ondo',
      'cexWickGate', 'cexWickBitget', 'cexWickBinance',
      ...(oilVenues.length ? VENUES : []),
      ...(options ? ['bybitOptions'] : []),
    ],
  );
  if (value.accounts === null || typeof value.accounts !== 'object' || Array.isArray(value.accounts)) throw new Error('accounts 须为 { 账户名: { user, signer, privateKey } }');
  const accounts = new Map<string, AsterCredentials>();
  for (const [name, item] of Object.entries(value.accounts as Record<string, unknown>)) {
    if (!ACCOUNT_NAME.test(name)) throw new Error('账户名须为字母、数字、_ 或 -');
    accounts.set(name, parseAsterCredentials(item, needed.includes(name) ? `账户 ${name}` : '密钥文件中的账户'));
  }
  for (const name of needed) if (!accounts.has(name)) throw new Error(`缺少账户 ${name} 的密钥`);
  const users = [...accounts.values()].map(item => item.user);
  if (new Set(users).size !== users.length) throw new Error('两个账户名指向同一个钱包地址');
  const feishu = parseFeishu(value.feishu, 'feishu');
  const feishuScheduled = parseFeishu(value.feishuScheduled, 'feishuScheduled');
  const feishuMonitor = parseFeishu(value.feishuMonitor, 'feishuMonitor');
  const watch = value.watch === undefined ? undefined : parseWatchSecret(value.watch);
  // `mev` 不随配置开关：从工作台导入等只带部分模块标志的调用方读到已有的 mev 密钥时不应报「不支持的字段」。
  const mev = parseMevSecrets(value);
  const cexWick = parseCexWickSecrets(value, req);
  return {
    accounts,
    feishu,
    ...(watch ? { watch } : {}),
    ...(feishuScheduled ? { feishuScheduled } : {}),
    ...(feishuMonitor ? { feishuMonitor } : {}),
    ...(oilVenues.length ? { exchanges: parseOilSecrets(value, oilVenues) } : {}),
    ...(options ? { bybitOptions: parseOptionsSecrets(value) } : {}),
    ...(cexWick.gate ? { cexWickGate: cexWick.gate } : {}),
    ...(cexWick.bitget ? { cexWickBitget: cexWick.bitget } : {}),
    ...(cexWick.binance ? { cexWickBinance: cexWick.binance } : {}),
    ...(mev ? { mev } : {}),
  };
}

function parseFeishu(raw: unknown, name: string): FeishuSecret | null {
  if (raw === undefined || raw === null) return null;
  const hook = exactSecretKeys(raw, ['webhook'], ['secret']);
  if (typeof hook.webhook !== 'string' || !FEISHU_HOOK.test(hook.webhook)) throw new Error(`${name}.webhook 须为飞书或 Lark 自定义机器人的 https 地址`);
  if (hook.secret !== undefined && hook.secret !== null && (typeof hook.secret !== 'string' || !FEISHU_SECRET_RE.test(hook.secret))) throw new Error(`${name}.secret 格式无效`);
  return { webhook: hook.webhook, secret: typeof hook.secret === 'string' ? hook.secret : null };
}

export function loadServiceConfig(path: string, read = readPrivateFile): ServiceConfig {
  const raw = parsePrivateJson(read(path, '服务配置文件'), '服务配置文件');
  try { return parseServiceConfig(raw); } catch (error) { throw fail('服务配置文件', error); }
}

export function loadServiceSecrets(config: ServiceConfig, read = readPrivateFile): ServiceSecrets {
  const raw = parsePrivateJson(read(config.secretsFile, '密钥文件'), '密钥文件');
  // parseAsterCredentials never quotes a key; other messages name only account names and fields.
  try {
    const secrets = parseServiceSecrets(
      raw,
      [],
      config.oil?.accounts.map(account => account.venue) ?? [],
      config.options !== undefined,
      {
        gate: config.cexWick?.gate?.source === 'dedicated',
        bitget: config.cexWick?.bitget?.source === 'dedicated',
        binance: config.cexWick?.binanceSource === 'dedicated',
      },
    );
    if (config.watch && !secrets.watch) throw new Error('config.json 配了 watch，密钥文件须有 watch.token');
    if (config.mev) {
      if (!secrets.mev) throw new Error('config.json 配了 mev，密钥文件须有 mev（本地模式为 rpcUrl、privateKey，远端模式为 controlToken）');
      assertDedicatedWallet(config.mev, secrets.mev, [...secrets.accounts.values()].flatMap(account => [account.user, account.signer]));
    }
    return secrets;
  } catch (error) { throw fail('密钥文件', error); }
}
