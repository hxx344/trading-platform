// Runs web/browser/*.test.mjs longest-first with stable concurrency=2 and optional BROWSER_SHARD=i/n deterministic partitioning.
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';
import { timingReporterForRoot } from './test-timing-reporter.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const staticDurationsFile = fileURLToPath(new URL('test-durations.json', import.meta.url));
const defaultConcurrency = 2;

// Fallback weights when browser test files are not yet recorded in test-durations.json or live CI snapshot.
const DEFAULT_WEIGHTS = {
  'web/browser/monitor-loading.test.mjs': 31_000,
  'web/browser/loading.test.mjs': 23_500,
  'web/browser/asset.test.mjs': 17_500,
  'web/browser/m50.test.mjs': 11_500,
  'web/browser/hynix.test.mjs': 8_500,
  'web/browser/monitor.test.mjs': 7_000,
  'web/browser/mev.test.mjs': 6_000,
};

function readMap(path) {
  if (!path || !existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function browserWeight(file, durations) {
  const ms = durations[file];
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return ms;
  return DEFAULT_WEIGHTS[file] ?? 4_000;
}

export function orderBrowserFiles(files, durations = {}) {
  return [...files].sort((a, b) => browserWeight(b, durations) - browserWeight(a, durations) || (a < b ? -1 : a > b ? 1 : 0));
}

export function shardBrowserFiles(files, durations, index, total, concurrency = defaultConcurrency) {
  const ordered = orderBrowserFiles(files, durations);
  // Simulate the actual worker slots. Interleave shards so the first N longest files start
  // on different runners, then assign each file to the worker that will be free first.
  const load = new Array(total * concurrency).fill(0);
  const picked = [];
  for (const file of ordered) {
    let target = 0;
    for (let i = 1; i < load.length; i++) if (load[i] < load[target]) target = i;
    load[target] += Math.max(1, browserWeight(file, durations));
    if (target % total === index - 1) picked.push(file);
  }
  return picked;
}

// Node 24's CLI sorts the glob result even for explicit paths. run({ files }) preserves
// the planned order, with the same per-file process isolation and spec/timing reports.
async function runOrdered(files, concurrency, env, signal) {
  const timingsOut = env.TEST_TIMINGS_OUT;
  const summaries = [];
  let success = false;
  const results = run({
    files, cwd: root, concurrency, timeout: 90_000, isolation: 'process', env, signal,
    setup(reporter) {
      reporter.on('test:summary', data => {
        if (data.file === undefined) success = data.success;
        else if (timingsOut) summaries.push({ type: 'test:summary', data });
      });
    },
  });
  for await (const line of results.compose(spec)) process.stdout.write(line);
  if (timingsOut) {
    mkdirSync(dirname(timingsOut), { recursive: true });
    for await (const json of timingReporterForRoot(summaries, root)) writeFileSync(timingsOut, json);
  }
  return success && !signal.aborted ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const discovered = [...new Set(globSync('web/browser/*.test.mjs', { cwd: root }).map(f => f.split(sep).join('/')))].sort();
  const durations = { ...readMap(staticDurationsFile), ...readMap(process.env.TEST_DURATIONS_FILE) };
  const rawConcurrency = Number(process.env.TP_BROWSER_CONCURRENCY ?? defaultConcurrency);
  const concurrency = Number.isInteger(rawConcurrency) && rawConcurrency >= 1 && rawConcurrency <= 4 ? rawConcurrency : defaultConcurrency;
  let selected = orderBrowserFiles(discovered, durations);
  const shard = process.env.BROWSER_SHARD;
  if (shard) {
    const match = /^(\d+)\/(\d+)$/.exec(shard);
    const index = Number(match?.[1]), total = Number(match?.[2]);
    if (!match || index < 1 || index > total) {
      process.stderr.write(`BROWSER_SHARD 须形如 1/2，收到 ${shard}\n`);
      process.exit(2);
    }
    selected = shardBrowserFiles(discovered, durations, index, total, concurrency);
    process.stderr.write(`浏览器分片 ${shard}：${selected.length} / ${discovered.length} 个文件（${selected.join(', ')}）\n`);
    if (!selected.length) process.exit(0);
  }
  const extra = process.argv.slice(2);
  const env = { ...process.env };
  let browserServer;
  let child;
  const controller = new AbortController();
  const forward = signal => {
    controller.abort();
    try { child?.kill(signal); } catch { /* exited */ }
  };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  let exitCode = 1;
  try {
    if (!env.TP_BROWSER_WS_ENDPOINT && !controller.signal.aborted) {
      const { chromium } = await import('playwright-core');
      browserServer = await chromium.launchServer({
        ...(env.CHROME_PATH ? { executablePath: env.CHROME_PATH } : { channel: 'chrome' }),
        handleSIGINT: false,
        handleSIGTERM: false,
      });
      env.TP_BROWSER_WS_ENDPOINT = browserServer.wsEndpoint();
    }
    if (!controller.signal.aborted && !extra.length) {
      exitCode = await runOrdered(selected, concurrency, env, controller.signal);
    } else if (!controller.signal.aborted) {
      // Keep arbitrary local CLI options such as --watch or --test-name-pattern intact.
      const args = ['--test', `--test-concurrency=${concurrency}`, '--test-timeout=90000'];
      const result = await new Promise(resolve => {
        child = spawn(process.execPath, [...args, ...extra, ...selected], { cwd: root, env, stdio: 'inherit' });
        child.once('error', error => resolve({ status: null, signal: null, error }));
        child.once('close', (status, signal) => resolve({ status, signal, error: undefined }));
      });
      if (result.status === null) process.stderr.write(`browser tests 未正常结束：${result.error?.message ?? `信号 ${result.signal}`}\n`);
      exitCode = result.status ?? 1;
    }
  } finally {
    process.off('SIGINT', forward);
    process.off('SIGTERM', forward);
    await browserServer?.close().catch(() => {});
  }
  process.exitCode = exitCode;
}
