// Spawned with Node's module-mock flag. The Linux account lock is replaced only in this isolated fixture.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBookOperations } from '../../src/market/books.ts';
import type { Executor } from '../../src/executor.ts';
import type { FetchLike } from '../../src/live/http.ts';
import type { OilRuntime } from '../../src/service/oil.ts';
import { parseServiceConfig, parseServiceSecrets } from '../../src/service/config.ts';
import { FakeBinance, KEY, SECRET, symbolInfo } from '../live-fake-binance.ts';

test('startService wires late collector and independent checks in local and split-market modes', async t => {
  const offline = async (): Promise<never> => { throw new Error('offline'); };
  t.mock.method(globalThis, 'fetch', offline);
  const setup = await import('../../src/live/setup.ts');
  t.mock.module(new URL('../../src/live/setup.ts', import.meta.url), { namedExports: { ...setup, holdAccountLocks: async () => ({ release() {} }) } });

  const oilService = await import('../../src/service/oil.ts');
  let oil!: OilRuntime, executor!: Executor;
  t.mock.module(new URL('../../src/service/oil.ts', import.meta.url), { namedExports: { ...oilService,
    oilViews(...args: Parameters<typeof oilService.oilViews>) { [oil, executor] = args; return oilService.oilViews(...args); },
  } });
  const monitor = await import('../../src/service/monitor.ts');
  let collector: ReturnType<typeof monitor.openMonitor>['perpetual'] = null;
  let mode: 'none' | 'live' | 'expired' | 'broken' = 'none';
  let failOpen = false;
  t.mock.module(new URL('../../src/service/monitor.ts', import.meta.url), { namedExports: { ...monitor,
    openMonitor(...[config, dir, options]: Parameters<typeof monitor.openMonitor>) {
      if (failOpen) throw new Error('monitor fixture unavailable');
      const runtime = monitor.openMonitor(config, dir, { ...options, perpetualOptions: { exchanges: [], fxRefreshMs: 0 } });
      collector = runtime.perpetual;
      if (collector) t.mock.method(collector, 'book', () => {
        if (!collector?.running()) return null;
        if (mode === 'broken') throw new Error('collector lookup failed');
        return mode === 'none' ? null : { bid: 71, ask: 71.2, multiplier: 1, at: Date.now() - (mode === 'expired' ? 4_000 : 0) };
      });
      return runtime;
    },
  } });
  let bookReads = 0, ipcReads = 0, writeAttempts = 0, failRest = false;
  const venue = new FakeBinance();
  Object.defineProperty(venue, 'clock', { get: Date.now });
  const symbols = ['CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT'];
  venue.info = symbols.map(symbol => symbolInfo({ symbol }));
  const rest: FetchLike = async (url, init) => {
    const parsed = new URL(url);
    if (init.method !== 'GET') { writeAttempts++; throw new Error('fixture intercepted a write'); }
    if (parsed.pathname.endsWith('/ticker/bookTicker')) {
      bookReads++;
      if (failRest) return new Response(null, { status: 503 });
      return Response.json({ symbol: parsed.searchParams.get('symbol'), bidPrice: '70.10', askPrice: '70.12', bidQty: '1', askQty: '2', time: Date.now() });
    }
    return venue.fetch(url, init);
  };
  const books = createBookOperations(rest), ipc = await import('../../src/market/ipc.ts');
  t.mock.module(new URL('../../src/market/ipc.ts', import.meta.url), { namedExports: { ...ipc, createMarketClient: () => ({
    epoch: () => 'fixture', stream: () => () => {}, close() {},
    async call(op: string, input: unknown, signal: AbortSignal) {
      if (op !== 'books.quote') return offline();
      ipcReads++; return books.call(op, input, signal);
    },
  }) } });
  const { startService } = await import('../../src/service/main.ts');
  const app = { index: Buffer.from('<!doctype html><title>fixture</title>'), assets: new Map() };
  const secrets = parseServiceSecrets({ accounts: {}, binance: { apiKey: KEY, apiSecret: SECRET } }, [], ['binance']);
  for (const scenario of ['unconfigured', 'unavailable', 'local', 'ipc']) {
    await t.test(scenario, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'tp-service-books-'));
      writeFileSync(join(dir, 'environment'), 'mainnet\n');
      failOpen = scenario === 'unavailable';
      mode = 'none'; failRest = false; ipcReads = 0;
      const config = parseServiceConfig({ secretsFile: '/fixture/secrets.json',
        oil: { accounts: [{ venue: 'binance', accountId: '123456789', accountMode: 'standard', credentialVersion: 1 }] },
        ...(scenario === 'unconfigured' ? {} : { monitor: { perpetual: {} } }) });
      let service: Awaited<ReturnType<typeof startService>> | undefined;
      try {
        service = await startService({ config, secrets, dir, app, port: 0, oilFetch: rest, fetchImpl: offline, notifyFetch: offline, monitorFetch: offline,
          updateFetch: offline, mevOptions: { fetchImpl: offline }, ...(scenario === 'ipc' ? { marketSocketPath: 'fixture' } : {}) });
        const refresh = () => Promise.all([oil.market.refreshQuotes(), oil.hynix.refreshQuotes()]);
        const rows = () => [...oil.market.view().books, ...oil.hynix.view().books];
        const check = async (source: 'pushed' | 'rest') => {
          const before = rows();
          await refresh();
          const current = rows();
          assert.deepEqual(current.map(row => row.symbol), symbols.slice(0, 4));
          for (const [i, row] of current.entries()) {
            assert.deepEqual([row.source, row.error], [source, null], row.symbol);
            assert.ok(row.receivedAt! >= (before[i]!.receivedAt ?? 0));
          }
        };
        await check('rest');
        mode = 'live';
        if (scenario === 'unconfigured' || failOpen) { await check('rest'); return; }
        assert.ok(collector);
        collector.start();
        await check('pushed');
        collector.stop();
        await check('rest');
        collector.start();
        for (const failure of ['expired', 'none', 'broken'] as const) { mode = failure; await check('rest'); }
        mode = 'live'; await check('pushed');
        const intent = { market: 'oil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
          legs: [{ venue: 'binance', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels: '1' },
            { venue: 'binance', symbol: 'CLUSDT', side: 'long', orderType: 'market', barrels: '1' }] };
        failRest = true;
        const hynixReads = bookReads;
        await assert.rejects(executor.preview({ ...intent, market: 'hynix', legs: [
          { venue: 'binance', symbol: 'SKHYUSDT', side: 'short', orderType: 'market', notional: '1000' },
          { venue: 'binance', symbol: 'SKHYNIXUSDT', side: 'long', orderType: 'market', notional: '1000' },
        ] }, 'hynix-book-fixture'));
        assert.ok(bookReads > hynixReads, '海力士预览重新读盘口');
        const before = bookReads;
        await assert.rejects(executor.preview(intent, 'book-fixture-001'));
        assert.ok(bookReads > before, '预览重新读盘口');
        failRest = false;
        const preview = await executor.preview(intent, 'book-fixture-001');
        const job = executor.confirm({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, 'book-fixture-001');
        failRest = true;
        const confirmed = bookReads;
        await executor.tickJobs();
        assert.ok(bookReads > confirmed, '发送前重新读盘口');
        assert.equal(executor.jobView(job.job.id).legs[0]!.filledQuantity, '0');
        assert.equal(writeAttempts, 0);
        assert.equal(ipcReads > 0, scenario === 'ipc');
        mode = 'broken';
        await refresh();
        assert.ok(rows().every(row => row.error && row.failedAt !== null));
      } finally {
        if (service) { await service.shutdown(); await service.done; }
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
