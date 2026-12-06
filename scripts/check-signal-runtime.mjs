// Node upgrade acceptance. Only loopback HTTP and in-memory signals are used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { getEventListeners } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { anySignal } from '../src/any-signal.mjs';
import { DEFAULT_LEG_BUDGETS } from '../src/legs/executor.ts';

const reportFile = process.argv[2];
assert.ok(global.gc && reportFile, 'Use node --expose-gc scripts/check-signal-runtime.mjs <report.json>');
const roundMs = 30_000, warmup = 2, measured = 6, batchSize = 4, combinations = 256;
const leaseMs = DEFAULT_LEG_BUDGETS.leaseTtlMs, renewMs = Math.floor(leaseMs / 3);
const stop = new AbortController();
const report = {
  sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sourceHashes: Object.fromEntries(['scripts/check-signal-runtime.mjs', 'src/any-signal.mjs', 'src/legs/executor.ts']
    .map(file => [file, createHash('sha256').update(readFileSync(file)).digest('hex')])),
  node: process.version, undici: process.versions.undici, arch: process.arch, platform: process.platform,
  load: { roundMs, warmup, measured, batchSize, cancellationsPerBatch: 1, combinations, leaseMs, renewMs },
  completed: 0, aborted: 0, batches: 0, heapBytes: [],
};
const loop = monitorEventLoopDelay({ resolution: 10 });
let lastRenewal = performance.now(), maxRenewalGap = 0, renewals = 0;
const recordGap = () => { maxRenewalGap = Math.max(maxRenewalGap, performance.now() - lastRenewal); };
const heartbeat = setInterval(() => { recordGap(); lastRenewal = performance.now(); renewals++; }, renewMs);
const server = createServer((req, res) => {
  if (req.url === '/complete') { res.end('ok'); return; }
  res.write('started');
  // A lost cancellation finishes with a failed assertion, even if the signal under test fails entirely.
  const timer = setTimeout(() => res.end('late'), 2_000);
  res.once('close', () => clearTimeout(timer));
});

try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  loop.enable();
  async function read(cancel) {
    const request = new AbortController();
    const signal = anySignal([stop.signal, request.signal]);
    const res = await fetch(base + (cancel ? '/cancel' : '/complete'), { signal });
    if (cancel) {
      request.abort();
      await assert.rejects(res.text(), { name: 'AbortError' });
      report.aborted++;
    } else {
      assert.equal(await res.text(), 'ok');
      report.completed++;
    }
  }
  for (let round = 0; round < warmup + measured; round++) {
    const until = performance.now() + roundMs;
    do {
      await Promise.all(Array.from({ length: batchSize }, (_, i) => read(i === 0)));
      // Successful short operations detach their consumer, keeping the service stop signal alive across rounds.
      for (let i = 0; i < combinations; i++) {
        const signal = anySignal([stop.signal, new AbortController().signal]);
        const listener = () => {};
        signal.addEventListener('abort', listener);
        signal.removeEventListener('abort', listener);
      }
      report.batches++;
      await sleep(25);
    } while (performance.now() < until);
    for (let pass = 0; pass < 3; pass++) { global.gc(); await sleep(20); }
    report.heapBytes.push(process.memoryUsage().heapUsed);
  }
  const heap = report.heapBytes.slice(warmup), center = (heap.length - 1) / 2;
  const slope = heap.reduce((sum, value, i) => sum + (i - center) * value, 0)
    / heap.reduce((sum, _, i) => sum + (i - center) ** 2, 0);
  const mean = values => values.reduce((a, b) => a + b, 0) / values.length;
  const growth = mean(heap.slice(-2)) - mean(heap.slice(0, 2));
  const noise = Math.abs(report.heapBytes[1] - report.heapBytes[0]);
  const tolerance = Math.min(8 * 2 ** 20, Math.max(2 * 2 ** 20, 3 * noise));
  recordGap();
  Object.assign(report, {
    heapBaselineBytes: heap[0], growthBytes: growth, slopeBytesPerRound: slope, toleranceBytes: tolerance,
    loopP99Ms: loop.percentile(99) / 1e6, loopMaxMs: loop.max / 1e6,
    renewals, maxRenewalGapMs: maxRenewalGap, minRenewalMarginMs: leaseMs - maxRenewalGap,
  });
  assert.equal(report.completed, report.batches * (batchSize - 1));
  assert.equal(report.aborted, report.batches);
  assert.equal(getEventListeners(stop.signal, 'abort').length, 1);
  assert.ok(growth <= tolerance || slope * (heap.length - 1) <= tolerance, '持续的 GC 后堆增长超过预热噪声预算');
  assert.ok(renewals > 0 && maxRenewalGap < leaseMs, '续期已超过运行时的租约预算');
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  clearInterval(heartbeat);
  loop.disable();
  stop.abort();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  const json = JSON.stringify(report, null, 2) + '\n';
  writeFileSync(reportFile, json);
  process.stdout.write(json);
}
