// The root side of the page's online update (docs/update.md), started by trading-platform-update.path when the service
// leaves update-request.json in the update hand-off directory. It takes the request (a version only), checks it is a
// vX.Y.Z newer than the installed release, verifies the signed SHA256SUMS for that version, checks install.sh against
// the sums and runs `bash install.sh --version <version>`: the same download, config check, restart, health check and
// rollback as the one-line install. Its progress and the installer's last lines go to update-result.json for the page.
//
//   node update-helper.ts --dir /var/lib/trading-platform-update --app-dir /opt/trading-platform
//                         --data-dir /var/lib/trading-platform --request-uid <control UID> --request-gid <control GID>
//                         --conf-dir /etc/trading-platform --import-dir /var/lib/trading-platform-import --dex-conf-dir /etc/trading-platform-dex
//
// --recover (the unit's ExecStopPost) marks a result the helper left running as interrupted.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { fchownSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { assertNonRootOwner, sweepStaleTaken, takeHandoff, type SweepStaleTakenOptions } from './take-handoff.ts';
import {
  RELEASE_REPO, UPDATE_REQUEST_FILE, UPDATE_REQUEST_MAX_BYTES, UPDATE_REQUEST_STALE_MS,
  compareVersions, parseUpdateRequest, readInstalledVersion, writeHandoff,
} from './update-handoff.ts';
import { UPDATE_RESULT_FILE, readUpdateResult } from './update-legacy.ts';
import type { UpdateRequest, UpdateResult } from './update-types.ts';
export { assertNonRootOwner };

const OUTPUT_LINES = 40;
const LINE_CHARS = 300;
const WRITE_EVERY_MS = 2_000;
const HEARTBEAT_MS = 20_000;
export const RELEASE_BASE = `https://github.com/${RELEASE_REPO}/releases`;
export const RELEASE_PUBLIC_KEY = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVkaGwObWWyj9ZEacgtbVw5P/bsgi4lz4zTBMuPI8nNN3h9nQ8IWdHwS0thFPiixHvrGjHh0Tc0Pi0oD1c34g2g==';
// P-256 的 DER 签名不超过 72 字节，显式拒绝验证器可能忽略的尾部数据，与 shell 入口保持一致。
export const RELEASE_SIGNATURE_MAX_BYTES = 72;
export const RELEASE_MANIFEST_MAX_BYTES = 1_048_576;
export const RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES = 4_096;

export interface Owner { uid: number; gid: number }

type InstallerEnv = Record<'TP_APP_DIR' | 'TP_CONF_DIR' | 'TP_DATA_DIR' | 'TP_IMPORT_DIR' | 'TP_UPDATE_DIR' | 'TP_DEX_CONF_DIR' | 'TP_VERIFIED_SUMS_SHA256', string>;

export interface UpdateHelperOptions {
  /** The root-owned update hand-off directory, writable by the requesting account's private group. */
  dir: string;
  /** install.sh's APP_DIR: `current` there is the installed release. */
  appDir: string;
  /** The service's data directory: its owner is the service account. */
  dataDir: string;
  /** Rendered by the installer into the root unit. A stale unit can still recover or report a missing path. */
  confDir?: string;
  importDir?: string;
  dexConfDir?: string;
  /** UID/GID rendered into the root-owned update unit. Older single-process units use the owner of dataDir. */
  requestOwner?: Owner;
  checkHandoffDir?: (dir: string) => void;
  readOwner?: (path: string) => Owner;
  currentUid?: number;
  releaseBase?: string;
  /** In-process test fixtures only. The root CLI always uses the embedded P-256 SPKI key. */
  releasePublicKey?: string;
  /** Fetches `url` to `target`; throws with the reason. curl by default. */
  download?: (url: string, target: string, maxBytes?: number) => void;
  /** Runs the checked install.sh with the upgrade precondition, handing over each line it prints. */
  runInstaller?: (script: string, args: string[], onLine: (line: string) => void, env: InstallerEnv) => Promise<number>;
  now?: () => number;
  log?: (line: string) => void;
}

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** The hand-off directory must be root's and not writable by others, under a parent only root may change. */
function checkDir(dir: string): void {
  if (process.getuid?.() !== 0) return;
  for (const [path, groupWritable] of [[dir, true], [dirname(dir), false]] as const) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o002) !== 0 || (!groupWritable && (stat.mode & 0o020) !== 0)) {
      throw new Error(`${path} 须为 root 所有、其他人不可写的目录${groupWritable ? '' : '（且组不可写）'}`);
    }
  }
}

function writeResult(dir: string, result: UpdateResult, owner: Owner): void {
  writeHandoff(dir, UPDATE_RESULT_FILE, JSON.stringify(result), fd => { if (process.getuid?.() === 0) fchownSync(fd, owner.uid, owner.gid); });
}

/**
 * Takes the pending request as root: only a plain file of the service account with one link, small enough, is read.
 * It is removed either way, so a bad one is answered once and not taken again.
 */
export function takeUpdateRequest(dir: string, owner: { uid: number; gid?: number }, options?: SweepStaleTakenOptions): UpdateRequest | { invalid: string } | null {
  const path = join(dir, UPDATE_REQUEST_FILE);
  const sweepOpts: SweepStaleTakenOptions | undefined = owner.gid !== undefined
    ? { ...options, owner: options?.owner ?? { uid: owner.uid, gid: owner.gid } }
    : options;
  let text: string | null;
  try { text = takeHandoff(path, UPDATE_REQUEST_MAX_BYTES, owner.uid, sweepOpts); }
  catch (error) { return { invalid: message(error) }; }
  if (text === null) return null;
  try { return parseUpdateRequest(JSON.parse(text)); }
  catch (error) { return { invalid: error instanceof SyntaxError ? '请求不是有效 JSON' : message(error) }; }
}

function parseChecksums(body: string): Map<string, string> {
  if (body.includes('\0')) throw new Error('SHA256SUMS 含非法字符');
  const lines = body.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const hashes = new Map<string, string>();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(line);
    if (!match || hashes.has(match[2])) throw new Error('SHA256SUMS 条目格式无效或文件名重复');
    hashes.set(match[2], match[1]);
  }
  return hashes;
}

/** Reject ambiguous entries even if they occur after the file we need. */
export function checksumOf(sums: string, name: string): string | null {
  if (sums.includes('\0')) throw new Error('SHA256SUMS 含非法字符');
  const newline = sums.indexOf('\n');
  const body = sums.startsWith('# ') ? (newline === -1 ? '' : sums.slice(newline + 1)) : sums;
  return parseChecksums(body).get(name) ?? null;
}

function verifyRelease(sums: Buffer, signature: Buffer, version: string, publicKey: string): string {
  if (signature.length > RELEASE_SIGNATURE_MAX_BYTES) {
    throw new Error(`${version} 的 SHA256SUMS 发布签名长度异常`);
  }
  const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), type: 'spki', format: 'der' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
      || !verify('sha256', sums, { key, dsaEncoding: 'der' }, signature)) {
    throw new Error(`${version} 的 SHA256SUMS 签名校验失败`);
  }
  if (sums.includes(0)) throw new Error('SHA256SUMS 含非法字符');
  const text = sums.toString('utf8');
  const newline = text.indexOf('\n');
  if (newline === -1) throw new Error('SHA256SUMS 缺少版本');
  const header = text.slice(0, newline);
  const prefix = `# ${RELEASE_REPO} ${version} `;
  if (!header.startsWith(prefix) || !/^[0-9a-f]{40}$/.test(header.slice(prefix.length))) {
    throw new Error(`SHA256SUMS 的仓库、版本或提交与目标 ${version} 不符`);
  }
  const hashes = parseChecksums(text.slice(newline + 1));
  const expected = hashes.get('install.sh');
  if (!expected || !hashes.get('trading-platform.tar.gz')) throw new Error(`${version} 的 SHA256SUMS 缺少 install.sh 或 trading-platform.tar.gz`);
  return expected;
}

export function curlArgs(url: string, target: string, maxBytes?: number): string[] {
  return [
    '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--tlsv1.2',
    '--connect-timeout', '15', '--max-time', '120',
    ...(maxBytes !== undefined ? ['--max-filesize', String(maxBytes)] : []),
    '--retry', '3', '--retry-delay', '2', url, '-o', target,
  ];
}

function curl(url: string, target: string, maxBytes?: number): void {
  const run = spawnSync('curl', curlArgs(url, target, maxBytes), { encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'ignore', 'pipe'] });
  if (run.error) throw new Error(`无法运行 curl：${run.error.message}`);
  if (run.status !== 0) throw new Error(`下载失败：${url}（${(run.stderr || `curl 退出代码 ${run.status}`).trim().slice(0, 200)}）`);
}

function bash(script: string, args: string[], onLine: (line: string) => void, env: InstallerEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [script, ...args], { cwd: '/', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream, crlfDelay: Infinity }).on('line', onLine);
    child.on('error', reject);
    child.on('close', code => { resolve(code ?? 1); });
  });
}

// Colour codes and other control characters are dropped; the page shows plain lines.
const clean = (line: string): string => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trimEnd().slice(0, LINE_CHARS);

/** The installed release's version, or null when `current` has none (never installed by install.sh). */
function installedVersion(appDir: string): string | null {
  try { const found = readInstalledVersion(join(appDir, 'current')); return found.packaged ? found.version : null; } catch { return null; }
}

/** Marks a result left running (the helper was stopped or timed out) as interrupted; returns whether it did. */
export function recoverUpdate(dir: string, appDir: string, owner: Owner, now = Date.now()): boolean {
  let latest: UpdateResult | null;
  try { latest = readUpdateResult(dir); } catch { return false; }
  if (!latest || latest.phase !== 'running') return false;
  const installed = installedVersion(appDir);
  writeResult(dir, {
    ...latest, at: now, phase: 'failed', ...(installed ? { installed } : {}),
    message: `更新助手被中断（超时或被停止）${installed ? `，当前版本 ${installed}` : ''}；请在服务器上查看 journalctl -u trading-platform-update 后重新执行一键部署命令`,
  }, owner);
  return true;
}

/** Marks any unfinished update as interrupted during ExecStopPost cleanup. */
export function recoverUpdateHelper(options: {
  dir: string;
  appDir: string;
  dataDir: string;
  requestOwner?: Owner;
  checkHandoffDir?: (dir: string) => void;
  readOwner?: (path: string) => Owner;
  currentUid?: number;
  now?: () => number;
}): boolean {
  const { dir, appDir, dataDir, requestOwner, checkHandoffDir = checkDir, readOwner = statSync, currentUid, now = Date.now } = options;
  if (![dir, appDir, dataDir].every(isAbsolute)) throw new Error('目录须为绝对路径');
  checkHandoffDir(dir);
  const owner = requestOwner ?? readOwner(dataDir);
  assertNonRootOwner(owner, requestOwner ? '更新请求账户' : dataDir, currentUid);
  sweepStaleTaken(dir, { now: now(), owner, ...(currentUid !== undefined ? { currentUid } : {}) });
  return recoverUpdate(dir, appDir, owner, now());
}

/** Handles the pending request, if any; returns whether one was answered. */
export async function runUpdateHelper(options: UpdateHelperOptions): Promise<boolean> {
  const { dir, appDir, dataDir, checkHandoffDir = checkDir, readOwner = statSync, currentUid, releaseBase = RELEASE_BASE, download = curl, runInstaller = bash, now = Date.now, log = line => process.stderr.write(`${line}\n`) } = options;
  if (![dir, appDir, dataDir].every(isAbsolute)) throw new Error('目录须为绝对路径');
  checkHandoffDir(dir);
  const owner = options.requestOwner ?? readOwner(dataDir);
  assertNonRootOwner(owner, options.requestOwner ? '更新请求账户' : dataDir, currentUid);
  sweepStaleTaken(dir, { now: now(), owner, ...(currentUid !== undefined ? { currentUid } : {}) });
  if (recoverUpdate(dir, appDir, owner, now())) log('上一次更新没有正常结束，已标为中断');
  const request = takeUpdateRequest(dir, owner, { now: now(), owner, ...(currentUid !== undefined ? { currentUid } : {}) });
  if (!request) return false;
  const startedAt = now();
  const answer = (fields: Partial<UpdateResult> & Pick<UpdateResult, 'phase' | 'message'>): UpdateResult => {
    const result: UpdateResult = { id: 'id' in request ? request.id : null, version: 'version' in request ? request.version : null, from: null, startedAt, at: now(), output: [], ...fields };
    writeResult(dir, result, owner);
    return result;
  };
  if ('invalid' in request) { log(`更新请求无效：${request.invalid}`); answer({ phase: 'failed', message: `更新请求无效：${request.invalid}` }); return true; }
  const from = installedVersion(appDir);
  if (startedAt - request.at > UPDATE_REQUEST_STALE_MS) { answer({ phase: 'failed', from, message: '更新请求已过期（超过 2 分钟没被处理），请重新确认' }); return true; }
  if (!from) { answer({ phase: 'failed', from, message: `${appDir}/current 不是 install.sh 安装的版本，无法在线更新` }); return true; }
  if (compareVersions(request.version, from) <= 0) { answer({ phase: 'failed', from, installed: from, message: `目标版本 ${request.version} 不比已装版本 ${from} 新，未更新` }); return true; }

  const { confDir, importDir, dexConfDir } = options;
  if (!confDir || !importDir || !dexConfDir || ![confDir, importDir, dexConfDir].every(isAbsolute)) {
    answer({ phase: 'failed', from, installed: from, message: '更新单元缺少有效安装目录，请沿用原安装路径重新执行一键部署命令' });
    return true;
  }
  const paths = {
    TP_APP_DIR: appDir, TP_CONF_DIR: confDir, TP_DATA_DIR: dataDir,
    TP_IMPORT_DIR: importDir, TP_UPDATE_DIR: dir, TP_DEX_CONF_DIR: dexConfDir,
  };

  log(`在线更新：${from} → ${request.version}`);
  const output: string[] = [];
  let step: UpdateResult['step'] = 'download', status = `下载 ${request.version} 的安装脚本`;
  const progress = () => answer({ phase: 'running', from, step, message: status, output: [...output] });
  progress();
  const work = mkdtempSync(join(tmpdir(), 'tp-update-'));
  try {
    const script = join(work, 'install.sh');
    let sumsDigest: string;
    try {
      const base = `${releaseBase}/download/${request.version}`;
      const manifest = join(work, 'SHA256SUMS');
      download(`${base}/SHA256SUMS`, manifest, RELEASE_MANIFEST_MAX_BYTES);
      download(`${base}/SHA256SUMS.sig`, `${manifest}.sig`, RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES);
      if (statSync(manifest).size > RELEASE_MANIFEST_MAX_BYTES) {
        throw new Error(`${request.version} 的 SHA256SUMS 超过 ${RELEASE_MANIFEST_MAX_BYTES} 字节上限`);
      }
      if (statSync(`${manifest}.sig`).size > RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES) {
        throw new Error(`${request.version} 的 SHA256SUMS.sig 超过 ${RELEASE_SIGNATURE_DOWNLOAD_MAX_BYTES} 字节上限`);
      }
      const sums = readFileSync(manifest);
      const expected = verifyRelease(sums, readFileSync(`${manifest}.sig`), request.version, options.releasePublicKey ?? RELEASE_PUBLIC_KEY);
      // Bind the installer's second download to the exact bytes that authorized this script.
      sumsDigest = createHash('sha256').update(sums).digest('hex');
      download(`${base}/install.sh`, script);
      const bytes = readFileSync(script);
      if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error(`${request.version} 的 install.sh 与 SHA256SUMS 不一致`);
      if (!/^# TP_PAGE_UPGRADE_GUARD=1$/m.test(bytes.toString('utf8'))) throw new Error(`${request.version} 的安装器不支持持锁核对起始版本。要安装该版本，请在服务器上显式指定 --version`);
    } catch (error) {
      const current = installedVersion(appDir);
      answer({ phase: 'failed', from, step, ...(current ? { installed: current } : {}), message: message(error), output });
      log(`在线更新失败：${message(error)}`);
      return true;
    }
    const current = installedVersion(appDir);
    if (current !== from) {
      answer({ phase: 'failed', from, step, ...(current ? { installed: current } : {}), message: `下载期间已装版本从 ${from} 变为 ${current ?? '未知'}，请重新确认`, output });
      return true;
    }
    step = 'install'; status = `正在执行 ${request.version} 的 install.sh`;
    progress();
    let dirty = false, wroteAt = now();
    const timer = setInterval(() => {
      if (!dirty && now() - wroteAt < HEARTBEAT_MS) return;
      dirty = false; wroteAt = now();
      try { progress(); } catch (error) { log(`无法写入更新进度：${message(error)}`); }
    }, WRITE_EVERY_MS);
    let code: number;
    try {
      // An older installer rejects this mandatory argument before doing any work.
      code = await runInstaller(script, ['--version', request.version, '--upgrade-from', from], raw => {
        const line = clean(raw);
        if (!line) return;
        output.push(line);
        if (output.length > OUTPUT_LINES) output.splice(0, output.length - OUTPUT_LINES);
        status = line; dirty = true;
        log(`install.sh: ${line}`);
      }, { ...paths, TP_VERIFIED_SUMS_SHA256: sumsDigest });
    } catch (error) { code = -1; output.push(`无法运行 install.sh：${message(error)}`); }
    finally { clearInterval(timer); }
    const installed = installedVersion(appDir);
    if (code === 0 && installed === request.version) {
      answer({ phase: 'done', from, step, installed, message: `已更新到 ${request.version}`, output });
      log(`在线更新完成：${request.version}`);
    } else {
      const last = [...output].reverse().find(line => line.startsWith('安装失败：')) ?? output.at(-1);
      const reason = code === 0 ? `install.sh 已结束，但当前版本是 ${installed ?? '未知'}` : last ?? `install.sh 退出代码 ${code}`;
      answer({ phase: 'failed', from, step, ...(installed ? { installed } : {}), message: `${reason}${installed && code !== 0 ? `（当前版本 ${installed}）` : ''}`, output });
      log(`在线更新失败：${reason}`);
    }
    return true;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

async function main(): Promise<void> {
  // Not strict: a helper rolled back by install.sh keeps working under a newer unit that passes options it does not know
  // (docs/update.md: the unit's options are only ever added).
  const { values } = parseArgs({ strict: false, options: { dir: { type: 'string' }, 'app-dir': { type: 'string' }, 'data-dir': { type: 'string' },
    'conf-dir': { type: 'string' }, 'import-dir': { type: 'string' }, 'dex-conf-dir': { type: 'string' },
    'request-uid': { type: 'string' }, 'request-gid': { type: 'string' }, recover: { type: 'boolean' } } });
  const text = (value: string | boolean | undefined): string | undefined => typeof value === 'string' ? value : undefined;
  const dir = text(values.dir), appDir = text(values['app-dir']), dataDir = text(values['data-dir']);
  if (!dir || !appDir || !dataDir) throw new Error('需要 --dir、--app-dir 与 --data-dir');
  const uid = text(values['request-uid']), gid = text(values['request-gid']);
  let requestOwner: Owner | undefined;
  if (uid !== undefined || gid !== undefined) {
    if (![uid, gid].every(value => value && /^[1-9]\d{0,9}$/.test(value) && Number(value) < 0xffffffff)) throw new Error('控制面账户的 UID、GID 无效');
    requestOwner = { uid: Number(uid), gid: Number(gid) };
  }
  const log = (line: string): void => { process.stderr.write(`${line}\n`); };
  if (values.recover === true) {
    if (recoverUpdateHelper({ dir, appDir, dataDir, requestOwner })) log('更新助手被中断，已把未结束的更新标为中断');
    return;
  }
  await runUpdateHelper({ dir, appDir, dataDir, requestOwner, log,
    confDir: text(values['conf-dir']), importDir: text(values['import-dir']), dexConfDir: text(values['dex-conf-dir']) });
}

if (import.meta.main) main().catch(error => { process.stderr.write(`更新助手失败：${message(error)}\n`); process.exitCode = 1; });
