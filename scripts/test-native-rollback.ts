import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, type EventData } from 'node:test';
import { spec } from 'node:test/reporters';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const testFile = join(root, 'test', 'native-spread-strategy.test.ts');
const matrices = [
  {
    version: '0.269.2',
    commit: 'fb952fb1e8e802d3074f32cb7e7fbd299445df25',
    sourceEnv: 'TP_NATIVE_ROLLBACK_269_SOURCE',
    testName: /^v0\.269\.2 /,
    scenarios: 4,
  },
  {
    version: '0.165.0',
    commit: '9b61871cb9f9ca4a188e00f94bea009758f37eb6',
    sourceEnv: 'TP_NATIVE_ROLLBACK_SOURCE',
    testName: /^从 v0\.165\.0 /,
    scenarios: 6,
  },
  {
    version: '0.166.0',
    commit: '0524cd480278650358c6dc14eff31a24082429b0',
    sourceEnv: 'TP_NATIVE_ROLLBACK_166_SOURCE',
    testName: /^v0\.166\.0 /,
    scenarios: 3,
  },
];

type Matrix = (typeof matrices)[number];

function git(args: string[], timeout = 15_000): string {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd: root, timeout, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function prepareSource(dir: string, { version, commit }: Matrix): string {
  const object = git(['rev-parse', '--verify', `${commit}^{commit}`]);
  assert.equal(object, commit, `v${version} 的 Git 对象不匹配`);
  const archive = join(dir, `${version}.tar`);
  const source = join(dir, version);
  mkdirSync(source);
  git(['archive', '--format=tar', `--output=${archive}`, object, '--', 'package.json', 'src']);
  execFileSync('tar', ['-xf', archive, '-C', source], { timeout: 15_000 });
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  assert.equal(manifest.version, version, `Git 对象 ${object} 的 package.json 版本不匹配`);
  console.log(`已校验 v${version} 源码归档 ${object}`);
  return source;
}

async function verifyMatrix({ version, testName, scenarios }: Matrix): Promise<void> {
  let summary: EventData.TestSummary | undefined;
  const results = run({
    cwd: root, files: [testFile], testNamePatterns: testName, timeout: 60_000,
    setup(reporter) {
      reporter.on('test:summary', data => { if (data.file === undefined) summary = data; });
    },
  });
  for await (const line of results.compose(spec)) process.stdout.write(line);

  const counts = summary?.counts;
  // The runner can succeed with a skipped matrix or a name filter that found no tests.
  if (!summary?.success || counts?.topLevel !== 1 || counts.passed !== counts.tests || counts.passed < scenarios + 1) {
    console.error(`v${version} 同库回退验证失败，要求 1 套矩阵和至少 ${scenarios} 个子场景全部通过。`);
    process.exitCode = 1;
  }
}

// Regular CI checks out one commit. Only its dedicated rollback step fetches the fixed fixtures.
if (process.argv.includes('--fetch') && git(['rev-parse', '--is-shallow-repository']) === 'true') {
  git(['fetch', '--no-tags', '--depth=1', '--no-write-fetch-head', 'origin', ...matrices.map(({ commit }) => commit)], 90_000);
}

const dir = mkdtempSync(join(tmpdir(), 'tp-native-rollback-'));
try {
  for (const matrix of matrices) process.env[matrix.sourceEnv] = prepareSource(dir, matrix);
  for (const matrix of matrices) await verifyMatrix(matrix);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
