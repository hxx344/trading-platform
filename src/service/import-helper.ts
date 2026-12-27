// The root side of the page's workbench import, started by trading-platform-import.path when the service leaves a
// request. It reads the workbench (as import-workbench.ts does from install.sh), answers a preview with what each module
// would bring, and for an import writes this service's two files, checks them as the service account, restarts the
// service and waits until it runs on them; a start that fails puts the files back and restarts again.
//
//   node import-helper.ts --dir /var/lib/trading-platform-import --config /etc/trading-platform/config.json
//                         --data-dir /var/lib/trading-platform --workbench-env /etc/project-aggregation.env
//                         [--workbench-data DIR] [--unit trading-platform.service] [--recover]
//
// Before writing, the helper leaves the files' previous text in an undo file next to config.json (root 600, in a
// directory the service cannot write). It is removed once the import is settled either way; one still there means the
// helper was stopped mid-import (its unit timed out), and the next start, or --recover (the unit's ExecStopPost), puts
// the files back and restarts the service.
import { inspectPerpetualImport, stagePerpetualImport } from './import-perpetual-settings.ts';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { REQUEST_STALE_MS, readImportResult, type ImportRequest, type ImportResult } from './import-handoff.ts';
import { takeImportRequest, writeImportResult } from './import-helper-channel.ts';
import { assertNonRootOwner, sweepStaleTaken } from './take-handoff.ts';
export { assertNonRootOwner };
import { checkSecretsTarget, fileText, filesUnchanged, planImport, previewImport, readExisting, readWorkbench, readWorkbenchOil, readerIdentity, replaceOne, restoreFiles, variationalInput, writeBoth, WORKBENCH_ENV, type FileOwner, type OilSource, type VariationalInput } from './import-workbench.ts';
import { readBounded } from './handoff-file.ts';
import { changesText, moduleStates, planModuleSwitch, type SwitchPlan } from './module-switch.ts';
import { VENUE_NAMES } from '../contracts.ts';
import type { FetchLike } from '../live/http.ts';
import { readWorkbenchOptions, resolveOptionsAccount, type OptionsSource } from './import-options.ts';
import { connectionLines, readWorkbenchAsset, readWorkbenchMonitor, writeLedgerAsService, type AssetSource, type LedgerWrite, type WrittenLedger } from './import-modules.ts';
import { alertsLine, readWorkbenchAlerts, writeMonitorAlertsAsService, type MonitorAlertsSource } from './import-monitor-alerts.ts';
import { inspectVariationalAsService, readWorkbenchVariational, variationalLine, writeVariationalAsService, type VariationalWriteResult } from './import-monitor-variational.ts';
import type { ServiceVariational } from '../monitor/variational-import-writer.ts';
import { inspectPaperAsService, paperInput, paperLine, paperWrittenDetail, readWorkbenchPaper, writePaperAsService, type PaperInput } from './import-monitor-paper.ts';
import type { PaperWriteResult, ServicePaper } from '../monitor/perpetual-paper-import-writer.ts';
import type { PerpetualPaperState } from '../vendor/perpetual-paper.ts';
import type { AlertImport } from '../monitor/alert-import.ts';
import type { AlertMarket } from '../monitor/alerts.ts';

/** Requests handled in one start; one that arrives while the last is handled is still taken. */
const MAX_PER_START = 5;
/**
 * No new request is taken this long after the start: the lock wait (100 s), a recovery restart (about 125 s), this
 * window and a last import with its check and both restarts (about 310 s) stay within the unit's 720 s.
 */
const TAKE_WINDOW_MS = 60_000;
const HEALTH_WAIT_MS = 90_000;
const HEALTH_HOLD_MS = 5_000;

export interface HelperOptions {
  dir: string;
  configFile: string;
  /** The service's data directory: its owner is the service account, and a fresh access-url there means it started. */
  dataDir: string;
  workbenchEnv: string;
  workbenchData?: string;
  /** Restarts the service and resolves whether it came back healthy on the new files. */
  restart: () => Promise<boolean>;
  /** Checks the written files as the service account would at start; throws with the reason. */
  checkConfig?: (configFile: string, owner: { uid: number; gid: number }) => string;
  checkHandoffDir?: (dir: string) => void;
  readOwner?: (path: string) => { uid: number; gid: number };
  currentUid?: number;
  /** The Bybit requests of the options account read (tests); the network by default. */
  optionsFetch?: FetchLike;
  /** Tests: where the running workbench Greeks module is looked for (default /proc). */
  procDir?: string;
  /** Writes the asset ledger rows into asset.sqlite (tests); import-writer.ts as the data directory's owner by default. */
  writeLedger?: (dataDir: string, write: LedgerWrite) => Promise<WrittenLedger> | WrittenLedger;
  /** Writes the alert tiers into monitor.sqlite (tests); import-writer.ts as the data directory's owner by default. */
  writeAlerts?: (dataDir: string, write: AlertImport) => Promise<{ market: AlertMarket; rules: number; enabled: boolean }[]> | { market: AlertMarket; rules: number; enabled: boolean }[];
  /** Looks at and writes this service's Var token (tests); variational-import-writer.ts as the data directory's owner by default. */
  inspectVariational?: (dataDir: string) => ServiceVariational;
  writeVariational?: (dataDir: string, token: string) => VariationalWriteResult;
  /** Looks at this service's paper records and writes the pending file (tests); perpetual-paper-import-writer.ts as the data directory's owner by default. */
  inspectPaper?: (dataDir: string) => ServicePaper;
  writePaper?: (dataDir: string, state: PerpetualPaperState) => PaperWriteResult;
  /** Plans the config/secrets changes (tests); planImport by default. */
  planImport?: typeof planImport;
  now?: () => number;
  log?: (line: string) => void;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Where the files' previous text waits while an import is not settled. */
export const undoFile = (configFile: string): string => join(dirname(resolve(configFile)), '.import-undo.json');

interface Undo {
  requestId: string;
  /** The boot and time the import was written: later than the helper's own run, the service may have run on the new files. */
  bootId: string | null;
  at: number;
  configFile: string;
  secretsFile: string;
  text: { config: string | null; secrets: string | null };
  /** sha256 of what the import wrote, so files changed since (by install.sh, or by hand) are never rolled back. */
  written: { config: string; secrets: string };
  /** Set by a module switch (docs/module-switch.md), so an interrupted one is answered as such; absent for an import. */
  kind?: 'modules';
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const bootId = (): string | null => { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; } };
const currentText = (path: string): string | null => readBounded(path, 64 * 1024, stat => {
  if (stat.nlink !== 1) throw new Error('待恢复的配置文件有多个硬链接，保留原件供检查');
});

function readUndo(path: string, configFile: string): Undo | null {
  if (!existsSync(path)) return null;
  const raw = readBounded(path, 1024 * 1024, stat => {
    if (stat.nlink !== 1 || (process.getuid?.() === 0 && (stat.uid !== 0 || (stat.mode & 0o077) !== 0))) throw new Error('撤销记录的属主、链接或权限异常');
  });
  if (raw === null) return null;
  const undo = JSON.parse(raw) as Undo;
  const text = (value: unknown): value is string | null => value === null || typeof value === 'string';
  const hash = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const config = resolve(configFile);
  if (typeof undo?.requestId !== 'string' || undo.configFile !== config || typeof undo.secretsFile !== 'string' || dirname(resolve(undo.secretsFile)) !== dirname(config)
    || !text(undo.bootId) || !Number.isSafeInteger(undo.at) || !text(undo.text?.config) || !text(undo.text?.secrets) || !hash(undo.written?.config) || !hash(undo.written?.secrets)) throw new Error(`${path} 内容无效`);
  checkSecretsTarget(config, undo.secretsFile);
  return undo;
}

export interface Recovered { requestId: string | null; message: string; restored: boolean; kept?: boolean; kind?: 'modules' }

/** Past the helper's own limit (TimeoutStartSec=720), an unsettled record is old news rather than an import in flight. */
const UNDO_FRESH_MS = 15 * 60_000;

/**
 * Settles an import the helper did not finish (it was stopped mid-way, or the host went down): the files go back only
 * while each still holds the text before or after that import; after a reboot, files the service accepts are kept
 * (it may have run on them since). Null when nothing was pending. The restart is left to the caller.
 */
export function recoverInterrupted(configFile: string, owner: FileOwner, check: (configFile: string, owner: FileOwner) => unknown = checkAsService, now = Date.now()): Recovered | null {
  const path = undoFile(configFile);
  let undo: Undo | null;
  try { undo = readUndo(path, configFile); }
  catch (error) {
    // Moved aside rather than retried on every start; nothing is rolled back from a record that cannot be trusted.
    let where = `已移到 ${path}.invalid`;
    try { renameSync(path, `${path}.invalid`); } catch {
      try { rmSync(path, { recursive: true, force: true }); where = '已删除'; } catch (again) { where = `无法移开（${message(again)}），请手动删除 ${path}`; }
    }
    return { requestId: null, restored: false, message: `上一次页面导入的撤销记录无效（${message(error)}），${where}，未改动配置` };
  }
  if (!undo) return null;
  const files = { config: currentText(undo.configFile), secrets: currentText(undo.secretsFile) };
  const ours = (name: 'config' | 'secrets'): boolean => files[name] === undo.text[name] || (files[name] !== null && sha256(files[name]) === undo.written[name]);
  const modules = undo.kind === 'modules';
  const kind = modules ? { kind: 'modules' as const } : {};
  const what = modules ? '模块开关修改' : '页面导入';
  const settled = (text: string, kept = false): Recovered => { rmSync(path, { force: true }); return { requestId: undo.requestId, restored: false, kept, message: text, ...kind }; };
  if (!ours('config') || !ours('secrets')) return settled(`上一次${what}没有完成，但配置之后已被改动，保留现有配置`);
  if (files.config === undo.text.config && files.secrets === undo.text.secrets) return settled(`上一次${what}没有完成，配置未改动`);
  // An old record (another boot, or past the helper's limit) may sit under an import the service has run on since:
  // a complete import it accepts stays; a half-written one goes back.
  const complete = files.config !== null && files.secrets !== null && sha256(files.config) === undo.written.config && sha256(files.secrets) === undo.written.secrets;
  if (complete && (undo.bootId !== bootId() || now - undo.at > UNDO_FRESH_MS)) {
    try { check(undo.configFile, owner); return settled(modules ? '上一次模块开关修改没有等到确认，但修改后的配置检查通过、可能已在使用，已保留修改' : '上一次页面导入没有等到确认，但导入后的配置检查通过、可能已在使用，已保留导入结果', true); } catch { /* put back below */ }
  }
  restoreFiles(undo, owner);
  rmSync(path, { force: true });
  return { requestId: undo.requestId, restored: true, message: modules ? '上一次模块开关修改被中断，已恢复修改前的配置' : '上一次页面导入被中断，已恢复导入前的配置', ...kind };
}

/** Temporary files a stopped helper (or import) left next to the config: they may hold keys. */
/** Interruption answers cannot know whether a ledger was chosen; they say so. */
const LEDGER_NOTE = '（若勾选了资产账本，账本可能已写入并保留，请在资产页核对）';

function configuredSecretsBase(jsonFile: string, confDir: string): string | null {
  try {
    if (lstatSync(jsonFile, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    const raw = readBounded(jsonFile, 1024 * 1024);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { secretsFile?: unknown };
    if (typeof parsed?.secretsFile !== 'string' || !isAbsolute(parsed.secretsFile)) return null;
    const target = resolve(parsed.secretsFile);
    return dirname(target) === confDir ? basename(target) : null;
  } catch { return null; }
}

/** Temporary files a stopped helper (or import) left next to the config: they may hold keys. */
export function sweepLeftovers(configFile: string, log: (line: string) => void): void {
  const resolvedConfig = resolve(configFile);
  const conf = dirname(resolvedConfig);
  const managedBases = new Set<string>([basename(resolvedConfig), 'secrets.json', '.import-undo.json']);
  for (const candidate of [configuredSecretsBase(resolvedConfig, conf), configuredSecretsBase(undoFile(resolvedConfig), conf)]) {
    if (candidate) managedBases.add(candidate);
  }
  for (const name of readdirSync(conf)) {
    const match = /^(.+)\.import(?:-old)?\.\d+$/.exec(name);
    const isManagedTemp = match !== null && (match[1]!.endsWith('.json') || managedBases.has(match[1]!));
    if (!isManagedTemp && name !== '.import-undo.json.settled') continue;
    try { rmSync(join(conf, name), { force: true }); log(`已删除残留的临时文件 ${name}`); } catch (error) { log(`无法删除 ${name}：${message(error)}`); }
  }
}

/** The import directory must be root's and not writable by others, under a parent only root may change. */
function checkImportDir(dir: string): void {
  if (process.getuid?.() !== 0) return;
  for (const [path, groupWritable] of [[dir, true], [dirname(dir), false]] as const) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o002) !== 0 || (!groupWritable && (stat.mode & 0o020) !== 0)) {
      throw new Error(`${path} 须为 root 所有、其他人不可写的目录${groupWritable ? '' : '（且组不可写）'}`);
    }
  }
}

/** `main.ts --check-config`, run as the service account (as install.sh does) on the files just written. */
export function checkAsService(configFile: string, owner: { uid: number; gid: number }): string {
  const main = join(dirname(import.meta.filename), 'main.ts');
  const run = spawnSync(process.execPath, [main, '--config', configFile, '--check-config'], {
    cwd: '/', env: {}, encoding: 'utf8', timeout: 60_000, ...readerIdentity(owner, process.getuid?.()),
  });
  if (run.error || run.status !== 0) throw new Error((run.error?.message ?? (run.stderr.trim() || `退出码 ${run.status ?? run.signal}`)).slice(0, 500));
  return run.stdout.trim();
}

/** Recovers any interrupted import during ExecStopPost cleanup before the service user changes. */
export function recoverImportHelper(options: {
  dir: string;
  configFile: string;
  dataDir: string;
  unit?: string;
  checkHandoffDir?: (dir: string) => void;
  readOwner?: (path: string) => { uid: number; gid: number };
  currentUid?: number;
  restartService?: (unit: string) => void;
  log?: (line: string) => void;
}): void {
  const {
    dir,
    configFile,
    dataDir,
    unit = 'trading-platform.service',
    checkHandoffDir = checkImportDir,
    readOwner = statSync,
    currentUid,
    restartService = target => { spawnSync('systemctl', ['restart', '--no-block', target], { timeout: 30_000 }); },
    log = line => { process.stderr.write(`${line}\n`); },
  } = options;
  if (![dir, configFile, dataDir].every(isAbsolute)) throw new Error('目录与文件须为绝对路径');
  checkHandoffDir(dir);
  const stat = readOwner(dataDir);
  const owner = { uid: stat.uid, gid: stat.gid };
  assertNonRootOwner(owner, dataDir, currentUid);
  sweepStaleTaken(dir, { owner, ...(currentUid !== undefined ? { currentUid } : {}) });
  const latest = (() => { try { return readImportResult(dir); } catch { return null; } })();
  const done = recoverInterrupted(configFile, owner);
  if (done) {
    log(done.message);
    if (done.restored) restartService(unit);
    safeAnswer(dir, { id: done.requestId, action: done.kind ?? 'import', at: Date.now(), phase: done.kept ? 'done' : 'failed', message: `${done.message}${done.kind ? '' : LEDGER_NOTE}${done.restored ? '，正在重启服务；请稍后刷新页面' : ''}` }, owner, log);
  } else if (latest && (latest.phase === 'running' || latest.phase === 'restarting')) {
    // Cut short with nothing to put back (a stuck read, or the restart after putting the files back).
    const cut = latest.action === 'modules'
      ? (latest.phase === 'restarting' ? '导入助手在重启服务时被中断，模块开关可能已生效，也可能已恢复；请刷新页面查看模块状态，并查看 journalctl -u trading-platform' : '导入助手处理超时被中断，配置未改动；请稍后重试')
      : (latest.phase === 'restarting' ? '导入助手在重启服务时被中断，导入可能已生效，也可能已恢复；请点「读取工作台」核对，并查看 journalctl -u trading-platform' : '导入助手处理超时被中断，配置未改动（若勾选了资产账本，账本可能已写入并保留，请在资产页核对）；请稍后重试');
    safeAnswer(dir, { ...latest, at: Date.now(), phase: 'failed', message: cut }, owner, log);
  }
  sweepLeftovers(configFile, log);
}

/** Handles the pending requests; returns how many were answered. */
export async function runImportHelper(options: HelperOptions): Promise<number> {
  const { dir, dataDir, checkHandoffDir = checkImportDir, readOwner = statSync, currentUid, now = Date.now, log = line => process.stderr.write(`${line}\n`) } = options;
  if (![dir, options.configFile, dataDir, options.workbenchEnv].every(isAbsolute)) throw new Error('目录与文件须为绝对路径');
  checkHandoffDir(dir);
  const stat = readOwner(dataDir);
  const owner = { uid: stat.uid, gid: stat.gid };
  assertNonRootOwner(owner, dataDir, currentUid);
  const started = now();
  sweepStaleTaken(dir, { now: started, owner, ...(currentUid !== undefined ? { currentUid } : {}) });
  sweepLeftovers(options.configFile, log);
  const recovered = recoverInterrupted(options.configFile, owner, options.checkConfig ?? checkAsService);
  if (recovered) {
    log(recovered.message);
    const healthy = !recovered.restored || await options.restart();
    // Answered under the interrupted request's id: a page waiting on a newer request is not told it failed.
    safeAnswer(dir, { id: recovered.requestId, action: recovered.kind ?? 'import', at: now(), phase: recovered.kept ? 'done' : 'failed', message: `${recovered.message}${recovered.kind ? '' : LEDGER_NOTE}${!recovered.restored ? '' : healthy ? '并重启了服务' : '，但服务重启后仍未正常运行；请查看 journalctl -u trading-platform'}` }, owner, log);
  }
  let handled = 0;
  for (; handled < MAX_PER_START && now() - started < TAKE_WINDOW_MS; handled++) {
    const taken = takeImportRequest(dir, owner, { now: now(), owner, ...(currentUid !== undefined ? { currentUid } : {}) });
    if (taken === null) break;
    if ('invalid' in taken) {
      log(`导入请求无效：${taken.invalid}`);
      safeAnswer(dir, { id: null, action: null, at: now(), phase: 'failed', message: `导入请求无效：${taken.invalid}` }, owner, log);
      continue;
    }
    // A request that waited past the page's patience (the install lock was held) is not run behind the user's back.
    if (now() - taken.at > REQUEST_STALE_MS) {
      safeAnswer(dir, { id: taken.id, action: taken.action, at: now(), phase: 'failed', message: '请求等待超过 2 分钟（安装脚本正在运行），已作废未执行；请重新操作' }, owner, log);
      continue;
    }
    await handle(taken, owner, options, now, log);
  }
  return handled;
}

/** A result that cannot be written is logged: the import itself goes on to a settled state either way. */
function safeAnswer(dir: string, result: ImportResult, owner: FileOwner, log: (line: string) => void): void {
  try { writeImportResult(dir, result, owner); } catch (error) { log(`无法写入导入结果：${message(error)}`); }
}

/**
 * Switches modules on or off (docs/module-switch.md): only config.json changes, through the same undo record, service
 * check and restart as an import. The key file is not touched, and nothing of the workbench is read.
 */
async function handleModules(request: ImportRequest, owner: FileOwner, options: HelperOptions, now: () => number, log: (line: string) => void): Promise<void> {
  const answer = (result: Omit<ImportResult, 'id' | 'action' | 'at'>): void => safeAnswer(options.dir, { id: request.id, action: request.action, at: now(), ...result }, owner, log);
  answer({ phase: 'running', message: '正在读取配置' });
  let files: ReturnType<typeof readExisting>, plan: SwitchPlan;
  try {
    files = readExisting(options.configFile);
    if (!files.existing) throw new Error('本服务还没有 config.json，没有可以开关的模块');
    plan = planModuleSwitch(files.existing.config, request.modules ?? {});
  } catch (error) { answer({ phase: 'failed', message: `${message(error)}；配置未改动` }); return; }
  if (plan.changes.length === 0) { answer({ phase: 'done', message: '所选模块已是目标状态，配置未改动，未重启服务', modules: moduleStates(files.existing.config) }); return; }
  const what = changesText(plan.changes);
  const before = moduleStates(files.existing.config);
  const undo = undoFile(files.configFile);
  const written = fileText(plan.config);
  // The key file is not changed: the record holds its text as it is (a recovery writes both files back from `text`, and
  // removes one whose text is null), and its hash as "written", so only a changed config makes a recovery act.
  const record: Undo = { requestId: request.id, kind: 'modules', bootId: bootId(), at: now(), configFile: resolve(files.configFile), secretsFile: resolve(files.secretsFile), text: files.text, written: { config: sha256(written), secrets: sha256(files.text.secrets ?? '') } };
  try { replaceOne(undo, JSON.stringify(record)); }
  catch (error) { answer({ phase: 'failed', message: `无法记录修改前的配置，配置未改动：${message(error)}`, modules: before }); return; }
  let unsettled = false;
  const settle = (): void => {
    try { rmSync(undo, { force: true }); } catch (error) {
      log(`无法删除 ${undo}：${message(error)}`);
      try { renameSync(undo, `${undo}.settled`); } catch (again) { log(`也无法改名：${message(again)}`); unsettled = true; }
    }
  };
  const putBack = (): string | null => { try { replaceOne(files.configFile, files.text.config!, owner); settle(); return null; } catch (error) { return message(error); } };
  try { replaceOne(files.configFile, written, owner); }
  catch (error) {
    const failed = putBack();
    answer({ phase: 'failed', message: failed ? `写入配置失败（${message(error)}），恢复原配置也失败了（${failed}），请手动检查 ${files.configFile}` : `写入配置失败，已保持原配置：${message(error)}`, modules: before });
    return;
  }
  try { (options.checkConfig ?? checkAsService)(files.configFile, owner); }
  catch (error) {
    const failed = putBack();
    answer({ phase: 'failed', message: `修改后的配置未通过服务检查（${message(error)}），${failed ? `恢复原配置也失败了（${failed}），请手动检查 ${files.configFile}` : '已恢复原配置'}`, modules: before });
    return;
  }
  log(`模块开关：${what}，重启服务`);
  answer({ phase: 'restarting', message: `已写入配置（${what}），正在重启服务` });
  if (await options.restart()) {
    settle();
    answer({ phase: 'done', message: `已${what}，服务已重启${unsettled ? `。注意：撤销记录 ${undo} 无法删除，请手动删除，否则助手下次停止时会撤销本次修改` : ''}`, modules: moduleStates(plan.config) });
    return;
  }
  const failed = putBack();
  if (failed) { answer({ phase: 'failed', message: `服务在修改后的配置上没有正常启动，恢复原配置也失败了（${failed}）；请查看 journalctl -u trading-platform 并手动检查 ${files.configFile}` }); return; }
  const back = await options.restart();
  answer({ phase: 'failed', message: back ? '服务在修改后的配置上没有正常启动，已恢复原配置并确认服务运行正常；请查看 journalctl -u trading-platform' : '服务在修改后的配置上没有正常启动，已恢复原配置，但服务仍未正常运行；请查看 journalctl -u trading-platform', modules: before });
}
async function handle(request: ImportRequest, owner: FileOwner, options: HelperOptions, now: () => number, log: (line: string) => void): Promise<void> {
  if (request.action === 'modules') return handleModules(request, owner, options, now, log);
  const { dir } = options;
  const base = { id: request.id, action: request.action };
  const answer = (result: Omit<ImportResult, 'id' | 'action' | 'at'>): void => safeAnswer(dir, { ...base, at: now(), ...result }, owner, log);
  answer({ phase: 'running', message: '正在读取工作台' });
  // A preview always shows the oil and options accounts too; an import reads them only when they were ticked.
  const wantsOil = request.action === 'preview' || request.oil === true;
  const wantsOptions = request.action === 'preview' || request.options === true;
  const wantsMonitor = request.action === 'preview' || request.monitor === true;
  const wantsAsset = request.action === 'preview' || request.asset === true;
  const wantsAlerts = request.action === 'preview' || request.monitorAlerts === true;
  const wantsVariational = request.action === 'preview' || request.monitorVariational === true;
  const wantsPaper = request.action === 'preview' || request.monitorPaper === true;
  let source: ReturnType<typeof readWorkbench>, files: ReturnType<typeof readExisting>;
  try {
    source = readWorkbench(options.workbenchEnv, options.workbenchData);
    files = readExisting(options.configFile);
  } catch (error) { answer({ phase: 'failed', message: message(error) }); return; }
  // The oil accounts' read failing does not hold the other parts back: the page shows why next to the oil choice.
  let oil: OilSource | undefined, oilError: string | undefined;
  if (wantsOil) { try { oil = readWorkbenchOil(source.data); } catch (error) { oilError = message(error); } }
  // Likewise the options account (its files, then one Bybit read of the key's UID).
  let optionsSource: OptionsSource | undefined, optionsError: string | undefined;
  if (wantsOptions) {
    try { optionsSource = await resolveOptionsAccount(readWorkbenchOptions(options.workbenchEnv, source.data, options.procDir), options.optionsFetch ? { fetchImpl: options.optionsFetch } : {}); }
    catch (error) { optionsError = message(error); }
  }
  // The ledger likewise; the monitor needs nothing read.
  const monitor = wantsMonitor ? readWorkbenchMonitor(source.data) : undefined;
  let asset: AssetSource | undefined, assetError: string | undefined;
  if (wantsAsset) { try { asset = readWorkbenchAsset(source.data, options.dataDir, request.assetOwner === undefined ? {} : { owner: request.assetOwner }); } catch (error) { assetError = message(error); } }
  // The alert files likewise (only names, counts and reasons reach the answer).
  let alerts: MonitorAlertsSource | undefined, monitorAlertsError: string | undefined;
  if (wantsAlerts) { try { alerts = readWorkbenchAlerts(source.data); } catch (error) { monitorAlertsError = message(error); } }
  // The Var token likewise; it stays in memory and goes to the writer over stdin (only expiries and reasons are answered).
  let variational: VariationalInput | undefined, monitorVariationalError: string | undefined;
  if (wantsVariational) { try { variational = variationalInput(readWorkbenchVariational(source.data), options.dataDir, options.inspectVariational ?? inspectVariationalAsService); } catch (error) { monitorVariationalError = message(error); } }
  // The paper records likewise; they stay in memory and go to the writer over stdin (only counts and reasons are answered).
  let paper: PaperInput | undefined, monitorPaperError: string | undefined;
  if (wantsPaper) { try { paper = paperInput(readWorkbenchPaper(source.data), options.dataDir, options.inspectPaper ?? inspectPaperAsService); } catch (error) { monitorPaperError = message(error); } }
  let settings: ReturnType<typeof inspectPerpetualImport> | undefined;
  if (request.action === 'preview' || request.monitorSettings) {
    try { settings = inspectPerpetualImport(source.data, options.dataDir); }
    catch { settings = { states: {}, preview: { available: false, details: ['工作台或本服务的合约价差设置不可读取'] } }; }
  }
  const oilReport = { ...(settings ? { monitorSettings: settings.preview } : {}), ...(oilError !== undefined ? { oilError } : {}), ...(optionsError !== undefined ? { optionsError } : {}), ...(assetError !== undefined ? { assetError } : {}), ...(monitorAlertsError !== undefined ? { monitorAlertsError } : {}), ...(monitorVariationalError !== undefined ? { monitorVariationalError } : {}),
    ...(monitorPaperError !== undefined ? { monitorPaperError } : {}) };
  const withOptions = { ...(optionsSource ? { options: optionsSource } : {}), ...(monitor ? { monitor } : {}), ...(alerts ? { monitorAlerts: alerts } : {}), ...(variational ? { monitorVariational: variational } : {}), ...(paper ? { monitorPaper: paper } : {}), ...(asset ? { asset } : {}) };
  if (request.action === 'preview') {
    try {
      const { oil: oilItems, options: optionsItem, monitor: monitorItem, monitorAlerts: alertsItem, monitorVariational: variationalItem, monitorPaper: paperItem, asset: assetItem, notes } = previewImport(files.existing, { secretsFile: files.secretsFile, ...(oil ? { oil } : {}), ...withOptions });
      const oilLine = oil ? `；原油执行账户 ${oilItems.length} 个，其中 ${oilItems.filter(item => item.status === 'added').length} 个可以导入` : '';
      const optionsLine = optionsItem ? `；期权账户${optionsItem.status === 'added' ? '可以导入' : '不能导入'}` : '';
      const monitorLine = monitorItem ? `；行情监控${monitorItem.status === 'added' ? '可以启用' : monitorItem.enabled ? (files.existing?.config.disabledModules as unknown[] | undefined)?.includes('monitor') ? '已配置（在「模块开关」里关闭）' : '已启用' : '不能启用'}` : '';
      const alertsLinePreview = alertsItem ? `；行情告警${alertsItem.status === 'added' ? '可以导入' : '不能导入'}` : '';
      const variationalLinePreview = variationalItem ? `；Var token ${variationalItem.status === 'added' ? '可以导入' : '不导入'}` : '';
      const paperLinePreview = paperItem ? `；持仓记录${paperItem.status === 'added' ? `可以导入 ${paperItem.added} 条` : '不导入'}` : '';
      const ready = assetItem?.owners.filter(item => item.importable).length ?? 0;
      const assetLine = assetItem ? `；资产账本${ready ? `可以导入（${ready} 个用户）` : '不能导入'}` : '';
      const lines = oilLine + optionsLine + monitorLine + alertsLinePreview + variationalLinePreview + paperLinePreview + assetLine;
      answer({ phase: 'done', message: lines ? `已读取工作台${lines}` : '已读取工作台，没有可导入的内容', ...(oil ? { oil: oilItems } : {}), ...(optionsItem ? { options: optionsItem } : {}),
        ...(monitorItem ? { monitor: monitorItem } : {}), ...(alertsItem ? { monitorAlerts: alertsItem } : {}), ...(variationalItem ? { monitorVariational: variationalItem } : {}), ...(paperItem ? { monitorPaper: paperItem } : {}), ...(assetItem ? { asset: assetItem } : {}), ...oilReport, notes });
    } catch (error) { answer({ phase: 'failed', message: message(error), ...oilReport }); }
    return;
  }
  // Nothing to plan: none of the ticked modules could be read.
  if (!oil && !optionsSource && !monitor && !asset) {
    const unread = [oilError !== undefined ? `原油执行账户（${oilError}）` : '', optionsError !== undefined ? `期权账户（${optionsError}）` : '', assetError !== undefined ? `资产账本（${assetError}）` : ''].filter(Boolean).join('；');
    answer({ phase: 'failed', message: `无法读取工作台的${unread || '所选内容'}，配置未改动` }); return;
  }
  let plan: ReturnType<typeof planImport>;
  try { plan = (options.planImport ?? planImport)(files.existing, { secretsFile: files.secretsFile, ...(oil ? { oil } : {}), ...withOptions, ...(request.assetOwner === undefined ? {} : { assetOwner: request.assetOwner }) }); }
  catch (error) { answer({ phase: 'failed', message: message(error), ...oilReport }); return; }
  const oilAdded = plan.oil.filter(item => item.status === 'added').map(item => VENUE_NAMES[item.venue]);
  const optionsAdded = plan.options?.status === 'added', monitorAdded = plan.monitor?.status === 'added', assetAdded = plan.asset?.status === 'added', alertsAdded = plan.monitorAlerts?.status === 'added', variationalAdded = plan.monitorVariational?.status === 'added';
  const paperAdded = plan.monitorPaper?.status === 'added';
  const perpetualEnabled = Boolean(
    plan.config.monitor
    && typeof plan.config.monitor === 'object'
    && (plan.config.monitor as Record<string, unknown>).perpetual !== undefined,
  );
  const settingsAvailable = Boolean(settings?.preview.available && perpetualEnabled);
  const assetBefore = files.existing?.config.asset !== undefined;
  const notes = [
    ...plan.notes,
    ...(settings?.preview.available && !perpetualEnabled ? ['本服务的行情监控未启用合约价差，合约价差设置不导入'] : []),
    ...(oilError !== undefined ? [`原油执行账户未导入：${oilError}`] : []),
    ...(optionsError !== undefined ? [`期权账户未导入：${optionsError}`] : []),
    ...(assetError !== undefined ? [`资产账本未导入：${assetError}`] : []),
    ...(monitorAlertsError !== undefined ? [`行情告警未导入：${monitorAlertsError}`] : []),
    ...(monitorVariationalError !== undefined ? [`Var token 未导入：${monitorVariationalError}`] : []),
    ...(monitorPaperError !== undefined ? [`持仓记录未导入：${monitorPaperError}`] : []),
  ];
  const report = { ...(request.oil ? { oil: plan.oil } : {}), ...(request.options && plan.options ? { options: plan.options } : {}),
    ...(request.monitor && plan.monitor ? { monitor: plan.monitor } : {}), ...(request.monitorAlerts && plan.monitorAlerts ? { monitorAlerts: plan.monitorAlerts } : {}), ...(request.monitorVariational && plan.monitorVariational ? { monitorVariational: plan.monitorVariational } : {}), ...(request.monitorPaper && plan.monitorPaper ? { monitorPaper: plan.monitorPaper } : {}), ...(request.asset && plan.asset ? { asset: plan.asset } : {}),
    ...oilReport, notes };
  if (oilAdded.length === 0 && !optionsAdded && !monitorAdded && !alertsAdded && !variationalAdded && !paperAdded && !assetAdded && !settingsAvailable) {
    if (request.monitorSettings && settings && Object.keys(settings.states).length && plan.monitor?.enabled && perpetualEnabled
        && !request.oil && !request.options && !request.asset && !request.monitorAlerts && !request.monitorPaper && !request.monitorVariational) {
      answer({ phase: 'done', message: settings.preview.details.join('；'), ...report }); return;
    }
    const chosen = [request.oil ? '原油执行账户' : '', request.options ? '期权账户' : '', request.monitor ? '行情监控' : '', request.monitorAlerts ? '行情告警' : '', request.monitorVariational ? 'Var token' : '', request.monitorPaper ? '持仓记录' : '', request.monitorSettings ? '合约价差设置' : '', request.asset ? '资产账本' : ''].filter(Boolean);
    answer({ phase: 'failed', message: `${chosen.join('与')}${chosen.length > 1 ? '都' : ''}不能导入，配置未改动`, ...report });
    return;
  }
  // The ledger first (docs/module-import.md §3): when it fails nothing has changed; once written it is whole, and stays
  // whatever becomes of the config (without `asset` the service does not read it).
  let ledgerLine = '';
  if (plan.ledger) {
    try {
      const last = await (options.writeLedger ?? writeLedgerAsService)(options.dataDir, plan.ledger);
      ledgerLine = `资产账本（用户 ${last.owner}，资产 ${last.assets} 条、快照 ${last.snapshots} 条${last.connections.imported.length ? `、连接 ${last.connections.imported.length} 个` : ''}）`;
      log(`已写入${ledgerLine}`);
      // Names and reasons only; the page shows them with the other notes.
      for (const line of connectionLines(last.connections)) { notes.push(line); log(line); }
    } catch (error) { answer({ phase: 'failed', message: `${message(error)}；配置未改动，本次没有导入任何内容，可重试`, ...report }); return; }
  }
  // Then the tiers: they wait in monitor.sqlite as alerts.<market>.import and the monitor takes them on its next check
  // (src/monitor/alerts.ts applyPending), so a running service picks them up without a restart and nothing it saves
  // can overwrite them. When they fail, the ledger written above stays and the config is left as it is.
  let tiersLine = '';
  if (plan.alertWrite) {
    try {
      tiersLine = alertsLine(await (options.writeAlerts ?? writeMonitorAlertsAsService)(options.dataDir, plan.alertWrite));
      log(`已写入${tiersLine}`);
    } catch (error) { answer({ phase: 'failed', message: `${message(error)}；配置未改动${ledgerLine ? `（${ledgerLine}已写入并保留）` : '，本次没有导入任何内容'}，可重试`, ...report }); return; }
  }
  // Then the token, likewise before the files: the writer decides again against the file as it is now, and the running
  // monitor takes it on its next read (variational-session.ts refresh). The token is not in any answer or log line.
  let tokenLine = '', tokenSkipped = '';
  if (plan.variationalWrite) {
    const before = [ledgerLine, tiersLine].filter(Boolean).join('与');
    try {
      const written = (options.writeVariational ?? writeVariationalAsService)(options.dataDir, plan.variationalWrite.token);
      tokenLine = variationalLine(written);
      // The answer shows what the writer did, not what the plan expected (the file may have changed since the preview).
      const item = plan.monitorVariational!;
      if (tokenLine) { item.replaces = written.replaces; item.detail = `导入工作台的 Var token（声明到期 ${written.expiresAt}）${written.replaces ? '，替换本服务现有的' : ''}`; log(`已写入${tokenLine}`); }
      else {
        tokenSkipped = `未写入 Var token：${written.reason ?? '写入时判断不需要'}`;
        Object.assign(item, { status: 'skipped', replaces: false, detail: written.reason ?? '写入时判断不需要' });
        notes.push(tokenSkipped); log(tokenSkipped);
      }
    } catch (error) {
      // Killed or unreadable, the writer may have written: the user looks before trying again.
      const unknown = message(error).startsWith('Var token 写入结果不明');
      answer({ phase: 'failed', message: `${message(error)}；配置未改动${before ? `（${before}已写入并保留）` : unknown ? '' : '，本次没有导入任何内容'}${unknown ? '；核对后再决定是否重试' : '，可重试'}`, ...report });
      return;
    }
  }
  // Then the paper records, likewise before the files: the writer plans them again against this service's records and leaves
  // them in the pending file, which the running monitor merges on its next check (perpetual-paper-store.ts) and a restarted
  // one at start. The records file itself stays the service's alone.
  let recordsLine = '', recordsSkipped = '';
  if (plan.paperWrite) {
    const before = [ledgerLine, tiersLine, tokenLine].filter(Boolean).join('与');
    try {
      const written = (options.writePaper ?? writePaperAsService)(options.dataDir, plan.paperWrite.state);
      recordsLine = paperLine(written);
      // The answer shows what the writer did, not what the plan expected (the files may have changed since the preview).
      const item = plan.monitorPaper!;
      if (recordsLine) { Object.assign(item, { added: written.added, detail: paperWrittenDetail(written) }); log(`已写入${recordsLine}（待载入）`); }
      else {
        recordsSkipped = `未写入持仓记录：${written.reason ?? '写入时判断不需要'}`;
        Object.assign(item, { status: 'skipped', added: 0, detail: written.reason ?? '写入时判断不需要' });
        notes.push(recordsSkipped); log(recordsSkipped);
      }
    } catch (error) {
      // Killed or unreadable, the writer may have written: the user looks before trying again.
      const unknown = message(error).startsWith('持仓记录写入结果不明');
      answer({ phase: 'failed', message: `${message(error)}；配置未改动${before ? `（${before}已写入并保留）` : unknown ? '' : '，本次没有导入任何内容'}${unknown ? '；核对后再决定是否重试' : '，可重试'}`, ...report });
      return;
    }
  }
  let settingsLine = '';
  if (settingsAvailable && settings) {
    try {
      const details = stagePerpetualImport(options.dataDir, settings.states);
      notes.push(...details); settings.preview.details = details;
      settingsLine = '合约价差设置';
    } catch (error) {
      answer({ phase: 'failed', message: message(error) + '；已完成的其他导入项保留，可重新预览后重试', ...report }); return;
    }
  }
  const tokenWritten = tokenLine !== '';
  const what = [settingsLine, oilAdded.length ? `原油执行账户（${oilAdded.join('、')}）` : '', optionsAdded ? `期权账户（Bybit ${plan.options?.accountId ?? ''}）` : '',
    monitorAdded ? '行情监控' : '', alertsAdded ? (plan.alertWrite ? (plan.monitorAlerts?.robot.changes ? '行情告警档位与机器人' : '行情告警档位') : plan.monitorAlerts?.robot.changes ? '行情告警机器人' : '') : '', tokenWritten ? 'Var token' : '', recordsLine ? recordsLine : '', assetAdded ? `资产账本（用户 ${plan.asset?.owner ?? ''}）` : ''].filter(Boolean).join('与');
  // A module switched off in the settings page stays off through an import (docs/module-switch.md): say so instead of "in effect".
  const off = new Set(moduleStates(plan.config).filter(item => item.state === 'off').map(item => item.key));
  const parked = (key: 'oil' | 'options' | 'monitor' | 'asset', name: string, live: string): string => off.has(key) ? `${name}已写入，但该模块在设置页「模块开关」里是关闭的，开启后生效` : live;
  const after = [oilAdded.length ? parked('oil', '原油执行账户', '原油执行账户已生效，页面出现「原油」标签') : '', optionsAdded ? parked('options', '期权账户', '期权账户已生效，页面出现「期权」标签') : '',
    monitorAdded ? parked('monitor', '行情监控', '行情监控已生效，页面出现「行情监控」标签') : '', plan.alertWrite ? parked('monitor', '告警档位', '行情监控 10 秒内换上导入的告警档位') : '', tokenWritten ? parked('monitor', 'Var token ', '行情监控下一次读取即用导入的 Var token') : '', recordsLine ? '导入的持仓记录在服务启动时载入' : '', assetAdded && !assetBefore ? parked('asset', '资产账本', '资产账本已生效，页面出现「资产」标签') : ''].filter(Boolean).join('；');
  if (filesUnchanged(plan, files.existing)) {
    const doneWhat = [settingsLine, ledgerLine, tiersLine, tokenLine, recordsLine].filter(Boolean).join('与');
    const effect = [settingsLine ? '合约价差运行时载入，已有设置保留' : '', ledgerLine ? parked('asset', '资产账本', '资产页下次读取即是新账本') : '', tiersLine ? parked('monitor', '告警档位', '行情监控 10 秒内换上新档位') : '', tokenLine ? parked('monitor', 'Var token ', '行情监控下一次读取即用导入的 Var token') : '',
      recordsLine ? parked('monitor', '持仓记录', '行情监控下一次检查时载入导入的持仓记录（合约价差采集关闭时在下次开启时）') : ''].filter(Boolean).join('，');
    const declined = [tokenSkipped, recordsSkipped].filter(Boolean).join('；');
    const nothing = declined ? `${declined}；配置未改动，未重启服务` : '工作台的行情告警机器人已在本服务配置中，配置未改动，未重启服务';
    // "Again" only for what this service had already (the ledger, the tiers); the token and the records are plain imports.
    answer({ phase: 'done', message: doneWhat ? `已${ledgerLine || tiersLine ? '重新' : ''}导入${doneWhat}；配置未改动，未重启服务，${effect}` : nothing, ...report });
    return;
  }
  const kept = [settingsLine ? '合约价差待载入文件保留' : '', plan.ledger ? '资产账本已写入并保留（配置已恢复时服务按原配置运行），重新勾选导入即可' : '', tiersLine ? `${tiersLine}已写入，行情监控运行时换上` : '', tokenLine ? `${tokenLine}已写入，行情监控运行时换上` : '', recordsLine ? `${recordsLine}已写入待载入文件，行情监控运行时载入` : ''].filter(Boolean).map(line => `。${line}`).join('');
  const undo = undoFile(files.configFile);
  const written = { config: fileText(plan.config), secrets: fileText(plan.secrets) };
  const record: Undo = { requestId: request.id, bootId: bootId(), at: now(), configFile: resolve(files.configFile), secretsFile: resolve(files.secretsFile), text: files.text, written: { config: sha256(written.config), secrets: sha256(written.secrets) } };
  try { replaceOne(undo, JSON.stringify(record)); }
  catch (error) { answer({ phase: 'failed', message: `无法记录导入前的配置，配置未改动：${message(error)}${kept}`, ...report }); return; }
  // A record left behind would undo this import on the next stop; one that cannot be removed is at least emptied of
  // its meaning by renaming it.
  let unsettled = false;
  const settle = (): void => {
    try { rmSync(undo, { force: true }); } catch (error) {
      log(`无法删除 ${undo}：${message(error)}`);
      try { renameSync(undo, `${undo}.settled`); } catch (again) { log(`也无法改名：${message(again)}`); unsettled = true; }
    }
  };
  const putBack = (): string | null => { try { restoreFiles(files, owner); settle(); return null; } catch (error) { return message(error); } };
  // Keys first, so the config never names a key file that lacks its accounts.
  try { writeBoth(files.secretsFile, written.secrets, files.configFile, written.config, owner); }
  catch (error) {
    const failed = putBack();
    answer({ phase: 'failed', message: (failed ? `写入配置失败（${message(error)}），恢复导入前的配置也失败了（${failed}），请手动检查 ${files.configFile}` : `写入配置失败，已保持导入前的配置：${message(error)}`) + kept, ...report });
    return;
  }
  try { (options.checkConfig ?? checkAsService)(files.configFile, owner); }
  catch (error) {
    const failed = putBack();
    answer({ phase: 'failed', message: `导入后的配置未通过服务检查（${message(error)}），${failed ? `恢复导入前的配置也失败了（${failed}），请手动检查 ${files.configFile}` : '已恢复导入前的配置'}${kept}`, ...report });
    return;
  }
  log(`已导入 ${what}，重启服务`);
  answer({ phase: 'restarting', message: `已写入 ${what}，正在重启服务`, ...report });
  if (await options.restart()) {
    settle();
    answer({ phase: 'done', message: `已导入 ${what}，服务已重启。${after}${tokenSkipped ? `。${tokenSkipped}` : ''}${recordsSkipped ? `。${recordsSkipped}` : ''}${unsettled ? `。注意：撤销记录 ${undo} 无法删除，请手动删除，否则助手下次停止时会撤销本次导入` : ''}`, ...report });
    return;
  }
  const failed = putBack();
  if (failed) { answer({ phase: 'failed', message: `服务在导入后的配置上没有正常启动，恢复导入前的配置也失败了（${failed}）；请查看 journalctl -u trading-platform 并手动检查 ${files.configFile}${kept}`, ...report }); return; }
  const back = await options.restart();
  answer({ phase: 'failed', message: (back ? '服务在导入后的配置上没有正常启动，已恢复导入前的配置并确认服务运行正常；请查看 journalctl -u trading-platform' : '服务在导入后的配置上没有正常启动，已恢复导入前的配置，但服务仍未正常运行；请查看 journalctl -u trading-platform') + kept, ...report });
}

interface AccessUrlStamp {
  ino: number;
  mtimeMs: number;
}

export interface SystemdRestartDeps {
  ctl?: (...args: string[]) => { status: number | null; stdout?: string | null; stderr?: string | null };
  sleepFn?: (ms: number) => Promise<void>;
  now?: () => number;
  waitMs?: number;
  holdMs?: number;
  pollMs?: number;
}

function readAccessUrlStamp(dataDir: string, log: (line: string) => void): AccessUrlStamp | null | 'invalid' {
  const path = join(dataDir, 'access-url');
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    log(`检查 access-url 失败：${message(error)}`);
    return 'invalid';
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    log(`拒绝非普通文件或符号链接的 access-url（L201）：${path}`);
    return 'invalid';
  }
  return { ino: st.ino, mtimeMs: st.mtimeMs };
}

/** systemctl restart, then the same health rule as install.sh: active, a strictly newer non-symlink access-url, and stable MainPID for 5 s. */
export function systemdRestart(
  unit: string,
  dataDir: string,
  log: (line: string) => void,
  deps: SystemdRestartDeps = {},
): () => Promise<boolean> {
  const ctl = deps.ctl ?? ((...args: string[]) => spawnSync('systemctl', args, { encoding: 'utf8', timeout: 120_000 }));
  const sleepFn = deps.sleepFn ?? (ms => sleep(ms));
  const now = deps.now ?? Date.now;
  const waitMs = deps.waitMs ?? HEALTH_WAIT_MS;
  const holdMs = deps.holdMs ?? HEALTH_HOLD_MS;
  const pollMs = deps.pollMs ?? 500;
  const show = (property: string): string => ctl('show', '-p', property, '--value', unit).stdout?.trim() ?? '';
  return async () => {
    try {
      const dirStat = lstatSync(dataDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        log(`数据目录不是普通目录或为符号链接（L201）：${dataDir}`);
        return false;
      }
    } catch (error) {
      log(`无法检查数据目录 ${dataDir}：${message(error)}`);
      return false;
    }
    const beforeStamp = readAccessUrlStamp(dataDir, log);
    if (beforeStamp === 'invalid') return false;
    const beforeKey = beforeStamp ? `${beforeStamp.ino}:${beforeStamp.mtimeMs}` : null;
    const restartStartedAtMs = now();
    ctl('reset-failed', unit);
    const restarted = ctl('restart', unit);
    if (restarted.status !== 0) { log(`重启 ${unit} 失败：${(restarted.stderr ?? '').trim().slice(0, 200)}`); return false; }
    const deadline = now() + waitMs;
    while (now() < deadline) {
      await sleepFn(pollMs);
      if (show('ActiveState') !== 'active') continue;
      const afterStamp = readAccessUrlStamp(dataDir, log);
      if (afterStamp === 'invalid') return false;
      if (!afterStamp) continue;
      const afterKey = `${afterStamp.ino}:${afterStamp.mtimeMs}`;
      if (beforeKey !== null && afterKey === beforeKey) continue;
      if (beforeStamp !== null) {
        if (!(afterStamp.mtimeMs > beforeStamp.mtimeMs)) continue;
      } else if (afterStamp.mtimeMs < restartStartedAtMs) {
        continue;
      }
      const pid = show('MainPID');
      if (!/^[1-9]\d*$/.test(pid)) continue;
      const restarts = show('NRestarts');
      await sleepFn(holdMs);
      const holdStamp = readAccessUrlStamp(dataDir, log);
      if (holdStamp === 'invalid' || !holdStamp) return false;
      return show('ActiveState') === 'active' && show('MainPID') === pid && show('NRestarts') === restarts;
    }
    return false;
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    dir: { type: 'string' }, config: { type: 'string' }, 'data-dir': { type: 'string' }, 'workbench-env': { type: 'string' }, 'workbench-data': { type: 'string' }, unit: { type: 'string' },
    recover: { type: 'boolean' },
  } });
  if (!values.dir || !values.config || !values['data-dir']) throw new Error('需要 --dir、--config 与 --data-dir');
  const log = (line: string): void => { process.stderr.write(`${line}\n`); };
  const unit = values.unit ?? 'trading-platform.service';
  if (values.recover) {
    // ExecStopPost: runs after every stop of the helper; acts only when an import was left unsettled.
    recoverImportHelper({ dir: values.dir, configFile: values.config, dataDir: values['data-dir'], unit, log });
    return;
  }
  await runImportHelper({
    dir: values.dir, configFile: values.config, dataDir: values['data-dir'], workbenchEnv: values['workbench-env'] ?? WORKBENCH_ENV,
    ...(values['workbench-data'] ? { workbenchData: values['workbench-data'] } : {}),
    restart: systemdRestart(unit, values['data-dir'], log), log,
  });
}

if (import.meta.main) main().catch(error => { process.stderr.write(`导入助手失败：${message(error)}\n`); process.exitCode = 1; });
