import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mergeDurations, shardFiles } from '../scripts/test.ts';
import { orderBrowserFiles } from '../scripts/test-browser.mjs';
import {
  analyzeStaticDrift,
  DEFAULT_BUDGETS,
  evaluateRunPerformance,
  mergeTimingsEwma,
  nextStreakState,
  renderAuditMarkdown,
} from '../scripts/ci-perf-audit.mjs';

const rootFile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

test('CI 工作流静态防退化守卫：无默认重型触发、无串行浏览器测试、常规并发不超 20 槽', () => {
  const ci = rootFile('.github/workflows/ci.yml');
  const perfGuard = rootFile('.github/workflows/ci-perf-guard.yml');
  const watchScript = rootFile('deploy/test-watch-systemd.sh');
  const installScript = rootFile('deploy/test-install.sh');
  const systemdScript = rootFile('deploy/test-platform-systemd.sh');
  const ciSystemd = rootFile('scripts/ci-systemd.mjs');

  // 1. signal_runtime_candidate must default to empty string so branch workflow_dispatch skips signal-runtime by default.
  const sigInput = /signal_runtime_candidate:[\s\S]*?(?=\n\w|\npermissions:)/.exec(ci)?.[0] ?? '';
  assert.ok(sigInput, 'ci.yml 应包含 signal_runtime_candidate 输入');
  assert.match(sigInput, /default:\s*''/, 'signal_runtime_candidate 不得设非空默认值');

  // 2. platform-plan must stay shallow (no fetch-depth: 0).
  const planBlock = /\n  platform-plan:[\s\S]*?(?=\n  signal-runtime:)/.exec(ci)?.[0] ?? '';
  assert.ok(planBlock, 'ci.yml 应包含 platform-plan 任务');
  assert.doesNotMatch(planBlock, /fetch-depth:\s*['"]?0['"]?/, 'platform-plan 不得无条件全历史检出');
  assert.match(planBlock, /scripts\/ci-signal-plan\.mjs/, 'platform-plan 应使用 scripts/ci-signal-plan.mjs');

  // 3. test shards must never run test:web-browser serially; web-browser must be an independent job.
  const testBlock = /\n  test:[\s\S]*?(?=\n  web-browser:)/.exec(ci)?.[0] ?? '';
  assert.ok(testBlock, 'ci.yml 应把 web-browser 拆为独立任务');
  assert.doesNotMatch(testBlock, /test:web-browser/, 'test 分片内不得串行运行浏览器测试');

  // 4. Regular push slot count must not exceed 20 (the repository hosted-runner concurrency cap).
  const installParts = /\[1,2,3,4,5,6,7,8\]/.test(ci) ? 8 : 0;
  const testShardsMatch = /shard:\s*\[([^\]]+)\]/.exec(testBlock);
  const testShards = testShardsMatch ? testShardsMatch[1].split(',').filter(s => s.trim()).length : 0;
  const watchBlock = /\n  watch:[\s\S]*?(?=\n  durations:)/.exec(ci)?.[0] ?? '';
  const watchMatch = /scenario:\s*\[([^\]]+)\]/.exec(watchBlock);
  const watchSlots = watchMatch ? watchMatch[1].split(',').filter(s => s.trim()).length : 1;
  assert.equal(installParts, 8);
  assert.ok(testShards >= 6 && testShards <= 8, `testShards=${testShards}`);
  assert.equal(watchSlots, 2);
  const regularPushJobs = 1 /* check */ + 1 /* lint */ + 1 /* platform-plan */ + 1 /* web-browser */ + watchSlots + installParts + testShards;
  assert.ok(regularPushJobs <= 20, `常规 push 并发任务数为 ${regularPushJobs}，超出 20 槽上限会引发排队`);

  // 5. Matrix names stay synchronized with shell script scenario checks.
  assert.match(installScript, /\^\(all\|\[1-8\]\)\$/);
  assert.match(watchScript, /\^\(all\|fresh\|upgrade\)\$/);
  const scenariosMatch = /const scenarios = \[([^\]]+)\];/.exec(ciSystemd);
  assert.ok(scenariosMatch);
  const scenarios = scenariosMatch[1].replace(/['"\s]/g, '').split(',');
  for (const name of scenarios) {
    assert.ok(systemdScript.includes(name), `deploy/test-platform-systemd.sh 缺少场景 ${name}`);
  }

  // 6. Async perf guard must trigger on workflow_run (0s added to ci.yml) and never check out untrusted PR heads.
  assert.match(perfGuard, /workflow_run:/);
  assert.match(perfGuard, /head_repository\.full_name == github\.repository/);
  assert.doesNotMatch(perfGuard, /ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha/);
});

test('分片合并、浏览器最长优先排序与动态 EWMA 耗时融合保持全覆盖无漏测', () => {
  const merged = mergeDurations({ a: 100, b: 200 }, { b: 450, c: 300, bad: -1 as number });
  assert.deepEqual(merged, { a: 100, b: 450, c: 300 });

  const all = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts', 'g.test.ts'];
  const picked = [1, 2, 3].flatMap(i => shardFiles(all, { 'a.test.ts': 5000, 'b.test.ts': 4000 }, i, 3)).sort();
  assert.deepEqual(picked, all);

  const ordered = orderBrowserFiles(
    ['web/browser/session.test.mjs', 'web/browser/monitor-loading.test.mjs', 'web/browser/loading.test.mjs'],
    { 'web/browser/loading.test.mjs': 40_000, 'web/browser/monitor-loading.test.mjs': 25_000 },
  );
  assert.deepEqual(ordered, ['web/browser/loading.test.mjs', 'web/browser/monitor-loading.test.mjs', 'web/browser/session.test.mjs']);

  const ewma = mergeTimingsEwma({
    staticMap: { 'test/a.test.ts': 1000, 'test/deleted.test.ts': 500 },
    liveMap: { 'test/a.test.ts': 2000 },
    observations: { 'test/a.test.ts': 3000, 'test/new.test.ts': 1500 },
    existingFiles: ['test/a.test.ts', 'test/new.test.ts'],
    alpha: 0.3,
  });
  assert.equal(ewma.merged['test/a.test.ts'], 2300);
  assert.equal(ewma.merged['test/new.test.ts'], 1500);
  assert.equal(ewma.merged['test/deleted.test.ts'], undefined);
  assert.equal(ewma.prunedCount, 1);
  assert.equal(ewma.addedCount, 1);

  const drift = analyzeStaticDrift({
    staticMap: { 'test/a.test.ts': 500, 'test/b.test.ts': 500, 'test/stale.test.ts': 500 },
    liveMap: { 'test/a.test.ts': 10_000, 'test/b.test.ts': 500, 'test/c.test.ts': 10_000, 'test/d.test.ts': 500 },
    unitFiles: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts'],
    shardCount: 2,
  });
  assert.equal(drift.missingUnitCount, 2);
  assert.equal(drift.staleCount, 1);
  assert.ok(drift.predictedSkew > 1.35);
  assert.equal(drift.needsSync, true);
});

test('ci-perf-audit：准确识别正常/退化/告警预算、连续状态机与自动关闭条件', () => {
  const t0 = Date.parse('2026-12-08T00:00:00Z');
  const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();
  const makeJob = (name: string, startSec: number, endSec: number, steps: Array<[string, number, number]> = []) => ({
    name,
    conclusion: 'success',
    started_at: iso(startSec),
    completed_at: iso(endSec),
    steps: steps.map(([sn, s, e]) => ({ name: sn, started_at: iso(s), completed_at: iso(e) })),
  });

  const healthy = evaluateRunPerformance({
    run: { id: 100, event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: iso(0), updated_at: iso(48) },
    jobs: [
      makeJob('platform-plan', 2, 10),
      makeJob('check', 2, 34, [['tsc（两个项目）', 10, 26]]),
      makeJob('web-browser', 2, 47, [['前端组件交错、注销恢复与生产首屏预算（替身 Chrome）', 11, 45]]),
      makeJob('watch (fresh)', 2, 28, [['Run bash deploy/test-watch-systemd.sh fresh', 5, 27]]),
      makeJob('watch (upgrade)', 2, 46, [['Run bash deploy/test-watch-systemd.sh upgrade', 6, 44]]),
      makeJob('install (6)', 2, 38, [['Run bash deploy/test-install.sh 6', 10, 36]]),
      makeJob('test (1)', 2, 44, [['Run npm test', 12, 42]]),
      makeJob('test (2)', 2, 42, [['Run npm test', 12, 40]]),
    ],
    recentNormalWallSecs: [46, 48, 47, 49, 45],
  });
  assert.equal(healthy.status, 'ok');
  assert.equal(healthy.findings.length, 0);

  const regressed = evaluateRunPerformance({
    run: { id: 101, event: 'push', head_branch: 'main', head_sha: 'b'.repeat(40), run_started_at: iso(0), updated_at: iso(95) },
    jobs: [
      makeJob('platform-plan', 2, 25),
      makeJob('web-browser', 2, 72, [['前端组件交错、注销恢复与生产首屏预算（替身 Chrome）', 10, 70]]),
      makeJob('install (6)', 35, 90, [['Run bash deploy/test-install.sh 6', 44, 88]]),
      makeJob('test (1)', 2, 70, [['Run npm test', 12, 68]]),
      makeJob('test (2)', 2, 35, [['Run npm test', 12, 33]]),
    ],
    recentNormalWallSecs: [46, 48, 47, 49, 45],
    budgets: DEFAULT_BUDGETS,
  });
  assert.equal(regressed.status, 'alert');
  const codes = new Set(regressed.findings.map(f => f.code));
  for (const expected of ['normal_wall', 'baseline_regression', 'test_shard_slow', 'test_shard_skew', 'web_browser_slow', 'install_part_slow', 'runner_queue', 'plan_slow']) {
    assert.ok(codes.has(expected), `应检测到 ${expected}，实际：${[...codes].join(',')}`);
  }
  const md = renderAuditMarkdown({ audit: regressed, runUrl: 'https://example/runs/101', staticDrift: null, streak: { lastRunId: 101, warnStreak: 1, okStreak: 0 } });
  assert.match(md, /超预算告警/);
  assert.match(md, /install \(6\)/);

  // Streak state machine: 1 warn does not open issue; 2 consecutive warns upsert; 1 alert immediately upserts; 3 consecutive oks close.
  const w1 = nextStreakState({}, { runId: 1, status: 'warn' });
  assert.equal(w1.issueAction, 'none');
  assert.equal(w1.state.warnStreak, 1);
  // Duplicate runId is a no-op.
  assert.equal(nextStreakState(w1.state, { runId: 1, status: 'warn' }).issueAction, 'none');
  const w2 = nextStreakState(w1.state, { runId: 2, status: 'warn' });
  assert.equal(w2.issueAction, 'upsert');
  const a1 = nextStreakState({}, { runId: 3, status: 'alert' });
  assert.equal(a1.issueAction, 'upsert');
  const o1 = nextStreakState(a1.state, { runId: 4, status: 'ok' });
  assert.equal(o1.issueAction, 'none');
  const o2 = nextStreakState(o1.state, { runId: 5, status: 'ok' });
  assert.equal(o2.issueAction, 'none');
  const o3 = nextStreakState(o2.state, { runId: 6, status: 'ok' });
  assert.equal(o3.issueAction, 'close');
});
