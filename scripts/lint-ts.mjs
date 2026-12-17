// Static TypeScript/React quality gate powered by the installed TypeScript Compiler API (zero extra deps).
//
// Enforces on production code (`src/`, `web/src/`, `tools/`):
//   - Hard block (0 allowed): `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `as any` / `<any>`,
//     `.only(` / `{ only: true }`, `debugger`, `console.log` / `console.debug`.
//   - Ratchet baseline (decrease allowed, increase blocked): explicit `any` (`EXPLICIT_ANY_BASELINE`, 2 legacy sites)
//     and double cast `as unknown as` (`AS_UNKNOWN_AS_BASELINE`, 114 legacy sites across 63 files).
// Enforces on test suites (`test/`, `web/test/`, `web/browser/`):
//   - Hard block (0 allowed): `.only(` / `{ only: true }`, `debugger`.
//
// CLI:
//   node scripts/lint-ts.mjs               # CI gate (exit 0 on pass, 1 on violation, 2 on bad CLI/empty target)
//   node scripts/lint-ts.mjs --report      # CI gate + baseline headroom & top oversized files health report
//   node scripts/lint-ts.mjs --top 30      # Customize top oversized file count in --report
//   node scripts/lint-ts.mjs --json        # Structured JSON report (same exit codes)
//   node scripts/lint-ts.mjs --root <dir>  # Scan an alternate workspace root (with optional --no-baseline)
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const DEFAULT_PROD_DIRS = Object.freeze(['src', 'web/src', 'tools']);
export const DEFAULT_TEST_DIRS = Object.freeze(['test', 'web/test', 'web/browser']);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git']);
// CI generates the pinned Go runtime alongside the WASM (scripts/build-lighter-signer.sh, same convention as test/architecture-graph.ts).
export const IGNORED_GENERATED_FILES = Object.freeze([
  'src/core/lighter-signer/wasm_exec.js',
]);
const IGNORED_GENERATED_FILE_SET = new Set(IGNORED_GENERATED_FILES);
const TEST_RUNNER_CALLEES = new Set(['test', 'it', 'describe', 'suite', 'context', 'specify']);
const TS_SINGLE_LINE_DIRECTIVE_RE = /^\/\/+\s*@ts-(ignore|expect-error|nocheck)\b/;
const TS_BLOCK_FIRST_DIRECTIVE_RE = /^\/\*+\s*\*?\s*@ts-(ignore|expect-error|nocheck)\b/;
const TS_BLOCK_CONT_DIRECTIVE_RE = /^\s*\*?\s*@ts-(ignore|expect-error|nocheck)\b/;

/** Legacy explicit `any` sites in v0.306.0 (ratchet-only: never allow increase or new files). */
export const EXPLICIT_ANY_BASELINE = Object.freeze({
  'src/asset/sources/http.ts': 1,
  'src/vendor/decimal.d.mts': 1,
});

/** Exact per-file `as unknown as` baseline in v0.306.0 (63 files, 114 total; ratchet-only). */
export const AS_UNKNOWN_AS_BASELINE = Object.freeze({
  'src/apyx/flash-loop-engine.ts': 1,
  'src/apyx/flash-loop-watcher.ts': 1,
  'src/apyx/store.ts': 3,
  'src/apyx/wallet.ts': 1,
  'src/asset/sources/variational-python.ts': 1,
  'src/cex-wick/recording-codec.ts': 1,
  'src/cex-wick/recording-store.ts': 2,
  'src/cex-wick/venues/bitget-feed.ts': 1,
  'src/cex-wick/venues/bitget-private.ts': 1,
  'src/cex-wick/venues/gate-feed.ts': 1,
  'src/cex-wick/venues/gate-private.ts': 1,
  'src/core/lighter-signer.ts': 4,
  'src/daily-report/store.ts': 1,
  'src/eth/node-stream.ts': 1,
  'src/funding-arb/tracking-archive.ts': 3,
  'src/funding-arb/tracking.ts': 1,
  'src/fundingbook/store.ts': 5,
  'src/legs/executor.ts': 1,
  'src/legs/job-history.ts': 3,
  'src/live/lighter-market.ts': 1,
  'src/live/lighter.ts': 1,
  'src/live/low-latency-ws.ts': 2,
  'src/mev/risk.ts': 1,
  'src/mev/store.ts': 1,
  'src/monitor/goldoil-market.ts': 1,
  'src/monitor/perpetual-feed.ts': 1,
  'src/monitor/settlement-store.ts': 1,
  'src/monitor/store.ts': 8,
  'src/monitor/variational-transport.ts': 1,
  'src/news/feed.ts': 1,
  'src/options/engine.ts': 1,
  'src/options/iv-store.ts': 2,
  'src/service/crowdsec-collector.ts': 1,
  'src/service/dependency-history.ts': 3,
  'src/service/feishu.ts': 1,
  'src/service/main.ts': 3,
  'src/service/stream.ts': 1,
  'src/token-regime/store.ts': 5,
  'src/var-screener/external-funding.ts': 1,
  'src/var-screener/feed.ts': 1,
  'src/varlighter/arb-adaptive.ts': 2,
  'src/varlighter/engine.ts': 2,
  'src/varlighter/lead-runtime-worker.ts': 1,
  'src/varlighter/lead-worker.ts': 1,
  'src/varlighter/order-bench.ts': 2,
  'src/varlighter/scalp-live.ts': 1,
  'src/varlighter/scalp.ts': 1,
  'src/varlighter/store.ts': 5,
  'src/varlighter/strategy.ts': 1,
  'src/varlighter/tick-worker.ts': 1,
  'tools/mcp/var-screener.ts': 8,
  'tools/varlighter/backtest.ts': 2,
  'web/src/apyx-flash-loop-binding.ts': 1,
  'web/src/apyx-vault-binding.ts': 1,
  'web/src/apyx-vault-deploy.ts': 1,
  'web/src/eth-browser-wallet.ts': 2,
  'web/src/mev/mev-form.ts': 1,
  'web/src/rollback-preview-form.ts': 2,
  'web/src/trading-shared.tsx': 1,
  'web/src/update-view.ts': 1,
  'web/src/varlighter/varlighter-arb-form.ts': 1,
  'web/src/varlighter/varlighter-form.ts': 2,
  'web/src/varlighter/varlighter-maker-form.ts': 3,
});

function sumBaseline(map) {
  let total = 0;
  for (const value of Object.values(map)) total += value;
  return total;
}

function baselineLimit(map, key) {
  return Object.hasOwn(map, key) ? map[key] : 0;
}

function scriptKindFor(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function toPosixRel(rootDir, absPath) {
  return relative(rootDir, absPath).split(sep).join('/');
}

function walkSourceFiles(rootDir, relDirs) {
  const out = [];
  for (const relDir of relDirs) {
    const startDir = join(rootDir, relDir);
    if (!existsSync(startDir)) continue;
    const stack = [startDir];
    while (stack.length) {
      const current = stack.pop();
      const entries = readdirSync(current, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) stack.push(full);
        } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
          const relPath = toPosixRel(rootDir, full);
          if (!IGNORED_GENERATED_FILE_SET.has(relPath)) {
            out.push({ absPath: full, relPath });
          }
        }
      }
    }
  }
  out.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return out;
}

function unwrapParens(expr) {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) current = current.expression;
  return current;
}

function isTestRunnerTarget(expr) {
  if (ts.isIdentifier(expr)) return TEST_RUNNER_CALLEES.has(expr.text);
  if (ts.isPropertyAccessExpression(expr)) return TEST_RUNNER_CALLEES.has(expr.name.text);
  return false;
}

function propNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  return null;
}

function collectCommentDirectives(sf, sourceText) {
  if (!sourceText.includes('@ts-')) return [];
  const seenPos = new Set();
  const ranges = [];
  const addRanges = (list) => {
    if (!list) return;
    for (const r of list) {
      if (!seenPos.has(r.pos)) {
        seenPos.add(r.pos);
        ranges.push(r);
      }
    }
  };
  const visitTokens = (node) => {
    const children = node.getChildren(sf);
    if (children.length === 0) {
      addRanges(ts.getLeadingCommentRanges(sourceText, node.pos));
      addRanges(ts.getTrailingCommentRanges(sourceText, node.end));
      return;
    }
    for (const child of children) visitTokens(child);
  };
  visitTokens(sf);
  ranges.sort((a, b) => a.pos - b.pos);

  const findings = [];
  for (const range of ranges) {
    const comment = sourceText.slice(range.pos, range.end);
    if (!comment.includes('@ts-')) continue;
    const isSingle = range.kind === ts.SyntaxKind.SingleLineCommentTrivia;
    const base = sf.getLineAndCharacterOfPosition(range.pos);
    const rawLines = comment.split(/\r?\n/);
    for (let i = 0; i < rawLines.length; i++) {
      const lineText = rawLines[i];
      const re = isSingle
        ? TS_SINGLE_LINE_DIRECTIVE_RE
        : i === 0
          ? TS_BLOCK_FIRST_DIRECTIVE_RE
          : TS_BLOCK_CONT_DIRECTIVE_RE;
      const match = re.exec(lineText);
      if (match) {
        const kind = match[1];
        const col = i === 0 ? base.character + 1 : 1;
        findings.push({
          rule: `ts-${kind}`,
          line: base.line + i + 1,
          column: col,
          detail: `禁止使用 @ts-${kind} 指令`,
        });
      }
    }
  }
  return findings;
}

function countLines(sourceText) {
  if (sourceText.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < sourceText.length; i++) {
    if (sourceText.charCodeAt(i) === 10) lines++;
  }
  return lines;
}

const TEST_FAST_RE = /\b(?:debugger|only)\b/;
const PROD_FAST_RE = /@ts-|\b(?:any|unknown|debugger|only|console)\b/;

function needsAstScan(sourceText, isTestFile) {
  if (sourceText.includes('\\u')) return true;
  if (isTestFile) return TEST_FAST_RE.test(sourceText);
  return PROD_FAST_RE.test(sourceText);
}

export function lintSourceText(filePath, sourceText, options = {}) {
  const isTestFile = Boolean(options.isTestFile);
  const lines = countLines(sourceText);
  if (!needsAstScan(sourceText, isTestFile)) {
    return {
      file: filePath,
      lines,
      violations: [],
      explicitAnyLocations: [],
      asUnknownAsLocations: [],
    };
  }
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const violations = [];
  const explicitAnyLocations = [];
  const asUnknownAsLocations = [];

  const locOf = (node) => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { line: lc.line + 1, column: lc.character + 1 };
  };

  if (!isTestFile) {
    for (const directive of collectCommentDirectives(sf, sourceText)) {
      violations.push(directive);
    }
  }

  function visit(node) {
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      const { line, column } = locOf(node);
      violations.push({ rule: 'debugger', line, column, detail: '禁止残留 debugger 语句' });
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'only' && isTestRunnerTarget(callee.expression)) {
        const { line, column } = locOf(callee);
        violations.push({ rule: 'test-only', line, column, detail: `禁止残留 ${callee.getText(sf)}(...) 测试隔离调用` });
      } else if (isTestRunnerTarget(callee)) {
        for (const arg of node.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const prop of arg.properties) {
            if (ts.isPropertyAssignment(prop) && propNameText(prop.name) === 'only' && prop.initializer.kind === ts.SyntaxKind.TrueKeyword) {
              const { line, column } = locOf(prop);
              violations.push({ rule: 'test-only', line, column, detail: '禁止残留 { only: true } 测试隔离选项' });
            }
          }
        }
      }

      if (!isTestFile) {
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'console' &&
            (callee.name.text === 'log' || callee.name.text === 'debug')) {
          const { line, column } = locOf(callee);
          violations.push({ rule: 'console-debug', line, column, detail: `生产代码禁止残留 console.${callee.name.text}(...)` });
        } else if (ts.isElementAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'console' &&
            callee.argumentExpression && (ts.isStringLiteral(callee.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(callee.argumentExpression)) &&
            (callee.argumentExpression.text === 'log' || callee.argumentExpression.text === 'debug')) {
          const { line, column } = locOf(callee);
          violations.push({ rule: 'console-debug', line, column, detail: `生产代码禁止残留 console['${callee.argumentExpression.text}'](...)` });
        }
      }
    }

    if (!isTestFile) {
      if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        if (node.type.kind === ts.SyntaxKind.AnyKeyword) {
          const { line, column } = locOf(node);
          violations.push({ rule: 'as-any', line, column, detail: '禁止使用 as any / <any> 类型逃逸' });
        }
        const inner = unwrapParens(node.expression);
        if ((ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) {
          asUnknownAsLocations.push(locOf(node));
        }
      } else if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const parent = node.parent;
        const isAssertionType = (ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)) && parent.type === node;
        if (!isAssertionType) {
          const { line, column } = locOf(node);
          explicitAnyLocations.push({ line, column, detail: '禁止新增显式 any 类型标注' });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);

  return {
    file: filePath,
    lines,
    violations,
    explicitAnyLocations,
    asUnknownAsLocations,
  };
}

export function runLintTs(options = {}) {
  const started = performance.now();
  const rootDir = resolve(options.rootDir ?? fileURLToPath(new URL('..', import.meta.url)));
  const prodDirs = options.prodDirs ?? DEFAULT_PROD_DIRS;
  const testDirs = options.testDirs ?? DEFAULT_TEST_DIRS;
  const asUnknownAsBaseline = options.asUnknownAsBaseline ?? AS_UNKNOWN_AS_BASELINE;
  const explicitAnyBaseline = options.explicitAnyBaseline ?? EXPLICIT_ANY_BASELINE;
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : 20;

  const prodFiles = walkSourceFiles(rootDir, prodDirs);
  const testFiles = walkSourceFiles(rootDir, testDirs);

  const violations = [];
  const fileSizes = [];
  const asUnknownAsByFile = {};
  const explicitAnyByFile = {};
  let asUnknownAsTotal = 0;
  let explicitAnyTotal = 0;

  for (const { absPath, relPath } of prodFiles) {
    const text = readFileSync(absPath, 'utf8');
    const res = lintSourceText(relPath, text, { isTestFile: false });
    fileSizes.push({ file: relPath, lines: res.lines });
    for (const v of res.violations) violations.push({ file: relPath, ...v });

    if (res.explicitAnyLocations.length > 0) {
      explicitAnyByFile[relPath] = res.explicitAnyLocations.length;
      explicitAnyTotal += res.explicitAnyLocations.length;
      const allowed = baselineLimit(explicitAnyBaseline, relPath);
      if (res.explicitAnyLocations.length > allowed) {
        for (const loc of res.explicitAnyLocations.slice(allowed)) {
          violations.push({
            file: relPath,
            rule: 'explicit-any',
            line: loc.line,
            column: loc.column,
            detail: `新增显式 any 类型标注（当前 ${res.explicitAnyLocations.length}，基线上限 ${allowed}）`,
          });
        }
      }
    }

    if (res.asUnknownAsLocations.length > 0) {
      asUnknownAsByFile[relPath] = res.asUnknownAsLocations.length;
      asUnknownAsTotal += res.asUnknownAsLocations.length;
      const allowed = baselineLimit(asUnknownAsBaseline, relPath);
      if (res.asUnknownAsLocations.length > allowed) {
        for (const loc of res.asUnknownAsLocations.slice(allowed)) {
          violations.push({
            file: relPath,
            rule: 'as-unknown-as-baseline',
            line: loc.line,
            column: loc.column,
            detail: `as unknown as 超出文件基线上限（当前 ${res.asUnknownAsLocations.length}，上限 ${allowed}）`,
          });
        }
      }
    }
  }

  for (const { absPath, relPath } of testFiles) {
    const text = readFileSync(absPath, 'utf8');
    const res = lintSourceText(relPath, text, { isTestFile: true });
    for (const v of res.violations) violations.push({ file: relPath, ...v });
  }

  const asUnknownAsBaselineTotal = sumBaseline(asUnknownAsBaseline);
  const explicitAnyBaselineTotal = sumBaseline(explicitAnyBaseline);

  if (asUnknownAsTotal > asUnknownAsBaselineTotal && !violations.some(v => v.rule === 'as-unknown-as-baseline')) {
    violations.push({
      file: '(total)',
      rule: 'as-unknown-as-baseline',
      line: 1,
      column: 1,
      detail: `全局 as unknown as 总数 ${asUnknownAsTotal} 超出基线上限 ${asUnknownAsBaselineTotal}`,
    });
  }

  const reducibleAsUnknownAs = [];
  for (const [file, allowed] of Object.entries(asUnknownAsBaseline)) {
    const actual = baselineLimit(asUnknownAsByFile, file);
    if (actual < allowed) reducibleAsUnknownAs.push({ file, actual, baseline: allowed });
  }
  const reducibleExplicitAny = [];
  for (const [file, allowed] of Object.entries(explicitAnyBaseline)) {
    const actual = baselineLimit(explicitAnyByFile, file);
    if (actual < allowed) reducibleExplicitAny.push({ file, actual, baseline: allowed });
  }

  fileSizes.sort((a, b) => b.lines - a.lines || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

  const dirStats = {};
  for (const dir of prodDirs) {
    const prefix = `${dir.replace(/\/+$/, '')}/`;
    const subset = fileSizes.filter(f => f.file.startsWith(prefix));
    dirStats[dir] = {
      files: subset.length,
      totalLines: subset.reduce((sum, f) => sum + f.lines, 0),
      over1000: subset.filter(f => f.lines >= 1000).length,
      over2000: subset.filter(f => f.lines >= 2000).length,
      over3000: subset.filter(f => f.lines >= 3000).length,
    };
  }

  const elapsedMs = Math.max(1, Math.round(performance.now() - started));
  const emptyTarget = prodFiles.length + testFiles.length === 0;

  return {
    ok: !emptyTarget && violations.length === 0,
    emptyTarget,
    elapsedMs,
    scannedProdFiles: prodFiles.length,
    scannedTestFiles: testFiles.length,
    violations,
    baselines: {
      asUnknownAs: {
        actual: asUnknownAsTotal,
        limit: asUnknownAsBaselineTotal,
        filesWithHits: Object.keys(asUnknownAsByFile).length,
        reducible: reducibleAsUnknownAs,
      },
      explicitAny: {
        actual: explicitAnyTotal,
        limit: explicitAnyBaselineTotal,
        filesWithHits: Object.keys(explicitAnyByFile).length,
        reducible: reducibleExplicitAny,
      },
    },
    oversized: {
      top: fileSizes.slice(0, topN),
      over1000Count: fileSizes.filter(f => f.lines >= 1000).length,
      over2000Count: fileSizes.filter(f => f.lines >= 2000).length,
      over3000Count: fileSizes.filter(f => f.lines >= 3000).length,
      byDir: dirStats,
    },
  };
}

function sizeTier(lines) {
  if (lines >= 3000) return 'CRIT>=3000';
  if (lines >= 1500) return 'HIGH>=1500';
  if (lines >= 1000) return 'WARN>=1000';
  return 'OK';
}

export function formatLintOutput(result, options = {}) {
  const report = Boolean(options.report);
  const lines = [];

  if (result.emptyTarget) {
    lines.push('lint:ts 失败：目标目录下未找到可扫描的 TypeScript/JavaScript 文件');
    return lines.join('\n') + '\n';
  }

  if (result.violations.length > 0) {
    lines.push(`lint:ts 拦截到 ${result.violations.length} 处违规（扫描生产文件 ${result.scannedProdFiles} 个、测试文件 ${result.scannedTestFiles} 个，耗时 ${result.elapsedMs} ms）：`);
    for (const v of result.violations) {
      lines.push(`  ${v.file}:${v.line}:${v.column} [${v.rule}] ${v.detail}`);
    }
  } else {
    const au = result.baselines.asUnknownAs;
    const ea = result.baselines.explicitAny;
    lines.push(
      `lint:ts 通过：生产文件 ${result.scannedProdFiles} 个、测试文件 ${result.scannedTestFiles} 个，0 违规；` +
      `as unknown as ${au.actual}/${au.limit}，遗留 any ${ea.actual}/${ea.limit}（耗时 ${result.elapsedMs} ms）`,
    );
  }

  if (report) {
    const au = result.baselines.asUnknownAs;
    const ea = result.baselines.explicitAny;
    lines.push('');
    lines.push('=== 基线收紧空间 ===');
    lines.push(`  as unknown as: ${au.actual} / ${au.limit}（活跃文件 ${au.filesWithHits} 个）`);
    if (au.reducible.length > 0) {
      for (const item of au.reducible) {
        lines.push(`    可收紧：${item.file} (${item.baseline} -> ${item.actual})`);
      }
    } else {
      lines.push('    暂无可收紧条目');
    }
    lines.push(`  遗留 explicit any: ${ea.actual} / ${ea.limit}（活跃文件 ${ea.filesWithHits} 个）`);
    if (ea.reducible.length > 0) {
      for (const item of ea.reducible) {
        lines.push(`    可收紧：${item.file} (${item.baseline} -> ${item.actual})`);
      }
    }

    lines.push('');
    lines.push(
      `=== Top ${result.oversized.top.length} 超大文件健康报告` +
      `（>=1000 行: ${result.oversized.over1000Count}，>=2000 行: ${result.oversized.over2000Count}，>=3000 行: ${result.oversized.over3000Count}）===`,
    );
    for (const [dir, stat] of Object.entries(result.oversized.byDir)) {
      lines.push(`  目录 ${dir}/: ${stat.files} 文件，共 ${stat.totalLines} 行（>=1000: ${stat.over1000}，>=2000: ${stat.over2000}，>=3000: ${stat.over3000}）`);
    }
    result.oversized.top.forEach((entry, idx) => {
      const rank = String(idx + 1).padStart(2, ' ');
      const count = String(entry.lines).padStart(6, ' ');
      const tier = sizeTier(entry.lines).padEnd(10, ' ');
      lines.push(`  #${rank} ${count} 行  [${tier}]  ${entry.file}`);
    });
  }

  return lines.join('\n') + '\n';
}

function parseCliArgs(argv) {
  let report = false;
  let json = false;
  let noBaseline = false;
  let rootDir = null;
  let topN = 20;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--report') {
      report = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--no-baseline') {
      noBaseline = true;
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next) throw new Error('--root 缺少目录参数');
      rootDir = next;
    } else if (arg === '--top') {
      const next = argv[++i];
      const n = Number(next);
      if (!next || !Number.isInteger(n) || n < 1 || n > 200) throw new Error('--top 须为 1–200 的整数');
      topN = n;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { report, json, noBaseline, rootDir, topN };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const result = runLintTs({
      ...(cli.rootDir ? { rootDir: cli.rootDir } : {}),
      ...(cli.noBaseline ? { asUnknownAsBaseline: {}, explicitAnyBaseline: {} } : {}),
      topN: cli.topN,
    });
    if (cli.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    } else {
      const text = formatLintOutput(result, { report: cli.report });
      if (result.ok) process.stdout.write(text);
      else process.stderr.write(text);
    }
    process.exitCode = result.emptyTarget ? 2 : result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`lint:ts 参数错误：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  }
}
