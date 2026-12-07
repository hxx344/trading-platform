import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLeaseTtlMs, parseNodePin, planSignalRuntime } from '../scripts/ci-signal-plan.mjs';

function makeGit(cwd: string) {
  return (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false',
    ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-signal-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = makeGit(dir);
  git('init', '-q');
  mkdirSync(join(dir, 'deploy'), { recursive: true });
  mkdirSync(join(dir, 'src/legs'), { recursive: true });
  mkdirSync(join(dir, 'docs'), { recursive: true });
  const write = (rel: string, content: string) => {
    writeFileSync(join(dir, rel), content);
  };
  const commit = (msg: string) => {
    git('add', '-A');
    git('commit', '-qm', msg);
    return git('rev-parse', 'HEAD');
  };
  write('deploy/install.sh', '#!/usr/bin/env bash\nNODE_VERSION=24.15.0\n');
  write('src/any-signal.mjs', 'export const anySignal = () => null;\n');
  write('src/legs/executor.ts', [
    'export const DEFAULT_LEG_BUDGETS = Object.freeze({',
    '  callTimeoutMs: 35_000, leaseTtlMs: 60_000, hedgeAttempts: 5,',
    '});',
    'export function runLeg() { return 1; }',
  ].join('\n') + '\n');
  write('docs/notes.md', 'v1\n');
  const base = commit('base');
  return { dir, git, write, commit, base };
}

test('extractLeaseTtlMs 严格解析字面量，任何歧义或表达式均 fail-closed 返回 null', () => {
  const realExecutor = readFileSync(fileURLToPath(new URL('../src/legs/executor.ts', import.meta.url)), 'utf8');
  assert.equal(extractLeaseTtlMs(realExecutor), 60_000);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 45000 });'), 45000);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60 * 1000 });'), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: TTL });'), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 0 });'), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = { leaseTtlMs: 60_000 };'), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ a: 1 });'), null);
  assert.equal(extractLeaseTtlMs(
    'export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000 });\nexport const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000 });',
  ), null);
  // Comment spoofing, object spreads, computed properties, and reassignments must all fail closed.
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000, ...OVERRIDES });'), null);
  assert.equal(extractLeaseTtlMs("export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000, ['leaseTtlMs']: 120_000 });"), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ ...BASE, // leaseTtlMs: 60_000,\n });'), null);
  assert.equal(extractLeaseTtlMs(
    '// export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000 });\nexport const DEFAULT_LEG_BUDGETS = { leaseTtlMs: 120_000 };',
  ), null);
  assert.equal(extractLeaseTtlMs('export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000 /* unterminated'), null);
  assert.equal(parseNodePin('NODE_VERSION=24.15.0\r\n'), '24.15.0');
  assert.throws(() => parseNodePin('NODE_VERSION=24.15\n'));
});

test('check-signal-runtime 的源码依赖链不含任何外部 npm 包（无 node_modules 环境可安全导入）', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const visited = new Set<string>();
  const queue = ['scripts/check-signal-runtime.mjs'];
  while (queue.length) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    visited.add(rel);
    const full = join(root, rel);
    const src = readFileSync(full, 'utf8');
    for (const match of src.matchAll(/\b(?:import|export)\b[^'"]*?\bfrom\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('node:')) continue;
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${rel} 不得在 signal-runtime 链路导入外部包：${spec}`);
      const nextFull = fileURLToPath(new URL(spec, new URL(`file:///${full.replace(/\\/g, '/')}`)));
      const nextRel = nextFull.slice(root.length).replace(/^[\\/]/, '').replace(/\\/g, '/');
      queue.push(nextRel);
    }
  }
  assert.ok(visited.has('src/any-signal.mjs'));
  assert.ok(visited.has('src/legs/executor.ts'));
});

test('planSignalRuntime：普通业务改动或仅改 executor 非 leaseTtlMs 代码时跳过，改 leaseTtlMs/any-signal/Node 时触发', async t => {
  const { dir, write, commit, base } = initRepo(t);
  write('docs/notes.md', 'v2\n');
  const docsHead = commit('docs');
  const skippedDocs = await planSignalRuntime({ cwd: dir, eventName: 'workflow_dispatch', sha: docsHead, base, candidate: '' });
  assert.deepEqual(skippedDocs.nodes, []);

  // Business edit to src/legs/executor.ts leaving DEFAULT_LEG_BUDGETS.leaseTtlMs untouched skips signal-runtime.
  write('src/legs/executor.ts', [
    'export const DEFAULT_LEG_BUDGETS = Object.freeze({',
    '  callTimeoutMs: 35_000, leaseTtlMs: 60_000, hedgeAttempts: 6,',
    '});',
    'export function runLeg() { return 2; }',
  ].join('\n') + '\n');
  const execBizHead = commit('executor-biz');
  const skippedExec = await planSignalRuntime({ cwd: dir, eventName: 'push', sha: execBizHead, base, candidate: '' });
  assert.deepEqual(skippedExec.nodes, []);

  // Changing leaseTtlMs triggers signal-runtime.
  write('src/legs/executor.ts', [
    'export const DEFAULT_LEG_BUDGETS = Object.freeze({',
    '  callTimeoutMs: 35_000, leaseTtlMs: 90_000, hedgeAttempts: 6,',
    '});',
  ].join('\n') + '\n');
  const leaseHead = commit('executor-lease');
  const ranLease = await planSignalRuntime({ cwd: dir, eventName: 'push', sha: leaseHead, base, candidate: '' });
  assert.deepEqual(ranLease.nodes, ['24.15.0', '24.22.1']);

  // Non-literal leaseTtlMs fails closed and triggers signal-runtime.
  write('src/legs/executor.ts', [
    'const TTL = 60_000;',
    'export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: TTL });',
  ].join('\n') + '\n');
  const exprHead = commit('executor-expr');
  const ranExpr = await planSignalRuntime({ cwd: dir, eventName: 'push', sha: exprHead, base, candidate: '' });
  assert.deepEqual(ranExpr.nodes, ['24.15.0', '24.22.1']);

  // Changing any-signal.mjs triggers signal-runtime even with same leaseTtlMs.
  write('src/legs/executor.ts', 'export const DEFAULT_LEG_BUDGETS = Object.freeze({ leaseTtlMs: 60_000 });\n');
  write('src/any-signal.mjs', 'export const anySignal = () => 1;\n');
  const anyHead = commit('any-signal');
  const ranAny = await planSignalRuntime({ cwd: dir, eventName: 'push', sha: anyHead, base, candidate: '' });
  assert.deepEqual(ranAny.nodes, ['24.15.0', '24.22.1']);

  // Explicit candidate overrides skip; invalid semver is rejected.
  const ranCand = await planSignalRuntime({
    cwd: dir, eventName: 'workflow_dispatch', sha: docsHead, base, candidate: '24.23.0',
    ensureFullHistory: async () => {}, readReleasePins: async () => ['24.15.0'], fetchMainRunVersions: async () => [],
  });
  assert.deepEqual(ranCand.nodes, ['24.15.0', '24.23.0']);
  await assert.rejects(() => planSignalRuntime({ cwd: dir, eventName: 'workflow_dispatch', sha: docsHead, base, candidate: '24.x' }), /精确版本/);
});

test('planSignalRuntime：无 base 的 workflow_dispatch 在浅克隆上自动 unshallow 并合并 releaseNodePins 与主线矩阵', async t => {
  const originDir = mkdtempSync(join(tmpdir(), 'tp-signal-origin-'));
  const cloneDir = mkdtempSync(join(tmpdir(), 'tp-signal-clone-'));
  t.after(() => {
    rmSync(originDir, { recursive: true, force: true });
    rmSync(cloneDir, { recursive: true, force: true });
  });
  const gitOrigin = makeGit(originDir);
  gitOrigin('init', '-q');
  mkdirSync(join(originDir, 'deploy'), { recursive: true });
  writeFileSync(join(originDir, 'deploy/install.sh'), 'NODE_VERSION=24.14.0\n');
  gitOrigin('add', '-A'); gitOrigin('commit', '-qm', 'v1'); gitOrigin('tag', 'v1.0.0');
  writeFileSync(join(originDir, 'deploy/install.sh'), 'NODE_VERSION=24.15.0\n');
  gitOrigin('add', '-A'); gitOrigin('commit', '-qm', 'v2');
  const head = gitOrigin('rev-parse', 'HEAD');

  const gitClone = makeGit(cloneDir);
  gitClone('clone', '--depth=1', '--no-tags', `file://${originDir.replace(/\\/g, '/')}`, '.');
  assert.equal(gitClone('rev-parse', '--is-shallow-repository'), 'true');

  const fetcher: typeof fetch = async url => {
    const u = String(url);
    if (u.endsWith('/releases/tags/v1.0.0')) {
      return Response.json({ id: 1, tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z' });
    }
    if (u.includes('/actions/workflows/ci.yml/runs?')) {
      return Response.json({ workflow_runs: [{ id: 88 }] });
    }
    if (u.includes('/actions/runs/88/jobs?')) {
      return Response.json({ total_count: 1, jobs: [{ id: 101, name: 'signal-runtime (24.16.0)' }] });
    }
    return new Response(null, { status: 404 });
  };

  const result = await planSignalRuntime({
    cwd: cloneDir, eventName: 'workflow_dispatch', sha: head, base: '', candidate: '',
    repo: 'fixture/repo', api: 'https://api.example', token: 'fixture-token', fetcher,
  });
  assert.equal(gitClone('rev-parse', '--is-shallow-repository'), 'false');
  assert.deepEqual(result.nodes, ['24.14.0', '24.15.0', '24.16.0', '24.22.1']);

  // Main-run API error fails closed rather than silently dropping required versions.
  const failingFetcher: typeof fetch = async url => {
    if (String(url).includes('/releases/tags/v1.0.0')) {
      return Response.json({ id: 1, tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z' });
    }
    return new Response(null, { status: 500 });
  };
  await assert.rejects(() => planSignalRuntime({
    cwd: cloneDir, eventName: 'workflow_dispatch', sha: head, base: '', candidate: '',
    repo: 'fixture/repo', api: 'https://api.example', token: 'fixture-token', fetcher: failingFetcher,
  }), /HTTP 500/);
});
