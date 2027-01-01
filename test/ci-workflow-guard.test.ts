import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempDisposableSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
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
  PERF_ISSUE_TITLE,
  pickLatestLiveArtifact,
  renderAuditMarkdown,
  UNIT_PATTERNS as AUDIT_UNIT_PATTERNS,
} from '../scripts/ci-perf-audit.mjs';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const rootFile = (rel: string) => readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

const readLfGuardedFile = (rel: string): Buffer => {
  const raw = readFileSync(fileURLToPath(new URL(`../${rel}`, import.meta.url)));
  let indexBlob: Buffer | null = null;
  try {
    indexBlob = execFileSync('git', ['show', `:${rel}`], { cwd: rootDir, maxBuffer: 16 * 1024 * 1024 });
  } catch {
    indexBlob = null;
  }
  if (indexBlob !== null) {
    assert.equal(indexBlob.includes(13), false, `${rel} 的 git 索引对象必须保持 LF 换行`);
  }
  if (process.platform !== 'win32') {
    assert.equal(raw.includes(13), false, `${rel} 必须保持 LF 换行`);
    return raw;
  }
  let autocrlf = '';
  try {
    autocrlf = execFileSync('git', ['config', '--get', 'core.autocrlf'], { cwd: rootDir, encoding: 'utf8' }).trim().toLowerCase();
  } catch {
    autocrlf = '';
  }
  if (autocrlf !== 'true' || indexBlob === null) {
    assert.equal(raw.includes(13), false, `${rel} 必须保持 LF 换行`);
    return raw;
  }
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 13 && raw[i + 1] !== 10) {
      assert.fail(`${rel} 不得包含独立 CR 字节`);
    }
  }
  return Buffer.from(raw.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
};

test('发布权限隔离，所有安装入口与签名作业共用同一公钥，首次安装指令固定引导器摘要', () => {
  const release = rootFile('.github/workflows/release.yml');
  for (const file of ['.github/workflows/ci.yml', '.github/workflows/release.yml', '.github/workflows/ci-perf-guard.yml', '.github/workflows/ci-retry.yml', '.github/actions/setup/action.yml']) {
    for (const [, action] of rootFile(file).matchAll(/^[ -]*uses:\s*(\S+)/gm)) {
      if (!action.startsWith('./')) assert.match(action, /@[a-f0-9]{40}$/, file);
    }
  }
  const [before, rest] = release.split('\n  sign:\n');
  const [sign, publish] = rest.split('\n  publish:\n');
  assert.doesNotMatch(before + sign, /contents: write/);
  assert.doesNotMatch(before + publish, /secrets\.RELEASE_SIGNING_KEY/);
  assert.doesNotMatch(sign + publish, /actions\/checkout|pnpm |npm run/);
  assert.match(sign, /environment: release-signing/);
  assert.match(sign, /secrets\.RELEASE_SIGNING_KEY/);
  assert.match(sign, /sha256sum bootstrap\.sh components\.json/);
  assert.match(publish, /gh release create [^\n]+dist\/components\.json/);
  assert.match(publish, /contents: write/);
  assert.match(publish, /openssl dgst [^\n]+-verify [^\n]+SHA256SUMS\.sig SHA256SUMS[\s\S]+sha256sum --strict -c SHA256SUMS[\s\S]+gh release create [^\n]+dist\/SHA256SUMS\.sig/);
  const key = /RELEASE_PUBLIC_KEY: '([^']+)'/.exec(release)![1];
  assert.equal(createPublicKey({ key: Buffer.from(key, 'base64'), type: 'spki', format: 'der' }).asymmetricKeyDetails?.namedCurve, 'prime256v1');
  for (const file of ['deploy/bootstrap.sh', 'deploy/install.sh', 'deploy/install-watch.sh', 'deploy/install-mev-worker.sh', 'src/service/update-manifest.ts']) {
    assert.equal(/RELEASE_PUBLIC_KEY\s*=\s*'([^']+)'/.exec(rootFile(file))?.[1], key, file);
  }
  const bootstrapRaw = readLfGuardedFile('deploy/bootstrap.sh');
  assert.ok(bootstrapRaw.at(-1) === 10 && bootstrapRaw.at(-2) !== 10, 'deploy/bootstrap.sh 末尾必须恰好保留单个 LF 换行以匹配 printf 校验');
  const bootstrapText = rootFile('deploy/bootstrap.sh');
  assert.match(bootstrapText, /IFS= read -r -d '' _ <"\$dir\/SHA256SUMS"/, 'bootstrap.sh 须拒绝含 NUL 字节的清单');
  assert.match(bootstrapText, /local dir=\$1 LC_ALL=C /, 'bootstrap.sh 须在 LC_ALL=C 下严格解析清单');
  assert.match(bootstrapText, /while IFS= read -r line \|\| \[\[ -n \$line \]\]; do/, 'bootstrap.sh 须逐行校验整份清单并防重名');
  assert.match(rootFile('src/service/update-manifest.ts'), /RELEASE_SIGNATURE_MAX_BYTES\s*=\s*72[\s\S]*?signature\.length\s*>\s*RELEASE_SIGNATURE_MAX_BYTES/, 'update-manifest.ts 须显式限制 P-256 DER 签名长度 <= 72 字节');
  const hash = createHash('sha256').update(rootFile('deploy/bootstrap.sh')).digest('hex');
  for (const file of ['README.md', 'docs/watch.md', 'docs/mev.md', 'web/src/mev/mev-deploy-guide.ts']) {
    const commands = rootFile(file).split('\n').filter(line => line.includes('/bootstrap.sh)'));
    assert.ok(commands.length && commands.every(line => line.includes(`'${hash}  -'`)), file);
    assert.doesNotMatch(rootFile(file), /releases\/latest\/download\/install[^/\s]*\.sh/);
  }
});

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
  assert.match(planBlock, /if: github\.run_attempt == 1\s+with:\s+name: ci-test-durations-snapshot\s/);
  assert.doesNotMatch(planBlock, /overwrite: true/);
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
  assert.doesNotMatch(testBlock + browserBlock, /needs:/);
  assert.match(testBlock, /build:web\s+- &snapshot[\s\S]*?gh run download "\$GITHUB_RUN_ID" -n ci-test-durations-snapshot[\s\S]*?exit 1\s+- run: npm test/);
  assert.match(browserBlock, /build:web\s+- \*snapshot\s+- id: browser/);
  for (const block of [testBlock, browserBlock]) {
    assert.match(block, /TEST_DURATIONS_FILE: .*\/ci-cache\/test-durations-snapshot\.json/);
  }
  assert.match(browserBlock, /--version \|\| rc=\$\?[\s\S]*?chrome-version\.status[\s\S]*?actions\/checkout[\s\S]*?test "\$\(cat "\$RUNNER_TEMP\/chrome-version\.status"\)" = 0[\s\S]*?npm run test:web-browser/,
    '预读异常必须在运行浏览器测试前阻断分片');
  assert.match(browserBlock, /NODE_COMPILE_CACHE: \$\{\{ runner\.temp \}\}\/node-compile-cache/);
  assert.match(browserBlock, /TMPDIR: \/dev\/shm/);
  assert.doesNotMatch(testBlock, /actions\/cache\/restore/, 'test 分片不得各自独立模糊恢复缓存');
  assert.doesNotMatch(browserBlock, /actions\/cache\/restore/, 'web-browser 分片不得各自独立模糊恢复缓存');
  assert.match(testBlock, /ci-timings-test-\$\{\{\s*matrix\.shard\s*\}\}-attempt-\$\{\{\s*github\.run_attempt\s*\}\}/, 'test timings 产物名须带 run_attempt 防重跑 409');
  assert.match(browserBlock, /ci-timings-browser-\$\{\{\s*matrix\.shard\s*\}\}-attempt-\$\{\{\s*github\.run_attempt\s*\}\}/, 'browser timings 产物名须带 run_attempt 防重跑 409');
  assert.match(browserBlock, /name:\s*web-loading-baseline[\s\S]*?overwrite:\s*true/, 'web-loading-baseline 须支持重跑覆盖');
  assert.doesNotMatch(ci, /path:\s*\.ci-cache\//, 'ci.yml 不得往工作区写入 .ci-cache 污染 git status');
  assert.doesNotMatch(perfGuard, /path:\s*\.ci-cache\//, 'ci-perf-guard.yml 不得往工作区写入 .ci-cache');

  // 4. Every install part and shard runs once. Count the simultaneous tag workflow too.
  const installBlock = /\n  install:[\s\S]*?(?=\n  platform-plan:)/.exec(ci)?.[0] ?? '';
  const groups: string[] = JSON.parse(/inputs\.install_full && '\["all"\]' \|\| '(\[.*?\])'/.exec(installBlock)?.[1] ?? '[]');
  assert.deepEqual(groups.flatMap(g => g.split('+')).sort(), ['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  assert.ok(groups.every(g => g.split('+').length <= 3));
  assert.ok(groups.includes('6') && groups.includes('8'), '吊销沙箱和 MEV 各占一组');
  const revocations = [...installScript.matchAll(/^  start_install_batch "\$tmp\/rev-([a-z])" rev_sandbox (.+)$/gm)];
  assert.equal(revocations.length, 4);
  assert.equal(new Set(revocations.map(m => m[1])).size, 4);
  assert.deepEqual(revocations.flatMap(m => m[2].trim().split(/\s+/)).sort(),
    ['fallback', 'final-error', 'missing-candidate', 'missing-fallback', 'ok', 'receipt-sync', 'unconfirmed']);
  assert.match(installScript, /run_revocation_batch "\$revocation" [^\n]+\s+check_listen_hosts\s+else/);
  assert.match(installScript, /start_install_batch "\$tmp\/listen" rev_sandbox listen\s+wait_install_batches/);
  assert.match(installScript, /ln -s "\$orig_tmp\/b" "\$sb\/b"\s+check_listen_hosts/);
  assert.doesNotMatch(ci, /(?:install|test)-xyz-lab\.sh/, '独立原型安装由自己的仓库验收');
  assert.match(installBlock, /matrix\.part == 'all'\s+run: bash deploy\/test-install\.sh\s/);
  const shardCount = (block: string) => {
    const shards: number[] = JSON.parse(/shard:\s*(\[[^\]]+\])/.exec(block)?.[1] ?? '[]');
    const denominator = Number(/(?:TEST|BROWSER)_SHARD:\s*\$\{\{\s*matrix\.shard\s*\}\}\/(\d+)/.exec(block)?.[1]);
    assert.equal(denominator, shards.length);
    assert.deepEqual(shards, Array.from({ length: denominator }, (_, i) => i + 1));
    return denominator;
  };
  const testShards = shardCount(testBlock);
  const browserShards = shardCount(browserBlock);
  const watchBlock = /\n  watch:[\s\S]*?(?=\n  durations:)/.exec(ci)?.[0] ?? '';
  const watchSlots = (/scenario:\s*\[([^\]]+)\]/.exec(watchBlock)?.[1] ?? '').split(',').filter(s => s.trim()).length || 1;
  assert.equal(testShards, 5);
  assert.equal(browserShards, 5);
  assert.match(browserBlock, /TP_BROWSER_CONCURRENCY: '4'/);
  assert.match(testBlock, /node scripts\/check-test-snapshot\.mjs "\$dest\/test-durations-snapshot\.json"\s+exit 0/);
  assert.equal(watchSlots, 2);
  const release = rootFile('.github/workflows/release.yml').split('\njobs:')[1];
  const releaseJobs = [...release.matchAll(/^  ([\w-]+):\s*$/gm)].map(m => m[1]);
  assert.deepEqual(releaseJobs, ['ci', 'build', 'sign', 'publish']);
  assert.match(release, /sign:\s+needs: \[ci, build\]/);
  assert.match(release, /publish:\s+needs: \[ci, build, sign\]/);
  assert.match(ci, /  check:\s+needs: platform-plan/);
  assert.doesNotMatch(ci, /\n  lint:/);
  assert.match(watchBlock, /matrix\.scenario == 'fresh'[\s\S]*?shellcheck deploy\/\*\.sh &[\s\S]*?python3 -I -B deploy\/main-watch\/test_main_watch\.py \|\| rc=1\s+wait "\$lint" \|\| rc=1\s+exit "\$rc"/);
  const peak = 1 /* plan then check */ + watchSlots + groups.length + testShards + browserShards + 2 /* release */;
  assert.ok(peak <= 20, '常规 push 超出 20 槽');
  assert.match(installBlock, /\$PARTS == 5 \]\]; then parts\+=\(manifest-parity\)[\s\S]*?bash deploy\/test-manifest-parity\.sh .* &/, '分组安装 CI 须并行运行五入口验签一致性验收');
  assert.match(installBlock, /\$PARTS == 8 \]\]; then parts\+=\(backup\)[\s\S]*?bash deploy\/test-backup.sh .* &/);
  assert.ok(installBlock.includes([
    'install_tmp="${TMPDIR:-/tmp}"',
    'if [[ -w /dev/shm ]] && opts=$(findmnt -n -o OPTIONS -T /dev/shm) && [[ ,$opts, != *,noexec,* ]]; then',
    '  install_tmp=/dev/shm',
    'fi',
  ].join('\n          ')), '内存盘须可写且允许执行，挂载信息缺失时沿用默认临时目录');
  assert.match(installBlock, /TMPDIR="\$install_tmp" timeout .* bash deploy\/test-install\.sh/);
  assert.equal(installBlock.match(/TMPDIR=/g)?.length, 1, '仅给分组安装设置临时目录');
  assert.match(installBlock, /matrix.part == 'all'\s+run: bash deploy\/test-backup.sh/);
  assert.match(installBlock, /matrix\.part == 'all'\s+run: bash deploy\/test-manifest-parity\.sh/, '完整顺序安装 CI 须运行五入口验签一致性验收');
  readLfGuardedFile('deploy/test-manifest-parity.sh');
  const parityScript = rootFile('deploy/test-manifest-parity.sh');
  for (const entry of ['bootstrap.sh', 'install.sh', 'install-watch.sh', 'install-mev-worker.sh', 'manifest-parity-corpus.ts']) {
    assert.ok(parityScript.includes(entry), `deploy/test-manifest-parity.sh 缺少入口或语料引用：${entry}`);
  }

  // 5. Matrix names stay synchronized with shell scripts & test pattern lists share one source of truth.
  assert.match(installScript, /\^\(all\|\[1-9\]\)\$/);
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
  for (const weights of [staticDurations, {}, { ...staticDurations, [unitFiles[0]]: 0, [browserFiles[0]]: 99999 }]) {
    const units: string[][] = Array.from({ length: testShards }, (_, i) => shardFiles(unitFiles, weights, i + 1, testShards));
    const pages: string[][] = Array.from({ length: browserShards }, (_, i) => shardBrowserFiles(browserFiles, weights, i + 1, browserShards, 3));
    assert.deepEqual(units.flat().sort(), unitFiles);
    assert.deepEqual(pages.flat().sort(), browserFiles);
  }
  assert.equal(drift.staleCount, 0, `scripts/test-durations.json 不应包含已删除文件（${drift.staleCount} 个）`);
  assert.ok(drift.missingUnitCount / unitFiles.length <= 0.15,
    `scripts/test-durations.json 缺失过多测试文件（${drift.missingUnitCount}/${unitFiles.length}），请运行 node scripts/ci-perf-audit.mjs --sync-durations`);
});

test('组合缓存绑定全部输入，命中也要选择固定 Node 并核验签名器，主线单点写回', () => {
  const setup = rootFile('.github/actions/setup/action.yml');
  const key = setup.split('\n').find(line => line.includes('key: ci-setup-v1-'))!;
  for (const input of ['runner.os', 'runner.arch', 'steps.keys.outputs.node', 'steps.keys.outputs.manifest',
    'pnpm-lock.yaml', 'scripts/build-lighter-signer.sh', 'src/core/lighter-signer/SHA256SUMS']) assert.ok(key.includes(input), input);
  const paths = [...setup.matchAll(/path: \|\n((?: {10}\S.*\n)+)        key: (?:ci-setup-v1-|\$\{\{ steps\.bundle)/g)];
  assert.equal(paths.length, 2);
  assert.equal(paths[0][1], paths[1][1]);
  assert.doesNotMatch(setup, /restore-keys:/);
  assert.match(setup, /- id: node\s+uses: actions\/setup-node@.*\s+with:\s+node-version: .*steps\.keys\.outputs\.node/);
  assert.match(setup, /- shell: bash\s+run: bash scripts\/build-lighter-signer\.sh\n[^]*?github\.job == 'check'.*github\.event_name == 'push'.*refs\/heads\/main'\s+uses: actions\/cache\/save@/);
  assert.match(setup, /steps\.bundle\.outputs\.cache-hit != 'true' && steps\.modules\.outputs\.cache-hit != 'true'\s+shell: bash\s+run: pnpm install --frozen-lockfile/);
});

test('分片快照拒绝空表、坏权重、非对象、截断或多份 JSON', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-ci-snapshot-'));
  const file = join(dir.path, 'snapshot.json');
  const verify = (data: string) => {
    writeFileSync(file, data);
    return promisify(execFile)(process.execPath, [join(rootDir, 'scripts/check-test-snapshot.mjs'), file]);
  };
  for (const bad of ['{}', 'null', '[1]', '{"x":-1}', '{"x":"1"}', '{"x":1e999}', '{"x":1,"y":null}', '{"x":', '{"x":1}{"x":2}']) {
    await assert.rejects(verify(bad), { code: 1 });
  }
  await verify('{"x":0,"y":123.4}');
});

test('安装分组按部分限时并保留日志，CI 自动重跑只处理同仓库首次失败，发布只在主线重跑通过后补跑', () => {
  const installBlock = /\n  install:[\s\S]*?(?=\n  platform-plan:)/.exec(rootFile('.github/workflows/ci.yml'))?.[0] ?? '';
  assert.match(installBlock, /timeout -k \d+s \d+s bash deploy\/test-install\.sh "\$part" >"\$RUNNER_TEMP\/install-\$part\.log" 2>&1 &/);
  assert.match(installBlock, /wait "\$\{pids\[i\]\}" \|\| code=\$\?\s+echo "::group::install \(\$part\)"\s+cat "\$RUNNER_TEMP\/install-\$part\.log"/, '超时或失败都要先打印该部分的日志');
  assert.match(installBlock, /\(\( code == 0 \)\) \|\| rc=1\s+done\s+exit "\$rc"/, '任一部分失败或超时，步骤必须失败');

  const retry = rootFile('.github/workflows/ci-retry.yml');
  assert.match(retry, /workflow_run:\s+workflows: \["ci"\]\s+types: \[completed\]/);
  assert.match(retry, /actions: write/);
  assert.doesNotMatch(retry, /contents: write|uses:|secrets\.|pull_request/);
  const [, rerunCi = '', rerunRelease = ''] = retry.split(/\n  (?:rerun-ci|rerun-release):\n/);
  for (const job of [rerunCi, rerunRelease]) assert.match(job, /head_repository\.full_name == github\.repository/);
  assert.match(rerunCi, /conclusion == 'failure' &&\s+github\.event\.workflow_run\.run_attempt == 1 &&/, '只重跑第一次失败，不处理取消');
  assert.match(rerunCi, /\(github\.event\.workflow_run\.event == 'push' && github\.event\.workflow_run\.head_branch == 'main'\) \|\| github\.event\.workflow_run\.event == 'workflow_dispatch'/);
  assert.match(rerunCi, /gh run rerun "\$RUN_ID" --failed/);
  assert.match(rerunRelease, /conclusion == 'success' &&\s+github\.event\.workflow_run\.run_attempt > 1 &&/);
  assert.match(rerunRelease, /event == 'push' &&\s+github\.event\.workflow_run\.head_branch == 'main'/);
  assert.match(rerunRelease, /select\(\.run_attempt == 1\)/, '只补跑发布的第一次运行');
  assert.match(rerunRelease, /if grep -qv ' completed ' <<<"\$runs"; then\s+echo '::warning::/, '等不到发布结束时必须留下警告');
  assert.match(rerunRelease, /conclusion == failure \]\] \|\| continue\s+gh run rerun "\$id" --failed/);
  const runBlocks = [...retry.matchAll(/\n {8}run:\s*\|\n((?: {10}.*\n|\n)*)/g)].map(m => m[1]);
  assert.equal(runBlocks.length, 2);
  for (const block of runBlocks) assert.doesNotMatch(block, /\$\{\{/, 'ci-retry.yml 的 shell run 块须经 env 传值');
});

test('浏览器调度按每片可用进程分配长任务，单、双和 CI 四并发均无遗漏或重复', () => {
  // #155 snapshot. With one aggregate queue per shard, XYZ and Apyx both landed in shard 3.
  const times = {
    'monitor-loading': 24514, asset: 18758, 'xyz-lab': 17447, 'apyx-vault-deploy': 16103,
    loading: 12729, 'apyx-vault-binding': 10969, m50: 6799, daily: 2397,
  };
  const names = Object.keys(times).reverse();
  const shards = [1, 2, 3].map(i => shardBrowserFiles(names, times, i, 3));
  assert.deepEqual(shards.map(files => files.slice(0, 2)), [
    ['monitor-loading', 'apyx-vault-deploy'], ['asset', 'loading'], ['xyz-lab', 'apyx-vault-binding'],
  ]);
  assert.deepEqual(shards[2].slice(2), ['m50']);
  assert.deepEqual(shards.flat().sort(), names.toSorted());
  const serial = [1, 2, 3].map(i => shardBrowserFiles(names, times, i, 3, 1));
  assert.deepEqual(serial[2].slice(0, 2), ['xyz-lab', 'apyx-vault-deploy']);
  assert.deepEqual(serial.flat().sort(), names.toSorted());
  const files = Array.from({ length: 59 }, (_, i) => 'browser-' + i);
  const weights = Object.fromEntries(files.map((f, i) => [f, 100 - i]));
  const ci = [1, 2, 3, 4, 5].map(i => shardBrowserFiles(files, weights, i, 5, 4));
  assert.deepEqual(ci.flat().sort(), files.toSorted());
  assert.deepEqual(ci.map(s => s.slice(0, 4)), ci.map((_, n) => [0, 5, 10, 15].map(i => files[i + n])));
});

test('本地源码检查要求全套架构和专项真实通过，空理由跳过、待办、预期失败、空套件和缺项都不计入', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-source-check-'));
  mkdirSync(join(dir.path, 'test'));
  mkdirSync(join(dir.path, 'node_modules/typescript/bin'), { recursive: true });
  writeFileSync(join(dir.path, 'node_modules/typescript/bin/tsc'), '');
  copyFileSync(join(rootDir, 'scripts/check.mjs'), join(dir.path, 'check.mjs'));
  const samples = [
    ['any-signal', '服务端代码不直接调用 AbortSignal.any', "t => t.skip('')"],
    ['architecture', '架构基线：既有循环', "t => t.todo('')"],
    ['architecture', '架构基线：基础设施', "{ expectFailure: true }, () => { throw new Error('fixture'); }"],
    ['crossex-refusal-contract', 'P1-12 契约：src/crossex', 'suite'],
    ['crossex-refusal-contract', '#85 P2-1 契约：src/crossex', 'missing'],
  ] as const;
  const names = [...readFileSync(join(rootDir, 'test/architecture.test.ts'), 'utf8').matchAll(/^test\('([^']+)'/gm)].map(m => m[1]);
  const execute = (valid: boolean, extra = '') => {
    for (const file of new Set(samples.map(([name]) => name))) {
      const cases = samples.filter(([name]) => name === file).map(([, title, body]) => {
        if (valid) return `test('${title}', () => {});`;
        if (body === 'missing') return '';
        if (body === 'suite') return `suite('${title}', () => {});`;
        return `test('${title}', ${body});`;
      });
      if (file === 'architecture') {
        cases.push(...names.filter(name => !name.startsWith('架构基线')).map(name => "test('" + name + "', () => {});"), extra);
        if (valid) cases.splice(0, 2, ...names.filter(name => name.startsWith('架构基线')).map(name => "test('" + name + "', () => {});"));
      }
      writeFileSync(join(dir.path, 'test', file + '.test.ts'), "import { test, suite } from 'node:test';\n" + cases.join('\n'));
    }
    return promisify(execFile)(process.execPath, ['check.mjs', '--no-incremental'], {
      cwd: dir.path, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
  };
  await execute(true);
  await assert.rejects(execute(true, "test('额外架构约束', () => { throw Error('regression'); });"));
  await assert.rejects(execute(true, "test.todo('额外架构约束');"));
  await assert.rejects(execute(false), (err: { code: number; stderr: string }) => {
    assert.equal(err.code, 1);
    const missing = err.stderr.split('未通过或未找到源码检查：').slice(1).join(' ');
    for (const [, title] of samples) assert.ok(missing.replaceAll('\\', '').includes(title), title);
    return true;
  });
});

test('CI 单测按快照长项先跑，隔离进程和独立执行器，失败退出并仅记录成功文件', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-unit-order-'));
  mkdirSync(join(dir.path, 'scripts'));
  mkdirSync(join(dir.path, 'test'));
  for (const name of ['test.ts', 'test-ordered.mjs', 'test-timing-reporter.mjs', 'test-stdout-guard.mjs']) {
    copyFileSync(join(rootDir, 'scripts', name), join(dir.path, 'scripts', name));
  }
  const files = ['test/z.test.ts', 'test/a.test.ts', 'test/executor-modules.test.ts'];
  writeFileSync(join(dir.path, 'scripts/test-durations.json'), JSON.stringify({ [files[0]]: 100, [files[1]]: 10 }));
  for (const file of files) {
    writeFileSync(join(dir.path, file), `
      import test from 'node:test';
      import { appendFileSync } from 'node:fs';
      appendFileSync('order', '${file} ' + process.pid + '\\n');
      test('${file}', () => {
        if (!process.execArgv.some(a => a.includes('test-stdout-guard'))) throw new Error('no stdout guard');
        if (process.env.TEST_EXPECT_FAILURE === '${file}') throw new Error('fixture failure');
      });
    `);
  }
  const timings = join(dir.path, 'times.json');
  const execute = (fail: string, concurrency: string) => promisify(execFile)(process.execPath, ['scripts/test.ts'], {
    cwd: dir.path,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, TEST_SHARD: '1/1', TP_TEST_CONCURRENCY: concurrency,
      TEST_DURATIONS_FILE: '', TEST_TIMINGS_OUT: timings, TEST_EXPECT_FAILURE: fail },
  });
  await execute('', '1');
  const rows = readFileSync(join(dir.path, 'order'), 'utf8').trim().split('\n').map(s => s.split(' '));
  assert.deepEqual(rows.map(r => r[0]), files);
  assert.equal(new Set(rows.map(r => r[1])).size, 3);
  for (const fail of files.slice(1)) {
    await assert.rejects(execute(fail, '2'), { code: 1 });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(timings, 'utf8'))), files.filter(f => f !== fail).sort());
  }
});

test('浏览器运行器实际按耗时顺序启动独立进程，保留计时和失败退出码', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-browser-order-'));
  mkdirSync(join(dir.path, 'scripts'));
  mkdirSync(join(dir.path, 'web/browser'), { recursive: true });
  for (const name of ['test-browser.mjs', 'test-timing-reporter.mjs']) {
    copyFileSync(join(rootDir, 'scripts', name), join(dir.path, 'scripts', name));
  }
  const first = 'web/browser/z.test.mjs', second = 'web/browser/a.test.mjs';
  writeFileSync(join(dir.path, 'scripts/test-durations.json'), JSON.stringify({ [first]: 100, [second]: 10 }));
  for (const file of [first, second]) {
    writeFileSync(join(dir.path, file), `
      import test from 'node:test';
      import { appendFileSync } from 'node:fs';
      appendFileSync('order', '${file} ' + process.pid + '\\n');
      test('${file}', () => {
        if (process.env.TEST_EXPECT_FAILURE === '${file}') throw new Error('fixture failure');
      });
    `);
  }
  const timings = join(dir.path, 'out/times.json');
  const execute = (fail: string) => promisify(execFile)(process.execPath, ['test-browser.mjs'], {
    cwd: join(dir.path, 'scripts'),
    env: {
      ...process.env, NODE_TEST_CONTEXT: undefined, TP_BROWSER_CONCURRENCY: '1', BROWSER_SHARD: '1/1',
      TP_BROWSER_WS_ENDPOINT: 'unused', TEST_DURATIONS_FILE: '', TEST_TIMINGS_OUT: timings, TEST_EXPECT_FAILURE: fail,
    },
  });
  const { stdout } = await execute('');
  assert.match(stdout, /z\.test\.mjs/);
  const rows = readFileSync(join(dir.path, 'order'), 'utf8').trim().split('\n').map(s => s.split(' '));
  assert.deepEqual(rows.map(r => r[0]), [first, second]);
  assert.notEqual(rows[0][1], rows[1][1]);
  const times = JSON.parse(readFileSync(timings, 'utf8'));
  assert.ok(times[first] > 0 && times[second] > 0);
  await assert.rejects(execute(first), { code: 1, stdout: /fixture failure/ });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(timings, 'utf8'))), [second]);
  // The default reporter also accepts Node's raw CLI event stream.
  const reporter = pathToFileURL(join(dir.path, 'scripts/test-timing-reporter.mjs')).href;
  const cli = await promisify(execFile)(process.execPath, ['--test', `--test-reporter=${reporter}`, first], {
    cwd: dir.path, env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.ok(JSON.parse(cli.stdout)[first] > 0);
});

test('长等待用例不会把 CPU 基准挤在同一分片，分片内仍然最长优先', () => {
  const benchmarks = ['a-bench.test.ts', 'b-benchmark.test.ts', 'c-100x.test.ts'];
  const suite = [...benchmarks, 'heavy', 'slow'];
  const weights = { heavy: 100, slow: 99, ...Object.fromEntries(benchmarks.map(file => [file, 5])) };
  const groups = [1, 2, 3].map(i => shardFiles(suite, weights, i, 3));
  assert.deepEqual(groups.flat().sort(), suite.toSorted());
  for (const files of groups) {
    assert.equal(files.filter(f => benchmarks.includes(f)).length, 1);
    assert.deepEqual(files, orderUnitFiles(files, weights));
  }
});

test('分片合并、浏览器 3 分片最长优先排序与动态 EWMA 耗时融合保持全覆盖无漏测', () => {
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
  const browserShards = [1, 2, 3].map(i => shardBrowserFiles(browserAll, bWeights, i, 3));
  assert.deepEqual(browserShards.flat().sort(), browserAll);
  assert.deepEqual(browserShards.map(shard => shard[0]), orderBrowserFiles(browserAll, bWeights).slice(0, 3));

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

  const noObservations = { unitFiles: ['a', 'b', 'c'], staticMap: { a: 2, b: 1, c: 1 }, shardCount: 2 };
  assert.equal(analyzeStaticDrift(noObservations).predictedSkew, 2);
  assert.equal(analyzeStaticDrift({ ...noObservations, liveMap: { 'web/browser/a.test.mjs': 42 } }).predictedSkew, 2);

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

  assert.equal(DEFAULT_BUDGETS.normalWallAlertSec, 70);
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
  assert.equal(rerun.topJobs.find(j => j.name === 'test (1)')?.queueSec, 11);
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
  const twoOk = { lastRunId: 4, warnStreak: 0, okStreak: 2, issueOpen: true, regressionLevel: 2, stableRuns: 2 };
  const skipped = nextStreakState(twoOk, { runId: 5, status: 'ok', inconclusive: true });
  assert.deepEqual(skipped, { state: { ...twoOk, lastRunId: 5 }, issueAction: 'none' });
  assert.equal(nextStreakState(skipped.state, { runId: 6, status: 'ok' }).issueAction, 'close');
  assert.equal(nextStreakState({ lastRunId: 4, warnStreak: 1, okStreak: 0, issueOpen: false }, { runId: 5, status: 'warn', inconclusive: true }).issueAction, 'create');

  // Streak state machine: no recovery spam on runs 4..N when no issue is open.
  const w1 = nextStreakState({}, { runId: 1, status: 'warn' });
  assert.equal(w1.issueAction, 'none');
  assert.equal(nextStreakState(w1.state, { runId: 1, status: 'warn' }).issueAction, 'none');
  const w2 = nextStreakState(w1.state, { runId: 2, status: 'warn' });
  assert.equal(w2.issueAction, 'create');
  const o1 = nextStreakState(w2.state, { runId: 3, status: 'ok' });
  assert.equal(o1.issueAction, 'refresh');
  const o2 = nextStreakState(o1.state, { runId: 4, status: 'ok' });
  assert.equal(o2.issueAction, 'refresh');
  const o3 = nextStreakState(o2.state, { runId: 5, status: 'ok' });
  assert.equal(o3.issueAction, 'close');
  // Once closed (issueOpen=false), subsequent healthy runs #4, #5 do NOT keep firing close.
  const o4 = nextStreakState(o3.state, { runId: 6, status: 'ok' });
  assert.equal(o4.issueAction, 'none');

  // Artifact picker skips expired artifacts and prefers main branch runs.
  assert.deepEqual(pickLatestLiveArtifact([
    { id: 1, name: 'ci-test-durations-live', expired: true, workflow_run: { id: 10, head_branch: 'main' } },
    { id: 2, name: 'ci-test-durations-live', expired: false, workflow_run: { id: 11, head_branch: 'feature' } },
    { id: 3, name: 'ci-test-durations-live', expired: false, workflow_run: { id: 12, head_branch: 'main' } },
  ]), { artifactId: 3, runId: 12, createdAt: '' });
  assert.equal(pickLatestLiveArtifact([]), null);
});

test('退化按未舍入的中位数和涨幅判档，达到边界不升级', () => {
  const classify = (history: number[], seconds: number) => evaluateRunPerformance({
    run: { id: 101, event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: new Date(0).toISOString() },
    jobs: [{ name: 'test (1)', started_at: new Date(1000).toISOString(), completed_at: new Date(seconds * 1000).toISOString() }],
    recentNormalWallSecs: history,
  }).findings.find(f => f.code === 'baseline_regression')?.level;
  assert.equal(classify([94, 95, 96], 119), 'warn');
  assert.equal(classify([90, 92, 95], 129), 'alert');
  assert.equal(classify([90, 94, 95, 97], 133), 'alert');
  assert.equal(classify([90, 95, 95, 97], 133), 'warn');
  assert.equal(classify([90, 96, 98], 120), undefined);
  assert.equal(classify([30, 30, 30], 42), undefined);
});

test('相对退化只在升级时提醒，连续三次可比运行稳定后才重新提醒', () => {
  const created = nextStreakState({}, { runId: 1, status: 'alert', regression: 'warn' });
  assert.equal(created.issueAction, 'create');
  let state = created.state;
  const step = (runId: number, regression: 'warn' | 'alert' | 'ok' | null) => {
    const next = nextStreakState(state, { runId, status: 'alert', regression });
    state = next.state;
    return next.issueAction;
  };
  assert.equal(step(2, 'warn'), 'refresh');
  assert.equal(step(3, 'alert'), 'escalate');
  assert.equal(step(4, 'warn'), 'refresh');
  assert.equal(step(5, 'alert'), 'refresh');
  assert.equal(step(6, 'ok'), 'refresh');
  assert.equal(step(7, null), 'refresh'); // No comparable wall time (systemd, partial retry or no baseline).
  assert.equal(step(8, 'ok'), 'refresh');
  assert.equal(step(9, 'alert'), 'refresh');
  for (const id of [10, 11, 12]) assert.equal(step(id, 'ok'), 'refresh');
  assert.equal(step(13, 'warn'), 'escalate');
  assert.equal(step(12, 'alert'), 'none');
  assert.equal(state.lastRunId, 13);
});

test('实跑审计入口：接管已有 Issue，超预算只刷新，退化、恢复与重新开单才通知', async t => {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'tp-perf-'));
  t.after(() => dir.remove());
  const cache = join(dir.path, 'state.json');
  const iso = (seconds: number) => new Date(Date.UTC(2026, 11, 12) + seconds * 1000).toISOString();
  const calls: string[] = [];
  const comments: Array<{ body: string; user: { login: string } }> = [];
  const history = [94, 95, 96, 97, 180, 120, 150, 40];
  let historyReads = 0;
  let report = '旧版告警正文', open = true, wall = 94, failComment = false, failPatch = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const path = url.pathname.replace('/repos/owner/repo/', '');
    const json = (payload: object) => res.end(JSON.stringify(payload));
    const run = /^actions\/runs\/(\d+)$/.exec(path);
    if (run) return json({ id: Number(run[1]), event: 'push', head_branch: 'main', head_sha: 'a'.repeat(40), run_started_at: iso(0) });
    const jobs = /^actions\/runs\/(\d+)\/jobs$/.exec(path);
    if (jobs) {
      const id = Number(jobs[1]);
      if (id <= history.length) historyReads++;
      const name = id === 6 ? 'platform-systemd (port)' : id === 7 ? 'signal-runtime (24.22.1)' : 'test (1)';
      return json({ jobs: [{ name, started_at: iso(1), completed_at: iso(history[id - 1] ?? wall), conclusion: 'success' }] });
    }
    if (path.endsWith('/ci.yml/runs')) {
      const runs = history.map((s, i) => ({
        id: i + 1, run_attempt: i === 7 ? 2 : 1, run_started_at: iso(0), updated_at: iso(s + 2),
      })).reverse();
      // Qualification can be sparse. The current run may also be followed by many newer pushes.
      const newer = Array.from({ length: 30 }, (_, i) => ({ id: 100 - i }));
      return json({ workflow_runs: [...newer, ...runs].slice(0, Number(url.searchParams.get('per_page'))) });
    }
    if (path === 'issues' && req.method === 'GET') return json(open ? [{ number: 155, title: PERF_ISSUE_TITLE, body: report, comments: comments.length }] : []);
    if (path === 'issues/155/comments' && req.method === 'GET') return json(comments);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw || '{}');
    calls.push(`${req.method} ${path}${data.state ? ' ' + data.state : ''}`);
    if (path === 'issues/155/comments') {
      if (failComment) return res.writeHead(503).end();
      comments.push({ body: data.body, user: { login: 'github-actions[bot]' } });
    }
    if (path === 'issues/155' && failPatch) return res.writeHead(503).end();
    if (path === 'issues/155' || path === 'issues') {
      report = data.body;
      open = data.state !== 'closed';
    }
    return json({ code: 0 });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const api = `http://127.0.0.1:${address.port}`;
  const audit = async (id: number, seconds: number) => {
    calls.length = 0;
    wall = seconds;
    await promisify(execFile)(process.execPath, [
      join(rootDir, 'scripts/ci-perf-audit.mjs'), '--audit', '--run-id', String(id), '--sync-issue', '--state-file', cache,
    ], {
      cwd: dir.path,
      env: { ...process.env, GITHUB_API_URL: api, GITHUB_REPOSITORY: 'owner/repo', GITHUB_TOKEN: 'fixture',
        GITHUB_STEP_SUMMARY: '', CI_PERF_FEISHU_WEBHOOK: api + '/feishu', CI_PERF_FEISHU_SECRET: '' },
    });
    return [...calls];
  };
  assert.deepEqual(await audit(10, 94), ['PATCH issues/155']);
  assert.match(report, /\*\*94s\*\*/);
  assert.match(report, /近主线常规中位数 96s/); // Include the 180s normal run, exclude special jobs and retries.
  assert.equal(historyReads, 7);
  assert.deepEqual(await audit(11, 120), ['PATCH issues/155']); // Exactly +25% is below the notification threshold.
  assert.equal(historyReads, 7, 'warm audit must reuse the completed runs');
  failComment = true;
  await assert.rejects(audit(12, 125), /HTTP 503/);
  failComment = false;
  assert.deepEqual(await audit(12, 125), ['POST issues/155/comments', 'PATCH issues/155', 'POST /feishu']);
  rmSync(cache); // Simulate Actions cache eviction.
  assert.deepEqual(await audit(12, 125), []);
  assert.deepEqual(await audit(13, 126), ['PATCH issues/155']);
  failPatch = true;
  await assert.rejects(audit(14, 140), /HTTP 503/);
  assert.deepEqual(calls, ['POST issues/155/comments', 'PATCH issues/155']);
  failPatch = false;
  assert.deepEqual(await audit(14, 140), ['PATCH issues/155', 'POST /feishu']);
  assert.equal(comments.length, 2);
  for (const id of [15, 16]) assert.deepEqual(await audit(id, 55), ['PATCH issues/155']);
  assert.deepEqual(await audit(17, 55), ['PATCH issues/155 closed', 'POST /feishu']);
  assert.match(report, /连续达标 3 次/);
  assert.deepEqual(await audit(18, 55), []);
  assert.deepEqual(await audit(19, 94), ['POST labels', 'POST issues', 'POST /feishu']);
  comments.length = 0; // New incident, new comment history.
  failPatch = true;
  await assert.rejects(audit(20, 140), /HTTP 503/);
  failPatch = false;
  assert.deepEqual(await audit(21, 94), ['PATCH issues/155']);
  assert.deepEqual(await audit(22, 140), ['PATCH issues/155']);
  assert.equal(comments.length, 1, '一次稳定运行不能抹掉已经发出但尚未写回的退化提醒');
  for (const id of [23, 24, 25]) await audit(id, 94);
  failPatch = true;
  await assert.rejects(audit(26, 125), /HTTP 503/);
  await assert.rejects(audit(26, 140), /HTTP 503/);
  assert.equal(comments.length, 3, '同一运行从预警升到告警时补发升级提醒');
  failPatch = false;
  assert.deepEqual(await audit(26, 125), ['PATCH issues/155']);
  assert.deepEqual(await audit(27, 140), ['PATCH issues/155']);
  assert.equal(comments.length, 3, '重试降档时仍保留已经发出的最高档位');
});
