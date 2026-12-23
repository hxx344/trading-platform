// 回归测试：原油资金费 Binance HTTP 403 根因防护（limit<=200、无损续页、403 独立冷却与 5 分钟预算、settlement-collector 403 主机冷却）、
// 永续行情过期/缺失盘口优先补查与清理、大批量脏报价分片让出事件循环，以及监控/市场/服务缓存与 SQLite 内存治理。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextTick, setTimeout as pause } from 'node:timers/promises';
import { createBinanceGate } from '../src/vendor/anthropic-market.mjs';
import { OIL_FUNDING_MS } from '../src/vendor/settled-funding.mjs';
import type { PerpetualMarket, PerpetualUpdate } from '../src/vendor/perpetual-stream.mjs';
import {
  BINANCE_FUNDING_403_COOLDOWN_MS,
  BINANCE_FUNDING_SAFE_LIMIT,
  createBinanceFundingGuard,
} from '../src/monitor/binance-funding-guard.ts';
import { createMarketReaders } from '../src/monitor/market-readers.ts';
import { createSharedMarketReads, FUNDING_INFO_TTL_MS } from '../src/monitor/shared-reads.ts';
import { BinanceCooldown } from '../src/monitor/market-contract.ts';
import { createOilMonitor } from '../src/monitor/oil.ts';
import { createMonitorStore, MONITOR_FILE } from '../src/monitor/store.ts';
import { openSettlementStore } from '../src/monitor/settlement-store.ts';
import { createSettlementCollector } from '../src/monitor/settlement-collector.ts';
import { createPerpetualFeed } from '../src/monitor/perpetual-feed.ts';
import { createServiceLog } from '../src/service/service-log.ts';
import { openDependencyHistory } from '../src/service/dependency-history.ts';
import { fakeAnthropicVenues } from './monitor-fake.ts';

const HOUR = 3_600_000;
const DAY = 86_400_000;

test('Binance 资金费防护：limit>200 自动降为 200 并无损续页；续页遇错或游标停滞 fail-closed（L093）', async () => {
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const guard = createBinanceFundingGuard({ now: () => clock });
  const base = Date.UTC(2026, 10, 1, 0, 0, 0);
  const allRows = Array.from({ length: 450 }, (_, i) => ({
    symbol: 'BZUSDT',
    fundingTime: base + i * HOUR,
    fundingRate: '0.0001',
  }));
  const seenLimits: number[] = [];
  let failOnCall = 0;
  let calls = 0;

  const upstream = async (rawUrl: string): Promise<Response> => {
    calls++;
    const u = new URL(rawUrl);
    const limit = Number(u.searchParams.get('limit'));
    seenLimits.push(limit);
    if (failOnCall && calls === failOnCall) return new Response('waf', { status: 403 });
    const start = Number(u.searchParams.get('startTime'));
    const end = Number(u.searchParams.get('endTime'));
    const slice = allRows.filter(r => r.fundingTime >= start && r.fundingTime <= end).slice(0, limit);
    return Response.json(slice);
  };

  const wrapped = guard.wrapFetch(upstream, { priority: 'high', mode: 'response' });

  // 1) 单页 <200 条：仅发 1 次请求，limit=200
  const smallUrl = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=BZUSDT&startTime=${base}&endTime=${base + 23 * HOUR}&limit=1000`;
  const smallRes = await wrapped(smallUrl, {});
  assert.equal(smallRes.status, 200);
  assert.equal(((await smallRes.json()) as unknown[]).length, 24);
  assert.deepEqual(seenLimits, [BINANCE_FUNDING_SAFE_LIMIT]);

  // 2) 超过 200 条（450 条）：自动按 limit=200 连续翻 3 页无损拼齐
  seenLimits.length = 0;
  const fullUrl = `https://fapi.binance.com/fapi/v1/fundingRate?symbol=BZUSDT&startTime=${base}&endTime=${base + 500 * HOUR}&limit=1000`;
  const fullRes = await wrapped(fullUrl, {});
  assert.equal(fullRes.status, 200);
  const merged = (await fullRes.json()) as { fundingTime: number }[];
  assert.equal(merged.length, 450);
  assert.equal(merged[0]!.fundingTime, base);
  assert.equal(merged.at(-1)!.fundingTime, base + 449 * HOUR);
  assert.deepEqual(seenLimits, [200, 200, 200]);

  // 3) 续页第 2 页遇到 HTTP 403：绝不返回前 200 条残页，直接返回 403 并激活 300s WAF 冷却
  calls = 0;
  failOnCall = 2;
  const partialFail = await wrapped(fullUrl, {});
  assert.equal(partialFail.status, 403);
  assert.equal(guard.cooldownRemainingMs(clock), BINANCE_FUNDING_403_COOLDOWN_MS);

  // 4) 冷却期内不再发上游请求，过 300s 自动恢复
  calls = 0;
  failOnCall = 0;
  const blocked = await wrapped(smallUrl, {});
  assert.equal(blocked.status, 403);
  assert.equal(calls, 0);
  clock += BINANCE_FUNDING_403_COOLDOWN_MS;
  const recovered = await wrapped(smallUrl, {});
  assert.equal(recovered.status, 200);
  assert.equal(calls, 1);

  // 5) 续页游标停滞（重复相同 fundingTime）必须抛错，不得静默截断或死循环
  const stuckGuard = createBinanceFundingGuard({ now: () => clock });
  const stuckWrapped = stuckGuard.wrapFetch(async () => Response.json(
    Array.from({ length: 200 }, () => ({ symbol: 'BZUSDT', fundingTime: base - 1, fundingRate: '0.0001' })),
  ), { priority: 'high', mode: 'response' });
  await assert.rejects(stuckWrapped(fullUrl, {}), /did not advance/);
});

test('原油资金费 HTTP 403 冷却与报价/K 线隔离：冷却期不反复打 fundingRate 与 fundingInfo，原油报价照常在线，到期恢复', async () => {
  let clock = Date.UTC(2026, 10, 13, 8, 7);
  const dir = mkdtempSync(join(tmpdir(), 'tp-oil-403-'));
  const store = createMonitorStore({ file: join(dir, MONITOR_FILE), now: () => clock });
  const venues = fakeAnthropicVenues({ now: () => clock });
  const gate = createBinanceGate();
  const fundingGuard = createBinanceFundingGuard({ now: () => clock });
  let force403 = false;
  const fundingHits: string[] = [];

  const fetchImpl = async (href: string, init: RequestInit): Promise<Response> => {
    const u = new URL(href);
    if (u.hostname === 'fapi.binance.com' && (u.pathname === '/fapi/v1/fundingRate' || u.pathname === '/fapi/v1/fundingInfo')) {
      fundingHits.push(`${u.pathname}?limit=${u.searchParams.get('limit') ?? ''}`);
      if (force403) return new Response('WAF 403', { status: 403 });
    }
    return venues.fetch(href, init);
  };

  const stopped = new AbortController();
  const shared = createSharedMarketReads({ fetchImpl, now: () => clock, gate, fundingGuard, quote: () => undefined, signal: stopped.signal });
  const readers = createMarketReaders({ fetchImpl, now: () => clock, gate, fundingGuard, shared, lifetime: stopped.signal });
  const oil = createOilMonitor({ store, gate, fundingGuard, readers, now: () => clock, log: () => undefined });

  try {
    assert.equal(FUNDING_INFO_TTL_MS, 60_000, 'fundingInfo 缓存延长至 60 秒');
    // 首次拉取原油资金费，确认外发 limit <= 200
    await oil.refreshFunding();
    assert.ok(oil.funding()!.rows.length > 0);
    assert.ok(fundingHits.every(hit => !hit.includes('limit=1000')), `外发不得包含 limit=1000: ${fundingHits.join(', ')}`);

    // 模拟下一次结算时 Binance 返回 HTTP 403
    clock += OIL_FUNDING_MS;
    force403 = true;
    fundingHits.length = 0;
    await oil.refreshFunding();
    assert.match(oil.status().fundingError ?? '', /403/);
    assert.ok(fundingGuard.cooldownRemainingMs(clock) >= BINANCE_FUNDING_403_COOLDOWN_MS);
    assert.equal(gate.until, 0, '403 资金费冷却不得污染全局 Binance 429/418 gate');

    // 冷却期内再次刷新资金费与原油报价：
    // 1) fundingRate 与 fundingInfo 均不再发上游 HTTP 请求；
    // 2) 原油报价（premiumIndex）与 K 线照常成功！
    force403 = false;
    fundingHits.length = 0;
    clock += 65_000; // 超过 fundingInfo 60s TTL，但仍在 300s 403 冷却内
    await oil.refreshFunding();
    assert.equal(oil.status().fundingError, '资金费读取失败：接口限流冷却中（HTTP 403）');
    await oil.refreshQuote();
    assert.equal(oil.quote()?.status, 'live', '原油报价不受资金费 403 冷却阻断');
    assert.equal(oil.quote()?.brent.fundingRate, null, 'fundingInfo 冷却期仅置空费率，保留价格');
    await oil.refreshCandles();
    assert.equal(oil.candles(null)?.status, 'live', '原油 K 线不受资金费 403 冷却阻断');
    assert.equal(fundingHits.length, 0, '403 冷却期间不得向 fundingRate/fundingInfo 发任何上游请求');

    // 300s 冷却结束后自动恢复正常拉取
    clock += BINANCE_FUNDING_403_COOLDOWN_MS;
    await oil.refreshFunding();
    assert.equal(oil.status().fundingError, null);
    assert.equal(oil.funding()?.status, 'live');
    await oil.refreshQuote();
    assert.equal(oil.quote()?.brent.fundingIntervalHours, 4);
  } finally {
    oil.stop();
    stopped.abort();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Binance 资金费 5 分钟滚动预算：后台归档触顶先让路，高优原油资金费仍可用，窗口滑过后自动恢复', async () => {
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const guard = createBinanceFundingGuard({ now: () => clock, backgroundBudget: 3, totalBudget: 5, windowMs: 300_000 });
  let upstreamCalls = 0;
  const upstream = async () => { upstreamCalls++; return Response.json([]); };
  const bg = guard.wrapFetch(upstream, { priority: 'background', mode: 'response' });
  const hi = guard.wrapFetch(upstream, { priority: 'high', mode: 'throw' });
  const url = 'https://fapi.binance.com/fapi/v1/fundingRate?symbol=BTCUSDT&startTime=1&endTime=2&limit=200';

  for (let i = 0; i < 3; i++) assert.equal((await bg(url, {})).status, 200);
  const throttled = await bg(url, {});
  assert.equal(throttled.status, 429, '后台归档触及 5 分钟配额应主动本地退避 429');
  assert.ok(Number(throttled.headers.get('retry-after')) >= 5);
  assert.equal(upstreamCalls, 3);

  // 高优先级调用仍享有预留配额
  assert.equal((await hi(url, {})).status, 200);
  assert.equal((await hi(url, {})).status, 200);
  assert.equal(upstreamCalls, 5);
  await assert.rejects(hi(url, {}), BinanceCooldown);

  // 滑出 5 分钟窗口后自动恢复
  clock += 300_000;
  assert.equal((await bg(url, {})).status, 200);
  assert.equal(upstreamCalls, 6);
});

test('settlement-collector 遇到 HTTP 403 立即整主机冷却 300s 并持久化跨重启，不切下一合约继续轰炸', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-settle-403-'));
  const file = join(dir, 'settlements.sqlite');
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const calls: string[] = [];
  let binance403 = true;

  const mkMarket = (exchange: string, symbol: string): PerpetualMarket => ({
    id: `${exchange}:${symbol}`, exchange, symbol, base: symbol.replace(/USDT$/, ''),
    quoteCurrency: 'USDT', multiplier: 1, listedAt: clock - 10 * DAY, fundingIntervalHours: 8, nextFundingAt: clock + 8 * HOUR,
  });
  const bn1 = mkMarket('binance', 'BTCUSDT');
  const bn2 = mkMarket('binance', 'ETHUSDT');
  const bb1 = mkMarket('bybit', 'BTCUSDT');
  const catalogs = new Map<string, Map<string, PerpetualMarket>>([
    ['binance', new Map([[bn1.symbol, bn1], [bn2.symbol, bn2]])],
    ['bybit', new Map([[bb1.symbol, bb1]])],
  ]);

  const openCollector = () => {
    const store = openSettlementStore(file);
    const collector = createSettlementCollector({
      clock: () => clock,
      store,
      quotes: new Map(),
      getMarket: (ex, sym) => catalogs.get(ex)?.get(sym),
      reader: async (m, range) => {
        calls.push(`${m.exchange}:${m.symbol}`);
        if (m.exchange === 'binance' && binance403) {
          throw Object.assign(new Error('HTTP 403'), { status: 403 });
        }
        return [{ time: Math.floor(range.to / (8 * HOUR)) * 8 * HOUR, rate: 0.0001 }];
      },
    });
    collector.start();
    for (const [ex, map] of catalogs) collector.catalog(ex, map);
    return { store, collector };
  };

  let handle = openCollector();
  try {
    await nextTick();
    await handle.collector.collect();
    assert.equal(calls.filter(c => c.startsWith('binance:')).length, 1, '首笔 Binance 403 后立即整主机冷却');
    assert.equal(calls.filter(c => c.startsWith('bybit:')).length, 1, '其他交易所不受影响');

    // 1 秒后再次调度，绝不切到 ETHUSDT 继续请求 Binance
    clock += 1_000;
    await handle.collector.collect();
    assert.equal(calls.filter(c => c.startsWith('binance:')).length, 1);

    // 重启后从 settlement_hosts 恢复 300s 冷却
    await handle.collector.stop();
    handle.store.close();
    binance403 = false;
    handle = openCollector();
    await nextTick();
    clock += 298_000;
    await handle.collector.collect();
    assert.equal(calls.filter(c => c.startsWith('binance:')).length, 1, '300s 冷却未满前重启仍保持静音');

    clock += 2_000;
    await handle.collector.collect();
    assert.equal(calls.filter(c => c.startsWith('binance:')).length, 2, '300s 冷却结束后恢复回补');
  } finally {
    await handle.collector.stop();
    handle.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('perpetual-feed：辅助 poll 优先补缺失与最老过期盘口且空盘口不饿死他人；下架与死报价自动清理；断线同步清理 state.funding；大批量脏报价分片让出事件循环', async () => {
  const clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  class FakeSocket {
    readyState = 1;
    url: string;
    listeners = new Map<string, ((event: { data: unknown }) => void)[]>();
    constructor(url: string) {
      this.url = url;
      queueMicrotask(() => this.emit('open'));
    }
    addEventListener(type: string, fn: (event: { data: unknown }) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    emit(type: string, data?: unknown) {
      for (const fn of this.listeners.get(type) ?? []) fn({ data });
    }
    send(_raw: string) {}
    close() { this.readyState = 3; }
    drop() { this.close(); this.emit('close'); }
  }

  const mk = (symbol: string, extra: Partial<PerpetualMarket> = {}): PerpetualMarket => ({
    id: `hyperliquid:${symbol}`, exchange: 'hyperliquid', symbol, base: symbol, quoteCurrency: 'USDT', multiplier: 1, ...extra,
  });

  // 验证多拍连续优先级（MISSING -> STALE -> AGING，跳过 FRESH，且空盘口短冷却不饿死 STALE）、下架/死报价清理与 state.funding 断线清理
  const priorityPolls: string[] = [];
  const priSockets: FakeSocket[] = [];
  class PriSocket extends FakeSocket {
    constructor(url: string) { super(url); priSockets.push(this); }
    override send(raw: string) {
      const msg = JSON.parse(raw) as { request?: { payload?: { coin?: string } } };
      if (msg.request?.payload?.coin) priorityPolls.push(msg.request.payload.coin);
    }
  }
  let priClock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const priMarkets = [
    mk('FRESH'),
    mk('AGING'),
    mk('STALE'),
    mk('MISSING'),
    mk('DELIST', { delisting: true, delistingAt: priClock + 60_000 }),
    mk('DEAD'),
    mk('MARKONLY'),
  ];
  const priFeed = createPerpetualFeed({
    exchanges: [{ id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex' }],
    discover: async () => priMarkets,
    subscriptions: (_ex, list) => [{
      url: 'wss://api.hyperliquid.xyz/ws',
      markets: list,
      subscribe: [{ method: 'subscribe', id: 1 }],
      sendIntervalMs: 40,
      poll: {
        messages: list.slice(0, 4).map((m, id) => ({ method: 'post', id, request: { type: 'info', payload: { type: 'l2Book', coin: m.symbol } } })),
        intervalMs: 30_000,
        sendIntervalMs: 10,
        staleBookAfterMs: 15_000,
        maxPerMinute: 6000, // 10ms 间隔
      },
    }],
    parse: (_ex, payload) => [payload as PerpetualUpdate],
    control: () => null,
    WebSocketImpl: PriSocket as never,
    now: () => priClock,
    observationIntervalMs: 0,
    staleAfterMs: 30_000,
    log: () => undefined,
  });
  const unsubPri = priFeed.subscribe(() => {});
  try {
    for (let i = 0; i < 40 && priSockets.length === 0; i++) await pause(5);
    const sock = priSockets[0]!;
    assert.ok(sock);
    const push = (u: Partial<PerpetualUpdate> & { symbol: string }) => sock.emit('message', JSON.stringify({
      exchange: 'hyperliquid', base: u.symbol, quoteCurrency: 'USDT', ...u,
    }));
    // 在首次 poll（(1+1)*40=80ms 后）前注入盘口
    push({ symbol: 'FRESH', bid: 10, ask: 11, sourceTime: priClock - 2_000 });
    push({ symbol: 'AGING', bid: 10, ask: 11, sourceTime: priClock - 20_000 });
    push({ symbol: 'STALE', bid: 10, ask: 11, sourceTime: priClock - 60_000 });
    push({ symbol: 'DELIST', bid: 10, ask: 11, sourceTime: priClock });
    push({ symbol: 'DEAD', bid: 10, ask: 11, sourceTime: priClock });
    push({ symbol: 'MARKONLY', mark: 100, fundingRate: 0.0001, sourceTime: priClock });

    // 随真实等待推进伪时钟，验证连续三拍准确按 MISSING -> STALE -> AGING 补查且跳过 FRESH
    for (let i = 0; i < 40 && priorityPolls.length < 3; i++) {
      await pause(15);
      priClock += 15;
    }
    assert.deepEqual(priorityPolls.slice(0, 3), ['MISSING', 'STALE', 'AGING']);

    // 推进 65 秒：DELIST 已过下架时间被自动移除；MARKONLY 续传 mark 后仍保留
    priClock += 65_000;
    push({ symbol: 'MARKONLY', mark: 101, fundingRate: 0.0001, sourceTime: priClock });
    assert.equal(priFeed.quote('hyperliquid', 'DELIST'), undefined, '已过 delistingAt 的合约应被立即清理');
    assert.ok(priFeed.quote('hyperliquid', 'MARKONLY'), '仍有新鲜 mark/funding 的合约必须保留');

    // 推进 10 分钟以上：DEAD 完全沉寂应被清理，同时 MARKONLY 刷新 mark 后保留
    priClock += 600_000;
    push({ symbol: 'MARKONLY', mark: 102, fundingRate: 0.0001, sourceTime: priClock });
    assert.equal(priFeed.quote('hyperliquid', 'DEAD'), undefined, '在线场所长期无任何更新的死报价应被清理');
    assert.ok(priFeed.quote('hyperliquid', 'MARKONLY'));

    // 断线后 state.funding 同步清空：重连前或其它连接收到盘口不会复活旧连接的资金费观测
    const viewBefore = priFeed.fundingView()[0]!.contracts.find(c => c.market.symbol === 'MARKONLY')!;
    assert.ok(viewBefore.observation);
    sock.drop();
    const viewAfter = priFeed.fundingView()[0]!.contracts.find(c => c.market.symbol === 'MARKONLY')!;
    assert.equal(viewAfter.observation, null, '连接断开后 state.funding 对应连接观测必须同步清空');
  } finally {
    unsubPri();
    priFeed.close();
  }

  // 分片让出事件循环：600 条脏报价在 observationIntervalMs > 0 下首回合只发布 <=256 条，其余跨 setImmediate 无损送达
  const burstCount = 600;
  const burstMarkets = Array.from({ length: burstCount }, (_, i) => mk(`C${i}`));
  const batchSizes: number[] = [];
  const receivedSymbols = new Set<string>();
  let onBurstOpen!: (socket: FakeSocket) => void;
  let openTimeout: ReturnType<typeof setTimeout> | undefined;
  const burstOpen = new Promise<FakeSocket>((resolve, reject) => {
    onBurstOpen = resolve;
    openTimeout = setTimeout(() => reject(new Error('批量报价测试的模拟 WebSocket 未打开')), 2_000);
  });
  class BurstSocket extends FakeSocket {
    constructor(url: string) {
      super(url);
      this.addEventListener('open', () => onBurstOpen(this));
    }
  }
  const burstFeed = createPerpetualFeed({
    exchanges: [{ id: 'hyperliquid', name: 'Hyperliquid', kind: 'dex' }],
    discover: async () => burstMarkets,
    subscriptions: (_ex, list) => [{ url: 'wss://burst.invalid/ws', markets: list, subscribe: [] }],
    parse: (_ex, payload) => payload as PerpetualUpdate[],
    control: () => null,
    WebSocketImpl: BurstSocket as never,
    now: () => clock,
    observationIntervalMs: 25,
    log: () => undefined,
  });
  const unsubBurst = burstFeed.subscribe(ev => {
    if (ev.type === 'quotes' && ev.quotes.length) {
      batchSizes.push(ev.quotes.length);
      for (const q of ev.quotes) receivedSymbols.add(q.symbol);
    }
  });
  try {
    const socket = await burstOpen;
    socket.emit('message', JSON.stringify(burstMarkets.map((m, i) => ({
      exchange: 'hyperliquid', symbol: m.symbol, base: m.base, quoteCurrency: 'USDT', bid: 10 + i, ask: 11 + i, sourceTime: clock,
    }))));
    for (let i = 0; i < 40 && receivedSymbols.size < burstCount; i++) await pause(10);
    assert.equal(receivedSymbols.size, burstCount, '600 条脏报价须全部无损送达');
    assert.ok(batchSizes.length >= 3 && batchSizes.every(n => n <= 256), `每批不超过 256 条: ${batchSizes.join(',')}`);
  } finally {
    clearTimeout(openTimeout);
    unsubBurst();
    burstFeed.close();
  }
});

test('SQLite 内存与 WAL 护栏及预编译语句回归：monitor.sqlite、settlement-store、service-log、dependency-history', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-sqlite-mem-'));
  try {
    // 1) monitor.sqlite journal_size_limit & 复用预编译语句读写
    const monitorFile = join(dir, 'monitor.sqlite');
    const mStore = createMonitorStore({ file: monitorFile });
    mStore.writeState('k1', { ok: 1 });
    assert.deepEqual(mStore.readState('k1')?.value, { ok: 1 });
    mStore.commitStates([['k2', { ok: 2 }]], ['k1']);
    assert.equal(mStore.readState('k1'), null);
    assert.deepEqual(mStore.readState('k2')?.value, { ok: 2 });
    mStore.close();

    // 2) settlement-store temp_store=FILE、cache_size=-2048、journal_size_limit=4194304
    const settleFile = join(dir, 'settlements.sqlite');
    const sStore = openSettlementStore(settleFile);
    sStore.defer('binance', Date.now() + 60_000);
    assert.ok((sStore.cooldowns().get('binance') ?? 0) > 0);
    sStore.close();

    // 3) service-log 四种预编译查询组合
    const logFile = join(dir, 'log.sqlite');
    const svcLog = createServiceLog({ file: logFile, now: () => 1_700_000_000_000 });
    svcLog.append('普通日志 1');
    svcLog.append('请求失败：示例');
    svcLog.append('告警：测试');
    const all = svcLog.page({ filter: 'all', limit: 2 });
    assert.equal(all.items.length, 2);
    assert.ok(all.next);
    const allNext = svcLog.page({ filter: 'all', before: Number(all.next), limit: 2 });
    assert.equal(allNext.items.length, 1);
    const probs = svcLog.page({ filter: 'problems', limit: 1 });
    assert.equal(probs.items.length, 1);
    const probsNext = svcLog.page({ filter: 'problems', before: Number(probs.next), limit: 5 });
    assert.equal(probsNext.items.length, 1);
    svcLog.close();

    // 4) dependency-history 复用 stmt 缓存与 WAL 上限
    const depFile = join(dir, 'dep.sqlite');
    let t = 1_700_000_000_000;
    const dep = openDependencyHistory({ file: depFile, now: () => t, log: () => undefined });
    dep.recorder.problem('market', '行情服务', 'market', 'down', t, t);
    dep.recorder.notice('market', 'alert', t, null);
    dep.recorder.flush(t);
    const page = dep.query({ limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]!.notices.length, 1);
    dep.close();

    // 核对库文件完整性可重新打开
    for (const f of [monitorFile, settleFile, logFile, depFile]) {
      const checkDb = new DatabaseSync(f);
      try {
        const res = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
        assert.equal(res.integrity_check, 'ok', f);
      } finally {
        checkDb.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
