import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { hotfixFor, reviewEvidence } from './evidence.ts';
import { git, plan } from './impact.ts';

export interface Run {
  id: number;
  run_attempt: number;
  head_sha: string;
  head_branch: string;
  path: string;
  event: string;
  status: string;
  conclusion: string | null;
  repository: { full_name: string };
  head_repository: { full_name: string };
}
export interface Job {
  name: string;
  run_id: number;
  run_attempt: number;
  head_sha: string;
  status: string;
  conclusion: string | null;
  labels: string[];
  steps?: { name: string; status: string; conclusion: string | null }[];
}

const candidateBranch = (sha: string) => 'codex/preflight-' + sha;
export function matches(run: Run, repo: string, sha: string) {
  return run.event === 'workflow_dispatch' && run.path === '.github/workflows/ci.yml'
    && run.head_branch === candidateBranch(sha) && run.head_sha === sha
    && run.repository?.full_name === repo && run.head_repository?.full_name === repo
    && Number.isSafeInteger(run.id) && run.id > 0 && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

export function requiredSteps(full: boolean): [string, string][] {
  const required: [string, string][] = [
    ['check', 'tsc（两个项目）'], ['check', 'TypeScript 静态质量门禁'],
    ['platform-plan', '核对已有的 Ubuntu 验收'],
    ...['fresh', 'upgrade'].map((s): [string, string] => ['watch (' + s + ')', 'deploy/test-watch-systemd.sh ' + s]),
  ];
  for (let i = 1; i <= 5; i++) {
    required.push(['test (' + i + ')', 'Run npm test'], ['web-browser (' + i + ')', '前端组件交错、注销恢复与生产首屏预算（替身 Chrome）']);
  }
  if (full) {
    for (const step of ['Run bash deploy/test-install.sh', '灾备备份与恢复演练验收', '五入口发布验签一致性验收']) required.push(['install (all)', step]);
    for (const scenario of ['port', 'downgrade', 'dex-handoff', 'execution', 'components', 'topology', 'migration', 'dex-keys', 'reconcile']) {
      required.push(['platform-systemd (' + scenario + ')', 'Verify real systemd (']);
    }
  } else {
    for (const part of ['1+3+4', '2+7+9', '5', '6', '8']) required.push(['install (' + part + ')', 'Run deploy/test-install.sh ' + part]);
  }
  return required;
}

export function missingSteps(run: Run, jobs: Job[], full: boolean) {
  if (run.status !== 'completed' || run.conclusion !== 'success') return ['候选 CI 未成功'];
  // A partial retry keeps earlier successes. A newer failed/skipped job supersedes that same job.
  const latest = new Map<string, Job>();
  for (const job of jobs) {
    if (job.run_id !== run.id || job.head_sha !== run.head_sha) return ['候选任务不属于指定运行'];
    if (!Number.isSafeInteger(job.run_attempt) || job.run_attempt < 1 || job.run_attempt > run.run_attempt) return ['运行轮次发生变化'];
    if ((latest.get(job.name)?.run_attempt ?? 0) < job.run_attempt) latest.set(job.name, job);
  }
  return requiredSteps(full).filter(([name, step]) => {
    const job = latest.get(name);
    return !job || job.status !== 'completed' || job.conclusion !== 'success' || !job.labels?.includes('ubuntu-24.04')
      || !job.steps?.some(s => s.status === 'completed' && s.conclusion === 'success'
        && (name.startsWith('watch (') ? s.name.endsWith(step) : name.startsWith('platform-systemd (')
          ? /^Verify real systemd \([^/()]+\/[^/()]+\/[^/()]+\)$/.test(s.name) : s.name === step));
  }).map(([name, step]) => name + ' / ' + step);
}

export function verifySnapshot(run: Run, jobs: Job[], full: boolean, latest: () => Run | undefined) {
  const missing = missingSteps(run, jobs, full);
  const confirmed = latest();
  if (!confirmed || confirmed.id !== run.id || confirmed.run_attempt !== run.run_attempt
    || confirmed.status !== 'completed' || confirmed.conclusion !== 'success') throw Error('候选运行已变化，请重新核验');
  return missing;
}

export function versionOnly(base: string, previous: string, next: string, changed: string[]) {
  const { version: before, ...a } = JSON.parse(previous);
  const { version: after, ...b } = JSON.parse(next);
  const numeric = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
  if (JSON.parse(base).version !== before) throw Error('功能候选的版本与主线不同');
  if (!isDeepStrictEqual(changed, ['package.json']) || !isDeepStrictEqual(a, b)
    || typeof before !== 'string' || typeof after !== 'string' || !numeric.test(before) || !numeric.test(after)
    || after.localeCompare(before, 'en', { numeric: true }) <= 0) throw Error('版本提交只能单独提升 package.json 版本');
  return 'v' + after;
}

function gh(...args: string[]) {
  return execFileSync('gh', args, { encoding: 'utf8', timeout: 45_000, maxBuffer: 16 << 20 }).trim();
}
const remote = (ref: string) => git('ls-remote', '--refs', 'origin', ref).split(/\s/)[0];
function checkClean(head: string, base: string) {
  if (git('status', '--porcelain', '--untracked-files=all') || git('rev-parse', 'HEAD') !== head) throw Error('需要干净且固定的工作树');
  if (remote('refs/heads/main') !== base || git('merge-base', base, head) !== base || head === base) throw Error('请先同步 origin/main 并核对待推区间');
}

export function repository(origin: string, push: string) {
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1];
  if (!repo || origin.includes('\n') || push !== origin) throw Error('请核对 origin 唯一的读写仓库');
  return repo;
}

function currentRepository() {
  return repository(git('remote', 'get-url', '--all', 'origin'), git('remote', 'get-url', '--push', '--all', 'origin'));
}

export function pushArgs(sha: string, tag?: string) {
  if (!/^[a-f0-9]{40}$/.test(sha) || (tag !== undefined && !/^v\d+\.\d+\.\d+$/.test(tag))) throw Error('推送提交或标签无效');
  const refs = tag ? [sha + ':refs/heads/main', sha + ':refs/tags/' + tag] : [sha + ':refs/heads/' + candidateBranch(sha)];
  return ['push', '--atomic', '--no-follow-tags', 'origin', ...refs];
}

function push(repo: string, sha: string, tag?: string) {
  if (currentRepository() !== repo) throw Error('远端已变化');
  execFileSync('git', pushArgs(sha, tag), { stdio: 'inherit', timeout: 120_000 });
}

function preflight(repo: string, sha: string, full: boolean, dispatch: boolean): boolean {
  const branch = candidateBranch(sha);
  const ref = 'refs/heads/' + branch;
  const tip = remote(ref);
  if (!tip && dispatch) push(repo, sha);
  if ((tip || remote(ref)) !== sha) throw Error('缺少匹配的预验分支，请先执行 pnpm quality:preflight --dispatch');
  const api = 'repos/' + repo + '/actions/';
  const latest = () => {
    const runs: Run[] = JSON.parse(gh('api', api + 'workflows/ci.yml/runs?event=workflow_dispatch&head_sha=' + sha + '&per_page=100')).workflow_runs;
    return runs.filter(r => matches(r, repo, sha)).sort((a, b) => b.id - a.id)[0];
  };
  const run = latest();
  if (run && run.status !== 'completed') {
    console.log('等待已有候选 CI', run.id);
    return false;
  }
  if (run?.conclusion === 'success') {
    const pages: { jobs: Job[] }[] = JSON.parse(gh('api', '--paginate', '--slurp', api + 'runs/' + run.id + '/jobs?filter=all&per_page=100'));
    const missing = verifySnapshot(run, pages.flatMap(p => p.jobs), full, latest);
    if (!missing.length) {
      console.log('候选验收已通过', sha, run.id, 'install_full=' + full);
      return true;
    }
    console.error('缺少验收证据', missing);
  }
  if (!dispatch) throw Error('未找到完整成功的候选 CI，请核对运行 ' + (run?.id ?? '并触发预验'));
  console.log(gh('workflow', 'run', 'ci.yml', '--repo', repo, '--ref', branch, '-f', 'install_full=' + full));
  console.log('已触发，结束后执行 pnpm quality:preflight 核验');
  return false;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    publish: { type: 'boolean' }, dispatch: { type: 'boolean' }, risk: { type: 'string' }, require: { type: 'boolean' },
  } });
  if (values.publish && values.dispatch) throw Error('预验和发布必须分步执行');
  if (values.risk && !/^R[123]$/.test(values.risk)) throw Error('风险等级须为 R1/R2/R3');
  const repo = currentRepository();
  const head = git('rev-parse', 'HEAD');
  const base = git('rev-parse', 'origin/main');
  checkClean(head, base);
  const sha = values.publish ? git('rev-parse', 'HEAD^') : head;
  let tag = '';
  if (values.publish) {
    if (!hotfixFor(git('show', '-s', '--format=%B', head))) throw Error('版本提交缺少紧急修复标记');
    tag = versionOnly(git('show', base + ':package.json'), git('show', sha + ':package.json'), git('show', head + ':package.json'),
      git('diff', '--name-only', '--no-renames', sha, head).split('\n'));
    if (sha === base || git('show', '-s', '--format=%P', head) !== sha || git('rev-parse', 'refs/tags/' + tag) !== head
      || remote('refs/tags/' + tag)) throw Error('请核对候选、单一父提交及未发布的本地轻量标签');
  }
  const result = plan(base, values.risk, sha);
  const history = git('log', '--format=%B', base + '..' + sha);
  const changes = git('log', '--format=%x1e%H%x00%B', base + '..' + sha, '--', '.', ':(exclude)*.md').split('\x1e').filter(Boolean);
  for (const change of changes) {
    if (!/^风险等级[：:][ \t]*R[123]\b/m.test(change)) throw Error('代码提交缺少风险等级 ' + change.split('\0')[0]);
  }
  const reviews = reviewEvidence(result.changed.filter(p => /^docs\/reviews\/[^/]+\.md$/.test(p) && git('ls-tree', sha, '--', p)));
  if (result.reasons.includes('交易或权限敏感路径') || result.fullInstall || /^风险等级[：:]\s*R[23]/m.test(history) || ['R2', 'R3'].includes(values.risk ?? '')) {
    const lastCode = changes[0]?.split('\0')[0];
    if (!lastCode || !reviews.some(review => lastCode.startsWith(review.reviewed))) throw Error('独立审查记录需要覆盖最新功能提交 ' + lastCode);
  }
  const required = result.preflight || values.require;
  if (!required) console.log('快线，保留正式主线 CI');
  else console.log(result.reasons.join('、') || '显式要求预验');
  const passed = !required || preflight(repo, sha, result.fullInstall, !!values.dispatch);
  if (!passed && !values.dispatch) process.exitCode = 1;
  if (values.publish && passed) {
    checkClean(head, base);
    if (git('rev-parse', 'refs/tags/' + tag) !== head) throw Error('本地标签已变化');
    push(repo, head, tag);
  }
}
