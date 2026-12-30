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

// The whole architecture file runs in one process. These required checks cannot be silently deleted.
const architecture = 'test/architecture.test.ts';
const architectureNames = [
  '架构基线：既有循环的具体文件边，含旧循环内的新增引用',
  '架构基线：基础设施、交易所接入和通用执行代码的运行时依赖方向',
  '模块依赖：跨目录运行时入口逐项评审，删除失效例外',
  '执行器入口只加载通用能力和声明目录，业务选择归属声明',
  '执行器声明目录中四个市场各自绑定其业务模块',
  '发布入口：生产、模拟和 canary 都通过共用执行器加载全部业务声明',
  '执行服务的 HTTP、运行循环和清单装配只加载公用能力',
  '发布基线：Worker 和 Python 的独立入口与实际路径',
  '更新助手和安装探针可独立加载交接代码',
  '工作台导入的提交、只读校验与 root 认领各有独立运行入口',
  '币种阶段读取合约规格时不加载专属行情组件，保持执行器可独立升级',
  '跨模块引用：资产账本查询、链上套利的资产端接口、期权行情回退和 ASTER 不依赖服务层',
  '扫描语义：声明级类型、内联类型、重导出、动态导入与跨线程入口',
  '守卫能发现动态回边、同组新增边、自环和基础文件对新业务的引用',
];

async function checkSourceContracts(wholeArchitecture) {
  // Use the CI tests themselves. A renamed or skipped guard must not silently turn this into a no-op.
  const required = new Map(wholeArchitecture
    ? architectureNames.map(name => [new RegExp('^' + RegExp.escape(name) + '$'), architecture])
    : [
    [/^服务端代码不直接调用 AbortSignal\.any/, 'test/any-signal.test.ts'],
    [/^P1-12 契约：src\/crossex/, 'test/crossex-refusal-contract.test.ts'],
    [/^#85 P2-1 契约：src\/crossex/, 'test/crossex-refusal-contract.test.ts'],
  ]);
  let success = false;
  const skipped = [];
  const results = run({
    files: [...new Set(required.values())],
    ...(wholeArchitecture ? {} : { testNamePatterns: [...required.keys()] }), timeout: 30_000,
    setup(reporter) {
      reporter.on('test:pass', data => {
        if ('skip' in data || 'todo' in data || 'expectFailure' in data) {
          if (wholeArchitecture) skipped.push(data.name);
          return;
        }
        if (data.details.type !== 'test' || data.nesting !== 0) return;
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
  if (skipped.length) output += '架构检查不允许跳过或预期失败：' + skipped.join('、') + '\n';
  return { code: success && !required.size && !skipped.length ? 0 : 1, output };
}

const results = await Promise.all([
  runProject('server', 'tsconfig.json', 'server.tsbuildinfo'),
  runProject('web', 'web/tsconfig.json', 'web.tsbuildinfo'),
  checkSourceContracts(true),
  checkSourceContracts(false),
]);

let failed = false;
for (const res of results) {
  if (res.output) process.stderr.write(res.output);
  if (res.code !== 0) failed = true;
}
process.exitCode = failed ? 1 : 0;
