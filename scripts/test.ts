// Runs the test suite: `pnpm test` runs every file, extra arguments go to `node --test` (before the files).
// With TEST_SHARD=i/n only shard i of n runs. Files are dealt longest first, each to the shard with the least time so
// far, by scripts/test-durations.json overlaid with optional TEST_DURATIONS_FILE (live CI cache); a file not listed
// counts as the median. When TEST_TIMINGS_OUT is set, passed per-file durations are written there for live rebalancing.
// The n shards together run every file exactly once whatever the durations say; stale durations only unbalance them.
// `node scripts/test.ts --measure` runs each file on its own, three at a time, and rewrites the durations file; a file
// that fails keeps its old duration and the command exits 1. The ci workflow's manual run does this on a CI runner.
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const durationsFile = fileURLToPath(new URL('test-durations.json', import.meta.url));
const orderedRunner = fileURLToPath(new URL('test-ordered.mjs', import.meta.url));
export const UNIT_PATTERNS = ['test/*.test.ts', 'web/test/*.test.ts', 'web/test/*.test.mjs', 'test/perpetual/*.test.mjs', 'web/test/perpetual/*.test.mjs'] as const;
export const NEUTRAL_ARB_STRATEGY_TESTS = [
  'test/varlighter-rwa-isolated.test.ts',
  'test/funding-arb-strategies.test.ts',
  'test/funding-arb-multi-leg-solver.test.ts',
  'test/funding-arb-multi-leg-http.test.ts',
  'test/native-spread-dex-funding-alo.test.ts',
  'test/varlighter-m2-alo-shield.test.ts',
  'test/varlighter-lighter-shards-double-maker.test.ts',
  'test/asset-hyperlend-spot-shield.test.ts',
  'test/analytics-external-arb-calibration.test.ts',
] as const;
const discovered = UNIT_PATTERNS.flatMap(pattern => globSync(pattern, { cwd: root }));
const files = [...new Set(discovered.map(file => file.split(sep).join('/')))].sort();
if (existsSync(join(root, 'package.json'))) {
  for (const requiredTest of NEUTRAL_ARB_STRATEGY_TESTS) {
    if (!files.includes(requiredTest)) {
      throw new Error(`scripts/test.ts 未发现策略必测套件：${requiredTest}`);
    }
  }
}
const executorModulesTest = 'test/executor-modules.test.ts';

const stdoutGuardUrl = pathToFileURL(fileURLToPath(new URL('test-stdout-guard.mjs', import.meta.url))).href;

export function testArgs(testFiles: readonly string[], extra: readonly string[] = [], timingsOut?: string, concurrency?: number): string[] {
  // Keeps plain text off each test file's result pipe (test-stdout-guard.mjs, nodejs/node#64061).
  const guard = `--import=${stdoutGuardUrl}`;
  // CLI globs sort even explicit paths. Pass the actual CI queue to run({ files }) unchanged.
  if (!extra.length && timingsOut) return [guard, orderedRunner, timingsOut, String(concurrency ?? 0), ...testFiles];
  const args = [guard, '--test', '--test-reporter=dot'];
  if (concurrency && !extra.some(arg => arg.startsWith('--test-concurrency'))) {
    args.push(`--test-concurrency=${concurrency}`);
  }
  // Run this file alone without Node 24.15's result pipe, which can fail when service logs share its stdout.
  // It still has its own OS process. See https://github.com/nodejs/node/issues/64061.
  if (!extra.length && testFiles.length === 1 && testFiles[0] === executorModulesTest) args.push('--test-isolation=none');
  return [...args, ...extra, ...testFiles];
}

function parseConcurrency(raw = process.env.TP_TEST_CONCURRENCY): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : undefined;
}

function makeWeight(all: readonly string[], durations: Record<string, number>): (file: string) => number {
  const known = all.map(file => durations[file]).filter((ms): ms is number => typeof ms === 'number' && Number.isFinite(ms) && ms >= 0).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1;
  return (file: string) => { const ms = durations[file]; return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : fallback; };
}

export function orderUnitFiles(all: readonly string[], durations: Record<string, number>): string[] {
  const weight = makeWeight(all, durations);
  return [...all].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
}

export function shardFiles(all: readonly string[], durations: Record<string, number>, index: number, total: number): string[] {
  const weight = makeWeight(all, durations);
  // CPU benchmarks compete for cores, unlike tests that mostly wait for I/O.
  // Balance their load first, then fill the same buckets with the rest.
  const benchmark = (file: string) => /-(?:bench(?:mark)?|100x)\.test\./.test(file);
  const longestFirst = (a: string, b: string) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0);
  const ordered = [...all].sort(longestFirst);
  const order = [...ordered.filter(benchmark), ...ordered.filter(file => !benchmark(file))];
  const load = new Array<number>(total).fill(0);
  const picked: string[] = [];
  for (const file of order) {
    let target = 0;
    for (let i = 1; i < total; i++) if (load[i] < load[target]) target = i;
    load[target] += Math.max(1, weight(file));
    if (target === index - 1) picked.push(file);
  }
  // Use the whole suite's median for missing files even after partitioning.
  return picked.sort(longestFirst);
}

function parseDurationMap(filePath: string, quietMissing = false): Record<string, number> {
  if (quietMissing && !existsSync(filePath)) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(filePath, 'utf8')); } catch (error) { process.stderr.write(`读不到 ${filePath}（${(error as Error).message}），按空表处理\n`); return {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    process.stderr.write(`${filePath} 不是对象，按空表处理\n`);
    return {};
  }
  const clean: Record<string, number> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) clean[k] = v;
  }
  return clean;
}

export function mergeDurations(base: Record<string, number>, overlay: Record<string, number>): Record<string, number> {
  const merged = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) merged[k] = v;
  }
  return merged;
}

export function readDurations(overridePath = process.env.TEST_DURATIONS_FILE): Record<string, number> {
  const base = parseDurationMap(durationsFile);
  if (!overridePath) return base;
  const overlay = parseDurationMap(overridePath, true);
  return Object.keys(overlay).length ? mergeDurations(base, overlay) : base;
}

async function measure(): Promise<void> {
  const previous = readDurations();
  const result: Record<string, number> = {};
  let failed = 0;
  const queue = [...files];
  const worker = async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const started = performance.now();
      const code = await new Promise<number | null>(resolve => spawn(process.execPath, testArgs([file]), { cwd: root, stdio: 'ignore' }).on('close', resolve).on('error', () => resolve(null)));
      const ms = Math.round(performance.now() - started);
      if (code === 0) result[file] = ms;
      else { failed++; if (typeof previous[file] === 'number') result[file] = previous[file]; }
      process.stderr.write(`${ms} ms ${code === 0 ? '' : '（失败，保留原值）'}${file}\n`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  writeFileSync(durationsFile, JSON.stringify(Object.fromEntries(Object.entries(result).sort(([a], [b]) => (a < b ? -1 : 1))), null, 2) + '\n');
  if (failed) { process.stderr.write(`${failed} 个文件失败\n`); process.exitCode = 1; }
}

if (import.meta.main) {
  if (process.argv[2] === '--measure') {
    await measure();
  } else {
    const durations = readDurations();
    let selected = orderUnitFiles(files, durations);
    const shard = process.env.TEST_SHARD;
    if (shard) {
      const match = /^(\d+)\/(\d+)$/.exec(shard);
      const index = Number(match?.[1]), total = Number(match?.[2]);
      if (!match || index < 1 || index > total) { process.stderr.write(`TEST_SHARD 须形如 1/8，收到 ${shard}\n`); process.exit(2); }
      selected = shardFiles(files, durations, index, total);
      process.stderr.write(`分片 ${shard}：${selected.length} / ${files.length} 个文件\n`);
      // node --test with no files would fall back to its own default patterns.
      if (!selected.length) process.exit(0);
    }
    const extra = process.argv.slice(2);
    const timingsOut = !extra.length ? process.env.TEST_TIMINGS_OUT : undefined;
    const configuredConcurrency = parseConcurrency();
    // Explicit runner options such as --watch and --test-shard apply to the whole selection.
    const mainGroup = extra.length ? selected : selected.filter(file => file !== executorModulesTest);
    const hasIsolatedExecutor = !extra.length && selected.includes(executorModulesTest);
    let exitCode = 0;
    const collected: Record<string, number> = {};
    const tempDir = timingsOut ? mkdtempSync(join(tmpdir(), 'tp-test-timings-')) : undefined;
    const activeChildren = new Set<ReturnType<typeof spawn>>();
    let aborted = false;
    const forward = (signal: NodeJS.Signals) => {
      aborted = true;
      for (const child of activeChildren) { try { child.kill(signal); } catch { /* exited */ } }
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);
    const runChild = (args: string[], buffered: boolean) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error; elapsed: number; stdout: Buffer[]; stderr: Buffer[] }>(resolve => {
      const started = performance.now();
      const stdout: Buffer[] = [], stderr: Buffer[] = [];
      const child = spawn(process.execPath, args, { cwd: root, stdio: buffered ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
      activeChildren.add(child);
      if (buffered) {
        child.stdout?.on('data', chunk => stdout.push(Buffer.from(chunk)));
        child.stderr?.on('data', chunk => stderr.push(Buffer.from(chunk)));
      }
      let settled = false;
      const done = (result: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => {
        if (settled) return;
        settled = true;
        activeChildren.delete(child);
        resolve({ ...result, elapsed: Math.max(1, Math.round(performance.now() - started)), stdout, stderr });
      };
      child.once('error', error => done({ code: null, signal: null, error }));
      child.once('close', (code, signal) => done({ code, signal }));
    });
    try {
      if (hasIsolatedExecutor && mainGroup.length && configuredConcurrency !== 1) {
        const groupTimings = tempDir ? join(tempDir, 'group-0.json') : undefined;
        const mainConcurrency = configuredConcurrency ? Math.max(1, configuredConcurrency - 1) : undefined;
        const [mainRes, execRes] = await Promise.all([
          runChild(testArgs(mainGroup, extra, groupTimings, mainConcurrency), false),
          runChild(testArgs([executorModulesTest]), true),
        ]);
        if (execRes.stdout.length) process.stdout.write(Buffer.concat(execRes.stdout));
        if (execRes.stderr.length) process.stderr.write(Buffer.concat(execRes.stderr));
        for (const res of [mainRes, execRes]) {
          if (res.code === null) process.stderr.write(`node --test 未正常结束：${res.error?.message ?? `信号 ${res.signal}`}\n`);
          exitCode ||= res.code ?? 1;
        }
        if (execRes.code === 0 && timingsOut) collected[executorModulesTest] = execRes.elapsed;
        if (groupTimings && existsSync(groupTimings)) Object.assign(collected, parseDurationMap(groupTimings, true));
      } else {
        const groups = [mainGroup, ...(hasIsolatedExecutor ? [[executorModulesTest]] : [])];
        for (const [idx, group] of groups.entries()) {
          if (!group.length || aborted) continue;
          const isIsolatedExecutor = !extra.length && group.length === 1 && group[0] === executorModulesTest;
          const groupTimings = tempDir && !isIsolatedExecutor ? join(tempDir, `group-${idx}.json`) : undefined;
          const res = await runChild(testArgs(group, extra, groupTimings, isIsolatedExecutor ? undefined : configuredConcurrency), false);
          if (res.code === null) process.stderr.write(`node --test 未正常结束：${res.error?.message ?? `信号 ${res.signal}`}\n`);
          exitCode ||= res.code ?? 1;
          if (isIsolatedExecutor && res.code === 0 && timingsOut) {
            collected[executorModulesTest] = res.elapsed;
          } else if (groupTimings && existsSync(groupTimings)) {
            Object.assign(collected, parseDurationMap(groupTimings, true));
          }
        }
      }
      if (timingsOut && Object.keys(collected).length) {
        mkdirSync(dirname(timingsOut), { recursive: true });
        const sorted = Object.fromEntries(Object.entries(collected).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
        writeFileSync(timingsOut, JSON.stringify(sorted, null, 2) + '\n');
      }
    } finally {
      process.off('SIGINT', forward);
      process.off('SIGTERM', forward);
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    }
    process.exitCode = exitCode;
  }
}
