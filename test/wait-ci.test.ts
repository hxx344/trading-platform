// The release gate (scripts/wait-ci.ts): which ci runs let a tag be published, and that every other outcome refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { releaseNodePins } from '../scripts/release-node-pins.mjs';
import { githubReads, parseRuns, waitForCi, type Run } from '../scripts/wait-ci.ts';

const sha = 'a'.repeat(40);
const tag = 'v1.0.0';
const epoch = Date.UTC(2026, 0, 1);
const run = (event: string, status: string, conclusion: string | null = null, id = 1, changes: Partial<Run> = {}): Run => ({
  id, number: id, attempt: 1, event, branch: event === 'push' ? 'main' : 'candidate', status, conclusion,
  createdAt: epoch + id, updatedAt: epoch + id, ...changes,
});

const item = {
  id: 7, run_number: 7, run_attempt: 1, head_branch: 'main', head_sha: sha, event: 'push', status: 'completed',
  conclusion: 'success', created_at: new Date(epoch + 7).toISOString(), updated_at: new Date(epoch + 7).toISOString(),
};

// Each entry answers one poll (the last one repeats); an Error is a failed read. Time only moves when the gate sleeps.
function scripted(polls: Array<Run[] | Error>, releaseTime = epoch + 10) {
  let clock = 0, reads = 0;
  const lines: string[] = [];
  return {
    lines,
    reads: () => reads,
    elapsed: () => clock,
    options: {
      read: async () => { const poll = polls[Math.min(reads++, polls.length - 1)]; if (poll instanceof Error) throw poll; return poll; },
      signalJobs: async (_run: Run) => new Map([['24.15.0', true], ['24.22.1', true]]),
      releasePins: async () => ['24.15.0', '24.22.1'],
      tag, releaseCreatedAt: async () => releaseTime,
      sleep: async (ms: number) => { clock += ms; },
      now: () => clock,
      wallNow: () => epoch + 10 + clock,
      log: (line: string) => { lines.push(line); },
      appearMs: 30, limitMs: 100, intervalMs: 10, retryMs: 25,
    },
  };
}

test('发布门禁：只认同一提交的 main 推送和手动运行，按最新主线结果判定', async () => {
  const outcome = async (runs: Run[]) => (await waitForCi(scripted([runs]).options)).reason;
  assert.equal(await outcome([run('push', 'completed', 'success')]), 'passed');
  assert.equal(await outcome([run('workflow_dispatch', 'completed', 'success')]), 'missing');
  assert.equal(await outcome([run('push', 'completed', 'success', 1, { branch: 'feature' })]), 'missing');
  assert.equal(await outcome([run('pull_request', 'completed', 'success')]), 'missing');
  assert.equal(await outcome([run('pull_request_target', 'completed', 'success'), run('schedule', 'completed', 'success')]), 'missing');
  assert.equal(await outcome([]), 'missing');
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'neutral', 'action_required', 'stale', null]) {
    assert.equal(await outcome([run('push', 'completed', conclusion)]), 'failed', String(conclusion));
  }
  for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) {
    assert.equal(await outcome([run('push', status)]), 'pending', status);
  }
  assert.equal(await outcome([run('push', 'completed', 'failure', 1), run('workflow_dispatch', 'in_progress', null, 2)]), 'pending');
  assert.equal(await outcome([run('push', 'completed', 'failure', 1), run('workflow_dispatch', 'completed', 'success', 2)]), 'passed');
  assert.equal(await outcome([run('push', 'completed', 'success', 1), run('workflow_dispatch', 'completed', 'failure', 2)]), 'passed');
  assert.equal(await outcome([run('push', 'completed', 'failure', 1), run('pull_request', 'completed', 'success', 2)]), 'failed');
});

test('发布门禁：同一 SHA 的旧主线或手动成功不能覆盖最新推送及其重跑', async () => {
  const oldMain = run('push', 'completed', 'success', 1);
  const rerun = run('push', 'in_progress', null, 2, { attempt: 2, updatedAt: epoch + 10 });
  const oldManual = run('workflow_dispatch', 'completed', 'success', 7, { attempt: 3, updatedAt: epoch + 16 });
  const failed = { ...rerun, status: 'completed', conclusion: 'failure', updatedAt: epoch + 14 };
  const waiting = scripted([[oldManual, rerun, oldMain], [oldMain, failed, oldManual]]);
  assert.equal((await waitForCi(waiting.options)).reason, 'failed');
  assert.equal(waiting.reads(), 2);
  const tie = run('workflow_dispatch', 'completed', 'success', 14);
  assert.equal((await waitForCi(scripted([[failed, tie, oldManual]]).options)).reason, 'failed');

  const fresh = run('workflow_dispatch', 'in_progress', null, 15, { branch: tag });
  const recovered = scripted([[failed, oldManual, fresh], [{ ...fresh, status: 'completed', conclusion: 'success' }, failed]]);
  assert.equal((await waitForCi(recovered.options)).ok, true);
  assert.equal(recovered.reads(), 2);

  const staleAnswer = scripted([[rerun], [{ ...rerun, attempt: 1, status: 'completed', conclusion: 'success' }, oldManual]]);
  assert.equal((await waitForCi(staleAnswer.options)).reason, 'unreadable');
});

test('发布门禁：原子推送时旧预检先出现，仍等待最新 main；main 始终缺失也不放行', async () => {
  const candidate = run('workflow_dispatch', 'completed', 'success');
  const main = run('push', 'queued', null, 2);
  const waiting = scripted([[candidate], [candidate, main], [candidate, { ...main, status: 'completed', conclusion: 'success' }]]);
  assert.equal((await waitForCi(waiting.options)).ok, true);
  assert.equal(waiting.reads(), 3);

  const missed = scripted([[candidate]]);
  assert.equal((await waitForCi(missed.options)).reason, 'missing');
  assert.equal(missed.elapsed(), 30);
  const oldTag = scripted([[{ ...candidate, branch: tag }]]);
  assert.equal((await waitForCi(oldTag.options)).reason, 'missing');
  const lost = scripted([[candidate, main], [candidate]]);
  assert.equal((await waitForCi(lost.options)).reason, 'unreadable');
});

test('发布门禁：main 已从 A 快进到 B，A 的主线第 190 秒才登记，旧候选始终不能发布 A', async () => {
  const oldCandidate = run('workflow_dispatch', 'completed', 'success');
  const failedMain = run('push', 'completed', 'failure', 2);
  const waiting = scripted([]);
  waiting.options.appearMs = 180;
  waiting.options.read = async () => waiting.elapsed() < 190 ? [oldCandidate] : [oldCandidate, failedMain];
  assert.equal((await waitForCi(waiting.options)).reason, 'missing');
  assert.equal(waiting.elapsed(), 180);
  await waiting.options.sleep(10);
  assert.equal((await waitForCi(waiting.options)).reason, 'failed');
});

test('发布门禁：主线失败后和历史标签的手动补验都不能退回较早的通过记录', async () => {
  const failedMain = run('push', 'completed', 'failure', 1);
  const running = run('workflow_dispatch', 'in_progress', null, 12, { branch: tag, attempt: 2 });
  const failed = { ...running, status: 'completed', conclusion: 'failure' };
  const oldAttempt = { ...running, attempt: 1, status: 'completed', conclusion: 'success' };
  const oldRun = run('workflow_dispatch', 'completed', 'success', 11, { branch: tag });
  for (const main of [[failedMain], []]) {
    for (const stale of [oldAttempt, oldRun]) {
      const waiting = scripted([[...main, running], [...main, stale], [...main, stale], [...main, failed]], epoch - 100);
      assert.equal((await waitForCi(waiting.options)).reason, 'failed');
      assert.equal(waiting.reads(), 4);
    }
  }
  const mainPassed = run('push', 'completed', 'success', 20);
  const independent = scripted([[running], [mainPassed, oldAttempt]], epoch - 100);
  assert.equal((await waitForCi(independent.options)).ok, true);
  assert.equal(independent.reads(), 2);
});

test('发布门禁：无主线记录时只认标签发布后的同标签补验，登记窗口过后可直接恢复', async () => {
  const recheck = run('workflow_dispatch', 'completed', 'success', 11, { branch: tag });
  const direct = scripted([[recheck]]);
  assert.equal((await waitForCi(direct.options)).ok, true);
  assert.equal(direct.elapsed(), 30);
  const other = run('workflow_dispatch', 'completed', 'success', 12, { branch: 'other-tag' });
  const retry = scripted([[other, recheck]], epoch - 100);
  assert.equal((await waitForCi(retry.options)).ok, true);
  assert.equal(retry.elapsed(), 0);
  assert.equal((await waitForCi(scripted([[other]], epoch - 100).options)).reason, 'missing');
  assert.equal((await waitForCi(scripted([[recheck]], recheck.createdAt).options)).reason, 'missing');

  const delayedMain = scripted([[recheck], [recheck, run('push', 'completed', 'failure', 12)]]);
  assert.equal((await waitForCi(delayedMain.options)).reason, 'failed');
  const unreadable = scripted([[recheck]]);
  unreadable.options.releaseCreatedAt = async () => { throw new Error('HTTP 403'); };
  assert.equal((await waitForCi(unreadable.options)).reason, 'unreadable');
});

test('发布门禁：按提交查询 ci 工作流，校验发布事件，拒绝不可读的证据', async () => {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const answer = (status: number, body: unknown) => (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  const reads = (status: number, body: unknown) => githubReads(answer(status, body), 'https://api.example', 'owner/name', sha, 'token-1', tag, '99');
  assert.deepEqual(await reads(200, { total_count: 1, workflow_runs: [item] }).read(), [run('push', 'completed', 'success', 7)]);
  assert.equal(calls[0].url, `https://api.example/repos/owner/name/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`);
  assert.equal(calls[0].headers.authorization, 'Bearer token-1');
  for (const status of [401, 403, 404, 500]) {
    await assert.rejects(reads(status, { total_count: 1, workflow_runs: [item] }).read(), new RegExp(`HTTP ${status}`));
  }
  await assert.rejects(reads(200, { total_count: 3, workflow_runs: [item] }).read(), /1 \/ 3/);
  const release = { ...item, id: 99, head_branch: tag };
  assert.equal(await reads(200, release).releaseCreatedAt(), epoch + 7);
  assert.equal(calls.at(-1)?.url, 'https://api.example/repos/owner/name/actions/runs/99');
  for (const mutation of [{ id: 3 }, { head_sha: 'b'.repeat(40) }, { event: 'workflow_dispatch' }, { head_branch: 'main' }]) {
    await assert.rejects(reads(200, { ...release, ...mutation }).releaseCreatedAt(), /不匹配/);
  }
});

test('发布门禁：标签手动补验须实际跑完同一提交主线矩阵，缺版本或跳过步骤时拒绝', async () => {
  const main = run('push', 'completed', 'failure', 1);
  const manual = run('workflow_dispatch', 'completed', 'success', 12, { branch: tag });
  for (const [checked, expected] of [
    [[], false], [[['24.22.1', true]], false], [[['24.15.0', true], ['24.22.1', false]], false],
    [[['24.15.0', true], ['24.22.1', true]], true],
  ] as const) {
    const { options } = scripted([[main, manual]]);
    options.signalJobs = async run => run === main ? new Map([['24.15.0', false], ['24.22.1', true]]) : new Map(checked);
    assert.equal((await waitForCi(options)).ok, expected);
  }
  const { options } = scripted([[manual]], epoch - 100);
  options.signalJobs = async () => new Map();
  assert.equal((await waitForCi(options)).ok, false);
});

test('标签无主线矩阵且上个标签发布失败时，须覆盖已公开版本和候选版，无法核实则拒绝', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'signal-pins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  mkdirSync(join(dir, 'deploy'));
  const commit = (pin: string) => {
    writeFileSync(join(dir, 'deploy/install.sh'), `NODE_VERSION=${pin}\n`);
    git('add', 'deploy/install.sh'); git('commit', '-qm', 'pin');
  };
  commit('24.15.0'); git('tag', 'v1.0.0');
  commit('24.22.1'); git('tag', 'v1.0.1'); // The upgrade was tagged but its release workflow failed.
  git('commit', '--allow-empty', '-qm', 'release'); git('tag', 'v1.1.0');
  const head = git('rev-parse', 'HEAD');
  const released = { id: 1, tag_name: 'v1.0.0', draft: false, prerelease: false, published_at: new Date(epoch).toISOString() };
  const records = new Map<string, () => Response>([['v1.0.0', () => Response.json(released)]]);
  const seen: string[] = [];
  const fetcher: typeof fetch = async url => {
    const match = /^https:\/\/api\.example\/repos\/fixture\/repo\/releases\/tags\/(v[\d.]+)$/.exec(String(url));
    assert.ok(match); seen.push(match[1]!);
    return records.get(match[1]!)?.() ?? new Response(null, { status: 404 });
  };
  const pins = () => releaseNodePins(head, { cwd: dir, repo: 'fixture/repo', api: 'https://api.example', token: 'fixture', fetcher });
  assert.deepEqual(await pins(), ['24.15.0', '24.22.1']);
  assert.deepEqual(seen, ['v1.0.1', 'v1.0.0']);
  const manual = run('workflow_dispatch', 'completed', 'success', 12, { branch: 'v1.1.0' });
  const { options } = scripted([[manual]], epoch - 100);
  options.tag = 'v1.1.0'; options.releasePins = pins;
  options.signalJobs = async () => new Map([['24.22.1', true]]);
  assert.equal((await waitForCi(options)).reason, 'failed');
  options.signalJobs = async () => new Map([['24.15.0', true], ['24.22.1', true]]);
  assert.equal((await waitForCi(options)).reason, 'passed');
  for (const flags of [{ draft: true, published_at: null }, { prerelease: true }]) {
    records.set('v1.0.1', () => Response.json({ ...released, tag_name: 'v1.0.1', ...flags }));
    assert.deepEqual(await pins(), ['24.15.0', '24.22.1']);
  }
  for (const reply of [() => new Response(null, { status: 503 }), () => Response.json(released),
    () => Response.json({ ...released, tag_name: 'v1.0.1', published_at: null })]) {
    records.set('v1.0.1', reply);
    assert.equal((await waitForCi(options)).reason, 'unreadable');
  }
  records.clear();
  assert.equal((await waitForCi(options)).reason, 'unreadable');
});

test('发布门禁：以运行、提交、重跑及具体步骤核验运行时报告', async () => {
  const main = run('push', 'completed', 'failure', 7, { attempt: 2 });
  const job = { id: 70, run_id: 7, head_sha: sha, run_attempt: 1, name: 'signal-runtime (24.15.0)', status: 'completed', conclusion: 'success',
    steps: ['Forced GC guards', 'Mixed signal load', 'Upload runtime report'].map(name => ({ name, conclusion: 'success' })) };
  const read = (jobs: unknown[], total = jobs.length) => githubReads(async url => {
    assert.match(String(url), /actions\/runs\/7\/jobs\?filter=all&per_page=100&page=1$/);
    return Response.json({ total_count: total, jobs });
  }, 'https://api.example', 'fixture/repo', sha, 'fixture', tag, '99').signalJobs(main);
  const skipped = { ...job, id: 71, run_attempt: 2, steps: [job.steps[0], job.steps[2]] };
  assert.deepEqual([...await read([skipped, job])], [['24.15.0', false]]);
  assert.deepEqual([...await read([job])], [['24.15.0', true]]);
  await assert.rejects(read([{ ...job, head_sha: 'b'.repeat(40) }]), /不匹配/);
  await assert.rejects(read([{ ...job, run_attempt: 3 }]), /不匹配/);
  await assert.rejects(read([job], 2), /分页不完整/);
  await assert.rejects(read([job, job]), /分页重复/);
});

test('发布门禁：应答不完整或混入别的提交时算读取失败', () => {
  assert.deepEqual(parseRuns({ total_count: 1, workflow_runs: [item] }, sha), [run('push', 'completed', 'success', 7)]);
  assert.deepEqual(parseRuns({ total_count: 1, workflow_runs: [{ ...item, status: 'queued', conclusion: null }] }, sha), [run('push', 'queued', null, 7)]);
  assert.deepEqual(parseRuns({ total_count: 0, workflow_runs: [] }, sha), []);
  assert.throws(() => parseRuns({ total_count: 2, workflow_runs: [item] }, sha), /1 \/ 2/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, head_sha: 'b'.repeat(40) }] }, sha), /不属于/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, head_sha: undefined }] }, sha), /不属于/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, status: undefined }] }, sha), /缺少字段/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, run_attempt: 0 }] }, sha), /缺少字段/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, head_branch: null }] }, sha), /来源/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [{ ...item, created_at: null }] }, sha), /有效时间/);
  assert.throws(() => parseRuns({ total_count: 1, workflow_runs: [null] }, sha), /缺少字段/);
  for (const body of [null, 'x', [], {}, { workflow_runs: [] }, { total_count: 1, workflow_runs: {} }, { message: 'Not Found' }]) {
    assert.throws(() => parseRuns(body, sha), /不是运行列表/, JSON.stringify(body));
  }
});

test('发布门禁：主线首轮失败只等已有重跑登记，实际通过才放行', async () => {
  const first = run('push', 'completed', 'failure', 2);
  const old = run('workflow_dispatch', 'completed', 'success', 1);
  const retry = run('push', 'queued', null, 2, { attempt: 2 });
  const passed = { ...retry, status: 'completed', conclusion: 'success' };
  const recovered = scripted([[first, old], [first, old], [retry, old], [retry], [passed]]);
  assert.deepEqual(await waitForCi(recovered.options), { ok: true, reason: 'passed', runs: [passed] });
  assert.equal(recovered.elapsed(), 40, '已登记的重跑可在登记窗口之后完成');
  assert.ok(recovered.lines.some(line => line.includes('等待自动重跑')));

  const noRetry = scripted([[first, old]]);
  assert.equal((await waitForCi(noRetry.options)).reason, 'failed');
  assert.equal(noRetry.elapsed(), 25);
  const nearLimit = scripted([[run('push', 'in_progress', null, 2)], [first]]);
  nearLimit.options.limitMs = 15;
  assert.equal((await waitForCi(nearLimit.options)).reason, 'failed');
  assert.equal(nearLimit.elapsed(), 15);
  const unreadable = scripted([[first], new Error('HTTP 503')]);
  assert.equal((await waitForCi(unreadable.options)).reason, 'unreadable');
  assert.equal(unreadable.elapsed(), 25);

  const failed = scripted([[first], [{ ...first, attempt: 2 }], [passed]]);
  assert.equal((await waitForCi(failed.options)).reason, 'failed');
  assert.equal(failed.reads(), 2);
  for (const conclusion of ['cancelled', 'timed_out', 'skipped', null]) {
    const terminal = scripted([[{ ...first, conclusion }], [passed]]);
    assert.equal((await waitForCi(terminal.options)).reason, 'failed');
    assert.equal(terminal.reads(), 1);
  }
  const manual = run('workflow_dispatch', 'completed', 'failure', 3);
  const refused = scripted([[first, manual], [passed]]);
  assert.equal((await waitForCi(refused.options)).reason, 'failed');
  assert.equal(refused.reads(), 1);
  const stale = scripted([[first], [retry], [{ ...first, conclusion: 'success' }]]);
  assert.equal((await waitForCi(stale.options)).reason, 'unreadable');
  const contradiction = scripted([[first], [{ ...first, conclusion: 'success' }]]);
  assert.equal((await waitForCi(contradiction.options)).reason, 'unreadable');
  assert.equal(contradiction.elapsed(), 25);
});

test('发布门禁：重跑登记期间不得用回退的结束时间或变化的创建时间把旧预验当成补验', async () => {
  const main = run('push', 'completed', 'failure', 2, { updatedAt: epoch + 20 });
  const old = run('workflow_dispatch', 'completed', 'success', 15);
  for (const second of [
    [{ ...main, updatedAt: epoch + 10 }, old],
    [main, { ...old, createdAt: epoch + 21, updatedAt: epoch + 22 }],
  ]) {
    const stale = scripted([[main, old], second]);
    assert.equal((await waitForCi(stale.options)).reason, 'unreadable');
    assert.equal(stale.elapsed(), 25);
  }
  const fresh = run('workflow_dispatch', 'completed', 'success', 21);
  assert.equal((await waitForCi(scripted([[main, old], [main, fresh]]).options)).ok, true);
});

test('发布门禁：重跑成功应答跨过总时限也拒绝放行', async () => {
  const main = run('push', 'completed', 'failure');
  const retry = { ...main, attempt: 2, conclusion: 'success' };
  const waiting = scripted([[main], [retry]]);
  waiting.options.limitMs = 15;
  const read = waiting.options.read;
  waiting.options.read = async () => {
    if (waiting.reads()) await waiting.options.sleep(6);
    return read();
  };
  assert.equal((await waitForCi(waiting.options)).ok, false);
  assert.equal(waiting.elapsed(), 16);
});

test('发布门禁：等到 ci 通过才放行，重跑失败立即拒绝', async () => {
  const waiting = scripted([[], [run('push', 'queued')], [run('push', 'in_progress')], [run('push', 'completed', 'success')]]);
  assert.deepEqual(await waitForCi(waiting.options), { ok: true, reason: 'passed', runs: [run('push', 'completed', 'success')] });
  assert.equal(waiting.reads(), 4);

  const failing = scripted([[run('push', 'in_progress')], [run('push', 'completed', 'failure', 1, { attempt: 2 })], [run('push', 'completed', 'success')]]);
  const failed = await waitForCi(failing.options);
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'failed');
  assert.equal(failing.reads(), 2);

  // A read error in between neither passes nor fails the gate.
  const flaky = scripted([new Error('HTTP 502'), [run('push', 'in_progress')], new Error('HTTP 502'), [run('push', 'completed', 'success')]]);
  assert.equal((await waitForCi(flaky.options)).ok, true);
  assert.deepEqual(flaky.lines.filter(line => line.includes('HTTP 502')).length, 2);
});

test('发布门禁：等待有上限，到时限一律拒绝', async () => {
  const missing = scripted([[]]);
  assert.deepEqual(await waitForCi(missing.options), { ok: false, reason: 'missing', runs: [] });
  assert.equal(missing.elapsed(), 30);

  const onlyPullRequest = scripted([[run('pull_request', 'completed', 'success')]]);
  assert.equal((await waitForCi(onlyPullRequest.options)).reason, 'missing');
  assert.equal(onlyPullRequest.elapsed(), 30);

  const unreadable = scripted([new Error('HTTP 403')]);
  assert.deepEqual(await waitForCi(unreadable.options), { ok: false, reason: 'unreadable', runs: [] });
  assert.equal(unreadable.elapsed(), 30);

  // Once a run has been seen the longer limit applies, also when it shows up after the first limit's halfway point.
  const stuck = scripted([[], [], [run('push', 'in_progress')]]);
  const result = await waitForCi(stuck.options);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'pending');
  assert.equal(stuck.elapsed(), 100);

  // A run that was seen and then cannot be read any more still stops at the longer limit, refused.
  const lost = scripted([[run('push', 'in_progress')], new Error('HTTP 500')]);
  assert.deepEqual(await waitForCi(lost.options), { ok: false, reason: 'unreadable', runs: [] });
  assert.equal(lost.elapsed(), 100);
});
