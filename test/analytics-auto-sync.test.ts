import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RunContext } from '../src/executor-module.ts';
import { syncBinanceExternalArb } from '../src/service/analytics/external-arb/binance-sync.ts';
import { ETH_ARB_CONTRACTS, syncEthereumAddress } from '../src/service/analytics/external-arb/ethereum-sync.ts';
import { syncHyperliquidAddress } from '../src/service/analytics/external-arb/hyperliquid-sync.ts';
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
  let chainHead = 700;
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
        const block = at === NOW - 180 * DAY ? '500' : at === NOW - 365 * DAY ? '200' : String(chainHead);
        return Response.json({ status: '1', result: { blockNumber: block } });
      }
      if (q.get('action') === 'tokentx') ranges.push(q.get('startblock') + '-' + q.get('endblock'));
      const historical = q.get('startblock') === '200';
      if (historical || q.get('startblock') === '680') {
        const tx = { hash: historical ? '0xcore' : '0xborrow', blockNumber: historical ? '350' : '710',
          timeStamp: (NOW - (historical ? 300 : 1) * DAY) / 1000 };
        if (q.get('action') === 'tokentx') return Response.json({ status: '1', result: [{
          ...tx, from: historical ? ETH_ARB_CONTRACTS.merklDistributor : ETH_ARB_CONTRACTS.morphoBlue, to: wallet,
          contractAddress: historical ? ETH_ARB_CONTRACTS.apxUsd : ETH_ARB_CONTRACTS.usdc,
          tokenSymbol: historical ? 'apxUSD' : 'USDC', tokenDecimal: historical ? '18' : '6',
          value: historical ? '1000000000000000000' : '80000000000',
        }] });
        if (q.get('action') === 'txlist' && !historical) return Response.json({ status: '1', result: [
          { ...tx, from: wallet, to: ETH_ARB_CONTRACTS.morphoBlue, isError: '0', gasUsed: '0', gasPrice: '0' },
        ] });
      }
      return Response.json({ status: '1', result: [] });
    },
  });
  await read(180);
  assert.equal(store.getCursor(key)?.cursorBlock, 700);
  available = false;
  await read(365);
  assert.equal(store.getCursor(key)?.status, 'error');
  assert.equal(store.getCursor(key)?.coveredFromMs, NOW - 180 * DAY);
  available = true;
  chainHead = 750;
  await read(180); // 后台只带默认回看天数，仍须重试上一轮失败的手动扩窗
  chainHead = 800;
  await read(180);
  assert.deepEqual(ranges, ['500-700', '680-750', '200-500', '730-800']);
  assert.deepEqual(store.queryOnchainTxsUpTo(NOW).map(tx => [tx.blockNumber, tx.usdcDelta]),
    [[350, 0], [710, 80000]], '先取到的近期 Morpho 交易须使用本轮回补得到的 Apyx 历史归属证据');
  assert.equal(store.getCursor(key)?.cursorBlock, 800);
  assert.equal(store.getCursor(key)?.coveredFromMs, NOW - 365 * DAY);
  assert.equal(store.historyResume(key), undefined);
});

test('以太坊扩窗的早期分页未核完时，近期区块留待下一轮重新归因', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const starts: number[] = [];
  const key = 'eth:mainnet:' + addressHash(wallet);
  let full = true;
  let rejectHead = false;
  const read = (days: number) => syncEthereumAddress({
    address: wallet, store, lookbackStartMs: NOW - days * DAY, now: () => NOW, spacingMs: 0,
    dedupKeys: { txHashes: new Set(), walletAddresses: new Set(), binanceOrderIds: new Set() },
    fetcher: async url => {
      const q = new URL(String(url)).searchParams;
      if (q.get('action') === 'getblocknobytime') {
        const at = Number(q.get('timestamp')) * 1000;
        return Response.json({ status: '1', result: at === NOW - 180 * DAY ? '3000'
          : at === NOW - 365 * DAY ? '200' : days === 365 ? '3700' : '3500' });
      }
      const start = Number(q.get('startblock'));
      if (q.get('action') === 'tokentx') {
        starts.push(start);
        if (rejectHead && start === 3480) throw new Error('synthetic head failure');
        if (full && start < 2900) return Response.json({ status: '1',
          result: Array.from({ length: 1000 }, (_, i) => ({ blockNumber: start + i })) });
        if (!full && start === 2197) return Response.json({ status: '1', result: [{
          hash: '0xprior', blockNumber: '2400', timeStamp: (NOW - 250 * DAY) / 1000,
          from: ETH_ARB_CONTRACTS.merklDistributor, to: wallet, contractAddress: ETH_ARB_CONTRACTS.apxUsd,
          tokenSymbol: 'apxUSD', tokenDecimal: '18', value: '1000000000000000000',
        }] });
        if (start === 3480) return Response.json({ status: '1', result: [{
          hash: '0xlate', blockNumber: '3490', timeStamp: (NOW - DAY) / 1000,
          from: ETH_ARB_CONTRACTS.morphoBlue, to: wallet, contractAddress: ETH_ARB_CONTRACTS.usdc,
          tokenSymbol: 'USDC', tokenDecimal: '6', value: '80000000000',
        }] });
      }
      if (start === 3480 && q.get('action') === 'txlist') {
        return Response.json({ status: '1', result: [{
          hash: '0xlate', blockNumber: '3490', timeStamp: (NOW - DAY) / 1000,
          from: wallet, to: ETH_ARB_CONTRACTS.morphoBlue, isError: '0', gasUsed: '0', gasPrice: '0',
        }] });
      }
      return Response.json({ status: '1', result: [] });
    },
  });
  await read(180);
  await read(365);
  assert.equal(store.getCursor(key)?.status, 'partial');
  assert.equal(store.getCursor(key)?.cursorBlock, 3500);
  full = false;
  rejectHead = true;
  await read(365);
  assert.equal(store.getCursor(key)?.status, 'error');
  assert.equal(store.getCursor(key)?.coveredFromMs, NOW - 365 * DAY);
  rejectHead = false;
  await read(365);
  assert.equal(store.getCursor(key)?.cursorBlock, 3700);
  assert.deepEqual(store.queryOnchainTxsUpTo(NOW).map(tx => [tx.blockNumber, tx.usdcDelta]), [[2400, 0], [3490, 80000]]);
  assert.deepEqual(starts.slice(0, 5), [3000, 200, 1199, 3480, 2197]);
  assert.ok(starts.length >= 7 && starts.slice(5).every(start => start === 3480));
});

test('手动扩窗首笔限流后重启，后台按原目标补齐 STRC、TWAP、资金费与未轮到的钱包', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-arb-retry-'));
  let now = NOW;
  let limited = false;
  const starts: number[] = [];
  const open = () => openAnalytics({
    dataDir: dir, now: () => now, externalArbSpacingMs: 0,
    externalArbFetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (limited) return new Response('', { status: 429 });
      if (body.type === 'userFillsByTime' || body.type === 'userFunding') starts.push(body.startTime);
      const fill = { coin: 'xyz:STRC', time: NOW - 300 * DAY, tid: 11, px: '90', sz: '1', side: 'B', fee: '0.2', closedPnl: '5' };
      if (body.type === 'userTwapSliceFills') return Response.json([{ fill, twapId: 1 }]);
      return Response.json([]);
    },
  });
  let runtime = open();
  t.after(async () => { await runtime.drainClose(); rmSync(dir, { recursive: true, force: true }); });
  const coord = runtime.externalArb!;
  coord.addWatchWallet({ address: wallet, scopes: ['hyperliquid'], label: '已有' });
  await coord.triggerSync();
  await coord.waitForIdle!();
  coord.addWatchWallet({ address: '0x' + 'b'.repeat(40), scopes: ['hyperliquid'], label: '新增' });
  now += TEN_MIN;
  const goal = now - 365 * DAY;
  limited = true;
  await coord.triggerSync({ lookbackDays: 365 });
  await coord.waitForIdle!();
  await runtime.drainClose();
  limited = false;
  now += TEN_MIN;
  runtime = open();
  await runtime.module.run!(context(async () => runtime.module.beginStop!()));
  assert.equal(starts.filter(at => at === goal).length, 4);
  const report = (await runtime.externalArb!.readReport('all')).report;
  assert.equal(report.apyxOnchainArb.hedgeVenues[0]?.twapFillCount, 2);
  const streams = report.syncState.streams.filter(s => !s.streamKey.includes(':portfolio:'));
  assert.equal(streams.length, 6);
  assert.ok(streams.every(s => s.coveredFromMs === goal && s.status === 'ok'));
});

test('HL TWAP 365 天满页不扩大覆盖，后台短页重新核对第 300 天的 STRC 切片', async t => {
  for (const existing of [true, false]) {
    let now = NOW;
    let mode = 'initial';
    const src = openAnalytics({
      externalArbDbPath: ':memory:', now: () => now, externalArbSpacingMs: 0,
      externalArbFetcher: async (_url, init) => {
        if (JSON.parse(String(init?.body)).type !== 'userTwapSliceFills' || mode === 'initial') return Response.json([]);
        const fill = { coin: 'xyz:STRC', time: NOW - 300 * DAY, tid: 9, px: '90', sz: '1', side: 'B', fee: '0', closedPnl: '6' };
        if (mode === 'truncated') return Response.json(Array.from({ length: 2000 }, (_, tid) =>
          ({ fill: { ...fill, coin: 'BTC', tid, time: NOW - tid } })));
        return Response.json([{ fill }]);
      },
    });
    t.after(() => src.drainClose());
    const coord = src.externalArb!;
    coord.addWatchWallet({ address: wallet, scopes: ['hyperliquid'], label: '合成' });
    const sync = async (days: 180 | 365) => {
      await coord.triggerSync({ lookbackDays: days });
      await coord.waitForIdle!();
      now += TEN_MIN;
      const { report } = await coord.readReport('365d');
      return { twap: report.syncState.streams.find(s => s.streamKey.startsWith('hl:twap:'))!, report };
    };
    if (existing) await sync(180);
    mode = 'truncated';
    const goal = now - 365 * DAY;
    const { twap } = await sync(365);
    assert.equal(twap.status, 'partial');
    assert.equal(twap.coveredFromMs, existing ? NOW - 180 * DAY : 0);
    assert.equal(twap.cursorMs, existing ? NOW : 0);
    mode = 'recovered';
    const result = await sync(180);
    assert.equal(result.twap.status, 'ok');
    assert.equal(result.twap.coveredFromMs, goal);
    assert.equal(result.report.apyxOnchainArb.hedgeVenues[0]?.twapFillCount, 1);
  }
});

test('HL TWAP 旧库仅有右端或遗留满页水位时重读历史，保留停机期间切片且不双计', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const hash = addressHash(wallet);
  const key = 'hl:twap:' + hash;
  const sync = (days: number) => syncHyperliquidAddress({
    address: wallet, store, now: () => NOW, lookbackStartMs: NOW - days * DAY, spacingMs: 0,
    fetcher: async (_url, init) => {
      if (JSON.parse(String(init?.body)).type !== 'userTwapSliceFills') return Response.json([]);
      return Response.json([50, 300].map(tid => ({ fill: {
        coin: 'xyz:STRC', time: NOW - tid * DAY, tid, px: '90', sz: '1', side: 'B', fee: '0', closedPnl: '6',
      } })));
    },
  });
  const legacy = {
    streamKey: key, venue: 'hyperliquid', strategy: 'shared' as const, walletHash: hash, accountRef: '合成',
    cursorMs: NOW - 60 * DAY, cursorBlock: 0, lastAttemptAt: NOW - 60 * DAY, lastSuccessAt: NOW - 60 * DAY,
    cooldownUntil: 0, recordCount: 0, errorSummary: null,
  };
  store.upsertCursor({ ...legacy, status: 'ok', truncated: false, coveredFromMs: 0 });
  await sync(365);
  assert.equal(store.queryVenueFills('apyx-onchain-arb', null, NOW).length, 2);
  store.upsertCursor({ ...legacy, status: 'partial', truncated: true, coveredFromMs: NOW - 365 * DAY });
  await sync(30);
  assert.equal(store.getCursor(key)?.recordCount, 2);
  assert.equal(store.queryVenueFills('apyx-onchain-arb', null, NOW).length, 2);
});

test('以太坊截断按共同安全块续读，总超时保留缺口和进度', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const key = 'eth:mainnet:' + addressHash(wallet);
  const controller = new AbortController();
  const starts: number[] = [];
  let phase = 'full';
  const sync = (signal?: AbortSignal) => syncEthereumAddress({
    address: wallet, store, lookbackStartMs: NOW - 180 * DAY, now: () => NOW, spacingMs: 0, signal,
    dedupKeys: { txHashes: new Set(), walletAddresses: new Set(), binanceOrderIds: new Set() },
    fetcher: async url => {
      const q = new URL(String(url)).searchParams;
      if (q.get('action') === 'getblocknobytime') return Response.json({
        status: '1', result: Number(q.get('timestamp')) * 1000 === NOW - 180 * DAY ? '500' : '4000',
      });
      const start = Number(q.get('startblock'));
      if (q.get('action') === 'tokentx') {
        starts.push(start);
        if (phase === 'full') return Response.json({
          status: '1', result: Array.from({ length: 1000 }, (_, i) => ({ blockNumber: start + i })),
        });
        if (phase === 'timeout') {
          controller.abort(new DOMException('deadline', 'TimeoutError'));
          throw controller.signal.reason;
        }
      }
      return Response.json({ status: '1', result: [] });
    },
  });
  await sync();
  assert.equal(store.getCursor(key)?.truncated, true);
  assert.equal(store.getCursor(key)?.cursorBlock, 2497);
  phase = 'timeout';
  await sync(controller.signal);
  assert.equal(store.getCursor(key)?.status, 'error');
  assert.equal(store.getCursor(key)?.cursorBlock, 2497);
  phase = 'ok';
  await sync();
  assert.deepEqual(starts, [500, 1499, 2497, 2497]);
  assert.equal(store.getCursor(key)?.cursorBlock, 4000);
});

test('HL 满页后总预算中止，恢复从同毫秒边界继续', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const controller = new AbortController();
  const starts: number[] = [];
  const key = 'hl:fills:' + addressHash(wallet);
  const sync = (signal?: AbortSignal) => syncHyperliquidAddress({
    store, address: wallet, lookbackStartMs: NOW - 180 * DAY, now: () => NOW, spacingMs: 0, signal,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.type !== 'userFillsByTime') return Response.json([]);
      starts.push(body.startTime);
      if (starts.length === 1) return Response.json(Array.from({ length: 2000 }, (_, i) => ({
        time: NOW - DAY + i, coin: 'BTC',
      })));
      if (starts.length === 2) {
        controller.abort(new DOMException('deadline', 'TimeoutError'));
        throw controller.signal.reason;
      }
      return Response.json([]);
    },
  });
  await sync(controller.signal);
  assert.equal(store.getCursor(key)?.truncated, true);
  assert.equal(store.getCursor(key)?.status, 'error');
  await sync();
  assert.deepEqual(starts, [NOW - 180 * DAY, NOW - DAY + 1999, NOW - DAY + 1999]);
  assert.equal(store.getCursor(key)?.status, 'ok');
});

test('HL 与以太坊扩窗完成后右端超时，保留新左界，下轮只读右端', async t => {
  const store = new ExternalArbStore(':memory:');
  t.after(() => store.close());
  const hl: number[] = [], eth: number[] = [];
  const hash = addressHash(wallet);
  const start = NOW - 180 * DAY;
  const initial = NOW - 30 * DAY;
  for (const phase of ['initial', 'timeout', 'resume']) {
    const base = {
      store, address: wallet, lookbackStartMs: phase === 'initial' ? initial : start,
      now: () => NOW, spacingMs: 0,
    };
    const h = new AbortController(), e = new AbortController();
    await syncHyperliquidAddress({
      ...base, signal: h.signal, fetcher: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        if (body.type === 'userFillsByTime') {
          hl.push(body.startTime);
          if (phase === 'timeout' && body.startTime > initial) {
            h.abort(new DOMException('deadline', 'TimeoutError'));
            throw h.signal.reason;
          }
        }
        return Response.json([]);
      },
    });
    await syncEthereumAddress({
      ...base, signal: e.signal,
      dedupKeys: { walletAddresses: new Set(), txHashes: new Set(), binanceOrderIds: new Set() },
      fetcher: async url => {
        const q = new URL(String(url)).searchParams;
        if (q.get('action') === 'getblocknobytime') {
          const at = Number(q.get('timestamp')) * 1000;
          return Response.json({ status: '1', result: at === initial ? '500' : at === start ? '100' : '700' });
        }
        if (q.get('action') === 'tokentx') {
          const block = Number(q.get('startblock'));
          eth.push(block);
          if (phase === 'timeout' && block === 680) {
            e.abort(new DOMException('deadline', 'TimeoutError'));
            throw e.signal.reason;
          }
        }
        return Response.json({ status: '1', result: [] });
      },
    });
    for (const key of ['hl:fills:', 'eth:mainnet:']) {
      const cursor = store.getCursor(key + hash)!;
      assert.equal(cursor.coveredFromMs, base.lookbackStartMs);
      assert.equal(cursor.status, phase === 'timeout' ? 'error' : 'ok');
    }
  }
  assert.deepEqual(hl, [initial, start, NOW - TEN_MIN, NOW - TEN_MIN]);
  assert.deepEqual(eth, [500, 100, 680, 680]);
});

test('短回看不伪称覆盖 90 天和全部，扩窗后恢复，资产发现失败保留已知贡献并降级', async t => {
  let now = NOW, discoveryFails = false;
  const runtime = openAnalytics({
    now: () => now, externalArbSpacingMs: 0, externalArbDbPath: ':memory:',
    configHyperliquidAddresses: [wallet],
    asset: { history: () => ({}), readExternalArbSources: async () => {
      if (discoveryFails) throw new Error('offline');
      return { evmWallets: [], hyperliquidAddresses: [], lighterAddresses: [], binance: null };
    } },
    externalArbFetcher: async (_url, init) => {
      const { type } = JSON.parse(String(init?.body));
      return Response.json(type === 'userFillsByTime' ? [{
        tid: 10, coin: 'xyz:STRC', px: '10', sz: '1', side: 'B',
        time: NOW - DAY, closedPnl: '5', fee: '1', feeToken: 'USDC',
      }] : []);
    },
  });
  t.after(() => runtime.drainClose());
  const coord = runtime.externalArb!;
  await coord.triggerSync({ lookbackDays: 30 });
  await coord.waitForIdle!();
  const first = await coord.readReport('30d');
  assert.equal(first.apyxOnchainRow.dataQuality, 'complete');
  assert.equal(first.report.windowStartMs, Date.parse('2026-11-20T00:00:00+08:00'));
  for (const kind of ['fills', 'twap', 'funding']) {
    const stream = first.report.syncState.streams.find(s => s.streamKey === `hl:${kind}:${addressHash(wallet)}`);
    assert.equal(stream?.coveredFromMs, first.report.windowStartMs);
  }
  assert.equal((await coord.readReport('90d')).apyxOnchainRow.dataQuality, 'partial');
  now += 60_000;
  await coord.triggerSync({ lookbackDays: 180 });
  await coord.waitForIdle!();
  assert.equal((await coord.readReport('90d')).apyxOnchainRow.dataQuality, 'complete');
  assert.equal((await coord.readReport('all')).apyxOnchainRow.dataQuality, 'partial');
  discoveryFails = true;
  const incomplete = await coord.readReport('90d');
  assert.equal(incomplete.apyxOnchainRow.dataQuality, 'partial');
  assert.equal(incomplete.apyxOnchainRow.netPnlUsd, 4);
  assert.ok(incomplete.report.warnings.some(w => w.includes('资产来源读取失败')));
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

test('#270 STRC 同步复用资产零仓快照，补齐成交后恢复，重启、缺页和撤权均不串用证据', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-strc-anchors-'));
  let now = NOW, revision = 'account-v1', deniedAt = 0, mode = 'no-snapshot';
  const sample = { scope: 'um' as const, revision, startedAt: NOW - 45 * DAY, completedAt: NOW - 45 * DAY + 10 };
  const trade = { id: 1, orderId: 123, symbol: 'STRCUSDT', side: 'SELL', positionSide: 'SHORT', price: '90', qty: '3',
    realizedPnl: '0', commission: '1', commissionAsset: 'USDT', time: NOW - 3 * DAY };
  const funding = { tranId: 2, symbol: 'STRCUSDT', incomeType: 'FUNDING_FEE', income: '8', asset: 'USDT', time: NOW - DAY };
  const open = () => openAnalytics({
    dataDir: dir, now: () => now, externalArbSpacingMs: 0,
    asset: {
      history: () => ({}),
      readExternalArbSources: async () => ({
        evmWallets: [], lighterAddresses: [], hyperliquidAddresses: [],
        binance: {
          credential: { apiKey: 'synthetic', apiSecret: 'synthetic' }, revision, deniedAt: () => deniedAt,
          readStrcZeroSnapshots() {
            if (mode === 'no-snapshot') throw new Error('snapshot unavailable');
            if (mode === 'revoked') deniedAt = now;
            return mode === 'empty' ? [] : [sample];
          },
        },
      }),
    },
    apyx: { views: {}, automatedArbDedupKeys: () => ({
      walletAddresses: new Set(), txHashes: new Set(), binanceOrderIds: new Set(),
    }) },
    externalArbFetcher: async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/apiRestrictions')) return Response.json({
        enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
        enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
        enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
      }, { headers: { date: new Date(now).toUTCString() } });
      if (u.hostname === 'papi.binance.com') return Response.json([]);
      const trades = u.pathname.endsWith('/userTrades');
      if (trades && mode === 'wrong-symbol') return Response.json([{ ...trade, symbol: 'OTHER', time: now }]);
      if (trades && mode === 'invalid-symbol') return Response.json({ code: -1121 }, { status: 400 });
      if (trades && mode === 'gap') return new Response('', { status: 503 });
      const row = trades ? trade : funding;
      return Response.json(row.time >= Number(u.searchParams.get('startTime'))
        && row.time <= Number(u.searchParams.get('endTime')) ? [row] : []);
    },
  });
  let runtime = open();
  t.after(async () => { await runtime.drainClose(); rmSync(dir, { recursive: true, force: true }); });
  const sync = async (phase: string, days: 30 | 90 = 90) => {
    mode = phase;
    now += 60_000;
    const coord = runtime.externalArb!;
    await coord.triggerSync({ scope: 'apyx-onchain-arb', lookbackDays: days });
    await coord.waitForIdle!();
    const { report } = await coord.readReport('7d');
    assert.doesNotMatch(JSON.stringify(report), /account-v[12]|zeroStartMs|readStrcZeroSnapshots/);
    return report.apyxOnchainArb.summary;
  };
  const missing = await sync('no-snapshot', 30);
  assert.equal(missing.tradeCount, 1, '缺少资产侧快照仍须保留可用成交');
  assert.equal(missing.netPnlUsd, null);
  assert.equal((await sync('zero', 30)).netPnlUsd, null, '快照在覆盖左界之前');
  assert.equal((await sync('empty')).netPnlUsd, 7, '原样本仍有效，补齐缺口后重新计算');
  await runtime.drainClose();
  runtime = open();
  assert.equal((await runtime.externalArb!.readReport('7d')).apyxOnchainRow.netPnlUsd, 7);
  const beforeFunding = await runtime.externalArb!.readReport('7d', NOW - 2 * DAY);
  assert.equal(beforeFunding.report.windowEndMs, NOW - 2 * DAY);
  assert.equal(beforeFunding.apyxOnchainRow.netPnlUsd, -1, '按调用方传入的同一截止时间读取');
  for (const phase of ['gap', 'wrong-symbol', 'invalid-symbol']) {
    assert.equal((await sync(phase)).netPnlUsd, null, phase);
    assert.equal((await sync('empty')).netPnlUsd, 7);
  }
  revision = 'account-v2';
  assert.equal((await sync('zero')).netPnlUsd, null, '拒用其他修订的样本');
  revision = 'account-v1';
  assert.equal((await sync('empty')).netPnlUsd, null, '换回原修订时也不残留先前样本');
  assert.equal((await sync('zero')).netPnlUsd, 7);
  assert.equal((await sync('revoked')).enabled, false, '在途撤权后整代失效');
  assert.equal((await sync('zero')).netPnlUsd, null, '重新核准后不得恢复撤权前的样本');
});

test('Binance 在途失效立即停止，拒权后的同修订恢复重读全窗，资产停用或撤权立即隐藏缓存', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-arb-revoke-'));
  let now = NOW, deniedAt = 0, mode = 'ok';
  const history: URL[] = [];
  const runtime = openAnalytics({
    dataDir: dir, now: () => now, externalArbSpacingMs: 0,
    asset: {
      history: () => ({}),
      readExternalArbSources: async () => ({
        evmWallets: [], lighterAddresses: [], hyperliquidAddresses: [],
        binance: {
          credential: { apiKey: 'synthetic', apiSecret: 'synthetic' }, revision: 'one', deniedAt: () => deniedAt,
        },
      }),
    },
    externalArbFetcher: async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/apiRestrictions')) return Response.json({
        enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
        enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
        enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
      }, { headers: { date: new Date(now).toUTCString() } });
      history.push(u);
      if (mode === 'prefixFailure') return new Response('', { status: 503 });
      if (mode === 'changed') deniedAt = Number.MAX_SAFE_INTEGER;
      if (mode === 'revoked') deniedAt = now;
      if (u.pathname.endsWith('/' + mode)) return Response.json({ code: -2014 }, { status: 401 });
      const inWindow = Number(u.searchParams.get('startTime')) <= NOW - DAY && Number(u.searchParams.get('endTime')) >= NOW - DAY;
      return Response.json(u.pathname.endsWith('/userTrades') && inWindow ? [{
        id: 123, orderId: 123, symbol: 'STRCUSDT', side: 'SELL', price: '10', qty: '1',
        realizedPnl: '2', commission: '1', commissionAsset: 'USDT', time: NOW - DAY,
      }] : []);
    },
  });
  const db = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(async () => { await runtime.drainClose(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const coord = runtime.externalArb!;
  const sync = async (phase: string, lookbackDays: 30 | 180 | 365 = 30) => {
    history.length = 0;
    mode = phase;
    now += 60_000;
    await coord.triggerSync({ scope: 'apyx-onchain-arb', lookbackDays });
    await coord.waitForIdle!();
  };
  await sync('ok');
  assert.ok((await coord.readReport('30d')).apyxOnchainRow.enabled);
  await sync('prefixFailure', 365);
  const goal = now - 365 * DAY;
  await sync('ok', 180);
  assert.ok(Number(history[0]!.searchParams.get('startTime')) > goal, '重试前缀之前先取得最新 STRC 成交');
  for (const scope of ['um', 'pm-um']) for (const stream of ['trades', 'funding']) {
    const key = `bn:${scope}:${stream}:STRCUSDT`;
    assert.equal(db.getCursor(key)?.coveredFromMs, goal);
    assert.equal(db.historyResume(key), undefined);
  }
  const disabled = openAnalytics({ dataDir: dir, now: () => now });
  try {
    assert.equal((await disabled.externalArb!.readReport('30d')).apyxOnchainRow.enabled, false);
  } finally { await disabled.drainClose(); }
  deniedAt = now + 1;
  assert.equal((await coord.readReport('30d')).apyxOnchainRow.enabled, false);
  await sync('ok');
  assert.equal(Number(history[0]!.searchParams.get('startTime')), Date.parse('2026-11-20T00:00:00+08:00'));
  for (const reason of ['userTrades', 'income', 'revoked', 'changed']) {
    const previous = db.getCursor('bn:pm-um:trades:STRCUSDT')!;
    await sync(reason, 365);
    if (reason === 'revoked' || reason === 'changed') assert.equal(history.length, 1);
    assert.equal(db.queryVenueFills('apyx-onchain-arb', null, now).length, 0);
    assert.equal(db.getCursor('bn:permissions:asset')?.status, 'permission_denied');
    assert.equal(db.getCursor(previous.streamKey), null);
    // 模拟升级前在拒权回执中残留旧日期的游标。
    db.upsertCursor({ ...previous, status: 'permission_denied' });
    if (reason === 'changed') deniedAt = 0;
    await sync('ok');
    assert.equal(Number(history[0]!.searchParams.get('startTime')), Date.parse('2026-11-20T00:00:00+08:00'));
    assert.ok((await coord.readReport('30d')).apyxOnchainRow.enabled);
  }
});

for (const [stream, endpoint] of [['trades', 'userTrades'], ['funding', 'income']] as const) {
  for (const failure of ['503', '429', 'timeout'] as const) {
    test(`PM-UM ${stream} 恢复后短窗遇 ${failure}，仅保存已读分段，随后补齐 180 天`, async t => {
      const store = new ExternalArbStore(':memory:');
      t.after(() => store.close());
      const key = `bn:pm-um:${stream}:STRCUSDT`;
      const starts: number[] = [];
      let now = NOW;
      const sync = async (days: number, phase: 'idle' | 'interrupt' | 'recover') => {
        const controller = new AbortController();
        starts.length = 0;
        await syncBinanceExternalArb({
          store, now: () => now, strategies: new Set(['apyx-onchain-arb']),
          lookbackStartMs: now - days * DAY, spacingMs: 0, credentialRev: 'same',
          credential: { apiKey: 'synthetic', apiSecret: 'synthetic' }, signal: controller.signal,
          fetcher: async url => {
            const u = new URL(String(url));
            if (u.pathname.endsWith('/apiRestrictions')) return Response.json({
              enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
              enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
              enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
            }, { headers: { date: new Date(now).toUTCString() } });
            if (u.pathname === '/papi/v1/um/' + endpoint) {
              starts.push(Number(u.searchParams.get('startTime')));
              if (phase === 'idle') return Response.json({ code: -2015 }, { status: 401 });
              if (phase === 'interrupt') {
                if (failure === '429') return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
                if (starts.length === 2) {
                  if (failure === 'timeout') {
                    controller.abort(new DOMException('timeout', 'TimeoutError'));
                    throw controller.signal.reason;
                  }
                  return new Response('', { status: 503 });
                }
              }
            }
            return Response.json([]);
          },
        });
      };
      await sync(180, 'idle');
      assert.equal(store.getCursor(key)?.status, 'idle');
      store.saveHistoryResume(key, { fromMs: now - 365 * DAY, untilMs: now - 180 * DAY, frontier: now - 250 * DAY, page: '' });
      now += TEN_MIN;
      await sync(30, 'interrupt');
      const partial = store.getCursor(key)!;
      assert.equal(starts[0], now - 30 * DAY);
      assert.equal(partial.status, failure === '429' ? 'rate_limited' : failure === '503' ? 'error' : 'partial');
      assert.equal(partial.coveredFromMs, failure === '429' ? 0 : now - 30 * DAY);
      assert.equal(partial.cursorMs, failure === '429' ? 0 : now - 23 * DAY - 1);
      assert.equal(store.historyResume(key), undefined);
      now = Math.max(now + TEN_MIN, partial.cooldownUntil + 1);
      await sync(180, 'recover');
      assert.equal(starts[0], now - 180 * DAY);
      assert.equal(store.getCursor(key)?.status, 'ok');
      assert.equal(store.getCursor(key)?.coveredFromMs, now - 180 * DAY);
      assert.equal(store.getCursor(key)?.cursorMs, now);
    });
  }
}

test('PM-UM 由未开通恢复，旧 ANT 空闲记录不能遮住 STRC 的短窗缺口', async t => {
  let now = NOW, unavailable = true;
  const starts: number[] = [];
  const runtime = openAnalytics({
    externalArbDbPath: ':memory:', now: () => now, externalArbSpacingMs: 0,
    asset: {
      history: () => ({}),
      readExternalArbSources: async () => ({
        evmWallets: [], lighterAddresses: [], hyperliquidAddresses: [],
        binance: { credential: { apiKey: 'synthetic', apiSecret: 'synthetic' }, revision: 'same' },
      }),
    },
    externalArbFetcher: async url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/apiRestrictions')) return Response.json({
        enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false,
        enableWithdrawals: false, enableInternalTransfer: false, enableVanillaOptions: false,
        enableMargin: false, permitsUniversalTransfer: false, enablePortfolioMarginTrading: false,
      }, { headers: { date: new Date(now).toUTCString() } });
      if (u.hostname === 'papi.binance.com') {
        if (unavailable) return Response.json({ code: -2015 }, { status: 401 });
        if (u.searchParams.get('symbol') === 'ANTUSDT') starts.push(Number(u.searchParams.get('startTime')));
        if (u.pathname.endsWith('/userTrades') && u.searchParams.get('symbol') === 'STRCUSDT'
            && Number(u.searchParams.get('startTime')) <= NOW - DAY && Number(u.searchParams.get('endTime')) >= NOW - DAY) {
          return Response.json([{
            id: 123, orderId: 123, symbol: 'STRCUSDT', side: 'SELL', price: '10', qty: '1',
            realizedPnl: '2', commission: '1', commissionAsset: 'USDT', time: NOW - DAY,
          }]);
        }
      }
      return Response.json([]);
    },
  });
  t.after(() => runtime.drainClose());
  const coord = runtime.externalArb!;
  await coord.triggerSync();
  await coord.waitForIdle!();
  const before = (await coord.readReport('90d')).report.syncState.streams;
  assert.ok(before.some(s => s.streamKey === 'bn:pm-um:trades:ANTUSDT' && s.status === 'idle'));
  now += 60_000;
  unavailable = false;
  await coord.triggerSync({ scope: 'apyx-onchain-arb', lookbackDays: 30 });
  await coord.waitForIdle!();
  assert.equal((await coord.readReport('90d')).apyxOnchainRow.dataQuality, 'partial');
  now += 60_000;
  await coord.triggerSync();
  await coord.waitForIdle!();
  assert.equal(starts[0], now - 180 * DAY);
  assert.equal((await coord.readReport('90d')).apyxOnchainRow.dataQuality, 'complete');
});
