// Brings the workbench's ASTER margin-balance pairs over into this service's two operator files, so a switch does not
// start from hand-copied settings. It only reads: the workbench's trading.sqlite3 (opened read-only, as its owner) and the
// environment it runs with (/etc/project-aggregation.env, then <data>/modules/aster/.env, which wins as it does in the
// workbench). Imported pairs are registered switched off like any configured pair; taking one over still needs the
// workbench pair deleted and the takeover checks passed in the page. Nothing is sent to ASTER or to the workbench.
//
// With --oil it also brings the workbench's Binance/Bybit/OKX execution accounts over for the oil module: <data>/hub.sqlite
// execution_accounts, decrypted with <data>/credentials.key (read the same way, as the workbench data directory's owner). Only then: --oil
// alone imports the oil accounts only, --oil --pairs id,id both.
//
// With --options it also brings the workbench Greeks module's Bybit key and risk settings over (import-options.ts); it
// reads the module's .env and engine_state.json and asks Bybit once for the key's account UID. Like --oil, alone it
// imports no pair.
//
// With --monitor it turns the read-only market monitor on (config.json `monitor`, default share counts), and with --asset
// it brings one user's asset ledger over from <data>/modules/asset/ledger.sqlite into <--data-dir>/asset.sqlite
// (import-modules.ts); the ledger is written first, as the data directory's owner, then the config. Alone they import
// no pair either.
//
// With --crossex it brings the workbench CrossEx module's Gate key and account over (import-crossex.ts): secrets.json
// `gate`, config.json `crossex`, and on a first import the page settings into <--data-dir>/crossex.sqlite (written first,
// as the data directory's owner). Alone it imports no pair either.
//
// With --ondo it turns the Ondo maker-reward module on (import-ondo.ts): config.json `ondo` with the workbench's quoting
// settings in observe mode, and its API key into secrets.json `ondo` once the workbench has no live session left.
//
//   node import-workbench.ts --config /etc/trading-platform/config.json [--workbench-env FILE] [--workbench-data DIR]
//                            [--pairs id,id] [--oil] [--options] [--monitor] [--asset [--asset-owner USER]] [--crossex] [--ondo]
//                            [--data-dir DIR] [--dry-run]
//
// An existing config.json is extended: its pairs, accounts and robot stay as they are, and only pairs it does not have
// yet are added; an oil venue it already names keeps its settings. Output names pairs, account names and masked account
// ids only; keys, ciphertext and webhooks never appear in it.
import { operatorEnv, optionalSourceText, sourceEntry, sourceWorkerImport, workbenchIdentity } from './workbench-source.ts';
import { inspectPerpetualImport, stagePerpetualImport } from './import-perpetual-settings.ts';
import { spawnSync } from 'node:child_process';
import { createDecipheriv } from 'node:crypto';
import { closeSync, fchownSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs, parseEnv } from 'node:util';
import { parseAsterCredentials, type AsterCredentials } from '../aster/client.ts';
import { ACCOUNT_MODES, CEX_VENUES, VENUE_NAMES, parseTransferConfig, type CexVenue, type Venue } from '../contracts.ts';
import { parseAdlConfig } from '../adl-contracts.ts';
import { parsePrivateJson } from '../live/setup.ts';
import { readBounded } from './handoff-file.ts';
import { validCredentials, validPassphrase, type LiveCredentials } from '../live/values.ts';
import { MODULE_KEYS, assertDistinctSigners, parseServiceConfig, parseServiceSecrets } from './config.ts';
import { parseOilSecrets } from './oil-config.ts';
import { planOptions, readWorkbenchOptions, resolveOptionsAccount, type OptionsItem, type OptionsSource } from './import-options.ts';
import { planCrossex, readWorkbenchCrossex, writeCrossexSettingsAsService, type CrossexItem, type CrossexSource } from './import-crossex.ts';
import { planOndo, readWorkbenchOndo, type OndoItem, type OndoSource } from './import-ondo.ts';
import { ASSET_OWNER } from './import-handoff.ts';
import { alertsLine, planMonitorAlerts, readWorkbenchAlerts, writeMonitorAlertsAsService, type MonitorAlertsItem, type MonitorAlertsSource } from './import-monitor-alerts.ts';
import { inspectVariationalAsService, planMonitorVariational, readWorkbenchVariational, variationalLine, writeVariationalAsService, type MonitorVariationalItem, type MonitorVariationalSource } from './import-monitor-variational.ts';
import type { ServiceVariational } from '../monitor/variational-import-writer.ts';
import { paperInput, paperLine, planMonitorPaper, readWorkbenchPaper, writePaperAsService, type MonitorPaperItem, type PaperInput } from './import-monitor-paper.ts';
import type { PerpetualPaperState } from '../vendor/perpetual-paper.ts';
import type { AlertImport } from '../monitor/alert-import.ts';
import { ALERT_SPECS } from '../monitor/alerts.ts';
import { connectionLines, planAsset, planMonitor, readWorkbenchAsset, readWorkbenchMonitor, writeLedgerAsService, type AssetItem, type AssetSource, type LedgerWrite, type MonitorItem, type MonitorSource } from './import-modules.ts';

export const WORKBENCH_ENV = '/etc/project-aggregation.env';
export const WORKBENCH_DATA = '/var/lib/project-aggregation';
const PREFIX = /^[A-Z][A-Z0-9_]{1,40}$/;
/** The workbench's own defaults (margin_balance.DEFAULT_MARGIN, adl_config.DEFAULT_ADL) for fields a record left out. */
const MARGIN_DEFAULTS = { enabled: false, master_env_prefix: '', check_interval_seconds: 5, threshold: '10', min_transfer: '1', max_transfer: '1000',
  buffer_ratio: '0.05', absolute_reserve_enabled: false, long_reserve: '0', short_reserve: '0', cooldown_seconds: 30 };
const ADL_DEFAULTS = { enabled: true, batch_notional: '1000' };

type Json = Record<string, unknown>;

/** Workbench names go to a root terminal: control and format characters are dropped. */
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, '');

export interface WorkbenchSource {
  pairs: Json[];
  accounts: Json[];
  env: Record<string, string | undefined>;
  /** Pair rows whose JSON did not parse; they cannot be imported. */
  unreadablePairs?: number;
}

/** One workbench execution account of a venue this service trades oil on; `problem` says why it cannot come over. */
export interface OilCandidate {
  venue: Venue;
  accountMode: string | null;
  /** The workbench's verified identity (Binance UID, Bybit userID), unmasked: it becomes accountId. */
  accountId: string | null;
  credentialVersion: number | null;
  credentials: LiveCredentials | null;
  problem: string | null;
}
/**
 * A workbench auto rule, reduced to what decides whether it trades oil on its own right now. `active`: the rule has a job
 * running or awaiting review (phase opening / closing / review), enabled or not.
 */
export interface OilRule { name: string; venue: string | null; oil: boolean; live: boolean; active: boolean }
/** A workbench execution job not yet completed or stopped, with the venues its legs use. */
export interface WorkbenchJob { id: string; status: string; venues: string[] }
export interface OilSource { hub: string; accounts: OilCandidate[]; rules: OilRule[]; unreadableRules: number; jobs: WorkbenchJob[]; unreadableJobs: number }
/** What the plan did with one oil account; only the masked account id leaves this file. */
export interface OilItem { venue: Venue; accountMode: string | null; accountId: string | null; blockedBy: string[]; status: 'added' | 'skipped'; detail: string }
/** One workbench pair the plan looked at; `detail` is the reason it was skipped or the accounts it brings. */
export interface ImportItem { id: string; status: 'added' | 'skipped'; detail: string }
export interface ImportPlan {
  config: Json;
  secrets: Json;
  /** "label：detail" lines for a terminal. */
  added: string[];
  skipped: string[];
  items: ImportItem[];
  /** The oil accounts looked at (empty without options.oil). */
  oil: OilItem[];
  /** The options account looked at (null without options.options). */
  options: OptionsItem | null;
  /** The market monitor looked at (null without options.monitor). */
  monitor: MonitorItem | null;
  /** The asset ledger looked at (null without options.asset). */
  asset: AssetItem | null;
  /** The ledger rows to write into asset.sqlite, before the files; null when none come over. */
  ledger: LedgerWrite | null;
  /** The monitor's alert tiers and robot looked at (null without options.monitorAlerts). */
  monitorAlerts: MonitorAlertsItem | null;
  /** The tiers to write into monitor.sqlite (after the ledger, before the files); null when none come over. */
  alertWrite: AlertImport | null;
  /** The workbench's Var token looked at (null without options.monitorVariational). */
  monitorVariational: MonitorVariationalItem | null;
  /** The token to hand to the writer (after the tiers, before the files); null when it does not come over. Never shown. */
  variationalWrite: { token: string } | null;
  /** The workbench's paper-position records looked at (null without options.monitorPaper). */
  monitorPaper: MonitorPaperItem | null;
  /** The records to hand to the writer (after the token, before the files); null when none come over. */
  paperWrite: { state: PerpetualPaperState } | null;
  /** The CrossEx account looked at (null without options.crossex). */
  crossex: CrossexItem | null;
  /** The workbench page settings to copy into crossex.sqlite, before the files; null when none come over. */
  crossexSettings: Json | null;
  /** The Ondo module looked at (null without options.ondo). */
  ondo: OndoItem | null;
  notes: string[];
}
/** The workbench's Var token and this service's (or why that could not be looked at), for planImport. */
export interface VariationalInput { source: MonitorVariationalSource; current: ServiceVariational | null; currentError: string | null }
/** What the page shows for each workbench pair before anything is written: whether it could come over on its own. */
export interface PreviewItem { id: string; name: string | null; marginEnabled: boolean; importable: boolean; detail: string }

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);
const tail = (address: string): string => `***${address.slice(-4)}`;

/** The workbench's credentials for one environment prefix, or why there are none (never the values). */
function credentialsFor(env: WorkbenchSource['env'], prefix: string): AsterCredentials | string {
  const user = env[`${prefix}_USER`], signer = env[`${prefix}_SIGNER`], privateKey = env[`${prefix}_PRIVATE_KEY`];
  if (!user || !signer || !privateKey) return `服务器环境里没有 ${prefix} 的完整凭据（${prefix}_USER / _SIGNER / _PRIVATE_KEY）`;
  try { return parseAsterCredentials({ user, signer, privateKey }, prefix); } catch (error) { return error instanceof Error ? error.message : `${prefix} 凭据无效`; }
}

/**
 * The robot the workbench's ASTER module sends with: events go to the split event channel when configured, else the
 * legacy one; the scheduled summary has its own robot only in split mode (in legacy mode it shares the one robot, which
 * is what this service does without `feishuScheduled`).
 */
function feishuOf(env: WorkbenchSource['env'], channel: 'EVENT' | 'SCHEDULED' = 'EVENT'): Json | null {
  const split = ['EVENT', 'SCHEDULED'].some(name => env[`FEISHU_${name}_WEBHOOK_URL`] !== undefined || env[`FEISHU_${name}_SIGN_SECRET`] !== undefined);
  if (!split && channel === 'SCHEDULED') return null;
  const [hook, sign] = split ? [`FEISHU_${channel}_WEBHOOK_URL`, `FEISHU_${channel}_SIGN_SECRET`] : ['FEISHU_WEBHOOK_URL', 'FEISHU_SIGN_SECRET'];
  const webhook = env[hook]?.trim(), secret = env[sign]?.trim();
  return webhook ? { webhook, ...(secret ? { secret } : {}) } : null;
}

/**
 * Works out the files after the import. `existing` is the current config.json and secrets.json (raw JSON), or null on a
 * first setup. Throws when the result would not load: the caller then writes nothing.
 */
export function planImport(source: WorkbenchSource, existing: { config: Json; secrets: Json } | null, options: { secretsFile: string; only?: readonly string[]; known?: ReadonlyMap<string, AsterCredentials>; requireMargin?: boolean; oil?: OilSource; options?: OptionsSource; monitor?: MonitorSource; monitorAlerts?: MonitorAlertsSource; monitorVariational?: VariationalInput; monitorPaper?: PaperInput; asset?: AssetSource; assetOwner?: string; crossex?: CrossexSource; ondo?: OndoSource }): ImportPlan {
  const config: Json = existing ? structuredClone(existing.config) : { secretsFile: options.secretsFile, pairs: [] };
  const secrets: Json = existing ? structuredClone(existing.secrets) : { accounts: {} };
  // A config of other modules only (oil, options, monitor, asset) has no pairs yet; those blocks and their keys are carried over untouched.
  if (existing && config.pairs === undefined && MODULE_KEYS.some(key => config[key] !== undefined)) config.pairs = [];
  if (!Array.isArray(config.pairs)) throw new Error('现有 config.json 的 pairs 不是列表');
  if (!isRecord(secrets.accounts)) throw new Error('现有密钥文件的 accounts 不是对象');
  const pairs = config.pairs as Json[], accounts = secrets.accounts as Record<string, Json>;
  const added: string[] = [], skipped: string[] = [], items: ImportItem[] = [], notes: string[] = [];

  const byId = new Map(source.accounts.filter(isRecord).map(account => [account.id, account]));
  const usedSubs = new Set(pairs.flatMap(pair => [pair.long, pair.short]));
  const wanted = options.only ? new Set(options.only) : null;
  const unreadable = source.unreadablePairs ?? 0;
  if (wanted) for (const id of wanted) {
    if (!source.pairs.some(pair => pair.id === id)) throw new Error(`工作台里没有配对 ${printable(id)}${unreadable ? `（另有 ${unreadable} 条配对记录无法解析，可能就是它）` : ''}`);
  }
  if (unreadable) notes.push(`工作台有 ${unreadable} 条配对记录无法解析，未导入`);

  // The existing keys are checked once (every signer derived, about 20 ms a key); the per-candidate checks below and
  // the wallet matching use these normalised entries.
  // A caller planning many times (the page's preview, one pair at a time) passes them in, already checked.
  let known: Map<string, AsterCredentials>;
  // The oil venues' keys are allowed in the key file only when config.json names oil accounts (an invalid oil block is the
  // existing-config check's to report below).
  let oilVenues: Venue[] = [], hasOptions = false, hasCrossex = false, hasOndo = false;
  try { const parsed = parseServiceConfig(config); oilVenues = parsed.oil?.accounts.map(account => account.venue) ?? []; hasOptions = parsed.options !== undefined; hasCrossex = parsed.crossex !== undefined; hasOndo = parsed.ondo !== undefined; } catch { oilVenues = []; }
  try { known = new Map(options.known ?? parseServiceSecrets(secrets, [], oilVenues, hasOptions, hasCrossex, hasOndo).accounts); }
  catch (error) { throw new Error(`现有密钥文件未通过检查，先修好再导入：${error instanceof Error ? error.message : String(error)}`); }
  /** Throws when this service would not start on these files: its config checks, with the signers already in hand. */
  const fits = (candidate: Json): void => {
    const parsed = parseServiceConfig(candidate);
    for (const name of parsed.pairs.flatMap(pair => [pair.main, pair.long, pair.short])) if (!known.has(name)) throw new Error(`缺少账户 ${name} 的密钥`);
    assertDistinctSigners(parsed, { accounts: known, feishu: null });
  };
  // Every pair is checked against what is there already; a config the service rejects now is not extended.
  if (existing) {
    try { fits(config); } catch (error) { throw new Error(`现有配置未通过检查，先修好再导入：${error instanceof Error ? error.message : String(error)}`); }
  }

  /** The account name for a wallet: the existing entry with that address, else the workbench prefix. */
  const nameFor = (prefix: string, credentials: AsterCredentials): string | null => {
    for (const [name, entry] of known) if (entry.user === credentials.user) return name;
    return known.has(prefix) || accounts[prefix] !== undefined ? null : prefix;
  };

  for (const pair of source.pairs) {
    const id = String(pair.id), label = printable(typeof pair.name === 'string' ? `${id}（${pair.name}）` : id);
    const skip = (reason: string): void => { skipped.push(`${label}：${reason}`); items.push({ id, status: 'skipped', detail: reason }); };
    const margin = { ...MARGIN_DEFAULTS, ...(isRecord(pair.margin) ? pair.margin : {}) };
    if (wanted ? !wanted.has(id) : margin.enabled !== true) {
      if (!wanted) skip('工作台未开启保证金平衡');
      continue;
    }
    // The page imports only pairs the workbench balances: the service account asks for them, so it gets no other keys.
    if (options.requireMargin && margin.enabled !== true) { skip('工作台未开启保证金平衡，页面只导入已开启的配对'); continue; }
    if (pairs.some(item => item.id === id)) { skip(`已在本项目配置中，保留现有设置`); continue; }
    const long = byId.get(pair.long_account_id), short = byId.get(pair.short_account_id);
    if (!long || !short) { skip(`工作台里找不到它的子账户`); continue; }
    if (long.mode !== 'live' || short.mode !== 'live') { skip(`子账户不是实盘模式`); continue; }
    const master = margin.master_env_prefix, prefixes = [master, long.env_prefix, short.env_prefix];
    if (typeof master !== 'string' || !PREFIX.test(master)) { skip(`没有配置主账户凭据前缀`); continue; }
    if (!prefixes.every(prefix => typeof prefix === 'string' && PREFIX.test(prefix)) || new Set(prefixes).size !== 3) { skip(`主账户与两个子账户的凭据前缀须各不相同`); continue; }
    const creds = prefixes.map(prefix => credentialsFor(source.env, prefix as string));
    const missing = creds.find(item => typeof item === 'string');
    if (missing !== undefined) { skip(`${missing}`); continue; }
    const [mainCreds, longCreds, shortCreds] = creds as AsterCredentials[];
    if (new Set([mainCreds!.user, longCreds!.user, shortCreds!.user]).size !== 3) { skip(`主账户与两个子账户的钱包地址须各不相同`); continue; }
    if (mainCreds!.signer === longCreds!.signer || mainCreds!.signer === shortCreds!.signer) { skip(`主账户与子账户使用同一个 API 钱包，划转须为主账户单独配置`); continue; }
    const names = prefixes.map((prefix, index) => nameFor(prefix as string, [mainCreds, longCreds, shortCreds][index]!));
    if (names.some(name => name === null)) { skip(`现有密钥文件里已有同名账户但钱包地址不同`); continue; }
    const [mainName, longName, shortName] = names as string[];
    if (usedSubs.has(longName) || usedSubs.has(shortName)) { skip(`子账户已属于本项目的另一个配对`); continue; }

    const reserves = margin.absolute_reserve_enabled === true;
    const adlRaw = { ...ADL_DEFAULTS, ...(isRecord(pair.adl) ? pair.adl : {}) };
    const transfer = {
      threshold: String(margin.threshold), minTransfer: String(margin.min_transfer), maxTransfer: String(margin.max_transfer),
      bufferRatio: String(margin.buffer_ratio), longReserve: reserves ? String(margin.long_reserve) : '0', shortReserve: reserves ? String(margin.short_reserve) : '0',
      cooldownMs: Math.round(Number(margin.cooldown_seconds) * 1000), checkIntervalMs: Math.round(Number(margin.check_interval_seconds) * 1000),
    };
    const adl = { autoReduce: adlRaw.enabled === true, batchNotional: String(adlRaw.batch_notional) };
    // One pair this service would not accept is skipped with its reason rather than failing the whole import.
    try { parseTransferConfig(transfer); parseAdlConfig(adl); } catch (error) { skip(`设置无法沿用（${error instanceof Error ? error.message : '格式错误'}）`); continue; }

    const entry = { id, main: mainName, long: longName, short: shortName, transfer, adl };
    const fresh = ([[mainName, mainCreds], [longName, longCreds], [shortName, shortCreds]] as const).filter(([name]) => !known.has(name));
    for (const [name, credentials] of fresh) known.set(name, credentials!);
    // Limits over the whole file (the request budget, MAX_PAIRS, a main wallet that signs for another pair's
    // sub-account) skip the pair that crosses them, so the rest still come over.
    try { fits({ ...config, pairs: [...pairs, entry] }); }
    catch (error) {
      for (const [name] of fresh) known.delete(name);
      const message = error instanceof Error ? error.message : '格式错误';
      // Only a budget overrun is helped by bringing pairs over in batches (the existing file passed its checks above).
      const hint = /请求权重/.test(message) ? '；可分批导入' : '';
      skip(`加入后本服务不接受（${message}）${hint}`); continue;
    }
    for (const [name, credentials] of fresh) accounts[name] = { user: credentials!.user, signer: credentials!.signer, privateKey: credentials!.privateKey };
    pairs.push(entry);
    usedSubs.add(longName); usedSubs.add(shortName);
    const detail = `主账户 ${mainName}（${tail(mainCreds!.user)}），多侧 ${longName}（${tail(longCreds!.user)}），空侧 ${shortName}（${tail(shortCreds!.user)}）`;
    added.push(`${label}：${detail}`); items.push({ id, status: 'added', detail });
  }

  // The robot only comes along with a pair: with nothing imported the files are not written at all.
  if (added.length > 0 && (secrets.feishu === undefined || secrets.feishu === null)) {
    const feishu = feishuOf(source.env);
    if (feishu) {
      try { parseServiceSecrets({ accounts: {}, feishu }, []); secrets.feishu = feishu; notes.push('飞书机器人沿用工作台 ASTER 事件通知的机器人'); }
      catch { notes.push('工作台的飞书机器人地址不是自定义机器人的 https 地址，未导入；需要告警时请在密钥文件里自行填写 feishu'); }
    } else notes.push('工作台没有配置飞书机器人，告警只写日志');
  }
  if (added.length > 0 && (secrets.feishuScheduled === undefined || secrets.feishuScheduled === null)) {
    const scheduled = feishuOf(source.env, 'SCHEDULED');
    if (scheduled) {
      try { parseServiceSecrets({ accounts: {}, feishuScheduled: scheduled }, []); secrets.feishuScheduled = scheduled; notes.push('定时运行摘要沿用工作台 ASTER 定时通知的机器人'); }
      catch { notes.push('工作台的定时通知机器人地址不是自定义机器人的 https 地址，未导入；定时摘要改发告警机器人'); }
    }
  }

  const oil = options.oil ? planOil(options.oil, config, secrets, fits, notes) : [];
  const optionsItem = options.options ? planOptions(options.options, config, secrets, fits, notes) : null;
  const monitorItem = options.monitor ? planMonitor(options.monitor, config, fits, notes) : null;
  // After the monitor's own plan: the tiers come over only to a config that runs the monitor.
  const alerts = options.monitorAlerts ? planMonitorAlerts(options.monitorAlerts, config, secrets, notes) : null;
  const variational = options.monitorVariational ? planMonitorVariational(options.monitorVariational.source, options.monitorVariational.current, options.monitorVariational.currentError, config) : null;
  // Likewise the paper records: only to a config whose monitor runs the perpetual collector (planMonitor may have added it).
  const paper = options.monitorPaper ? planMonitorPaper(options.monitorPaper, config) : null;
  const asset = options.asset ? planAsset(options.asset, config, fits, options.assetOwner, notes) : null;
  const crossex = options.crossex ? planCrossex(options.crossex, config, secrets, fits, notes) : null;
  const ondo = options.ondo ? planOndo(options.ondo, config, secrets, fits, notes) : null;
  // Each added pair passed the checks with everything before it, and every key was derived once, so the result passes.
  return { config, secrets, added, skipped, items, oil, options: optionsItem, monitor: monitorItem, asset: asset?.item ?? null, ledger: asset?.write ?? null, monitorAlerts: alerts?.item ?? null, alertWrite: alerts?.write ?? null, monitorVariational: variational?.item ?? null, variationalWrite: variational?.write ?? null,
    monitorPaper: paper?.item ?? null, paperWrite: paper?.write ?? null,
    crossex: crossex?.item ?? null, crossexSettings: crossex?.settings ?? null, ondo, notes };
}

/**
 * Whether the plan leaves both files as they are (a ledger imported again with nothing else new): then they are not
 * rewritten and the service not restarted. The empty pairs list the plan adds to a modules-only config is no change.
 */
export function filesUnchanged(plan: Pick<ImportPlan, 'config' | 'secrets'>, existing: { config: Json; secrets: Json } | null): boolean {
  if (!existing) return false;
  const config = existing.config.pairs === undefined && Array.isArray(plan.config.pairs) && plan.config.pairs.length === 0 ? { ...existing.config, pairs: [] } : existing.config;
  return JSON.stringify(plan.config) === JSON.stringify(config) && JSON.stringify(plan.secrets) === JSON.stringify(existing.secrets);
}

const mask = (id: string | null): string | null => id === null ? null : `***${id.slice(-4)}`;

/**
 * Adds the workbench's oil execution accounts to `config` / `secrets` in place. A venue config.json already names keeps
 * its settings; the caps are written only with the oil block itself. An account the workbench still trades with is
 * refused: an enabled live oil rule, an oil rule whose job is still running or awaiting review (disabling a rule leaves
 * its job running), or any unfinished workbench execution job on that venue. Both programs would then send orders on it.
 */
function planOil(source: OilSource, config: Json, secrets: Json, fits: (candidate: Json) => void, notes: string[]): OilItem[] {
  const items: OilItem[] = [];
  const current = isRecord(config.oil) ? config.oil : null;
  const configured = new Set(current && Array.isArray(current.accounts) ? current.accounts.filter(isRecord).map(account => account.venue) : []);
  const fresh: { item: OilItem; binding: Json; credentials: LiveCredentials }[] = [];
  if (source.accounts.length === 0) notes.push('工作台没有连接 Binance / Bybit / OKX 执行账户，没有原油执行账户可导入');
  for (const candidate of source.accounts) {
    // A rule whose venue cannot be read could be on this one; any unreadable rule could be a live oil rule.
    const blockedBy = source.rules.filter(rule => rule.oil && (rule.live || rule.active) && (rule.venue === candidate.venue || rule.venue === null)).map(rule => rule.name);
    const busy = source.jobs.filter(job => job.venues.includes(candidate.venue));
    const item: OilItem = { venue: candidate.venue, accountMode: candidate.accountMode, accountId: mask(candidate.accountId), blockedBy, status: 'skipped', detail: '' };
    items.push(item);
    if (configured.has(candidate.venue)) { item.detail = '已在本项目配置中，保留现有设置'; continue; }
    if (candidate.problem !== null || !candidate.credentials || candidate.accountId === null || candidate.credentialVersion === null || candidate.accountMode === null) { item.detail = candidate.problem ?? '未能判断'; continue; }
    if (source.unreadableRules > 0) { item.detail = `工作台有 ${source.unreadableRules} 条自动规则无法解析，无法确认没有实盘启用的原油自动规则；先在工作台停用原油自动规则`; continue; }
    if (blockedBy.length) { item.detail = `先在工作台停用原油自动规则（${blockedBy.join('、')}），并等它执行中的任务结束、待核对的处理完，两边同时下单会抢同一个账户`; continue; }
    if (source.unreadableJobs > 0) { item.detail = `工作台有 ${source.unreadableJobs} 个执行任务无法解析，无法确认该账户上没有进行中的任务；先在工作台执行进度里核对`; continue; }
    if (busy.length) { item.detail = `工作台还有未结束的执行任务在用该账户（${busy.slice(0, 3).map(job => `${job.id.slice(0, 8)} ${job.status}`).join('、')}${busy.length > 3 ? ` 等 ${busy.length} 个` : ''}）；先在工作台执行进度里让它们完成或停止再导入`; continue; }
    if (secrets[candidate.venue] !== undefined) { item.detail = `现有密钥文件里已有 ${candidate.venue} 的密钥但 config.json 没有对应账户，不覆盖；请先确认并移走它`; continue; }
    fresh.push({ item, credentials: candidate.credentials, binding: { venue: candidate.venue, accountId: candidate.accountId, accountMode: candidate.accountMode, credentialVersion: candidate.credentialVersion } });
  }
  if (fresh.length === 0) return items;
  const accounts = [...(current && Array.isArray(current.accounts) ? current.accounts : []), ...fresh.map(entry => entry.binding)];
  const oil = current ? { ...current, accounts } : { accounts };
  const keys: Json = { ...secrets };
  for (const entry of fresh) keys[entry.item.venue] = { apiKey: entry.credentials.apiKey, apiSecret: entry.credentials.apiSecret, ...(entry.item.venue === 'okx' ? { passphrase: entry.credentials.passphrase } : {}) };
  try {
    fits({ ...config, oil });
    parseOilSecrets(keys, accounts.filter(isRecord).map(account => account.venue as Venue));
  } catch (error) {
    // Messages built by these checks never carry a key (oil-config.ts).
    const reason = `加入后本服务不接受（${error instanceof Error ? error.message : '格式错误'}）`;
    for (const entry of fresh) entry.item.detail = reason;
    return items;
  }
  config.oil = oil;
  for (const entry of fresh) {
    secrets[entry.item.venue] = keys[entry.item.venue];
    entry.item.status = 'added';
    entry.item.detail = `${VENUE_NAMES[entry.item.venue]} ${entry.binding.accountMode} 账户 ${entry.item.accountId}，凭据版本 ${String(entry.binding.credentialVersion)}`;
  }
  return items;
}

/**
 * Each workbench pair planned on its own against the existing files, so the page can show which pairs could come over
 * and why the others cannot. Pairs that only fit one at a time (the request budget) show up when the selection is
 * imported. Throws when the existing files fail their checks: nothing could be imported then.
 */
export function previewImport(source: WorkbenchSource, existing: { config: Json; secrets: Json } | null, options: { secretsFile: string; oil?: OilSource; options?: OptionsSource; monitor?: MonitorSource; monitorAlerts?: MonitorAlertsSource; monitorVariational?: VariationalInput; monitorPaper?: PaperInput; asset?: AssetSource; crossex?: CrossexSource; ondo?: OndoSource }): { items: PreviewItem[]; oil: OilItem[]; options: OptionsItem | null; monitor?: MonitorItem; monitorAlerts?: MonitorAlertsItem; monitorVariational?: MonitorVariationalItem; monitorPaper?: MonitorPaperItem; asset?: AssetItem; crossex?: CrossexItem; ondo?: OndoItem; notes: string[] } {
  // The oil and options accounts, the monitor and the ledger are planned once, with no pair: the page imports them
  // together or on their own.
  const base = planImport(source, existing, { secretsFile: options.secretsFile, only: [], requireMargin: true, ...(options.oil ? { oil: options.oil } : {}), ...(options.options ? { options: options.options } : {}),
    ...(options.monitor ? { monitor: options.monitor } : {}), ...(options.monitorAlerts ? { monitorAlerts: options.monitorAlerts } : {}), ...(options.monitorVariational ? { monitorVariational: options.monitorVariational } : {}), ...(options.monitorPaper ? { monitorPaper: options.monitorPaper } : {}), ...(options.asset ? { asset: options.asset } : {}), ...(options.crossex ? { crossex: options.crossex } : {}), ...(options.ondo ? { ondo: options.ondo } : {}) });
  const parsedBase = parseServiceConfig(base.config);
  const known = new Map(parseServiceSecrets(base.secrets, [], parsedBase.oil?.accounts.map(account => account.venue) ?? [], parsedBase.options !== undefined, parsedBase.crossex !== undefined, parsedBase.ondo !== undefined).accounts);
  const items = source.pairs.map((pair): PreviewItem => {
    const id = String(pair.id);
    const name = typeof pair.name === 'string' ? printable(pair.name).slice(0, 80) : null;
    const marginEnabled = isRecord(pair.margin) && pair.margin.enabled === true;
    let item: ImportItem | undefined;
    try { item = planImport(source, existing, { secretsFile: options.secretsFile, only: [id], known, requireMargin: true }).items[0]; }
    catch (error) { item = { id, status: 'skipped', detail: error instanceof Error ? error.message : String(error) }; }
    return { id: printable(id).slice(0, 64), name, marginEnabled, importable: item?.status === 'added', detail: printable(item?.detail ?? '未能判断').slice(0, 300) };
  });
  return { items, oil: base.oil, options: base.options, ...(base.monitor ? { monitor: base.monitor } : {}), ...(base.monitorAlerts ? { monitorAlerts: base.monitorAlerts } : {}), ...(base.monitorVariational ? { monitorVariational: base.monitorVariational } : {}), ...(base.monitorPaper ? { monitorPaper: base.monitorPaper } : {}), ...(base.asset ? { asset: base.asset } : {}),
    ...(base.crossex ? { crossex: base.crossex } : {}), ...(base.ondo ? { ondo: base.ondo } : {}), notes: base.notes };
}

/** Prints the raw data column of both tables; run with no environment, as the workbench data directory's owner when that matters. */
const DUMP_ROWS = sourceWorkerImport + `import { DatabaseSync } from 'node:sqlite';
try {
  withDatabasePath(process.argv[2], process.argv[1], path => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      const rows = table => db.prepare('SELECT data FROM ' + table + ' ORDER BY id').all().map(row => String(row.data));
      process.stdout.write(JSON.stringify({ pairs: rows('pairs'), accounts: rows('accounts') }));
    } finally { db.close(); }
  });
} catch (error) { process.stderr.write(String(error && error.message || error).split('\\n')[0]); process.exitCode = 1; }`;

/** Run service-side operations as the selected service account when invoked by root. */
export function readerIdentity(owner: { uid: number; gid: number }, uid: number | undefined): { uid: number; gid: number } | Record<string, never> {
  return uid === 0 && owner.uid !== 0 ? { uid: owner.uid, gid: owner.gid } : {};
}

/** Reads the workbench's ASTER pairs and accounts without writing to its database. */
export function readWorkbench(envFile: string, dataDir: string | undefined, options: { asterOptional?: boolean } = {}): WorkbenchSource & { database: string; data: string } {
  const shared = operatorEnv(envFile);
  const base = parseEnv(shared.text ?? '');
  const data = dataDir ?? base.DATA_DIR ?? WORKBENCH_DATA;
  if (!isAbsolute(data)) throw new Error(`工作台数据目录须为绝对路径：${data}`);
  if (dataDir === undefined && base.DATA_DIR !== undefined && shared.owner !== undefined && workbenchIdentity(data).uid !== shared.owner) throw new Error('工作台环境文件不能指定其他账户的数据目录');
  const moduleEnv = join(data, 'modules', 'aster', '.env');
  const env = { ...base, ...parseEnv(optionalSourceText(data, moduleEnv, 1024 * 1024) ?? '') };
  const database = join(data, 'modules', 'aster', 'trading.sqlite3');
  if (!sourceEntry(data, database)) {
    // An oil, options, monitor, asset, CrossEx or Ondo import does not need the ASTER module: a workbench that never ran it has no pairs to bring.
    if (options.asterOptional && (sourceEntry(data, join(data, 'hub.sqlite')) || sourceEntry(data, join(data, 'ondo-mm')) || ['greeks', 'monitor', 'asset', 'crossex'].some(name => sourceEntry(data, join(data, 'modules', name))))) return { pairs: [], accounts: [], env, database, data };
    throw new Error(`没有找到工作台的 ASTER 数据库 ${database}；工作台数据目录不在默认位置时用 --workbench-data 指定`);
  }
  const identity = workbenchIdentity(data, dirname(database));
  const read = spawnSync(process.execPath, ['--input-type=module', '-e', DUMP_ROWS, '--', database, data], {
    cwd: '/', env: {}, encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024, ...identity,
  });
  if (read.error || read.status !== 0) {
    const reason = printable(read.error?.message ?? (read.stderr.trim() || `退出码 ${read.status ?? read.signal}`)).slice(0, 200);
    const as = 'uid' in identity ? `（以工作台账户 uid ${identity.uid} 读取，不带附加组）` : '';
    throw new Error(`读取工作台数据库 ${database} 失败${as}：${reason}`);
  }
  const dumped = JSON.parse(read.stdout) as { pairs: string[]; accounts: string[] };
  const parse = (rows: string[]): unknown[] => rows.map(row => { try { return JSON.parse(row) as unknown; } catch { return null; } });
  const pairs = parse(dumped.pairs);
  return { pairs: pairs.filter(isRecord), accounts: parse(dumped.accounts).filter(isRecord), env, database, data, unreadablePairs: pairs.filter(item => !isRecord(item)).length };
}

/**
 * Prints the credential key and the rows of the two tables the oil import needs; run with no environment, as the
 * workbench data directory's owner. The workbench's own rule for reading hub.sqlite from outside (contract-probes workbench-accounts.ts,
 * LESSONS L063): an unfinished rollback journal is refused; pending WAL pages are read only while the workbench runs (its
 * -shm is there, so nothing new is created), and without them the file is opened immutable. A refusal is a code on stdout.
 */
const DUMP_HUB = sourceWorkerImport + `import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [hub, keyFile, root] = process.argv.slice(1);
const out = value => process.stdout.write(JSON.stringify(value));
try {
  withDatabasePath(root, hub, path => {
    const size = suffix => { try { return statSync(path + suffix).size; } catch (error) { if (error && error.code === 'ENOENT') return null; throw error; } };
    const pending = Boolean(size('-wal')), shared = size('-shm') !== null;
    if (size('-journal')) out({ refused: 'journal' });
    else if (pending && !shared) out({ refused: 'wal' });
    else {
      const key = sourceBytes(root, keyFile, 32);
      if (key.length !== 32) out({ refused: 'key' });
      else {
        // immutable (no locking, no change detection) only when nothing can be writing: no WAL content and no -shm. A
        // running workbench keeps -shm even right after a checkpoint empties the WAL; then a normal read-only open.
        const db = new DatabaseSync(pending || shared ? path : pathToFileURL(path).href + '?immutable=1', { readOnly: true });
        try {
          db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=750');
          const has = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
          const accounts = has('execution_accounts') ? db.prepare('SELECT * FROM execution_accounts ORDER BY exchange').all()
            .map(row => ({ exchange: row.exchange, revision: row.revision, credentials: row.credentials ?? null, account_mode: row.account_mode, identity: row.identity ?? null })) : [];
          const rules = has('execution_auto_rules') ? db.prepare('SELECT enabled, config, state FROM execution_auto_rules ORDER BY created_at, rowid').all()
            .map(row => ({ enabled: row.enabled, config: row.config, state: row.state })) : [];
          // Unfinished jobs only (the workbench's FINAL_EXECUTION: completed, stopped); a row that is not JSON is kept so
          // it counts as unreadable. CASE keeps json_extract off invalid rows.
          const jobs = has('execution_jobs') ? db.prepare("SELECT id, json FROM execution_jobs WHERE CASE WHEN json_valid(json) THEN coalesce(json_extract(json,'$.status'),'') NOT IN ('completed','stopped') ELSE 1 END ORDER BY rowid").all()
            .map(row => ({ id: row.id, json: row.json })) : [];
          out({ key: key.toString('base64'), accounts, rules, jobs });
        } finally { db.close(); }
      }
    }
  });
} catch (error) { process.stderr.write(String(error && error.message || error).split('\\n')[0]); process.exitCode = 1; }`;

const DECRYPT_FAILED = 'decrypt_failed';
/**
 * The workbench's credential cipher (server/runtime/credentials.mjs): base64 of iv(12) + tag(16) + AES-256-GCM ciphertext
 * of a JSON value. Any failure is one fixed error, so nothing of the ciphertext or the plaintext reaches a message.
 */
export function decryptCredential(key: Buffer, blob: string): unknown {
  try {
    const buffer = Buffer.from(blob, 'base64');
    if (key.length !== 32 || buffer.length < 29) throw new Error(DECRYPT_FAILED);
    const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
  } catch { throw new Error(DECRYPT_FAILED); }
}

const ACCOUNT_ID = /^[0-9A-Za-z_-]{1,64}$/;
const MODE_TEXT = /^[a-z][a-z0-9-]{0,31}$/;

/** The Binance/Bybit/OKX rows of execution_accounts as import candidates; other venues are not this service's. OKX keys carry a passphrase. */
export function oilCandidates(key: Buffer, rows: readonly unknown[]): OilCandidate[] {
  const candidates: OilCandidate[] = [];
  for (const row of rows) {
    if (!isRecord(row) || typeof row.exchange !== 'string' || !(CEX_VENUES as readonly string[]).includes(row.exchange)) continue;
    const venue = row.exchange as CexVenue;
    const accountMode = typeof row.account_mode === 'string' && MODE_TEXT.test(row.account_mode) ? row.account_mode : null;
    const accountId = typeof row.identity === 'string' && ACCOUNT_ID.test(row.identity) ? row.identity : null;
    const credentialVersion = typeof row.revision === 'number' && Number.isSafeInteger(row.revision) && row.revision >= 1 ? row.revision : null;
    const base = { venue, accountMode, accountId, credentialVersion };
    const refuse = (problem: string): void => { candidates.push({ ...base, credentials: null, problem }); };
    if (row.credentials === null || row.credentials === '') { refuse('工作台未连接该执行账户'); continue; }
    if (typeof row.credentials !== 'string') { refuse('工作台的凭据记录格式错误'); continue; }
    let value: unknown;
    try { value = decryptCredential(key, row.credentials); } catch { refuse('凭据无法解密（credentials.key 与 hub.sqlite 不匹配，或记录已损坏）'); continue; }
    if (!isRecord(value) || value.purpose !== 'execution') { refuse('凭据用途不是执行账户（purpose 须为 execution），不导入'); continue; }
    if (value.exchange !== venue) { refuse('凭据所属交易所与记录不一致，不导入'); continue; }
    const credentials = { apiKey: value.apiKey, apiSecret: value.apiSecret, ...(venue === 'okx' ? { passphrase: value.passphrase } : {}) } as LiveCredentials;
    if (!validCredentials(credentials)) { refuse('凭据里的 API 密钥不完整或格式无效'); continue; }
    if (venue === 'okx' && !validPassphrase(credentials.passphrase)) { refuse('凭据里的 OKX Passphrase 缺失或格式无效（本服务只接受 8–128 个可打印 ASCII 字符、首尾不是空格）'); continue; }
    if (credentialVersion === null) { refuse('工作台记录的凭据版本无效（须为正整数）'); continue; }
    if (accountMode === null || !ACCOUNT_MODES[venue].includes(accountMode)) {
      refuse(`账户模式${accountMode ? ` ${accountMode} ` : '未知，'}不支持：Binance 只支持 standard / portfolio-margin，Bybit 只支持 unified，OKX 只支持 cross / isolated`); continue;
    }
    if (accountId === null) { refuse('工作台没有记录该账户的身份（UID），须先在工作台重新验证该执行账户再导入'); continue; }
    candidates.push({ ...base, credentials: { apiKey: credentials.apiKey, apiSecret: credentials.apiSecret, ...(venue === 'okx' ? { passphrase: credentials.passphrase } : {}) }, problem: null });
  }
  return candidates;
}

/** The auto rules as the workbench reads them (trading-auto.mjs parse): live unless state.mode is observe, enabled only then. */
export function oilRules(rows: readonly unknown[]): { rules: OilRule[]; unreadable: number } {
  const rules: OilRule[] = [];
  let unreadable = 0;
  for (const row of rows) {
    let config: unknown, state: unknown;
    try { if (!isRecord(row)) throw new Error(); config = JSON.parse(String(row.config)); state = JSON.parse(String(row.state)); } catch { unreadable++; continue; }
    if (!isRecord(row) || !isRecord(config) || !isRecord(state)) { unreadable++; continue; }
    const venue = typeof config.exchange === 'string' ? config.exchange : null;
    const title = typeof config.name === 'string' && config.name.trim() ? config.name.trim() : `${venue ?? '未知交易所'} 原油价差`;
    rules.push({ name: printable(title).slice(0, 60), venue, oil: config.market === 'oil', live: state.mode !== 'observe' && Boolean(row.enabled), active: ['opening', 'closing', 'review'].includes(state.phase as string) });
  }
  return { rules, unreadable };
}

/** Unfinished workbench jobs (trading-execution.mjs: plan.legs[] and totals[] carry `exchange`); a job without any is unreadable. */
export function workbenchJobs(rows: readonly unknown[]): { jobs: WorkbenchJob[]; unreadable: number } {
  const jobs: WorkbenchJob[] = [];
  let unreadable = 0;
  for (const row of rows) {
    let job: unknown;
    try { if (!isRecord(row)) throw new Error(); job = JSON.parse(String(row.json)); } catch { unreadable++; continue; }
    if (!isRecord(row) || !isRecord(job)) { unreadable++; continue; }
    const legs = [...(isRecord(job.plan) && Array.isArray(job.plan.legs) ? job.plan.legs : []), ...(Array.isArray(job.totals) ? job.totals : [])];
    const venues = [...new Set(legs.filter(isRecord).map(leg => leg.exchange).filter((venue): venue is string => typeof venue === 'string'))];
    if (!venues.length) { unreadable++; continue; }
    jobs.push({ id: printable(String(row.id)).slice(0, 64), status: typeof job.status === 'string' ? printable(job.status).slice(0, 20) : '未知状态', venues });
  }
  return { jobs, unreadable };
}

/** Reads the workbench's execution accounts and auto rules without writing to hub.sqlite; the key never leaves this call. */
export function readWorkbenchOil(data: string): OilSource {
  if (!isAbsolute(data)) throw new Error(`工作台数据目录须为绝对路径：${data}`);
  const hub = join(data, 'hub.sqlite'), keyFile = join(data, 'credentials.key');
  for (const [path, name] of [[hub, '数据库'], [keyFile, '凭据密钥']] as const) {
    const stat = sourceEntry(data, path);
    if (!stat) throw new Error(`没有找到工作台的${name} ${path}；工作台数据目录不在默认位置时用 --workbench-data 指定`);
    if (!stat.isFile()) throw new Error(`工作台的${name} ${path} 不是普通文件（符号链接等），不读取`);
  }
  const identity = workbenchIdentity(data);
  const read = spawnSync(process.execPath, ['--input-type=module', '-e', DUMP_HUB, '--', hub, keyFile, data], {
    cwd: '/', env: {}, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024, ...identity,
  });
  const as = 'uid' in identity ? `（以工作台账户 uid ${identity.uid} 读取，不带附加组）` : '';
  if (read.error || read.status !== 0) {
    const reason = printable(read.error?.message ?? (read.stderr.trim() || `退出码 ${read.status ?? read.signal}`)).slice(0, 200);
    throw new Error(`读取工作台执行账户 ${hub} 失败${as}：${reason}`);
  }
  let dumped: { refused?: string; key?: string; accounts?: unknown[]; rules?: unknown[]; jobs?: unknown[] };
  try { dumped = JSON.parse(read.stdout) as typeof dumped; } catch { throw new Error(`读取工作台执行账户 ${hub} 失败${as}：输出无法解析`); }
  if (dumped.refused === 'journal') throw new Error(`${hub} 有未完成的回滚日志（-journal），不读取；等工作台写完（或重启工作台）后再导入`);
  if (dumped.refused === 'wal') throw new Error(`${hub} 有未合并的 WAL 而工作台未在运行，不读取；先启动工作台（它会合并 WAL）再导入`);
  if (dumped.refused === 'key') throw new Error(`${keyFile} 长度不是 32 字节，不是工作台的凭据密钥`);
  if (typeof dumped.key !== 'string' || !Array.isArray(dumped.accounts) || !Array.isArray(dumped.rules) || !Array.isArray(dumped.jobs)) throw new Error(`读取工作台执行账户 ${hub} 失败${as}：输出格式错误`);
  const key = Buffer.from(dumped.key, 'base64');
  try {
    const { rules, unreadable } = oilRules(dumped.rules);
    const { jobs, unreadable: unreadableJobs } = workbenchJobs(dumped.jobs);
    return { hub, accounts: oilCandidates(key, dumped.accounts), rules, unreadableRules: unreadable, jobs, unreadableJobs };
  } finally { key.fill(0); }
}

/** A synced private temporary file next to `path`, to be renamed over it. */
function stage(path: string, text: string, owner?: FileOwner): string {
  const temporary = `${path}.import.${process.pid}`;
  // Run as root on its own, the file keeps the owner of the one it replaces (or of the directory), not root's; the page's
  // helper names the service account, so a key file it creates is readable by the service.
  const reference = owner ?? statSync(present(path) ? path : dirname(path));
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    if (process.getuid?.() === 0) fchownSync(fd, reference.uid, reference.gid);
    writeSync(fd, text); fsyncSync(fd);
  } catch (error) { closeSync(fd); rmSync(temporary, { force: true }); throw error; }
  closeSync(fd);
  return temporary;
}

/** Present without following a link: a dangling link counts, so it is refused rather than replaced. */
const present = (path: string): boolean => { try { lstatSync(path); return true; } catch { return false; } };

/** The text written for one of the two files. */
export const fileText = (value: Json): string => JSON.stringify(value, null, 2) + '\n';

/**
 * Replaces both files, or neither: when the config cannot be replaced the key file goes back as it was, the same inode
 * with its owner and mode. Temporary files (they hold keys) never stay behind. Takes the exact text, so the helper can
 * put back what was there before an import byte for byte.
 */
export interface FileOwner { uid: number; gid: number }

export function writeBoth(secretsFile: string, secrets: string, configFile: string, config: string, owner?: FileOwner): void {
  const previous = present(secretsFile) ? `${secretsFile}.import-old.${process.pid}` : null;
  const staged: string[] = [];
  try {
    staged.push(stage(secretsFile, secrets, owner));
    staged.push(stage(configFile, config, owner));
    if (previous) linkSync(secretsFile, previous);
    renameSync(staged[0]!, secretsFile);
    try { renameSync(staged[1]!, configFile); } catch (error) {
      if (previous) renameSync(previous, secretsFile); else rmSync(secretsFile, { force: true });
      throw error;
    }
  } finally {
    for (const file of staged) rmSync(file, { force: true });
    if (previous) rmSync(previous, { force: true });
  }
}

/** Puts both files back to the text they had before an import; null means the file was not there. */
export function restoreFiles(files: Pick<ExistingFiles, 'configFile' | 'secretsFile' | 'text'>, owner?: FileOwner): void {
  const { configFile, secretsFile, text } = files;
  // Config first: an import only adds accounts, so the old config never names one the newer key file lacks, and a stop
  // between the two leaves files the service still starts on.
  if (text.config === null) rmSync(configFile, { force: true }); else replaceOne(configFile, text.config, owner);
  if (text.secrets === null) rmSync(secretsFile, { force: true }); else replaceOne(secretsFile, text.secrets, owner);
}

export function replaceOne(path: string, text: string, owner?: FileOwner): void {
  const staged = stage(path, text, owner);
  try { renameSync(staged, path); } finally { rmSync(staged, { force: true }); }
}

/** Reads one of this service's files as JSON; a parse error never quotes the text (it holds keys). */
function readText(path: string, name: string): string {
  if (lstatSync(path).isSymbolicLink()) throw new Error(`${name} ${path} 是符号链接，不自动改写；请换成普通文件或手动合并`);
  const text = readBounded(path, 64 * 1024, stat => {
    if (stat.nlink !== 1) throw new Error(`${name} 的硬链接数须为 1，不自动改写`);
  });
  if (text === null) throw new Error(`${name} 不存在`);
  return text;
}

/** Root writers may replace service keys only. A custom file owned by a different user needs
 * a root-owned config that explicitly names it. Also applies when settling a previous import. */
export function checkSecretsTarget(configFile: string, secretsFile: string): void {
  const dir = dirname(configFile), name = secretsFile.slice(dir.length + 1);
  if (!isAbsolute(secretsFile) || resolve(secretsFile) !== secretsFile) throw new Error('密钥文件使用了路径别名，不自动改写');
  if (dirname(secretsFile) !== dir) throw new Error(`现有 secretsFile 不在 ${dir} 下，不自动改写；请手动合并`);
  if (!name || name.startsWith('.') || /[\x00-\x1f\x7f]/u.test(name) || ['config.json', 'login-password', 'environment', 'config.example.json', 'secrets.example.json'].includes(name) || /\.import(?:-old)?\./u.test(name))
    throw new Error('密钥文件须使用独立文件名，不能使用配置目录中的保留名称');
  const target = lstatSync(secretsFile, { throwIfNoEntry: false });
  if (target?.isSymbolicLink()) throw new Error('现有密钥文件是符号链接，不自动改写；请换成普通文件或手动合并');
  if (target && (!target.isFile() || target.nlink !== 1)) throw new Error('密钥文件须为普通文件，不能使用符号链接或多个硬链接');
  if (name !== 'secrets.json' && target && process.getuid?.() === 0) {
    const config = lstatSync(configFile);
    if (config.uid === 0 ? ((config.mode | target.mode) & 0o022) !== 0 : target.uid !== config.uid)
      throw new Error('服务配置不能接管其他账户的自定义密钥文件');
  }
}

/** This service's files as they are now: parsed for planning, and the exact text for putting them back. */
export interface ExistingFiles {
  configFile: string;
  secretsFile: string;
  /** Null on a first setup (no config.json). */
  existing: { config: Json; secrets: Json } | null;
  /** The text of each file that exists, null for one that does not. */
  text: { config: string | null; secrets: string | null };
}

export function readExisting(configPath: string): ExistingFiles {
  if (!isAbsolute(configPath)) throw new Error('需要 --config <本项目 config.json 的绝对路径>');
  const configFile = resolve(configPath), confDir = dirname(configFile);
  let secretsFile = join(confDir, 'secrets.json');
  if (present(configFile)) {
    const configText = readText(configFile, '现有 config.json');
    const config = parsePrivateJson(configText, '现有 config.json');
    if (!isRecord(config) || typeof config.secretsFile !== 'string') throw new Error('现有 config.json 无法读取 secretsFile');
    secretsFile = config.secretsFile;
    // Only a key file of this directory is rewritten; one elsewhere (say the workbench's) is left alone.
    checkSecretsTarget(configFile, secretsFile);
    const secretsText = present(secretsFile) ? readText(secretsFile, '现有密钥文件') : null;
    const secrets = secretsText === null ? { accounts: {} } : parsePrivateJson(secretsText, '现有密钥文件');
    if (!isRecord(secrets)) throw new Error('现有密钥文件不是 JSON 对象');
    return { configFile, secretsFile, existing: { config, secrets }, text: { config: configText, secrets: secretsText } };
  }
  if (present(secretsFile)) throw new Error(`${secretsFile} 已存在但没有 config.json；请先确认它的内容，移走后再导入`);
  return { configFile, secretsFile, existing: null, text: { config: null, secrets: null } };
}

/** The workbench's token with this service's state; that state failing to be looked at leaves the decision to the writer. */
export function variationalInput(source: MonitorVariationalSource, dataDir: string, inspect: (dir: string) => ServiceVariational = inspectVariationalAsService): VariationalInput {
  if (source.token === null) return { source, current: null, currentError: null };
  try { return { source, current: inspect(dataDir), currentError: null }; }
  catch (error) { return { source, current: null, currentError: error instanceof Error ? error.message : String(error) }; }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, 'workbench-env': { type: 'string' }, 'workbench-data': { type: 'string' }, pairs: { type: 'string' }, oil: { type: 'boolean' }, options: { type: 'boolean' },
    monitor: { type: 'boolean' }, 'monitor-alerts': { type: 'boolean' }, 'monitor-variational': { type: 'boolean' }, 'monitor-settings': { type: 'boolean' }, 'monitor-paper': { type: 'boolean' }, asset: { type: 'boolean' }, 'asset-owner': { type: 'string' }, 'data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' },
    crossex: { type: 'boolean' }, ondo: { type: 'boolean' },
  } });
  // --monitor-alerts brings the monitor along: the tiers only run with it.
  const withAlerts = values['monitor-alerts'] === true, withVariational = values['monitor-variational'] === true, withPaper = values['monitor-paper'] === true;
  const withSettings = values['monitor-settings'] === true;
  const withOil = values.oil === true, withOptions = values.options === true, withMonitor = values.monitor === true || withAlerts || withVariational || withPaper || withSettings, withAsset = values.asset === true;
  const withCrossex = values.crossex === true, withOndo = values.ondo === true;
  const modules = withOil || withOptions || withMonitor || withAsset || withCrossex || withOndo;
  const assetOwner = values['asset-owner'], dataDir = values['data-dir'];
  if (assetOwner !== undefined && !withAsset) throw new Error('--asset-owner 须和 --asset 一起使用');
  if (assetOwner !== undefined && !ASSET_OWNER.test(assetOwner)) throw new Error('--asset-owner 须为工作台资产用户名（1–64 个字符，字母、数字或 . _ @ -，以字母或数字开头）');
  if (withAsset && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--asset 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withAlerts && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-alerts 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withVariational && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-variational 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withSettings && (!dataDir || !isAbsolute(dataDir))) throw new Error('--monitor-settings 需要 --data-dir 指定本服务数据目录');
  if (withPaper && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-paper 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withCrossex && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--crossex 需要 --data-dir <本服务数据目录的绝对路径>');
  // --oil / --options / --monitor / --asset alone bring their part only; pairs come along when named.
  const only = values.pairs ? values.pairs.split(',').map(item => item.trim()).filter(Boolean) : modules ? [] : undefined;
  const envFile = values['workbench-env'] ?? WORKBENCH_ENV;
  const source = readWorkbench(envFile, values['workbench-data'], { asterOptional: modules && (only?.length ?? 0) === 0 });
  const oilSource = withOil ? readWorkbenchOil(source.data) : undefined;
  const optionsSource = withOptions ? await resolveOptionsAccount(readWorkbenchOptions(envFile, source.data)) : undefined;
  const monitorSource = withMonitor ? readWorkbenchMonitor(source.data) : undefined;
  const alertsSource = withAlerts ? readWorkbenchAlerts(source.data) : undefined;
  const variationalSource = withVariational ? variationalInput(readWorkbenchVariational(source.data), dataDir!) : undefined;
  const settings = withSettings ? inspectPerpetualImport(source.data, dataDir!) : undefined;
  const paperSource = withPaper ? paperInput(readWorkbenchPaper(source.data), dataDir!) : undefined;
  const assetSource = withAsset ? readWorkbenchAsset(source.data, dataDir!, assetOwner === undefined ? {} : { owner: assetOwner }) : undefined;
  const crossexSource = withCrossex ? readWorkbenchCrossex(source.data) : undefined;
  const ondoSource = withOndo ? readWorkbenchOndo(source.data) : undefined;
  const { configFile, secretsFile, existing } = readExisting(values.config ?? '');

  const plan = planImport(source, existing, { secretsFile, ...(only ? { only } : {}), ...(oilSource ? { oil: oilSource } : {}), ...(optionsSource ? { options: optionsSource } : {}),
    ...(monitorSource ? { monitor: monitorSource } : {}), ...(alertsSource ? { monitorAlerts: alertsSource } : {}), ...(variationalSource ? { monitorVariational: variationalSource } : {}), ...(paperSource ? { monitorPaper: paperSource } : {}), ...(assetSource ? { asset: assetSource } : {}), ...(assetOwner === undefined ? {} : { assetOwner }),
    ...(crossexSource ? { crossex: crossexSource } : {}), ...(ondoSource ? { ondo: ondoSource } : {}) });
  const out = (line: string): void => { process.stdout.write(line + '\n'); };
  if (!modules || (only?.length ?? 0) > 0) out(`工作台数据库：${source.database}（只读）`);
  if (oilSource) out(`工作台执行账户：${oilSource.hub}（只读）`);
  if (optionsSource) out(`工作台期权状态：${optionsSource.stateFile}（只读）`);
  if (assetSource) out(`工作台资产账本：${assetSource.ledger}（只读）`);
  if (crossexSource) out(`工作台 CrossEx 数据库：${crossexSource.database}（只读）`);
  for (const line of plan.added) out(`导入配对 ${line}`);
  for (const line of plan.skipped) out(`跳过 ${line}`);
  for (const item of plan.oil) out(item.status === 'added' ? `导入原油执行账户 ${item.detail}` : `跳过原油执行账户 ${VENUE_NAMES[item.venue]}${item.accountId ? ` ${item.accountId}` : ''}：${item.detail}`);
  if (plan.options) out(plan.options.status === 'added' ? `导入期权账户 ${plan.options.detail}` : `跳过期权账户${plan.options.accountId ? ` ${plan.options.accountId}` : ''}：${plan.options.detail}`);
  if (plan.monitor) out(plan.monitor.status === 'added' ? `启用行情监控 ${plan.monitor.detail}` : `跳过行情监控：${plan.monitor.detail}`);
  if (plan.monitorAlerts) {
    out(plan.monitorAlerts.status === 'added' ? `导入行情告警：${plan.monitorAlerts.detail}` : `跳过行情告警：${plan.monitorAlerts.detail}`);
    for (const entry of plan.monitorAlerts.markets) for (const line of entry.problem ? [`未导入：${entry.problem}`] : entry.notes) out(`  ${ALERT_SPECS[entry.market].title}告警 ${line}`);
    if (plan.monitorAlerts.robot.problem && !plan.monitorAlerts.robot.imported) out(`  机器人未导入：${plan.monitorAlerts.robot.problem}`);
  }
  if (plan.monitorVariational) out(plan.monitorVariational.status === 'added' ? plan.monitorVariational.detail : `跳过 Var token：${plan.monitorVariational.detail}`);
  if (settings) for (const detail of settings.preview.details) out('合约价差设置：' + detail);
  if (plan.monitorPaper) out(plan.monitorPaper.status === 'added' ? plan.monitorPaper.detail : `跳过持仓记录：${plan.monitorPaper.detail}`);
  if (plan.asset) {
    out(plan.asset.status === 'added' ? `导入资产账本 ${plan.asset.detail}` : `跳过资产账本：${plan.asset.detail}`);
    // Which user's ledger is not guessed: nothing is written until one is named.
    if (plan.asset.status !== 'added' && assetOwner === undefined && plan.asset.owners.length > 1) throw new Error(`工作台资产账本有多个用户（${plan.asset.owners.map(item => item.owner).join('、')}${plan.asset.more ? ` 等 ${plan.asset.owners.length + plan.asset.more} 个` : ''}），请用 --asset-owner <用户> 指定，未改动任何文件`);
  }
  if (plan.crossex) out(plan.crossex.status === 'added' ? `导入 CrossEx 账户 ${plan.crossex.detail}` : `跳过 CrossEx 账户${plan.crossex.accountId ? ` ${plan.crossex.accountId}` : ''}：${plan.crossex.detail}`);
  if (plan.ondo) out(plan.ondo.status === 'added' ? `导入 ${plan.ondo.detail}` : `跳过 Ondo 挂单奖励：${plan.ondo.detail}`);
  for (const line of plan.notes) out(line);
  const oilAdded = plan.oil.filter(item => item.status === 'added').length, optionsAdded = plan.options?.status === 'added';
  const monitorAdded = plan.monitor?.status === 'added', assetAdded = plan.asset?.status === 'added', alertsAdded = plan.monitorAlerts?.status === 'added', variationalAdded = plan.monitorVariational?.status === 'added', crossexAdded = plan.crossex?.status === 'added';
  const paperAdded = plan.monitorPaper?.status === 'added', ondoAdded = plan.ondo?.status === 'added';
  if (plan.added.length === 0 && oilAdded === 0 && !optionsAdded && !monitorAdded && !assetAdded && !alertsAdded && !variationalAdded && !paperAdded && !crossexAdded && !ondoAdded && !settings?.preview.available) {
    const what = only?.length || !modules ? '配对' : [withOil ? '原油执行账户' : '', withOptions ? '期权账户' : '', withMonitor ? `行情监控${[withAlerts ? '告警' : '', withVariational ? 'Var token' : '', withPaper ? '持仓记录' : ''].filter(Boolean).map(part => `与${part}`).join('')}` : '', withAsset ? '资产账本' : '', withCrossex ? 'CrossEx 账户' : '', withOndo ? 'Ondo 挂单奖励' : ''].filter(Boolean).join('或');
    if (!existing) throw new Error(only?.length || !modules ? '工作台里没有可导入的配对（需开启保证金平衡、配好主账户凭据前缀且凭据齐全），未生成配置' : `工作台里没有可导入的${what}，未生成配置`);
    out(`没有新的${what}，配置未改动`);
    return;
  }
  if (values['dry-run']) { out('试运行：未写入任何文件'); return; }
  // The ledger first: when it fails nothing is changed; once written it is whole and stays, whatever becomes of the config.
  if (plan.ledger) {
    const last = await writeLedgerAsService(dataDir!, plan.ledger);
    out(`已写入资产账本 ${join(dataDir!, 'asset.sqlite')}：用户 ${last.owner}，资产 ${last.assets} 条、快照 ${last.snapshots} 条`);
    for (const line of connectionLines(last.connections)) out(line);
  }
  // Then the tiers, likewise before the files: the running service applies them within 10 s, a restarted one at start.
  if (plan.alertWrite) out(`已写入${alertsLine(writeMonitorAlertsAsService(dataDir!, plan.alertWrite))}，行情监控运行后 10 秒内生效`);
  // Then the token: the writer decides again against the file as it is now; the running monitor takes it on its next read.
  if (plan.variationalWrite) {
    const written = writeVariationalAsService(dataDir!, plan.variationalWrite.token);
    out(written.written ? `已写入${variationalLine(written)}，行情监控下一次读取即用它` : `未写入 Var token：${written.reason ?? '写入时判断不需要'}`);
  }
  // Then the paper records: the writer plans them again against this service's files and leaves them pending; the running
  // monitor merges them on its next check (perpetual-paper-store.ts), a restarted one at start.
  if (plan.paperWrite) {
    const written = writePaperAsService(dataDir!, plan.paperWrite.state);
    out(written.written ? `已写入${paperLine(written)}（待载入文件），行情监控下一次检查时载入（合约价差采集关闭时在下次开启时）` : `未写入持仓记录：${written.reason ?? '写入时判断不需要'}`);
  }
  // The CrossEx page settings last, also before the files; an existing crossex.sqlite keeps its own.
  if (plan.crossexSettings) out(writeCrossexSettingsAsService(dataDir!, plan.crossexSettings) ? `已把工作台 CrossEx 页面设置写入 ${join(dataDir!, 'crossex.sqlite')}` : '本服务的 crossex.sqlite 已有页面设置，保留不变');
  if (settings?.preview.available) for (const detail of stagePerpetualImport(dataDir!, settings.states)) out(detail);
  if (filesUnchanged(plan, existing)) {
    out(plan.ledger ? '配置未改动（资产账本已启用，只重新导入了账本；服务无需重启，页面下次读取即是新账本）' : '配置未改动，服务无需重启');
    return;
  }
  // Keys first, so the config never names a key file that lacks its accounts.
  writeBoth(secretsFile, fileText(plan.secrets), configFile, fileText(plan.config));
  const what = [plan.added.length ? '导入的配对登记为停用，在工作台删除该配对后到本项目页面启用' : '', oilAdded ? '原油执行账户已写入，服务启动后页面出现「原油」标签' : '', optionsAdded ? '期权账户已写入，服务启动后页面出现「期权」标签' : '',
    monitorAdded ? '行情监控已写入，服务启动后页面出现「行情监控」标签' : '', assetAdded && existing?.config.asset === undefined ? '资产账本已启用，服务启动后页面出现「资产」标签' : '',
    plan.monitorAlerts?.robot.changes ? '行情告警机器人已写入 secrets.json 的 feishuMonitor，服务重启后生效' : '',
    crossexAdded ? 'CrossEx 账户已写入，服务启动后页面出现「CrossEx」标签；导入后在工作台 CrossEx 设置页断开账户' : '',
    ondoAdded ? 'Ondo 挂单奖励已写入，服务重启后页面出现「Ondo 挂单奖励」标签' : ''].filter(Boolean).join('；');
  out(`已写入 ${configFile} 与 ${secretsFile}；${what}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => { process.stderr.write(`导入失败：${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
