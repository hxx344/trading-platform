import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RunContext } from '../src/executor-module.ts';
import { syncBinanceExternalArb } from '../src/service/analytics/external-arb/binance-sync.ts';
import { syncEthereumAddress } from '../src/service/analytics/external-arb/ethereum-sync.ts';
import { addressHash, ExternalArbStore } from '../src/service/analytics/external-arb/store.ts';
import { EXTERNAL_ARB_DB_FILE } from '../src/service/analytics/external-arb/types.ts';
import { openAnalytics } from '../src/service/analytics/wiring.ts';

const DAY = 86_400_000;
const TEN_MIN = 600_000;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const wallet = '0x' + 'a'.repeat(40);

function context(pause: RunContext['pause'], stopped = () => false): RunContext {
  return { pause, stopped, notReady: () => null };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('后台无页面启动并按开始时间每 10 分钟增量拉取，重启沿用水位，短窗口不跳过断档，仍可手动扩大回看', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-auto-arb-'));
  const starts: number[] = [];
  let now = NOW;
  const open = () => openAnalytics({
    dataDir: dir, now: () => now, externalArbSpacingMs: 0,
    externalArbFetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.type === 'userFillsByTime') {
        starts.push(body.startTime);
        now += 5000;
      }
      return Response.json([]);
    },
  });
  let runtime = open();
  t.after(async () => { await runtime.drainClose(); rmSync(dir, { recursive: true, force: true }); });
  const first = runtime.externalArb!;
  first.addWatchWallet({ address: wallet, scopes: ['hyperliquid'], label: '合成' });
  assert.equal((await first.readReport('30d')).report.syncState.auto, undefined);
  assert.deepEqual(starts, []);
  const waits: number[] = [];
  const loop = runtime.module.run!(context(async ms => {
    waits.push(ms);
    now += ms;
  }, () => waits.length === 2));
  assert.equal(first.isRunning(), true);
  await assert.rejects(first.triggerSync(), { code: 'sync_in_progress' });
  await loop;
  assert.deepEqual(waits, [TEN_MIN - 5000, TEN_MIN - 5000]);
  assert.deepEqual(starts, [NOW - 180 * DAY, NOW - TEN_MIN]);
  await runtime.drainClose();

  runtime = open();
  const second = runtime.externalArb!;
  await runtime.module.run!(context(async () => runtime.module.beginStop!()));
  assert.equal(starts[2], NOW, '重启只拉上次水位前 10 分钟至今');
  await runtime.drainClose();
  runtime = open();
  const manual = runtime.externalArb!;
  now += 60 * DAY;
  await manual.triggerSync({ lookbackDays: 30 });
  await manual.waitForIdle!();
  assert.equal(starts[3], NOW + TEN_MIN, '短窗口会接上停机前的记录');
  await assert.rejects(manual.triggerSync(), { code: 'sync_cooldown' });
  now += 16_000;
  const expanded = now - 365 * DAY;
  await manual.triggerSync({ lookbackDays: 365 });
  await manual.waitForIdle!();
  assert.equal(starts[4], expanded);
  assert.equal(starts.length, 6);
  const db = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    assert.equal(db.getCursor('hl:fills:' + addressHash(wallet))?.coveredFromMs, expanded);
  } finally { db.close(); }
  assert.equal(second.isRunning(), false);
});

test('限流、局部失败按来源退避，健康来源不随重试重跑，成功恢复 10 分钟节奏', async t => {
  let now = NOW;
  const hl: number[] = [], lighter: number[] = [], waits: number[] = [];
  const runtime = openAnalytics({
    externalArbDbPath: ':memory:', now: () => now, externalArbSpacingMs: 0,
    externalArbFetcher: async (url, init) => {
      if (String(url).includes('lighter')) {
        lighter.push(now);
        return Response.json({ code: 21100 });
      }
      const body = JSON.parse(String(init?.body));
      if (body.type === 'userFillsByTime') {
        hl.push(now);
        if (hl.length === 1) return new Response('', { status: 429 });
        if (hl.length === 2) return new Response('', { status: 503 });
      }
      return Response.json([]);
    },
  });
  t.after(() => runtime.drainClose());
  const coord = runtime.externalArb!;
  coord.addWatchWallet({ address: wallet, scopes: ['hyperliquid', 'lighter'], label: '合成' });
  await runtime.module.run!(context(async ms => {
    const { report } = await coord.readReport('30d');
    assert.deepEqual(report.syncState.auto, { nextAt: now + ms, retrying: waits.length < 2 });
    waits.push(ms);
    now += ms;
  }, () => waits.length === 5));
  assert.deepEqual(waits, [60_000, 120_000, 420_000, 180_000, 420_000]);
  assert.deepEqual(hl, [NOW, NOW + 60_000, NOW + 180_000, NOW + 780_000]);
  assert.deepEqual(lighter, [NOW, NOW, NOW + TEN_MIN, NOW + TEN_MIN]);
});

test('自动任务不消耗手动冷却，定时到点遇在途手动读取不并发，停服中止请求和等待', async t => {
  let now = NOW;
  const pending = deferred();
  const sleeping = deferred();
  const started = deferred();
  let calls = 0;
  let aborted = false;
  const runtime = openAnalytics({
    externalArbDbPath: ':memory:', now: () => now, externalArbSpacingMs: 0,
    configHyperliquidAddresses: [wallet],
    externalArbFetcher: async (_url, init) => {
      calls++;
      if (calls <= 4) return Response.json([]);
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => { aborted = true; reject(new Error('stop')); }, { once: true });
      });
    },
  });
  t.after(() => runtime.drainClose());
  const loop = runtime.module.run!(context(async ms => {
    sleeping.resolve();
    await pending.promise;
    now += ms;
  }));
  await sleeping.promise;
  await runtime.externalArb!.triggerSync();
  await started.promise;
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 5);
  assert.equal(runtime.busy().length, 1);
  runtime.module.beginStop!();
  await loop;
  assert.equal(aborted, true);
  assert.equal(runtime.busy().length, 0);
  await assert.rejects(runtime.externalArb!.triggerSync(), { code: 'external_arb_unavailable' });
});

test('没有来源时保持调度，自动发现失败可恢复，停用后不再请求，停止通知打断休眠', async t => {
  let now = NOW, rounds = 0, calls = 0;
  const runtime = openAnalytics({
    externalArbDbPath: ':memory:', now: () => now, externalArbSpacingMs: 0,
    asset: {
      history: () => ({}),
      readExternalArbSources: async () => {
        if (rounds === 1) throw new Error('unavailable');
        return { evmWallets: [], hyperliquidAddresses: [], lighterAddresses: [], binance: null };
      },
    },
    externalArbFetcher: async () => { calls++; return Response.json([]); },
  });
  t.after(() => runtime.drainClose());
  const coord = runtime.externalArb!;
  const delays: number[] = [];
  let id = '';
  const loop = runtime.module.run!(context(async (ms, signal) => {
    delays.push(ms);
    now += ms;
    rounds++;
    if (rounds === 2) id = coord.addWatchWallet({ address: wallet, scopes: ['hyperliquid'], label: '新增' }).id;
    if (rounds === 3) coord.updateWatchWallet({ id, enabled: false });
    if (rounds === 4) {
      const wake = new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
      runtime.module.beginStop!();
      await wake;
    }
  }));
  await loop;
  assert.deepEqual(delays, [TEN_MIN, 60_000, TEN_MIN, TEN_MIN]);
  assert.equal(calls, 4);
});

test('Ethereum 从 180 天边界开始，扩窗只补缺失前缀，查询失败不丢水位，后续重叠 20 块', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  let available = true;
  const key = 'eth:mainnet:' + addressHash(wallet);
  const ranges: string[] = [];
  const read = (days: number) => syncEthereumAddress({
    address: wallet, store, lookbackStartMs: NOW - days * DAY, now: () => NOW, spacingMs: 0,
    dedupKeys: { txHashes: new Set(), walletAddresses: new Set(), binanceOrderIds: new Set() },
    fetcher: async url => {
      const q = new URL(String(url)).searchParams;
      if (q.get('action') === 'getblocknobytime') {
        if (!available) return Response.json({ status: '0', message: 'invalid', result: '0' });
        const at = Number(q.get('timestamp')) * 1000;
        const block = at === NOW - 180 * DAY ? '500' : at === NOW - 365 * DAY ? '200' : '0';
        return Response.json({ status: '1', result: { blockNumber: block } });
      }
      if (q.get('action') === 'tokentx') ranges.push(q.get('startblock') + '-' + q.get('endblock'));
      return Response.json({ status: '1', result: [{ blockNumber: q.get('endblock') === '500' ? '350' : '700' }] });
    },
  });
  await read(180);
  assert.equal(store.getCursor(key)?.cursorBlock, 700);
  available = false;
  await read(365);
  assert.equal(store.getCursor(key)?.status, 'error');
  assert.equal(store.getCursor(key)?.coveredFromMs, NOW - 180 * DAY);
  available = true;
  await read(365);
  await read(180);
  assert.deepEqual(ranges, ['500-99999999', '200-500', '680-99999999', '680-99999999']);
  assert.equal(store.getCursor(key)?.coveredFromMs, NOW - 365 * DAY);
});

test('Binance 只推进完整的 7 天切片，失败从断点重试，换凭据清掉旧进度', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const starts: number[] = [];
  const start = NOW - 30 * DAY;
  const sync = (rev: string) => syncBinanceExternalArb({
    store, now: () => NOW, strategies: new Set(['apyx-onchain-arb']),
    lookbackStartMs: start, spacingMs: 0, credentialRev: rev,
    credential: { apiKey: 'synthetic', apiSecret: 'synthetic' },
    fetcher: async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/apiRestrictions')) return Response.json({
        enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
        enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
        enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
      }, { headers: { date: new Date(NOW).toUTCString() } });
      if (u.pathname === '/fapi/v1/userTrades') {
        starts.push(Number(u.searchParams.get('startTime')));
        if (starts.length === 2) return new Response('', { status: 503 });
      }
      return Response.json([]);
    },
  });
  const key = 'bn:um:trades:STRCUSDT';
  await sync('old');
  assert.equal(store.getCursor(key)?.status, 'error');
  assert.equal(store.getCursor(key)?.cursorMs, start + 7 * DAY - 1);
  await sync('old');
  assert.equal(starts[2], start + 7 * DAY - 1 - TEN_MIN);
  assert.equal(store.getCursor(key)?.status, 'ok');
  store.saveHistoryResume(key, { fromMs: 1, untilMs: start, frontier: 100, page: '' });
  starts.length = 0;
  await sync('new');
  assert.equal(starts[0], start);
  assert.equal(store.historyResume(key), undefined);
});
