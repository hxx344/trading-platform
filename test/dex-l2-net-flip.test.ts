// DEX 价差 l2_band 三项 1:1 宽哥对齐改造（docs/dexspread.md 第 69 节）专项测试：
// 1) 纯双轨平仓（屏蔽中轴 revert/止损/超时、保留 singleLeg 修平与收口、MarginGuardian/manual/halt、standard/thin_edge 零回归）；
// 2) 连续净仓（limits.maxOpen=1 & maxClipsPerPair=1 无限加仓 + 第二配对被拦）、跨片减仓（deleteLive 零幻象行）、
//    一枪跨零翻仓（placeBatch & sequential wide_ioc/economic、未跨零动态 hedgeReduceOnly、跨零瘸腿 100% reduceOnly 修平、开新受限降级纯平）；
// 3) L039/L095/L212 崩溃恢复（saveLiveIntent 后、slotA 已落盘 B 未知、settleL2NetExec 落盘异常重试、协调单原子 dismiss）；
// 4) l2PreSendGuard 发包前二次价差开关（prepare/commit/firstLegProblem 三处接线，保留 quoteProblem/growthMode/MarginGuardian，向后兼容剥离/省略）；
// 5) backtest.ts 纯双轨与跨片/一枪跨零回测同步。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { addressOf } from '../src/aster/eip712.ts';
import { agentResponse } from './fixtures/dex-agent.ts';
import {
  ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG, persistableArbConfig, readArbConfig, type ArbConfig, type ArbProfile,
} from '../src/varlighter/arb-adaptive.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../src/varlighter/engine.ts';
import type { SocketLike } from '../src/varlighter/feeds.ts';
import {
  DEFAULT_LIVE_SETTINGS,
  LIVE_EXEC_BRAKES_KEY,
  LIVE_EXEC_KEY,
  LIVE_EXEC_MORE_KEY,
  LIVE_EXEC_STOP_KEY,
  LIVE_SETTINGS_KEY,
  createLiveTrader,
  type LivePosition,
} from '../src/varlighter/live.ts';
import { createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { pickGuardianUnwindClip } from '../src/varlighter/margin-guardian.ts';
import { pairKey, type LiveVenue, type PairInfo, type Sample } from '../src/varlighter/model.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import type { LossGateBlock } from '../src/shared/loss-gate-lease.ts';

const T0 = Date.parse('2026-12-03T15:00:00Z'); // 周四 RTH 时段
const MAIN_ADDR = '0x1111111111111111111111111111111111111111';
const AGENT_PK = '0x' + '22'.repeat(32);

function makePair(symbol = 'NVDA', ratio = 1): PairInfo {
  const coinA = `xyz:${symbol}`;
  const coinB = `io:${symbol}`;
  return {
    key: ratio === 1 ? `xyz:${symbol}|entropy:${symbol}` : `xyz:${symbol}|entropy:${symbol}@${ratio}`,
    symbol,
    name: symbol,
    kind: 'equity',
    identity: 'verified',
    gapBps: 0,
    ratio,
    custom: false,
    note: '',
    a: {
      venue: 'xyz',
      symbol,
      market: {
        venue: 'xyz', symbol, name: symbol, id: symbol === 'NVDA' ? 0 : 1, coin: coinA,
        mark: 100, index: 100, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 3,
        minBase: 0.01, minQuote: 10, takerFeeBps: 0.9, growthMode: 'enabled',
      },
    },
    b: {
      venue: 'entropy',
      symbol,
      market: {
        venue: 'entropy', symbol, name: symbol, id: symbol === 'NVDA' ? 0 : 1, coin: coinB,
        mark: 100 / ratio, index: 100 / ratio, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 3,
        minBase: 0.01, minQuote: 10, takerFeeBps: 0.2, growthMode: 'enabled',
      },
    },
  };
}

const sampleAt = (symbol: string, t: number, aMid: number, bMid: number, regime: Sample['regime'] = 'rth'): Sample => ({
  symbol,
  t, receivedAt: t, decisionAt: t, captureKind: 'decision', regime, ratio: 1,
  aAt: t, aMark: aMid, aIndex: aMid, aFunding: 0,
  aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.01, aAsk1k: aMid + 0.01, aBid100k: aMid - 0.02, aAsk100k: aMid + 0.02,
  aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
  bAt: t, bMark: bMid, bIndex: bMid, bFunding: 0,
  bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.01, bAsk1k: bMid + 0.01, bBid100k: bMid - 0.02, bAsk100k: bMid + 0.02,
  bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
});

function setupNetEngineHarness(opts: {
  profile?: ArbProfile;
  openMode?: 'parallel_ioc' | 'sequential';
  l2HedgeMode?: 'wide_ioc' | 'economic';
  l2PreSendGuard?: boolean;
  maxOpen?: number;
  maxClipsPerPair?: number;
  clipUsd?: number;
  maxPairNotionalUsd?: number;
  marginUsedPct?: number;
  growthEnabled?: boolean;
  tslaPair?: boolean;
  l2ShortVolMult?: number;
} = {}) {
  const dir = makeTempDir('dex-l2-net-');
  const dbPath = path.join(dir, 'varlighter.sqlite');
  let store = openVarLighterStore(dbPath);
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });

  let clock = T0;
  let marginUsedUsd = opts.marginUsedPct ? (50_000 * opts.marginUsedPct / 100) : 100;
  let growthEnabled = opts.growthEnabled ?? true;
  let lossGate: LossGateBlock | null = null;
  const orderLog: Array<{ venue: LiveVenue; coin?: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; batch: boolean }> = [];
  const sockets: SocketLike[] = [];
  const posByCoin: Record<string, number> = { 'xyz:NVDA': 0, 'io:NVDA': 0, 'xyz:TSLA': 0, 'io:TSLA': 0 };
  let fillScript: ((order: { venue: LiveVenue; coin?: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean; batch: boolean }) =>
    { kind?: 'done' | 'unknown'; filledQty?: number; avgPrice?: number; note?: string; reason?: string }) | null = null;
  let resolveScript: ((order: { clientId?: number; coin?: string; side: 'buy' | 'sell'; qty: number }) =>
    { kind: 'done'; filledQty: number; avgPrice: number | null; note: string } | { kind: 'absent'; reason: string } | { kind: 'unknown'; reason: string }) | null = null;

  const mkSocket = (): SocketLike => {
    const s: SocketLike = {
      readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
      send() {},
      close() { s.readyState = 3; },
    };
    sockets.push(s);
    queueMicrotask(() => s.onopen?.(undefined as unknown as Event));
    return s;
  };

  const nvdaKey = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  const tslaKey = pairKey({ venue: 'xyz', symbol: 'TSLA' }, { venue: 'entropy', symbol: 'TSLA' });
  const pairsList = opts.tslaPair ? [nvdaKey, tslaKey] : [nvdaKey];

  const fetchImpl = (async (_input: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
    if (body?.type === 'metaAndAssetCtxs') {
      const prefix = body.dex === 'xyz' ? 'xyz' : 'io';
      const universe = opts.tslaPair
        ? [
            { name: `${prefix}:NVDA`, szDecimals: 2, deployerFeeScale: '1', growthMode: growthEnabled ? 'enabled' : 'disabled' },
            { name: `${prefix}:TSLA`, szDecimals: 2, deployerFeeScale: '1', growthMode: growthEnabled ? 'enabled' : 'disabled' },
          ]
        : [{ name: `${prefix}:NVDA`, szDecimals: 2, deployerFeeScale: '1', growthMode: growthEnabled ? 'enabled' : 'disabled' }];
      const ctxs = universe.map(() => ({ markPx: '100', oraclePx: '100', funding: '0' }));
      return Response.json([{ universe, collateralToken: 0 }, ctxs]);
    }
    if (body?.type === 'userAbstraction') return Response.json('unifiedAccount');
    if (body?.type === 'spotClearinghouseState') {
      const avail = Math.max(0, 50_000 - marginUsedUsd);
      return Response.json({ balances: [{ coin: 'USDC', token: 0, total: '50000', hold: String(50_000 - avail) }] });
    }
    if (body?.type === 'clearinghouseState') {
      const prefix = body.dex === 'xyz' ? 'xyz' : 'io';
      const avail = Math.max(0, 50_000 - marginUsedUsd);
      const assetPositions = Object.entries(posByCoin)
        .filter(([coin, q]) => coin.startsWith(`${prefix}:`) && Math.abs(q) > 1e-8)
        .map(([coin, q]) => ({ type: 'oneWay', position: { coin, szi: String(q), positionValue: String(Math.abs(q) * 100) } }));
      return Response.json({
        marginSummary: { accountValue: '50000', totalMarginUsed: String(marginUsedUsd) },
        withdrawable: String(avail),
        assetPositions,
      });
    }
    return agentResponse(body?.type, MAIN_ADDR, addressOf(AGENT_PK)) ?? Response.json({});
  }) as unknown as typeof fetch;

  for (const key of pairsList) {
    const warm: Sample[] = [];
    for (let i = 0; i < 65; i++) {
      const tSamp = T0 - (70 - i) * 60_000;
      const osc = (i % 5 - 2) * 0.02;
      warm.push(sampleAt(key, tSamp, 100 + osc, 100));
    }
    store.addSamples(warm);
  }

  store.setState(SETTINGS_KEY, {
    revision: 1,
    global: { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 20, minNetBps: 1, xyzFeeBps: 0.9, entropyFeeBps: 0.2 },
    symbols: {},
    confirmed: pairsList,
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(LIVE_SETTINGS_KEY, {
    ...DEFAULT_LIVE_SETTINGS,
    on: true,
    pairs: pairsList,
    limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, maxOpen: opts.maxOpen ?? 10, slippageBps: 60 },
  }, clock);
  store.setState(LIVE_EXEC_KEY, { openLegASlippageBps: 5, confirmMs: 0, notFilledCooldownSec: 30, autoSizeByBalance: true, maxLeverage: 1 }, clock);
  store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clock);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 200, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
  store.setState(LIVE_EXEC_STOP_KEY, { stopConfirmMs: 0 }, clock);
  store.setState(ARB_CONFIG_KEY, {
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: pairsList,
    openMode: opts.openMode ?? 'parallel_ioc',
    profile: opts.profile ?? 'l2_band',
    inventoryMode: 'rolling',
    clipUsd: opts.clipUsd ?? 60,
    maxPairNotionalUsd: opts.maxPairNotionalUsd ?? 150,
    maxClipsPerPair: opts.maxClipsPerPair ?? 1,
    clipCooldownSec: 1,
    clipStepBps: 0,
    minIocSlippageBps: 25,
    maxIocSlippageBps: 50,
    minEntryBps: 2,
    maxEntryBps: 50,
    minExitBps: 0,
    maxExitBps: 15,
    l2TakeFraction: 0.5,
    l2MinOrderUsd: 10,
    l2InvFloorFrac: 0.25,
    l2InvScaleBps: 10,
    l2UpperBps: 3,
    l2LowerBps: 3,
    l2HedgeMode: opts.l2HedgeMode ?? 'wide_ioc',
    l2PreSendGuard: opts.l2PreSendGuard ?? true,
    l2ShortVolMult: opts.l2ShortVolMult ?? 3,
    guardianEnabled: opts.marginUsedPct !== undefined,
    guardianTriggerPct: 75,
    guardianRecoverPct: 65,
    guardianIntervalSec: 30,
    refreshSec: 60,
  }, clock);

  const pxByCoin: Record<string, { bid: number; ask: number }> = {
    'xyz:NVDA': { bid: 100, ask: 100 },
    'io:NVDA': { bid: 100, ask: 100 },
    'xyz:TSLA': { bid: 100, ask: 100 },
    'io:TSLA': { bid: 100, ask: 100 },
  };
  const applyPosDelta = (coin: string, side: 'buy' | 'sell', filled: number) => {
    const sign = side === 'buy' ? 1 : -1;
    posByCoin[coin] = Number(((posByCoin[coin] ?? 0) + sign * filled).toFixed(6));
  };
  const mkTrader = (venue: LiveVenue) => ({
    async place(order: { coin?: string; symbol?: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }) {
      const coin = order.coin ?? `${venue === 'xyz' ? 'xyz' : 'io'}:${order.symbol ?? 'NVDA'}`;
      const res = fillScript
        ? fillScript({ venue, coin, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: false })
        : { kind: 'done' as const, filledQty: order.qty };
      orderLog.push({ venue, coin, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: false });
      if (res.kind === 'unknown') return { kind: 'unknown' as const, reason: res.reason ?? 'timeout' };
      const filled = res.filledQty ?? order.qty;
      const px = res.avgPrice ?? (order.side === 'buy' ? pxByCoin[coin]!.ask : pxByCoin[coin]!.bid);
      if (filled > 0) applyPosDelta(coin, order.side, filled);
      return { kind: 'done' as const, filledQty: filled, avgPrice: filled > 0 ? px : null, note: res.note ?? 'ok' };
    },
    async placeBatch(orders: ReadonlyArray<{ dex?: 'io' | 'xyz'; symbol?: string; side: 'buy' | 'sell'; qty: number; limit: number; reduceOnly: boolean }>) {
      return orders.map(order => {
        const legVenue: LiveVenue = order.dex === 'xyz' ? 'xyz' : 'entropy';
        const coin = `${legVenue === 'xyz' ? 'xyz' : 'io'}:${order.symbol ?? 'NVDA'}`;
        const res = fillScript
          ? fillScript({ venue: legVenue, coin, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: true })
          : { kind: 'done' as const, filledQty: order.qty };
        orderLog.push({ venue: legVenue, coin, side: order.side, qty: order.qty, limit: order.limit, reduceOnly: order.reduceOnly, batch: true });
        if (res.kind === 'unknown') return { kind: 'unknown' as const, reason: res.reason ?? 'batch_timeout' };
        const filled = res.filledQty ?? order.qty;
        const px = res.avgPrice ?? (order.side === 'buy' ? pxByCoin[coin]!.ask : pxByCoin[coin]!.bid);
        if (filled > 0) applyPosDelta(coin, order.side, filled);
        return { kind: 'done' as const, filledQty: filled, avgPrice: filled > 0 ? px : null, note: res.note ?? 'batch_ok' };
      });
    },
    async resolve(order: { clientId?: number; coin?: string; side: 'buy' | 'sell'; qty: number }) {
      if (resolveScript) return resolveScript(order);
      return { kind: 'absent' as const, reason: 'absent' };
    },
  });

  const boot = () => createVarLighterEngine({
    store,
    openGate: () => lossGate,
    liveKeys: keys,
    now: () => clock,
    fetchImpl,
    connect: () => mkSocket(),
    signerProblem: () => null,
    traders: venue => mkTrader(venue),
  });

  let engine = boot();
  const emitL2 = (c: string, bids: [number, number][], asks: [number, number][]) => {
    const mapLv = (lv: [number, number][]) => lv.map(([px, sz]) => ({ px: String(px), sz: String(sz) }));
    const payload = JSON.stringify({ channel: 'l2Book', data: { coin: c, time: clock, levels: [mapLv(bids), mapLv(asks)] } });
    for (const s of sockets) s.onmessage?.({ data: payload });
  };
  const pushL2Symbol = (sym: string, aBids: [number, number][], aAsks: [number, number][], bBids: [number, number][], bAsks: [number, number][]) => {
    const cA = `xyz:${sym}`, cB = `io:${sym}`;
    // 先把 A 腿暂泊在 B 腿当前中枢（0 偏离不误触发），刷新 B 腿新深度与新报价后，再推送 A 腿最终深度与报价，确保双腿同步跃迁不抢跑半更新盘口。
    const maxA = Math.max(aBids.reduce((s, l) => s + l[1], 0), aAsks.reduce((s, l) => s + l[1], 0));
    const bNeutral = Math.round(((bBids[0]![0] + bAsks[0]![0]) / 2) * 100) / 100;
    const prevBMid = Math.round((((pxByCoin[cB]?.bid ?? bNeutral) + (pxByCoin[cB]?.ask ?? bNeutral)) / 2) * 100) / 100;
    pxByCoin[cA] = { bid: prevBMid - 0.005, ask: prevBMid + 0.005 };
    emitL2(cA, [[prevBMid - 0.005, maxA]], [[prevBMid + 0.005, maxA]]);
    clock += 1;
    pxByCoin[cB] = { bid: bBids[0]![0], ask: bAsks[0]![0] };
    emitL2(cB, bBids, bAsks);
    clock += 1;
    pxByCoin[cA] = { bid: aBids[0]![0], ask: aAsks[0]![0] };
    emitL2(cA, aBids, aAsks);
  };
  const start = async () => {
    await engine.refreshCatalog(new AbortController().signal, 'xyz');
    await engine.refreshCatalog(new AbortController().signal, 'entropy');
    engine.startStreams();
    await new Promise(resolve => setImmediate(resolve));
    await engine.refreshAccounts(() => new AbortController().signal);
  };
  return {
    get store() { return store; },
    get engine() { return engine; },
    get clock() { return clock; },
    set clock(v: number) { clock = v; },
    set marginUsedUsd(v: number) { marginUsedUsd = v; },
    set growthEnabled(v: boolean) { growthEnabled = v; },
    set lossGate(v: LossGateBlock | null) { lossGate = v; },
    set fillScript(fn: typeof fillScript) { fillScript = fn; },
    set resolveScript(fn: typeof resolveScript) { resolveScript = fn; },
    posByCoin,
    orderLog,
    pushL2Symbol,
    start,
    close() { engine.close(); removeTempDir(dir); },
    async restart() {
      engine.close();
      store = openVarLighterStore(dbPath);
      sockets.length = 0;
      engine = boot();
      await start();
    },
  };
}

test('需求1：l2_band 纯双轨屏蔽中轴 revert/止损/超时并置 dualRail，保留 singleLeg 修平与收口、MarginGuardian 与 manual，且 standard 零回归', async t => {
  const h = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200 });
  t.after(() => h.close());
  await h.start();

  // 1) 开出常规 l2_band 仓位（a_rich：xyz=100.10, io=100.00）
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1);
  const clip = h.engine.live()!.active()[0]!;
  assert.equal(h.engine.views.live().marks?.[clip.id]?.dualRail, true, '常规 l2_band 持仓应标记 dualRail: true');

  // 2) 中轴回归 + 超过止损线（xyz 大幅上涨亏损 > stopBps）+ 超过最长持仓时间（+120m）均不得触发平仓！
  const beforeNoExit = h.orderLog.length;
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[100.00, 1.0]], [[100.02, 1.0]], [[99.99, 1.0]], [[100.01, 1.0]]); // 中轴
  await h.engine.live()!.idle();
  h.clock += 120 * 60_000; // 超时 + 深亏
  h.pushL2Symbol('NVDA', [[103.00, 1.0]], [[103.02, 1.0]], [[99.99, 1.0]], [[100.01, 1.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.orderLog.length, beforeNoExit, 'l2_band 常规持仓命中中轴/止损/超时时零平仓发单');
  assert.equal(h.engine.live()!.active().length, 1);

  // 3) 对侧双轨信号（a_cheap）才触发 rolling_unwind 平仓
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 2.0]], [[100.00, 2.0]], [[100.02, 2.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, '对侧双轨信号触发后正常平清');

  // 4) 构造 open 态双腿失衡切片（0.5 vs 0.2）-> advance() 自动 singleLeg=true 并发 reduceOnly flatten 至配平后由止损收口
  h.clock += 120_000;
  await h.engine.refreshAccounts(() => new AbortController().signal);
  h.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 1, `expected 1 active clip, skip=${JSON.stringify(h.engine.views.live().lastSkip)}`);
  const broken = h.engine.live()!.active()[0]!;
  // 人为注入 B 腿仅剩 0.2 的异常失衡 open 切片（同步账户持仓）
  broken.b.exitQty = Number((broken.b.qty - 0.2).toFixed(2));
  h.posByCoin['io:NVDA'] = 0.2;
  h.store.saveLive(broken);
  const beforeFix = h.orderLog.length;
  h.engine.live()!.tick();
  await h.engine.live()!.idle();
  const fixOrders = h.orderLog.slice(beforeFix);
  assert.ok(fixOrders.length >= 1 && fixOrders[0]!.venue === 'xyz' && fixOrders[0]!.reduceOnly === true, 'open 态失衡应立即对溢出腿发 reduceOnly 修平');
  assert.equal(broken.singleLeg, true);
  assert.equal(h.engine.views.live().marks?.[broken.id]?.dualRail, undefined, 'singleLeg 幸存片不再走 dualRail，恢复止损/超时收口');

  // singleLeg 切片在超时/深亏下可自动收口
  h.clock += 120 * 60_000;
  h.pushL2Symbol('NVDA', [[103.00, 2.0]], [[103.02, 2.0]], [[99.99, 2.0]], [[100.01, 2.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 0, 'singleLeg 切片触发 stop 自动平仓收口');

  // 5) 验证 standard 档位零回归（需越过 standard 的 4×滑点入场门槛 ~103bps，再中轴回归正常触发 revert）
  const stdH = setupNetEngineHarness({ profile: 'standard', clipUsd: 60, maxPairNotionalUsd: 200 });
  t.after(() => stdH.close());
  await stdH.start();
  stdH.clock += 5_000;
  stdH.pushL2Symbol('NVDA', [[101.20, 1.0]], [[101.22, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await stdH.engine.live()!.idle();
  assert.equal(stdH.engine.live()!.active().length, 1);
  stdH.clock += 5_000;
  stdH.pushL2Symbol('NVDA', [[100.00, 1.0]], [[100.02, 1.0]], [[99.99, 1.0]], [[100.01, 1.0]]);
  await stdH.engine.live()!.idle();
  assert.equal(stdH.engine.live()!.active().length, 0, 'standard 档位中轴回归仍正常 revert 平仓');
});

test('需求2：解除 maxClipsPerPair 与 maxOpen 连续加仓 + 跨片减仓（deleteLive 零幻象行）+ 并行/顺序一枪跨零翻仓及各异常降级', async t => {
  // maxOpen=1 + maxClipsPerPair=1，允许 NVDA 连续微单加仓到 maxPairNotionalUsd，同时拦截第 2 个配对 TSLA
  const nvdaKey = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  const h = setupNetEngineHarness({
    profile: 'l2_band',
    openMode: 'parallel_ioc',
    maxOpen: 1,
    maxClipsPerPair: 1,
    l2ShortVolMult: 0,
    clipUsd: 45, // 每笔 0.4 NVDA ($40.04 < $45)
    maxPairNotionalUsd: 100,
    tslaPair: true,
  });
  t.after(() => h.close());
  await h.start();

  // 加仓 1：0.4 NVDA ($40.04)
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[100.10, 0.8]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 0.8]]);
  await h.engine.live()!.idle();
  // 加仓 2：突破 maxClipsPerPair=1 与 limits.maxOpen=1 限制，继续同向加到 0.8 NVDA ($80.11)
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[100.18, 0.8]], [[100.20, 1.0]], [[99.98, 1.0]], [[100.00, 0.8]]);
  await h.engine.live()!.idle();
  assert.equal(h.engine.live()!.active().length, 2, 'limits.maxOpen=1 与 maxClipsPerPair=1 下同一配对可连续加仓');

  // 新开第 2 个配对 TSLA 仍受 limits.maxOpen=1 拦截
  const beforeTsla = h.orderLog.length;
  h.clock += 5_000;
  h.pushL2Symbol('TSLA', [[100.20, 1.0]], [[100.22, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await h.engine.live()!.idle();
  assert.equal(h.orderLog.filter(o => o.coin?.includes('TSLA')).length, 0, '第 2 个配对 TSLA 受 limits.maxOpen=1 拦截');
  void beforeTsla;

  // 对侧 L2 浅深度只够平 0.6（跨 C1=0.4 与 C2=0.4 -> 留 C2=0.2 open）：验证 cross_unwind 全 reduceOnly: true 且 deleteLive 零幻象行
  await h.engine.views.arbConfig({ ...h.engine.views.arb().config, clipUsd: 65 });
  h.clock += 5_000;
  const beforeCrossUnwind = h.orderLog.length;
  // a_cheap 对侧：买 A (asks 上方 1.2 * 0.5 = 0.6), 卖 B (bids 1.2 * 0.5 = 0.6)
  h.pushL2Symbol('NVDA', [[99.88, 1.0]], [[99.90, 1.2]], [[100.00, 1.2]], [[100.02, 1.0]]);
  await h.engine.live()!.idle();
  const cuOrders = h.orderLog.slice(beforeCrossUnwind);
  assert.equal(cuOrders.length, 2);
  assert.equal(cuOrders.every(o => o.reduceOnly === true), true, 'cross_unwind 双腿必须严格 reduceOnly=true');
  assert.equal(cuOrders[0]!.qty, 0.6, `cuOrders=${JSON.stringify(cuOrders)} clipUsd=${h.engine.views.arb().config.clipUsd} adaptClip=${h.engine.views.arb().candidates[0]?.adaptive?.clipUsd}`);
  const activeAfterCU = h.engine.live()!.active();
  assert.equal(activeAfterCU.length, 1, 'C1 已结算平清、C2 精确剩余 0.2 恢复 open，载体 P_exec 已删除');
  assert.ok(Math.abs((activeAfterCU[0]!.a.qty - activeAfterCU[0]!.a.exitQty) - 0.2) < 1e-6);
  assert.equal(h.store.liveTotals().trades, 1, 'liveTotals 仅计已真实关闭的 C1（1 笔），载体单无幻象已平记录');

  // 重设为 [0.4, 0.6] 并测试并行 placeBatch 一枪跨零翻仓（plan=1.5 -> 跨零建新 0.5）：验证期间 MarginGuardian 与手动 close 被拒绝锁定
  h.engine.live()!.signalClose(nvdaKey, 'manual');
  await h.engine.live()!.idle();
  await h.engine.views.arbConfig({ ...h.engine.views.arb().config, clipUsd: 65, maxPairNotionalUsd: 200 });
  h.clock += 610_000;
  await h.engine.refreshAccounts(() => new AbortController().signal);
  h.pushL2Symbol('NVDA', [[100.10, 0.8]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 0.8]]);
  await h.engine.live()!.idle(); // 0.4
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await h.engine.live()!.idle(); // 再加 0.5 -> 共 0.9
  assert.equal(h.engine.live()!.active().length, 2);

  // 保持 clipUsd=65（无需伪装抬高到 160）即持有 0.9 ($90) 时一枪翻仓 1.4 ($140 -> 反向新仓 0.5=$50 <= clipUsd=65)!
  await h.engine.views.arbConfig({ ...h.engine.views.arb().config, clipUsd: 65, maxPairNotionalUsd: 200 });
  h.clock += 5_000;
  const beforeFlip = h.orderLog.length;
  // L2 深度允许 1.4（0.9 旧 + 0.5 反手），placeBatch reduceOnly=false 一枪跨零！
  h.pushL2Symbol('NVDA', [[99.88, 2.0]], [[99.90, 2.8]], [[100.00, 2.8]], [[100.02, 2.0]]);
  await h.engine.live()!.idle();
  const flipOrders = h.orderLog.slice(beforeFlip);
  assert.equal(flipOrders.length, 2);
  assert.equal(flipOrders[0]!.batch, true);
  assert.equal(flipOrders[0]!.qty, 1.4);
  assert.equal(flipOrders.every(o => o.reduceOnly === false), true, '一枪跨零翻仓必须发 reduceOnly=false');
  const postFlipActive = h.engine.live()!.active();
  assert.equal(postFlipActive.length, 1, '旧 C1/C2 精确结清，P_exec 原地晋升为 P_new');
  const pNew = postFlipActive[0]!;
  assert.equal(pNew.direction, 'a_cheap');
  assert.equal(pNew.l2NetExec, undefined);
  assert.equal(pNew.singleLeg, false);
  assert.ok(Math.abs(pNew.a.qty - 0.5) < 1e-6 && Math.abs(pNew.b.qty - 0.5) < 1e-6, `pNew=${JSON.stringify({ a: pNew.a.qty, b: pNew.b.qty, orders: flipOrders, clipsBefore: postFlipActive.length })} arbLog=${JSON.stringify(h.store.events(6))}`);
  assert.ok((pNew.strategy?.notionalUsd ?? 999) < 60, 'P_new.strategy.notionalUsd 按 0.5 新仓缩放，非原翻仓总额 140');
});

test('需求2 顺序链路 & 异常：未跨零强制 hedgeReduceOnly=true、同号/过零不对称瘸腿 100% reduceOnly 修复、MarginGuardian 降级纯平与 L039 崩溃恢复', async t => {
  // 1) sequential + wide_ioc：firstLeg 部分成交未跨零 (old=1.0, F_io=0.6 <= 1.0) -> 第二腿 xyz 强制 reduceOnly: true！
  const hSeq = setupNetEngineHarness({
    profile: 'l2_band',
    openMode: 'sequential',
    l2HedgeMode: 'wide_ioc',
    l2ShortVolMult: 0,
    clipUsd: 60,
    maxPairNotionalUsd: 200,
  });
  t.after(() => hSeq.close());
  await hSeq.start();
  hSeq.clock += 5_000;
  hSeq.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hSeq.engine.live()!.idle();
  hSeq.clock += 5_000;
  hSeq.pushL2Symbol('NVDA', [[100.16, 1.0]], [[100.18, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hSeq.engine.live()!.idle();
  assert.equal(hSeq.engine.live()!.active().length, 2); // 0.5 + 0.5 = 1.0

  // 保持 clipUsd=60（无需抬高到 160）holding 1.0 -> 翻仓 1.5
  const beforeSeqFlip = hSeq.orderLog.length;
  hSeq.fillScript = order => {
    if (order.venue === 'entropy' && !order.reduceOnly) return { filledQty: 0.6, note: 'partial_uncrossed' };
    return { filledQty: order.qty, note: 'hedge_ok' };
  };
  hSeq.clock += 5_000;
  hSeq.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hSeq.engine.live()!.idle();
  const seqOrders = hSeq.orderLog.slice(beforeSeqFlip);
  assert.equal(seqOrders.length, 2);
  assert.equal(seqOrders[0]!.venue, 'entropy');
  assert.equal(seqOrders[0]!.reduceOnly, false, `seqOrders=${JSON.stringify(seqOrders)} active=${JSON.stringify(hSeq.engine.live()!.active().map(p => ({ dir: p.direction, qty: p.a.qty, bQty: p.b.qty })))} events=${JSON.stringify(hSeq.store.events(5))}`);
  assert.equal(seqOrders[1]!.venue, 'xyz');
  assert.equal(seqOrders[1]!.qty, 0.6);
  assert.equal(seqOrders[1]!.reduceOnly, true, '首腿实际只成交 0.6 <= 旧仓 1.0 未跨零时，第二腿必须自动强制 reduceOnly=true');
  assert.equal(hSeq.engine.live()!.active().length, 1);
  assert.equal(hSeq.engine.live()!.active()[0]!.direction, 'a_rich', '未跨零零反向新仓建立');

  // 2) 经典跨零同号裂口不对称修复：old=1.0, flip=1.5, F_xyz=1.2, F_io=0.7 (netXyz=+0.2, netIo=+0.3) 且对冲窗追单未成/关闭 -> 双腿均发 reduceOnly=true 归零！
  const hAsym = setupNetEngineHarness({ profile: 'l2_band', openMode: 'parallel_ioc', clipUsd: 60, maxPairNotionalUsd: 200, l2ShortVolMult: 0 });
  t.after(() => hAsym.close());
  await hAsym.start();
  // 模拟 hedgeWaitSec=0（如已超对冲窗口直接进入 settle 净仓修复）
  const liveExecMoreNow = hAsym.store.state<Record<string, unknown>>(LIVE_EXEC_MORE_KEY) ?? {};
  hAsym.engine.views.liveSettings({ exec: { ...liveExecMoreNow, hedgeWaitSec: 0 } });
  hAsym.clock += 5_000;
  hAsym.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hAsym.engine.live()!.idle();
  hAsym.clock += 5_000;
  hAsym.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hAsym.engine.live()!.idle(); // old = 1.0 (0.5 + 0.5)
  hAsym.fillScript = order => {
    if (!order.reduceOnly && order.batch) {
      return { filledQty: order.venue === 'xyz' ? 1.2 : 0.7, note: 'split_across_zero' };
    }
    return { filledQty: order.qty, note: 'repair_filled' };
  };
  hAsym.clock += 5_000;
  const beforeAsym = hAsym.orderLog.length;
  hAsym.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hAsym.engine.live()!.idle();
  const asymOrders = hAsym.orderLog.slice(beforeAsym);
  const repairOrders = asymOrders.slice(2);
  assert.equal(repairOrders.length, 2, `split_across_zero 触发双腿同时 reduceOnly=true 修平回零, asym=${JSON.stringify(asymOrders)}`);
  assert.equal(repairOrders.every(o => o.reduceOnly === true), true);
  assert.equal(hAsym.engine.live()!.active().length, 0, '双腿归零结算，旧仓全闭、P_exec 已删除');
  assert.equal(hAsym.posByCoin['xyz:NVDA'], 0);
  assert.equal(hAsym.posByCoin['io:NVDA'], 0);

  // 3) 同向均已跨零但 A 过量：old=1.0, F_xyz=1.4, F_io=1.1 -> 仅对 A 发 sell 0.3 reduceOnly=true，精准保留 0.1 反向新仓
  hAsym.fillScript = null;
  hAsym.clock += 610_000;
  await hAsym.engine.refreshAccounts(() => new AbortController().signal);
  await hAsym.engine.views.arbConfig({ ...hAsym.engine.views.arb().config, clipUsd: 60 });
  hAsym.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hAsym.engine.live()!.idle();
  hAsym.clock += 5_000;
  hAsym.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hAsym.engine.live()!.idle(); // old = 1.0
  hAsym.fillScript = order => {
    if (!order.reduceOnly && order.batch) {
      return { filledQty: order.venue === 'xyz' ? 1.4 : 1.1, note: 'over_crossed' };
    }
    return { filledQty: order.qty, note: 'repair_filled' };
  };
  hAsym.clock += 5_000;
  const beforeOver = hAsym.orderLog.length;
  hAsym.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hAsym.engine.live()!.idle();
  const overRepairs = hAsym.orderLog.slice(beforeOver + 2);
  assert.equal(overRepairs.length, 1);
  assert.equal(overRepairs[0]!.venue, 'xyz');
  assert.equal(overRepairs[0]!.side, 'sell');
  assert.equal(overRepairs[0]!.qty, 0.3);
  assert.equal(overRepairs[0]!.reduceOnly, true);
  assert.equal(hAsym.engine.live()!.active().length, 1);
  const overNew = hAsym.engine.live()!.active()[0]!;
  assert.ok(Math.abs(overNew.a.qty - 0.1) < 1e-6);
  assert.equal(overNew.singleLeg, false, 'P0-1: 过零修复后晋升的新仓 P_new 保持平衡，singleLeg 必须为 false');
  assert.equal(hAsym.engine.views.live().marks?.[overNew.id]?.dualRail, true, 'P_new 恢复 dualRail=true 标记');

  // 4) MarginGuardian 触发或余额不足拦截翻仓新仓时，自动无感降级为 reduceOnly=true 纯平旧仓！
  const hGuard = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200, marginUsedPct: 10, l2ShortVolMult: 0 });
  t.after(() => hGuard.close());
  await hGuard.start();
  // P0-2 fail-closed：首轮保证金评估完成（10% normal）后才允许开新仓
  await hGuard.engine.guardianTick();
  hGuard.clock += 5_000;
  hGuard.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hGuard.engine.live()!.idle();
  hGuard.clock += 5_000;
  hGuard.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hGuard.engine.live()!.idle(); // old = 1.0 (0.5 + 0.5)
  // 拉高保证金使用率至 80%（> triggerPct 75%），MarginGuardian 周期触发先减 1 片 0.5 仍保留 1 片 0.5 且持续拦新开仓！
  hGuard.marginUsedUsd = 40_000;
  await hGuard.engine.guardianTick();
  await hGuard.engine.live()!.idle();
  assert.equal(hGuard.engine.live()!.active().length, 1, 'MarginGuardian 触发先平 1 片，仍留 1 片 open 等待对侧且持续阻断新开仓');
  hGuard.clock += 5_000;
  const beforeDowngrade = hGuard.orderLog.length;
  hGuard.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hGuard.engine.live()!.idle();
  const downOrders = hGuard.orderLog.slice(beforeDowngrade);
  assert.equal(downOrders.length, 2);
  assert.equal(downOrders.every(o => o.reduceOnly === true), true, '开新受限应自动降级为 reduceOnly=true 纯平旧仓');
  assert.equal(downOrders[0]!.qty, 0.5);
  assert.equal(hGuard.engine.live()!.active().length, 0);

  // 5) L039 崩溃恢复：placeBatch 返回 unknown 后重启，recoverFromAccount(actual - expected) 精确还原并晋升 P_new
  const hCrash = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200, l2ShortVolMult: 0 });
  t.after(() => hCrash.close());
  await hCrash.start();
  hCrash.clock += 5_000;
  hCrash.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hCrash.engine.live()!.idle();
  hCrash.clock += 5_000;
  hCrash.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hCrash.engine.live()!.idle(); // old = 1.0 (-1.0 xyz, +1.0 io)
  // 模拟交易所实际已成交 1.5（净仓变更为 xyz=+0.5, io=-0.5），但回报丢包返 unknown
  hCrash.fillScript = order => {
    const coin = order.coin!;
    const sign = order.side === 'buy' ? 1 : -1;
    hCrash.posByCoin[coin] = Number(((hCrash.posByCoin[coin] ?? 0) + sign * order.qty).toFixed(4));
    return { kind: 'unknown', reason: 'network_lost' };
  };
  hCrash.clock += 5_000;
  hCrash.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hCrash.engine.live()!.idle();
  // 验证 C1/C2 已被锁定 closingBy，P_exec 保留 pending & pendingB；并且锁定期间 MarginGuardian/manual 拒绝操作
  const lockedPos = hCrash.engine.live()!.active().filter(p => Boolean(p.closingBy));
  assert.equal(lockedPos.length, 2, 'C1/C2 已被 P_exec 原子锁定');
  assert.throws(() => hCrash.engine.live()!.close({ id: lockedPos[0]!.id }), /协调/);
  assert.equal(
    pickGuardianUnwindClip(hCrash.engine.live()!.active(), ['xyz']),
    null,
    'MarginGuardian 跳过 closingBy 锁定中的瞬态切片',
  );

  // 崩溃重启且查单持续超时（unknown）并越过 ORDER_EXPIRY_MS.entropy（60s，P1-7）-> recoverFromAccount 自动还原 1.5 并晋升 P_new=0.5！
  hCrash.fillScript = null;
  hCrash.resolveScript = () => ({ kind: 'unknown', reason: 'query_timeout' });
  await hCrash.restart();
  hCrash.clock += 65_000;
  await hCrash.engine.refreshAccounts(() => new AbortController().signal);
  hCrash.engine.live()!.tick();
  await hCrash.engine.live()!.idle();
  assert.equal(hCrash.engine.live()!.active().length, 1);
  assert.equal(hCrash.engine.live()!.active()[0]!.direction, 'a_cheap');
  assert.ok(Math.abs(hCrash.engine.live()!.active()[0]!.a.qty - 0.5) < 1e-6, '重启通过 recoverFromAccount 精确还原 P_new=0.5');

  // 6) L095/L212：placeBatch 中 slotA 已确认成交落盘、slotB 仍为 unknown pendingB 崩溃重启
  const hCrash2 = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200, l2ShortVolMult: 0 });
  t.after(() => hCrash2.close());
  await hCrash2.start();
  hCrash2.clock += 5_000;
  hCrash2.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hCrash2.engine.live()!.idle();
  hCrash2.clock += 5_000;
  hCrash2.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hCrash2.engine.live()!.idle(); // old = 1.0
  // slotA (xyz) 返回 done 1.5；slotB (io) 实际在交易所成交 1.5 但回报返回 unknown
  hCrash2.fillScript = order => {
    const coin = order.coin!;
    const sign = order.side === 'buy' ? 1 : -1;
    hCrash2.posByCoin[coin] = Number(((hCrash2.posByCoin[coin] ?? 0) + sign * order.qty).toFixed(4));
    if (order.venue === 'entropy') return { kind: 'unknown', reason: 'b_timeout' };
    return { kind: 'done', filledQty: order.qty };
  };
  hCrash2.clock += 5_000;
  hCrash2.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hCrash2.engine.live()!.idle();
  const partialCoord = hCrash2.engine.live()!.active().find(p => Boolean(p.l2NetExec));
  assert.ok(partialCoord && partialCoord.a.qty === 1.5 && partialCoord.pending === null && partialCoord.pendingB !== null,
    'slotA 已先落盘且 A 不重查，仅保留 slotB pendingB');

  hCrash2.fillScript = null;
  hCrash2.resolveScript = () => ({ kind: 'unknown', reason: 'query_timeout' });
  await hCrash2.restart();
  hCrash2.clock += 65_000;
  await hCrash2.engine.refreshAccounts(() => new AbortController().signal);
  hCrash2.engine.live()!.tick();
  await hCrash2.engine.live()!.idle();
  assert.equal(hCrash2.engine.live()!.active().length, 1);
  assert.ok(Math.abs(hCrash2.engine.live()!.active()[0]!.a.qty - 0.5) < 1e-6, '重启仅对 pendingB recoverFromAccount 并精确晋升 P_new=0.5');

  // 7) settleL2NetExec 写入事务异常重试幂等性 + stuck 协调单原子 dismiss
  const pFailDir = makeTempDir('dex-l2-txfail-');
  const pFailStoreRaw = openVarLighterStore(path.join(pFailDir, 'varlighter.sqlite'));
  t.after(() => { try { pFailStoreRaw.close(); } catch { /* noop */ } removeTempDir(pFailDir); });
  const pFailKeys = createLiveKeysStore(pFailDir);
  pFailKeys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  let txClk = T0;
  let throwOnSettleTx = true;
  const pFailPair = makePair('NVDA', 1);
  pFailStoreRaw.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pFailPair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, txClk);
  const cOld: LivePosition = {
    id: 'c-old-1', symbol: pFailPair.key, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: txClk - 5000, updatedAt: txClk - 5000, closedAt: null,
    a: { venue: 'xyz', accountHash: pFailKeys.read().keys.entropy!.address.toLowerCase(), symbol: 'xyz:NVDA', side: 'sell', qty: 0.5, entryQuote: 50, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pFailPair.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: pFailKeys.read().keys.entropy!.address.toLowerCase(), symbol: 'io:NVDA', side: 'buy', qty: 0.5, entryQuote: 50, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pFailPair.b.market, code: 'NVDA' },
    plan: { qty: 0.5, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 50, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  };
  pFailStoreRaw.saveLive(cOld);
  // fix accountHash matching accountHashOf
  cOld.a.accountHash = cOld.a.accountHash; // overwritten after trader init via live view or direct check
  let failTxCount = 0;
  const wrappedStore = {
    ...pFailStoreRaw,
    writeLiveTransaction(work: () => void) {
      if (throwOnSettleTx && failTxCount === 0 && pFailStoreRaw.liveActive().some(p => p.l2NetExec && p.step === 'settle' && !p.pending && !p.pendingB && p.a.qty > 0)) {
        failTxCount++;
        throw new Error('SQLITE_BUSY simulated');
      }
      return pFailStoreRaw.writeLiveTransaction(work);
    },
  };
  const { accountHashOf } = await import('../src/varlighter/livekeys.ts');
  const hHashA = accountHashOf('xyz', pFailKeys.read().keys)!;
  const hHashB = accountHashOf('entropy', pFailKeys.read().keys)!;
  cOld.a.accountHash = hHashA;
  cOld.b.accountHash = hHashB;
  pFailStoreRaw.saveLive(cOld);
  const txTrader = createLiveTrader({
    store: wrappedStore,
    keys: pFailKeys,
    now: () => txClk,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: () => ({
      async place() { return { kind: 'done', filledQty: 0.8, avgPrice: 100, note: 'ok' }; },
      async placeBatch(batch) { return batch.map(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 100, note: 'ok' })); },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    pairOf: () => pFailPair,
    quote: leg => leg.venue === 'xyz'
      ? { bid: 99.85, ask: 99.88, at: txClk, changedAt: txClk - 500, bidSz: 5, askSz: 5 }
      : { bid: 100.00, ask: 100.02, at: txClk, changedAt: txClk - 500, bidSz: 5, askSz: 5 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: txClk, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });
  const flipCommit = txTrader.prepare(pFailPair, {
    direction: 'a_cheap', notionalUsd: 80, signalAt: txClk, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 1, maxPairNotionalUsd: 500, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc' },
    exactPlan: { aQty: 0.8, bQty: 0.8, aExpected: 99.88, bExpected: 100.00, notionalUsd: 80 },
    l2NetExec: { mode: 'cross_zero_flip', targets: [{ id: 'c-old-1', remA: 0.5, remB: 0.5, oldNotionalUsd: 50 }], oldTotalA: 0.5, oldTotalB: 0.5, oldTotalNotionalUsd: 50, oldDirection: 'a_rich' },
    strategy: { entrySpread: -12, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, sampleAt(pFailPair.key, txClk, 99.865, 100.01));
  assert.equal(typeof flipCommit, 'function');
  (flipCommit as () => void)();
  await txTrader.idle();
  assert.equal(failTxCount, 1, '首次 settleL2NetExec 落盘抛错被安全捕获且不污染内存');
  assert.equal(txTrader.active().some(p => p.id === 'c-old-1' && Boolean(p.closingBy)), true, '落盘失败时旧切片锁定完好');
  throwOnSettleTx = false;
  txClk += 6_000;
  txTrader.tick();
  await txTrader.idle();
  assert.equal(txTrader.active().length, 1);
  assert.ok(Math.abs(txTrader.active()[0]!.a.qty - 0.3) < 1e-6, '重试后幂等结算完成并晋升 P_new=0.3');

  // atomic dismiss of stuck P_exec closes locked child slices together
  const stuckChild: LivePosition = { ...structuredClone(cOld), id: 'child-stuck', state: 'closing', closeReason: 'rolling_unwind', closingBy: 'coord-stuck' };
  const stuckCoord: LivePosition = {
    ...structuredClone(cOld), id: 'coord-stuck', direction: 'a_cheap', state: 'stuck', step: 'settle',
    a: { ...cOld.a, side: 'buy', qty: 0.2, entryQuote: 20, exitQty: 0, exitQuote: 0, feesUsd: 0 },
    b: { ...cOld.b, side: 'sell', qty: 0, entryQuote: 0, exitQty: 0, exitQuote: 0, feesUsd: 0 },
    l2NetExec: { mode: 'cross_zero_flip', targets: [{ id: 'child-stuck', remA: 0.5, remB: 0.5, oldNotionalUsd: 50 }], oldTotalA: 0.5, oldTotalB: 0.5, oldTotalNotionalUsd: 50, oldDirection: 'a_rich', phase: 'executing' },
  };
  pFailStoreRaw.saveLive(stuckChild);
  pFailStoreRaw.saveLive(stuckCoord);
  const dismissTrader = createLiveTrader({
    store: pFailStoreRaw,
    keys: pFailKeys,
    now: () => txClk,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: () => ({ async place() { return { kind: 'done', filledQty: 0, avgPrice: null, note: 'none' }; }, async resolve() { return { kind: 'absent', reason: 'none' }; } }),
    pairOf: () => pFailPair,
    quote: () => null,
    takerFeeBps: () => 1,
    account: () => null,
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
  });
  assert.throws(() => dismissTrader.close({ id: 'child-stuck' }), /协调/);
  dismissTrader.dismiss({ id: 'coord-stuck', confirm: 'DISMISS' });
  assert.equal(dismissTrader.active().some(p => p.id === 'child-stuck' || p.id === 'coord-stuck'), false, 'stuck 协调单 dismiss 原子释放并关闭全部锁定子片');
});

test('需求3 & 回测：l2PreSendGuard 三处开关、quoteProblem/growthMode 严格保留、persistableArbConfig 剥离省略与 backtest 对齐', async t => {
  // 1) persistableArbConfig 兼容性与 readArbConfig 布尔校验
  assert.throws(() => readArbConfig({ ...DEFAULT_ARB_CONFIG, l2PreSendGuard: 'yes' }), /布尔值/);
  const l2Default = readArbConfig({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band' });
  assert.equal(l2Default.l2PreSendGuard, true);
  assert.equal('l2PreSendGuard' in persistableArbConfig(l2Default), false, 'l2_band 默认 true 时省略 l2PreSendGuard，直接兼容 v0.226.0 回滚');
  const l2Off = readArbConfig({ ...DEFAULT_ARB_CONFIG, profile: 'l2_band', l2PreSendGuard: false });
  assert.equal(persistableArbConfig(l2Off).l2PreSendGuard, false, '显式关闭时落库保存 false');
  const stdStripped = persistableArbConfig({ ...l2Off, profile: 'standard' });
  assert.equal('l2PreSendGuard' in stdStripped, false, '非 l2_band 档位自动剥离 l2PreSendGuard');

  // 2) live.ts 三处接线验证：verifyEntropy 后价差塌缩（仍在 limit 内）
  const dir = makeTempDir('dex-l2-guard-');
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
  const keys = createLiveKeysStore(dir);
  keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  let clock = T0;
  let pair = makePair('NVDA', 1);
  let quote = { aBid: 100.12, aAsk: 100.13, bBid: 99.99, bAsk: 100.00 };
  let afterVerifyHook: (() => void) | null = null;
  let ordersSent = 0;
  store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, clock);
  store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clock);

  const trader = createLiveTrader({
    store,
    keys,
    now: () => clock,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: () => ({
      async place() { ordersSent++; return { kind: 'done', filledQty: 0.5, avgPrice: 100, note: 'ok' }; },
      async placeBatch(batch) { ordersSent += batch.length; return batch.map(o => ({ kind: 'done', filledQty: o.qty, avgPrice: 100, note: 'ok' })); },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    verifyEntropy: async () => { afterVerifyHook?.(); return () => {}; },
    pairOf: () => pair,
    quote: leg => leg.venue === 'xyz'
      ? { bid: quote.aBid, ask: quote.aAsk, at: clock, changedAt: clock - 500, bidSz: 5, askSz: 5 }
      : { bid: quote.bBid, ask: quote.bAsk, at: clock, changedAt: clock - 500, bidSz: 5, askSz: 5 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: clock, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });

  const makeSignal = (guardOn: boolean) => ({
    direction: 'a_rich' as const,
    notionalUsd: 50,
    signalAt: clock,
    openMode: 'parallel_ioc' as const,
    iocSlippageBps: 40,
    l2Band: true,
    clipPolicy: {
      isArb: true,
      maxClipsPerPair: 1,
      maxPairNotionalUsd: 500,
      clipCooldownMs: 1000,
      inventoryMode: 'rolling' as const,
      profile: 'l2_band' as const,
      l2HedgeMode: 'wide_ioc' as const,
      l2PreSendGuard: guardOn,
    },
    check: { entryBps: 5, exitBps: 0, stopBps: 20, slippageBps: 40, minNetBps: 1 },
    exactPlan: { aQty: 0.5, bQty: 0.5, aExpected: 100.12, bExpected: 100.00, notionalUsd: 50 },
    strategy: {
      entrySpread: 12, entryBaseline: 0, entryRegime: 'rth' as const,
      aFeeBps: 0.9, bFeeBps: 0.2, estimated: false,
    },
  });
  const baseSample = sampleAt(pair.key, clock, 100.06, 99.995);

  // 开启时：verifyEntropy 期间价差塌缩至 3 bps (< entryBps=5，仍在 40bps limit 内)，firstLegProblem 必须拦住 0 发单！
  afterVerifyHook = () => { quote = { aBid: 100.03, aAsk: 100.04, bBid: 99.99, bAsk: 100.00 }; };
  const commitOn = trader.prepare(pair, makeSignal(true), baseSample);
  assert.equal(typeof commitOn, 'function');
  (commitOn as () => void)();
  await trader.idle();
  assert.equal(ordersSent, 0, 'l2PreSendGuard=true 时 verify 后价差塌缩被 firstLegProblem 拦截 0 发单');

  // 关闭时：verifyEntropy 后价差 3 bps 放行发单！
  clock += 10_000;
  quote = { aBid: 100.12, aAsk: 100.13, bBid: 99.99, bAsk: 100.00 };
  const commitOff = trader.prepare(pair, makeSignal(false), { ...baseSample, t: clock, receivedAt: clock, decisionAt: clock });
  assert.equal(typeof commitOff, 'function');
  (commitOff as () => void)();
  await trader.idle();
  assert.equal(ordersSent, 2, 'l2PreSendGuard=false 时跳过 liveSpreadProblem 顺利放行发单');

  // 但即使 l2PreSendGuard=false，一档越限价 (quoteProblem) 仍必须拦截！
  clock += 10_000;
  quote = { aBid: 100.12, aAsk: 100.13, bBid: 99.99, bAsk: 100.00 };
  afterVerifyHook = () => { quote = { aBid: 90.00, aAsk: 90.01, bBid: 99.99, bAsk: 100.00 }; }; // 远低于 limit 99.7
  trader.close({ id: trader.active()[0]!.id });
  await trader.idle();
  clock += 610_000;
  const ordersBeforeQuoteBlock = ordersSent;
  const commitCross = trader.prepare(pair, makeSignal(false), { ...baseSample, t: clock, receivedAt: clock, decisionAt: clock });
  assert.equal(typeof commitCross, 'function');
  (commitCross as () => void)();
  await trader.idle();
  assert.equal(ordersSent, ordersBeforeQuoteBlock, 'l2PreSendGuard=false 时一档越限价 quoteProblem 仍严格拦截');

  // 3) requireGrowthMode 在 l2PreSendGuard=false 时仍严格拦截
  const hGrowth = setupNetEngineHarness({ profile: 'l2_band', l2PreSendGuard: false, growthEnabled: false });
  t.after(() => hGrowth.close());
  await hGrowth.start();
  hGrowth.clock += 5_000;
  hGrowth.pushL2Symbol('NVDA', [[100.20, 2.0]], [[100.22, 2.0]], [[99.98, 2.0]], [[100.00, 2.0]]);
  await hGrowth.engine.live()!.idle();
  assert.equal(hGrowth.orderLog.length, 0, 'l2PreSendGuard=false 下 requireGrowthMode=true 仍严格拦截非 growthMode 合约');

  // 4) backtest.ts 同步测试（P1-1）：clipUsd=60 叠两片 $60=$120 后无 revert/stop/timeout，对侧一枪平清 $120 并反向新建 ~$60 openPosition！
  const sym = pair.key;
  const samples: Sample[] = [];
  for (let i = 0; i < 65; i++) {
    const tSamp = T0 - (80 - i) * 60_000;
    const osc = (i % 4 - 1.5) * 0.02;
    samples.push(sampleAt(sym, tSamp, 100 + osc, 100));
  }
  const baseT = T0;
  samples.push(sampleAt(sym, baseT + 60_000, 100.12, 100.00)); // 加仓 1 (a_rich, $60)
  samples.push(sampleAt(sym, baseT + 120_000, 100.18, 100.00)); // 加仓 2 (a_rich, $60 -> 共 $120, 突破 maxClipsPerPair=1)
  samples.push(sampleAt(sym, baseT + 180_000, 100.00, 100.00)); // 中轴回归：不得平
  samples.push(sampleAt(sym, baseT + 240_000, 102.00, 100.00)); // 深亏 > stopBps：不得止损
  samples.push(sampleAt(sym, baseT + 120 * 60_000, 102.00, 100.00)); // 超最长持有：不得超时
  samples.push(sampleAt(sym, baseT + 121 * 60_000, 99.85, 100.00)); // 对侧双轨（clipUsd=$60，突破单笔 $60 上限平 $120 并反手建新 ~$60！）
  const bt = runBacktest(
    sym,
    'equity',
    samples,
    baseT,
    baseT + 122 * 60_000,
    { ...DEFAULT_SYMBOL, enabled: true, directional: undefined } as typeof DEFAULT_SYMBOL,
    { ...DEFAULT_GLOBAL, minSamples: 15, slippageBps: 20, minNetBps: 1, xyzFeeBps: 0.9, entropyFeeBps: 0.2 },
    { aFeeBps: 0.9, bFeeBps: 0.2 },
    {
      ...DEFAULT_ARB_CONFIG,
      enabled: true,
      pairs: [sym],
      profile: 'l2_band',
      inventoryMode: 'rolling',
      clipUsd: 60,
      maxPairNotionalUsd: 200,
      maxClipsPerPair: 1,
      clipCooldownSec: 1,
      minEntryBps: 2,
      l2MinOrderUsd: 10,
      l2InvFloorFrac: 0.25,
      l2InvScaleBps: 10,
      l2UpperBps: 3,
      l2LowerBps: 3,
      refreshSec: 60,
    } as ArbConfig,
  );
  assert.equal(bt.trades.some(tr => tr.reason === 'revert' || tr.reason === 'stop' || tr.reason === 'timeout'), false, 'backtest l2_band 无中轴/止损/超时平仓');
  assert.equal(bt.trades.length, 4, 'clipUsd=60 连续叠加至 $200 的全部 4 片均由对侧轨道一次性跨片平清');
  assert.equal(bt.trades.every(tr => tr.reason === 'rolling_unwind'), true);
  assert.ok(bt.open && bt.open.direction === 'a_cheap' && bt.open.notionalUsd >= 55 && bt.open.notionalUsd <= 65,
    `backtest 应在一枪清仓 $200 后建起 ~$60 反向持仓：${JSON.stringify(bt.open)}`);
});

test('P0-2/P1-2/P1-3/P2-1/P2-2/P2-3/P3-2：降级三路、非对称精度余量守恒、多片去粉尘、rollbackTargetLock/孤儿清理与 gateOf 回归', async t => {
  // A) 非 1:1 乘数（ratio=10）cross_unwind 受 oldTotalB/ratio 严格封顶 + rollbackTargetLock + 孤儿清理 + 部分减仓单腿 audit
  const dirA = makeTempDir('dex-l2-ratio-');
  const storeA = openVarLighterStore(path.join(dirA, 'varlighter.sqlite'));
  t.after(() => { try { storeA.close(); } catch { /* noop */ } removeTempDir(dirA); });
  const keysA = createLiveKeysStore(dirA);
  keysA.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const { accountHashOf } = await import('../src/varlighter/livekeys.ts');
  const hHashA = accountHashOf('xyz', keysA.read().keys)!;
  const hHashB = accountHashOf('entropy', keysA.read().keys)!;
  let clkA = T0;
  const basePair = makePair('NVDA', 10);
  const pairA: PairInfo = {
    ...basePair,
    a: { ...basePair.a, market: { ...basePair.a.market, sizeDecimals: 4, minBase: 0.0001, minQuote: 1 } },
    b: { ...basePair.b, market: { ...basePair.b.market, sizeDecimals: 2, minBase: 0.01, minQuote: 1 } },
  };
  storeA.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairA.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, clkA);
  storeA.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clkA);
  storeA.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clkA);

  const c1: LivePosition = {
    id: 'r-c1', symbol: pairA.key, direction: 'a_rich', ratio: 10, state: 'open', step: 'settle',
    openedAt: clkA - 20_000, updatedAt: clkA - 20_000, closedAt: null,
    a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:NVDA', side: 'sell', qty: 0.3, entryQuote: 30, exitQty: 0, exitQuote: 0, feesUsd: 0.03, estimated: false, market: pairA.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:NVDA', side: 'buy', qty: 3.0, entryQuote: 30, exitQty: 0, exitQuote: 0, feesUsd: 0.03, estimated: false, market: pairA.b.market, code: 'NVDA' },
    plan: { qty: 0.3, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 30, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  };
  const c2: LivePosition = {
    ...structuredClone(c1),
    id: 'r-c2',
    state: 'closing',
    closeReason: 'rolling_unwind',
    closingBy: 'missing-orphan-carrier',
    a: { ...c1.a, qty: 0.2, entryQuote: 20, feesUsd: 0.02 },
    b: { ...c1.b, qty: 2.0, entryQuote: 20, feesUsd: 0.02 },
    plan: { qty: 0.2, limit: 100 },
    strategy: { ...c1.strategy!, notionalUsd: 20 },
  };
  storeA.saveLive(c1);
  storeA.saveLive(c2);

  const ratioOrders: Array<{ leg: string; qty: number; reduceOnly: boolean; side: string; batch: boolean }> = [];
  let failOnceOnCommit = true;
  const traderA = createLiveTrader({
    store: {
      ...storeA,
      writeLiveTransaction(work) {
        if (failOnceOnCommit) { failOnceOnCommit = false; throw new Error('PRE_SEND_FAIL'); }
        return storeA.writeLiveTransaction(work);
      },
    },
    keys: keysA,
    now: () => clkA,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: venue => ({
      async place(o) {
        ratioOrders.push({ leg: venue, qty: o.qty, reduceOnly: o.reduceOnly, side: o.side, batch: false });
        return { kind: 'done', filledQty: o.qty, avgPrice: venue === 'xyz' ? 100 : 10, note: 'repair' };
      },
      async placeBatch(batch) {
        return batch.map(o => {
          const v = o.dex === 'xyz' ? 'xyz' : 'entropy';
          ratioOrders.push({ leg: v, qty: o.qty, reduceOnly: o.reduceOnly, side: o.side, batch: true });
          return { kind: 'done', filledQty: o.qty, avgPrice: v === 'xyz' ? 100 : 10, note: 'ok' };
        });
      },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    pairOf: () => pairA,
    quote: leg => leg.venue === 'xyz'
      ? { bid: 99.85, ask: 99.88, at: clkA, changedAt: clkA - 500, bidSz: 5, askSz: 5 }
      : { bid: 10.00, ask: 10.01, at: clkA, changedAt: clkA - 500, bidSz: 50, askSz: 50 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: clkA, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });

  // 孤儿 c2 自动解锁恢复为 open！
  const unlockedOrphan = traderA.active().find(p => p.id === 'r-c2')!;
  assert.equal(unlockedOrphan.state, 'open', '启动自动解除无主 closingBy 孤儿锁定');
  assert.equal(unlockedOrphan.closingBy, undefined);

  const cuCommit = traderA.prepare(pairA, {
    direction: 'a_cheap', notionalUsd: 50, signalAt: clkA, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 1, maxPairNotionalUsd: 500, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc' },
    exactPlan: { aQty: 0.50, bQty: 5.00, aExpected: 99.88, bExpected: 10.00, notionalUsd: 50 },
    l2NetExec: {
      mode: 'cross_unwind',
      targets: [
        { id: 'r-c1', remA: 0.3, remB: 3.0, oldNotionalUsd: 30 },
        { id: 'r-c2', remA: 0.2, remB: 2.0, oldNotionalUsd: 20 },
      ],
      oldTotalA: 0.50,
      oldTotalB: 4.50, // P1-3: 故意低于 0.50 * 10 = 5.00，验证 cross_unwind 封顶不超过 oldTotalB=4.50 (aQty=0.45, bQty=4.50)！
      oldTotalNotionalUsd: 50,
      oldDirection: 'a_rich',
    },
    strategy: { entrySpread: -12, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, sampleAt(pairA.key, clkA, 99.865, 10.005));
  assert.equal(typeof cuCommit, 'function');
  (cuCommit as () => void)();
  await traderA.idle();
  // P2-1: 首次 commit 时 writeLiveTransaction 抛错触发 NotSentError -> rollbackTargetLock 恢复 item.pos.closingBy === undefined！
  assert.equal(traderA.active().every(p => p.closingBy === undefined), true, 'P2-1: rollbackTargetLock 清除 r-c1/r-c2 closingBy');
  clkA += 6_000;
  traderA.tick();
  await traderA.idle();
  assert.equal(ratioOrders.length, 2);
  assert.equal(ratioOrders[0]!.qty, 0.45, 'P1-3: cross_unwind A 腿受 oldTotalB/ratio 封顶为 0.45');
  assert.equal(ratioOrders[1]!.qty, 4.5, 'P1-3: cross_unwind B 腿受 oldTotalB 封顶为 4.50');
  const remainingR2 = traderA.active().find(p => p.id === 'r-c2');
  assert.ok(remainingR2 && Math.abs(remainingR2.b.qty - remainingR2.b.exitQty - 0.5) < 1e-6 && Math.abs(remainingR2.a.qty - remainingR2.a.exitQty - 0.05) < 1e-6);

  // A-bis) P0-2 & P3-2：aDec=4 (stepA=0.0001), bDec=2 (stepB=0.01), ratio=1 下 A 部分成交 0.2450 vs B 0.25（差值 0.0050 < coarseB=0.01 且均未平完 r-c -> closedTargets=[]）
  //       1) step: 'settle' 必须捕获并触发 reduceOnly=true 补齐 0.0050 A；
  //       2) P3-2: partial cross_unwind 无 closedTargets 时，singles 仍正确累计并记录事件！
  const dirStep = makeTempDir('dex-l2-step-');
  const storeStep = openVarLighterStore(path.join(dirStep, 'varlighter.sqlite'));
  t.after(() => { try { storeStep.close(); } catch { /* noop */ } removeTempDir(dirStep); });
  const keysStep = createLiveKeysStore(dirStep);
  keysStep.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const hashStepA = accountHashOf('xyz', keysStep.read().keys)!;
  const hashStepB = accountHashOf('entropy', keysStep.read().keys)!;
  let clkStep = T0;
  const pairStepBase = makePair('NVDA', 1);
  const pairStep: PairInfo = {
    ...pairStepBase,
    a: { ...pairStepBase.a, market: { ...pairStepBase.a.market, sizeDecimals: 4, minBase: 0.0001, minQuote: 0.1 } },
    b: { ...pairStepBase.b, market: { ...pairStepBase.b.market, sizeDecimals: 2, minBase: 0.01, minQuote: 0.1 } },
  };
  storeStep.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairStep.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, clkStep);
  storeStep.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clkStep);
  storeStep.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clkStep);
  const stepOld1: LivePosition = {
    id: 'step-c1', symbol: pairStep.key, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: clkStep - 10_000, updatedAt: clkStep - 10_000, closedAt: null,
    a: { venue: 'xyz', accountHash: hashStepA, symbol: 'xyz:NVDA', side: 'sell', qty: 0.30, entryQuote: 30, exitQty: 0, exitQuote: 0, feesUsd: 0.03, estimated: false, market: pairStep.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: hashStepB, symbol: 'io:NVDA', side: 'buy', qty: 0.30, entryQuote: 30, exitQty: 0, exitQuote: 0, feesUsd: 0.03, estimated: false, market: pairStep.b.market, code: 'NVDA' },
    plan: { qty: 0.30, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 30, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  };
  const stepOld2: LivePosition = {
    ...structuredClone(stepOld1),
    id: 'step-c2',
    a: { ...stepOld1.a, qty: 0.20, entryQuote: 20, feesUsd: 0.02 },
    b: { ...stepOld1.b, qty: 0.20, entryQuote: 20, feesUsd: 0.02 },
    plan: { qty: 0.20, limit: 100 },
    strategy: { ...stepOld1.strategy!, notionalUsd: 20 },
  };
  storeStep.saveLive(stepOld1);
  storeStep.saveLive(stepOld2);
  const stepOrders: Array<{ leg: string; qty: number; reduceOnly: boolean; side: string; batch: boolean }> = [];
  const traderStep = createLiveTrader({
    store: storeStep,
    keys: keysStep,
    now: () => clkStep,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: venue => ({
      async place(o) {
        stepOrders.push({ leg: venue, qty: o.qty, reduceOnly: o.reduceOnly, side: o.side, batch: false });
        return { kind: 'done', filledQty: o.qty, avgPrice: 100, note: 'repair' };
      },
      async placeBatch(batch) {
        return batch.map(o => {
          const v = o.dex === 'xyz' ? 'xyz' : 'entropy';
          const filled = v === 'xyz' ? 0.2450 : o.qty; // A 只成交 0.2450 (< 0.25, 差值 0.0050 < stepB=0.01!), step-c1/step-c2 均部分减仓不清零
          stepOrders.push({ leg: v, qty: filled, reduceOnly: o.reduceOnly, side: o.side, batch: true });
          return { kind: 'done', filledQty: filled, avgPrice: 100, note: 'partial_fill' };
        });
      },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    pairOf: () => pairStep,
    quote: leg => leg.venue === 'xyz'
      ? { bid: 99.85, ask: 99.88, at: clkStep, changedAt: clkStep - 500, bidSz: 5, askSz: 5 }
      : { bid: 100.00, ask: 100.02, at: clkStep, changedAt: clkStep - 500, bidSz: 5, askSz: 5 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: clkStep, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });
  const stepCommit = traderStep.prepare(pairStep, {
    direction: 'a_cheap', notionalUsd: 25, signalAt: clkStep, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 1, maxPairNotionalUsd: 500, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc' },
    exactPlan: { aQty: 0.25, bQty: 0.25, aExpected: 99.88, bExpected: 100.00, notionalUsd: 25 },
    l2NetExec: {
      mode: 'cross_unwind',
      targets: [
        { id: 'step-c1', remA: 0.30, remB: 0.30, oldNotionalUsd: 30 },
        { id: 'step-c2', remA: 0.20, remB: 0.20, oldNotionalUsd: 20 },
      ],
      oldTotalA: 0.50,
      oldTotalB: 0.50,
      oldTotalNotionalUsd: 50,
      oldDirection: 'a_rich',
    },
    strategy: { entrySpread: -12, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, sampleAt(pairStep.key, clkStep, 99.865, 100.01));
  assert.equal(typeof stepCommit, 'function');
  (stepCommit as () => void)();
  await traderStep.idle();
  const stepRepair = stepOrders.filter(o => !o.batch);
  assert.equal(stepRepair.length, 1, `P0-2: 细粒度 A 步长 mismatch 0.0050 (< stepB=0.01) 必须触发补齐, stepOrders=${JSON.stringify(stepOrders)}`);
  assert.equal(stepRepair[0]!.leg, 'xyz');
  assert.equal(stepRepair[0]!.side, 'buy');
  assert.equal(stepRepair[0]!.reduceOnly, true);
  assert.ok(Math.abs(stepRepair[0]!.qty - 0.005) < 1e-6);
  const rtAfterStep = storeStep.state<{ singles?: Record<string, number> }>('liveRuntime');
  assert.equal(rtAfterStep?.singles?.[pairStep.key], 1, 'P3-2: partial cross_unwind 无 closedTargets 时仍应计入连续单腿统计');
  assert.equal(storeStep.liveTotals().trades, 0, '部分减仓无 closedTargets 时 deleteLive 零幻象已平记录');
  // A2) P1-2 verifyEntropy 后 firstLegProblem 价差塌缩降级
  let verifyFlipHook: (() => void) | null = null;
  let subQuote = { bid: 99.85, ask: 99.88, bBid: 10.00, bAsk: 10.01 };
  const downOrdersA2: Array<{ leg: string; qty: number; reduceOnly: boolean }> = [];
  const dirA2 = makeTempDir('dex-l2-down2-');
  const storeA2 = openVarLighterStore(path.join(dirA2, 'varlighter.sqlite'));
  t.after(() => { try { storeA2.close(); } catch { /* noop */ } removeTempDir(dirA2); });
  const keysA2 = createLiveKeysStore(dirA2);
  keysA2.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const hHashA2 = accountHashOf('xyz', keysA2.read().keys)!;
  const hHashB2 = accountHashOf('entropy', keysA2.read().keys)!;
  let clkA2 = T0;
  const pairA2 = makePair('NVDA', 1);
  storeA2.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairA2.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, slippageBps: 50 } }, clkA2);
  storeA2.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clkA2);
  storeA2.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clkA2);
  storeA2.saveLive({
    ...c2,
    id: 'p-hold-big', symbol: pairA2.key, ratio: 1, state: 'open', step: 'settle', closingBy: undefined,
    a: { venue: 'xyz', accountHash: hHashA2, symbol: 'xyz:NVDA', side: 'sell', qty: 0.6, entryQuote: 60, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pairA2.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: hHashB2, symbol: 'io:NVDA', side: 'buy', qty: 0.6, entryQuote: 60, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pairA2.b.market, code: 'NVDA' },
    plan: { qty: 0.6, limit: 100 },
  });
  const traderA2 = createLiveTrader({
    store: storeA2,
    keys: keysA2,
    now: () => clkA2,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: venue => ({
      async place(o) { downOrdersA2.push({ leg: venue, qty: o.qty, reduceOnly: o.reduceOnly }); return { kind: 'done', filledQty: o.qty, avgPrice: 100, note: 'ok' }; },
      async placeBatch(batch) {
        return batch.map(o => {
          const v = o.dex === 'xyz' ? 'xyz' : 'entropy';
          downOrdersA2.push({ leg: v, qty: o.qty, reduceOnly: o.reduceOnly });
          return { kind: 'done', filledQty: o.qty, avgPrice: 100, note: 'ok' };
        });
      },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    verifyEntropy: async () => { verifyFlipHook?.(); return () => {}; },
    pairOf: () => pairA2,
    quote: leg => leg.venue === 'xyz'
      ? { bid: subQuote.bid, ask: subQuote.ask, at: clkA2, changedAt: clkA2 - 500, bidSz: 5, askSz: 5 }
      : { bid: subQuote.bBid, ask: subQuote.bAsk, at: clkA2, changedAt: clkA2 - 500, bidSz: 5, askSz: 5 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: clkA2, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });
  // verifyEntropy 期间对侧价差塌缩（< entryBps=10），pre-send firstLegProblem 触发，cross_zero_flip (0.9) 自动降级为 cross_unwind (0.6 reduceOnly=true)！
  subQuote = { bid: 99.85, ask: 99.86, bBid: 100.00, bAsk: 100.01 };
  verifyFlipHook = () => { subQuote = { bid: 99.98, ask: 99.99, bBid: 100.00, bAsk: 100.01 }; }; // spread only 1 bps < entryBps=10
  const flipShrinkCommit = traderA2.prepare(pairA2, {
    direction: 'a_cheap', notionalUsd: 90, signalAt: clkA2, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 1, maxPairNotionalUsd: 500, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: true },
    check: { entryBps: 10, exitBps: 0, stopBps: 20, slippageBps: 40, minNetBps: 1 },
    exactPlan: { aQty: 0.9, bQty: 0.9, aExpected: 99.86, bExpected: 100.00, notionalUsd: 90 },
    l2NetExec: { mode: 'cross_zero_flip', targets: [{ id: 'p-hold-big', remA: 0.6, remB: 0.6, oldNotionalUsd: 60 }], oldTotalA: 0.6, oldTotalB: 0.6, oldTotalNotionalUsd: 60, oldDirection: 'a_rich' },
    strategy: { entrySpread: -15, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, sampleAt(pairA2.key, clkA2, 99.855, 100.005));
  assert.equal(typeof flipShrinkCommit, 'function');
  (flipShrinkCommit as () => void)();
  await traderA2.idle();
  assert.equal(downOrdersA2.length, 2);
  assert.equal(downOrdersA2.every(o => o.reduceOnly === true), true, 'P1-2: verifyEntropy 后价差塌缩应降级为 reduceOnly=true 纯平 0.6');
  assert.equal(downOrdersA2[0]!.qty, 0.6);
  assert.equal(traderA2.active().length, 0);

  // B) P1-2 hedgeQuietMs / autoSizeByBalance 部分可用余额降级 + P2-2 多片防尾单粉尘 + P2-3 gateOf
  const hDown = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 50, maxPairNotionalUsd: 100, l2ShortVolMult: 0 });
  t.after(() => hDown.close());
  await hDown.start();
  hDown.clock += 5_000;
  hDown.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hDown.engine.live()!.idle();
  hDown.clock += 5_000;
  hDown.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hDown.engine.live()!.idle();
  assert.equal(hDown.engine.live()!.active().length, 2); // 0.5 + 0.5 = 1.0 ($100 === maxPairNotionalUsd -> roomUsd=0)
  // P2-3: 设 confirmMs=500，推送对侧双轨样本时，尽管 maxPairNotionalUsd 满仓（同向 roomUsd=0），gateOf 应报无阻塞（blocker=null, reached=true）！
  hDown.engine.views.liveSettings({ exec: { ...(hDown.store.state<Record<string, unknown>>(LIVE_EXEC_KEY) ?? {}), confirmMs: 500 } });
  hDown.clock += 5_000;
  hDown.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  const gateRow = hDown.engine.views.arb().candidates.find(c => c.key.includes('NVDA'));
  assert.equal(gateRow?.gate?.blocker, null, 'P2-3: maxPairNotionalUsd 满仓但对侧可平/翻时，gateOf 不误报阻塞');
  assert.equal(gateRow?.gate?.reached, true);
  // 清场前恢复 confirmMs=0 并拉高占用资金令可用余额仅余 $70（sharedCap=$35 < flipRev=$50 >= minFloor=$10），验证 autoSizeByBalance=true 下照样降级为 reduceOnly=true 纯平 1.0！
  hDown.engine.views.liveSettings({ exec: { ...(hDown.store.state<Record<string, unknown>>(LIVE_EXEC_KEY) ?? {}), confirmMs: 0 } });
  hDown.marginUsedUsd = 49_930;
  await hDown.engine.refreshAccounts(() => new AbortController().signal);
  hDown.clock += 5_000;
  const beforeMarginDown = hDown.orderLog.length;
  hDown.pushL2Symbol('NVDA', [[99.84, 2.0]], [[99.87, 3.0]], [[100.00, 3.0]], [[100.02, 2.0]]);
  await hDown.engine.live()!.idle();
  const marginDownOrders = hDown.orderLog.slice(beforeMarginDown);
  assert.equal(marginDownOrders.length, 2);
  assert.equal(marginDownOrders.every(o => o.reduceOnly === true), true, 'P1-2: autoSizeByBalance 缩量不足 flipRevUsd 时自动降级 reduceOnly=true 纯平');
  assert.equal(marginDownOrders[0]!.qty, 0.98);
  assert.equal(hDown.engine.live()!.active().length, 0);

  const hQuiet = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200, l2ShortVolMult: 0 });
  t.after(() => hQuiet.close());
  await hQuiet.start();
  hQuiet.clock += 5_000;
  hQuiet.pushL2Symbol('NVDA', [[100.10, 0.8]], [[100.12, 0.8]], [[99.98, 0.8]], [[100.00, 0.8]]);
  await hQuiet.engine.live()!.idle();
  hQuiet.clock += 5_000;
  hQuiet.pushL2Symbol('NVDA', [[100.15, 0.8]], [[100.17, 0.8]], [[99.98, 0.8]], [[100.00, 0.8]]);
  await hQuiet.engine.live()!.idle(); // old = 0.8 (0.4 + 0.4)
  // 打开 hedgeQuietMs=300ms：pushL2Symbol 刷新对冲腿 changedAt 距 now 仅 1-2ms，市场刹车会拦开新仓，但翻仓单应自动降级为 reduceOnly=true 纯平 0.8！
  hQuiet.store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 300, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 200, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, hQuiet.clock);
  await hQuiet.restart();
  hQuiet.clock += 5_000;
  const beforeQuiet = hQuiet.orderLog.length;
  hQuiet.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 2.6]], [[100.00, 2.6]], [[100.02, 2.0]]);
  await hQuiet.engine.live()!.idle();
  const quietOrders = hQuiet.orderLog.slice(beforeQuiet);
  assert.equal(quietOrders.length, 2);
  assert.equal(quietOrders.every(o => o.reduceOnly === true), true, 'P1-2: hedgeQuietMs 拦截开新时自动降级为 reduceOnly=true 纯平旧仓');
  assert.equal(quietOrders[0]!.qty, 0.8);
  assert.equal(hQuiet.engine.live()!.active().length, 0);

  // P2-2 多片跨片去粉尘：持 2 片 $50 (0.5+0.5=1.0)，对侧 L2 深度 0.95 ($95) 不得留下 $5 (<$10 minOrderUsd) 残片
  const hDust = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 95, maxPairNotionalUsd: 200 });
  t.after(() => hDust.close());
  await hDust.start();
  await hDust.engine.views.arbConfig({ ...hDust.engine.views.arb().config, clipUsd: 50 });
  hDust.clock += 5_000;
  hDust.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hDust.engine.live()!.idle();
  hDust.clock += 5_000;
  hDust.pushL2Symbol('NVDA', [[100.15, 1.0]], [[100.17, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
  await hDust.engine.live()!.idle(); // old = 1.0 (0.5 + 0.5)
  await hDust.engine.views.arbConfig({ ...hDust.engine.views.arb().config, clipUsd: 95 });
  hDust.clock += 5_000;
  hDust.pushL2Symbol('NVDA', [[99.88, 1.0]], [[99.90, 1.9]], [[100.00, 1.9]], [[100.02, 1.0]]); // 0.5 * 1.9 = 0.95!
  await hDust.engine.live()!.idle();
  for (const rem of hDust.engine.live()!.active()) {
    const remUsd = Math.max((rem.a.qty - rem.a.exitQty) * 100, (rem.b.qty - rem.b.exitQty) * 100);
    assert.ok(remUsd >= 10 - 1e-6, `P2-2: 跨片减仓后剩余切片名义 ${remUsd} 不得低于 minOrderUsd=10`);
  }

  // C) 二轮复审 P2 修复回归：
  // C1) prepare/commit 翻仓降级遇到现价涨幅大于历史 oldTotalNotionalUsd 时，仍按当前旧仓全量 oldTotalA=1.0 平清而非按历史名义缩水到 0.83
  const dirUp = makeTempDir('dex-l2-markup-');
  const storeUp = openVarLighterStore(path.join(dirUp, 'varlighter.sqlite'));
  t.after(() => { try { storeUp.close(); } catch { /* noop */ } removeTempDir(dirUp); });
  const keysUp = createLiveKeysStore(dirUp);
  keysUp.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
  const hashUpA = accountHashOf('xyz', keysUp.read().keys)!;
  const hashUpB = accountHashOf('entropy', keysUp.read().keys)!;
  let clkUp = T0;
  const pairUp = makePair('NVDA', 1);
  storeUp.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pairUp.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, slippageBps: 50 } }, clkUp);
  storeUp.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clkUp);
  storeUp.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 300, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clkUp);
  storeUp.saveLive({
    id: 'up-old-1', symbol: pairUp.key, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: clkUp - 20_000, updatedAt: clkUp - 20_000, closedAt: null,
    a: { venue: 'xyz', accountHash: hashUpA, symbol: 'xyz:NVDA', side: 'sell', qty: 1.0, entryQuote: 100, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pairUp.a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: hashUpB, symbol: 'io:NVDA', side: 'buy', qty: 1.0, entryQuote: 100, exitQty: 0, exitQuote: 0, feesUsd: 0.05, estimated: false, market: pairUp.b.market, code: 'NVDA' },
    plan: { qty: 1.0, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 100, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  });
  const upOrders: Array<{ qty: number; reduceOnly: boolean }> = [];
  const traderUp = createLiveTrader({
    store: storeUp,
    keys: keysUp,
    now: () => clkUp,
    log: () => {},
    signalFor: () => new AbortController().signal,
    trader: () => ({
      async place(o) { upOrders.push({ qty: o.qty, reduceOnly: o.reduceOnly }); return { kind: 'done', filledQty: o.qty, avgPrice: 120, note: 'ok' }; },
      async placeBatch(b) { return b.map(o => { upOrders.push({ qty: o.qty, reduceOnly: o.reduceOnly }); return { kind: 'done', filledQty: o.qty, avgPrice: 120, note: 'ok' }; }); },
      async resolve() { return { kind: 'absent', reason: 'none' }; },
    }),
    pairOf: () => pairUp,
    // B 腿刚在 10ms 前变价触发 hedgeQuietMs=300 拦截开新 -> 走 prepare 降级；市价由 100 涨至 120（oldTotalNotionalUsd=100 < 现价估值=120）
    quote: leg => leg.venue === 'xyz'
      ? { bid: 119.80, ask: 119.85, at: clkUp, changedAt: clkUp - 500, bidSz: 5, askSz: 5 }
      : { bid: 120.00, ask: 120.05, at: clkUp, changedAt: clkUp - 10, bidSz: 5, askSz: 5 },
    takerFeeBps: leg => leg.market.takerFeeBps ?? 1,
    account: () => ({ at: clkUp, snapshot: { equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] } }),
    readAccount: async () => ({ equity: 50_000, collateral: 50_000, available: 50_000, unrealizedPnl: 0, accountMode: 'unifiedAccount', positions: [] }),
    venueProblem: () => null,
    otherExpectedEntropy: () => 0,
    otherCommittedEntropy: () => 0,
  });
  const markupCommit = traderUp.prepare(pairUp, {
    direction: 'a_cheap', notionalUsd: 180, signalAt: clkUp, openMode: 'parallel_ioc', iocSlippageBps: 40, l2Band: true,
    clipPolicy: { isArb: true, maxClipsPerPair: 1, maxPairNotionalUsd: 500, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc' },
    exactPlan: { aQty: 1.5, bQty: 1.5, aExpected: 119.85, bExpected: 120.00, notionalUsd: 180 },
    l2NetExec: { mode: 'cross_zero_flip', targets: [{ id: 'up-old-1', remA: 1.0, remB: 1.0, oldNotionalUsd: 100 }], oldTotalA: 1.0, oldTotalB: 1.0, oldTotalNotionalUsd: 100, oldDirection: 'a_rich' },
    strategy: { entrySpread: -12, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  }, sampleAt(pairUp.key, clkUp, 119.825, 120.025));
  assert.equal(typeof markupCommit, 'function');
  (markupCommit as () => void)();
  await traderUp.idle();
  assert.equal(upOrders.length, 2);
  assert.equal(upOrders.every(o => o.reduceOnly === true), true);
  assert.equal(upOrders[0]!.qty, 1.0, '二轮 P2: 降级纯平不得按历史开仓名义 100 缩成 0.83，必须全平当前 1.0');
  assert.equal(traderUp.active().length, 0);

  // C2) gateOf 评估微小残仓（$8 < minOrderUsd=10）一枪翻仓时正确透传 targetIds，不被误报「已有反向持仓」
  const hTinyGate = setupNetEngineHarness({ profile: 'l2_band', clipUsd: 60, maxPairNotionalUsd: 200 });
  t.after(() => hTinyGate.close());
  // 预插一笔仅 $8 残仓（0.08 * 100 = $8 < minOrderUsd=10，downRes 无法单独平清，唯有透传 targetIds 放行翻仓才 unblocked）
  const tinyKey = pairKey({ venue: 'xyz', symbol: 'NVDA' }, { venue: 'entropy', symbol: 'NVDA' });
  hTinyGate.store.saveLive({
    id: 'tiny-rem-1', symbol: tinyKey, direction: 'a_rich', ratio: 1, state: 'open', step: 'settle',
    openedAt: T0 - 20_000, updatedAt: T0 - 20_000, closedAt: null,
    a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:NVDA', side: 'sell', qty: 0.08, entryQuote: 8, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: makePair('NVDA', 1).a.market, code: 'NVDA' },
    b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:NVDA', side: 'buy', qty: 0.08, entryQuote: 8, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: makePair('NVDA', 1).b.market, code: 'NVDA' },
    plan: { qty: 0.08, limit: 100 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
    strategy: { entrySpread: 10, entryBaseline: 0, entryRegime: 'rth', notionalUsd: 8, aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
  });
  await hTinyGate.restart();
  hTinyGate.engine.views.liveSettings({ exec: { ...(hTinyGate.store.state<Record<string, unknown>>(LIVE_EXEC_KEY) ?? {}), confirmMs: 500 } });
  hTinyGate.clock += 5_000;
  hTinyGate.pushL2Symbol('NVDA', [[99.85, 2.0]], [[99.88, 1.3]], [[100.00, 1.3]], [[100.02, 2.0]]);
  const tinyCand = hTinyGate.engine.views.arb().candidates.find(c => c.key === tinyKey);
  assert.equal(tinyCand?.gate?.blocker, null, '二轮 P2: gateOf 翻仓应透传 targetIds 放行 $8 残仓翻仓，不误报已有反向持仓');
  assert.equal(tinyCand?.gate?.reached, true);
});

test('第 73 节：l2_band 协调单跨精度不可交易粉尘豁免、多片分摊防单边粉尘与三条安全红线', async t => {
  const { accountHashOf } = await import('../src/varlighter/livekeys.ts');
  const makeAsymPair = (symbol: string, mark: number, minQuote = 10): PairInfo => {
    const base = makePair(symbol, 1);
    return {
      ...base,
      a: { ...base.a, market: { ...base.a.market, mark, index: mark, sizeDecimals: 3, minBase: 0, minQuote, takerFeeBps: 0.9 } },
      b: { ...base.b, market: { ...base.b.market, mark, index: mark, sizeDecimals: 4, minBase: 0, minQuote, takerFeeBps: 0.9 } },
    };
  };

  // 1) 线上 SNDK 实盘复现：xyz 3 位小数 vs io 4 位小数，旧仓 3.362/3.362，一枪翻仓 B 部分成交 5.2203、A 对冲成交 5.220（差 0.0003 约 $0.026 < $10）
  //    期望：跳过必败 repair 单、零 singleLeg、零 stuck，正常晋升为新仓 (1.858 / 1.8583)，open 态续推与 reconcile 零误差！
  {
    const dir = makeTempDir('dex-l2-dust-flip-');
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const hHashA = accountHashOf('xyz', keys.read().keys)!;
    const hHashB = accountHashOf('entropy', keys.read().keys)!;
    let clk = T0;
    const pair = makeAsymPair('SNDK', 86.89, 10);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, slippageBps: 50 } }, clk);
    store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clk);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clk);
    store.saveLive({
      id: 'sndk-old-1', symbol: pair.key, direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle',
      openedAt: clk - 60_000, updatedAt: clk - 60_000, closedAt: null,
      a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:SNDK', side: 'buy', qty: 3.362, entryQuote: 3.362 * 87.051, exitQty: 0, exitQuote: 0, feesUsd: 0.025, estimated: false, market: pair.a.market, code: 'SNDK' },
      b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:SNDK', side: 'sell', qty: 3.362, entryQuote: 3.362 * 87.06, exitQty: 0, exitQuote: 0, feesUsd: 0.025, estimated: false, market: pair.b.market, code: 'SNDK' },
      plan: { qty: 3.362, limit: 87.24, bQty: 3.362, bLimit: 87.06 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { entrySpread: -6.66, entryBaseline: -2.25, entryRegime: 'overnight', notionalUsd: 292.76, aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    });
    const placed: Array<{ venue: string; qty: number; reduceOnly: boolean; side: string }> = [];
    const trader = createLiveTrader({
      store, keys, now: () => clk, log: () => {}, signalFor: () => new AbortController().signal,
      trader: venue => ({
        async place(o) {
          placed.push({ venue, qty: o.qty, reduceOnly: o.reduceOnly, side: o.side });
          if (venue === 'entropy') return { kind: 'done', filledQty: 5.2203, avgPrice: 86.89, note: 'partial_4dec' };
          return { kind: 'done', filledQty: o.qty, avgPrice: 86.894, note: 'full_3dec' };
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
      pairOf: () => pair,
      quote: leg => leg.venue === 'xyz'
        ? { bid: 86.919, ask: 86.93, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 }
        : { bid: 86.86, ask: 86.87, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 },
      takerFeeBps: leg => leg.market.takerFeeBps ?? 0.9,
      account: venue => ({
        at: clk,
        snapshot: {
          equity: 10_000, collateral: 10_000, available: 10_000, unrealizedPnl: 0, accountMode: 'disabled',
          positions: venue === 'xyz'
            ? [{ symbol: 'xyz:SNDK', size: -1.858, valueUsd: 1.858 * 86.894, entryPrice: 86.894, unrealizedPnl: 0 }]
            : [{ symbol: 'io:SNDK', size: 1.8583, valueUsd: 1.8583 * 86.89, entryPrice: 86.89, unrealizedPnl: 0 }],
        },
      }),
      readAccount: async () => ({ equity: 10_000, collateral: 10_000, available: 10_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] }),
      venueProblem: () => null,
      otherExpectedEntropy: () => 0,
      otherCommittedEntropy: () => 0,
    });
    const commit = trader.prepare(pair, {
      direction: 'a_rich', notionalUsd: 592.76, signalAt: clk, openMode: 'sequential', iocSlippageBps: 25, l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 2000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: false },
      exactPlan: { aQty: 6.819, bQty: 6.819, aExpected: 86.919, bExpected: 86.87, notionalUsd: 592.76 },
      l2NetExec: {
        mode: 'cross_zero_flip',
        targets: [{ id: 'sndk-old-1', remA: 3.362, remB: 3.362, oldNotionalUsd: 292.76 }],
        oldTotalA: 3.362, oldTotalB: 3.362, oldTotalNotionalUsd: 292.76, oldDirection: 'a_cheap',
      },
      strategy: { entrySpread: 5.6, entryBaseline: -2.25, entryRegime: 'overnight', aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    }, sampleAt(pair.key, clk, 86.924, 86.865));
    assert.equal(typeof commit, 'function');
    (commit as () => void)();
    await trader.idle();
    assert.equal(placed.length, 2, '仅发首腿 io + 对冲腿 xyz，不得对 0.0003 粉尘连发必败 repair 单');
    assert.equal(placed[0]!.venue, 'entropy');
    assert.equal(placed[1]!.venue, 'xyz');
    assert.equal(placed[1]!.qty, 5.22);
    const activeAfter = trader.active();
    assert.equal(activeAfter.length, 1);
    const pNew = activeAfter[0]!;
    assert.equal(pNew.state, 'open');
    assert.equal(pNew.direction, 'a_rich');
    assert.equal(pNew.singleLeg, false);
    assert.ok(Math.abs(pNew.a.qty - 1.858) < 1e-9);
    assert.ok(Math.abs(pNew.b.qty - 1.8583) < 1e-9);
    // 续推与对账（连续 3 次 reconcile 窗口）：open 态 tolB 放行，reconcile 零误差且不 halt
    for (let i = 0; i < 3; i++) {
      clk += 35_000;
      trader.tick();
      await trader.idle();
    }
    assert.equal(trader.active().length, 1);
    assert.equal(trader.active()[0]!.state, 'open');
    assert.equal(trader.halt(), null);
    assert.equal(placed.length, 2, '后续 open 态检查不得触发修平或重发');
  }

  // 2) 多片部分减仓（cross_unwind）防单边粉尘：C1(2.000/2.000) + C2(2.000/2.000)，成交 execA=2.000, execB=1.9997
  //    期望：跳过 0.0003 粉尘 repair，C1 成对让渡 (0.001 A, 0.0007 B) 给 C2 -> C1 剩 0.001/0.001、C2 剩 1.999/1.9993，两片健康且总余量严格守恒！
  {
    const dir = makeTempDir('dex-l2-dust-unwind-');
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const hHashA = accountHashOf('xyz', keys.read().keys)!;
    const hHashB = accountHashOf('entropy', keys.read().keys)!;
    let clk = T0;
    const pair = makeAsymPair('SNDK', 87, 10);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 1000, slippageBps: 50 } }, clk);
    store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clk);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clk);
    for (const id of ['du-c1', 'du-c2']) {
      store.saveLive({
        id, symbol: pair.key, direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle',
        openedAt: clk - 30_000, updatedAt: clk - 30_000, closedAt: null,
        a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:SNDK', side: 'buy', qty: 2.0, entryQuote: 174, exitQty: 0, exitQuote: 0, feesUsd: 0.015, estimated: false, market: pair.a.market, code: 'SNDK' },
        b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:SNDK', side: 'sell', qty: 2.0, entryQuote: 174, exitQty: 0, exitQuote: 0, feesUsd: 0.015, estimated: false, market: pair.b.market, code: 'SNDK' },
        plan: { qty: 2.0, limit: 87.2 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
        strategy: { entrySpread: -6, entryBaseline: 0, entryRegime: 'overnight', notionalUsd: 174, aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
      });
    }
    const orders: Array<{ venue: string; qty: number }> = [];
    const trader = createLiveTrader({
      store, keys, now: () => clk, log: () => {}, signalFor: () => new AbortController().signal,
      trader: () => ({
        async place(o) { orders.push({ venue: 'single', qty: o.qty }); return { kind: 'done', filledQty: o.qty, avgPrice: 87, note: 'repair' }; },
        async placeBatch(batch) {
          return batch.map(o => {
            const v = o.dex === 'xyz' ? 'xyz' : 'entropy';
            const filled = v === 'xyz' ? 2.0 : 1.9997;
            orders.push({ venue: v, qty: filled });
            return { kind: 'done', filledQty: filled, avgPrice: 87, note: 'ok' };
          });
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
      pairOf: () => pair,
      quote: leg => leg.venue === 'xyz'
        ? { bid: 87.05, ask: 87.06, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 }
        : { bid: 86.99, ask: 87.0, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 },
      takerFeeBps: () => 0.864,
      account: () => ({ at: clk, snapshot: { equity: 10_000, collateral: 10_000, available: 10_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ equity: 10_000, collateral: 10_000, available: 10_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] }),
      venueProblem: () => null, otherExpectedEntropy: () => 0, otherCommittedEntropy: () => 0,
    });
    const commit = trader.prepare(pair, {
      direction: 'a_rich', notionalUsd: 174, signalAt: clk, openMode: 'parallel_ioc', iocSlippageBps: 25, l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 2000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: false },
      exactPlan: { aQty: 2.0, bQty: 2.0, aExpected: 87.05, bExpected: 87.0, notionalUsd: 174 },
      l2NetExec: {
        mode: 'cross_unwind',
        targets: [
          { id: 'du-c1', remA: 2.0, remB: 2.0, oldNotionalUsd: 174 },
          { id: 'du-c2', remA: 2.0, remB: 2.0, oldNotionalUsd: 174 },
        ],
        oldTotalA: 4.0, oldTotalB: 4.0, oldTotalNotionalUsd: 348, oldDirection: 'a_cheap',
      },
      strategy: { entrySpread: 5.7, entryBaseline: 0, entryRegime: 'overnight', aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    }, sampleAt(pair.key, clk, 87.055, 86.995));
    assert.equal(typeof commit, 'function');
    (commit as () => void)();
    await trader.idle();
    assert.equal(orders.length, 2, '跨精度 0.0003 粉尘不发必败 repair 单');
    const c1 = trader.active().find(p => p.id === 'du-c1')!;
    const c2 = trader.active().find(p => p.id === 'du-c2')!;
    assert.ok(c1 && c2 && c1.state === 'open' && c2.state === 'open');
    assert.ok(Math.abs((c1.a.qty - c1.a.exitQty) - 0.001) < 1e-9, 'C1 成对让渡保持 0.001 A');
    assert.ok(Math.abs((c1.b.qty - c1.b.exitQty) - 0.001) < 1e-9, 'C1 成对让渡保持 0.001 B 零失衡');
    assert.ok(Math.abs((c2.a.qty - c2.a.exitQty) - 1.999) < 1e-9, 'C2 吸收配额保持总余量守恒');
    assert.ok(Math.abs((c2.b.qty - c2.b.exitQty) - 1.9993) < 1e-9);
    clk += 5_000;
    trader.tick();
    await trader.idle();
    assert.equal(trader.active().every(p => p.state === 'open' && !p.singleLeg), true, '后续推进不得误触发 single_leg 假平仓');
  }

  // 3) 三条安全红线：
  //    3a) 整腿全平残仓（netA=0, netB=+0.0003, isFullCloseLeg=true）不得跳过，必须尝试 reduceOnly 全平归零（拒单满 3 次转 stuck）；
  //    3b) 超过粗腿 1 步长失衡（diff=0.0015 > 0.00105，即便 < $10）不得跳过，必须尝试修平（拒单满 3 次转 stuck）；
  //    3c) 高价标的（$50,000）0.0003 = $15 >= minQuote($10) 不得跳过，必须正常发 reduceOnly 修平。
  for (const scenario of [
    { name: '3a-full-close-single-dust', mark: 87, oldQty: 3.362, planQty: 6.0, bFilled: 3.3623, aFilled: 3.362, repairOk: false, expectState: 'stuck', expectRepairCalls: 3 },
    { name: '3b-exceed-coarse-step', mark: 87, oldQty: 3.362, planQty: 6.0, bFilled: 5.2215, aFilled: 5.22, repairOk: false, expectState: 'stuck', expectRepairCalls: 3 },
    { name: '3c-high-price-tradable', mark: 50_000, oldQty: 0.362, planQty: 0.6, bFilled: 0.5203, aFilled: 0.52, repairOk: true, expectState: 'open', expectRepairCalls: 1 },
  ] as const) {
    const dir = makeTempDir(`dex-l2-redline-${scenario.name}-`);
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const hHashA = accountHashOf('xyz', keys.read().keys)!;
    const hHashB = accountHashOf('entropy', keys.read().keys)!;
    let clk = T0;
    const pair = makeAsymPair('SNDK', scenario.mark, 10);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 100_000, slippageBps: 50 } }, clk);
    store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clk);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clk);
    store.saveLive({
      id: 'rl-old', symbol: pair.key, direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle',
      openedAt: clk - 60_000, updatedAt: clk - 60_000, closedAt: null,
      a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:SNDK', side: 'buy', qty: scenario.oldQty, entryQuote: scenario.oldQty * scenario.mark, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: pair.a.market, code: 'SNDK' },
      b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:SNDK', side: 'sell', qty: scenario.oldQty, entryQuote: scenario.oldQty * scenario.mark, exitQty: 0, exitQuote: 0, feesUsd: 0.02, estimated: false, market: pair.b.market, code: 'SNDK' },
      plan: { qty: scenario.oldQty, limit: scenario.mark }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
      strategy: { entrySpread: -6, entryBaseline: 0, entryRegime: 'overnight', notionalUsd: scenario.oldQty * scenario.mark, aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    });
    let repairCalls = 0;
    const trader = createLiveTrader({
      store, keys, now: () => clk, log: () => {}, signalFor: () => new AbortController().signal,
      trader: () => ({
        async place(o) {
          repairCalls++;
          assert.equal(o.reduceOnly, true, `${scenario.name}: 修平必须 reduceOnly=true`);
          if (scenario.repairOk) return { kind: 'done', filledQty: o.qty, avgPrice: scenario.mark, note: 'repaired' };
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'Order must have minimum value of $10' };
        },
        async placeBatch(batch) {
          return batch.map(o => {
            const v = o.dex === 'xyz' ? 'xyz' : 'entropy';
            return { kind: 'done', filledQty: v === 'xyz' ? scenario.aFilled : scenario.bFilled, avgPrice: scenario.mark, note: 'ok' };
          });
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
      pairOf: () => pair,
      quote: leg => leg.venue === 'xyz'
        ? { bid: scenario.mark * 1.0006, ask: scenario.mark * 1.0007, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 }
        : { bid: scenario.mark * 0.9999, ask: scenario.mark * 1.0, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 },
      takerFeeBps: () => 0.864,
      account: () => ({ at: clk, snapshot: { equity: 5_000_000, collateral: 5_000_000, available: 5_000_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ equity: 5_000_000, collateral: 5_000_000, available: 5_000_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] }),
      venueProblem: () => null, otherExpectedEntropy: () => 0, otherCommittedEntropy: () => 0,
    });
    const commit = trader.prepare(pair, {
      direction: 'a_rich', notionalUsd: scenario.planQty * scenario.mark, signalAt: clk, openMode: 'parallel_ioc', iocSlippageBps: 25, l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 100_000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: false },
      exactPlan: { aQty: scenario.planQty, bQty: scenario.planQty, aExpected: scenario.mark * 1.0006, bExpected: scenario.mark, notionalUsd: scenario.planQty * scenario.mark },
      l2NetExec: {
        mode: 'cross_zero_flip',
        targets: [{ id: 'rl-old', remA: scenario.oldQty, remB: scenario.oldQty, oldNotionalUsd: scenario.oldQty * scenario.mark }],
        oldTotalA: scenario.oldQty, oldTotalB: scenario.oldQty, oldTotalNotionalUsd: scenario.oldQty * scenario.mark, oldDirection: 'a_cheap',
      },
      strategy: { entrySpread: 6, entryBaseline: 0, entryRegime: 'overnight', aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    }, sampleAt(pair.key, clk, scenario.mark * 1.00065, scenario.mark * 0.99995));
    assert.equal(typeof commit, 'function');
    (commit as () => void)();
    await trader.idle();
    for (let i = 0; i < 4; i++) {
      clk += 5_000;
      trader.tick();
      await trader.idle();
    }
    assert.equal(repairCalls, scenario.expectRepairCalls, `${scenario.name}: 修平尝试次数`);
    const active = trader.active();
    if (scenario.expectState === 'stuck') {
      assert.equal(active.some(p => p.state === 'stuck'), true, `${scenario.name}: 拒单满 3 次必须转 stuck`);
    } else {
      assert.equal(active.length, 1, `${scenario.name}: 高价标的修平后正常晋升`);
      assert.equal(active[0]!.state, 'open');
      assert.ok(Math.abs(active[0]!.a.qty - (scenario.aFilled - scenario.oldQty)) < 1e-9);
      assert.ok(Math.abs(active[0]!.b.qty - (scenario.aFilled - scenario.oldQty)) < 1e-9);
    }
  }

  // 4) 首轮 R3 审查 P0 反例回归（已带粉尘多片、三片小尾片、紧容量尾片、ratio!=1 B腿清零让渡）：
  //    验证 planL2NetAllocations 成对让渡 + 全尾部模拟让全部切片健康留存或干净结清，零 singleLeg、零 stuck、总余量 100% 守恒。
  for (const multi of [
    {
      name: '4a-carried-dust-symmetric-unwind',
      ratio: 1, markA: 87, markB: 87, aDec: 3, bDec: 4,
      clips: [{ id: 'm1', a: 1.858, b: 1.8583 }, { id: 'm2', a: 1.858, b: 1.8583 }],
      planA: 1.858, planB: 1.858, execA: 1.858, execB: 1.858,
      expectRem: [{ id: 'm1', a: 0.001, b: 0.001 }, { id: 'm2', a: 1.857, b: 1.8576 }],
    },
    {
      name: '4b-three-clips-small-tail',
      ratio: 1, markA: 87, markB: 87, aDec: 3, bDec: 4,
      clips: [{ id: 'm1', a: 2.0, b: 2.0 }, { id: 'm2', a: 0.001, b: 0.001 }, { id: 'm3', a: 0.001, b: 0.001 }],
      planA: 2.0, planB: 2.0, execA: 2.0, execB: 1.9997,
      expectRem: [{ id: 'm1', a: 0.001, b: 0.0013 }, { id: 'm3', a: 0.001, b: 0.001 }],
    },
    {
      name: '4c-tight-tail-capacity',
      ratio: 1, markA: 87, markB: 87, aDec: 3, bDec: 4,
      clips: [{ id: 'm1', a: 1.999, b: 2.0 }, { id: 'm2', a: 0.001, b: 0.0003 }],
      planA: 2.0, planB: 2.0, execA: 1.999, execB: 1.9995,
      expectRem: [{ id: 'm1', a: 0.001, b: 0.0008 }],
    },
    {
      name: '4d-ratio10-b-cleared-transfer',
      ratio: 10, markA: 870, markB: 87, aDec: 4, bDec: 2,
      clips: [{ id: 'm1', a: 2.0, b: 20.0 }, { id: 'm2', a: 2.0, b: 20.0 }],
      planA: 2.0, planB: 20.0, execA: 1.9997, execB: 20.0,
      expectRem: [{ id: 'm1', a: 0.001, b: 0.01 }, { id: 'm2', a: 1.9993, b: 19.99 }],
    },
  ] as const) {
    const dir = makeTempDir(`dex-l2-multi-${multi.name}-`);
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const hHashA = accountHashOf('xyz', keys.read().keys)!;
    const hHashB = accountHashOf('entropy', keys.read().keys)!;
    let clk = T0;
    const base = makePair('SNDK', multi.ratio);
    const pair: PairInfo = {
      ...base,
      ratio: multi.ratio,
      a: { ...base.a, market: { ...base.a.market, mark: multi.markA, index: multi.markA, sizeDecimals: multi.aDec, minBase: 0, minQuote: 10, takerFeeBps: 0.9 } },
      b: { ...base.b, market: { ...base.b.market, mark: multi.markB, index: multi.markB, sizeDecimals: multi.bDec, minBase: 0, minQuote: 10, takerFeeBps: 0.9 } },
    };
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 100_000, slippageBps: 50 } }, clk);
    store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clk);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clk);
    for (const c of multi.clips) {
      store.saveLive({
        id: c.id, symbol: pair.key, direction: 'a_cheap', ratio: multi.ratio, state: 'open', step: 'settle',
        openedAt: clk - 30_000, updatedAt: clk - 30_000, closedAt: null,
        a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:SNDK', side: 'buy', qty: c.a, entryQuote: c.a * multi.markA, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: pair.a.market, code: 'SNDK' },
        b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:SNDK', side: 'sell', qty: c.b, entryQuote: c.b * multi.markB, exitQty: 0, exitQuote: 0, feesUsd: 0.01, estimated: false, market: pair.b.market, code: 'SNDK' },
        plan: { qty: c.a, limit: multi.markA }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
        strategy: { entrySpread: -6, entryBaseline: 0, entryRegime: 'overnight', notionalUsd: c.a * multi.markA, aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
      });
    }
    let repairCalls = 0;
    const trader = createLiveTrader({
      store, keys, now: () => clk, log: () => {}, signalFor: () => new AbortController().signal,
      trader: () => ({
        async place(o) { repairCalls++; return { kind: 'done', filledQty: o.qty, avgPrice: multi.markB, note: 'repair' }; },
        async placeBatch(batch) {
          return batch.map(o => {
            const isA = o.dex === 'xyz';
            return { kind: 'done', filledQty: isA ? multi.execA : multi.execB, avgPrice: isA ? multi.markA : multi.markB, note: 'ok' };
          });
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
      pairOf: () => pair,
      quote: leg => leg.venue === 'xyz'
        ? { bid: multi.markA * 1.0006, ask: multi.markA * 1.0007, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 }
        : { bid: multi.markB * 0.9999, ask: multi.markB * 1.0, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 },
      takerFeeBps: () => 0.864,
      account: () => ({ at: clk, snapshot: { equity: 100_000, collateral: 100_000, available: 100_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ equity: 100_000, collateral: 100_000, available: 100_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] }),
      venueProblem: () => null, otherExpectedEntropy: () => 0, otherCommittedEntropy: () => 0,
    });
    const oldTotalA = multi.clips.reduce((s, c) => s + c.a, 0);
    const oldTotalB = multi.clips.reduce((s, c) => s + c.b, 0);
    const commit = trader.prepare(pair, {
      direction: 'a_rich', notionalUsd: multi.planA * multi.markA, signalAt: clk, openMode: 'parallel_ioc', iocSlippageBps: 25, l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 100_000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: false },
      exactPlan: { aQty: multi.planA, bQty: multi.planB, aExpected: multi.markA * 1.0006, bExpected: multi.markB, notionalUsd: multi.planA * multi.markA },
      l2NetExec: {
        mode: 'cross_unwind',
        targets: multi.clips.map(c => ({ id: c.id, remA: c.a, remB: c.b, oldNotionalUsd: c.a * multi.markA })),
        oldTotalA, oldTotalB, oldTotalNotionalUsd: oldTotalA * multi.markA, oldDirection: 'a_cheap',
      },
      strategy: { entrySpread: 6, entryBaseline: 0, entryRegime: 'overnight', aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    }, sampleAt(pair.key, clk, multi.markA * 1.00065, multi.markB * 0.99995));
    assert.equal(typeof commit, 'function', `${multi.name}: prepare 应放行`);
    (commit as () => void)();
    await trader.idle();
    assert.equal(repairCalls, 0, `${multi.name}: 粉尘容差内且全尾健康，不得发必败 repair 单`);
    const active = trader.active();
    assert.equal(active.length, multi.expectRem.length, `${multi.name}: 存活切片数量`);
    for (const exp of multi.expectRem) {
      const p = active.find(x => x.id === exp.id);
      assert.ok(p && p.state === 'open' && !p.singleLeg, `${multi.name}/${exp.id}: 必须健康 open`);
      assert.ok(Math.abs((p.a.qty - p.a.exitQty) - exp.a) < 1e-9, `${multi.name}/${exp.id} A余量`);
      assert.ok(Math.abs((p.b.qty - p.b.exitQty) - exp.b) < 1e-9, `${multi.name}/${exp.id} B余量`);
    }
    clk += 5_000;
    trader.tick();
    await trader.idle();
    assert.equal(trader.active().every(p => p.state === 'open' && !p.singleLeg), true, `${multi.name}: 后续 tick 不得触发 single_leg 或修平`);
    assert.equal(repairCalls, 0, `${multi.name}: 后续 tick 零修平`);
  }

  // 5) 首轮 R3 审查 P1（多片累计粉尘超 tolB + 对称成交跨零翻仓）与 P3（expectedPrice<=0 拒绝豁免 fail-closed）：
  //    5a) 两旧片各带 0.0007 粉尘（总差 0.0014 > 0.00105），对称成交 5.000/5.000 翻仓 -> mismatchNet 必须触发修平/stuck，不得静默晋升失衡新仓；
  //    5b) 报价异常 bid/ask=0（expectedPrice<=0）-> 即使粉尘在粗步长内，belowExchangeMin 必须 fail-closed（发修平/转 stuck）。
  for (const guardCase of [
    {
      name: '5a-cumulative-dust-symmetric-flip',
      clips: [{ id: 'g1', a: 1.858, b: 1.8587 }, { id: 'g2', a: 1.858, b: 1.8587 }],
      planQty: 5.0, execA: 5.0, execB: 5.0, badBQuote: false,
    },
    {
      name: '5b-invalid-zero-price-fail-closed',
      clips: [{ id: 'g1', a: 3.362, b: 3.362 }],
      planQty: 6.0, execA: 5.22, execB: 5.2203, badBQuote: true,
    },
  ] as const) {
    const dir = makeTempDir(`dex-l2-guard-${guardCase.name}-`);
    const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    t.after(() => { try { store.close(); } catch { /* noop */ } removeTempDir(dir); });
    const keys = createLiveKeysStore(dir);
    keys.set('entropy', { address: MAIN_ADDR, privateKey: AGENT_PK });
    const hHashA = accountHashOf('xyz', keys.read().keys)!;
    const hHashB = accountHashOf('entropy', keys.read().keys)!;
    let clk = T0;
    const pair = makeAsymPair('SNDK', 87, 10);
    store.setState(LIVE_SETTINGS_KEY, { ...DEFAULT_LIVE_SETTINGS, on: true, pairs: [pair.key], limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 100_000, slippageBps: 50 } }, clk);
    store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 0, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 5, revertMinNetBps: 0 }, clk);
    store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 5_000, volatilityPauseBps: 0, volatilityPauseSec: 0, missPauseCount: 0, missPauseSec: 0, momentumBlockBps: 0 }, clk);
    for (const c of guardCase.clips) {
      store.saveLive({
        id: c.id, symbol: pair.key, direction: 'a_cheap', ratio: 1, state: 'open', step: 'settle',
        openedAt: clk - 60_000, updatedAt: clk - 60_000, closedAt: null,
        a: { venue: 'xyz', accountHash: hHashA, symbol: 'xyz:SNDK', side: 'buy', qty: c.a, entryQuote: c.a * 87, exitQty: 0, exitQuote: 0, feesUsd: 0.015, estimated: false, market: pair.a.market, code: 'SNDK' },
        b: { venue: 'entropy', accountHash: hHashB, symbol: 'io:SNDK', side: 'sell', qty: c.b, entryQuote: c.b * 87, exitQty: 0, exitQuote: 0, feesUsd: 0.015, estimated: false, market: pair.b.market, code: 'SNDK' },
        plan: { qty: c.a, limit: 87 }, pending: null, tries: 0, retryAt: 0, closeReason: null, singleLeg: false, netUsd: null, note: '',
        strategy: { entrySpread: -6, entryBaseline: 0, entryRegime: 'overnight', notionalUsd: c.a * 87, aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
      });
    }
    let repairCalls = 0;
    let openedOnce = false;
    const trader = createLiveTrader({
      store, keys, now: () => clk, log: () => {}, signalFor: () => new AbortController().signal,
      trader: () => ({
        async place(o) {
          repairCalls++;
          assert.equal(o.reduceOnly, true, `${guardCase.name}: 修平必须 reduceOnly=true`);
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'Order must have minimum value of $10' };
        },
        async placeBatch(batch) {
          openedOnce = true;
          return batch.map(o => ({
            kind: 'done',
            filledQty: o.dex === 'xyz' ? guardCase.execA : guardCase.execB,
            avgPrice: 87,
            note: 'ok',
          }));
        },
        async resolve() { return { kind: 'absent', reason: 'none' }; },
      }),
      pairOf: () => pair,
      quote: leg => {
        if (leg.venue === 'entropy' && guardCase.badBQuote && openedOnce) {
          return { bid: 0, ask: 0, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 };
        }
        return leg.venue === 'xyz'
          ? { bid: 87.05, ask: 87.06, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 }
          : { bid: 86.99, ask: 87.0, at: clk, changedAt: clk - 500, bidSz: 20, askSz: 20 };
      },
      takerFeeBps: () => 0.864,
      account: () => ({ at: clk, snapshot: { equity: 100_000, collateral: 100_000, available: 100_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] } }),
      readAccount: async () => ({ equity: 100_000, collateral: 100_000, available: 100_000, unrealizedPnl: 0, accountMode: 'disabled', positions: [] }),
      venueProblem: () => null, otherExpectedEntropy: () => 0, otherCommittedEntropy: () => 0,
    });
    const oldTotalA = guardCase.clips.reduce((s, c) => s + c.a, 0);
    const oldTotalB = guardCase.clips.reduce((s, c) => s + c.b, 0);
    const commit = trader.prepare(pair, {
      direction: 'a_rich', notionalUsd: guardCase.planQty * 87, signalAt: clk, openMode: 'parallel_ioc', iocSlippageBps: 25, l2Band: true,
      clipPolicy: { isArb: true, maxClipsPerPair: 8, maxPairNotionalUsd: 100_000, clipCooldownMs: 1000, inventoryMode: 'rolling', profile: 'l2_band', l2HedgeMode: 'wide_ioc', l2PreSendGuard: false },
      exactPlan: { aQty: guardCase.planQty, bQty: guardCase.planQty, aExpected: 87.05, bExpected: 87.0, notionalUsd: guardCase.planQty * 87 },
      l2NetExec: {
        mode: 'cross_zero_flip',
        targets: guardCase.clips.map(c => ({ id: c.id, remA: c.a, remB: c.b, oldNotionalUsd: c.a * 87 })),
        oldTotalA, oldTotalB, oldTotalNotionalUsd: oldTotalA * 87, oldDirection: 'a_cheap',
      },
      strategy: { entrySpread: 6, entryBaseline: 0, entryRegime: 'overnight', aFeeBps: 0.864, bFeeBps: 0.864, estimated: false, arb: true, l2Band: true },
    }, sampleAt(pair.key, clk, 87.055, 86.995));
    assert.equal(typeof commit, 'function');
    (commit as () => void)();
    await trader.idle();
    for (let i = 0; i < 4; i++) {
      clk += 5_000;
      trader.tick();
      await trader.idle();
    }
    assert.equal(repairCalls, 3, `${guardCase.name}: 必须尝试 3 次 reduceOnly 修平，不得静默豁免`);
    assert.equal(trader.active().some(p => p.state === 'stuck'), true, `${guardCase.name}: 拒单满 3 次必须转 stuck`);
  }
});

test('亏损熔断：开仓信号不发单，翻仓降级为两腿只减仓，解除后恢复开仓', async t => {
  const h = setupNetEngineHarness({ profile: 'l2_band', openMode: 'parallel_ioc', l2ShortVolMult: 0, clipUsd: 65, maxPairNotionalUsd: 200 });
  t.after(() => h.close());
  await h.start();
  const tripped: LossGateBlock = { code: 'loss_breaker_open', message: '当日亏损熔断已触发' };
  const rich = async () => {
    h.clock += 5_000;
    h.pushL2Symbol('NVDA', [[100.10, 1.0]], [[100.12, 1.0]], [[99.98, 1.0]], [[100.00, 1.0]]);
    await h.engine.live()!.idle();
  };
  h.lossGate = tripped;
  await rich();
  assert.equal(h.orderLog.length, 0);
  h.lossGate = null;
  await rich();
  assert.equal(h.orderLog.length, 2);
  const held = h.engine.live()!.active()[0]!.a.qty;

  h.lossGate = tripped;
  h.clock += 5_000;
  h.pushL2Symbol('NVDA', [[99.88, 2.0]], [[99.90, 2.8]], [[100.00, 2.8]], [[100.02, 2.0]]);
  await h.engine.live()!.idle();
  const reduce = h.orderLog.slice(2);
  assert.equal(reduce.length, 2, JSON.stringify(h.engine.views.live().lastSkip));
  assert.ok(reduce.every(order => order.reduceOnly && order.qty === held), JSON.stringify(reduce));
  assert.equal(h.engine.live()!.active().length, 0);
});
