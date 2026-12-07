// Decide which Node versions signal-runtime must verify. Fail-closed on any missing base, unparseable pin/budget, or API error.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseNodePins } from './release-node-pins.mjs';

export const DEFAULT_CANDIDATE = '24.22.1';
export const EXECUTOR_FILE = 'src/legs/executor.ts';
export const SIGNAL_WATCHLIST = [
  '.github/workflows/ci.yml',
  '.github/actions/setup/action.yml',
  'src/any-signal.mjs',
  'test/any-signal.test.ts',
  'scripts/check-signal-runtime.mjs',
  'scripts/release-node-pins.mjs',
  'scripts/wait-ci.ts',
  'scripts/ci-signal-plan.mjs',
  'scripts/ci-systemd.mjs',
];

const SEMVER = /^\d+\.\d+\.\d+$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

export function parseNodePin(installScript, label = 'deploy/install.sh') {
  const entries = String(installScript).split(/\r?\n/).filter(line => line.startsWith('NODE_VERSION='));
  const version = entries.length === 1 && /^NODE_VERSION=(\d+\.\d+\.\d+)$/.exec(entries[0])?.[1];
  if (!version) throw new Error(`无法从 ${label} 确认唯一 NODE_VERSION`);
  return version;
}

// Strip // and /* */ comments while preserving string/template literals so commented code cannot spoof parsing.
function stripJsComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      if (i >= n) return null; // Unterminated block comment -> fail closed.
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = source[i];
        out += c;
        i++;
        if (c === '\\' && i < n) { out += source[i]; i++; continue; }
        if (c === quote) break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// scripts/check-signal-runtime.mjs only imports DEFAULT_LEG_BUDGETS.leaseTtlMs from src/legs/executor.ts.
// Fail-closed: comments are stripped first, spreads/computed keys/reassignments/multiple declarations all return null.
export function extractLeaseTtlMs(source) {
  const stripped = stripJsComments(String(source));
  if (stripped === null) return null;
  // Require exactly one declaration and one assignment of DEFAULT_LEG_BUDGETS across the entire file.
  const decls = [...stripped.matchAll(/\b(?:const|let|var)\s+DEFAULT_LEG_BUDGETS\b/g)];
  const assigns = [...stripped.matchAll(/\bDEFAULT_LEG_BUDGETS\b[^=\n;{}]*=(?!=)/g)];
  if (decls.length !== 1 || assigns.length !== 1) return null;
  const blockRe = /export\s+const\s+DEFAULT_LEG_BUDGETS\b[^=]*=\s*Object\.freeze\(\s*\{([^{}]*)\}\s*\)/g;
  const blocks = [...stripped.matchAll(blockRe)];
  if (blocks.length !== 1) return null;
  const entries = blocks[0][1].split(',').map(s => s.trim()).filter(Boolean);
  if (!entries.length) return null;
  let leaseRaw = null;
  for (const entry of entries) {
    // Reject spreads (...x), computed properties ([key]: v), methods, getters, or shorthand identifiers.
    const match = /^([A-Za-z_$][\w$]*)\s*:\s*([^,\s].*)$/.exec(entry);
    if (!match) return null;
    if (match[1] === 'leaseTtlMs') {
      if (leaseRaw !== null) return null;
      leaseRaw = match[2].trim();
    }
  }
  if (leaseRaw === null || !/^\d(?:_?\d)*$/.test(leaseRaw)) return null;
  const value = Number(leaseRaw.replaceAll('_', ''));
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function makeGit(cwd) {
  return (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function runGitFetch(cwd, args) {
  try {
    execFileSync('git', ['fetch', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    throw new Error(`git fetch ${args.join(' ')} 失败${stderr ? `：${stderr}` : ''}`);
  }
}

function gitExitZero(cwd, ...args) {
  try {
    execFileSync('git', args, { cwd, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function fetchScheduledMainVersions({ api, repo, sha, token, fetcher }) {
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) throw new Error('无法核实同提交主线运行的 Node 矩阵');
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'x-github-api-version': '2022-11-28',
  };
  const get = async path => {
    const response = await fetcher(`${api}/repos/${repo}/${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`读取 ${path} 失败（HTTP ${response.status}）`);
    return response.json();
  };
  const runsBody = await get(`actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${sha}&per_page=1`);
  const mainRunId = runsBody?.workflow_runs?.[0]?.id;
  if (!Number.isSafeInteger(mainRunId) || mainRunId < 1) return [];
  const versions = new Set();
  const seen = new Set();
  let total;
  for (let page = 1; ; page++) {
    const body = await get(`actions/runs/${mainRunId}/jobs?filter=all&per_page=100&page=${page}`);
    if (!Number.isSafeInteger(body?.total_count) || !Array.isArray(body.jobs)) throw new Error('主线任务列表格式无效');
    if (total !== undefined && body.total_count !== total) throw new Error('主线任务总数分页变化');
    total = body.total_count;
    for (const job of body.jobs) {
      if (!Number.isSafeInteger(job?.id) || seen.has(job.id)) throw new Error('主线任务分页重复或缺少编号');
      seen.add(job.id);
      const match = /^signal-runtime \((\d+\.\d+\.\d+)\)$/.exec(job.name ?? '');
      if (match) versions.add(match[1]);
    }
    if (seen.size === total) break;
    if (body.jobs.length !== 100 || seen.size > total) throw new Error('主线任务分页不完整');
  }
  return [...versions];
}

export async function planSignalRuntime({
  cwd = process.cwd(),
  eventName = process.env.GITHUB_EVENT_NAME ?? '',
  sha = process.env.GITHUB_SHA ?? '',
  base = process.env.BASE ?? '',
  candidate = (process.env.CANDIDATE ?? '').trim(),
  defaultCandidate = DEFAULT_CANDIDATE,
  repo = process.env.GITHUB_REPOSITORY ?? '',
  api = process.env.GITHUB_API_URL || 'https://api.github.com',
  token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '',
  fetcher = fetch,
  ensureCommit,
  ensureFullHistory,
  readReleasePins,
  fetchMainRunVersions,
} = {}) {
  const git = makeGit(cwd);
  const current = parseNodePin(readFileSync(join(cwd, 'deploy/install.sh'), 'utf8'), 'HEAD:deploy/install.sh');
  if (candidate && !SEMVER.test(candidate)) throw new Error('候选 Node 需为精确版本');

  const hasBase = COMMIT_SHA.test(base) && !/^0+$/.test(base);
  let previous = current;
  if (hasBase) {
    if (!gitExitZero(cwd, 'cat-file', '-e', `${base}^{commit}`)) {
      if (ensureCommit) await ensureCommit(base);
      else runGitFetch(cwd, ['--no-tags', '--depth=1', 'origin', base]);
    }
    previous = parseNodePin(git('show', `${base}:deploy/install.sh`), `${base}:deploy/install.sh`);
  }

  if (!candidate && hasBase && previous === current) {
    const watchlistQuiet = gitExitZero(cwd, 'diff', '--quiet', base, 'HEAD', '--', ...SIGNAL_WATCHLIST);
    if (watchlistQuiet) {
      const executorQuiet = gitExitZero(cwd, 'diff', '--quiet', base, 'HEAD', '--', EXECUTOR_FILE);
      if (executorQuiet) {
        return { nodes: [], reason: '未涉及中止信号、Node 固定版本或信号回归脚本，跳过 signal-runtime。' };
      }
      const beforeLease = extractLeaseTtlMs(git('show', `${base}:${EXECUTOR_FILE}`));
      const afterLease = extractLeaseTtlMs(readFileSync(join(cwd, EXECUTOR_FILE), 'utf8'));
      if (beforeLease !== null && afterLease !== null && beforeLease === afterLease) {
        return { nodes: [], reason: `src/legs/executor.ts 变更未影响 DEFAULT_LEG_BUDGETS.leaseTtlMs（${afterLease} ms），跳过 signal-runtime。` };
      }
    }
  }

  const versions = new Set([previous, current, candidate || defaultCandidate]);
  if (eventName === 'workflow_dispatch') {
    if (ensureFullHistory) {
      await ensureFullHistory();
    } else if (git('rev-parse', '--is-shallow-repository') !== 'false') {
      runGitFetch(cwd, ['--unshallow', '--tags', '--force', 'origin']);
    } else {
      runGitFetch(cwd, ['--tags', '--force', 'origin']);
    }
    const pins = readReleasePins
      ? await readReleasePins(sha)
      : await releaseNodePins(sha, { cwd, fetcher, api, repo, token });
    for (const v of pins) versions.add(v);
    const mainVersions = fetchMainRunVersions
      ? await fetchMainRunVersions()
      : await fetchScheduledMainVersions({ api, repo, sha, token, fetcher });
    for (const v of mainVersions) versions.add(v);
  }

  const nodes = [...versions].sort();
  const reason = candidate
    ? `显式指定候选 Node ${candidate}，将执行 signal-runtime：${nodes.join('、')}。`
    : !hasBase
      ? `无分支差异基点（标签、主线、install_full 或补验），将执行 signal-runtime：${nodes.join('、')}。`
      : `检测到 Node 版本、中止信号或租约预算相关变更，将执行 signal-runtime：${nodes.join('、')}。`;
  return { nodes, reason };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await planSignalRuntime();
  console.log(result.reason);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `nodes=${JSON.stringify(result.nodes)}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.reason}\n`);
}
