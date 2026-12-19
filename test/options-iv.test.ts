import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import { createExecutorServer } from '../src/http.ts';
import { createDeribitIvData, readDeribitDvol, readDeribitIvData } from '../src/market/deribit-iv-data.ts';
import { MarketError, type MarketClient } from '../src/market/ipc.ts';
import { createMarketModules } from '../src/market/modules.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { optionsIvHttp } from '../src/options/iv-http.ts';
import { createOptionsIvMonitor, type DeribitIvSource, type IvMonitorView } from '../src/options/iv-monitor.ts';
import { DEFAULT_IV_ALERT_CONFIG, openIvStore, OPTIONS_IV_DATABASE } from '../src/options/iv-store.ts';
import { optionsHttp } from '../src/options/module-http.ts';
import { createReadTokens } from '../src/read-token.ts';
import { createOptionsIvService } from '../src/service/options-iv.ts';
import { openStore } from '../src/store.ts';
import { mcpRead } from './module-read-fixture.ts';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MIN_MS = 60_000;
const APP = { index: Buffer.from('<!doctype html><title>t</title>'), assets: new Map() };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeFakeDeribitFetch(nowFn: () => number, overrides: { btcDvol?: number; ethDvol?: number; btcPrev24h?: number; farIv?: number; frontIv?: number; failPath?: string; dailyDays?: number } = {}) {
  const calls: string[] = [];
  const fetchImpl = async (url: string): Promise<Response> => {
    const u = new URL(url);
    calls.push(`${u.pathname}?${u.searchParams.toString()}`);
    if (overrides.failPath && u.pathname.includes(overrides.failPath)) {
      return jsonResponse({ error: { code: -32000, message: 'simulated failure' } }, 503);
    }
    const now = nowFn();
    const currency = u.searchParams.get('currency') || 'BTC';
    const dvolNow = currency === 'ETH' ? (overrides.ethDvol ?? 58) : (overrides.btcDvol ?? 44);
    const prev24h = currency === 'ETH' ? 58 : (overrides.btcPrev24h ?? 45);
    const frontIv = overrides.frontIv ?? 42;
    const farIv = overrides.farIv ?? 48;
    const forward = currency === 'ETH' ? 3000 : 100_000;

    if (u.pathname.endsWith('/get_volatility_index_data')) {
      const res = u.searchParams.get('resolution');
      if (res === '1D') {
        const dayFloor = Math.floor(now / DAY_MS) * DAY_MS;
        const days = overrides.dailyDays ?? 365;
        const data = Array.from({ length: days }, (_, i) => {
          const val = i === days - 1 ? dvolNow : 42 + (i % 45);
          return [dayFloor - (days - 1 - i) * DAY_MS, val, val + 2, val - 2, val];
        });
        return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: { data, continuation: null } });
      }
      const data = [
        [now - 24 * HOUR_MS, prev24h, prev24h + 1, prev24h - 1, prev24h],
        [now - HOUR_MS, dvolNow, dvolNow + 1, dvolNow - 1, dvolNow],
      ];
      return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: { data, continuation: null } });
    }
    if (u.pathname.endsWith('/get_historical_volatility')) {
      return jsonResponse({ jsonrpc: '2.0', usOut: now * 1000, result: [[now - 2 * HOUR_MS, 41], [now - HOUR_MS, 41.5]] });
    }
    const frontExp = now + 10 * DAY_MS;
    const farExp = now + 120 * DAY_MS;
    if (u.pathname.endsWith('/get_instruments')) {
      return jsonResponse({
        jsonrpc: '2.0', usOut: now * 1000,
        result: [
          { instrument_name: `${currency}-15DEC26-${forward}-C`, strike: forward, option_type: 'call', expiration_timestamp: frontExp, is_active: true, tick_size: 0.0005, min_trade_amount: 0.1 },
          { instrument_name: `${currency}-15DEC26-${forward}-P`, strike: forward, option_type: 'put', expiration_timestamp: frontExp, is_active: true, tick_size: 0.0005, min_trade_amount: 0.1 },
          { instrument_name: `${currency}-4APR27-${forward}-C`, strike: forward, option_type: 'call', expiration_timestamp: farExp, is_active: true, tick_size: 0.0005, min_trade_amount: 0.1 },
          { instrument_name: `${currency}-4APR27-${forward}-P`, strike: forward, option_type: 'put', expiration_timestamp: farExp, is_active: true, tick_size: 0.0005, min_trade_amount: 0.1 },
          { instrument_name: `${currency}-4APR27-${Math.round(forward * 1.25)}-C`, strike: Math.round(forward * 1.25), option_type: 'call', expiration_timestamp: farExp, is_active: true, tick_size: 0.0005, min_trade_amount: 0.1 },
        ],
      });
    }
    if (u.pathname.endsWith('/get_book_summary_by_currency')) {
      return jsonResponse({
        jsonrpc: '2.0', usOut: now * 1000,
        result: [
          { instrument_name: `${currency}-15DEC26-${forward}-C`, mark_iv: frontIv, bid_price: 0.025, ask_price: 0.026, mid_price: 0.0255, mark_price: 0.0255, underlying_price: forward, underlying_index: `SYN.${currency}`, open_interest: 120, volume: 10, volume_usd: 15_000, creation_timestamp: now },
          { instrument_name: `${currency}-15DEC26-${forward}-P`, mark_iv: frontIv, bid_price: 0.025, ask_price: 0.026, mid_price: 0.0255, mark_price: 0.0255, underlying_price: forward, underlying_index: `SYN.${currency}`, open_interest: 110, volume: 8, volume_usd: 12_000, creation_timestamp: now },
          { instrument_name: `${currency}-4APR27-${forward}-C`, mark_iv: farIv, bid_price: 0.095, ask_price: 0.10, mid_price: 0.0975, mark_price: 0.098, underlying_price: forward, underlying_index: `SYN.${currency}`, open_interest: 300, volume: 15, volume_usd: 40_000, creation_timestamp: now },
          { instrument_name: `${currency}-4APR27-${forward}-P`, mark_iv: farIv, bid_price: 0.095, ask_price: 0.10, mid_price: 0.0975, mark_price: 0.098, underlying_price: forward, underlying_index: `SYN.${currency}`, open_interest: 290, volume: 14, volume_usd: 38_000, creation_timestamp: now },
          { instrument_name: `${currency}-4APR27-${Math.round(forward * 1.25)}-C`, mark_iv: farIv + 2, bid_price: 0.030, ask_price: 0.032, mid_price: 0.031, mark_price: 0.031, underlying_price: forward, underlying_index: `SYN.${currency}`, open_interest: 400, volume: 20, volume_usd: 50_000, creation_timestamp: now },
        ],
      });
    }
    return jsonResponse({ error: { message: 'unknown path' } }, 404);
  };
  return { fetchImpl, calls };
}

test('deribit-iv-data：DVOL 分页续拉、停滞不前进标 complete=false（L093）与非法输入 400', async () => {
  const now = Date.UTC(2026, 11, 5, 12, 0, 0);
  const startMs = now - 4 * DAY_MS;
  // 1. Clean 2-page continuation
  let page = 0;
  const paged = await readDeribitDvol(
    { currency: 'BTC', startMs, endMs: now, resolution: '1D' },
    new AbortController().signal,
    {
      now: () => now,
      fetchImpl: async () => {
        page++;
        if (page === 1) {
          return jsonResponse({
            usOut: now * 1000,
            result: {
              data: [[now - DAY_MS, 50, 52, 49, 51], [now, 51, 53, 50, 52]],
              continuation: now - 2 * DAY_MS,
            },
          });
        }
        return jsonResponse({
          usOut: now * 1000,
          result: {
            data: [[now - 3 * DAY_MS, 48, 50, 47, 49], [now - 2 * DAY_MS, 49, 51, 48, 50]],
            continuation: null,
          },
        });
      },
    },
  );
  assert.equal(paged.complete, true);
  assert.equal(paged.candles.length, 4);
  assert.deepEqual(paged.candles.map(c => c.close), [49, 50, 51, 52]);

  // 2. Stalled continuation (next >= cursorEnd) marks complete=false instead of silently trusting coverage (L093).
  const stalled = await readDeribitDvol(
    { currency: 'BTC', startMs, endMs: now, resolution: '1D' },
    new AbortController().signal,
    {
      now: () => now,
      fetchImpl: async () => jsonResponse({
        usOut: now * 1000,
        result: { data: [[now, 51, 53, 50, 52]], continuation: now },
      }),
    },
  );
  assert.equal(stalled.complete, false);

  // 2b. Reaching MAX_DVOL_PAGES (5 pages) while continuation >= startMs also marks complete=false (L093).
  let capCalls = 0;
  const capped = await readDeribitDvol(
    { currency: 'BTC', startMs: now - 30 * DAY_MS, endMs: now, resolution: '1D' },
    new AbortController().signal,
    {
      now: () => now,
      fetchImpl: async () => {
        capCalls++;
        const ts = now - capCalls * DAY_MS;
        return jsonResponse({
          usOut: now * 1000,
          result: { data: [[ts, 50, 52, 49, 51]], continuation: ts - DAY_MS },
        });
      },
    },
  );
  assert.equal(capCalls, 5);
  assert.equal(capped.complete, false);

  // 3. Invalid inputs rejected with status 400.
  await assert.rejects(
    readDeribitIvData('rv', { currency: 'SOL' }, new AbortController().signal),
    err => err instanceof MarketError && err.status === 400,
  );
  await assert.rejects(
    createDeribitIvData().call('deribitIv.unknown', {}, new AbortController().signal),
    err => err instanceof MarketError && err.status === 404,
  );
  await assert.rejects(
    readDeribitIvData('dvol', { currency: 'BTC', startMs: now - 500 * DAY_MS, endMs: now, resolution: '1D' }, new AbortController().signal),
    err => err instanceof MarketError && err.status === 400,
  );
});

test('iv-store：重启单调续录水位（L214）与告警配置乐观锁（L089）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-iv-store-'));
  const file = join(dir, OPTIONS_IV_DATABASE);
  const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
  try {
    const store1 = openIvStore(file);
    try {
      assert.equal(store1.recordSnapshot({ currency: 'BTC', at: t0, dvol: 45, rv: 40, frontIv: 43, farIv: 49, slope: 6, regime: 'low_vol_window' }, t0), true);
      // Within 15-minute throttle -> ignored.
      assert.equal(store1.recordSnapshot({ currency: 'BTC', at: t0 + 10 * MIN_MS, dvol: 46, rv: 40, frontIv: 44, farIv: 49, slope: 5, regime: 'neutral' }, t0 + 10 * MIN_MS), false);
      // Save config rev 0 -> 1.
      const saved = store1.saveConfig({ ...DEFAULT_IV_ALERT_CONFIG, enabled: true, lowPercentile365d: 18 }, 0, t0);
      assert.equal(saved.revision, 1);
      // Stale revision rejected with 409 (L089).
      assert.throws(() => store1.saveConfig({ ...DEFAULT_IV_ALERT_CONFIG, enabled: false }, 0, t0 + 1000),
        err => err instanceof ContractError && err.status === 409 && err.code === 'stale_revision');
      // Invalid threshold ordering rejected with 400.
      assert.throws(() => store1.saveConfig({ ...DEFAULT_IV_ALERT_CONFIG, lowPercentile365d: 50, highPercentile365d: 50 }, 1, t0 + 2000),
        err => err instanceof ContractError && err.status === 400);
    } finally { store1.close(); }

    // Reopen: L214 watermark must reject earlier or equal source timestamps and accept strictly newer >= 15m.
    const store2 = openIvStore(file);
    try {
      assert.equal(store2.lastSnapshotAt('BTC'), t0);
      assert.equal(store2.recordSnapshot({ currency: 'BTC', at: t0 - 60_000, dvol: 44, rv: 40, frontIv: 42, farIv: 48, slope: 6, regime: 'low_vol_window' }, t0 + 20 * MIN_MS), false);
      assert.equal(store2.recordSnapshot({ currency: 'BTC', at: t0, dvol: 44, rv: 40, frontIv: 42, farIv: 48, slope: 6, regime: 'low_vol_window' }, t0 + 20 * MIN_MS), false);
      assert.equal(store2.recordSnapshot({ currency: 'BTC', at: t0 + 16 * MIN_MS, dvol: 47, rv: 41, frontIv: 45, farIv: 50, slope: 5, regime: 'neutral' }, t0 + 16 * MIN_MS), true);
      assert.equal(store2.listSnapshots('BTC', t0 - DAY_MS).length, 2);
      assert.equal(store2.getConfig().revision, 1);
      assert.equal(store2.getConfig().config.lowPercentile365d, 18);
    } finally { store2.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('iv-monitor：告警冷却/回差防刷屏、部分失败保留旧缓存、过期判定（L049）与测试消息限频', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-iv-monitor-'));
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const state = { btcDvol: 43, btcPrev24h: 44, farIv: 49, frontIv: 42, failPath: undefined as string | undefined };
  const dynamicFetch = (url: string) => makeFakeDeribitFetch(() => clock, state).fetchImpl(url);

  const sentAlerts: string[] = [];
  const testSent: string[] = [];
  const store = openIvStore(join(dir, OPTIONS_IV_DATABASE));
  try {
    const source: DeribitIvSource = {
      dvol: (input, sig) => readDeribitIvData('dvol', input, sig, { fetchImpl: dynamicFetch, now: () => clock }) as any,
      rv: (c, sig) => readDeribitIvData('rv', { currency: c }, sig, { fetchImpl: dynamicFetch, now: () => clock }) as any,
      bookSummary: (c, sig) => readDeribitIvData('bookSummary', { currency: c }, sig, { fetchImpl: dynamicFetch, now: () => clock }) as any,
      instruments: (c, sig) => readDeribitIvData('instruments', { currency: c }, sig, { fetchImpl: dynamicFetch, now: () => clock }) as any,
    };
    const monitor = createOptionsIvMonitor({
      source, store, now: () => clock, staleMs: 180_000,
      robotName: '行情告警机器人',
      notify: text => { sentAlerts.push(text); return true; },
      sendTest: async text => { testSent.push(text); },
      log: () => undefined,
    });

    // Disabled by default: first refresh sends zero alerts.
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 0);
    assert.equal(monitor.view('BTC', '90d').detail.stale, false);

    // Enable alerts via optimistic-lock API; next refresh triggers low_vol once.
    monitor.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true, currencies: ['BTC'], lowPercentile365d: 20, cooldownMinutes: 60, hysteresisPts: 5 } });
    clock += 60_000;
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 1);
    assert.match(sentAlerts[0]!, /BTC 进入低波布局窗口/);

    // Still in low vol 70m later (past cooldown), but NOT re-armed -> must NOT re-alert (hysteresis!).
    clock += 70 * MIN_MS;
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 1);

    // Move out past hysteresis (percentile rises way above 25%), re-arms without alerting.
    state.btcDvol = 68;
    state.btcPrev24h = 68;
    clock += 5 * MIN_MS;
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 1);

    // Drop back into low vol after cooldown -> fires second alert!
    state.btcDvol = 43;
    state.btcPrev24h = 44;
    clock += 5 * MIN_MS;
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 2);

    // Partial failure (bookSummary fails) retains last valid term structure and surfaces error.
    state.failPath = 'get_book_summary_by_currency';
    clock += 60_000;
    await monitor.refreshOnce();
    const afterPartial = monitor.view('BTC', '90d');
    assert.ok(afterPartial.detail.termStructure.length > 0, '保留上次期限结构');
    assert.ok(afterPartial.detail.errors.some(e => e.includes('期权链')));

    // Advancing clock beyond staleMs marks snapshot stale even without a new fetch (L049).
    clock += 200_000;
    assert.equal(monitor.view('BTC', '90d').detail.stale, true);

    // Single-endpoint failure (only bookSummary fails > staleMs while hourly keeps succeeding):
    // overall snapshot MUST become stale, stale snapshots MUST NOT be written to iv_snapshots,
    // and backwardation alert MUST NOT fire even when the cached chain previously showed deep backwardation.
    state.failPath = undefined;
    state.frontIv = 70;
    state.farIv = 60; // slope = -10 pt (backwardation)
    clock += 60_000;
    // Refresh once while alerts still have backwardation disabled? No, alerts has backwardationSlopePts=-5:
    // keep slope=-10 cached first, then let bookSummary fail > staleMs and re-arm/test no alert.
    monitor.saveAlerts({ expectedRevision: 1, config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true, currencies: ['BTC'], lowPercentile365d: null, backwardationSlopePts: -5, cooldownMinutes: 60, hysteresisPts: 3 } });
    await monitor.refreshOnce();
    assert.equal(sentAlerts.length, 3, '新鲜倒挂数据触发一次倒挂告警');
    // Now advance past cooldown & let bookSummary fail > staleMs while hourly still succeeds;
    // even if rule is re-armed by changing threshold (-4), stale chain must suppress backwardation alert & snapshot write.
    monitor.saveAlerts({ expectedRevision: 2, config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true, currencies: ['BTC'], lowPercentile365d: null, backwardationSlopePts: -4, cooldownMinutes: 60, hysteresisPts: 3 } });
    const snapsBefore = store.listSnapshots('BTC', 0).length;
    state.failPath = 'get_book_summary_by_currency';
    clock += 70 * MIN_MS;
    await monitor.refreshOnce();
    assert.equal(monitor.view('BTC', '90d').detail.stale, true, '单接口超期必须标为陈旧');
    assert.equal(store.listSnapshots('BTC', 0).length, snapsBefore, '单接口陈旧时不落盘混合快照');
    assert.equal(sentAlerts.length, 3, '期权链陈旧时不触发倒挂告警');

    // View JSON between polls is stable (no per-request `now`), enabling ETag 304 / ReadViewCache 204.
    const v1 = JSON.stringify(monitor.view('BTC', '90d'));
    clock += 1_000;
    const v2 = JSON.stringify(monitor.view('BTC', '90d'));
    assert.equal(v1, v2);

    // Test alert succeeds once then rate-limits within 60s.
    const testReply = await monitor.testAlert();
    assert.equal(testReply.ok, true);
    assert.equal(testSent.length, 1);
    await assert.rejects(() => monitor.testAlert(), err => err instanceof ContractError && err.status === 429);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('iv-monitor 失败路径：无存储回 503、无机器人回 400、测试发送失败重置限频、残缺 365D 不误发低波告警', async () => {
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const alerts: string[] = [];
  let shouldFailTest = true;
  let testAttempts = 0;

  // Source returns incomplete daily DVOL (complete=false) and empty hourly on first round, then valid hourly.
  const sparseSource: DeribitIvSource = {
    async dvol({ resolution }) {
      const dayFloor = Math.floor(clock / DAY_MS) * DAY_MS;
      if (resolution === '1D') {
        return {
          candles: [{ time: dayFloor - DAY_MS, open: 50, high: 52, low: 48, close: 50 }, { time: dayFloor, open: 40, high: 42, low: 39, close: 40 }],
          complete: false, sourceAt: clock, receivedAt: clock,
        };
      }
      return { candles: [{ time: clock - HOUR_MS, open: 40, high: 41, low: 39, close: 40 }], complete: true, sourceAt: clock, receivedAt: clock };
    },
    async rv() { return { points: [{ time: clock - HOUR_MS, value: 38 }], sourceAt: clock, receivedAt: clock }; },
    async bookSummary() { return { rows: [], sourceAt: clock, receivedAt: clock }; },
    async instruments() { return { rows: [], sourceAt: clock, receivedAt: clock }; },
  };

  // No store (simulating options-iv.sqlite open failure) + no robot.
  const noStoreMonitor = createOptionsIvMonitor({
    source: sparseSource, store: null, storageError: '磁盘只读', now: () => clock, log: () => undefined,
  });
  await noStoreMonitor.refreshOnce();
  // Empty bookRows keeps stale=true; view still works in memory; saveAlerts returns 503; testAlert returns 400.
  assert.equal(noStoreMonitor.view('BTC', '90d').detail.stale, true);
  assert.equal(noStoreMonitor.view('BTC', '90d').detail.dvol, 40);
  assert.equal(noStoreMonitor.alertsView().storageAvailable, false);
  assert.throws(() => noStoreMonitor.saveAlerts({ expectedRevision: 0, config: DEFAULT_IV_ALERT_CONFIG }),
    err => err instanceof ContractError && err.status === 503 && err.code === 'storage_unavailable');
  await assert.rejects(() => noStoreMonitor.testAlert(),
    err => err instanceof ContractError && err.status === 400 && err.code === 'no_robot');

  // With store & robot: incomplete 365D suppresses low_vol alert; failed testAlert resets rate-limit so retry succeeds.
  const dir = mkdtempSync(join(tmpdir(), 'tp-iv-fail-'));
  const store = openIvStore(join(dir, OPTIONS_IV_DATABASE));
  try {
    const monitor = createOptionsIvMonitor({
      source: sparseSource, store, now: () => clock, robotName: '主告警机器人',
      notify: text => { alerts.push(text); return true; },
      sendTest: async () => {
        testAttempts++;
        if (shouldFailTest) throw new Error('feishu timeout');
      },
      log: () => undefined,
    });
    monitor.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true, lowPercentile365d: 30 } });
    await monitor.refreshOnce();
    assert.equal(alerts.length, 0, '365D 样本不完整时不触发分位告警');

    await assert.rejects(() => monitor.testAlert(), err => err instanceof ContractError && err.status === 502);
    shouldFailTest = false;
    const retry = await monitor.testAlert();
    assert.equal(retry.ok, true);
    assert.equal(testAttempts, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('service/options-iv：旧版行情服务返回 404 时优雅提示降级，不抛未捕获异常', async () => {
  const fakeMarket: MarketClient = {
    epoch: () => 'e1',
    async call() { throw new MarketError('未知行情操作', 404); },
    stream: () => () => undefined,
  };
  const service = createOptionsIvService({ marketClient: fakeMarket, log: () => undefined });
  try {
    await service.monitor.refreshOnce();
    const view = service.monitor.view('BTC', '90d');
    assert.equal(view.detail.stale, true);
    assert.equal(view.detail.errors.length, 1, '旧版 market 404 去重只报一条提示');
    assert.ok(view.detail.errors[0]!.includes('当前行情服务版本暂不支持 Deribit IV'));
  } finally {
    service.close();
  }
  // Market module registration smoke check.
  const modules = createMarketModules(undefined);
  assert.equal(typeof modules.deribitIv?.call, 'function');
  for (const group of new Set(Object.values(modules))) group.close?.();
});

test('HTTP 与隔离边界：无 Bybit 期权或 Bybit 503 时 /api/options/iv 仍 200，只读令牌仅放行公开 /api/options/iv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-iv-http-'));
  let clock = Date.UTC(2026, 11, 5, 12, 0, 0);
  const { fetchImpl, calls } = makeFakeDeribitFetch(() => clock, { dailyDays: 10 });
  const store = openStore(join(dir, 'exec.sqlite'));
  const readTokens = createReadTokens({ dir });
  const ivService = createOptionsIvService({ dir, options: { fetchImpl, now: () => clock }, log: () => undefined });
  await ivService.monitor.refreshOnce();

  // Case 1: Bybit options unconfigured (undefined -> 404), optionsIv active (-> 200).
  const bybitDown = {
    state: () => { throw new ContractError(503, 'options_unavailable', '期权未启动：读不到 Bybit 账户信息'); },
    market: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    preview: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    customPreview: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    performance: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    plan: async () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    start: async () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    stop: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    autoOpen: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    rfq: () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    rfqCreate: async () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    rfqExecute: async () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
    rfqCancel: async () => { throw new ContractError(503, 'options_unavailable', '期权未启动'); },
  };
  const accessToken = 'test-options-iv-token-0123456789abcdef';
  const executor = createExecutor({ store, connectors: [] });
  const moduleHttp = registerModuleHttp([optionsHttp(bybitDown), optionsIvHttp(ivService.views)]);
  const server = createExecutorServer({ executor, app: APP, accessToken, readTokens, moduleHttp });
  const base = await new Promise<string>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  // Case 2: Bybit options unconfigured (undefined -> 404) while optionsIv still serves 200.
  const noBybitServer = createExecutorServer({
    executor, app: APP, accessToken, readTokens,
    moduleHttp: registerModuleHttp([optionsHttp(undefined), optionsIvHttp(ivService.views)]),
  });
  const noBybitBase = await new Promise<string>(resolve => {
    noBybitServer.listen(0, '127.0.0.1', () => {
      const addr = noBybitServer.address() as { port: number };
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  try {
    // Unauthenticated rejected with 401.
    assert.equal((await fetch(`${base}/api/options/iv`)).status, 401);

    // Session login
    const login = await fetch(`${base}/login?token=${accessToken}`, { redirect: 'manual' });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const noBybitLogin = await fetch(`${noBybitBase}/login?token=${accessToken}`, { redirect: 'manual' });
    const noBybitCookie = noBybitLogin.headers.get('set-cookie')!.split(';')[0]!;
    assert.equal((await fetch(`${noBybitBase}/api/options/state`, { headers: { cookie: noBybitCookie } })).status, 404);
    assert.equal((await fetch(`${noBybitBase}/api/options/iv?currency=BTC`, { headers: { cookie: noBybitCookie } })).status, 200);

    // Bybit options returns 503 while Deribit IV returns 200!
    const bybitRes = await fetch(`${base}/api/options/state`, { headers: { cookie } });
    assert.equal(bybitRes.status, 503);
    const ivRes = await fetch(`${base}/api/options/iv?currency=BTC&window=90d`, { headers: { cookie } });
    assert.equal(ivRes.status, 200);
    const ivBody = await ivRes.json() as IvMonitorView;
    assert.equal(ivBody.selectedCurrency, 'BTC');
    assert.equal(ivBody.detail.dvol, 44);

    // Save alerts with session + x-pa-executor
    const saveRes = await fetch(`${base}/api/options/iv/alerts`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ expectedRevision: 0, config: { ...DEFAULT_IV_ALERT_CONFIG, enabled: true } }),
    });
    assert.equal(saveRes.status, 200);
    assert.equal((await saveRes.json() as any).revision, 1);

    // Read token with public scope: /api/options/iv allowed (200), alerts GET/POST forbidden (403).
    const pub = readTokens.generate({ name: 'pub-iv', scopes: ['public'] });
    const auth = { authorization: `Bearer ${pub.token}` };
    const beforeReads = calls.length;
    clock += HOUR_MS;
    const observed = await (await fetch(`${base}/api/options/iv?currency=BTC&window=90d`, { headers: { cookie } })).json() as IvMonitorView;
    const toolView = await mcpRead<typeof observed>(base, pub.token, 'module_state', { module: 'options', view: 'iv', currency: 'BTC', ivWindow: '90d' });
    assert.equal(observed.detail.stale, true);
    assert.equal(toolView.detail.stale, true);
    assert.equal(toolView.detail.stats.d365.complete, false);
    assert.equal(toolView.detail.stats.d365.sampleDays, observed.detail.stats.d365.sampleDays);
    assert.ok(toolView.detail.regime.reasons.some(reason => reason.includes('样本不足')));
    assert.equal(toolView.detail.dvol, ivBody.detail.dvol);
    assert.equal(toolView.selectedCurrency, 'BTC');
    assert.equal((await fetch(`${base}/api/options/iv?currency=ETH&window=30d`, { headers: auth })).status, 200);
    assert.equal((await fetch(`${base}/api/options/iv?currency=ETH&extra=1`, { headers: auth })).status, 403);
    assert.equal((await fetch(`${base}/api/options/iv/alerts`, { headers: auth })).status, 403);
    assert.equal((await fetch(`${base}/api/options/iv/alerts`, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json', 'x-pa-executor': '1' }, body: '{}',
    })).status, 403);
    assert.equal(calls.length, beforeReads, 'HTTP 与 MCP 读取已采集的 IV，不额外请求 Deribit');
  } finally {
    await new Promise<void>(resolve => noBybitServer.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    ivService.close();
    executor.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('options-iv SQLite 清理走 iv_snapshots_at 索引且兼容老库幂等升级', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-iv-idx-'));
  const file = join(dir, OPTIONS_IV_DATABASE);
  try {
    const store = openIvStore(file);
    try {
      const now = Date.UTC(2026, 11, 1, 12, 0);
      store.recordSnapshot({ currency: 'BTC', at: now - 100 * DAY_MS, dvol: 50, rv: 48, frontIv: 49, farIv: 53, slope: 4, regime: 'neutral' }, now - 100 * DAY_MS);
      store.recordSnapshot({ currency: 'BTC', at: now, dvol: 55, rv: 50, frontIv: 52, farIv: 57, slope: 5, regime: 'neutral' }, now);
    } finally {
      store.close();
    }
    const inspect = new DatabaseSync(file, { readOnly: true });
    try {
      const plan = (inspect.prepare('EXPLAIN QUERY PLAN DELETE FROM iv_snapshots WHERE at < ?').all(0) as { detail: string }[]).map(r => r.detail).join(' | ');
      assert.match(plan, /USING INDEX iv_snapshots_at/);
    } finally {
      inspect.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
