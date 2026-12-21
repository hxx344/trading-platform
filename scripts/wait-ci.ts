// release.yml waits for ci on the tagged commit. A candidate's manual preflight must not hide a pending or failed main push.
import { releaseNodePins } from './release-node-pins.mjs';
const APPEAR_MS = 180_000;
const LIMIT_MS = 25 * 60_000;
const INTERVAL_MS = 10_000;
const REQUEST_MS = 20_000;
const RETRY_MS = 30_000;

export type Run = {
  id: number; number: number; attempt: number; event: string; branch: string | null;
  status: string; conclusion: string | null; createdAt: number; updatedAt: number;
};
export type Verdict = 'passed' | 'failed' | 'pending' | 'missing';

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: unknown): number {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(time)) throw new Error('运行缺少有效时间');
  return time;
}

// Throws unless the answer is the complete list of runs on this commit: a page that is short of total_count, or a run
// on another commit (the head_sha filter ignored), proves nothing about it.
export function parseRuns(body: unknown, sha: string): Run[] {
  const list = (body as { workflow_runs?: unknown } | null)?.workflow_runs;
  const total = (body as { total_count?: unknown } | null)?.total_count;
  if (!Array.isArray(list) || !Number.isSafeInteger(total)) throw new Error('应答不是运行列表');
  if (list.length !== total) throw new Error(`只读到 ${list.length} / ${total} 个运行`);
  return list.map((item: unknown) => {
    const run = item as Record<string, unknown> | null;
    if (!run || !positive(run.id) || !positive(run.run_number) || !positive(run.run_attempt) || typeof run.event !== 'string'
      || typeof run.status !== 'string' || (typeof run.head_branch !== 'string' && run.head_branch !== null)) throw new Error('运行缺少字段');
    if ((run.event === 'push' || run.event === 'workflow_dispatch') && !run.head_branch) throw new Error('运行缺少来源分支或标签');
    if (run.head_sha !== sha) throw new Error(`运行 ${run.id} 不属于提交 ${sha}`);
    const createdAt = timestamp(run.created_at), updatedAt = timestamp(run.updated_at);
    if (updatedAt < createdAt) throw new Error('运行更新时间早于创建时间');
    return { id: run.id, number: run.run_number, attempt: run.run_attempt, event: run.event, branch: run.head_branch,
      status: run.status, conclusion: typeof run.conclusion === 'string' ? run.conclusion : null, createdAt, updatedAt };
  });
}

function verdict(run?: Run): Verdict {
  if (!run) return 'missing';
  if (run.status !== 'completed') return 'pending';
  return run.conclusion === 'success' ? 'passed' : 'failed';
}

function atLeastAsRecent(run: Run | undefined, seen: Run | undefined): boolean {
  if (!seen) return true;
  if (!run) return false;
  if (run.id !== seen.id) return run.number > seen.number;
  // A rerun keeps its identity and creation time. Never move the cutoff for a manual recheck backwards.
  return run.number === seen.number && run.branch === seen.branch && run.createdAt === seen.createdAt &&
    run.attempt >= seen.attempt && run.updatedAt >= seen.updatedAt;
}

export function githubReads(request: typeof fetch, api: string, repo: string, sha: string, token: string, tag: string, releaseId: string) {
  async function get(path: string) {
    const response = await request(`${api}/repos/${repo}/${path}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }
  return {
    read: async () => parseRuns(await get(`actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`), sha),
    signalJobs: async (run: Run) => {
      const versions = new Map<string, { attempt: number; passed: boolean }>();
      const seenJobs = new Set<number>();
      let total: number | undefined;
      for (let page = 1; ; page++) {
        const body = await get(`actions/runs/${run.id}/jobs?filter=all&per_page=100&page=${page}`) as {
          total_count: number; jobs: Array<{ id: number; name: string; run_id: number; head_sha: string; run_attempt: number;
            status: string; conclusion: string | null; steps?: Array<{ name: string; conclusion: string | null }> }>;
        };
        if (!positive(body?.total_count) || !Array.isArray(body.jobs) || !body.jobs.length ||
            (total !== undefined && body.total_count !== total)) throw new Error('ci 任务清单不完整');
        total = body.total_count;
        for (const job of body.jobs) {
          if (job?.run_id !== run.id || job.head_sha !== sha || !positive(job.run_attempt) || job.run_attempt > run.attempt ||
              typeof job.name !== 'string') throw new Error('ci 任务与提交或重跑次数不匹配');
          if (!positive(job.id) || seenJobs.has(job.id)) throw new Error('ci 任务编号缺失或分页重复');
          seenJobs.add(job.id);
          const version = /^signal-runtime \(([0-9]+\.[0-9]+\.[0-9]+)\)$/.exec(job.name)?.[1];
          if (!version || (versions.get(version)?.attempt ?? 0) > job.run_attempt) continue;
          const passed = job.status === 'completed' && job.conclusion === 'success' &&
            ['Forced GC guards', 'Mixed signal load', 'Upload runtime report'].every(name =>
              job.steps?.some(step => step.name === name && step.conclusion === 'success'));
          versions.set(version, { attempt: job.run_attempt, passed });
        }
        if (seenJobs.size === total) break;
        if (body.jobs.length !== 100 || seenJobs.size > total) throw new Error('ci 任务分页不完整');
      }
      return new Map([...versions].map(([version, result]) => [version, result.passed]));
    },
    releaseCreatedAt: async () => {
      if (!/^\d+$/.test(releaseId) || !tag) throw new Error('无法识别本次标签发布运行');
      const run = await get(`actions/runs/${releaseId}`) as Record<string, unknown> | null;
      if (!run || !positive(run.id) || String(run.id) !== releaseId || run.event !== 'push' || run.head_branch !== tag || run.head_sha !== sha) {
        throw new Error('发布运行与标签提交不匹配');
      }
      return timestamp(run.created_at);
    },
  };
}

export type WaitOptions = {
  read: () => Promise<Run[]>;
  signalJobs: (run: Run) => Promise<Map<string, boolean>>;
  releasePins: () => Promise<string[]>;
  tag: string;
  releaseCreatedAt: () => Promise<number>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  wallNow?: () => number;
  log: (line: string) => void;
  // How long to wait for a run to show up at all; the tag usually arrives together with the push that starts ci.
  appearMs?: number;
  // How long to wait in total once a run has been seen queued or running.
  limitMs?: number;
  intervalMs?: number;
  // Registration only. Once an attempt starts, the original total limit still applies.
  retryMs?: number;
};

export async function waitForCi(options: WaitOptions): Promise<{ ok: boolean; reason: Verdict | 'unreadable'; runs: Run[] }> {
  const { read, sleep, now, wallNow = Date.now, log, appearMs = APPEAR_MS, limitMs = LIMIT_MS, intervalMs = INTERVAL_MS } = options;
  const started = now();
  let seen = false;
  let seenMain: Run | undefined;
  let seenManual: Run | undefined;
  let releaseTime: number | undefined;
  let retryUntil: number | undefined;
  for (;;) {
    let runs: Run[] = [];
    let state: Verdict | 'unreadable';
    let replacement: Run | undefined;
    try {
      runs = await read();
      // run_number orders distinct invocations of this workflow; a rerun keeps its number and increments run_attempt.
      const ordered = runs.toSorted((a, b) => b.number - a.number || b.attempt - a.attempt);
      const main = ordered.find(run => run.event === 'push' && run.branch === 'main');
      const manual = ordered.find(run => run.event === 'workflow_dispatch' && (main !== undefined || run.branch === options.tag));
      if (!atLeastAsRecent(main, seenMain)) throw new Error('先前已见的主线运行或重跑缺失');
      if (seenMain?.status === 'completed' && seenMain.conclusion === 'failure' &&
          main?.id === seenMain.id && main.attempt === seenMain.attempt &&
          (main.status !== 'completed' || main.conclusion !== 'failure')) {
        throw new Error('已失败的主线尝试返回了矛盾结果');
      }
      seenMain = main;
      state = verdict(main);
      if (atLeastAsRecent(manual, seenManual)) seenManual = manual;
      else if (state === 'missing' || state === 'failed') throw new Error('先前已见的手动运行或重跑缺失');
      if (main) {
        // Compare creation with the end of the main attempt. Rerunning an old manual preflight keeps its creation time.
        if (state === 'failed' && manual && manual.createdAt > main.updatedAt) { state = verdict(manual); replacement = manual; }
        // ci-retry.yml reruns only the first failure. Do not fail release in the gap before GitHub registers it.
        if (!replacement && state === 'failed' && main.attempt === 1 && main.conclusion === 'failure') {
          retryUntil ??= Math.min(now() + (options.retryMs ?? RETRY_MS), started + limitMs);
          seen = true;
        } else {
          retryUntil = undefined;
        }
      } else if (manual) {
        if (releaseTime === undefined) {
          releaseTime = await options.releaseCreatedAt();
          continue; // Get the current ci state after reading the immutable tag-push time.
        }
        const registrationWindowOver = wallNow() - releaseTime >= appearMs || now() - started >= appearMs;
        // A later branch tip cannot rule out a delayed push run. Only an explicit recheck on this tag can stand alone.
        if (registrationWindowOver && manual.createdAt > releaseTime) { state = verdict(manual); replacement = manual; }
      }
      if (state === 'passed' && replacement) {
        let pins: string[];
        try { pins = await options.releasePins(); }
        catch (error) { log(`无法核实正式发布的固定 Node 版本：${(error as Error).message}`); return { ok: false, reason: 'unreadable', runs }; }
        const [required, checked] = await Promise.all([main ? options.signalJobs(main) : new Map<string, boolean>(), options.signalJobs(replacement)]);
        const versions = new Set([...pins, ...required.keys()]);
        if (!versions.size || [...checked.values()].some(passed => !passed) || [...versions].some(version => !checked.get(version))) {
          log(`手动补验的 Node 版本或运行报告不完整，需要 ${[...versions].join('、')}，实际通过 ${[...checked].filter(([, passed]) => passed).map(([v]) => v).join('、') || '无'}`);
          state = 'failed';
        }
      }
    } catch (error) {
      state = 'unreadable';
      log(`读取 ci 运行失败：${(error as Error).message}`);
    }
    if (state === 'passed') {
      if (now() - started >= limitMs) return { ok: false, reason: 'pending', runs };
      return { ok: true, reason: state, runs };
    }
    if (retryUntil !== undefined) {
      const remaining = retryUntil - now();
      if (remaining <= 0) return { ok: false, reason: state, runs };
      log(`主线 ci ${seenMain?.id} 首次失败，等待自动重跑登记`);
      await sleep(Math.min(intervalMs, remaining));
      continue;
    }
    if (state === 'failed') return { ok: false, reason: state, runs };
    if (state === 'pending') seen = true;
    if (now() - started >= (seen ? limitMs : appearMs)) return { ok: false, reason: state, runs };
    if (state === 'pending') log(`ci 运行中：${runs.filter(run => run.status !== 'completed').map(run => `${run.id} ${run.status}`).join('，')}`);
    else if (state === 'missing') log('还没有该提交的 ci 运行');
    await sleep(intervalMs);
  }
}

if (import.meta.main) {
  const repo = process.env.GITHUB_REPOSITORY ?? '';
  const sha = process.env.GITHUB_SHA ?? '';
  const token = process.env.GITHUB_TOKEN ?? '';
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const ref = process.env.GITHUB_REF_NAME || sha;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(sha) || !token) {
    process.stderr.write('需要 GITHUB_REPOSITORY（owner/name）、GITHUB_SHA（40 位）与 GITHUB_TOKEN\n');
    process.exit(2);
  }
  const result = await waitForCi({ ...githubReads(fetch, api, repo, sha, token, ref, process.env.GITHUB_RUN_ID ?? ''), tag: ref, releasePins: () => releaseNodePins(sha, { api, repo, token }),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: () => performance.now(), log: line => process.stdout.write(`${line}\n`) });
  const list = result.runs.map(run => `${run.id}/${run.attempt} ${run.event} ${run.branch} ${run.status} ${run.conclusion ?? '-'}`).join('；') || '无';
  const retry = '之后重跑本次发布运行里失败的任务。';
  const messages = {
    passed: `提交 ${sha} 的 ci 已通过（${list}）`,
    failed: `提交 ${sha} 的 ci 没有通过（${list}）。可重跑主线 ci 或运行 gh workflow run ci.yml --ref ${ref}，等它通过，${retry}`,
    pending: `等到时限 ci 仍未结束（${list}）。等它通过，${retry}`,
    missing: `没有找到可用于提交 ${sha} 的 ci 运行（${list}）。可运行 gh workflow run ci.yml --ref ${ref} 并等它通过，${retry}`,
    unreadable: `读不到提交 ${sha} 的 ci 运行，不能确认已通过。${retry}`,
  };
  (result.ok ? process.stdout : process.stderr).write(`${messages[result.reason]}\n`);
  process.exit(result.ok ? 0 : 1);
}
