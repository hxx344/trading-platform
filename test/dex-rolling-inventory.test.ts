// 连续净库存滚动模式（inventoryMode: 'rolling'）与薄边际（profile: 'thin_edge'）端到端单测（docs/dexspread.md 第 67 节）：
// 覆盖同向微单叠仓、反向信号触发逐片 reduceOnly 滚动减仓（closeReason: 'rolling_unwind'）与跨零翻边、
// 回归分拍（revert 遵守 clipCooldownSec；stop/timeout/margin_guardian 紧急免冷却 L084）、重启恢复以及 backtest.ts 因果回测一致性。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { addressOf } from '../src/aster/eip712.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG, readArbConfig } from '../src/varlighter/arb-adaptive.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import {
  DEFAULT_LIVE_EXEC,
  DEFAULT_LIVE_SETTINGS,
  LIVE_EXEC_BRAKES_KEY,
  LIVE_EXEC_KEY,
  LIVE_EXEC_MORE_KEY,
  LIVE_EXEC_STOP_KEY,
  LIVE_SETTINGS_KEY,
} from '../src/varlighter/live.ts';
import { createLiveKeysStore, type LiveKeys } from '../src/varlighter/livekeys.ts';
import { hyperliquidCoinOf, isHyperliquidVenue, pairKey, type LiveVenue, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { agentResponse } from './fixtures/dex-agent.ts';

const T0 = Date.parse('2026-12-01T15:00:00Z');
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const AGENT_PK = '0x' + '22'.repeat(32);

const sampleAt = (t: number, aMid: number, bMid: number): Sample => ({
  symbol: 'xyz:NVDA|entropy:NVDA',
  t, receivedAt: t, decisionAt: t, captureKind: 'decision', regime: 'rth', ratio: 1,
  aAt: t, aMark: aMid, aIndex: aMid, aFunding: 0,
  aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.01, aAsk1k: aMid + 0.01, aBid100k: aMid - 0.02, aAsk100k: aMid + 0.02,
  aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
  bAt: t, bMark: bMid, bIndex: bMid, bFunding: 0,
  bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.01, bAsk1k: bMid + 0.01, bBid100k: bMid - 0.02, bAsk100k: bMid + 0.02,
  bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
});

function setupRollingHarness(t: test.TestContext) {
  const dir = makeTempDir('dex-rolling-');
  const dbPath = path.join(dir, 'varlighter.sqlite');
  let store = openVarLighterStore(dbPath);
  const keys = createLiveKeysStore(dir);

  const allKeys: LiveKeys = {
    lighter: { accountIndex: 101, apiKeyIndex: 4, privateKey: 'aa'.repeat(40) },
    entropy: { address: MAIN_ADDR, privateKey: AGENT_PK },
  };
  keys.set('lighter', allKeys.lighter);
  keys.set('entropy', allKeys.entropy);

  let clock = T0;
  let posXyz = 0;
  let posIo = 0;
  const orderLog: { venue: LiveVenue; side: string; qty: number; reduceOnly: boolean }[] = [];
  const sockets: SocketLike[] = [];
  const mkSocket = (): SocketLike => {
    const s: SocketLike = { readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() { s.readyState = 3; } };
    sockets.push(s);
    queueMicrotask(() => s.onopen?.(undefined as unknown as Event));
    return s;
  };

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (body?.type === 'metaAndAssetCtxs') {
      const isXyz = body.dex === 'xyz';
      return Response.json([
        { universe: [{ name: `${isXyz ? 'xyz' : 'io'}:NVDA`, szDecimals: 2, growthMode: 'enabled' }], collateralToken: 0 },
        [{ markPx: '180', oraclePx: '180', funding: '0' }],
      ]);
    }
    if (body?.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body?.type === 'spotClearinghouseState') return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '50000', hold: '100' }] });
    if (body?.type === 'clearinghouseState') {
      const isXyz = body.dex === 'xyz';
      const qty = isXyz ? posXyz : posIo;
      return Response.json({
        marginSummary: { accountValue: '50000', totalMarginUsed: '100' },
        withdrawable: '49900',
        assetPositions: qty !== 0 ? [{ type: 'oneWay', position: { coin: `${isXyz ? 'xyz' : 'io'}:NVDA`, szi: String(qty), positionValue: String(Math.abs(qty) * 180) } }] : [],
      });
    }
    return agentResponse(body?.type, MAIN_ADDR, addressOf(AGENT_PK)) ?? Response.json({});
  }) as unknown as typeof fetch;

  const pairKeyStr = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  const warm: Sample[] = [];
  for (let i = 0; i < 65; i++) {
    const tSamp = T0 - (70 - i) * 60_000;
    const osc = (i % 5 - 2) * 0.08;
    warm.push(sampleAt(tSamp, 180 + osc, 180));
  }
  store.addSamples(warm);

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 1, xyzFeeBps: 0.9, entropyFeeBps: 0.2 },
    symbols: {},
    confirmed: [pairKeyStr],
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);

  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
    pairs: [pairKeyStr],
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: 10, slippageBps: 60 },
  }, clock);
  store.setState(LIVE_EXEC_KEY, { openLegASlippageBps: 2, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1 }, clock);
  store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clock);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 100, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
  store.setState(LIVE_EXEC_STOP_KEY, { stopConfirmMs: 0 }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: [pairKeyStr],
    profile: 'thin_edge',
    inventoryMode: 'rolling',
    clipUsd: 200,
    maxClipsPerPair: 2,
    maxPairNotionalUsd: 1000,
    clipCooldownSec: 3,
    clipStepBps: 2,
    minEntryBps: 5,
    maxEntryBps: 80,
    minExitBps: -4,
    maxExitBps: 2,
    refreshSec: 60,
  }, clock);

  let curXyz = 180;
  let curIo = 180;
  const bootEngine = () => {
    const engine = createVarLighterEngine({
      store,
      liveKeys: keys,
      now: () => clock,
      fetchImpl,
      connect: () => mkSocket(),
      signerProblem: () => null,
      traders: venue => ({
        async place(order) {
          orderLog.push({ venue, side: order.side, qty: order.qty, reduceOnly: order.reduceOnly });
          const delta = order.side === 'buy' ? order.qty : -order.qty;
          if (venue === 'xyz') posXyz = Number((posXyz + delta).toFixed(4));
          else if (venue === 'entropy') posIo = Number((posIo + delta).toFixed(4));
          const mid = venue === 'xyz' ? curXyz : curIo;
          return { kind: 'done', filledQty: order.qty, avgPrice: mid + (order.side === 'buy' ? 0.01 : -0.01), note: 'filled' };
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
    });
    return engine;
  };

  let engine = bootEngine();
  const pushXyzIo = (xyzMid: number, ioMid: number) => {
    curXyz = xyzMid;
    curIo = ioMid;
    for (const [coin, mid] of [['xyz:NVDA', xyzMid], ['io:NVDA', ioMid]] as const) {
      const payload = JSON.stringify({ channel: 'l2Book', data: { coin, levels: [[{ px: String(mid - 0.01), sz: '100' }], [{ px: String(mid + 0.01), sz: '100' }]], time: clock } });
      for (const s of sockets) s.onmessage?.({ data: payload });
    }
  };

  return {
    get store() { return store; },
    get engine() { return engine; },
    get clock() { return clock; },
    set clock(v: number) { clock = v; },
    orderLog,
    pushXyzIo,
    close() { engine.close(); removeTempDir(dir); },
    async restart() {
      engine.close();
      store = openVarLighterStore(dbPath);
      sockets.length = 0;
      engine = bootEngine();
      await engine.refreshCatalog(new AbortController().signal, 'xyz');
      await engine.refreshCatalog(new AbortController().signal, 'entropy');
      engine.startStreams();
      await new Promise(resolve => setImmediate(resolve));
      await engine.refreshAccounts(() => new AbortController().signal);
    },
  };
}

test('rolling 连续净库存模式：叠仓、反向逐片滚动减仓与跨零翻边、重启恢复、revert 分拍 vs stop 紧急免冷却', async t => {
  const h = setupRollingHarness(t);
  t.after(() => h.close());

  await h.engine.refreshCatalog(new AbortController().signal, 'xyz');
  await h.engine.refreshCatalog(new AbortController().signal, 'entropy');
  h.engine.startStreams();
  await new Promise(resolve => setImmediate(resolve));
  await h.engine.refreshAccounts(() => new AbortController().signal);

  // 1) 同向信号连续叠满 2 片 a_rich（间隔 >= clipCooldownSec = 3s）
  h.clock += 5_000;
  h.pushXyzIo(180.50, 180.00); // +27.8 bps -> 第 1 片
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);
  assert.equal(h.engine.live()!.active()[0]!.direction, 'a_rich');

  h.clock += 3_000;
  h.pushXyzIo(180.60, 180.00); // +33.3 bps（含 tierShift）-> 第 2 片，达到 maxClipsPerPair = 2
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 2);

  // 2) 模拟进程重启恢复：无表结构变动，2 片 open 仓完整保留
  await h.restart();
  assert.equal(h.engine.live()!.active().length, 2, '重启后活跃切片完整恢复');

  // 3) 反向信号出现（买 A 偏低 -30 bps）：即便已满 maxClipsPerPair=2，仍触发 1 片 reduceOnly rolling_unwind
  h.clock += 3_000;
  h.pushXyzIo(179.45, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1, '反向信号应先平 1 片旧方向，不直接开反向仓');
  assert.equal(h.store.liveClosed(5)[0]?.closeReason, 'rolling_unwind');
  assert.equal(h.orderLog.at(-1)?.reduceOnly, true);

  // 4) 冷却期内（+1s < 3s）不平第 2 片
  h.clock += 1_000;
  h.pushXyzIo(179.44, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1, 'clipCooldownSec 内不得触发下一片滚动平仓');

  // 5) 冷却满（+2s => 累计 +3s）：平掉最后 1 片旧方向归零
  h.clock += 2_000;
  h.pushXyzIo(179.43, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '第 2 片平仓归零');
  assert.equal(h.store.liveClosed(5)[0]?.closeReason, 'rolling_unwind');

  // 6) 归零并过短冷却后：反向信号无缝按新方向 a_cheap 开仓，实现跨零翻边！
  h.clock += 3_000;
  h.pushXyzIo(179.42, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);
  assert.equal(h.engine.live()!.active()[0]!.direction, 'a_cheap', '归零后顺势跨零翻边为 a_cheap');

  // 再加 1 片 a_cheap 至 2 片
  h.clock += 3_000;
  h.pushXyzIo(179.35, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 2);

  // 7) 常规 revert 分拍：穿过出场阈值，一次只平 1 片
  h.clock += 3_000;
  h.pushXyzIo(180.10, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1, 'revert 常规回归一次只平 1 片');
  assert.equal(h.store.liveClosed(5)[0]?.closeReason, 'revert');

  // 再补回 2 片，验证 stop 止损紧急免冷却：多片同刻一起立即止损平出（L084）
  h.clock += 3_000;
  h.pushXyzIo(179.40, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 2);

  // 剧烈逆势脉冲触发两片止损（< -stopBps）：无需等待 clipCooldownSec，两片立即同时止损
  h.clock += 1_000;
  h.pushXyzIo(176.00, 180.00);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, 'stop 止损不受分拍节拍限制，应全部立刻减险');
  assert.equal(h.store.liveClosed(5)[0]?.closeReason, 'stop');
});

test('backtest.ts 因果回测对齐 rolling 模式与 thin_edge 48h 上限', () => {
  const samples: Sample[] = [];
  for (let i = 0; i < 60; i++) {
    const osc = (i % 5 - 2) * 0.06;
    samples.push(sampleAt(T0 + i * 60_000, 180 + osc, 180));
  }
  // 连续脉冲叠仓 -> 反向脉冲触发 rolling_unwind 并翻边
  samples.push(sampleAt(T0 + 60 * 60_000, 180.45, 180)); // a_rich clip 1
  samples.push(sampleAt(T0 + 61 * 60_000, 180.55, 180)); // a_rich clip 2
  samples.push(sampleAt(T0 + 62 * 60_000, 179.45, 180)); // rolling_unwind clip 1
  samples.push(sampleAt(T0 + 63 * 60_000, 179.45, 180)); // rolling_unwind clip 2
  samples.push(sampleAt(T0 + 64 * 60_000, 179.45, 180)); // flip open a_cheap
  samples.push(sampleAt(T0 + 65 * 60_000, 180.10, 180)); // revert

  const cfg = readArbConfig({
    enabled: true,
    profile: 'thin_edge',
    inventoryMode: 'rolling',
    clipUsd: 200,
    maxClipsPerPair: 10,
    maxPairNotionalUsd: 2_000,
    clipCooldownSec: 5,
    clipStepBps: 1,
    minEntryBps: 5,
    maxEntryBps: 60,
    minExitBps: -4,
    maxExitBps: 2,
    refreshSec: 60,
  });

  const bt = runBacktest(
    'xyz:NVDA|entropy:NVDA', 'equity', samples, T0 + 58 * 60_000, T0 + 66 * 60_000,
    DEFAULT_SYMBOL, { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 1, minNetBps: 1 },
    { aFeeBps: 0.9, bFeeBps: 0.2 }, cfg, { aGrowthMode: 'enabled', bGrowthMode: 'enabled', aMinQuote: 10, bMinQuote: 10 },
  );

  assert.equal(bt.trades.some(tr => tr.reason === 'rolling_unwind'), true, '回测应产出 rolling_unwind 成交');
  assert.equal(bt.trades.some(tr => tr.direction === 'a_cheap'), true, '清零后回测应跨零翻边开出 a_cheap');
  assert.ok((bt.adaptiveTrace?.[0]?.maxHoldMinutesRich ?? 0) <= 2880);
});
