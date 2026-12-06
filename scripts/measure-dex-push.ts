// node scripts/measure-dex-push.ts [1|20|50] [同步延迟毫秒] [idle|blocked|held]
// 合成推送、临时 SQLite。可选延迟只注入到第一次推荐读库，用来验证时效门槛。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { cpus, platform, release, tmpdir } from 'node:os';
import path from 'node:path';
import { AUTO_JITTER_MS, AUTO_REFRESH_MS, AUTO_WINDOW_MAX_HOURS, SETTINGS_KEY, createVarLighterEngine } from '../src/varlighter/engine.ts';
import { BOOK_KEEP_LEVELS, MAX_DEPTH_MARKETS, type SocketLike } from '../src/varlighter/feeds.ts';
import { DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_SETTINGS_KEY } from '../src/varlighter/live.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { pairKey, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';

const size = Number(process.argv[2] ?? 1), injectedMs = Number(process.argv[3] ?? 0);
assert.ok([1, 20, 50].includes(size) && Number.isInteger(injectedMs) && injectedMs >= 0 && injectedMs <= 10_000, '参数为 1、20 或 50 个配对，注入延迟为 0–10000 毫秒');
const workload = process.argv[4] ?? 'idle';
assert.ok(['idle', 'blocked', 'held'].includes(workload), '行情场景为 idle、blocked 或 held');
const rhMid = workload === 'idle' ? 100 : 101;
const startAt = Date.parse('2026-12-01T15:00:00Z'), historyRows = AUTO_WINDOW_MAX_HOURS * 60;
const aCount = Math.min(MAX_DEPTH_MARKETS, size), bCount = size / aCount;
const pairs = Array.from({ length: size }, (_, i) => ({
  a: { venue: 'rh' as const, symbol: 'A' + (i % aCount + 1) },
  b: { venue: 'lighter' as const, symbol: 'B' + (Math.floor(i / aCount) + 1) },
  ratio: 1, kind: 'crypto', note: '',
}));
const keys = pairs.map(p => pairKey(p.a, p.b));
const market = (prefix: string, id: number) => ({ symbol: prefix + id, market_id: id, market_type: 'perp', status: 'active',
  size_decimals: 4, price_decimals: 4, min_base_amount: '0.001', min_quote_amount: '10', taker_fee: '0', maker_fee: '0', mark_price: '100' });
function historical(symbol: string, i: number): Sample {
  const t = startAt - (historyRows - i) * 60_000, a = 100 + 0.03 * Math.sin(i / 7);
  return { symbol, t, receivedAt: t, ratio: 1, regime: 'all', captureKind: 'decision', decisionAt: t,
    aAt: t, aMark: a, aIndex: null, aFunding: 0, aBid0: a - .01, aAsk0: a + .01, aBid1k: a - .01, aAsk1k: a + .01,
    bAt: t, bMark: 100, bIndex: null, bFunding: 0, bBid0: 99.99, bAsk0: 100.01, bBid1k: 99.99, bAsk1k: 100.01,
    aBid100k: null, aAsk100k: null, bBid100k: null, bAsk100k: null,
    aBidRx: null, aAskRx: null, bBidRx: null, bAskRx: null, aBidTk: null, aAskTk: null, bBidTk: null, bAskTk: null,
    aTkAt: null, bTkAt: null, aRxAt: t, bRxAt: t, aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null };
}
class Socket implements SocketLike {
  readyState = 0;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send() {}
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.({}); }
  push(data: string) { this.onmessage?.({ data }); }
}
const round = (value: number) => Number(value.toFixed(2));
function distribution(values: number[]) {
  const ranked = [...values].sort((a, b) => a - b);
  const at = (p: number) => round(ranked[Math.ceil(p * ranked.length) - 1]!);
  return { n: values.length, p95: at(.95), p99: at(.99), max: at(1) };
}
const dir = mkdtempSync(path.join(tmpdir(), 'dex-push-bench-'));
const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
let engine: ReturnType<typeof createVarLighterEngine> | undefined;
try {
  for (const key of keys) assert.equal(store.addSamples(Array.from({ length: historyRows }, (_, i) => historical(key, i))), historyRows);
  store.setState(SETTINGS_KEY, { revision: 1, global: { ...DEFAULT_GLOBAL, windowHours: AUTO_WINDOW_MAX_HOURS, minSamples: 10 },
    symbols: Object.fromEntries(keys.map(key => [key, { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 100 }])),
    combos: [], confirmed: keys, auto: keys, pairs }, startAt);
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: keys }, startAt);
  if (workload === 'held') {
    const leg = (venue: 'rh' | 'lighter', symbol: string, side: 'buy' | 'sell', price: number) =>
      ({ venue, symbol, side, qty: 1, entryQuote: price, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false });
    store.saveLive({ id: 'held', symbol: keys[0]!, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
      openedAt: startAt, updatedAt: startAt, closedAt: null, a: leg('rh', 'A1', 'sell', rhMid), b: leg('lighter', 'B1', 'buy', 100),
      plan: { qty: 1, limit: rhMid }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { notionalUsd: 100, entrySpread: 100, entryBaseline: 0, entryRegime: 'all', aFeeBps: 0, bFeeBps: 0, estimated: false,
        rules: { exitBps: 0, stopBps: 200, maxHoldMinutes: 1_440 } } });
  }
  let clock = startAt, scanCount = 0, scanMs = 0, stall = 0, sends = 0;
  const sockets = new Map<string, Socket>(), read = store.liveRecommendationSamples;
  store.liveRecommendationSamples = (...args) => {
    const t = performance.now();
    if (stall) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall); stall = 0; }
    const rows = read(...args);
    scanCount++; scanMs += performance.now() - t;
    return rows;
  };
  engine = createVarLighterEngine({ store, now: () => clock, log: () => {}, liveKeys: createLiveKeysStore(dir),
    traders: () => { sends++; throw new Error('意外调用交易替身'); },
    connect: url => { const ws = new Socket(); sockets.set(url.includes('mainnet') ? 'lighter' : 'rh', ws); return ws; },
    fetchImpl: async url => {
      assert.ok(url.includes('orderBookDetails'), '只允许合成目录请求 ' + url);
      const rh = !url.includes('mainnet');
      return Response.json({ code: 200, order_book_details: Array.from({ length: rh ? aCount : bCount }, (_, i) => market(rh ? 'A' : 'B', i + 1)) });
    },
  });
  engine.startStreams();
  for (const venue of ['rh', 'lighter'] as const) {
    sockets.get(venue)!.open();
    await engine.refreshCatalog(new AbortController().signal, venue);
  }
  const snapshot = (id: number, mid: number) => JSON.stringify({ type: 'subscribed/order_book', channel: 'order_book:' + id, order_book: {
    bids: Array.from({ length: BOOK_KEEP_LEVELS }, (_, j) => ({ price: (mid - .01 - j * .001).toFixed(3), size: '100' })),
    asks: Array.from({ length: BOOK_KEEP_LEVELS }, (_, j) => ({ price: (mid + .01 + j * .001).toFixed(3), size: '100' })) } });
  for (const venue of ['rh', 'lighter'] as const) {
    const n = venue === 'rh' ? aCount : bCount, mid = venue === 'rh' ? rhMid : 100, ws = sockets.get(venue)!;
    ws.push(JSON.stringify({ type: 'subscribed/market_stats', channel: 'market_stats:all', market_stats: Object.fromEntries(
      Array.from({ length: n }, (_, j) => [j + 1, { market_id: j + 1, best_bid_price: String(mid - .01), best_ask_price: String(mid + .01), mark_price: String(mid) }])) }));
    for (let id = 1; id <= n; id++) ws.push(snapshot(id, mid));
  }
  const pushCount = () => engine!.views.state().sources.push!.checks;
  const before = pushCount();
  assert.equal(scanCount, size, '每个配对均已预热推荐');
  // 预先编码，测量包括真实 WS 解析、盘口合并和同步策略判断。每轮全部 RH 市场连续推送一次。
  const burst = (withBid: boolean) => Array.from({ length: aCount }, (_, i) => JSON.stringify({ type: 'update/order_book', channel: 'order_book:' + (i + 1),
    order_book: { bids: [{ price: (rhMid - .005).toFixed(3), size: withBid ? '100' : '0' }], asks: [] } }));
  const messages = [burst(true), burst(false)], rows = [];
  // 跨过整个错峰窗口后用同价快照刷新两侧深度；最优价没变，不提前触发推送判断。
  clock += AUTO_REFRESH_MS + AUTO_JITTER_MS + 1;
  for (const [venue, n] of [['rh', aCount], ['lighter', bCount]] as const) for (let id = 1; id <= n; id++) {
    sockets.get(venue)!.push(snapshot(id, venue === 'rh' ? rhMid : 100));
  }
  stall = injectedMs;
  for (const [phase, rounds] of [['expired', 1], ['warm', 100]] as const) {
    const frames: number[] = [], turns: number[] = [], cpu = process.cpuUsage(), readStart = scanCount, readTime = scanMs;
    let peakRss = process.memoryUsage.rss();
    for (let j = 0; j < rounds; j++) {
      clock++;
      const start = performance.now(), heartbeat = new Promise<number>(resolve => setImmediate(() => resolve(performance.now() - start)));
      const add = phase === 'expired' || j % 2 === 1;
      for (const data of messages[add ? 0 : 1]) {
        const entry = performance.now(); sockets.get('rh')!.push(data); frames.push(performance.now() - entry);
      }
      turns.push(await heartbeat);
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
    }
    assert.equal(scanCount - readStart, phase === 'expired' ? size : 0, '推荐只在到期轮重算');
    const used = process.cpuUsage(cpu);
    rows.push({ phase, callbackMs: distribution(frames), queuedImmediateMs: distribution(turns),
      sqliteScans: scanCount - readStart, sqliteScanMs: round(scanMs - readTime), peakSampledRssMiB: round(peakRss / 2 ** 20),
      processCpuMs: round((used.user + used.system) / 1_000) });
  }
  assert.equal(pushCount() - before, 101 * size, '每条合成推送均进入正式判断');
  const lastBlocked = engine.views.state().sources.push!.lastBlocked;
  if (workload === 'blocked') assert.equal(lastBlocked?.at, clock, '持续到线信号被真实开仓检查挡住');
  if (workload === 'held') assert.deepEqual(engine.live()!.active().map(p => [p.id, p.state, p.a.qty, p.b.qty]), [['held', 'open', 1, 1]]);
  assert.equal(sends, 0);
  const budgetMs = DEFAULT_LIVE_EXEC.openSignalMaxLagMs;
  const overBudget = rows.some(r => r.queuedImmediateMs.max >= budgetMs);
  console.log(JSON.stringify({ commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    os: platform() + ' ' + release(), arch: process.arch, cpu: cpus()[0]?.model, logicalCpus: cpus().length,
    node: process.version, pairs: size, depthLegs: [aCount, bCount],
    levelsPerSide: BOOK_KEEP_LEVELS, rows: size * historyRows, sqliteBytesIncludingWal: readdirSync(dir).filter(f => f.startsWith('varlighter.sqlite')).reduce((n, f) => n + statSync(path.join(dir, f)).size, 0),
    workload, feeBps: 0, notionalUsd: 100, injectedMs, decisions: 101 * size, sends, lastBlocked: lastBlocked?.reason ?? null, budgetMs, overBudget, phases: rows }, null, 2));
  if (overBudget) process.exitCode = 1;
} finally {
  if (engine) engine.close(); else store.close();
  rmSync(dir, { recursive: true, force: true });
}
