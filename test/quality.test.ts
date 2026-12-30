import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { hasTest, hotfixFor, parseReview, reviewEvidence } from '../scripts/quality/evidence.ts';
import { classify, reverseGraph, select } from '../scripts/quality/impact.ts';
import { duplicates, reviewMetrics, windowMetrics } from '../scripts/quality/metrics.ts';
import { matches, missingSteps, pushArgs, repository, requiredSteps, verifySnapshot, versionOnly, type Job, type Run } from '../scripts/quality/preflight.ts';

test('普通单模块、跨模块、安装、共享与显式 R3 走对应路径，不能降级', () => {
  for (const path of ['docs/oil.md', 'test/quality.test.ts', 'web/src/crossex/history.css', 'src/news/local.ts']) {
    assert.equal(classify([path]).reasons.size, 0, path);
  }
  assert.ok(classify(['web/src/news/news.css', 'src/news/local.ts']).reasons.size === 0);
  assert.ok(classify(['src/news/local.ts', 'web/src/asset/x.ts']).reasons.has('跨模块'));
  for (const path of ['src/crossex/maker-state.ts', 'src/legs/executor.ts', 'src/unknown/new.ts', 'package.json', 'src/asset/vault.ts']) {
    assert.ok(classify([path], 'R1').reasons.size, path);
  }
  assert.ok(classify(['src/news/local.ts'], 'R3').reasons.has('R3'));
  assert.ok(classify(['deploy/install.sh']).fullInstall);
  assert.ok(classify(['src/service/update-helper.ts']).fullInstall);
  assert.equal(classify(['.github/workflows/quality.yml']).fullInstall, false);
  for (const path of ['src/control/probe.ts', 'src/dex/keys-setup.ts', 'src/dex/main.ts', 'src/market/main.ts',
    'src/http-public.ts', 'src/service/remote-market.ts', 'src/monitor/market-readers.ts', 'src/service/main.ts']) {
    for (const level of ['R2', 'R3']) assert.ok(classify([path], level).fullInstall, path);
  }
  for (const path of ['src/security/totp.ts', 'src/security/step-up.ts', 'web/src/crossex/PairLeverage.tsx',
    'src/security/key-rotation.ts', 'src/crossex/pair-pricing.ts', 'src/asset/positions-cycle.ts']) {
    assert.ok(classify([path], 'R1').reasons.size, path);
  }
});

test('改动经类型、重导出、动态加载、Worker、TSX 和循环到达测试，忽略无关模块', () => {
  const source: Record<string, string> = {
    'src/news/local.ts': '',
    'src/news/data.ts': "import type { X } from './local.ts'; export * from './reader.ts';",
    'src/news/reader.ts': "export * from './data.ts';",
    'test/fixture.ts': "const url = new URL('../src/news/reader.ts', import.meta.url);",
    'test/fixture.test.ts': "await import('./fixture.ts');",
    'web/src/news/View.tsx': "import { x } from '../../../src/news/data.ts'; export const v = <h1/>;",
    'web/test/view.test.mjs': "import '../src/news/View';",
    'test/other.test.ts': 'export {};',
  };
  const files = Object.keys(source);
  const result = select(['src/news/local.ts'], files, reverseGraph(files, f => source[f]));
  assert.deepEqual(result.units, ['test/fixture.test.ts', 'web/test/view.test.mjs']);
  assert.equal(result.preflight, false);
  assert.ok(select(['src/news/empty.ts'], files, new Map()).preflight);
});

test('CrossEx 变更覆盖同账户、Maker、RPI、ADL、恢复、手动调平和 MCP，HTTP 入口触发架构回归', () => {
  const path = 'src/crossex/maker-state.ts';
  const files = ['test/architecture.test.ts', 'test/crossex-portfolio-adl.test.ts', 'test/crossex-rpi.test.ts',
    'test/crossex-auto-resume.test.ts', 'test/crossex-execution.test.ts', 'test/mcp-readonly.test.ts', 'test/l205-arbiter.test.ts',
    'test/read-token.test.ts', 'test/trading-faults.test.ts', 'web/browser/crossex-maker.test.mjs', 'web/browser/crossex-balance.test.mjs'];
  const result = select([path], [...files, path], new Map());
  for (const file of files) {
    assert.ok(readFileSync(file, 'utf8').length);
    assert.ok(result.evidence[file], file);
  }
  assert.ok(result.preflight);
  const crowded = Array.from({ length: 70 }, (_, i) => 'test/active-' + i + '.test.ts');
  for (const entry of [path, 'src/executor.ts', 'src/legs/executor.ts']) {
    const all = [...files, ...crowded, entry];
    const ranked = select([entry], all, new Map([[entry, new Set(crowded)]]));
    assert.ok(ranked.localUnits.includes('test/trading-faults.test.ts'), entry);
  }
  assert.ok(select(['src/http.ts'], files, new Map()).units.includes('test/architecture.test.ts'));
});

test('快线限制日常定向数量，保留直接修改和完整关联清单', () => {
  const path = 'src/news/local.ts';
  const tests = Array.from({ length: 70 }, (_, i) => 'test/news-' + i + '.test.ts');
  const result = select([path, tests[69]], [path, ...tests], new Map());
  assert.equal(result.units.length, 70);
  assert.equal(result.localUnits.length, 16);
  assert.equal(result.localUnits[0], tests[69]);
  assert.equal(result.preflight, false);
});

test('Git 计划合并已提交 R3、删除、暂存和未跟踪文件，支持空格路径', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-quality-'));
  const run = (...args: string[]) => execFileSync('git', args, { cwd: dir.path, encoding: 'utf8' });
  run('init', '-q');
  run('config', 'user.name', 'test');
  run('config', 'user.email', 'test@example.invalid');
  const save = (file: string, data = '') => writeFileSync(join(dir.path, file), data);
  mkdirSync(join(dir.path, 'src/news'), { recursive: true });
  mkdirSync(join(dir.path, 'test'));
  save('src/news/old.ts');
  run('add', '.');
  run('-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture');
  save('src/news/a.ts');
  run('add', '.');
  run('-c', 'commit.gpgSign=false', 'commit', '-qm', 'fixture\n\n风险等级：R3');
  save('src/news/b.ts');
  run('add', '.');
  unlinkSync(join(dir.path, 'src/news/old.ts'));
  save('test/extra case.test.ts');
  const output = execFileSync(process.execPath, [resolve('scripts/quality/impact.ts'), '--base', 'HEAD^', '--json'], {
    cwd: dir.path, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  const result = JSON.parse(output);
  assert.deepEqual(result.changed, ['src/news/a.ts', 'src/news/b.ts', 'src/news/old.ts', 'test/extra case.test.ts']);
  assert.ok(result.reasons.includes('R3'));
  assert.ok(result.units.includes('test/extra case.test.ts'));
});

const repo = 'org/example';
const sha = 'a'.repeat(40);
const run: Run = { id: 42, run_attempt: 2, head_sha: sha, head_branch: 'codex/preflight-' + sha,
  event: 'workflow_dispatch', status: 'completed', conclusion: 'success', path: '.github/workflows/ci.yml',
  repository: { full_name: repo }, head_repository: { full_name: repo } };

function jobs(full: boolean) {
  const result = new Map<string, Job>();
  for (const [name, step] of requiredSteps(full)) {
    if (!result.has(name)) result.set(name, { name, run_id: 42, run_attempt: 1, head_sha: sha,
      labels: ['ubuntu-24.04'], status: 'completed', conclusion: 'success', steps: [] });
    result.get(name)!.steps!.push({ name: step.startsWith('Verify real') ? 'Verify real systemd (ubuntu/x64/255.4-1)' : step,
      status: 'completed', conclusion: 'success' });
  }
  return [...result.values()];
}

test('候选绑定仓库、工作流、分支、SHA、分片和实际成功步骤，不接受错参或较旧成功', () => {
  assert.ok(matches(run, repo, sha));
  for (const diff of [{ head_repository: { full_name: 'fork' } }, { event: 'push' }, { path: 'other' }, { head_branch: 'main' }, { head_sha: 'b' }]) {
    assert.equal(matches({ ...run, ...diff }, repo, sha), false);
  }
  const normal = jobs(false);
  assert.deepEqual(missingSteps(run, normal, false), []);
  assert.ok(missingSteps(run, normal, true).length);
  assert.ok(missingSteps({ ...run, conclusion: 'failure' }, normal, false).length);
  assert.ok(missingSteps(run, normal.filter(j => j.name !== 'test (5)'), false).length);
  assert.ok(missingSteps(run, [...normal, { ...normal[0], run_attempt: 2, conclusion: 'skipped' }], false).length);
  assert.ok(missingSteps(run, normal.map(j => ({ ...j, run_id: 0 })), false).length);
  assert.ok(missingSteps(run, [...normal, { ...normal[0], run_attempt: 3, conclusion: 'failure' }], false).length);
  assert.deepEqual(missingSteps(run, [...normal, { ...normal[0], run_attempt: 2 }], false), []);
  let calls = 0;
  assert.deepEqual(verifySnapshot(run, normal, false, () => { calls++; return run; }), []);
  assert.equal(calls, 1);
  for (const change of [{ id: 43 }, { run_attempt: 3 }, { status: 'in_progress' }, { conclusion: 'failure' }]) {
    assert.throws(() => verifySnapshot(run, normal, false, () => ({ ...run, ...change })), /候选运行已变化/);
  }
  assert.throws(() => verifySnapshot(run, normal, false, () => undefined), /候选运行已变化/);
  const full = jobs(true);
  assert.equal(full.filter(j => j.name.startsWith('platform-systemd')).length, 9);
  assert.deepEqual(missingSteps(run, full, true), []);
  full.find(j => j.name === 'install (all)')!.steps![1].conclusion = 'skipped';
  assert.ok(missingSteps(run, full, true).length);
});

test('快线和候选拒绝错仓和多个推送目标，启用 followTags 时也只发送指定引用', () => {
  const origin = 'https://github.com/org/example.git';
  assert.equal(repository(origin, origin), repo);
  assert.throws(() => repository(origin, 'https://github.com/org/other.git'));
  assert.throws(() => repository(origin, origin + '\n' + origin));
  assert.throws(() => repository(origin + '\n' + origin, origin + '\n' + origin));
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-push-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    '-c', 'push.followTags=true', '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false',
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: dir.path, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  git('init', '-q');
  git('init', '--bare', '-q', 'remote.git');
  git('remote', 'add', 'origin', join(dir.path, 'remote.git'));
  git('commit', '--allow-empty', '-qm', 'fixture');
  const head = git('rev-parse', 'HEAD');
  git('tag', '-a', 'v9.9.9', '-m', 'unrelated');
  git(...pushArgs(head));
  assert.equal(git('ls-remote', '--refs', 'origin'), head + '\trefs/heads/codex/preflight-' + head);
  git(...pushArgs(head, 'v1.0.0'));
  const refs = git('ls-remote', '--refs', 'origin').split('\n').map(line => line.split('\t')[1]).sort();
  assert.deepEqual(refs, ['refs/heads/codex/preflight-' + head, 'refs/heads/main', 'refs/tags/v1.0.0']);
});

test('版本提交不能夹带脚本变更、降级、重打标签或增删其他路径', () => {
  const prev = '{"version":"1.9.0"}', next = '{"version":"1.10.0"}';
  assert.equal(versionOnly(prev, prev, next, ['package.json']), 'v1.10.0');
  for (const wrong of ['{"version":"2.0.0","scripts":{}}', prev, '{"version":"1.8.7"}', '{"version":"bad"}']) {
    assert.throws(() => versionOnly(prev, prev, wrong, ['package.json']));
  }
  assert.throws(() => versionOnly(prev, prev, next, ['package.json', 'a']));
  assert.throws(() => versionOnly('{"version":"1.11.0"}', prev, next, ['package.json']));
  assert.equal(hotfixFor('紧急修复：无'), '无');
  assert.equal(hotfixFor('紧急修复：v1.0.0'), 'v1.0.0');
  assert.equal(hotfixFor('未登记'), undefined);
});

test('所有已登记的 P0/P1 用例保留可执行的测试入口，缺证据、注释、跳过和路径越界不能计入', () => {
  const reviews = reviewEvidence();
  assert.ok(reviews.some(r => r.findings.length > 0));
  const finding = reviews.flatMap(r => r.findings)[0];
  assert.equal(reviewMetrics([{ findings: [finding, finding] }]).repeatCount, 1);
  const block = (f: unknown) => '~~~quality\n' + JSON.stringify({ reviewed: sha, findings: [f] }) + '\n~~~';
  assert.throws(() => parseReview(block({ ...finding, file: '../test/fake.test.ts' }), 'a'));
  assert.throws(() => parseReview(block({ ...finding, title: '' }), 'a'));
  for (const code of ["// test('x', () => {})", "test.skip('x', () => {})", "test('x', {skip:true}, () => {})"]) {
    assert.equal(hasTest(finding.file, code, 'x'), false);
  }
});

test('周报区分首次失败、最终通过与缺失样本，重复片段只展示路径和行号', () => {
  const sample = { head_branch: 'main', head_sha: sha, first: 'failure', conclusion: 'success', seconds: 60 };
  const metrics = windowMetrics([sample, { ...sample, first: null }], [sample, { ...sample, head_commit: { message: '紧急修复：v1.0.0' } }]);
  assert.deepEqual(metrics.firstCI, { count: 0, total: 1, unknown: 1, percent: 0 });
  assert.equal(metrics.firstRelease.percent, 0);
  assert.equal(metrics.finalRelease.percent, 100);
  assert.equal(metrics.emergency.unknown, 1);
  assert.equal(windowMetrics([], []).firstCI.percent, null);
  const text = 'const demo = 1234;\n'.repeat(14);
  const debt = duplicates([['a.ts', text], ['b.ts', text], ['c.ts', text]]);
  assert.equal(debt.filePairs, 3);
  assert.ok(!JSON.stringify(debt).includes('demo'));
  const yaml = readFileSync('.github/workflows/quality.yml', 'utf8');
  assert.match(yaml, /permissions:\s+contents: read\s+actions: read/);
  assert.doesNotMatch(yaml, /\bwrite\b|^  (?:push|pull_request):/m);
});
