import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { mergeDurations, orderUnitFiles, shardFiles, UNIT_PATTERNS as TEST_UNIT_PATTERNS } from '../scripts/test.ts';
import { orderBrowserFiles, shardBrowserFiles } from '../scripts/test-browser.mjs';
import {
  analyzeStaticDrift,
  BROWSER_PATTERNS,
  DEFAULT_BUDGETS,
  discoverFiles,
  evaluateRunPerformance,
  mergeTimingsEwma,
  nextStreakState,
  pickLatestLiveArtifact,
  renderAuditMarkdown,
  UNIT_PATTERNS as AUDIT_UNIT_PATTERNS,
} from '../scripts/ci-perf-audit.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const rootFile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8');

test('CI 工作流静态防退化守卫：无注入、无默认重型触发、不可变分片快照、无工作区污染、常规峰值不超 20 槽', () => {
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

  // 2. platform-plan stays shallow and freezes a single immutable duration snapshot artifact for all test/browser shards.
  const planBlock = /\n  platform-plan:[\s\S]*?(?=\n  signal-runtime:)/.exec(ci)?.[0] ?? '';
  assert.ok(planBlock, 'ci.yml 应包含 platform-plan 任务');
  assert.doesNotMatch(planBlock, /fetch-depth:\s*['"]?0['"]?/, 'platform-plan 不得无条件全历史检出');
  assert.match(planBlock, /scripts\/ci-signal-plan\.mjs/, 'platform-plan 应使用 scripts/ci-signal-plan.mjs');
  assert.match(planBlock, /snapshot_artifact:/, 'platform-plan 须导出不可变分片耗时快照产物名');
  // Cache path for ci-test-durations-v1- must match verbatim between ci.yml restore and ci-perf-guard.yml save.
  const ciDurPath = /path:\s*([^\r\n]+)\r?\n\s*key:\s*ci-test-durations-v1-/.exec(planBlock)?.[1]?.trim();
  const guardDurPaths = [...perfGuard.matchAll(/path:\s*([^\r\n]+)\r?\n\s*key:\s*ci-test-durations-v1-/g)].map(m => m[1].trim());
  assert.ok(ciDurPath && guardDurPaths.length >= 2, '应能解析 ci.yml 与 ci-perf-guard.yml 的动态耗时缓存路径');
  for (const p of guardDurPaths) assert.equal(p, ciDurPath, 'ci.yml 与 ci-perf-guard.yml 的动态耗时缓存 path 必须完全一致');

  // 3. test & web-browser consume platform-plan's immutable snapshot (no per-shard cache race or workspace .ci-cache pollution).
  const testBlock = /\n  test:[\s\S]*?(?=\n  web-browser:)/.exec(ci)?.[0] ?? '';
  const browserBlock = /\n  web-browser:[\s\S]*?(?=\n  watch:)/.exec(ci)?.[0] ?? '';
  assert.ok(testBlock && browserBlock, 'ci.yml 应独立划分 test 与 web-browser 任务');
  assert.doesNotMatch(testBlock, /test:web-browser/, 'test 分片内不得串行运行浏览器测试');
  assert.match(testBlock, /needs:\s*platform-plan/, 'test 须依赖 platform-plan 不可变耗时快照');
  assert.match(browserBlock, /needs:\s*platform-plan/, 'web-browser 须依赖 platform-plan 不可变耗时快照');
  assert.doesNotMatch(testBlock, /actions\/cache\/restore/, 'test 分片不得各自独立模糊恢复缓存');
  assert.doesNotMatch(browserBlock, /actions\/cache\/restore/, 'web-browser 分片不得各自独立模糊恢复缓存');
  assert.match(testBlock, /ci-timings-test-\$\{\{\s*matrix\.shard\s*\}\}-attempt-\$\{\{\s*github\.run_attempt\s*\}\}/, 'test timings 产物名须带 run_attempt 防重跑 409');
  assert.match(browserBlock, /ci-timings-browser-\$\{\{\s*matrix\.shard\s*\}\}-attempt-\$\{\{\s*github\.run_attempt\s*\}\}/, 'browser timings 产物名须带 run_attempt 防重跑 409');
  assert.match(browserBlock, /name:\s*web-loading-baseline[\s\S]*?overwrite:\s*true/, 'web-loading-baseline 须支持重跑覆盖');
  assert.doesNotMatch(ci, /path:\s*\.ci-cache\//, 'ci.yml 不得往工作区写入 .ci-cache 污染 git status');
  assert.doesNotMatch(perfGuard, /path:\s*\.ci-cache\//, 'ci-perf-guard.yml 不得往工作区写入 .ci-cache');

  // 4. Peak concurrency across Wave 1 (root jobs) and Wave 2 (after platform-plan exits) must stay <= 20 slots.
  const installParts = /\[1,2,3,4,5,6,7,8\]/.test(ci) ? 8 : 0;
  const testShards = (/shard:\s*\[([^\]]+)\]/.exec(testBlock)?.[1] ?? '').split(',').filter(s => s.trim()).length;
  const browserShards = (/shard:\s*\[([^\]]+)\]/.exec(browserBlock)?.[1] ?? '').split(',').filter(s => s.trim()).length || 1;
  const watchBlock = /\n  watch:[\s\S]*?(?=\n  durations:)/.exec(ci)?.[0] ?? '';
  const watchSlots = (/scenario:\s*\[([^\]]+)\]/.exec(watchBlock)?.[1] ?? '').split(',').filter(s => s.trim()).length || 1;
  assert.equal(installParts, 8);
  assert.equal(testShards, 6);
  assert.equal(browserShards, 2);
  assert.equal(watchSlots, 2);
  const wave1 = 1 /* check */ + 1 /* lint */ + 1 /* platform-plan */ + watchSlots + installParts;
  const wave2 = (wave1 - 1 /* platform-plan finished */) + testShards + browserShards;
  assert.ok(wave1 <= 20 && wave2 <= 20, `常规 push 峰值并发超 20 槽：wave1=${wave1}, wave2=${wave2}`);

  // 5. Matrix names stay synchronized with shell scripts & test pattern lists share one source of truth.
  assert.match(installScript, /\^\(all\|\[1-8\]\)\$/);
  assert.match(watchScript, /\^\(all\|fresh\|upgrade\)\$/);
  const scenarios = (/const scenarios = \[([^\]]+)\];/.exec(ciSystemd)?.[1] ?? '').replace(/['"\s]/g, '').split(',');
  assert.equal(scenarios.length, 9);
  for (const name of scenarios) {
    assert.ok(systemdScript.includes(name), `deploy/test-platform-systemd.sh 缺少场景 ${name}`);
  }
  // 5b. Immutable historical release checksums stay in sync with deploy/test-platform-systemd.sh & test-dex-handoff.sh.
  const dexHandoffScript = rootFile('deploy/test-dex-handoff.sh');
  const checksumText = rootFile('deploy/ci-release-checksums.txt');
  const checksumMap = new Map<string, Set<string>>();
  for (const line of checksumText.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    assert.equal(parts.length, 3, `ci-release-checksums.txt 格式无效：${line}`);
    assert.match(parts[1]!, /^[a-f0-9]{64}$/, `SHA-256 格式无效：${line}`);
    const set = checksumMap.get(parts[0]!) ?? new Set<string>();
    set.add(parts[2]!);
    checksumMap.set(parts[0]!, set);
  }
  const referencedVersions = new Set<string>();
  for (const text of [systemdScript, dexHandoffScript]) {
    for (const m of text.matchAll(/\b(?:old|dual|previous|before_split|legacy_update|legacy_var)="\$fixture\/(v\d+\.\d+\.\d+)"/g)) {
      referencedVersions.add(m[1]!);
    }
  }
  assert.ok(referencedVersions.size >= 6, '应解析到全部历史发布包版本');
  for (const v of referencedVersions) {
    const files = checksumMap.get(v);
    assert.ok(files?.has('install.sh') && files.has('trading-platform.tar.gz'), `deploy/ci-release-checksums.txt 缺少 ${v} 的 install.sh 或 trading-platform.tar.gz 校验和`);
  }
  assert.match(ci, /hashFiles\('deploy\/ci-release-checksums\.txt'\)/, 'ci.yml 历史包缓存键须绑定 deploy/ci-release-checksums.txt');
  assert.deepEqual([...AUDIT_UNIT_PATTERNS], [...TEST_UNIT_PATTERNS]);

  // 6. Async perf guard security: workflow_run, same-repo filter, no PR checkout, and no ${{ }} inside shell run blocks.
  assert.match(perfGuard, /workflow_run:/);
  assert.match(perfGuard, /head_repository\.full_name == github\.repository/);
  assert.doesNotMatch(perfGuard, /ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha/);
  const runBlocks = [...perfGuard.replace(/\r\n/g, '\n').matchAll(/\n {8}run:\s*\|\n((?: {10}.*\n|\n)*)/g)].map(m => m[1]);
  assert.ok(runBlocks.length >= 3, '应解析到 ci-perf-guard.yml 全部 run 块');
  for (const block of runBlocks) {
    assert.doesNotMatch(block, /\$\{\{/, 'ci-perf-guard.yml 的 shell run 块不得直接插值 ${{ }}，须经 env 传递');
  }

  // 7. Static fallback scripts/test-durations.json must stay fresh (<= 15% missing, 0 stale entries).
  const staticDurations = JSON.parse(rootFile('scripts/test-durations.json')) as Record<string, number>;
  const unitFiles = discoverFiles(rootDir, TEST_UNIT_PATTERNS);
  const browserFiles = discoverFiles(rootDir, BROWSER_PATTERNS);
  const drift = analyzeStaticDrift({ staticMap: staticDurations, liveMap: staticDurations, unitFiles, browserFiles, shardCount: testShards });
  assert.equal(drift.staleCount, 0, `scripts/test-durations.json 不应包含已删除文件（${drift.staleCount} 个）`);
  assert.ok(drift.missingUnitCount / unitFiles.length <= 0.15,
    `scripts/test-durations.json 缺失过多测试文件（${drift.missingUnitCount}/${unitFiles.length}），请运行 node scripts/ci-perf-audit.mjs --sync-durations`);
});

test('分片合并、浏览器 2 分片最长优先排序与动态 EWMA 耗时融合保持全覆盖无漏测', () => {
  const merged = mergeDurations({ a: 100, b: 200 }, { b: 450, c: 300, bad: -1 as number, inf: Infinity });
  assert.deepEqual(merged, { a: 100, b: 450, c: 300 });

  const all = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts', 'g.test.ts'];
  const pickedShards = [1, 2, 3].map(i => shardFiles(all, { 'a.test.ts': 5000, 'b.test.ts': Infinity, 'c.test.ts': 1000, 'g.test.ts': 9000 }, i, 3));
  assert.deepEqual(pickedShards.flat().sort(), all);
  assert.equal(orderUnitFiles(all, { 'a.test.ts': 5000, 'c.test.ts': 1000, 'g.test.ts': 9000 })[0], 'g.test.ts');
  assert.equal(pickedShards[0]![0], 'g.test.ts', '分片内须按耗时最长优先排布，防止长尾单测落到末尾');

  const browserAll = [
    'web/browser/asset.test.mjs', 'web/browser/dex-accounts.test.mjs', 'web/browser/hynix.test.mjs',
    'web/browser/loading.test.mjs', 'web/browser/m50.test.mjs', 'web/browser/monitor-loading.test.mjs',
    'web/browser/monitor.test.mjs', 'web/browser/resource.test.mjs', 'web/browser/session.test.mjs',
  ];
  const bWeights = { 'web/browser/monitor-loading.test.mjs': 31000, 'web/browser/loading.test.mjs': 23500, 'web/browser/asset.test.mjs': 17500 };
  assert.equal(orderBrowserFiles(browserAll, bWeights)[0], 'web/browser/monitor-loading.test.mjs');
  const bShard1 = shardBrowserFiles(browserAll, bWeights, 1, 2);
  const bShard2 = shardBrowserFiles(browserAll, bWeights, 2, 2);
  assert.deepEqual([...bShard1, ...bShard2].sort(), browserAll);
  assert.notEqual(bShard1.includes('web/browser/loading.test.mjs'), bShard2.includes('web/browser/loading.test.mjs'));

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

test('ci-perf-audit：预算判定、分片浏览器识别、连续恢复不刷屏与产物筛选', () => {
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
    run: { id: 100, event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: iso(0), updated_at: iso(120) },
    jobs: [
      makeJob('platform-plan', 2, 10),
      makeJob('check', 2, 34, [['tsc（两个项目）', 10, 26]]),
      makeJob('web-browser (1)', 11, 52, [['前端组件交错、注销恢复与生产首屏预算（替身 Chrome）', 20, 50]]),
      makeJob('web-browser (2)', 11, 49, [['前端组件交错、注销恢复与生产首屏预算（替身 Chrome）', 20, 47]]),
      makeJob('watch (fresh)', 2, 28, [['Run bash deploy/test-watch-systemd.sh fresh', 5, 27]]),
      makeJob('watch (upgrade)', 2, 46, [['Run bash deploy/test-watch-systemd.sh upgrade', 6, 44]]),
      makeJob('install (6)', 2, 38, [['Run bash deploy/test-install.sh 6', 10, 36]]),
      makeJob('test (1)', 11, 53, [['Run npm test', 21, 51]]),
      makeJob('test (2)', 11, 51, [['Run npm test', 21, 49]]),
    ],
    recentNormalWallSecs: [48, 50, 52, 49, 51],
  });
  // wallSec comes from activeJobs max completed_at (53s), ignoring later run.updated_at drift (120s).
  assert.equal(healthy.wallSec, 53);
  assert.equal(healthy.status, 'ok');
  assert.equal(healthy.findings.length, 0);

  const regressed = evaluateRunPerformance({
    run: { id: 101, event: 'push', head_branch: 'main', head_sha: 'b'.repeat(40), run_started_at: iso(0), updated_at: iso(95) },
    jobs: [
      makeJob('platform-plan', 2, 25),
      makeJob('web-browser (1)', 26, 98, [['前端组件交错、注销恢复与生产首屏预算（替身 Chrome）', 35, 96]]),
      makeJob('install (6)', 35, 90, [['Run bash deploy/test-install.sh 6', 44, 88]]),
      makeJob('test (1)', 26, 94, [['Run npm test', 36, 92]]),
      makeJob('test (2)', 26, 59, [['Run npm test', 36, 57]]),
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
  assert.match(md, /web-browser \(1\)/);

  // Re-run of one failed shard: attempt-1 jobs started before the attempt-2 run_started_at and must not be
  // charged as queueing, nor may the short attempt-2 span be judged as the run's wall time.
  // GitHub stamps every job of the re-run, copied or not, with the new run_attempt.
  const rerunJobs = [
    makeJob('platform-plan', 2, 10),
    makeJob('check', 2, 34),
    makeJob('test (1)', 11, 53, [['Run npm test', 21, 51]]),
    makeJob('test (2)', 146, 195, [['Run npm test', 156, 193]]),
  ].map(job => ({ ...job, run_attempt: 2 }));
  const rerun = evaluateRunPerformance({
    run: { id: 102, event: 'push', head_branch: 'main', head_sha: 'c'.repeat(40), run_attempt: 2, created_at: iso(0), run_started_at: iso(140), updated_at: iso(196) },
    jobs: rerunJobs,
    recentNormalWallSecs: [20, 21, 22, 20, 21],
  });
  assert.equal(rerun.partialRerun, true);
  assert.equal(rerun.runAttempt, 2);
  assert.deepEqual(rerun.findings.map(f => f.code), []);
  assert.equal(rerun.topJobs.find(j => j.name === 'test (2)')?.queueSec, 6);
  assert.equal(rerun.topJobs.find(j => j.name === 'test (1)')?.queueSec, 1);
  assert.match(renderAuditMarkdown({ audit: rerun, runUrl: 'https://example/runs/102', staticDrift: null, streak: null }), /只重跑了部分任务/);
  // The same timestamps as a single attempt are a genuinely slow run and stay reported.
  const naive = evaluateRunPerformance({
    run: { id: 103, event: 'push', head_branch: 'main', head_sha: 'd'.repeat(40), run_attempt: 1, run_started_at: iso(0), updated_at: iso(196) },
    jobs: rerunJobs.map(job => ({ ...job, run_attempt: 1 })),
  });
  assert.equal(naive.partialRerun, false);
  assert.ok(naive.findings.some(f => f.code === 'normal_wall'));
  // A queued root job in the re-run attempt is still reported.
  const rerunQueued = evaluateRunPerformance({
    run: { id: 104, event: 'push', head_branch: 'main', head_sha: 'e'.repeat(40), run_attempt: 2, created_at: iso(0), run_started_at: iso(140), updated_at: iso(230) },
    jobs: [makeJob('platform-plan', 2, 10), makeJob('check', 180, 210)].map(job => ({ ...job, run_attempt: 2 })),
  });
  assert.deepEqual(rerunQueued.findings.map(f => f.code), ['runner_queue']);
  // With two earlier attempts the copied job's own attempt start is unknown, so no queue time is invented.
  const thirdAttempt = evaluateRunPerformance({
    run: { id: 105, event: 'push', head_branch: 'main', head_sha: 'f'.repeat(40), run_attempt: 3, created_at: iso(0), run_started_at: iso(300), updated_at: iso(340) },
    jobs: [makeJob('platform-plan', 2, 10), makeJob('check', 150, 180), makeJob('test (1)', 150, 190, [['Run npm test', 160, 188]]), makeJob('lint', 302, 330)].map(job => ({ ...job, run_attempt: 3 })),
  });
  assert.deepEqual(thirdAttempt.findings.map(f => f.code), []);
  // A re-run of every job has no copied job: its wall time is real and stays judged.
  const fullRerun = evaluateRunPerformance({
    run: { id: 106, event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40), run_attempt: 2, created_at: iso(0), run_started_at: iso(300), updated_at: iso(500) },
    jobs: [makeJob('platform-plan', 302, 310), makeJob('check', 302, 334), makeJob('test (1)', 311, 496, [['Run npm test', 321, 351]])].map(job => ({ ...job, run_attempt: 2 })),
  });
  assert.equal(fullRerun.partialRerun, false);
  assert.ok(fullRerun.findings.some(f => f.code === 'normal_wall'));
  // A partial re-run within the other budgets proves no recovery: it must not count towards closing the issue.
  const twoOk = { lastRunId: 4, warnStreak: 0, okStreak: 2, issueOpen: true };
  const skipped = nextStreakState(twoOk, { runId: 5, status: 'ok', inconclusive: true });
  assert.deepEqual(skipped, { state: { ...twoOk, lastRunId: 5 }, issueAction: 'none' });
  assert.equal(nextStreakState(skipped.state, { runId: 6, status: 'ok' }).issueAction, 'close');
  assert.equal(nextStreakState({ lastRunId: 4, warnStreak: 1, okStreak: 0, issueOpen: false }, { runId: 5, status: 'warn', inconclusive: true }).issueAction, 'upsert');

  // Streak state machine: no recovery spam on runs 4..N when no issue is open.
  const w1 = nextStreakState({}, { runId: 1, status: 'warn' });
  assert.equal(w1.issueAction, 'none');
  assert.equal(nextStreakState(w1.state, { runId: 1, status: 'warn' }).issueAction, 'none');
  const w2 = nextStreakState(w1.state, { runId: 2, status: 'warn' });
  assert.equal(w2.issueAction, 'upsert');
  const openState = { ...w2.state, issueOpen: true };
  assert.equal(nextStreakState(openState, { runId: 3, status: 'ok' }).issueAction, 'none');
  const o2 = nextStreakState({ ...openState, lastRunId: 3, okStreak: 1, warnStreak: 0 }, { runId: 4, status: 'ok' });
  assert.equal(o2.issueAction, 'none');
  const o3 = nextStreakState(o2.state, { runId: 5, status: 'ok' });
  assert.equal(o3.issueAction, 'close');
  // Once closed (issueOpen=false), subsequent healthy runs #4, #5 do NOT keep firing close.
  const o4 = nextStreakState({ ...o3.state, issueOpen: false }, { runId: 6, status: 'ok' });
  assert.equal(o4.issueAction, 'none');

  // Artifact picker skips expired artifacts and prefers main branch runs.
  assert.deepEqual(pickLatestLiveArtifact([
    { id: 1, name: 'ci-test-durations-live', expired: true, workflow_run: { id: 10, head_branch: 'main' } },
    { id: 2, name: 'ci-test-durations-live', expired: false, workflow_run: { id: 11, head_branch: 'feature' } },
    { id: 3, name: 'ci-test-durations-live', expired: false, workflow_run: { id: 12, head_branch: 'main' } },
  ]), { artifactId: 3, runId: 12, createdAt: '' });
  assert.equal(pickLatestLiveArtifact([]), null);
});
