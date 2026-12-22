// 方案 A 内存治理回归测试：覆盖复用检查点 Worker、空闲领先测速跳过、command-store LRU 保护、
// 行情进程遥测、gzip-only 静态资源解压兜底、环形历史与紧凑资费序列一致性。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { FundingSeries } from '../src/core/compact-history.ts';
import { createDexCommandStore } from '../src/dex/command-store.ts';
import { dexCommandKey } from '../src/dex/command-write.ts';
import { canonicalJson, formatDexCommandId } from '../src/dex/trade-commands.ts';
import { sendWebAsset } from '../src/http-public.ts';
import { createMarketServer } from '../src/market/server.ts';
import { createPerpetualFeed } from '../src/monitor/perpetual-feed.ts';
import { TRADE_REQUEST_CONFLICT_CODE } from '../src/trade-request.ts';
import {
  FUNDING_HISTORY_STEP_MS,
  computeFundingStability,
  openVarFundingStore,
} from '../src/var-screener/funding-store.ts';
import { HISTORY_STEP_MS, MAX_HISTORY_SAMPLES, VarScreenerHistory } from '../src/var-screener/history.ts';
import type { VarStatsListing } from '../src/var-screener/model.ts';
import { checkpointFile, closeCheckpointWorker } from '../src/varlighter/checkpoint-worker.ts';
import { hasEnabledLeadWatcher } from '../src/varlighter/lead-runtime-worker.ts';
import { createConcurrencyGate } from '../src/varlighter/query-worker.ts';
import { loadWebApp } from '../src/web-assets.ts';

test('checkpointFile 复用单 Worker，缺文件报错不拖垮后续检查点，closeCheckpointWorker 正常收尾', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-ckpt-'));
  const file = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t VALUES (1, \'a\');');
    const first = await checkpointFile(file);
    assert.equal(first.busy, 0);
    assert.ok(Number.isFinite(first.sqliteMs) && first.sqliteMs >= 0);

    await assert.rejects(checkpointFile(join(dir, 'missing.sqlite')), /unable to open database file/i);

    db.exec('INSERT INTO t VALUES (2, \'b\');');
    const second = await checkpointFile(file);
    assert.equal(second.busy, 0);
    assert.ok(Number.isFinite(second.sqliteMs) && second.sqliteMs >= 0);
  } finally {
    closeCheckpointWorker();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hasEnabledLeadWatcher 仅在 lead_watchers 存在 enabled=1 时返回 true', () => {
  assert.equal(hasEnabledLeadWatcher(':memory:'), false);
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-lead-'));
  const file = join(dir, 'lead.sqlite');
  try {
    assert.equal(hasEnabledLeadWatcher(file), false);
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA journal_mode=WAL; CREATE TABLE lead_watchers (id TEXT PRIMARY KEY, enabled INTEGER NOT NULL);');
      db.exec('INSERT INTO lead_watchers (id, enabled) VALUES (\'w1\', 0), (\'w2\', 0);');
    } finally {
      db.close();
    }
    assert.equal(hasEnabledLeadWatcher(file), false);

    const db2 = new DatabaseSync(file);
    try {
      db2.exec('UPDATE lead_watchers SET enabled = 1 WHERE id = \'w2\';');
    } finally {
      db2.close();
    }
    assert.equal(hasEnabledLeadWatcher(file), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createDexCommandStore 有界 LRU 淘汰普通缓存但永不驱逐 rowKey=null 的纯停发兜底记录', async () => {
  const persisted = new Map<string, { key: string; subject: string; operation: 'live-settings'; fingerprint: string }>();
  let lookupCount = 0;
  let failWrite = true;
  const store = createDexCommandStore({
    commandIdentity(primary, fallback) {
      lookupCount++;
      return persisted.get(primary) ?? persisted.get(fallback) ?? null;
    },
    state() { return null; },
    setState() { throw new Error('disk full'); },
    writeLiveTransaction(write) {
      if (failWrite) throw new Error('disk full');
      write();
    },
  }, () => 1_700_000_000_000);

  const stopInput = { on: false };
  const stopFp = createHash('sha256').update(canonicalJson(stopInput)).digest('base64url');
  const fallbackId = formatDexCommandId('live-settings', 'stop', randomUUID(), stopFp);
  let ranStop = 0;
  const first = await store.submit(
    'live-settings',
    { requestId: fallbackId, input: stopInput },
    'session-A',
    async () => { ranStop++; return { status: 200, body: { ok: true } }; },
    () => null,
  );
  assert.equal(first.status, 200);
  assert.equal(ranStop, 1);

  failWrite = false;
  const normalIds: string[] = [];
  const subjectHash = createHash('sha256').update('session-B').digest('hex');
  const writeFpBuf = createHash('sha256').update(canonicalJson({ on: true })).digest();
  const writeFpB64 = writeFpBuf.toString('base64url');
  const writeFpHex = writeFpBuf.toString('hex');
  for (let i = 0; i < 2_050; i++) {
    const id = formatDexCommandId('live-settings', 'write', randomUUID(), writeFpB64);
    const key = dexCommandKey(id);
    persisted.set(key, { key, subject: subjectHash, operation: 'live-settings', fingerprint: writeFpHex });
    normalIds.push(id);
    store.read('live-settings', id, 'session-B', () => null);
  }

  // 最早进入 LRU 的普通记录已被驱逐，再次读取会回查存储。
  const before = lookupCount;
  store.read('live-settings', normalIds[0]!, 'session-B', () => null);
  assert.equal(lookupCount, before + 1);

  // rowKey=null 的纯停发兜底记录仍常驻内存，换会话复用同编号仍被 409 拦截。
  const conflict = await store.submit(
    'live-settings',
    { requestId: fallbackId, input: stopInput },
    'session-OTHER',
    async () => ({ status: 200, body: { ok: true } }),
    () => null,
  );
  assert.equal(conflict.status, 409);
  assert.equal((conflict.body as { code?: string }).code, TRADE_REQUEST_CONFLICT_CODE);
});

test('行情服务 /market/v1/status 暴露进程 RSS、堆内存与事件循环 p99 延迟', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-mkt-'));
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\tp-mem-mkt-${randomUUID()}` : join(dir, 'market.sock');
  const service = createMarketServer({ test: { async call() { return 'ok'; }, stream() {} } }, 'fixture');
  service.server.listen(socket);
  await once(service.server, 'listening');
  try {
    // 等待至少一个 20ms 采样周期，确认 loopDelayMs 有数值产出。
    await pause(40);
    const body = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = httpRequest({ socketPath: socket, path: '/market/v1/status', method: 'GET' }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>); }
          catch (err) { reject(err); }
        });
      });
      req.on('error', reject);
      req.end();
    });
    const proc = body.process as { rss: number; heapUsed: number; loopDelayMs: number | null } | undefined;
    assert.ok(proc, 'status 应包含 process 字段');
    assert.ok(Number.isFinite(proc.rss) && proc.rss > 0);
    assert.ok(Number.isFinite(proc.heapUsed) && proc.heapUsed > 0);
    assert.ok(proc.loopDelayMs === null || (Number.isFinite(proc.loopDelayMs) && proc.loopDelayMs >= 0));
  } finally {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadWebApp 对可压缩脚本只保留 gzip，sendWebAsset 对 gzip 与非 gzip 客户端均正确应答', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-web-'));
  const assetsDir = join(dir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  const bigJs = `console.log(${JSON.stringify('repeat-'.repeat(400))});\n`;
  const tinyJs = '1;\n';
  writeFileSync(join(dir, 'index.html'), '<!doctype html><script src="/assets/app.js"></script><script src="/assets/tiny.js"></script>');
  writeFileSync(join(assetsDir, 'app.js'), bigJs);
  writeFileSync(join(assetsDir, 'tiny.js'), tinyJs);

  const app = loadWebApp(dir);
  const bigAsset = app.assets.get('app.js')!;
  const tinyAsset = app.assets.get('tiny.js')!;
  assert.ok(bigAsset.gzip && bigAsset.gzip.length < Buffer.byteLength(bigJs));
  assert.equal(bigAsset.body, undefined, '可压缩资源不应重复保留未压缩 Buffer');
  assert.ok(tinyAsset.body);
  assert.equal(tinyAsset.gzip, undefined);

  const server = createServer((req, res) => sendWebAsset(res, bigAsset, req.headers['accept-encoding']));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const fetchRaw = (acceptEncoding?: string) => new Promise<{ status: number; encoding: string | undefined; body: Buffer }>((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/assets/app.js', headers: acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding } },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, encoding: res.headers['content-encoding'], body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });

  try {
    const gz = await fetchRaw('gzip, deflate');
    assert.equal(gz.status, 200);
    assert.equal(gz.encoding, 'gzip');
    assert.equal(gunzipSync(gz.body).toString('utf8'), bigJs);

    const plain = await fetchRaw('identity');
    assert.equal(plain.status, 200);
    assert.equal(plain.encoding, undefined);
    assert.equal(plain.body.toString('utf8'), bigJs);

    const rejected = await fetchRaw('identity;q=0');
    assert.equal(rejected.status, 406);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('VarScreenerHistory 环形历史回绕后仍区分空档、零和超出定点范围的点差', () => {
  const history = new VarScreenerHistory();
  const baseAt = 1_700_000_000_000;
  const total = MAX_HISTORY_SAMPLES + 60;
  for (let i = 1; i <= total; i++) {
    const listing: VarStatsListing = {
      ticker: 'BTC',
      symbol: 'BTC',
      name: 'Bitcoin',
      markPrice: 100_000,
      volume24hUsd: 1_000_000,
      totalOiUsd: i,
      longOiUsd: i / 2,
      shortOiUsd: i / 2,
      fundingAnnualized: 0.01,
      fundingIntervalS: 3600,
      spreadBaseBps: i * 0.1,
      spread1kBps: i < total - 1 ? null : i === total ? 0.2 : 0.1,
      spread100kBps: i < total - 2 ? null : i === total ? 0.12345678 : i === total - 1 ? 0 : -214748.3648,
      quoteUpdatedAt: baseAt + i * HISTORY_STEP_MS,
      category: 'crypto',
      contractType: 'perpetual',
    };
    history.record([listing], baseAt + i * HISTORY_STEP_MS);
  }
  const stats = history.statsOf('BTC', baseAt + total * HISTORY_STEP_MS);
  assert.equal(stats.samples, MAX_HISTORY_SAMPLES);
  // 保留 61..1500，共 1440 个点，中位数为 (780 + 781) / 2 = 780.5。
  assert.equal(stats.oiMedian24h, 780.5);
  assert.ok(stats.spreadBaseMedian24h !== null && Math.abs(stats.spreadBaseMedian24h - 78.05) < 1e-9);
  assert.equal(stats.spread1kMedian24h, (0.1 + 0.2) / 2);
  assert.equal(stats.spread100kMedian24h, 0);
  const lastOnly = history.statsOf('BTC', baseAt + (total + MAX_HISTORY_SAMPLES) * HISTORY_STEP_MS);
  assert.equal(lastOnly.spread100kMedian24h, 0.12345678);
  history.record([], baseAt + (total + MAX_HISTORY_SAMPLES + 1) * HISTORY_STEP_MS);
  assert.equal(history.statsOf('BTC', baseAt).samples, 0);
});

test('资金费历史按窗口分配，跨越预计容量、裁剪和精度回退仍逐点一致', () => {
  const step = FUNDING_HISTORY_STEP_MS;
  const base = Date.UTC(2026, 10, 1);
  class Pairs extends FundingSeries {
    constructor() { super(4, step, 8 * 86_400_000, 3_600_000); }
    add(at: number, a: number) { this.append(at, a, -0.000001, 0.000002); }
  }
  const series = new Pairs();
  for (let i = 0; i < 774; i++) series.add(base + i * step, (i - 100) / 1_000_000);
  assert.equal(series['data'].byteLength, 774 * 4 * 4);
  series.add(base + 774 * step, 0.123456);
  series.dropPrefix(11);
  assert.equal(series.length, 764);
  assert.equal(series.lowerBound(base + 100 * step), 89);
  assert.equal(series.upperBound(base + 100 * step), 90);
  series.add(base + 775 * step, -0);
  assert.equal(series.rate(764), -0);
  assert.equal(series.rate(763), 0.123456);
  assert.equal(series.at(0), base + 11 * step);
  assert.equal(series.rate(0), -0.000089);
  assert.equal(series.rate(0, 2), -0.000001);
  assert.equal(series.rate(0, 3), 0.000002);
});

test('openVarFundingStore 紧凑序列与 computeFundingStability 计算结果完全一致', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-fund-'));
  const baseBucket = Math.floor(1_700_000_000_000 / FUNDING_HISTORY_STEP_MS) * FUNDING_HISTORY_STEP_MS;
  const store = openVarFundingStore({ dir });
  try {
    const rawPoints: Array<{ at: number; varAnn: number; extAnn: number; diffAnn: number }> = [];
    for (let i = 0; i < 20; i++) {
      const at = baseBucket + i * FUNDING_HISTORY_STEP_MS;
      const varAnn = 0.05 + (i % 4) * 0.01;
      // 第 10 个点刻意反转费差方向以覆盖 flip 计数
      const extAnn = i === 10 ? -0.12 : 0.25 + (i % 3) * 0.02;
      store.record([{
        symbol: 'ETH',
        venue: 'binance',
        varAnn,
        extAnn,
        varSpreadBaseBps: 1.2,
        varSpread1kBps: 1.5,
        varSpread100kBps: 4.0,
        extSpreadBps: 0.8,
        extTakerFeeBps: 4.5,
      }], at);
      rawPoints.push({ at, varAnn, extAnn, diffAnn: extAnn - varAnn });
    }
    const now = baseBucket + 19 * FUNDING_HISTORY_STEP_MS;
    const expected = computeFundingStability(rawPoints, '24h', 'ETH', 'binance');
    const actualDetail = store.history('ETH', 'binance', 24, now).stats;
    assert.deepEqual(actualDetail, expected);
    const actualSummary = store.stats('24h', now).pairs[0];
    assert.ok(actualSummary);
    assert.equal(actualSummary.samples, expected?.samples);
    assert.equal(actualSummary.flips, expected?.flips);
    assert.equal(actualSummary.meanDiff, expected?.meanDiff);
    assert.equal(actualSummary.grade, expected?.grade);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpointFile 在 closeCheckpointWorker 后立刻重入不会被旧 Worker exit 误杀', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-ckpt-race-'));
  const file = join(dir, 'sample.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);');
    await checkpointFile(file);
    // 立刻关闭旧 Worker 并紧接发起新检查点：旧 Worker 的异步 exit 事件不得清空新 Worker 的 inflight。
    closeCheckpointWorker();
    db.exec('INSERT INTO t VALUES (2);');
    const next = await checkpointFile(file);
    assert.equal(next.busy, 0);
    assert.ok(Number.isFinite(next.sqliteMs) && next.sqliteMs >= 0);
  } finally {
    closeCheckpointWorker();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hasEnabledLeadWatcher 缺表返回 false，但遇损坏或不可读文件 fail-open 返回 true', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-mem-lead-err-'));
  const emptyDbFile = join(dir, 'empty.sqlite');
  const corruptFile = join(dir, 'corrupt.sqlite');
  try {
    const emptyDb = new DatabaseSync(emptyDbFile);
    emptyDb.close();
    assert.equal(hasEnabledLeadWatcher(emptyDbFile), false, '缺少 lead_watchers 表应返回 false');

    writeFileSync(corruptFile, 'not a valid sqlite file header');
    assert.equal(hasEnabledLeadWatcher(corruptFile), true, '非缺表打开/读取错误应 fail-open 返回 true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createConcurrencyGate 槽位接力交接在微任务抢占下严格不超限', async () => {
  const gate = createConcurrencyGate(2);
  let active = 0;
  let peak = 0;
  const releases: Array<() => void> = [];
  const runTask = () => gate(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise<void>(resolve => releases.push(resolve));
    active--;
    return true;
  });

  const p1 = runTask();
  const p2 = runTask();
  const p3 = runTask(); // 进入 waiters
  await pause(0);
  assert.equal(active, 2);

  // 释放任务 1：在任务 3 尚未经微任务恢复前，同步发起任务 4，必须排队不得突破 2。
  releases.shift()!();
  const p4 = runTask();
  await pause(0);
  assert.equal(peak, 2, '任何时刻并发数不得超过 limit=2');

  while (releases.length > 0) {
    releases.shift()!();
    await pause(0);
  }
  const results = await Promise.all([p1, p2, p3, p4]);
  assert.deepEqual(results, [true, true, true, true]);
  assert.equal(active, 0);
  assert.equal(peak, 2);
});

test('perpetual-feed 待提交报价保留目录元数据与 historyIdentity', async () => {
  const now = 1_700_000_000_000;
  let onMessage: ((event: { data: unknown }) => void) | undefined;
  let onOpen: (() => void) | undefined;
  class FakeSocket {
    readyState = 1;
    send() {}
    close() { this.readyState = 3; }
    addEventListener(type: string, listener: (event: { data: unknown }) => void) {
      if (type === 'open') onOpen = () => listener({ data: null });
      if (type === 'message') onMessage = listener;
    }
  }
  const market = {
    id: 'bybit:BTCUSDT',
    exchange: 'bybit' as const,
    symbol: 'BTCUSDT',
    base: 'BTC',
    quoteCurrency: 'USDT',
    fundingIntervalHours: 4,
    contractId: 'BTCUSDT-v1',
  };
  const feed = createPerpetualFeed({
    exchanges: [{ id: 'bybit', name: 'Bybit', kind: 'cex' }],
    discover: async () => [market],
    subscriptions: (_exchange, markets) => [{ url: 'wss://example.invalid', subscribe: [], markets }],
    parse: () => [{
      exchange: 'bybit',
      symbol: 'BTCUSDT',
      base: 'BTC',
      quoteCurrency: 'USDT',
      bid: 100_000,
      ask: 100_001,
      fundingRate: 0.0002,
      fundingAt: now + 3_600_000,
      sourceAt: now,
    }],
    WebSocketImpl: FakeSocket as never,
    now: () => now,
    observationIntervalMs: 60_000,
  });
  const unsub = feed.subscribe(() => {});
  try {
    await pause(20);
    onOpen?.();
    onMessage?.({ data: '{}' });
    const contracts = feed.fundingView()[0]?.contracts ?? [];
    assert.equal(contracts.length, 1);
    const pendingQuote = contracts[0]!.quote;
    assert.ok(pendingQuote, '待提交报价应在 fundingView 中立即可见');
    assert.equal(pendingQuote.fundingIntervalHours, 4);
    assert.ok(pendingQuote.historyIdentity, '待提交报价应已合并 historyIdentity');
  } finally {
    unsub();
    feed.close();
  }
});
