import { execFile, execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { parseArgs, promisify } from 'node:util';
import { runLintTs, IGNORED_GENERATED_FILES } from '../lint-ts.mjs';
import { reviewEvidence } from './evidence.ts';
import { duplicates, reviewMetrics, windowMetrics } from './metrics.ts';

const { values } = parseArgs({ options: { github: { type: 'boolean' }, json: { type: 'boolean' } } });
const execute = promisify(execFile);
async function api(path) {
  const { stdout } = await execute('gh', ['api', 'repos/{owner}/{repo}/actions/' + path], { maxBuffer: 32 << 20, timeout: 45_000 });
  return JSON.parse(stdout);
}

async function sample(workflow) {
  const ci = workflow === 'ci';
  const { workflow_runs: runs } = await api('workflows/' + workflow + '.yml/runs?event=push&per_page=100' + (ci ? '&branch=main' : ''));
  const seen = new Set();
  const selected = runs.filter(r => {
    const key = ci ? r.head_sha : r.head_branch;
    if (r.event !== 'push' || r.status !== 'completed' || seen.has(key)
      || (ci ? r.head_branch !== 'main' : !/^v\d+\.\d+\.\d+$/.test(key))) return false;
    seen.add(key);
    return true;
  });
  const rows = [];
  for (let i = 0; i < selected.length; i += 4) {
    rows.push(...await Promise.all(selected.slice(i, i + 4).map(async run => {
      let first = run;
      if (run.run_attempt > 1) {
        try {
          first = await api('runs/' + run.id + '/attempts/1');
          if (first.id !== run.id || first.head_sha !== run.head_sha || first.run_attempt !== 1) first = null;
        } catch { first = null; }
      }
      const ms = Date.parse(first?.updated_at) - Date.parse(first?.run_started_at);
      return { ...run, first: first?.conclusion ?? null, seconds: Number.isFinite(ms) && ms >= 0 ? Math.ceil(ms / 1000) : undefined };
    })));
  }
  return rows;
}

async function history() {
  const main = await sample('ci');
  const releases = await sample('release');
  return {
    recent: windowMetrics(main.slice(0, 50), releases.slice(0, 50)),
    previous: windowMetrics(main.slice(50), releases.slice(50)),
    mainRunIds: main.map(r => r.id), releaseTags: releases.map(r => r.head_branch),
  };
}

function* sources() {
  const files = execFileSync('git', ['ls-files', '-z', '--', 'src', 'web/src'], { encoding: 'utf8', maxBuffer: 8 << 20 });
  for (const file of files.split('\0')) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || IGNORED_GENERATED_FILES.includes(file) || file.startsWith('src/vendor/')) continue;
    yield [file, readFileSync(file, 'utf8')];
  }
}

function snapshot() {
  const lint = runLintTs({ topN: 10 });
  if (!lint.ok) throw Error('静态门禁未通过，请运行 pnpm lint:ts');
  execFileSync(process.execPath, ['--test', 'test/architecture.test.ts'], { timeout: 90_000 });
  return {
    sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    governance: { architecture: 'passed', reviews: reviewMetrics(reviewEvidence()) },
    debt: { baselines: lint.baselines, oversized: lint.oversized, duplicateBlocks: duplicates(sources()) },
  };
}

function summary(report) {
  const { governance, debt, delivery } = report;
  const fmt = r => r?.percent == null ? '未知' : r.count + '/' + r.total + ' (' + r.percent + '%)，未知 ' + r.unknown;
  const rows = [
    '## 交易平台开发质量', '', '| 指标 | 最近 50 | 前 50 | 目标 |', '| --- | --- | --- | --- |',
    ...[['首次主线 CI', 'firstCI', '≥95%'], ['首次标签发布', 'firstRelease', '≥95%'], ['最终标签发布', 'finalRelease', '100%'],
      ['已登记紧急修复', 'emergency', '<5%']].map(([name, key, goal]) => '| ' + [name, fmt(delivery?.recent[key]), fmt(delivery?.previous[key]), goal].join(' | ') + ' |'),
    '| 首轮 CI P90 秒 | ' + (delivery?.recent.ciP90Seconds ?? '未知') + ' | ' + (delivery?.previous.ciP90Seconds ?? '未知') + ' | 跟踪趋势 |',
    '', '架构检查通过。已登记 P0/P1 回归用例 ' + fmt(governance.reviews.registeredRegressions) + '，重复根因 ' + governance.reviews.repeatCount + ' 次。',
    '超过或等于 2000 行的文件 ' + debt.oversized.over2000Count + ' 个，疑似重复文件对 ' + debt.duplicateBlocks.filePairs + ' 组。明细见 JSON。', '',
  ];
  return rows.join('\n');
}

const report = snapshot();
report.delivery = values.github ? await history() : null;
const markdown = summary(report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
console.log(values.json ? JSON.stringify(report, null, 2) : markdown);
