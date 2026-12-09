// The service's two operator files. config.json chooses the listen address and port, the request budget and the modules;
// secrets.json holds each account's wallet triple and the Feishu robot. Both are read through the same owner-and-mode
// check as the live canary files, and no message built here carries a key or a webhook.
import { parseListenConfig } from './listen-config.ts';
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
import { parseAsterWickConfig, parseAsterWickSecrets, type AsterWickServiceConfig } from './aster-wick-config.ts';
import { assertDedicatedWallet, parseMevConfig, parseMevSecrets, type MevSecrets, type MevServiceConfig } from './mev-config.ts';
import { parseWatchConfig, parseWatchSecret, type WatchConfig, type WatchSecret } from './watch.ts';
import { MODULE_FLAGS, MODULE_KEYS, PARKABLE_MODULES, type ParkableModule } from './module-config.ts';

export { MODULE_KEYS, PARKABLE_MODULES, type ParkableModule } from './module-config.ts';

const ACCOUNT_NAME = /^[0-9A-Za-z_-]{1,64}$/;
export const FEISHU_HOOK = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[0-9A-Za-z_-]{8,128}$/;
export const FEISHU_SECRET_RE = /^[!-~]{1,128}$/;
/** The main process's shared Aster client limit when config.json has no budget (docs/pair-removal.md 第 5 节第 3 步). */
export const DEFAULT_ASTER_LIMIT_PER_MINUTE = 1_200;
/**
 * What is left in config.json of the retired ASTER pairs (docs/pair-removal.md): the `pairs` block and `budget.adlReserve`
 * are accepted and ignored, kept for a rollback to a version before the removal. The account names the pairs named stay
 * reserved: Aster 接针 may not take one of them (their keys stay in secrets.json for that rollback).
 */
export interface RetiredPairs { count: number; accounts: string[] }
export interface ServiceConfig {
  port: number;
  /** One more address listened on besides 127.0.0.1 (say the server's Tailscale IP); null for loopback only. */
  host: string | null;
  /** The main process's shared Aster client (Aster 接针 on the oil Binance identity, and its crash cleanup); all normal priority. */
  budget: { limitPerMinute: number };
  secretsFile: string;
  /** Present when config.json still has a `pairs` block; nothing runs on it. */
  retiredPairs?: RetiredPairs;
  /** config.json still has `budget.adlReserve`, which no longer does anything. */
  retiredAdlReserve?: true;
  /** The oil module's Binance/Bybit/OKX execution accounts and caps; absent means the service runs as before (oil-config.ts). */
  oil?: OilConfig;
  /** The read-only market monitors (monitor-config.ts); absent means no monitor page. */
  monitor?: MonitorConfig;
  /** The read-only asset ledger (asset-config.ts); absent means no asset page and no /api/asset reads. */
  asset?: AssetConfig;
  /** The options module's Bybit account and limits; absent means no options module (options-config.ts). */
  options?: OptionsConfig;
  /** Aster 接针 + Binance 同步对冲模块（docs/aster-wick.md）；没有就不开。 */
  asterWick?: AsterWickServiceConfig;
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
  /** Var 与 Lighter（RH、主网）价差采集与模拟盘（docs/varlighter.md）；不写为开启，`"varLighter": false` 关闭。 */
  varLighter?: boolean;
  /**
   * Modules switched off from the settings page. Their blocks above are still parsed and their keys still checked, so
   * switching one on again cannot fail on a stale block; the service runs on `activeConfig`, which leaves them out.
   */
  disabledModules?: ParkableModule[];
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
  /** Aster 接针独立 Binance 对冲账户密钥（仅 binanceSource='dedicated' 时必填）。 */ asterWickBinance?: LiveCredentials;
  /** MEV 套利的节点密钥（本地模式为 rpcUrl/privateKey，远端模式为 controlToken）；config.json 配了 mev 时必须有。 */ mev?: MevSecrets;
  /** The heartbeat's shared token; needed with config.json `watch`. */ watch?: WatchSecret;
}

/**
 * The account names a retired `pairs` block names, read leniently: the block is not validated any more (a rollback target
 * validates it), only well-formed names are kept as reserved.
 */
function retiredPairAccounts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names = raw.flatMap(item => item !== null && typeof item === 'object' && !Array.isArray(item)
    ? (['main', 'long', 'short'] as const).map(key => (item as Record<string, unknown>)[key]).filter((name): name is string => typeof name === 'string' && ACCOUNT_NAME.test(name))
    : []);
  return [...new Set(names)];
}

/** The `--check-config` notes for what config.json still carries of the retired pairs. */
export function retiredNotes(config: Pick<ServiceConfig, 'retiredPairs' | 'retiredAdlReserve'>): string[] {
  return [
    ...(config.retiredPairs ? [`ASTER 配对已下线，config.json 的 pairs（${config.retiredPairs.count} 个）不再生效，保留供回退到旧版本`] : []),
    ...(config.retiredAdlReserve ? ['ASTER 配对已下线，budget.adlReserve 已不起作用'] : []),
  ];
}

const fail = (name: string, error: unknown): Error => new Error(`${name}无效：${error instanceof ContractError || error instanceof Error ? error.message : '格式错误'}`);

export function parseServiceConfig(raw: unknown): ServiceConfig {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'crossex') && (raw as Record<string, unknown>).crossex !== undefined) {
    throw new Error('CrossEx 模块已移除，不支持 config.json 中的 crossex 字段，请先从 config.json 删除该字段后再启动');
  }
  // The retired pairs (docs/pair-removal.md) and the legacy `ondo` block stay tolerated and ignored, so existing servers
  // upgrade without failing boot; no module at all is a valid start too (the page is up, modules come in from the import).
  const modules = raw !== null && typeof raw === 'object' ? MODULE_KEYS.filter(key => Object.hasOwn(raw, key)) : [];
  const value = exactKeys(raw, ['secretsFile'], ['port', 'host', 'budget', 'summary', 'watch', ...MODULE_FLAGS.map(module => module.key), 'disabledModules', 'ondo', 'pairs', ...modules]);
  const disabledModules = parseDisabledModules(value.disabledModules, modules);
  const oil = modules.includes('oil') ? parseOilConfig(value.oil) : undefined;
  const options = modules.includes('options') ? parseOptionsConfig(value.options) : undefined;
  const monitor = modules.includes('monitor') ? parseMonitorConfig(value.monitor) : undefined;
  const asset = modules.includes('asset') ? parseAssetConfig(value.asset) : undefined;
  const asterWick = modules.includes('asterWick') ? parseAsterWickConfig(value.asterWick) : undefined;
  const mev = modules.includes('mev') ? parseMevConfig(value.mev) : undefined;
  if (typeof value.secretsFile !== 'string' || !isAbsolute(value.secretsFile)) throw new Error('secretsFile 必须是绝对路径');
  const { port, host } = parseListenConfig(value);
  const budgetRaw = exactKeys(value.budget ?? {}, [], ['limitPerMinute', 'adlReserve']);
  const retiredPairs: RetiredPairs | undefined = value.pairs === undefined ? undefined : { count: Array.isArray(value.pairs) ? value.pairs.length : 0, accounts: retiredPairAccounts(value.pairs) };
  if (asterWick) {
    if (retiredPairs?.accounts.includes(asterWick.asterAccount)) {
      throw new Error(`asterWick.asterAccount（${asterWick.asterAccount}）是已下线 ASTER 配对的账户（config.json 的 pairs 保留供回退），请为 Aster 接针配置独立专用账户`);
    }
    if (asterWick.binanceSource === 'oil') {
      if (!(oil && oil.accounts.some(a => a.venue === 'binance'))) {
        throw new Error('asterWick.binanceSource 为 oil，但 config.json 未配置包含 Binance 的 oil.accounts');
      }
      if (disabledModules.includes('oil')) {
        throw new Error('Aster 接针（config.json）正在复用 oil 的 Binance 账户，不能停用 oil；请先移除 asterWick 或改为独立 Binance 账户');
      }
    } else if (asterWick.binanceAccount && oil && oil.accounts.some(a => a.venue === 'binance' && a.accountId === asterWick.binanceAccount!.accountId)) {
      throw new Error(`asterWick.binanceSource 为 dedicated 时，binanceAccount.accountId（${asterWick.binanceAccount.accountId}）不能与 oil.accounts 的 Binance 账户相同；如需共用请将 binanceSource 设为 oil`);
    }
  }
  const limitPerMinute = budgetRaw.limitPerMinute === undefined ? DEFAULT_ASTER_LIMIT_PER_MINUTE : integer(budgetRaw.limitPerMinute, 100, IP_CEILING, '每分钟请求权重上限');
  const summary = value.summary === undefined ? undefined : { intervalMinutes: integer(exactKeys(value.summary, ['intervalMinutes'], []).intervalMinutes, 0, 1_440, '定时摘要间隔（分钟，0 为关闭）') };
  const watch = value.watch === undefined ? undefined : parseWatchConfig(value.watch);
  const flags: Partial<Record<typeof MODULE_FLAGS[number]['key'], false>> = {};
  for (const { key, description } of MODULE_FLAGS) {
    const setting = value[key];
    if (setting !== undefined && typeof setting !== 'boolean') throw new Error(`${key} 须为 true 或 false（${description}，不写为开启）`);
    if (setting === false) flags[key] = false;
  }
  return { port, host, budget: { limitPerMinute }, secretsFile: value.secretsFile, ...(retiredPairs ? { retiredPairs } : {}), ...(budgetRaw.adlReserve !== undefined ? { retiredAdlReserve: true as const } : {}), ...(oil ? { oil } : {}), ...(options ? { options } : {}), ...(monitor ? { monitor } : {}), ...(asset ? { asset } : {}), ...(summary ? { summary } : {}), ...(asterWick ? { asterWick } : {}), ...(mev ? { mev } : {}), ...(watch ? { watch } : {}), ...flags, ...(disabledModules.length ? { disabledModules } : {}) };
}

function parseDisabledModules(raw: unknown, configured: readonly string[]): ParkableModule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((item): item is ParkableModule | 'ondo' => item === 'ondo' || (PARKABLE_MODULES as readonly unknown[]).includes(item))) {
    const hints: string[] = [];
    if (Array.isArray(raw) && raw.includes('crossex')) hints.push('CrossEx 模块已移除，请先从 config.json 的 disabledModules 中删除 crossex 后再启动');
    if (Array.isArray(raw) && raw.includes('asterWick')) hints.push('asterWick 自 v0.186.0 起改为在页面内启停，请先从 disabledModules 中移除');
    throw new Error(`disabledModules 须为列表，只能包含 ${PARKABLE_MODULES.join('、')}${hints.length ? `（${hints.join('；')}）` : ''}`);
  }
  if (new Set(raw).size !== raw.length) throw new Error('disabledModules 有重复项');
  const active = raw.filter((item): item is ParkableModule => item !== 'ondo');
  const missing = active.find(key => !configured.includes(key));
  if (missing !== undefined) throw new Error(`disabledModules 里的 ${missing} 没有对应的配置块`);
  return active;
}

/** The config the service starts on: the modules switched off are left out, as if their blocks were not there. */
export function activeConfig(config: ServiceConfig): ServiceConfig {
  const { disabledModules, ...active } = config;
  for (const key of disabledModules ?? []) delete active[key];
  return active;
}

export function parseServiceSecrets(raw: unknown, needed: readonly string[], oilVenues: readonly Venue[] = [], options = false, asterWickDedicatedBinance = false): ServiceSecrets {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'gate') && (raw as Record<string, unknown>).gate !== undefined) {
    throw new Error('CrossEx 模块已移除，不支持密钥文件中的 gate 字段，请先从 secrets.json 删除该字段后再启动');
  }
  // Legacy `ondo` secrets stay tolerated and ignored after module removal so existing servers upgrade without failing boot.
  const value = exactSecretKeys(raw, ['accounts'], ['feishu', 'feishuScheduled', 'feishuMonitor', 'watch', 'mev', 'asterWickBinance', 'ondo', ...(oilVenues.length ? VENUES : []), ...(options ? ['bybitOptions'] : [])]);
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
  const asterWickBinance = parseAsterWickSecrets(value, asterWickDedicatedBinance);
  return { accounts, feishu, ...(watch ? { watch } : {}), ...(feishuScheduled ? { feishuScheduled } : {}), ...(feishuMonitor ? { feishuMonitor } : {}), ...(oilVenues.length ? { exchanges: parseOilSecrets(value, oilVenues) } : {}), ...(options ? { bybitOptions: parseOptionsSecrets(value) } : {}), ...(asterWickBinance ? { asterWickBinance } : {}), ...(mev ? { mev } : {}) };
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

/**
 * Aster 接针's API wallet must not also sign for an account of the retired pairs: their keys stay in secrets.json for a
 * rollback, and the old version would share that signer's nonce queue with the wick. Names without keys are skipped.
 */
export function assertDistinctSigners(config: Pick<ServiceConfig, 'asterWick' | 'retiredPairs'>, secrets: Pick<ServiceSecrets, 'accounts'>): void {
  if (!config.asterWick || !config.retiredPairs) return;
  const wick = secrets.accounts.get(config.asterWick.asterAccount);
  if (!wick) return;
  for (const name of config.retiredPairs.accounts) {
    if (secrets.accounts.get(name)?.signer.toLowerCase() === wick.signer.toLowerCase()) {
      throw new Error(`Aster 接针专用账户 ${config.asterWick.asterAccount} 与已下线配对的账户 ${name} 使用同一个 signer；回退到旧版本时两者会争抢同一 nonce 队列，须使用独立 API 钱包`);
    }
  }
}

export function loadServiceSecrets(config: ServiceConfig, read = readPrivateFile): ServiceSecrets {
  const raw = parsePrivateJson(read(config.secretsFile, '密钥文件'), '密钥文件');
  // parseAsterCredentials never quotes a key; other messages name only account names and fields.
  try {
    const secrets = parseServiceSecrets(
      raw,
      config.asterWick ? [config.asterWick.asterAccount] : [],
      config.oil?.accounts.map(account => account.venue) ?? [],
      config.options !== undefined,
      config.asterWick?.binanceSource === 'dedicated',
    );
    assertDistinctSigners(config, secrets);
    if (config.watch && !secrets.watch) throw new Error('config.json 配了 watch，密钥文件须有 watch.token');
    if (config.mev) {
      if (!secrets.mev) throw new Error('config.json 配了 mev，密钥文件须有 mev（本地模式为 rpcUrl、privateKey，远端模式为 controlToken）');
      assertDedicatedWallet(config.mev, secrets.mev, [...secrets.accounts.values()].flatMap(account => [account.user, account.signer]));
    }
    return secrets;
  } catch (error) { throw fail('密钥文件', error); }
}
