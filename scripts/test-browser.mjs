// Runs web/browser/*.test.mjs longest-first so heavy suites start immediately, keeping total wall time minimal in 1 CI slot.
import { existsSync, globSync, mkdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const staticDurationsFile = fileURLToPath(new URL('test-durations.json', import.meta.url));
const timingReporterUrl = pathToFileURL(fileURLToPath(new URL('test-timing-reporter.mjs', import.meta.url))).href;

// Fallback weights when browser test files are not yet recorded in test-durations.json or live CI cache.
const DEFAULT_WEIGHTS = {
  'web/browser/monitor-loading.test.mjs': 32_000,
  'web/browser/loading.test.mjs': 21_000,
  'web/browser/asset.test.mjs': 17_500,
  'web/browser/m50.test.mjs': 11_500,
  'web/browser/hynix.test.mjs': 8_500,
  'web/browser/monitor.test.mjs': 7_000,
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

export function orderBrowserFiles(files, durations = {}) {
  const weight = file => {
    const ms = durations[file];
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return ms;
    return DEFAULT_WEIGHTS[file] ?? 4_000;
  };
  return [...files].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const discovered = globSync('web/browser/*.test.mjs', { cwd: root }).map(f => f.split(sep).join('/'));
  const durations = { ...readMap(staticDurationsFile), ...readMap(process.env.TEST_DURATIONS_FILE) };
  const ordered = orderBrowserFiles([...new Set(discovered)], durations);
  const rawConcurrency = Number(process.env.TP_BROWSER_CONCURRENCY ?? '3');
  const concurrency = Number.isInteger(rawConcurrency) && rawConcurrency >= 1 && rawConcurrency <= 8 ? rawConcurrency : 3;
  const extra = process.argv.slice(2);
  const timingsOut = !extra.length ? process.env.TEST_TIMINGS_OUT : undefined;
  const args = ['--test', `--test-concurrency=${concurrency}`, '--test-timeout=90000'];
  if (timingsOut) {
    mkdirSync(dirname(timingsOut), { recursive: true });
    args.push('--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${timingReporterUrl}`, `--test-reporter-destination=${timingsOut}`);
  }
  const run = spawnSync(process.execPath, [...args, ...extra, ...ordered], { cwd: root, stdio: 'inherit' });
  if (run.status === null) process.stderr.write(`browser tests 未正常结束：${run.error?.message ?? `信号 ${run.signal}`}\n`);
  process.exit(run.status ?? 1);
}
