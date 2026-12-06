import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createMarketClient } from '../src/market/ipc.ts';
import { openStatsCooldown } from '../src/var-screener/cooldown.ts';
import { createVarScreenerFeed } from '../src/var-screener/feed.ts';

const primary = 'var-screener-retry-at';
const handoff = primary + '-handoff';
const installer = readFileSync(new URL('../deploy/install.sh', import.meta.url), 'utf8');
function transfer(mode: 'export' | 'legacy' | 'bridge', dir: string, deadline = '0'): string {
  // Run the exact file operation shipped by the standalone installer.
  const program = /<<'VAR_COOLDOWN_JS'[^\n]*\n([\s\S]+?)\r?\nVAR_COOLDOWN_JS\r?\n/.exec(installer)?.[1];
  assert.ok(program);
  return execFileSync(process.execPath, ['--input-type=module', '-e', program, mode, dir, deadline],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function state(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tp-var-rollback-'));
  const market = join(root, 'market'), executor = join(root, 'executor');
  mkdirSync(market); mkdirSync(executor);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, market, executor };
}

test('market 收到 429 并在原子落盘后强制终止，安装交接让旧采集等待', { timeout: 10_000 }, async t => {
  const { root, market, executor } = state(t);
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\var-handoff-' + randomUUID() : join(root, 'market.sock');
  const serverUrl = new URL('../src/market/server.ts', import.meta.url).href;
  const observersUrl = new URL('../src/market/observer-data.ts', import.meta.url).href;
  const program = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
const [socket, dir] = process.argv.slice(1);
const rename = fs.renameSync;
fs.renameSync = (temp, target) => {
  rename(temp, target);
  if (basename(target) === 'var-screener-retry-at') {
    fs.writeSync(1, 'persisted');
    // Keep this exact point between rename and IPC until the parent kills the process.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
};
syncBuiltinESMExports();
const { createMarketServer } = await import(${JSON.stringify(serverUrl)});
const { createVarScreenerOperations } = await import(${JSON.stringify(observersUrl)});
const varScreener = createVarScreenerOperations(dir, {
  connect: () => ({ addEventListener() {}, close() {}, send() {} }),
  externalFundingFallback: false,
  fetchImpl: async () => new Response('', { status: 429, headers: { 'retry-after': '95' } }),
});
const { server } = createMarketServer({ varScreener }, 'var-fault');
server.listen(socket);
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, socket, market], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  const client = createMarketClient(socket);
  const frames: unknown[] = [];
  const release = client.stream('varScreener.owner', { owner: randomUUID(), retryAt: 0 }, { data: value => frames.push(value), down() {} });
  t.after(async () => { release(); client.close(); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exited; });
  let fault = '';
  child.stderr.setEncoding('utf8').on('data', data => { fault += data; });
  const marker = await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error(fault || '未写入检查点'); })]);
  assert.equal(String(marker[0]), 'persisted');
  assert.equal(child.kill('SIGKILL'), true);
  const [code, signal] = await exited;
  if (process.platform === 'win32' && signal === null) assert.notEqual(code, 0);
  else assert.equal(signal, 'SIGKILL');
  assert.ok(frames.every(frame => (frame as { type: string }).type !== 'retry'));
  assert.equal(existsSync(join(executor, primary)), false);

  const saved = transfer('export', market);
  assert.ok(Number(saved) > Date.now() + 60_000);
  transfer('legacy', executor, saved);
  const legacyDeadline = Number(readFileSync(join(executor, primary), 'utf8').trim());
  assert.equal(legacyDeadline, Number(saved));
  assert.equal(transfer('export', market), saved, '源检查点仍可交接');
  let requests = 0;
  const fallback = createVarScreenerFeed({
    connect: () => ({ addEventListener() {}, close() {}, send() {} }),
    externalFundingFallback: false,
    fetchImpl: async () => { requests++; return new Response(''); },
  }, { until: legacyDeadline, save() {} });
  try {
    assert.match(fallback.view({ touch: false }).rest.error ?? '', /429/);
    await pause(100);
    assert.equal(requests, 0);
  } finally { fallback.close(); }
});

function nativeBash(): string | undefined {
  if (process.platform !== 'win32') return 'bash';
  try {
    const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const bash = resolve(gitExecPath, '../../../bin/bash.exe');
    return existsSync(bash) ? bash : undefined;
  } catch { return undefined; }
}

test('安装器依次只回退 market 和 executor，旧采集仍读到期限', t => {
  const nativeShell = nativeBash();
  if (!nativeShell) { t.skip('找不到原生 Git Bash'); return; }
  const bash = nativeShell;
  const { root, market, executor } = state(t);
  const app = join(root, 'app'), units = join(root, 'units');
  const modern = join(root, 'modern'), legacy = join(root, 'legacy');
  const executorUnit = join(units, 'trading-platform.service');
  const activeMarketMarker = join(app, 'market', 'src', 'market', 'observer-protocol.ts');
  for (const dir of [units, legacy, join(modern, 'src', 'service'), join(modern, 'src', 'market'), dirname(activeMarketMarker)]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const marker of [activeMarketMarker, join(modern, 'src', 'service', 'observer-bridge.ts'), join(modern, 'src', 'market', 'observer-protocol.ts')]) {
    writeFileSync(marker, '');
  }
  writeFileSync(executorUnit, 'unit\n');
  writeFileSync(join(units, 'trading-platform-market.service'), 'unit\n');

  const shellPath = (path: string) => path.replaceAll('\\', '/');
  function record(name: string, exe: string, marketPin: string, key: string) {
    const path = join(root, name);
    mkdirSync(path);
    const files = { current: shellPath(path), executor: shellPath(exe), market: shellPath(marketPin),
      'executor-key': key, 'executor.service': 'unit' };
    for (const [file, value] of Object.entries(files)) writeFileSync(join(path, file), value + '\n');
    return path;
  }

  // Use the real activation gate and both file operations. Stub host service calls on the temporary deployment.
  const source = installer.replaceAll('\r\n', '\n');
  const handoffStart = source.indexOf('var_cooldown_io() {');
  const handoffEnd = source.indexOf('\nenable_service() {', handoffStart);
  const activateStart = source.indexOf('\nactivate() {', handoffEnd);
  const activateEnd = source.indexOf('\n  if [[ -n "$ctl" ]]; then', activateStart);
  assert.ok(handoffStart >= 0 && handoffEnd > handoffStart && activateStart > handoffEnd && activateEnd > activateStart);
  const script = [
    'set -euo pipefail',
    'APP_DIR=$1 UNIT_DIR=$2 MARKET_STATE=$3 DATA_DIR=$4 NODE_BIN=$5 RUNNING_EX=$8',
    'UNIT_FILE="$UNIT_DIR/trading-platform.service" SERVICE=trading-platform MARKET=trading-platform-market',
    'MARKET_USER=market SERVICE_USER=executor TEST_MODE=0 configured=1 token_revocation_pending=0',
    'id() { printf "12000\\n"; }',
    'log() { printf "%s\\n" "$*" >&2; }',
    'read_value() { if [[ -e "$1" ]]; then cat -- "$1"; fi; }',
    'steady() { "$@"; }',
    'running_from() { [[ "$RUNNING_EX" == "$2" ]]; }',
    'systemctl() { case "$1" in stop) printf "stop %s\\n" "$2";; is-active) [[ -n "$RUNNING_EX" ]];; esac; }',
    'as_user() { local user=$1; shift 4; printf "%s %s\\n" "$user" "$5" >&3; "$@"; }',
    'exec 3>&1',
    source.slice(handoffStart, handoffEnd),
    source.slice(activateStart, activateEnd) + '\n}',
    'activate "$6" "$7"',
  ].join('\n') + '\n';
  function apply(to: string, from: string, running = modern, marketState = market): string[] {
    const args = [app, units, marketState, executor, process.execPath, to, from, running].map(shellPath);
    const run = spawnSync(bash, ['--noprofile', '--norc', '-s', '--', ...args], {
      input: script, encoding: 'utf8', timeout: 12_000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim().split(/\r?\n/).filter(Boolean);
  }

  const before = record('before', modern, modern, 'modern');
  const compatible = record('compatible', modern, modern, 'modern-rebuilt');
  const mixed = record('mixed', modern, legacy, 'modern');
  const after = record('after', legacy, legacy, 'legacy');
  const now = Date.now(), finalDeadline = String(now + 95_000), earlier = String(now + 20_000);
  const mirror = openStatsCooldown(executor, () => now);
  writeFileSync(join(market, primary), finalDeadline + '\n');

  assert.deepEqual(apply(compatible, before), []);
  assert.equal(existsSync(join(executor, handoff)), false);
  assert.deepEqual(apply(mixed, before), ['stop trading-platform-market', 'market export', 'executor bridge']);
  rmSync(activeMarketMarker);
  rmSync(join(app, '.restarting-market'));
  mirror.save(Number(earlier));
  assert.equal(readFileSync(join(executor, primary), 'utf8').trim(), earlier);
  assert.equal(readFileSync(join(executor, handoff), 'utf8').trim(), finalDeadline);
  assert.equal(openStatsCooldown(executor, () => now + 22_000).until, Number(finalDeadline));

  assert.deepEqual(apply(after, mixed), ['stop trading-platform', 'executor legacy']);
  assert.equal(readFileSync(join(executor, primary), 'utf8').trim(), finalDeadline);
  rmSync(join(app, '.restarting-executor'));
  assert.deepEqual(apply(after, after, legacy), [], '已经运行的旧 executor 保持运行');

  writeFileSync(join(executor, primary), earlier + '\n');
  assert.deepEqual(apply(after, mixed, modern, join(root, 'missing-market')), ['stop trading-platform', 'executor legacy']);
  assert.equal(readFileSync(join(executor, primary), 'utf8').trim(), finalDeadline);

  rmSync(executorUnit);
  assert.deepEqual(apply(after, mixed, '', join(root, 'missing-market')), ['executor legacy'], '没有已安装的执行单元时直接检查本地期限');
});

test('安装器只传有限的未来时刻，并保留目标中更晚的值', t => {
  const { market, executor } = state(t);
  const source = join(market, primary);
  for (const invalid of ['bad', '1'.repeat(33), String(Date.now() - 1_000), String(Date.now() + 121_000)]) {
    writeFileSync(source, invalid + '\n');
    assert.equal(transfer('export', market), '0', invalid);
  }
  const kept = String(Date.now() + 99_000);
  writeFileSync(join(executor, primary), kept + '\n');
  transfer('legacy', executor, String(Date.now() + 60_000));
  assert.equal(transfer('export', executor), kept);
  transfer('bridge', executor, '0');
  assert.equal(existsSync(join(executor, handoff)), false);
});

test('安装器拒绝服务目录内的符号链接和硬链接', t => {
  const { root, market, executor } = state(t);
  const outside = join(root, 'outside');
  const saved = String(Date.now() + 99_000) + '\n';
  writeFileSync(outside, saved);
  const source = join(market, primary);
  const symlink = (path: string) => process.platform === 'win32' ? symlinkSync(market, path, 'junction') : symlinkSync(outside, path, 'file');
  symlink(source);
  assert.throws(() => transfer('export', market), /单链接普通文件/);
  rmSync(source);
  linkSync(outside, source);
  assert.throws(() => transfer('export', market), /单链接普通文件/);
  symlink(join(executor, primary));
  assert.throws(() => transfer('legacy', executor, saved.trim()), /单链接普通文件/);
  assert.equal(readFileSync(outside, 'utf8'), saved);
  const alias = join(root, 'linked-dir');
  symlinkSync(market, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => transfer('export', alias), /状态目录/);
});
