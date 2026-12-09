// Brings the workbench's modules over into this service's two operator files, so a switch does not start from
// hand-copied settings. It only reads the workbench's data directory (located through /etc/project-aggregation.env
// DATA_DIR, or --workbench-data) and the files of the modules asked for. Nothing is sent to the workbench. The ASTER
// margin-balance pairs no longer come over (docs/pair-removal.md); a `pairs` block already in config.json is kept as it is.
//
// With --oil it brings the workbench's Binance/Bybit/OKX execution accounts over for the oil module: <data>/hub.sqlite
// execution_accounts, decrypted with <data>/credentials.key (read as the workbench data directory's owner).
//
// With --options it brings the workbench Greeks module's Bybit key and risk settings over (import-options.ts); it
// reads the module's .env and engine_state.json and asks Bybit once for the key's account UID.
//
// With --monitor it turns the read-only market monitor on (config.json `monitor`, default share counts), and with --asset
// it brings one user's asset ledger over from <data>/modules/asset/ledger.sqlite into <--data-dir>/asset.sqlite
// (import-modules.ts); the ledger is written first, as the data directory's owner, then the config.
//
//   node import-workbench.ts --config /etc/trading-platform/config.json [--workbench-env FILE] [--workbench-data DIR]
//                            [--oil] [--options] [--monitor] [--asset [--asset-owner USER]] [--data-dir DIR] [--dry-run]
//
// An existing config.json is extended: what it has stays as it is, and an oil venue it already names keeps its settings.
// Output names account names and masked account ids only; keys, ciphertext and webhooks never appear in it.
import { operatorEnv, sourceEntry, sourceWorkerImport, workbenchIdentity } from './workbench-source.ts';
import { inspectPerpetualImport, stagePerpetualImport } from './import-perpetual-settings.ts';
import { spawnSync } from 'node:child_process';
import { closeSync, fchownSync, fsyncSync, linkSync, lstatSync, openSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import type { AsterCredentials } from '../aster/client.ts';
import { ACCOUNT_MODES, CEX_VENUES, VENUE_NAMES, type CexVenue, type Venue } from '../contracts.ts';
import { parsePrivateJson } from '../live/setup.ts';
import { readBounded } from './handoff-file.ts';
import { decryptCredential, readerIdentity } from './import-shared.ts';
export { decryptCredential, readerIdentity };
import { validCredentials, validPassphrase, type LiveCredentials } from '../live/values.ts';
import { assertDistinctSigners, parseServiceConfig, parseServiceSecrets } from './config.ts';
import { parseOilSecrets } from './oil-config.ts';
import { planOptions, readWorkbenchOptions, resolveOptionsAccount, type OptionsItem, type OptionsSource } from './import-options.ts';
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

type Json = Record<string, unknown>;

/** Workbench names go to a root terminal: control and format characters are dropped. */
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}]/gu, '');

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
export interface ImportPlan {
  config: Json;
  secrets: Json;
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
  notes: string[];
}
/** The workbench's Var token and this service's (or why that could not be looked at), for planImport. */
export interface VariationalInput { source: MonitorVariationalSource; current: ServiceVariational | null; currentError: string | null }
/** The workbench parts an import may bring over; each is absent when not asked for. */
export interface ImportSources { oil?: OilSource; options?: OptionsSource; monitor?: MonitorSource; monitorAlerts?: MonitorAlertsSource; monitorVariational?: VariationalInput; monitorPaper?: PaperInput; asset?: AssetSource }

const isRecord = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Works out the files after the import. `existing` is the current config.json and secrets.json (raw JSON), or null on a
 * first setup. Throws when the existing files fail this service's checks: the caller then writes nothing. What the
 * existing config.json has besides the parts brought over (a retired `pairs` block, budget.adlReserve) stays as it is.
 */
export function planImport(existing: { config: Json; secrets: Json } | null, options: ImportSources & { secretsFile: string; assetOwner?: string }): ImportPlan {
  const config: Json = existing ? structuredClone(existing.config) : { secretsFile: options.secretsFile };
  const secrets: Json = existing ? structuredClone(existing.secrets) : { accounts: {} };
  if (!isRecord(secrets.accounts)) throw new Error('现有密钥文件的 accounts 不是对象');
  const notes: string[] = [];

  // The existing keys are checked once (every signer derived, about 20 ms a key). The oil venues' keys are allowed in the
  // key file only when config.json names oil accounts (an invalid oil block is the existing-config check's to report below).
  let known: Map<string, AsterCredentials>;
  let oilVenues: Venue[] = [], hasOptions = false;
  try { const parsed = parseServiceConfig(config); oilVenues = parsed.oil?.accounts.map(account => account.venue) ?? []; hasOptions = parsed.options !== undefined; } catch { oilVenues = []; }
  try { known = new Map(parseServiceSecrets(secrets, [], oilVenues, hasOptions).accounts); }
  catch (error) { throw new Error(`现有密钥文件未通过检查，先修好再导入：${error instanceof Error ? error.message : String(error)}`); }
  /** Throws when this service would not start on these files: its config checks, with the signers already in hand. */
  const fits = (candidate: Json): void => { assertDistinctSigners(parseServiceConfig(candidate), { accounts: known }); };
  // A config the service rejects now is not extended.
  if (existing) {
    try { fits(config); } catch (error) { throw new Error(`现有配置未通过检查，先修好再导入：${error instanceof Error ? error.message : String(error)}`); }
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
  // Each part passed the checks with everything before it, and every key was derived once, so the result passes.
  return { config, secrets, oil, options: optionsItem, monitor: monitorItem, asset: asset?.item ?? null, ledger: asset?.write ?? null, monitorAlerts: alerts?.item ?? null, alertWrite: alerts?.write ?? null, monitorVariational: variational?.item ?? null, variationalWrite: variational?.write ?? null,
    monitorPaper: paper?.item ?? null, paperWrite: paper?.write ?? null,
    notes };
}

/**
 * Whether the plan leaves both files as they are (a ledger imported again with nothing else new): then they are not
 * rewritten and the service not restarted.
 */
export function filesUnchanged(plan: Pick<ImportPlan, 'config' | 'secrets'>, existing: { config: Json; secrets: Json } | null): boolean {
  if (!existing) return false;
  return JSON.stringify(plan.config) === JSON.stringify(existing.config) && JSON.stringify(plan.secrets) === JSON.stringify(existing.secrets);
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
 * What the page shows before anything is written: the oil and options accounts, the monitor and the ledger, planned
 * once against the existing files. Throws when the existing files fail their checks: nothing could be imported then.
 */
export function previewImport(existing: { config: Json; secrets: Json } | null, options: ImportSources & { secretsFile: string }): { oil: OilItem[]; options: OptionsItem | null; monitor?: MonitorItem; monitorAlerts?: MonitorAlertsItem; monitorVariational?: MonitorVariationalItem; monitorPaper?: MonitorPaperItem; asset?: AssetItem; notes: string[] } {
  const base = planImport(existing, options);
  return { oil: base.oil, options: base.options, ...(base.monitor ? { monitor: base.monitor } : {}), ...(base.monitorAlerts ? { monitorAlerts: base.monitorAlerts } : {}), ...(base.monitorVariational ? { monitorVariational: base.monitorVariational } : {}), ...(base.monitorPaper ? { monitorPaper: base.monitorPaper } : {}), ...(base.asset ? { asset: base.asset } : {}),
    notes: base.notes };
}

/** The workbench data directory as the workbench finds it: --workbench-data, else DATA_DIR of its environment file. */
export function readWorkbench(envFile: string, dataDir: string | undefined): { data: string } {
  const shared = operatorEnv(envFile);
  const base = parseEnv(shared.text ?? '');
  const data = dataDir ?? base.DATA_DIR ?? WORKBENCH_DATA;
  if (!isAbsolute(data)) throw new Error(`工作台数据目录须为绝对路径：${data}`);
  if (dataDir === undefined && base.DATA_DIR !== undefined && shared.owner !== undefined && workbenchIdentity(data).uid !== shared.owner) throw new Error('工作台环境文件不能指定其他账户的数据目录');
  // A directory with none of the workbench's files is most likely the wrong one.
  if (!sourceEntry(data, join(data, 'hub.sqlite')) && !['greeks', 'monitor', 'asset', 'aster'].some(name => sourceEntry(data, join(data, 'modules', name)))) {
    throw new Error(`没有在 ${data} 找到工作台数据（hub.sqlite 或 modules 下的模块目录）；工作台数据目录不在默认位置时用 --workbench-data 指定`);
  }
  return { data };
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
    config: { type: 'string' }, 'workbench-env': { type: 'string' }, 'workbench-data': { type: 'string' }, oil: { type: 'boolean' }, options: { type: 'boolean' },
    monitor: { type: 'boolean' }, 'monitor-alerts': { type: 'boolean' }, 'monitor-variational': { type: 'boolean' }, 'monitor-settings': { type: 'boolean' }, 'monitor-paper': { type: 'boolean' }, asset: { type: 'boolean' }, 'asset-owner': { type: 'string' }, 'data-dir': { type: 'string' }, 'dry-run': { type: 'boolean' },
  } });
  // --monitor-alerts brings the monitor along: the tiers only run with it.
  const withAlerts = values['monitor-alerts'] === true, withVariational = values['monitor-variational'] === true, withPaper = values['monitor-paper'] === true;
  const withSettings = values['monitor-settings'] === true;
  const withOil = values.oil === true, withOptions = values.options === true, withMonitor = values.monitor === true || withAlerts || withVariational || withPaper || withSettings, withAsset = values.asset === true;
  const modules = withOil || withOptions || withMonitor || withAsset;
  const assetOwner = values['asset-owner'], dataDir = values['data-dir'];
  if (assetOwner !== undefined && !withAsset) throw new Error('--asset-owner 须和 --asset 一起使用');
  if (assetOwner !== undefined && !ASSET_OWNER.test(assetOwner)) throw new Error('--asset-owner 须为工作台资产用户名（1–64 个字符，字母、数字或 . _ @ -，以字母或数字开头）');
  if (withAsset && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--asset 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withAlerts && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-alerts 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withVariational && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-variational 需要 --data-dir <本服务数据目录的绝对路径>');
  if (withSettings && (!dataDir || !isAbsolute(dataDir))) throw new Error('--monitor-settings 需要 --data-dir 指定本服务数据目录');
  if (withPaper && (dataDir === undefined || !isAbsolute(dataDir))) throw new Error('--monitor-paper 需要 --data-dir <本服务数据目录的绝对路径>');
  // The ASTER pairs no longer come over (docs/pair-removal.md): one of the modules has to be named.
  if (!modules) throw new Error('请指定要导入的内容：--oil、--options、--monitor（或 --monitor-alerts、--monitor-variational、--monitor-paper、--monitor-settings）、--asset');
  const envFile = values['workbench-env'] ?? WORKBENCH_ENV;
  const source = readWorkbench(envFile, values['workbench-data']);
  const oilSource = withOil ? readWorkbenchOil(source.data) : undefined;
  const optionsSource = withOptions ? await resolveOptionsAccount(readWorkbenchOptions(envFile, source.data)) : undefined;
  const monitorSource = withMonitor ? readWorkbenchMonitor(source.data) : undefined;
  const alertsSource = withAlerts ? readWorkbenchAlerts(source.data) : undefined;
  const variationalSource = withVariational ? variationalInput(readWorkbenchVariational(source.data), dataDir!) : undefined;
  const settings = withSettings ? inspectPerpetualImport(source.data, dataDir!) : undefined;
  const paperSource = withPaper ? paperInput(readWorkbenchPaper(source.data), dataDir!) : undefined;
  const assetSource = withAsset ? readWorkbenchAsset(source.data, dataDir!, assetOwner === undefined ? {} : { owner: assetOwner }) : undefined;
  const { configFile, secretsFile, existing } = readExisting(values.config ?? '');

  const plan = planImport(existing, { secretsFile, ...(oilSource ? { oil: oilSource } : {}), ...(optionsSource ? { options: optionsSource } : {}),
    ...(monitorSource ? { monitor: monitorSource } : {}), ...(alertsSource ? { monitorAlerts: alertsSource } : {}), ...(variationalSource ? { monitorVariational: variationalSource } : {}), ...(paperSource ? { monitorPaper: paperSource } : {}), ...(assetSource ? { asset: assetSource } : {}), ...(assetOwner === undefined ? {} : { assetOwner }) });
  const out = (line: string): void => { process.stdout.write(line + '\n'); };
  if (oilSource) out(`工作台执行账户：${oilSource.hub}（只读）`);
  if (optionsSource) out(`工作台期权状态：${optionsSource.stateFile}（只读）`);
  if (assetSource) out(`工作台资产账本：${assetSource.ledger}（只读）`);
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
  for (const line of plan.notes) out(line);
  const oilAdded = plan.oil.filter(item => item.status === 'added').length, optionsAdded = plan.options?.status === 'added';
  const monitorAdded = plan.monitor?.status === 'added', assetAdded = plan.asset?.status === 'added', alertsAdded = plan.monitorAlerts?.status === 'added', variationalAdded = plan.monitorVariational?.status === 'added';
  const paperAdded = plan.monitorPaper?.status === 'added';
  if (oilAdded === 0 && !optionsAdded && !monitorAdded && !assetAdded && !alertsAdded && !variationalAdded && !paperAdded && !settings?.preview.available) {
    const what = [withOil ? '原油执行账户' : '', withOptions ? '期权账户' : '', withMonitor ? `行情监控${[withAlerts ? '告警' : '', withVariational ? 'Var token' : '', withPaper ? '持仓记录' : ''].filter(Boolean).map(part => `与${part}`).join('')}` : '', withAsset ? '资产账本' : ''].filter(Boolean).join('或');
    if (!existing) throw new Error(`工作台里没有可导入的${what}，未生成配置`);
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
  if (settings?.preview.available) for (const detail of stagePerpetualImport(dataDir!, settings.states)) out(detail);
  if (filesUnchanged(plan, existing)) {
    out(plan.ledger ? '配置未改动（资产账本已启用，只重新导入了账本；服务无需重启，页面下次读取即是新账本）' : '配置未改动，服务无需重启');
    return;
  }
  // Keys first, so the config never names a key file that lacks its accounts.
  writeBoth(secretsFile, fileText(plan.secrets), configFile, fileText(plan.config));
  const what = [oilAdded ? '原油执行账户已写入，服务启动后页面出现「原油」标签' : '', optionsAdded ? '期权账户已写入，服务启动后页面出现「期权」标签' : '',
    monitorAdded ? '行情监控已写入，服务启动后页面出现「行情监控」标签' : '', assetAdded && existing?.config.asset === undefined ? '资产账本已启用，服务启动后页面出现「资产」标签' : '',
    plan.monitorAlerts?.robot.changes ? '行情告警机器人已写入 secrets.json 的 feishuMonitor，服务重启后生效' : ''].filter(Boolean).join('；');
  out(`已写入 ${configFile} 与 ${secretsFile}；${what}`);
}

if (import.meta.main) {
  main().catch((error: unknown) => { process.stderr.write(`导入失败：${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
