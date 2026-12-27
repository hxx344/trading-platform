// Importing from the workbench: an existing config only extended (a retired ASTER `pairs` block kept as it is), the
// files written private without a key in the output, and the page's helper putting the files back when the service
// does not start on them. The ASTER pairs themselves no longer come over (docs/pair-removal.md).
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileText, planImport, readExisting, readWorkbench, readerIdentity } from '../src/service/import-workbench.ts';
import { optionalSourceText, withDatabasePath } from '../src/service/workbench-source.ts';
import { submitImportRequest } from '../src/service/import-channel.ts';
import { REQUEST_FILE, RESULT_FILE, RUNNING_STALE_MS, parseImportBody, parseImportRequest, readImportResult } from '../src/service/import-handoff.ts';
import { takeImportRequest, writeImportResult } from '../src/service/import-helper-channel.ts';
import { assertNonRootOwner, runImportHelper, systemdRestart } from '../src/service/import-helper.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { addressOf } from '../src/aster/eip712.ts';

const key = (byte: string) => '0x' + byte.repeat(32);
const wallet = (user: string, byte: string) => ({ user, signer: addressOf(key(byte)), privateKey: key(byte) });
const MAIN = wallet('0x' + '1a'.repeat(20), '21'), LONG = wallet('0x' + '2b'.repeat(20), '22'), SHORT = wallet('0x' + '3c'.repeat(20), '23');
/** What a server set up before the ASTER pairs were retired still has in config.json: kept, never read. */
const RETIRED_PAIRS = [{
  id: 'xau', main: 'main', long: 'long-1', short: 'short-1',
  transfer: { threshold: '10', minTransfer: '1', maxTransfer: '1000', bufferRatio: '0.05', longReserve: '0', shortReserve: '0', cooldownMs: 30_000, checkIntervalMs: 5_000 },
  adl: { autoReduce: true, batchNotional: '1000' },
}];
const RETIRED_ACCOUNTS = { main: MAIN, 'long-1': LONG, 'short-1': SHORT };
const noKeys = (text: string) => { for (const item of [MAIN, LONG, SHORT]) assert.ok(!text.includes(item.privateKey.slice(2)), '输出不得含私钥'); };

test('导入只改写独立密钥文件，拒绝保留名称、别名和硬链接', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-import-target-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json'), custom = join(dir, 'venue-keys.json');
  const select = (path: string) => writeFileSync(config, JSON.stringify({ secretsFile: path }), { mode: 0o600 });
  writeFileSync(custom, '{"accounts":{}}', { mode: 0o600 });
  select(custom);
  assert.equal(readExisting(config).secretsFile, custom);
  for (const name of ['config.json', 'environment', 'login-password', '.import-undo.json', 'secrets.example.json']) {
    select(join(dir, name));
    assert.throws(() => readExisting(config), /保留名称/);
  }
  select(dir + '/sub/../venue-keys.json');
  assert.throws(() => readExisting(config), /路径别名/);
  linkSync(custom, join(dir, 'other-name.json'));
  select(custom);
  assert.throws(() => readExisting(config), /硬链接/);
});

/** A workbench data directory with only its Monitor module (nothing in it is read for the monitor). */
function workbench() {
  const root = mkdtempSync(join(tmpdir(), 'tp-import-'));
  const data = join(root, 'data');
  mkdirSync(join(data, 'modules', 'monitor'), { recursive: true });
  writeFileSync(join(root, 'workbench.env'), `DATA_DIR=${data}\n`);
  return { root, data, envFile: join(root, 'workbench.env') };
}

test('导入工作台：已有 config.json 的 pairs 与 budget.adlReserve 原样保留，首次导入不再写 pairs', () => {
  const wb = workbench();
  try {
    const { data } = readWorkbench(wb.envFile, undefined);
    assert.equal(data, wb.data);
    const monitor = { workbench: true };
    const fresh = planImport(null, { secretsFile: '/etc/trading-platform/secrets.json', monitor });
    assert.equal(fresh.config.pairs, undefined, '首次导入不写 pairs');
    assert.equal(fresh.monitor?.status, 'added');
    assert.ok(fresh.config.monitor);

    const existing = {
      config: { secretsFile: '/etc/trading-platform/secrets.json', port: 4800, budget: { limitPerMinute: 1200, adlReserve: 200 }, pairs: RETIRED_PAIRS },
      secrets: { accounts: RETIRED_ACCOUNTS, feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/mine12345' } },
    };
    const before = structuredClone(existing);
    const plan = planImport(existing, { secretsFile: '/unused', monitor });
    assert.equal(plan.monitor?.status, 'added');
    assert.deepEqual(plan.config.pairs, RETIRED_PAIRS, '已下线配对的 pairs 原样保留');
    assert.deepEqual(plan.config.budget, existing.config.budget);
    assert.equal(plan.config.port, 4800);
    assert.deepEqual(plan.secrets, existing.secrets, '配对账户的密钥原样保留');
    assert.deepEqual(existing, before, '不改动传入的现有配置');
    assert.equal(Object.hasOwn(parseServiceConfig(plan.config), 'pairs'), false);
    // Nothing new: the files stay as they are, pairs included.
    const again = planImport({ config: plan.config, secrets: plan.secrets }, { secretsFile: '/unused', monitor });
    assert.equal(again.monitor?.status, 'skipped');
    assert.deepEqual(again.config, plan.config);
  } finally { rmSync(wb.root, { recursive: true, force: true }); }
});

test('导入来源：拒绝中间目录链接和超限文本；允许同一工作台的普通文件并区分缺失文件；不像工作台的目录报错', t => {
  const wb = workbench();
  t.after(() => rmSync(wb.root, { recursive: true, force: true }));
  const modules = join(wb.data, 'modules'), saved = join(wb.data, 'original-modules');
  const env = join(modules, 'monitor', '.env');
  writeFileSync(env, 'A=B');
  assert.equal(optionalSourceText(wb.data, env, 3), 'A=B');
  assert.equal(optionalSourceText(wb.data, join(modules, 'absent'), 3), null);
  assert.throws(() => optionalSourceText(wb.data, env, 2), /超过/);
  renameSync(modules, saved);
  symlinkSync(saved, modules, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readWorkbench(wb.envFile, undefined), /不是目录/);
  rmSync(modules);
  assert.throws(() => readWorkbench(wb.envFile, undefined), /没有在 .* 找到工作台数据/);
  assert.throws(() => readWorkbench(wb.envFile, 'relative/data'), /须为绝对路径/);
});

test('Linux 导入来源：按目录可遍历性检查写权限，私有目录也拒绝硬链接及异常 SQLite 伴随文件', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync('/tmp/tp-source-modes-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'modules'), file = join(dir, 'state'), sidecar = file + '-wal';
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  writeFileSync(file, 'fixture');
  chmodSync(file, 0o664);
  assert.equal(optionalSourceText(root, file, 64), 'fixture');
  linkSync(file, join(root, 'alias'));
  assert.throws(() => optionalSourceText(root, file, 64), /硬链接/);
  rmSync(join(root, 'alias'));
  chmodSync(root, 0o755);
  assert.throws(() => optionalSourceText(root, file, 64), /写权限/);
  chmodSync(file, 0o644);
  chmodSync(dir, 0o775);
  assert.throws(() => optionalSourceText(root, file, 64), /写权限/);
  chmodSync(dir, 0o755);
  writeFileSync(sidecar, '');
  chmodSync(sidecar, 0o666);
  assert.throws(() => withDatabasePath(root, file, () => true), /写权限/);
  chmodSync(root, 0o700);
  assert.equal(withDatabasePath(root, file, () => true), true);
  linkSync(sidecar, join(root, 'wal-alias'));
  assert.throws(() => withDatabasePath(root, file, () => true), /硬链接/);
});

test('导入工作台：root 以工作台属主身份读取；现有密钥文件或配置不合格时先报错，不导入', () => {
  // SQLite may add -wal/-shm on a read; made by the database's owner they never stop the workbench writing.
  assert.deepEqual(readerIdentity({ uid: 990, gid: 991 }, 0), { uid: 990, gid: 991 });
  assert.deepEqual(readerIdentity({ uid: 0, gid: 0 }, 0), {});
  assert.deepEqual(readerIdentity({ uid: 990, gid: 991 }, 1000), {});
  const monitor = { workbench: false };
  assert.throws(() => planImport({ config: { secretsFile: '/x/secrets.json' }, secrets: { accounts: { old: { user: '0x' + '11'.repeat(20) } } } }, { secretsFile: '/x/secrets.json', monitor }), /现有密钥文件未通过检查/);
  assert.throws(() => planImport({ config: { secretsFile: '/x/secrets.json', crossex: {} }, secrets: { accounts: {} } }, { secretsFile: '/x/secrets.json', monitor }), /现有配置未通过检查/);
});

test('导入工作台：命令行写出 600 的配置与密钥，输出不含私钥；试运行与无新增时不写文件；不再接受 --pairs', () => {
  const wb = workbench();
  const conf = join(wb.root, 'conf');
  mkdirSync(conf);
  const run = (...extra: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, '../src/service/import-workbench.ts'),
    '--config', join(conf, 'config.json'), '--workbench-env', wb.envFile, ...extra], { encoding: 'utf8' });
  try {
    const none = run();
    assert.equal(none.status, 1);
    assert.match(none.stderr, /请指定要导入的内容：--oil、--options、--monitor/);
    const pairs = run('--pairs', 'gold');
    assert.equal(pairs.status, 1);
    assert.throws(() => statSync(join(conf, 'config.json')));

    const dry = run('--monitor', '--dry-run');
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /试运行/);
    assert.throws(() => statSync(join(conf, 'config.json')));

    const first = run('--monitor');
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /启用行情监控/);
    assert.doesNotMatch(first.stdout, /配对/);
    for (const name of ['config.json', 'secrets.json']) assert.equal(statSync(join(conf, name)).mode & 0o777, 0o600);
    const config = JSON.parse(readFileSync(join(conf, 'config.json'), 'utf8')) as { secretsFile: string; pairs?: unknown; monitor?: unknown };
    assert.equal(config.secretsFile, join(conf, 'secrets.json'));
    assert.equal(config.pairs, undefined);
    assert.ok(config.monitor);

    // A config.json that still has the retired pairs: extended, the pairs and their keys kept, nothing printed of them.
    writeFileSync(join(conf, 'config.json'), fileText({ secretsFile: join(conf, 'secrets.json'), pairs: RETIRED_PAIRS }), { mode: 0o600 });
    writeFileSync(join(conf, 'secrets.json'), fileText({ accounts: RETIRED_ACCOUNTS }), { mode: 0o600 });
    const kept = run('--monitor');
    assert.equal(kept.status, 0, kept.stderr);
    noKeys(kept.stdout + kept.stderr);
    const after = JSON.parse(readFileSync(join(conf, 'config.json'), 'utf8')) as { pairs?: unknown; monitor?: unknown };
    assert.deepEqual(after.pairs, RETIRED_PAIRS);
    assert.ok(after.monitor);
    assert.deepEqual(JSON.parse(readFileSync(join(conf, 'secrets.json'), 'utf8')), { accounts: RETIRED_ACCOUNTS });

    const before = readFileSync(join(conf, 'config.json'), 'utf8');
    const second = run('--monitor');
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /没有新的行情监控，配置未改动/);
    assert.equal(readFileSync(join(conf, 'config.json'), 'utf8'), before);
  } finally { rmSync(wb.root, { recursive: true, force: true }); }
});

test('导入工作台：坏的密钥文件报错不带原文，符号链接、目录外与缺 config 的密钥文件都拒绝改写', () => {
  const wb = workbench();
  const conf = join(wb.root, 'conf');
  mkdirSync(conf);
  const run = () => spawnSync(process.execPath, [join(import.meta.dirname, '../src/service/import-workbench.ts'),
    '--config', join(conf, 'config.json'), '--workbench-env', wb.envFile, '--monitor'], { encoding: 'utf8' });
  const config = (secretsFile: string) => writeFileSync(join(conf, 'config.json'), JSON.stringify({ secretsFile }), { mode: 0o600 });
  try {
    writeFileSync(join(conf, 'secrets.json'), '{"accounts": {"x": {"privateKey": deadbeefcafe0123456789}}}', { mode: 0o600 });
    let result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /已存在但没有 config.json/);
    config(join(conf, 'secrets.json'));
    result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /现有密钥文件不是有效的 JSON/);
    assert.ok(!result.stderr.includes('deadbeef'), result.stderr);

    rmSync(join(conf, 'secrets.json'));
    writeFileSync(join(wb.root, 'real.json'), '{"accounts": {}}', { mode: 0o600 });
    symlinkSync(join(wb.root, 'real.json'), join(conf, 'secrets.json'));
    result = run();
    assert.match(result.stderr, /是符号链接，不自动改写/);

    config(join(wb.root, 'elsewhere.json'));
    result = run();
    assert.match(result.stderr, /不在 .* 下，不自动改写/);
  } finally { rmSync(wb.root, { recursive: true, force: true }); }
});

test('页面导入通道：页面请求逐项校验；请求只认服务账户的单链接普通文件，读后删除；一次只处理一个', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-channel-'));
  const owner = { uid: process.getuid!(), gid: process.getgid!() };
  try {
    assert.throws(() => parseImportBody({ action: 'import' }), /请勾选导入原油执行账户/);
    assert.throws(() => parseImportBody({ action: 'import', pairs: ['gold'], monitor: true }), /ASTER 配对已下线/);
    assert.throws(() => parseImportBody({ action: 'import', pairs: 'gold', monitor: true }), /ASTER 配对已下线/);
    assert.throws(() => parseImportBody({ action: 'preview', pairs: ['a'] }), /ASTER 配对已下线/);
    assert.throws(() => parseImportBody({ action: 'preview', monitor: true }), /预览不选导入内容/);
    // A page from before the removal still sends an empty pairs list: accepted, and dropped.
    assert.deepEqual(parseImportBody({ action: 'import', pairs: [], monitor: true }), { action: 'import', monitor: true });
    assert.deepEqual(parseImportBody({ action: 'preview', pairs: [] }), { action: 'preview' });
    assert.throws(() => parseImportRequest({ id: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff', at: 1, action: 'import', pairs: ['xau'] }), /ASTER 配对已下线/);
    assert.throws(() => parseImportBody({ action: 'delete' }), /导入操作无效/);
    assert.throws(() => parseImportBody({ action: 'preview', extra: 1 }));
    assert.equal(takeImportRequest(dir, owner), null);
    assert.equal(readImportResult(dir), null);

    // Someone else's file, a link (its target untouched) or a file with a second link is not taken, and is removed.
    submitImportRequest(dir, { action: 'preview' });
    assert.match((takeImportRequest(dir, { uid: owner.uid + 1 }) as { invalid: string }).invalid, /不属于服务账户/);
    assert.equal(existsSync(join(dir, REQUEST_FILE)), false);
    writeFileSync(join(dir, 'target'), '{}');
    symlinkSync(join(dir, 'target'), join(dir, REQUEST_FILE));
    assert.match((takeImportRequest(dir, owner) as { invalid: string }).invalid, /符号链接/);
    assert.equal(existsSync(join(dir, REQUEST_FILE)), false);
    assert.equal(readFileSync(join(dir, 'target'), 'utf8'), '{}');
    submitImportRequest(dir, { action: 'preview' });
    linkSync(join(dir, REQUEST_FILE), join(dir, 'second'));
    assert.match((takeImportRequest(dir, owner) as { invalid: string }).invalid, /多个硬链接/);
    writeFileSync(join(dir, REQUEST_FILE), '{"id":"x"', { mode: 0o600 });
    assert.match((takeImportRequest(dir, owner) as { invalid: string }).invalid, /不是有效 JSON/);

    // One at a time: a request not yet taken blocks the next until it is stale; a result still running blocks too.
    const { id } = submitImportRequest(dir, { action: 'import', monitor: true });
    assert.throws(() => submitImportRequest(dir, { action: 'preview' }), /还没有被处理/);
    const old = (Date.now() - 200_000) / 1000;
    utimesSync(join(dir, REQUEST_FILE), old, old);
    const replaced = submitImportRequest(dir, { action: 'preview' });
    assert.notEqual(replaced.id, id);
    const taken = takeImportRequest(dir, owner) as { id: string; action: string };
    assert.deepEqual([taken.id, taken.action], [replaced.id, 'preview']);
    assert.equal(existsSync(join(dir, REQUEST_FILE)), false);
    writeImportResult(dir, { id: replaced.id, action: 'preview', at: Date.now(), phase: 'running', message: '正在读取工作台' }, owner);
    assert.equal(statSync(join(dir, RESULT_FILE)).mode & 0o777, 0o600);
    assert.throws(() => submitImportRequest(dir, { action: 'preview' }), /正在处理/);
    writeImportResult(dir, { id: replaced.id, action: 'preview', at: Date.now() - RUNNING_STALE_MS - 1000, phase: 'running', message: '' }, owner);
    submitImportRequest(dir, { action: 'preview' });
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [], '不留临时文件');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('页面导入：预览列出可导入的模块；导入写好文件并重启服务，启动失败时原样恢复并再次重启；已下线配对的 pairs 原样保留', async () => {
  const wb = workbench();
  const conf = join(wb.root, 'conf'), dir = join(wb.root, 'import'), data = join(wb.root, 'svc');
  for (const path of [conf, dir, data]) mkdirSync(path);
  const configFile = join(conf, 'config.json'), secretsFile = join(conf, 'secrets.json');
  // The empty config install.sh writes on a first setup.
  writeFileSync(secretsFile, fileText({ accounts: {} }), { mode: 0o600 });
  writeFileSync(configFile, fileText({ secretsFile }), { mode: 0o600 });
  let healthy = true;
  const restarts: string[] = [];
  const options = {
    dir, configFile, dataDir: data, workbenchEnv: wb.envFile, log: () => undefined,
    // The first restart after an import comes back as `healthy` says; the one after putting the files back always runs.
    restart: async () => { restarts.push(readFileSync(configFile, 'utf8')); return restarts.length > 1 || healthy; },
  };
  try {
    const preview = submitImportRequest(dir, { action: 'preview' });
    assert.equal(await runImportHelper(options), 1);
    const shown = readImportResult(dir)!;
    assert.deepEqual([shown.id, shown.phase], [preview.id, 'done']);
    assert.deepEqual([shown.monitor?.status, shown.monitor?.workbench], ['added', true]);
    assert.match(shown.message, /^已读取工作台；/);
    assert.match(shown.message, /行情监控可以启用/);
    assert.doesNotMatch(shown.message, /配对/);
    assert.equal('preview' in shown, false, '预览不再列出配对');
    assert.deepEqual(restarts, [], '预览不重启');

    const before = { config: readFileSync(configFile, 'utf8'), secrets: readFileSync(secretsFile, 'utf8') };
    healthy = false;
    const failing = submitImportRequest(dir, { action: 'import', monitor: true });
    await runImportHelper(options);
    const undone = readImportResult(dir)!;
    assert.deepEqual([undone.id, undone.phase], [failing.id, 'failed']);
    assert.match(undone.message, /已恢复导入前的配置并确认服务运行正常/);
    assert.equal(restarts.length, 2);
    assert.match(restarts[0]!, /"monitor"/, '第一次重启时配置里已有导入的行情监控');
    assert.deepEqual({ config: readFileSync(configFile, 'utf8'), secrets: readFileSync(secretsFile, 'utf8') }, before, '原样恢复');

    // A request that waited past its life (install.sh held the lock) is answered, not run.
    const stale = submitImportRequest(dir, { action: 'import', monitor: true }, () => Date.now() - 130_000);
    await runImportHelper(options);
    assert.deepEqual([readImportResult(dir)!.id, readImportResult(dir)!.phase], [stale.id, 'failed']);
    assert.match(readImportResult(dir)!.message, /已作废未执行/);
    assert.equal(restarts.length, 2);

    // A config the service would not start on (here: a check that fails) is put back without a restart.
    submitImportRequest(dir, { action: 'import', monitor: true });
    await runImportHelper({ ...options, checkConfig: () => { throw new Error('测试：检查失败'); } });
    assert.match(readImportResult(dir)!.message, /未通过服务检查（测试：检查失败），已恢复导入前的配置/);
    assert.deepEqual({ config: readFileSync(configFile, 'utf8'), secrets: readFileSync(secretsFile, 'utf8') }, before);
    assert.equal(restarts.length, 2);

    // An import the helper was stopped in the middle of (its undo record still there) is settled on the next start.
    const undo = join(conf, '.import-undo.json');
    const half = fileText({ secretsFile, monitor: { note: 'half-written' } });
    const boot = (() => { try { return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return null; } })();
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    const leave = (record: object) => writeFileSync(undo, JSON.stringify({ requestId: 'r-old', bootId: boot, at: Date.now(), configFile, secretsFile, text: before, written: { config: sha(half), secrets: sha(before.secrets) }, ...record }), { mode: 0o600 });
    const files = () => ({ config: readFileSync(configFile, 'utf8'), secrets: readFileSync(secretsFile, 'utf8') });
    writeFileSync(join(conf, 'secrets.json.import.99999'), 'left by a stopped import');
    // Same boot, files as the import wrote them: put back, the service restarted, answered under the old request's id.
    leave({}); writeFileSync(configFile, half);
    restarts.length = 0; healthy = true;
    assert.equal(await runImportHelper(options), 0);
    assert.deepEqual(files(), before);
    assert.equal(existsSync(undo), false);
    assert.equal(existsSync(join(conf, 'secrets.json.import.99999')), false, '残留的临时文件被清理');
    assert.equal(restarts.length, 1);
    assert.deepEqual([readImportResult(dir)!.id, readImportResult(dir)!.phase], ['r-old', 'failed']);
    assert.match(readImportResult(dir)!.message, /上一次页面导入被中断，已恢复导入前的配置（若勾选了资产账本，账本可能已写入并保留，请在资产页核对）并重启了服务/);
    // Files changed since the import (install.sh, by hand): kept, and the record dropped.
    const edited = fileText({ secretsFile, monitor: { note: 'edited-later' } });
    leave({}); writeFileSync(configFile, edited);
    await runImportHelper(options);
    assert.equal(readFileSync(configFile, 'utf8'), edited);
    assert.equal(existsSync(undo), false);
    assert.equal(restarts.length, 1);
    assert.match(readImportResult(dir)!.message, /配置之后已被改动，保留现有配置/);
    // After a reboot, or long after the helper's run, a complete import the service accepts is kept: it may have run on it.
    for (const record of [{ bootId: 'another-boot' }, { at: Date.now() - 20 * 60_000 }]) {
      leave(record); writeFileSync(configFile, half);
      await runImportHelper({ ...options, checkConfig: () => 'ok' });
      assert.equal(readFileSync(configFile, 'utf8'), half);
      assert.equal(existsSync(undo), false);
      assert.deepEqual([readImportResult(dir)!.phase, restarts.length], ['done', 1]);
      assert.match(readImportResult(dir)!.message, /配置检查通过、可能已在使用，已保留导入结果/);
    }
    // A half-written one (only one file as imported) goes back even then.
    leave({ bootId: 'another-boot', written: { config: sha(half), secrets: sha('other keys') } }); writeFileSync(configFile, half);
    await runImportHelper({ ...options, checkConfig: () => 'ok' });
    assert.deepEqual(files(), before);
    assert.equal(restarts.length, 2);
    restarts.length = 1; writeFileSync(configFile, half);
    // A record that cannot be trusted is moved aside, not acted on.
    writeFileSync(undo, JSON.stringify({ configFile, secretsFile: '/etc/passwd', text: before }));
    await runImportHelper(options);
    assert.equal(readFileSync(configFile, 'utf8'), half);
    assert.ok(existsSync(`${undo}.invalid`));
    assert.match(readImportResult(dir)!.message, /撤销记录无效/);
    rmSync(`${undo}.invalid`);
    writeFileSync(configFile, before.config);
    assert.equal(restarts.length, 1);

    // A result that cannot be written does not stop the import half-way: it still restarts and settles.
    restarts.length = 0; healthy = true;
    submitImportRequest(dir, { action: 'import', monitor: true });
    rmSync(join(dir, RESULT_FILE)); mkdirSync(join(dir, RESULT_FILE));
    await runImportHelper(options);
    assert.equal(restarts.length, 1);
    assert.match(readFileSync(configFile, 'utf8'), /"monitor"/);
    assert.equal(existsSync(undo), false);
    rmSync(join(dir, RESULT_FILE), { recursive: true });

    // A server upgraded from before the removal: its pairs block and the pair accounts' keys come through untouched,
    // and the service's own check (run for real here) accepts them.
    const legacy = { config: fileText({ secretsFile, budget: { limitPerMinute: 1200, adlReserve: 200 }, pairs: RETIRED_PAIRS }), secrets: fileText({ accounts: RETIRED_ACCOUNTS }) };
    writeFileSync(configFile, legacy.config); writeFileSync(secretsFile, legacy.secrets);
    restarts.length = 0; healthy = true;
    const done = submitImportRequest(dir, { action: 'import', pairs: [], monitor: true });
    await runImportHelper(options);
    const result = readImportResult(dir)!;
    assert.deepEqual([result.id, result.phase], [done.id, 'done'], result.message);
    assert.equal(result.monitor?.status, 'added');
    assert.match(result.message, /已导入 行情监控，服务已重启/);
    assert.equal(restarts.length, 1);
    noKeys(readFileSync(join(dir, RESULT_FILE), 'utf8'));
    const config = JSON.parse(readFileSync(configFile, 'utf8')) as { pairs?: unknown; budget?: unknown; monitor?: unknown };
    assert.deepEqual(config.pairs, RETIRED_PAIRS, 'pairs 原样保留');
    assert.deepEqual(config.budget, { limitPerMinute: 1200, adlReserve: 200 });
    assert.ok(config.monitor);
    assert.equal(readFileSync(secretsFile, 'utf8'), legacy.secrets, '配对账户的密钥原样保留');
    for (const file of [configFile, secretsFile]) assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(existsSync(undo), false, '导入落定后不留撤销文件');

    // Nothing new to bring over: answered without writing or restarting.
    submitImportRequest(dir, { action: 'import', monitor: true });
    await runImportHelper(options);
    assert.deepEqual([readImportResult(dir)!.phase, restarts.length], ['failed', 1]);
    assert.match(readImportResult(dir)!.message, /行情监控不能导入，配置未改动/);

    // ExecStopPost after a cut-short run with nothing to put back: the page is told instead of waiting out its limit.
    writeImportResult(dir, { id: done.id, action: 'import', at: Date.now(), phase: 'running', message: '正在读取工作台' }, { uid: process.getuid!(), gid: process.getgid!() });
    const recover = spawnSync(process.execPath, [join(import.meta.dirname, '../src/service/import-helper.ts'), '--recover', '--dir', dir, '--config', configFile, '--data-dir', data], { encoding: 'utf8' });
    assert.equal(recover.status, 0, recover.stderr);
    assert.deepEqual([readImportResult(dir)!.id, readImportResult(dir)!.phase], [done.id, 'failed']);
    assert.match(readImportResult(dir)!.message, /处理超时被中断，配置未改动/);
    assert.match(readFileSync(configFile, 'utf8'), /"monitor"/, '没有撤销记录时不动配置');
  } finally { rmSync(wb.root, { recursive: true, force: true }); }
});

test('页面导入助手：root 身份下拒绝由 root 拥有的数据目录，普通账户与非 root 进程放行', async () => {
  const { recoverImportHelper } = await import('../src/service/import-helper.ts');
  assert.throws(() => assertNonRootOwner({ uid: 0 }, '/var/lib/trading-platform', 0), /属主不能是 root/);
  assert.doesNotThrow(() => assertNonRootOwner({ uid: 1000 }, '/var/lib/trading-platform', 0));
  assert.doesNotThrow(() => assertNonRootOwner({ uid: 0 }, '/var/lib/trading-platform', 1000));
  const dir = mkdtempSync(join(tmpdir(), 'tp-import-root-'));
  try {
    await assert.rejects(
      () => runImportHelper({ dir, configFile: join(dir, 'config.json'), dataDir: dir, workbenchEnv: join(dir, 'wb.env'), checkHandoffDir: () => {}, readOwner: () => ({ uid: 0, gid: 0 }), currentUid: 0, restart: async () => true, log: () => undefined }),
      /属主不能是 root/,
    );
    assert.throws(
      () => recoverImportHelper({ dir, configFile: join(dir, 'config.json'), dataDir: dir, checkHandoffDir: () => {}, readOwner: () => ({ uid: 0, gid: 0 }), currentUid: 0, log: () => undefined }),
      /属主不能是 root/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P1-B5: systemdRestart 拒绝符号链接 access-url、同秒未更新假阳性与 MainPID 变化，仅在 mtimeMs 严格递增且 PID 稳定时返回 true', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-systemd-restart-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const accessUrl = join(dataDir, 'access-url');
  const logs: string[] = [];
  let nowMs = 1_770_000_000_100;

  try {
    // 1) Same-second unchanged access-url MUST fail (no false positive from second-level truncation).
    writeFileSync(accessUrl, 'http://127.0.0.1:4720/login?token=old\n');
    const unchanged = systemdRestart('trading-platform.service', dataDir, line => logs.push(line), {
      now: () => nowMs,
      sleepFn: async ms => { nowMs += ms; },
      waitMs: 1_500,
      holdMs: 500,
      pollMs: 500,
      ctl: (...args) => {
        if (args[0] === 'show' && args[2] === 'ActiveState') return { status: 0, stdout: 'active\n' };
        if (args[0] === 'show' && args[2] === 'MainPID') return { status: 0, stdout: '1234\n' };
        if (args[0] === 'show' && args[2] === 'NRestarts') return { status: 0, stdout: '0\n' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(await unchanged(), false, '同秒未更新的 access-url 不得假阳性通过');

    // 2) Symlink access-url MUST be rejected immediately via lstatSync (L201).
    const external = join(root, 'external-target');
    writeFileSync(external, 'recent');
    rmSync(accessUrl, { force: true });
    let symlinkCreated = false;
    try {
      const { symlinkSync } = await import('node:fs');
      symlinkSync(external, accessUrl);
      symlinkCreated = true;
    } catch { /* Windows without symlink privilege */ }
    if (symlinkCreated) {
      let restarted = 0;
      const symRestart = systemdRestart('trading-platform.service', dataDir, line => logs.push(line), {
        now: () => nowMs,
        sleepFn: async ms => { nowMs += ms; },
        waitMs: 1_000,
        holdMs: 200,
        pollMs: 200,
        ctl: (...args) => {
          if (args[0] === 'restart') restarted += 1;
          return { status: 0, stdout: 'active\n', stderr: '' };
        },
      });
      assert.equal(await symRestart(), false, '符号链接 access-url 必须被拒绝');
      assert.equal(restarted, 0, '重启前发现符号链接 access-url 应直接拒绝');
      rmSync(accessUrl, { force: true });
    }

    // 3) MainPID changes during holdMs -> MUST fail even when ActiveState=active & NRestarts unchanged.
    const { utimesSync } = await import('node:fs');
    writeFileSync(accessUrl, 'old');
    utimesSync(accessUrl, new Date(1_770_000_000_000), new Date(1_770_000_000_000));
    let pidChecks = 0;
    const unstablePid = systemdRestart('trading-platform.service', dataDir, line => logs.push(line), {
      now: () => nowMs,
      sleepFn: async ms => {
        nowMs += ms;
        // Write a strictly newer access-url on first poll.
        if (pidChecks === 0) {
          writeFileSync(accessUrl, 'new');
          utimesSync(accessUrl, new Date(1_770_000_000_500), new Date(1_770_000_000_500));
        }
      },
      waitMs: 2_000,
      holdMs: 500,
      pollMs: 500,
      ctl: (...args) => {
        if (args[0] === 'show' && args[2] === 'ActiveState') return { status: 0, stdout: 'active\n' };
        if (args[0] === 'show' && args[2] === 'MainPID') {
          pidChecks += 1;
          return { status: 0, stdout: pidChecks === 1 ? '2001\n' : '2002\n' };
        }
        if (args[0] === 'show' && args[2] === 'NRestarts') return { status: 0, stdout: '0\n' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(await unstablePid(), false, '观察期内 MainPID 变更必须判失败');

    // 4) Strictly newer regular access-url + stable MainPID -> returns true.
    utimesSync(accessUrl, new Date(1_770_000_000_000), new Date(1_770_000_000_000));
    let wroteNew = false;
    const healthy = systemdRestart('trading-platform.service', dataDir, line => logs.push(line), {
      now: () => nowMs,
      sleepFn: async ms => {
        nowMs += ms;
        if (!wroteNew) {
          wroteNew = true;
          writeFileSync(accessUrl, 'fresh');
          utimesSync(accessUrl, new Date(1_770_000_000_750), new Date(1_770_000_000_750));
        }
      },
      waitMs: 2_000,
      holdMs: 500,
      pollMs: 500,
      ctl: (...args) => {
        if (args[0] === 'show' && args[2] === 'ActiveState') return { status: 0, stdout: 'active\n' };
        if (args[0] === 'show' && args[2] === 'MainPID') return { status: 0, stdout: '3001\n' };
        if (args[0] === 'show' && args[2] === 'NRestarts') return { status: 0, stdout: '0\n' };
        return { status: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(await healthy(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-7: import-helper 在 plan.config.monitor.perpetual 未启用时绝不暂存合约价差待载入文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-import-p27-'));
  const dir = join(root, 'handoff');
  const confDir = join(root, 'conf');
  const dataDir = join(root, 'data');
  const wbData = join(root, 'wb-data');
  const wbPerp = join(wbData, 'modules', 'monitor', 'perpetual');
  const wbEnv = join(root, 'workbench.env');
  mkdirSync(dir); mkdirSync(confDir); mkdirSync(dataDir); mkdirSync(wbPerp, { recursive: true });
  const configFile = join(confDir, 'config.json');
  const secretsFile = join(confDir, 'secrets.json');
  // Existing service config has monitor enabled for oil ONLY (no monitor.perpetual!).
  writeFileSync(configFile, JSON.stringify({ secretsFile, pairs: [], monitor: { oil: {} } }, null, 2) + '\n');
  writeFileSync(secretsFile, JSON.stringify({ accounts: {} }, null, 2) + '\n');
  writeFileSync(wbEnv, `DATA_DIR=${wbData}\n`);
  writeFileSync(join(wbPerp, 'opportunity-alerts.json'), JSON.stringify({ version: 1, revision: 2, config: { enabled: false, rules: [] }, ruleStates: {}, history: [] }));
  const pendingFile = join(dataDir, 'perpetual-alerts.import.json');
  try {
    // 1) When plan.config.monitor omits perpetual (e.g. monitor update skipped), MUST NOT stage pending file.
    submitImportRequest(dir, { action: 'import', pairs: [], monitor: true, monitorSettings: true });
    const handledBlocked = await runImportHelper({
      dir,
      configFile,
      dataDir,
      workbenchEnv: wbEnv,
      workbenchData: wbData,
      checkHandoffDir: () => {},
      readOwner: statSync,
      checkConfig: () => 'ok',
      restart: async () => true,
      log: () => {},
      planImport: (existing, opts) => {
        const real = planImport(existing, opts);
        const strippedMonitor = { ...(real.config.monitor as Record<string, unknown>) };
        delete strippedMonitor.perpetual;
        return {
          ...real,
          config: { ...real.config, monitor: strippedMonitor },
          monitor: real.monitor ? { ...real.monitor, status: 'skipped' } : null,
        };
      },
    });
    assert.equal(handledBlocked, 1);
    const blockedResult = readImportResult(dir);
    assert.ok(blockedResult, '应写入导入结果');
    assert.equal(blockedResult.phase, 'failed', '仅选合约价差设置且未启用 monitor.perpetual 时应拒绝导入');
    assert.ok(blockedResult.notes?.some(n => n.includes('未启用合约价差')), `notes 应说明未启用合约价差：${JSON.stringify(blockedResult)}`);
    assert.equal(existsSync(pendingFile), false, '未启用 monitor.perpetual 时不得写入待载入文件');

    // 2) When plan.config.monitor enables perpetual, staging proceeds normally.
    submitImportRequest(dir, { action: 'import', pairs: [], monitor: true, monitorSettings: true });
    const handledOk = await runImportHelper({
      dir,
      configFile,
      dataDir,
      workbenchEnv: wbEnv,
      workbenchData: wbData,
      checkHandoffDir: () => {},
      readOwner: statSync,
      checkConfig: () => 'ok',
      restart: async () => true,
      log: () => {},
    });
    assert.equal(handledOk, 1);
    const okResult = readImportResult(dir);
    assert.equal(okResult?.phase, 'done', `启用 monitor.perpetual 时应正常完成：${okResult?.message}`);
    assert.equal(existsSync(pendingFile), true, '启用 monitor.perpetual 时应正常写入待载入文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-9: sweepLeftovers 按 config.json 与撤销记录中实际非 .json secretsFile 基名清理 .import* 残留文件', async () => {
  const { sweepLeftovers, undoFile } = await import('../src/service/import-helper.ts');
  const confDir = mkdtempSync(join(tmpdir(), 'tp-sweep-leftovers-'));
  try {
    const configFile = join(confDir, 'config.json');
    const customSecrets = join(confDir, 'custom-secrets.key');
    writeFileSync(configFile, JSON.stringify({ secretsFile: customSecrets, pairs: [] }, null, 2) + '\n');
    writeFileSync(customSecrets, '{"accounts":{}}\n');

    // Leftovers from an interrupted import using custom non-.json secretsFile:
    const leftoverA = join(confDir, 'custom-secrets.key.import.4242');
    const leftoverB = join(confDir, 'custom-secrets.key.import-old.4242');
    const leftoverCfg = join(confDir, 'config.json.import.4242');
    const leftoverSettled = join(confDir, '.import-undo.json.settled');
    const unrelatedNote = join(confDir, 'operator-notes.txt');
    const unmanagedTemp = join(confDir, 'unmanaged.key.import.9999');
    for (const file of [leftoverA, leftoverB, leftoverCfg, leftoverSettled, unrelatedNote, unmanagedTemp]) {
      writeFileSync(file, 'temp');
    }

    const logs: string[] = [];
    sweepLeftovers(configFile, line => logs.push(line));

    assert.equal(existsSync(leftoverA), false, '非 .json secretsFile 的 .import.<pid> 残留应被清理');
    assert.equal(existsSync(leftoverB), false, '非 .json secretsFile 的 .import-old.<pid> 残留应被清理');
    assert.equal(existsSync(leftoverCfg), false, 'config.json.import.<pid> 应被清理');
    assert.equal(existsSync(leftoverSettled), false, '.import-undo.json.settled 应被清理');
    assert.equal(existsSync(customSecrets), true, '正式自定义密钥文件必须保留');
    assert.equal(existsSync(configFile), true, '正式 config.json 必须保留');
    assert.equal(existsSync(unrelatedNote), true, '无关文件不得误删');
    assert.equal(existsSync(unmanagedTemp), true, '非受管基名的文件不得误删');

    // Fallback when config.json was absent/unreadable mid-crash and only .import-undo.json names secretsFile:
    rmSync(configFile);
    const undoSecrets = join(confDir, 'undo-only.secret');
    const undoTemp = join(confDir, 'undo-only.secret.import.777');
    writeFileSync(undoFile(configFile), JSON.stringify({ secretsFile: undoSecrets }));
    writeFileSync(undoTemp, 'secret-temp');
    sweepLeftovers(configFile, line => logs.push(line));
    assert.equal(existsSync(undoTemp), false, '仅出现在 .import-undo.json 中的自定义 secretsFile 残留也应清理');
  } finally {
    rmSync(confDir, { recursive: true, force: true });
  }
});
