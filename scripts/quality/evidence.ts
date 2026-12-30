import { globSync, readFileSync } from 'node:fs';
import { posix, sep } from 'node:path';
import ts from 'typescript';
import { UNIT_PATTERNS } from '../test.ts';

export interface Finding {
  id: string;
  severity: 'P0' | 'P1';
  cause: string;
  file: string;
  title: string;
}
interface Review { reviewed: string; findings: Finding[] }

export function parseReview(text: string, path: string): Review | undefined {
  const blocks = [...text.matchAll(/^~~~quality\r?\n([\s\S]*?)^~~~\s*$/gm)];
  if (!blocks.length && !/^~~~quality/m.test(text)) return;
  if (blocks.length !== 1) throw Error('需要一段完整的质量记录 ' + path);
  const review: Review = JSON.parse(blocks[0][1]);
  if (!/^[a-f0-9]{7,40}$/.test(review?.reviewed) || !Array.isArray(review.findings)) throw Error('质量记录缺少提交或问题清单 ' + path);
  const ids = new Set<string>();
  for (const item of review.findings) {
    if (!item || !['P0', 'P1'].includes(item.severity) || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)
      || typeof item.cause !== 'string' || !/^[a-z][a-z0-9-]+$/.test(item.cause)
      || typeof item.file !== 'string' || !/^[a-zA-Z0-9_/-]+\.test\.(?:ts|mjs)$/.test(item.file)
      || ![...UNIT_PATTERNS, 'web/browser/*.test.mjs'].some(pattern => posix.matchesGlob(item.file, pattern))
      || typeof item.title !== 'string' || !item.title.trim()) throw Error('问题编号、分级、根因或测试位置无效 ' + path);
    ids.add(item.id);
  }
  return review;
}

// Check named, registered tests. Actual execution remains mandatory in the corresponding CI shard.
export function hasTest(file: string, text: string, title: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  return source.statements.some(s => {
    if (!ts.isExpressionStatement(s) || !ts.isCallExpression(s.expression)) return false;
    const { expression, arguments: args } = s.expression;
    const [name, options] = args;
    const fn = args.at(-1);
    return ts.isIdentifier(expression) && expression.text === 'test' && name && ts.isStringLiteralLike(name) && name.text === title
      && fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
      && (args.length === 2 || (args.length === 3 && ts.isObjectLiteralExpression(options)
        && options.properties.every(p => ts.isPropertyAssignment(p) && ['timeout', 'concurrency'].includes(p.name.getText(source)))));
  });
}

export function reviewEvidence(paths = globSync('docs/reviews/*.md').map(p => p.split(sep).join('/'))) {
  const entries = [];
  for (const path of paths) {
    const review = parseReview(readFileSync(path, 'utf8'), path);
    if (!review) continue;
    for (const finding of review.findings) {
      if (!hasTest(finding.file, readFileSync(finding.file, 'utf8'), finding.title)) {
        throw Error('回归用例未登记或已跳过 ' + path + ' ' + finding.id + ' ' + finding.file);
      }
    }
    entries.push({ path, ...review });
  }
  return entries;
}

export function hotfixFor(body: string) {
  const values = [...body.matchAll(/^紧急修复[：:]\s*(无|v\d+\.\d+\.\d+)[ \t]*\r?$/gm)];
  return values.length === 1 ? values[0][1] : undefined;
}
