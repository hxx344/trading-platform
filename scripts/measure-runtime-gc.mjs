// Windows/CI offline A/B. Run this same script with the target checkout as the working directory.
// No services, timers, exchange requests, credentials or persisted caches.
import { spawnSync } from 'node:child_process';
import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const size = 5000, reads = 1500, now = Date.UTC(2026, 11, 23), hour = 3_600_000;
const load = file => import(pathToFileURL(resolve('src/vendor', file)).href);
async function batch() {
  const { createPerpetualScannerDataService } = await load('perpetual-scanner-data-service.mjs');
  const { createPerpetualMarketMetricsService } = await load('perpetual-market-metrics-service.mjs');
  const { createPerpetualFundingHistoryService } = await load('perpetual-funding-history-service.mjs');
  const quoteIndex = new Map(), catalog = new Map(), pairs = [];
  for (let i = 0; i < size / 2; i++) {
    const base = 'X' + i, symbol = base + 'USDT';
    for (const exchange of ['binance', 'bybit']) {
      const key = exchange + ':' + symbol;
      const contract = { exchange, symbol, base, id: key, quoteCurrency: 'USDT', comparable: true };
      catalog.set(key, contract);
      quoteIndex.set(key, { ...contract, mark: i + 1, markAt: now });
    }
    pairs.push({ base, longKey: 'binance:' + symbol, shortKey: 'bybit:' + symbol });
  }
  const source = { quoteIndex, getSnapshot: () => ({ quotes: [...quoteIndex.values()] }),
    getMarket: (exchange, symbol) => catalog.get(exchange + ':' + symbol), clock: () => now,
    reader: () => { throw Error('unexpected network'); } };
  const service = createPerpetualScannerDataService({ ...source,
    marketMetrics: createPerpetualMarketMetricsService(source), fundingHistory: createPerpetualFundingHistoryService(source) });
  const jobs = Array.from({ length: 10 }, (_, i) => ({ pairs: pairs.slice(i * 10, i * 10 + 10), metrics: true, historyHours: [24, 168] }));
  return i => service.read(jobs[i % jobs.length]);
}

async function settlement() {
  const { fundingWindowTotal } = await load('perpetual-funding-history.ts');
  const contracts = Array.from({ length: 200 }, (_, i) => {
    const interval = [1, 4, 8][i % 3] * hour;
    const records = Array.from({ length: 32 * 24 * hour / interval + 1 }, (_, j) =>
      ({ time: now - 32 * 24 * hour + j * interval, rate: ((i + j) % 10) / 10000 }));
    if (i % 20 === 0) records.splice(10, 1);
    return { status: 'ready', exchange: 'binance', coverage: { from: now - 32 * 24 * hour, to: now },
      records, schedule: { interval, anchor: now }, error: '' };
  });
  return i => {
    const leg = contracts[i % contracts.length];
    return fundingWindowTotal(leg, leg, 720, now);
  };
}

if (process.argv[2] === 'soak') {
  assert.ok(global.gc, 'node --expose-gc scripts/measure-runtime-gc.mjs soak');
  const scan = await batch(), settle = await settlement();
  for (let round = 0; round < 10; round++) {
    for (let i = 0; i < 250; i++) scan(i);
    for (let i = 0; i < 10000; i++) settle(i);
    await new Promise(resolve => setImmediate(resolve));
    global.gc();
    const { heapUsed, rss, external } = process.memoryUsage();
    console.log(JSON.stringify({ round, heapUsed, rss, external }));
  }
} else if (process.argv[2] === 'child') {
  const scan = process.argv[3] === 'scan', run = await (scan ? batch() : settlement());
  const total = scan ? reads : 120000;
  const digest = createHash('sha256');
  for (let i = 0; i < (scan ? 30 : 2000); i++) digest.update(JSON.stringify(run(i)));
  const hash = digest.digest('hex');
  global.gc();
  writeSync(1, 'BEGIN\n');
  const start = process.memoryUsage(), cpu = process.cpuUsage(), t = performance.now();
  let check = 0;
  for (let i = 0; i < total; i++) {
    const result = run(i);
    check += scan ? Object.keys(result.history).length : result.longCount;
  }
  const elapsedMs = performance.now() - t, cost = process.cpuUsage(cpu);
  global.gc();
  const memory = process.memoryUsage();
  writeSync(1, 'END\n' + JSON.stringify({ total, hash, check, elapsedMs, cpuMs: (cost.user + cost.system) / 1000,
    retainedBytes: memory.heapUsed - start.heapUsed, rssMiB: memory.rss / 1048576 }) + '\n');
} else {
  const cap = Number(process.argv[2] ?? 384);
  assert.ok([384, 768].includes(cap));
  for (const name of ['scan', 'settlement']) {
    const child = spawnSync(process.execPath, ['--expose-gc', '--max-old-space-size=' + cap, '--trace-gc-nvp',
      process.argv[1], 'child', name], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    const [events, tail] = child.stdout.split('BEGIN\n')[1].split('END\n');
    const bytes = [...events.matchAll(/\ballocated=(\d+)/g)];
    assert.ok(bytes.length, 'V8 allocation counters unavailable');
    const allocated = bytes.reduce((sum, m) => sum + Number(m[1]), 0);
    const result = JSON.parse(tail.split('\n')[0]);
    console.log(JSON.stringify({ name, cap, ...result, bytesPerRead: allocated / result.total, gcCycles: bytes.length - 1 }));
  }
}
