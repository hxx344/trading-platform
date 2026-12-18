import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { globSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { UNIT_PATTERNS } from '../scripts/test.ts';
import {
  AS_UNKNOWN_AS_BASELINE,
  EXPLICIT_ANY_BASELINE,
  formatLintOutput,
  lintSourceText,
  runLintTs,
} from '../scripts/lint-ts.mjs';

const execFileAsync = promisify(execFile);
const rootDir = fileURLToPath(new URL('..', import.meta.url));
const scriptPath = fileURLToPath(new URL('../scripts/lint-ts.mjs', import.meta.url));

test('强拦截 @ts-ignore / @ts-expect-error / @ts-nocheck（覆盖单行、块注释与 CRLF），放行字符串与普通说明注释', () => {
  const dirty = [
    '// @ts-nocheck',
    'const a = 1;',
    '// @ts-ignore',
    'const b = a;',
    '/* @ts-expect-error */',
    'const c = b;',
    '/**',
    ' * @ts-ignore 块内注释',
    ' */',
    '/*',
    '@ts-expect-error 无星号块内注释',
    '*/',
    'export const ok = c;',
  ].join('\r\n');

  const hit = lintSourceText('src/demo.ts', dirty);
  assert.deepEqual(
    hit.violations.map(v => [v.rule, v.line]),
    [
      ['ts-nocheck', 1],
      ['ts-ignore', 3],
      ['ts-expect-error', 5],
      ['ts-ignore', 8],
      ['ts-expect-error', 11],
    ],
  );

  const clean = [
    '// 普通注释说明：本仓库禁止在注释行首写 @ts-ignore 或 @ts-expect-error',
    'const re = /https:\\/\\/example.com\\/@ts-ignore/;',
    'export const text = "// @ts-ignore\\n/* @ts-expect-error */";',
    'export const tpl = `${re.source} // @ts-nocheck`;',
  ].join('\n');
  const pass = lintSourceText('src/clean.ts', clean);
  assert.deepEqual(pass.violations, []);
});

test('强拦截 as any / <any> / 显式 any / debugger / console.log & debug，放行 console.error 与普通字符串', () => {
  const dirtyTs = [
    'const x = (1 as any);',
    'const y = <any>x;',
    'export function fn(arg: any): Record<string, any> {',
    '  debugger;',
    '  console.log(arg);',
    '  console.debug(arg);',
    '  console["log"](arg);',
    '  return { y };',
    '}',
  ].join('\n');

  const res = lintSourceText('src/bad.ts', dirtyTs);
  assert.deepEqual(
    res.violations.map(v => [v.rule, v.line]),
    [
      ['as-any', 1],
      ['as-any', 2],
      ['debugger', 4],
      ['console-debug', 5],
      ['console-debug', 6],
      ['console-debug', 7],
    ],
  );
  assert.deepEqual(res.explicitAnyLocations.map(x => x.line), [3, 3]);

  const cleanTsx = [
    'export function View() {',
    '  // 说明：不要写 as any 或 console.log',
    '  const label = "as any : any debugger console.log()";',
    '  console.warn(label);',
    '  console.error(label);',
    '  return <div>{label}</div>;',
    '}',
  ].join('\n');
  const pass = lintSourceText('web/src/View.tsx', cleanTsx);
  assert.deepEqual(pass.violations, []);
  assert.deepEqual(pass.explicitAnyLocations, []);
  assert.deepEqual(pass.asUnknownAsLocations, []);
});

test('强拦截 .only( 与 { only: true } 测试残留，放行 .skip、{ only: false } 与同名业务方法', () => {
  const dirtyTest = [
    "import test, { describe, it } from 'node:test';",
    "test.only('a', () => {});",
    "describe.only('b', () => { it.only('c', () => {}); });",
    "test('d', { only: true }, () => {});",
    'debugger;',
  ].join('\n');

  const hit = lintSourceText('test/sample.test.ts', dirtyTest, { isTestFile: true });
  assert.deepEqual(
    hit.violations.map(v => [v.rule, v.line]),
    [
      ['test-only', 2],
      ['test-only', 3],
      ['test-only', 3],
      ['test-only', 4],
      ['debugger', 5],
    ],
  );

  const cleanTest = [
    "import test from 'node:test';",
    "const helper = { only: (x: string) => x };",
    "test('ok', { only: false }, () => {",
    "  const sample = 'test.only(\"x\", () => {})';",
    '  const v = 1 as unknown as string;',
    '  helper.only(sample + v);',
    '});',
    "test.skip('skipped', () => {});",
  ].join('\n');
  const pass = lintSourceText('test/clean.test.ts', cleanTest, { isTestFile: true });
  assert.deepEqual(pass.violations, []);
});

test('as unknown as 与遗留 explicit any 基线守卫：允许持平与下降，拦截新增文件或单文件反弹', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-lint-ts-'));
  mkdirSync(join(dir.path, 'src'), { recursive: true });
  mkdirSync(join(dir.path, 'web/src'), { recursive: true });
  mkdirSync(join(dir.path, 'test'), { recursive: true });

  writeFileSync(
    join(dir.path, 'src/a.ts'),
    'export const a = 1 as unknown as string;\nexport const b = (2 as unknown) as number;\n',
  );
  writeFileSync(join(dir.path, 'src/legacy.ts'), 'export type Legacy = Record<string, any>;\n');
  writeFileSync(join(dir.path, 'web/src/App.tsx'), 'export const App = () => <main>ok</main>;\n');
  writeFileSync(join(dir.path, 'test/ok.test.ts'), "import test from 'node:test';\ntest('ok', () => {});\n");

  const asUnknownBaseline = { 'src/a.ts': 2 };
  const anyBaseline = { 'src/legacy.ts': 1 };

  // 1. Exact baseline passes.
  const exact = runLintTs({
    rootDir: dir.path,
    asUnknownAsBaseline: asUnknownBaseline,
    explicitAnyBaseline: anyBaseline,
  });
  assert.equal(exact.ok, true);
  assert.equal(exact.baselines.asUnknownAs.actual, 2);
  assert.equal(exact.baselines.asUnknownAs.limit, 2);
  assert.equal(exact.baselines.asUnknownAs.reducible.length, 0);

  // 2. Decreasing count below baseline passes and reports reducible headroom.
  writeFileSync(join(dir.path, 'src/a.ts'), 'export const a = 1 as unknown as string;\n');
  const lowered = runLintTs({
    rootDir: dir.path,
    asUnknownAsBaseline: asUnknownBaseline,
    explicitAnyBaseline: anyBaseline,
  });
  assert.equal(lowered.ok, true);
  assert.equal(lowered.baselines.asUnknownAs.actual, 1);
  assert.deepEqual(lowered.baselines.asUnknownAs.reducible, [{ file: 'src/a.ts', actual: 1, baseline: 2 }]);
  const reportText = formatLintOutput(lowered, { report: true });
  assert.match(reportText, /可收紧：src\/a\.ts \(2 -> 1\)/);
  assert.match(reportText, /超大文件健康报告/);

  // 3. Exceeding per-file ceiling in baseline file fails.
  writeFileSync(
    join(dir.path, 'src/a.ts'),
    'export const a = 1 as unknown as string;\nexport const b = 2 as unknown as number;\nexport const c = 3 as unknown as boolean;\n',
  );
  const overrun = runLintTs({
    rootDir: dir.path,
    asUnknownAsBaseline: asUnknownBaseline,
    explicitAnyBaseline: anyBaseline,
  });
  assert.equal(overrun.ok, false);
  assert.equal(overrun.violations.length, 1);
  assert.equal(overrun.violations[0]!.rule, 'as-unknown-as-baseline');
  assert.equal(overrun.violations[0]!.file, 'src/a.ts');
  assert.equal(overrun.violations[0]!.line, 3);

  // 4. Introducing as unknown as or explicit any in a new file fails even when another file dropped.
  writeFileSync(join(dir.path, 'src/a.ts'), 'export const a = 1;\n');
  writeFileSync(
    join(dir.path, 'src/new.ts'),
    'export const sneaky = 1 as unknown as string;\nexport const bad: any = 2;\n',
  );
  const shifted = runLintTs({
    rootDir: dir.path,
    asUnknownAsBaseline: asUnknownBaseline,
    explicitAnyBaseline: anyBaseline,
  });
  assert.equal(shifted.ok, false);
  assert.deepEqual(
    shifted.violations.map(v => [v.file, v.rule]),
    [
      ['src/new.ts', 'explicit-any'],
      ['src/new.ts', 'as-unknown-as-baseline'],
    ],
  );
});

test('CLI 退出码契约：通过退出 0，违规退出 1，空目录或非法参数退出 2', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-lint-cli-'));

  // Empty root -> exit 2 (fail-closed).
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--root', dir.path, '--no-baseline']),
    (err: { code?: number; stderr?: string }) => err.code === 2 && /未找到可扫描/.test(err.stderr ?? ''),
  );

  // Unknown flag -> exit 2.
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--unknown-flag']),
    (err: { code?: number; stderr?: string }) => err.code === 2 && /未知参数/.test(err.stderr ?? ''),
  );

  // Clean fixture -> exit 0.
  mkdirSync(join(dir.path, 'src'), { recursive: true });
  writeFileSync(join(dir.path, 'src/good.ts'), 'export const value: number = 42;\n');
  const okRes = await execFileAsync(process.execPath, [scriptPath, '--root', dir.path, '--no-baseline', '--report']);
  assert.match(okRes.stdout, /lint:ts 通过/);
  assert.match(okRes.stdout, /超大文件健康报告/);

  // Violation fixture -> exit 1.
  writeFileSync(join(dir.path, 'src/bad.ts'), '// @ts-ignore\nexport const x = 1 as any;\n');
  await assert.rejects(
    execFileAsync(process.execPath, [scriptPath, '--root', dir.path, '--no-baseline']),
    (err: { code?: number; stderr?: string }) =>
      err.code === 1 && /\[ts-ignore\]/.test(err.stderr ?? '') && /\[as-any\]/.test(err.stderr ?? ''),
  );
});

test('精确排除 CI 生成的 src/core/lighter-signer/wasm_exec.js，同目录其他文件仍受约束', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'tp-lint-generated-'));
  mkdirSync(join(dir.path, 'src/core/lighter-signer'), { recursive: true });
  writeFileSync(join(dir.path, 'src/good.ts'), 'export const ok = 1;\n');
  writeFileSync(
    join(dir.path, 'src/core/lighter-signer/wasm_exec.js'),
    'console.log("go wasm runtime output");\n',
  );

  const pass = runLintTs({ rootDir: dir.path, asUnknownAsBaseline: {}, explicitAnyBaseline: {} });
  assert.equal(pass.ok, true, formatLintOutput(pass));
  assert.deepEqual(pass.violations, []);
  assert.equal(pass.scannedProdFiles, 1);

  writeFileSync(
    join(dir.path, 'src/core/lighter-signer/other.js'),
    'console.log("should be flagged");\n',
  );
  const fail = runLintTs({ rootDir: dir.path, asUnknownAsBaseline: {}, explicitAnyBaseline: {} });
  assert.equal(fail.ok, false);
  assert.deepEqual(
    fail.violations.map(v => [v.file, v.rule]),
    [['src/core/lighter-signer/other.js', 'console-debug']],
  );
});

test('当前仓库全量扫描通过且基线数据无越界，package/CI/测试清单已接线', () => {
  const res = runLintTs({ rootDir });
  assert.equal(res.ok, true, formatLintOutput(res));
  assert.ok(res.scannedProdFiles >= 500);
  assert.ok(res.scannedTestFiles >= 100);
  assert.ok(res.baselines.asUnknownAs.actual <= Object.values(AS_UNKNOWN_AS_BASELINE).reduce((a, b) => a + b, 0));
  assert.ok(res.baselines.explicitAny.actual <= Object.values(EXPLICIT_ANY_BASELINE).reduce((a, b) => a + b, 0));
  assert.equal(Object.hasOwn(EXPLICIT_ANY_BASELINE, 'src/asset/sources/http.ts'), false);
  assert.equal(Object.hasOwn(AS_UNKNOWN_AS_BASELINE, 'src/apyx/flash-loop-engine.ts'), false);
  const nonApyxBackendKeys = Object.keys(AS_UNKNOWN_AS_BASELINE).filter(
    key => !key.startsWith('src/apyx/') && !key.startsWith('web/src/'),
  );
  assert.deepEqual(nonApyxBackendKeys, []);
  assert.ok(res.oversized.top.length === 20);
  assert.ok(res.oversized.top[0]!.lines >= res.oversized.top[1]!.lines);

  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
  assert.equal(pkg.scripts?.['lint:ts'], 'node scripts/lint-ts.mjs');
  const ci = readFileSync(join(rootDir, '.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /run:\s*npm run lint:ts/);
  const discovered = UNIT_PATTERNS.flatMap(pattern => globSync(pattern, { cwd: rootDir }).map(f => f.split(sep).join('/')));
  assert.ok(discovered.includes('test/lint-ts.test.ts'));
});
