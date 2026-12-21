// Parallel type checks and fast cross-module source contracts. CI also runs the full test files in its shards.
// Uses per-worktree incremental buildinfo in os.tmpdir() by default (pass `--no-incremental` for a cold full check).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

const noIncremental = process.argv.includes('--no-incremental');
const root = resolve(process.cwd());
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const cacheDir = noIncremental
  ? null
  : join(tmpdir(), 'trading-platform-tsc', createHash('sha256').update(root).digest('hex').slice(0, 12));
if (cacheDir) mkdirSync(cacheDir, { recursive: true });

function runProject(name, projectFile, buildInfoName) {
  const args = [tscBin, '-p', projectFile];
  if (cacheDir) args.push('--incremental', '--tsBuildInfoFile', join(cacheDir, buildInfoName));
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    child.on('error', (error) => {
      resolvePromise({ name, code: 1, output: `${error instanceof Error ? error.message : String(error)}\n` });
    });
    child.on('close', (code) => {
      resolvePromise({ name, code: code ?? 1, output: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

async function checkSourceContracts() {
  // Use the CI tests themselves. A renamed or skipped guard must not silently turn this into a no-op.
  const required = new Map([
    [/^服务端代码不直接调用 AbortSignal\.any/, 'test/any-signal.test.ts'],
    [/^架构基线：既有循环/, 'test/architecture.test.ts'],
    [/^架构基线：基础设施/, 'test/architecture.test.ts'],
    [/^P1-12 契约：src\/crossex/, 'test/crossex-refusal-contract.test.ts'],
    [/^#85 P2-1 契约：src\/crossex/, 'test/crossex-refusal-contract.test.ts'],
  ]);
  let success = false;
  const results = run({
    files: [...new Set(required.values())],
    testNamePatterns: [...required.keys()], timeout: 30_000,
    setup(reporter) {
      reporter.on('test:pass', data => {
        if (data.details.type !== 'test' || data.nesting !== 0 ||
            'skip' in data || 'todo' in data || 'expectFailure' in data) return;
        for (const [pattern, file] of required) {
          if (data.file === resolve(root, file) && pattern.test(data.name)) required.delete(pattern);
        }
      });
      reporter.on('test:summary', data => { if (data.file === undefined) success = data.success; });
    },
  });
  let output = '';
  for await (const line of results.compose(spec)) output += line;
  if (required.size) output += `未通过或未找到源码检查：${[...required.keys()].join('、')}\n`;
  return { code: success && !required.size ? 0 : 1, output };
}

const results = await Promise.all([
  runProject('server', 'tsconfig.json', 'server.tsbuildinfo'),
  runProject('web', 'web/tsconfig.json', 'web.tsbuildinfo'),
  checkSourceContracts(),
]);

let failed = false;
for (const res of results) {
  if (res.output) process.stderr.write(res.output);
  if (res.code !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
