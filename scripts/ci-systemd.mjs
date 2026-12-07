// Select the real Ubuntu service checks. Only a main push can reuse a manual run of this exact workflow, on this commit
// or on a recent ancestor from which this commit differs by nothing but the version in package.json.
// With --base it prints the commit whose diff decides whether a manual run needs the checks at all.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

const scenarios = ['migration', 'dex-keys', 'components', 'execution', 'port', 'topology', 'downgrade', 'dex-handoff', 'reconcile'];
const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_TOKEN: token } = process.env;
// A hosted Ubuntu pool serves several VM image builds in one matrix, and those builds carry different Ubuntu patch
// revisions of the systemd package (255.4-1ubuntu8.18 next to 8.19), so a fresh run mixes them too. Compare the
// distribution, the architecture and the upstream systemd version each step actually exercised.
const { ImageOS: os, RUNNER_ARCH: arch, SYSTEMD_VERSION: systemd } = process.env;
const upstream = version => version.includes('-') ? version.slice(0, version.lastIndexOf('-')) : version;

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', timeout: 10_000, maxBuffer: 16 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
function manifest(commit) {
  const { version: _, ...rest } = JSON.parse(git('show', `${commit}:package.json`));
  return JSON.stringify(rest);
}
// A release commit only bumps the version, so the manual run of a release usually sits on its parent. Such an ancestor
// has the same sources, lockfile, workflow and scenarios as this commit. History that the checkout lacks ends the walk.
function versionOnlyAncestors() {
  const found = [];
  try {
    const own = manifest(sha);
    for (const commit of git('rev-list', '--first-parent', '--skip=1', '-n', '5', sha).split('\n').filter(Boolean)) {
      const changed = git('diff', '--name-only', '--no-renames', commit, sha).split('\n').filter(Boolean);
      if (!/^[a-f0-9]{40}$/.test(commit) || changed.some(file => file !== 'package.json') || manifest(commit) !== own) break;
      found.push(commit);
    }
  } catch { /* keep the ancestors already proven identical */ }
  return found;
}

async function read(path) {
  const response = await fetch(`${api}/repos/${repo}/${path}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
  return response.json();
}

// A manual run on a branch is judged like the push that will land it: by what the branch changed since it left the
// default branch. No commit is named, so every scenario runs, for a full run, a tag, the default branch itself, a
// branch the default branch already contains, and an answer that cannot be read.
async function manualBase() {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF_TYPE: type, GITHUB_REF_NAME: name, DEFAULT_BRANCH: main, INSTALL_FULL: full } = process.env;
  if (event !== 'workflow_dispatch' || full === 'true' || type !== 'branch' || !main || name === main || !token || !/^[a-f0-9]{40}$/.test(sha)) return '';
  try {
    const base = (await read(`compare/${encodeURIComponent(main)}...${sha}`)).merge_base_commit?.sha;
    return typeof base === 'string' && /^[a-f0-9]{40}$/.test(base) && base !== sha ? base : '';
  } catch (error) { console.error(`无法取得本分支离开 ${main} 的提交，将执行全部场景：${error.message}`); return ''; }
}

async function verifiedRun(commit) {
  const runs = await read(`actions/workflows/ci.yml/runs?event=workflow_dispatch&status=success&head_sha=${commit}&per_page=1`);
  const run = runs.workflow_runs?.[0];
  if (run?.head_sha !== commit || run.path !== '.github/workflows/ci.yml' || run.repository?.full_name !== repo || run.head_repository?.full_name !== repo
    || run.event !== 'workflow_dispatch' || run.status !== 'completed' || run.conclusion !== 'success'
    || !Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) return null;

  const { jobs } = await read(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const passed = new Set(), versions = new Set();
  for (const job of jobs) {
    if (job.run_id !== run.id || job.run_attempt !== run.run_attempt || job.head_sha !== commit
      || job.status !== 'completed' || job.conclusion !== 'success' || !job.labels?.includes('ubuntu-24.04')) continue;
    for (const step of job.steps ?? []) {
      const ran = /^Verify real systemd \(([^/()]+)\/([^/()]+)\/([^/()]+)\)$/.exec(step.name);
      if (!ran || step.status !== 'completed' || step.conclusion !== 'success') continue;
      if (ran[1] !== os || ran[2] !== arch || upstream(ran[3]) !== upstream(systemd)) continue;
      passed.add(job.name); versions.add(ran[3]);
    }
  }
  return scenarios.every(scenario => passed.has(`platform-systemd (${scenario})`)) ? { id: run.id, commit, versions: [...versions].sort() } : null;
}

if (process.argv[2] === '--base') {
  console.log(await manualBase());
} else {
  const affected = process.env.AFFECTED !== 'false';
  let verified = null;
  if (affected && process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main'
    && [os, arch, systemd].every(part => part && /^[\w.:+~-]+$/.test(part)) && token && /^[a-f0-9]{40}$/.test(sha)) {
    try {
      for (const commit of [sha, ...versionOnlyAncestors()]) if ((verified = await verifiedRun(commit))) break;
    } catch (error) { verified = null; console.log(`无法核实既有验收，将重新运行：${error.message}`); }
  }
  const message = verified ? `提交 ${verified.commit.slice(0, 12)} 的 ${scenarios.length} 组真实 systemd 验收已在 ${os}/${arch}、systemd ${verified.versions.join(' 与 ')} 通过${
      verified.commit === sha ? '' : `，本次提交 ${sha.slice(0, 12)} 相对它只改了 package.json 的版本号`}。[候选运行](${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${verified.id})`
    : affected ? '本次运行将在独立 Ubuntu runner 上执行全部真实 systemd 场景。'
    : `本次差异未涉及部署及进程边界${process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' ? '，跳过真实 systemd 验收；勾选 install_full 可强制执行' : ''}。`;
  console.log(message);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `run=${affected && !verified}\nscenarios=${JSON.stringify(scenarios)}\n`);
}
