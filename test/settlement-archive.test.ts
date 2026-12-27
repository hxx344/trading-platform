import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { createSettlementCollector } from '../src/monitor/settlement-collector.ts';
import { blankCheckpoint, DAY, openSettlementStore, SETTLEMENT_BUSY_TIMEOUT_MS, SETTLEMENT_FILE } from '../src/monitor/settlement-store.ts';
import { openPerpetualCache, PERPETUAL_CACHE_FILE } from '../src/monitor/perpetual-cache.ts';
import { perpetualPriceIdentity } from '../src/vendor/perpetual-price-history.ts';
import { createPerpetualFundingReader } from '../src/vendor/perpetual-funding-reader.mjs';
import { fundingWindowTotal } from '../src/vendor/perpetual-funding-history.ts';
import { parseServiceConfig } from '../src/service/config.ts';
import { closeMonitor, openMonitor, settleMonitor, stopMonitor } from '../src/service/monitor.ts';
import { withTempDir } from './helpers/temp-dir.ts';
import { createPerpetualOptions, HOUR, offlineFetch, until } from './helpers/monitor-perpetual.ts';

const NOW = Date.UTC(2026, 11, 17);
const market = { id: 'binance:BTCUSDT', exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', fundingIntervalHours: 1 };
const rows = (from: number, to: number) => Array.from({ length: Math.floor((to - from) / HOUR) + 1 },
  (_, i) => ({ time: from + HOUR * i, rate: 0 }));

test('服务端目录收到后自动采集，同所不同计价合约不合并；无需页面，停采后关闭归档', () =>
  withTempDir('tp-settlement-wire-', async dir => {
    const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
    const reads: string[] = [];
    const options = createPerpetualOptions({
      exchanges: [{ id: 'binance', name: 'Binance', kind: 'cex' }],
      discover: async () => [market, { ...market, id: 'binance:BTCUSDC', symbol: 'BTCUSDC', quoteCurrency: 'USDC' }],
      fundingHistory: { async fetchImpl(input) {
        const symbol = new URL(input).searchParams.get('symbol')!;
        reads.push(symbol);
        return Response.json([{ symbol, fundingTime: Math.floor(Date.now() / HOUR) * HOUR, fundingRate: '0' }]);
      } },
    });
    const runtime = openMonitor(config, dir, { fundingArchive: true, fetchImpl: offlineFetch, perpetualOptions: options, log() {} });
    try {
      const monitor = runtime.perpetual!;
      monitor.start();
      await until(() => reads.length >= 2, '两种计价的自动回补');
      assert.deepEqual(new Set(reads), new Set(['BTCUSDT', 'BTCUSDC']));
      assert.equal(monitor.fundingProgress()?.archive?.size, 2);
      assert.equal(monitor.fundingProgress()?.catalogs?.get('binance'), true);
      assert.equal(monitor.fundingArchive!(market.id)!.records.length, 1);
      stopMonitor(runtime);
      await settleMonitor(runtime);
      assert.equal(monitor.fundingProgress(), null);
    } finally { stopMonitor(runtime); closeMonitor(runtime); }
  }));

test('独立库打不开继续提供行情，明确回报归档暂停', () => withTempDir('tp-settlement-off-', async dir => {
  mkdirSync(join(dir, SETTLEMENT_FILE));
  const config = parseServiceConfig({ secretsFile: '/secrets', monitor: { perpetual: {} } }).monitor!;
  const runtime = openMonitor(config, dir, { fundingArchive: true, fetchImpl: offlineFetch, perpetualOptions: createPerpetualOptions(), log() {} });
  try {
    runtime.perpetual!.start();
    assert.equal(runtime.perpetual!.fundingArchive, undefined);
    assert.match(runtime.perpetual!.fundingProgress()!.storageError!, /永久归档无法打开/);
  } finally { stopMonitor(runtime); await settleMonitor(runtime); closeMonitor(runtime); }
}));

test('原 SQLite 热缓存以外的历史按身份导入一次，查到更早历史不会被原缓存裁掉', () =>
  withTempDir('tp-settlement-import-', async dir => {
    const cache = openPerpetualCache(join(dir, PERPETUAL_CACHE_FILE));
    const store = openSettlementStore(join(dir, SETTLEMENT_FILE));
    const identity = perpetualPriceIdentity(market), coverage = { from: NOW - 32 * DAY, to: NOW };
    const requests: number[] = [];
    const service = createSettlementCollector({ store, cache, quotes: new Map(), clock: () => NOW,
      getMarket: () => market, reader: async (_market, { from, to }) => { requests.push(to); return rows(from, to); } });
    try {
      cache.saveFundingHistory({ key: market.id, identity, market, lastAccessAt: NOW - DAY,
        value: { ...market, key: market.id, identity, coverage, records: rows(coverage.from, NOW), status: 'ready' } });
      for (let i = 0; i < 501; i++) cache.saveFundingHistory({ key: 'other:' + i, lastAccessAt: NOW });
      assert.ok(!cache.loadFundingHistory().some(r => r.key === market.id));
      service.start();
      service.catalog('binance', new Map([[market.symbol, market]]));
      await until(() => service.progress()?.archive?.get(market.id)?.covered30d === true, '导入已有历史');
      await service.collect();
      assert.deepEqual(requests, [coverage.from]);
      const saved = store.load(identity, null)!;
      assert.equal(saved.state.count, 36 * 24 + 1);
      assert.equal(store.records(saved.id, NOW - 36 * DAY, NOW - 35 * DAY).length, 25);
      assert.equal(service.fundingArchive(market.id, true)?.records.length, 32 * 24 + 1);
    } finally { await service.stop(); store.close(); cache.close(); }
  }));

test('无历史行的旧缓存仍迁移有效主机冷却，冷却前不请求', async () => {
  let now = NOW, calls = 0;
  const store = openSettlementStore(':memory:');
  const cache = { loadFundingHistory: () => [{ key: market.id, market, identity: perpetualPriceIdentity(market),
    lastAccessAt: NOW, hostRetryAt: NOW + 120_000, value: {} }] };
  const service = createSettlementCollector({ store, cache, quotes: new Map(), clock: () => now,
    getMarket: () => market, reader: async () => { calls++; return []; } });
  try {
    service.start();
    service.catalog(market.exchange, new Map([[market.symbol, market]]));
    await service.collect();
    assert.equal(calls, 0);
    assert.equal(store.cooldowns().get('binance'), NOW + 120_000);
    now += 120_000;
    await service.collect();
    assert.equal(calls, 1);
  } finally { await service.stop(); store.close(); }
});

test('Bitget 新增两笔造成翻页重叠，边界以外的重复笔冲突也拒收整页', async () => {
  let now = NOW, conflict = true;
  const target = { ...market, exchange: 'bitget', id: 'bitget:BTCUSDT' };
  const store = openSettlementStore(':memory:');
  const reader = createPerpetualFundingReader({ clock: () => now, fetchImpl: async url => {
    const page = Number(new URL(url).searchParams.get('pageNo'));
    return Response.json({ code: '00000', data: Array.from({ length: 100 }, (_, i) => ({
      symbol: target.symbol, fundingTime: NOW - ((page - 1) * 98 + i) * HOUR,
      fundingRate: page === 2 && !i && conflict ? '0.0002' : '0.0001',
    })) });
  } });
  const service = createSettlementCollector({ store, reader, clock: () => now, getMarket: () => target, quotes: new Map() });
  try {
    service.start();
    service.catalog('bitget', new Map([[target.symbol, target]]));
    await service.collect();
    now += 1_000;
    await service.collect();
    const progress = () => service.progress()!.archive!.get(target.id)!;
    assert.partialDeepStrictEqual(progress(), { records: 100, state: 'error' });
    conflict = false;
    now += 61_000;
    await service.collect();
    assert.partialDeepStrictEqual(progress(), { records: 198, state: 'waiting' });
  } finally { await service.stop(); store.close(); }
});

test('Bitget 第 33 页从已提交游标恢复；空续页复核后标受限并在次日重新探测', () =>
  withTempDir('tp-settlement-pages-', async dir => {
    let now = NOW, count = 3300;
    const target = { ...market, exchange: 'bitget', id: 'bitget:BTCUSDT' };
    const clock = () => now, pages: number[] = [];
    const reader = createPerpetualFundingReader({ clock, fetchImpl: async url => {
      const page = Number(new URL(url).searchParams.get('pageNo'));
      pages.push(page);
      return Response.json({ code: '00000', data: Array.from({ length: Math.max(0, Math.min(100, count - (page - 1) * 100)) }, (_, i) => ({
        symbol: target.symbol, fundingTime: NOW - ((page - 1) * 100 + i) * HOUR, fundingRate: '0.0001',
      })) });
    } });
    const open = () => {
      const store = openSettlementStore(join(dir, SETTLEMENT_FILE));
      const service = createSettlementCollector({ store, reader, clock, getMarket: () => target, quotes: new Map() });
      service.start();
      service.catalog('bitget', new Map([[target.symbol, target]]));
      return { store, service };
    };
    let { store, service } = open();
    async function step(ms = 1000) { now += ms; await service.collect(); }
    const progress = () => service.progress()!.archive!.get(target.id)!;
    try {
      for (let page = 1; page <= 32; page++) await step();
      assert.equal(progress().records, 3200);
      await service.stop(); store.close();
      ({ store, service } = open());
      await step();
      assert.equal(pages.at(-1), 33);
      assert.equal(progress().records, 3300);
      await step();
      assert.equal(progress().boundary, null);
      await step(61_000);
      assert.partialDeepStrictEqual(progress(), { boundary: 'limit', covered30d: true, remaining: 0 });
      count = 3400;
      await step(DAY);
      await step();
      assert.ok(progress().records >= 3400);
      assert.equal(progress().boundary, null);
    } finally { await service.stop(); store.close(); }
  }));

test('新上市与未知上市合约区分空读、短历史和零费率，深层失败不阻断尾部增量', async () => {
  let now = NOW, errors = true;
  const store = openSettlementStore(':memory:');
  const service = createSettlementCollector({ store, clock: () => now, getMarket: () => market, quotes: new Map(),
    async reader(_market, { from, to }) {
      if (errors && from < NOW - 4 * DAY) throw Error('offline');
      return rows(Math.max(NOW - 4 * DAY, Math.ceil(from / HOUR) * HOUR), to);
    } });
  try {
    service.start();
    service.catalog(market.exchange, new Map([[market.symbol, market]]));
    async function step(ms: number) { now += ms; await service.collect(); }
    const progress = () => service.progress()!.archive!.get(market.id)!;
    await step(0);
    await step(1_000);
    assert.equal(progress().state, 'error');
    assert.equal(service.fundingArchive(market.id)!.status, 'ready');
    await step(HOUR + 60_000);
    assert.equal(progress().records, 98);
    errors = false;
    await step(1000);
    assert.equal(progress().boundary, null);
    for (let i = 0; i < 4; i++) await step(61_000);
    assert.partialDeepStrictEqual(progress(), { boundary: 'limit', remaining: 0, covered30d: false, records: 98 });
  } finally { await service.stop(); store.close(); }
});

test('首段空读不当作成功，仍能接入更早历史；已知上市日丢失时不复用旧代次', async () => {
  let now = NOW;
  let current: typeof market & { listedAt?: number } = market;
  const store = openSettlementStore(':memory:');
  const service = createSettlementCollector({ store, clock: () => now, getMarket: () => current, quotes: new Map(),
    async reader(m, { from, to }) {
      if (m.listedAt == null && from > NOW - 5 * DAY) return [];
      return rows(Math.ceil(from / HOUR) * HOUR, to);
    } });
  const discover = () => service.catalog(market.exchange, new Map([[current.symbol, current]]));
  try {
    service.start();
    discover();
    await service.collect();
    assert.equal(service.fundingArchive(market.id)!.coverage, null);
    now += 61_000;
    await service.collect();
    now += 1_000;
    await service.collect();
    assert.ok(service.progress()!.archive!.get(market.id)!.records > 0);
    assert.equal(service.fundingArchive(market.id)!.status, 'pending');
    assert.equal(service.fundingArchive(market.id)!.error, '');
    const pending = service.fundingArchive(market.id)!;
    const failed = { ...pending, status: 'error' as const, coverage: null, error: '历史读取失败' };
    assert.equal(fundingWindowTotal(pending, pending, 24, now).status, 'pending');
    for (const total of [fundingWindowTotal(pending, failed, 24, now), fundingWindowTotal(failed, pending, 24, now)]) {
      assert.partialDeepStrictEqual(total, { status: 'error', reason: failed.error, netPercent: null });
    }
    assert.equal(service.progress()!.archive!.get(market.id)!.covered30d, false);
    current = { ...market, listedAt: NOW - DAY };
    discover();
    now += 1_000;
    await service.collect();
    assert.equal(service.fundingArchive(market.id)!.records.length, 25);
    current = market;
    discover();
    assert.equal(service.fundingArchive(market.id), undefined);
    assert.equal(service.progress()!.archive!.get(market.id)!.state, 'unavailable');
  } finally { await service.stop(); store.close(); }
});

test('P2-2: settlement-store 执行空闲 WAL 检查点与 10 分钟定时检查点后 PRAGMA busy_timeout 恒为 25ms', t =>
  withTempDir('tp-settlement-checkpoint-', async dir => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const store = openSettlementStore(join(dir, SETTLEMENT_FILE));
    try {
      assert.equal(SETTLEMENT_BUSY_TIMEOUT_MS, 25);
      assert.equal(store.pragmaSummary().busyTimeoutMs, 25);
      assert.equal(store.pragmaSummary().journalSizeLimitBytes, 4_194_304);

      const cp = { ...blankCheckpoint(), from: NOW - HOUR, to: NOW };
      const committed = store.commit(
        { id: 0, identity: 'binance:BTCUSDT:USDT', listedAt: null, host: 'binance' },
        cp,
        [{ time: NOW - HOUR, rate: 0.0001 }, { time: NOW, rate: 0.0002 }],
        NOW,
      );
      const manualRes = store.checkpointPassive();
      assert.equal(manualRes.ok, true);
      assert.ok(manualRes.logFrames > 0 && manualRes.checkpointedFrames === manualRes.logFrames, '须实际进入空闲 TRUNCATE 检查点分支');
      assert.equal(store.pragmaSummary().busyTimeoutMs, 25, '手动检查点后 busy_timeout 须恢复为 25ms 而非 2000ms');

      store.commit(
        { id: committed.id, identity: 'binance:BTCUSDT:USDT', listedAt: null, host: 'binance' },
        { ...committed.state, to: NOW + HOUR },
        [{ time: NOW + HOUR, rate: 0.0003 }],
        NOW + HOUR,
      );
      t.mock.timers.tick(10 * 60_000);
      assert.equal(store.pragmaSummary().busyTimeoutMs, 25, '10 分钟定时检查点后 busy_timeout 仍须保持 25ms');
    } finally {
      store.close();
    }
  }));
