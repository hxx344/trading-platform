import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { withTempDir } from './helpers/temp-dir.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from '../src/varlighter/maker-paper.ts';
import { DEFAULT_MAKER_CONFIG, DEFAULT_MAKER_PAIR, MAKER_ACTIVE_KEY, MAKER_CONFIG_KEY, MAKER_RUNTIME_KEY, MAKER_SINCE_KEY, parseMakerConfig, type MakerOrderRecord, type MakerTradeRecord } from '../src/varlighter/maker-types.ts';
import { createMakerEngine } from '../src/varlighter/maker-engine.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { HyperliquidStream, LighterStream, MAX_DEPTH_MARKETS, type DepthSnapshot, type MarketTrade, type SocketLike } from '../src/varlighter/feeds.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';

const PAIR = 'lighter:NVDA|entropy:NVDA';

const ENT_SPEC: MarketSpec = {
  venue: 'entropy',
  symbol: 'NVDA',
  name: 'NVIDIA',
  id: 2,
  coin: 'io:NVDA',
  mark: 182,
  index: 182,
  fundingHourly: 0,
  sizeDecimals: 2,
  priceDecimals: 3,
  minBase: 0.1,
  minQuote: 10,
  takerFeeBps: 0.9,
  deployerFeeScale: 1,
  growthMode: 'enabled',
};

const LIGHTER_SPEC: MarketSpec = {
  venue: 'lighter',
  symbol: 'NVDA',
  name: 'NVIDIA',
  id: 110,
  coin: 'NVDA',
  mark: 182,
  index: 182,
  fundingHourly: 0,
  sizeDecimals: 1,
  priceDecimals: 2,
  minBase: 0.1,
  minQuote: 10,
  takerFeeBps: 0,
};

function makeBook(at: number, bid: number, ask: number, bidSz = 5, askSz = 5, src?: number | null): DepthSnapshot {
  return {
    at,
    ...(src !== undefined ? { src } : {}),
    bid,
    ask,
    bid1k: null,
    ask1k: null,
    bid100k: null,
    ask100k: null,
    bids: [[bid, bidSz], [bid - 0.05, bidSz * 2]],
    asks: [[ask, askSz], [ask + 0.05, askSz * 2]],
  };
}

function makeCtx(
  t: number,
  opts: {
    bidE: number;
    askE: number;
    bidSzE?: number;
    askSzE?: number;
    srcE?: number | null;
    lagE?: number | null;
    bidL?: number;
    askL?: number;
    szL?: number;
    microB?: number;
    velB?: number;
    ofiB?: number;
  },
): MakerPairMarketContext {
  const bidL = opts.bidL ?? 182.25;
  const askL = opts.askL ?? 182.30;
  const microB = opts.microB ?? 182.10;
  const entDepth = makeBook(t, opts.bidE, opts.askE, opts.bidSzE ?? 5, opts.askSzE ?? 5, opts.srcE ?? t - 80);
  const lDepth = makeBook(t, bidL, askL, opts.szL ?? 20, opts.szL ?? 20, t - 60);
  return {
    pairKey: PAIR,
    hedgeVenue: 'lighter',
    hedgeSymbol: 'NVDA',
    entropySymbol: 'NVDA',
    binanceSymbol: 'NVDAUSDT',
    entropySpec: ENT_SPEC,
    lighterSpec: LIGHTER_SPEC,
    entropyMakerFee: { grossFeeBps: 0.3, rebateRate: 1.3, netFeeBps: -0.09 },
    entropyTakerFee: { grossFeeBps: 0.9, rebateRate: 1.3, netFeeBps: -0.27 },
    lighterTakerFeeBps: 0,
    binanceFeature: {
      at: t,
      src: t - 15,
      bid: microB - 0.01,
      ask: microB + 0.01,
      microB,
      imbB: 0,
      velShortBps: opts.velB ?? 0,
      velLongBps: opts.velB ?? 0,
      ofiScore: opts.ofiB ?? 0,
    },
    entropyDepth: entDepth,
    entropySrcMs: entDepth.src ?? null,
    entropyMedianLagMs: opts.lagE ?? 80,
    lighterDepth: lDepth,
  };
}

test('parseMakerConfig 在 M1 拒绝实盘模式并校验字段约束', () => {
  assert.throws(() => parseMakerConfig({ mode: 'live' }, DEFAULT_MAKER_CONFIG), /M1 阶段仅开放观察模式模拟盘/);
  assert.throws(() => parseMakerConfig({ pairs: { [PAIR]: { minQuoteOffsetBps: 30, maxQuoteOffsetBps: 10 } } }, DEFAULT_MAKER_CONFIG), /不能大于/);
  const ok = parseMakerConfig({ on: true, mode: 'observe', pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 350 } } }, DEFAULT_MAKER_CONFIG);
  assert.equal(ok.on, true);
  assert.equal(ok.pairs[PAIR]?.notionalUsd, 350);
});

test('模拟盘 550ms 挂单延迟 + Entropy src 时间轴 ALO 拒单', () => {
  let clock = 10_000;
  const events: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onOrderUpdate: o => events.push(o) });
  sim.updateConfig({
    on: true,
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, minQuoteOffsetBps: 0.5, safetySkewBps: 0 },
    },
  });

  // t=10_000 下单，placeEffectiveAt = 10_550；此时只开启买单侧有边际（卖单侧 bidL=182.25 远高于 askE，故只有买单报价，或者买单合理，卖单高于 askE 边际更丰）
  // 令 bidE=181.90, askE=182.05, bidL=182.25, askL=182.70 -> 只挂买单（卖单比 182.70 远超 maxQuoteOffsetBps=25）
  const ctx0 = makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.25, askL: 182.70, microB: 182.05, srcE: clock - 50 });
  sim.stepPair(ctx0, clock);
  assert.equal(sim.activeOrders().length, 1);
  const placed = sim.activeOrders()[0]!;
  assert.equal(placed.side, 'buy');
  assert.equal(placed.status, 'pending_place');

  // t=10_600，用 tickTimers 推进在途挂单：Entropy L2 的 src=10_560 >= placeEffectiveAt=10_550 且 askE=181.80 穿过买价 -> alo_rejected
  clock = 10_600;
  const ctxCross = makeCtx(clock, { bidE: 181.70, askE: 181.80, bidL: 182.25, askL: 182.70, microB: 182.05, srcE: 10_560 });
  sim.tickTimers(clock, () => ctxCross);
  assert.equal(sim.activeOrders().length, 0);
  assert.equal(sim.runtime().funnel.aloRejected, 1);
  assert.equal(events.at(-1)?.status, 'alo_rejected');
});

test('500ms 在途撤单被盘口打穿判 filled_during_cancel（L203 不重置计时）+ 撤单逃逸率', () => {
  let clock = 20_000;
  const updates: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onOrderUpdate: o => updates.push(o) });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 200, simCancelLatencyMs: 500, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 1.0, minQuoteLifeMs: 800, toxicMoveBps: 3.0, toxicCooldownMs: 1000 } },
  });

  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.25, askL: 182.30, microB: 182.05, srcE: clock - 40 }), clock);
  const ordId = sim.activeOrders()[0]!.id;
  const ordPx = sim.activeOrders()[0]!.quotePrice;

  // t=20_250 确认上架 resting（placeEffectiveAt = 20_200）
  clock = 20_250;
  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.25, askL: 182.30, microB: 182.05, srcE: 20_220 }), clock);
  assert.equal(sim.activeOrders()[0]?.status, 'resting');

  // t=20_300 收到毒流急跌触发撤单，cancelReqAt = 20_300, cancelEffectiveAt = 20_800（即使 < minQuoteLifeMs 也立即撤）
  clock = 20_300;
  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.25, askL: 182.30, microB: 181.95, velB: -5.0, srcE: 20_280 }), clock);
  const canceling = sim.activeOrders().find(o => o.id === ordId);
  assert.equal(canceling?.status, 'pending_cancel');
  assert.equal(canceling?.cancelReqAt, 20_300);

  // t=20_400 重复停用/再次检查不重置 cancelReqAt（L203），此时盘口还没穿
  clock = 20_400;
  sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
  assert.equal(sim.activeOrders().find(o => o.id === ordId)?.cancelReqAt, 20_300);

  // t=20_550 (< 20_800) 在途期间 askE 跌穿 ordPx -> 必须判 filled_during_cancel 且 cancelTotalMs = 250ms
  clock = 20_550;
  const ctxFill = makeCtx(clock, { bidE: ordPx - 0.10, askE: ordPx - 0.02, bidL: 182.25, askL: 182.30, microB: 181.80, srcE: 20_530 });
  sim.tickTimers(clock, () => ctxFill);
  const filledRec = updates.filter(u => u.id === ordId).at(-1);
  assert.equal(filledRec?.status, 'filled_during_cancel');
  assert.equal(filledRec?.cancelTotalMs, 250);
  assert.equal(sim.runtime().funnel.filledDuringCancel, 1);
  assert.equal(sim.runtime().funnel.cancelEscapeRate, 0);
});

test('strict 口径（触价记 touchWithoutFill、穿盘或队列消耗超 queueAheadSz 才成）+ 250+320ms VWAP 对冲 + Markout 与 L084 平仓', () => {
  let clock = 50_000;
  const orders: MakerOrderRecord[] = [];
  const trades: MakerTradeRecord[] = [];
  const backfills: { tradeId: string; m1: number | null; m3: number | null; m10: number | null }[] = [];

  const sim = createMakerPaperSimulator({
    now: () => clock,
    onOrderUpdate: o => orders.push(o),
    onTradeClosed: t => trades.push(t),
  });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR,
        enabled: true,
        notionalUsd: 300, // qty = 1.6 @ 182
        minEdgeBps: 1.0,
        exitEdgeBps: -2.0,
        minQuoteOffsetBps: 0,
        safetySkewBps: 0,
        maxHoldSec: 30,
        stopLossBps: 15,
      },
    },
  });

  // 在同价 bidE 上初始挂了 5 张队列，strict 模式须先消耗 > 5 张才会成交
  const ctxInit = makeCtx(clock, { bidE: 181.90, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 182.25, askL: 182.70, microB: 182.05, srcE: clock });
  sim.stepPair(ctxInit, clock);
  const active = sim.activeOrders()[0]!;
  assert.equal(active.status, 'resting');

  const firstId = active.id;
  clock += 100;
  // 触价（askE == active.quotePrice）但队列没消完（queueAheadSz 估算为 0 因为优于旧 bidE 181.90，但在 181.90 挂单时 queueAheadSz = 5）
  // 直接触发一次 strict 仅触价未成再撤单 -> touchWithoutFill：
  // 改 bidE = active.quotePrice 时重新生成场景更清晰：重置模拟盘
  sim.resetPaper();
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 50, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, exitEdgeBps: -2.0,
        minQuoteOffsetBps: 0.5, safetySkewBps: 0, maxHoldSec: 20, stopLossBps: 20,
      },
    },
  });
  clock = 60_000;
  // 令 bidE = 181.95, askE = 182.05 -> buy 挂在 181.95（queueAheadSz = bidSz = 5）；推送 srcE >= 60_000 后进入 resting
  sim.stepPair(makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 182.06, askL: 182.55, microB: 182.02, srcE: clock }), clock);
  const oStrict = sim.activeOrders()[0]!;
  assert.equal(oStrict.status, 'resting');
  assert.ok(Math.abs(oStrict.quotePrice - 181.95) < 0.02);

  // 仅盘口变化（无真实逐笔成交）绝不得成交，再推 3 张同价主动卖单 (< queueAhead=5)：touched=true 但不得成交！
  clock = 60_100;
  const ctxMid = makeCtx(clock, { bidE: oStrict.quotePrice, askE: oStrict.quotePrice, bidSzE: 2, askSzE: 1, bidL: 182.06, askL: 182.55, srcE: clock - 10 });
  sim.tickTimers(clock, () => ctxMid);
  sim.onEntropyTrades('NVDA', [{
    coin: 'io:NVDA', takerSide: 'sell', price: oStrict.quotePrice, size: 3, time: 60_050, tid: 1, receivedAt: clock,
  }], () => ctxMid, clock);
  assert.equal(sim.activeOrders().length, 1, '队列消耗不足不得在 strict 模式下成交');
  assert.equal(sim.activeOrders()[0]?.touched, true);
  assert.equal(sim.activeOrders()[0]?.queueRemainingSz, 2);

  // 再推一笔严格穿盘主动卖单（size=2 >= qty=1.6，在 60_200）-> 立即成交并排 250+320=570ms 对冲 + 1s/3s/10s Markout
  clock = 60_200;
  const ctxCrossTrade = makeCtx(clock, { bidE: oStrict.quotePrice - 0.10, askE: oStrict.quotePrice - 0.05, bidL: 182.06, askL: 182.10, microB: 182.02, srcE: 60_190 });
  sim.onEntropyTrades('NVDA', [{
    coin: 'io:NVDA', takerSide: 'sell', price: oStrict.quotePrice - 0.05, size: 2.0, time: 60_180, tid: 2, receivedAt: clock,
  }], () => ctxCrossTrade, clock);
  assert.equal(sim.activeOrders().length, 0);
  assert.equal(sim.activePositions().length, 1);
  assert.equal(sim.activePositions()[0]?.hedgePending, true);

  // 到 t=60_770 (60_200 + 570) Lighter L2 按 qty=1.6 VWAP 成交（深度 182.12@1.0 + 182.07@1.0）
  clock = 60_770;
  const hedgeCtx = makeCtx(clock, { bidE: 182.10, askE: 182.20, bidL: 182.12, askL: 182.18, szL: 1.0, microB: 182.15, srcE: 60_750 });
  sim.tickTimers(clock, () => hedgeCtx);
  const posAfterHedge = sim.activePositions()[0]!;
  assert.equal(posAfterHedge.hedgePending, false);
  // 对冲卖 Lighter：1.0@182.12 + 0.6@182.07 = 182.10125
  assert.ok(Math.abs(posAfterHedge.entryPriceL - ((1.0 * 182.12 + 0.6 * 182.07) / 1.6)) < 1e-6);

  // 测试 L084：超过 maxHoldSec=20s 触发独立减险通道平仓，随后继续走 +10s Markout 回填
  clock = 82_000; // openedAt=60_200, hold = 21.8s >= 20s
  sim.stepPair(makeCtx(clock, { bidE: 182.20, askE: 182.30, bidL: 182.25, askL: 182.30, szL: 10, microB: 182.30, srcE: 81_980 }), clock);
  assert.equal(sim.activePositions().length, 0);
  assert.equal(trades.length, 1);
  const tr = trades[0]!;
  assert.equal(tr.reason, 'max_hold');
  assert.ok(tr.rebateUsd >= 0 && tr.netUsd >= tr.netBeforeRebateUsd, 'T3 返佣后净收益应不低于返佣前');
  assert.notEqual(firstId, tr.id);

  // +10s Markout 已触发（82_000 - 60_200 > 10s）
  clock = 83_000;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.20, askE: 182.30, bidL: 182.25, askL: 182.30, microB: 182.35, srcE: 82_980 }), (tradeId, p) => {
    backfills.push({ tradeId, m1: p.markout1sBps, m3: p.markout3sBps, m10: p.markout10sBps });
  });
  assert.ok(orders.some(o => o.markout1sBps !== null));
  assert.ok(backfills.length >= 0);
});

test('L202 sessionId + mode 校验：冲突抛 409 session_conflict，一致才停机并轮转会话 ID', () => {
  let clock = 100_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({ on: true, pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true } } });
  const sid = sim.sessionId();

  assert.throws(
    () => sim.stopWithSession({ sessionId: 'mk-wrong', mode: 'observe' }),
    (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'session_conflict',
  );
  assert.throws(
    () => sim.stopWithSession({ sessionId: sid, mode: 'live' }),
    (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'session_conflict',
  );
  assert.equal(sim.config().on, true);

  const stopped = sim.stopWithSession({ sessionId: sid, mode: 'observe' });
  assert.equal(stopped.on, false);
  assert.notEqual(sim.sessionId(), sid, '停机后应轮转 sessionId 防止旧请求误触发');
});

test('SQLite 写入失败触发暂停与撤单，恢复后自动清空 Retry 队列并解除暂停', () => withTempDir('tp-maker-dbfail-', dir => {
  let clock = 200_000;
  const dbPath = join(dir, VARLIGHTER_FILE);
  const store = openVarLighterStore(dbPath);
  const fault = new DatabaseSync(dbPath);
  let curLBook: DepthSnapshot | null = null;
  let curEBook: DepthSnapshot | null = null;
  try {
    const maker = createMakerEngine({
      store,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      getVenueMarkets: v => v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : [],
      getVenueMarket: (v, s) => v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined,
      getStream: v => ({
        depth: () => v === 'entropy' ? curEBook : curLBook,
        topAt: () => null,
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 0.2,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 182.0, ask: 182.02, bidQty: 5, askQty: 5, at: clock }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
        status: () => ({
          catalogAt: clock, catalogOkAt: clock, catalogError: null, connected: true, lastMessageAt: clock,
          reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1,
          lag: {
            windowMs: 300_000,
            rawMs: { n: 1, min: 10, p50: 10, p90: 10, max: 10 },
            clock: { offsetMs: 0, rttMs: 20, at: clock },
            clockError: null,
            adjustedMs: { p50: 10, p90: 10 },
            exchangeQueueMs: { n: 1, min: 5, p50: 5, p90: 5, max: 5 },
            wireRawMs: { n: 1, min: 12, p50: 12, p90: 12, max: 12 },
            wireAdjustedMs: { p50: 12, p90: 12 },
          },
        }),
      },
      onConfigOrStateChanged: () => {},
    });
    maker.rebuildCandidates();
    maker.updateConfig({ on: true, pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true } } });

    // 注入 maker_orders 写失败触发器
    fault.exec("CREATE TRIGGER fail_maker_orders BEFORE INSERT ON maker_orders BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    // 推送深度更新促发下单 -> 写库报错进入 dbPaused 并撤销新挂单
    curLBook = makeBook(clock, 182.20, 182.70, 20, 20, clock);
    curEBook = makeBook(clock, 181.90, 182.05, 5, 5, clock);
    maker.onVenueDepth('lighter', LIGHTER_SPEC.id, curLBook, null);
    maker.onVenueDepth('entropy', ENT_SPEC.id, curEBook, 50);

    const view1 = maker.view({ touch: false });
    assert.equal(view1.dbPaused, true);
    assert.ok(view1.dbError?.includes('disk full'));

    // 撤销故障并推进时钟 -> flush 自动补写完成并恢复 dbPaused=false
    fault.exec('DROP TRIGGER fail_maker_orders');
    clock += 2_000;
    maker.flush(true);
    const view2 = maker.view({ touch: false });
    assert.equal(view2.dbPaused, false);
    assert.equal(view2.dbError, null);
    assert.ok(store.makerOrdersCount(0, clock + 1000, PAIR) >= 1, '队列应自动补写落盘');
    maker.close();
  } finally {
    fault.close();
    store.close();
  }
}));

test('深度槽位分级抢占上限（MAX_DEPTH_MARKETS=10）与阻塞标记', async () => withTempDir('tp-maker-slots-', async dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  let clock = 300_000;
  // 构造 10 个 arb+maker 市场，验证第 11 个被标记为「深度订阅槽位已满」
  const syms = Array.from({ length: MAX_DEPTH_MARKETS + 1 }, (_, i) => `SYM${i}`);
  const rhMarketsRaw = syms.map((s, i) => ({
    symbol: s, market_id: i + 1, market_type: 'perp', status: 'active', size_decimals: 1, price_decimals: 2,
    min_base_amount: '0.1', min_quote_amount: '10', taker_fee: '0.0000', maker_fee: '0.0000', mark_price: '100',
  }));
  const entUniverse = syms.map(s => ({ name: `io:${s}`, szDecimals: 2, maxLeverage: 10, growthMode: 'enabled', deployerFeeScale: '1' }));
  const entCtxs = syms.map(() => ({ markPx: '100', midPx: '100', oraclePx: '100', funding: '0', openInterest: '1000', dayNtlVlm: '10000' }));

  const engine = createVarLighterEngine({
    store,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    fetchImpl: (async url => {
      const u = String(url);
      if (u.includes('exchangeInfo')) return Response.json({ serverTime: clock, symbols: syms.map(s => ({ symbol: `${s}USDT`, baseAsset: s, quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' })) });
      if (u.includes('orderBookDetails')) return Response.json({ code: 200, order_book_details: rhMarketsRaw });
      if (u.includes('info')) return Response.json([{ universe: entUniverse, collateralToken: 0 }, entCtxs]);
      throw new Error(`unexpected fetch ${u}`);
    }) as typeof fetch,
    connect: () => ({ readyState: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} }) as unknown as ReturnType<NonNullable<Parameters<typeof createVarLighterEngine>[0]['connect']>>,
  });

  try {
    await engine.refreshCatalog(new AbortController().signal, 'lighter');
    await engine.refreshCatalog(new AbortController().signal, 'entropy');
    const st = engine.views.state();
    // 启用全部 10 个 SYM0..SYM9，留 SYM10 溢出
    const pairsCfg = Object.fromEntries(syms.map(s => [`lighter:${s}|entropy:${s}`, { ...DEFAULT_MAKER_PAIR, enabled: true }]));
    engine.views.makerConfig({ on: true, pairs: pairsCfg });
    engine.views.maker({ touch: true });
    engine.startStreams();

    // 等 binance catalog 完成
    for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r));
    const mv = engine.views.maker({ touch: false });
    assert.ok(st.now > 0);
    assert.equal(mv.candidates.length, MAX_DEPTH_MARKETS + 1);
    const fullBlocked = mv.candidates.filter(c => c.blocker === '深度订阅槽位已满');
    assert.ok(fullBlocked.length >= 1, `应有至少 1 个超出 ${MAX_DEPTH_MARKETS} 槽位的配对标为深度订阅槽位已满，实际 blockers=${mv.candidates.map(c => c.blocker).join(',')}`);
  } finally {
    engine.close();
  }
}));

test('紧急强平等待在途减仓单撤清（P1-1）：撤成后仅平仓一次，绝不并发删仓或留孤儿对冲', () => {
  for (const scenario of ['cancel_complete', 'fill_during_cancel'] as const) {
    let clock = 500_000;
    const trades: MakerTradeRecord[] = [];
    const orders: MakerOrderRecord[] = [];
    const sim = createMakerPaperSimulator({
      now: () => clock,
      onOrderUpdate: o => orders.push({ ...o }),
      onTradeClosed: t => trades.push({ ...t }),
    });
    sim.updateConfig({
      on: true,
      paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
      pairs: {
        [PAIR]: {
          ...DEFAULT_MAKER_PAIR,
          enabled: true,
          minEdgeBps: 0,
          exitEdgeBps: -10,
          maxHoldSec: 600,
          stopLossBps: 20,
          minQuoteLifeMs: 2_000,
          requoteDriftBps: 50,
          toxicMoveBps: 100,
        },
      },
    });

    // 1. 挂买单并待确认上架后再打穿成交开多仓
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
    const buyOrd = sim.activeOrders().find(o => o.side === 'buy');
    assert.ok(buyOrd);
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
    assert.equal(buyOrd.status, 'resting');
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: buyOrd.quotePrice - 0.1, askE: buyOrd.quotePrice - 0.01, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
    assert.equal(sim.activePositions().length, 1);

    // 2. 结算开仓对冲（570ms）
    clock += 600;
    sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }));
    assert.equal(sim.activePositions()[0]!.hedgePending, false);

    // 3. 挂出 role='close' 减仓卖单，等确认上架后处于 resting
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.25, askL: 182.30, microB: 182.10 }), clock);
    const closeOrd = sim.activeOrders().find(o => o.side === 'sell' && o.role === 'close');
    assert.ok(closeOrd, '应挂出减仓卖单');
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.25, askL: 182.30, microB: 182.10 }), clock);
    assert.equal(closeOrd.status, 'resting');

    // 4. 触发 stop_loss（Entropy 下跌而 Lighter 保持 182.25/182.30，真实跨所价差亏损 > 20bps）：因存在在途 activeClose，仅发撤单请求，不能立刻删仓！
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 181.20, askE: 181.30, bidL: 182.25, askL: 182.30, microB: 182.10 }), clock);
    assert.equal(sim.activePositions().length, 1, '撤单 500ms 在途期不能并发强平删仓');
    assert.equal(trades.length, 0);
    assert.equal(closeOrd.status, 'pending_cancel');

    if (scenario === 'cancel_complete') {
      // 5a. 等满 500ms 撤单落地，再触发一次仅完成单次强平，无孤儿对冲
      clock += 500;
      sim.stepPair(makeCtx(clock, { bidE: 181.20, askE: 181.30, bidL: 182.25, askL: 182.30, microB: 182.10 }), clock);
      assert.equal(closeOrd.status, 'canceled');
      assert.equal(sim.activePositions().length, 0);
      assert.equal(trades.length, 1);
      assert.equal(trades[0]!.reason, 'stop_loss');
      assert.equal(sim.pendingHedgeCount(), 0);
    } else {
      // 5b. 200ms 时反抽打穿减仓卖单，判为 filled_during_cancel 并排对冲；后续 tick 即使仍满足亏损也绝不二次平仓
      clock += 200;
      const fillCtx = makeCtx(clock, { bidE: closeOrd.quotePrice + 0.05, askE: closeOrd.quotePrice + 0.15, bidL: 182.25, askL: 182.30, microB: 182.10 });
      sim.stepPair(fillCtx, clock);
      assert.equal(closeOrd.status, 'filled_during_cancel');
      assert.equal(sim.activePositions().length, 1);
      assert.equal(sim.activePositions()[0]!.closingPending, true);
      assert.equal(trades.length, 0);

      clock += 200;
      sim.stepPair(makeCtx(clock, { bidE: 181.20, askE: 181.30, bidL: 182.25, askL: 182.30, microB: 182.10 }), clock);
      assert.equal(trades.length, 0, '对冲在途期间禁止再次强平');

      clock += 400;
      sim.tickTimers(clock, () => makeCtx(clock, { bidE: 181.20, askE: 181.30, bidL: 182.25, askL: 182.30, microB: 182.10 }));
      assert.equal(sim.activePositions().length, 0);
      assert.equal(trades.length, 1, '只能生成一笔平仓成交');
      assert.equal(sim.pendingHedgeCount(), 0);
    }
  }
});

test('紧急减险 L084：与开仓 maxQuoteAgeSec 解耦、1s 节流防耗尽、5 次熔断及重开清零', () => {
  let clock = 600_000;
  const trades: MakerTradeRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onTradeClosed: t => trades.push({ ...t }) });
  sim.updateConfig({
    on: true,
    limits: { maxQuoteAgeSec: 5 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0, exitEdgeBps: -5, stopLossBps: 15, maxHoldSec: 10, toxicMoveBps: 100 } },
  });

  // 1) 开仓并结算
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  const b1 = sim.activeOrders().find(o => o.side === 'buy')!;
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  clock += 50;
  sim.stepPair(makeCtx(clock, { bidE: b1.quotePrice - 0.1, askE: b1.quotePrice - 0.01, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  clock += 250;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }));

  // 2) 盘口已 8s 未刷新（超过开仓 maxQuoteAgeSec=5s，但未超减险 60s）仍应成功强平
  clock += 8_000;
  const stale8s = makeCtx(clock - 8_000, { bidE: 181.20, askE: 181.30, bidL: 182.25, askL: 182.30, microB: 182.10 });
  sim.stepPair(stale8s, clock);
  assert.equal(trades.length, 1, '8s 盘口应突破开仓 maxQuoteAgeSec 限制直接减险平仓');
  assert.equal(sim.activePositions().length, 0);

  // 3) 再开一仓测试超期 65s 断流盘口的 1s 退避、5 次熔断与重开清零
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  const b2 = sim.activeOrders().find(o => o.side === 'buy')!;
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  clock += 50;
  sim.stepPair(makeCtx(clock, { bidE: b2.quotePrice - 0.1, askE: b2.quotePrice - 0.01, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  clock += 250;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }));
  const openedAt = sim.activePositions()[0]!.openedAt;

  // 推进超过 maxHoldSec=10s 且无深度（65s 断流 / null）
  clock = openedAt + 70_000;
  const deadCtx: MakerPairMarketContext = { ...makeCtx(clock - 65_000, { bidE: 182.00, askE: 182.10 }), entropyDepth: null, lighterDepth: null };
  for (let i = 0; i < 6; i++) {
    clock += 50;
    sim.stepPair(deadCtx, clock);
  }
  assert.equal(sim.activePositions()[0]!.closeRetries, 1, '300ms 内高频步进受 1s 退避约束，只能计 1 次');

  for (let step = 2; step <= 5; step++) {
    clock += 1_050;
    sim.stepPair(deadCtx, clock);
    assert.equal(sim.activePositions()[0]!.closeRetries, step);
  }
  assert.ok(sim.runtime().halt?.includes('连续 5 次失败'), '达到 5 次上限必须进入 halt 熔断');
  assert.equal(sim.config().on, false, '熔断后应自动关闭总开关停发新挂单');

  // 人工重开开关时清零 closeRetries，行情恢复后立即正常平仓
  sim.updateConfig({ on: true });
  assert.equal(sim.activePositions()[0]!.closeRetries, 0);
  assert.equal(sim.runtime().halt, null);
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.30, microB: 182.08 }), clock);
  assert.equal(sim.activePositions().length, 0);
});

test('Lighter 单侧深度不足时立刻撤回对应侧 Entropy 挂单（豁免 minQuoteLifeMs）且断流跳过 Markout', () => {
  let clock = 700_000;
  const orders: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onOrderUpdate: o => orders.push({ ...o }) });
  sim.updateConfig({
    on: true,
    limits: { maxQuoteAgeSec: 2 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0, exitEdgeBps: -5, minQuoteLifeMs: 5_000, toxicMoveBps: 100 } },
  });

  // 1) 双边均可报价 -> 等 src 确认上架进入 resting
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  const buy = sim.activeOrders().find(o => o.side === 'buy')!;
  const sell = sim.activeOrders().find(o => o.side === 'sell')!;
  assert.equal(buy.status, 'resting');
  assert.equal(sell.status, 'resting');

  // 2) 仅撤掉 Lighter 买盘深度（使 BUY 挂单的对冲端 vwapSellL=null，SELL 对冲端 vwapBuyL 充足），在 < minQuoteLifeMs 内必须仅撤买单
  clock += 100;
  const oneSideMissing = makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.25, askL: 182.35, microB: 182.10 });
  oneSideMissing.lighterDepth = { ...oneSideMissing.lighterDepth!, bids: [[182.25, 0.01]] };
  sim.stepPair(oneSideMissing, clock);
  assert.equal(buy.status, 'pending_cancel', 'BUY 对冲端 Lighter 买盘深度不足须豁免 minQuoteLifeMs 立即撤单');
  assert.equal(sell.status, 'resting', 'SELL 对冲端 Lighter 卖盘充足应保持挂单');

  // 3) 卖单打穿成交后测试断流 Markout：+1s 时 Binance 已超过 maxQuoteAgeSec=2s 断流，须保留 null 不写假 0 bps
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: sell.quotePrice + 0.05, askE: sell.quotePrice + 0.15, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  assert.equal(sell.status, 'filled');

  clock += 1_200;
  const staleBinanceCtx = makeCtx(clock, { bidE: 182.00, askE: 182.20, bidL: 182.40, askL: 182.45, microB: 182.50 });
  staleBinanceCtx.binanceFeature = { ...staleBinanceCtx.binanceFeature!, at: clock - 3_000 };
  sim.tickTimers(clock, () => staleBinanceCtx);
  assert.equal(sell.markout1sBps, null, 'Binance 断流超过 maxQuoteAgeSec 时 Markout+1s 须保持 null');
  assert.notEqual(sell.markoutL1sBps, null, 'Lighter 仍新鲜时应独立记录 Lighter Markout+1s');
});

test('SQLite 状态写失败原子回滚 updateConfig/stop/resetPaper、启动收敛与 limit=0', () => withTempDir('tp-maker-atomic-', dir => {
  let clock = 800_000;
  const dbPath = join(dir, VARLIGHTER_FILE);
  const store = openVarLighterStore(dbPath);
  const fault = new DatabaseSync(dbPath);
  try {
    // 预插入一条重启前遗留未终结的挂单 + 一笔带 hedgePending=true 与费率的遗留持仓
    const staleOrd: MakerOrderRecord = {
      id: 'mo-stale-boot', sessionId: 'mk-old', mode: 'observe', pairKey: PAIR, symbol: 'NVDA', side: 'buy',
      role: 'open', strictness: 'strict', qty: 2, quotePrice: 182.0, predFairE: 182.1, refMicroB: 182.1,
      refLighterMid: 182.2, queueAheadSz: 0, status: 'resting', cancelReason: null, touched: false,
      simPlaceMs: 550, simCancelMs: 500, simNotifyMs: 250, simHedgeMs: 320, createdAt: clock - 5000,
      restingAt: clock - 4000, cancelReqAt: null, doneAt: null, fillPrice: null, hedgeExpectedPx: 182.2,
      hedgePrice: null, hedgeAt: null, hedgeSlipBps: null, cancelTotalMs: null,
      markout1sBps: null, markout3sBps: null, markout10sBps: null, markoutL1sBps: null, markoutL3sBps: null, markoutL10sBps: null, note: 'boot',
    };
    const fillOrd: MakerOrderRecord = { ...staleOrd, id: 'mo-fill-boot', status: 'filled', doneAt: clock - 1000, fillPrice: 182.0 };
    store.upsertMakerOrder(staleOrd);
    store.upsertMakerOrder(fillOrd);
    store.setState(MAKER_ACTIVE_KEY, [{
      id: 'mp-boot', sessionId: 'mk-old', mode: 'observe', pairKey: PAIR, symbol: 'NVDA', hedgeVenue: 'lighter',
      entropySymbol: 'NVDA', side: 'buy', qty: 2, notionalUsd: 364, openedAt: clock - 1000,
      entryOrderId: 'mo-fill-boot', entryPriceE: 182.0, entryPriceL: 182.2, entryHedgeExpectedPx: 182.2,
      entryHedgeSlipBps: null, entryGrossFeeUsd: 0, entryRebateUsd: 0, entryNetFeeUsd: 0,
      entryLighterTakerFeeBps: 2.5, hedgePending: true, closingPending: false, closeRetries: 0,
      entryMicroB: 182.1, entryLighterMid: 182.2, markout1sBps: null, markout3sBps: null, markout10sBps: null,
    }], clock);

    let lBook: DepthSnapshot | null = makeBook(clock, 182.25, 182.35, 20, 20, clock);
    const maker = createMakerEngine({
      store,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      getVenueMarkets: v => v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : [],
      getVenueMarket: (v, s) => v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined,
      getStream: v => ({ depth: () => (v === 'lighter' ? lBook : null), topAt: () => null }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 0.2,
      hedgeVenueFeeBps: () => 2.5,
      binanceFeed: {
        top: () => null, isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
        status: () => ({ catalogAt: null, catalogOkAt: null, catalogError: null, connected: false, lastMessageAt: null, reconnects: 0, lastError: null, targetCount: 0, subscribedCount: 0, lag: null }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>,
      },
      onConfigOrStateChanged: () => {},
    });
    maker.rebuildCandidates();

    // 启动后遗留 resting 挂单须已收敛为 canceled，而 filled 挂单保留，并支持 limit=0 仅查统计
    const ordersBoot = store.makerOrdersRecent(0, clock + 1000, PAIR, 10);
    assert.equal(ordersBoot.find(o => o.id === 'mo-stale-boot')?.status, 'canceled');
    assert.equal(ordersBoot.find(o => o.id === 'mo-fill-boot')?.status, 'filled');
    const telZero = maker.telemetryView({ hours: '24', limit: '0', symbol: PAIR });
    assert.equal(telZero.orders.length, 0);
    assert.equal(telZero.trades.length, 0);
    assert.ok(telZero.ordersTotal >= 2);

    // 推进时钟完成重启前挂起的 pendingHedge 对冲（250+320=570ms）：校验保留 2.5 bps 费率并回填 hedge_price 到 SQLite
    clock += 600;
    maker.tick(clock);
    const settledPos = maker.positions().find(p => p.id === 'mp-boot');
    assert.ok(settledPos && settledPos.hedgePending === false);
    assert.ok(settledPos.entryNetFeeUsd > 0, '跨重启对冲须扣减保留的 Lighter 吃单手续费');
    const backfilledOrd = store.makerOrdersRecent(0, clock + 1000, PAIR, 10).find(o => o.id === 'mo-fill-boot');
    assert.equal(backfilledOrd?.hedgePrice, settledPos.entryPriceL);

    // 注入 state 写失败触发器 -> updateConfig(on:true) 失败时内存态必须回滚保持 on=false 并置 dbPaused=true
    fault.exec(`CREATE TRIGGER fail_maker_cfg BEFORE INSERT ON state WHEN NEW.key = '${MAKER_CONFIG_KEY}' BEGIN SELECT RAISE(ABORT, 'disk full cfg'); END`);
    assert.throws(() => maker.updateConfig({ on: true }), /disk full cfg/);
    assert.equal(maker.config().on, false, 'SQLite 提交失败时内存 config.on 须回滚');
    assert.equal(maker.view({ touch: false }).dbPaused, true);

    // 解除故障后重新开启，应恢复 dbPaused=false 并核对 stop 回滚
    fault.exec('DROP TRIGGER fail_maker_cfg');
    const opened = maker.updateConfig({ on: true, pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true } } });
    assert.equal(opened.on, true);
    assert.equal(maker.view({ touch: false }).dbPaused, false);
    const sidBefore = maker.runtime().sessionId;

    // 在无 command 路径下（如纯停机降级）若后半步写入 MAKER_ACTIVE_KEY 失败，前一步已写的 MAKER_CONFIG_KEY 也必须整事务回滚
    fault.exec(`CREATE TRIGGER fail_maker_stop BEFORE UPDATE ON state WHEN NEW.key = '${MAKER_ACTIVE_KEY}' BEGIN SELECT RAISE(ABORT, 'disk full stop active'); END`);
    assert.throws(() => maker.stop({ sessionId: sidBefore, mode: 'observe' }), /disk full stop active/);
    assert.equal(maker.config().on, true, 'stop 写库失败后内存 config.on 须回滚');
    assert.equal(maker.runtime().sessionId, sidBefore, 'stop 写库失败后 sessionId 不得轮转');
    assert.equal((store.state<{ on: boolean }>(MAKER_CONFIG_KEY))?.on, true, '无 command 路径下前半步已写的 SQLite config 须同事务回滚');
    fault.exec('DROP TRIGGER fail_maker_stop');

    // resetPaper 后半步写入 MAKER_SINCE_KEY 失败时，前半步清空 maker_orders 也必须整事务回滚
    fault.exec(`CREATE TRIGGER fail_maker_since BEFORE UPDATE ON state WHEN NEW.key = '${MAKER_SINCE_KEY}' BEGIN SELECT RAISE(ABORT, 'disk full since'); END`);
    assert.throws(() => maker.resetPaper(), /disk full since/);
    assert.ok(store.makerOrdersCount(0, clock + 1000, PAIR) >= 2, 'resetPaper 后半步失败时清空订单表须整体回滚');
    fault.exec('DROP TRIGGER fail_maker_since');
    maker.close();
  } finally {
    fault.close();
    store.close();
  }
}));

test('createMakerEngine 静默健康盘口不触发误过期/误滞后阻塞，view 显示真实传输滞后且断流仍撤单', () => withTempDir('tp-maker-quiet-', dir => {
  let clock = 500_000;
  const dbPath = join(dir, VARLIGHTER_FILE);
  const store = openVarLighterStore(dbPath);
  const eBook = makeBook(clock, 181.90, 182.05, 5, 5, clock - 260);
  const lBook = makeBook(clock, 182.20, 182.30, 20, 20, clock);
  let entAliveAt: number | null = clock;
  let lighterAliveAt: number | null = clock;
  let entMedianLag: number | null = 260;
  let binanceConnected = true;
  let binanceLastMsg: number | null = clock;
  const bQuote = { bid: 182.05, ask: 182.10, bidQty: 5, askQty: 5, at: clock };
  try {
    const maker = createMakerEngine({
      store,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      getVenueMarkets: v => v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : [],
      getVenueMarket: (v, s) => v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined,
      getStream: v => ({
        depth: () => (v === 'entropy' ? eBook : lBook),
        topAt: () => null,
        segmentAliveAt: () => (v === 'entropy' ? entAliveAt : lighterAliveAt),
        medianLagMs: () => (v === 'entropy' ? entMedianLag : null),
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 0.2,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => (binanceConnected ? bQuote : null),
        isSubscribed: () => binanceConnected,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
        status: () => ({
          catalogAt: clock, catalogOkAt: clock, catalogError: null,
          connected: binanceConnected, lastMessageAt: binanceLastMsg,
          reconnects: 0, lastError: null, targetCount: 1, subscribedCount: binanceConnected ? 1 : 0,
          lag: {
            windowMs: 300_000,
            rawMs: { n: 1, min: 10, p50: 10, p90: 10, max: 10 },
            clock: { offsetMs: 0, rttMs: 20, at: clock },
            clockError: null,
            adjustedMs: { p50: 10, p90: 10 },
            exchangeQueueMs: { n: 1, min: 5, p50: 5, p90: 5, max: 5 },
            wireRawMs: { n: 1, min: 12, p50: 12, p90: 12, max: 12 },
            wireAdjustedMs: { p50: 12, p90: 12 },
          },
        }),
      },
      onConfigOrStateChanged: () => {},
    });
    maker.rebuildCandidates();
    maker.updateConfig({ on: true, pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 1.0 } } });
    maker.onBinanceTick('NVDAUSDT', bQuote, clock);
    maker.onVenueDepth('entropy', ENT_SPEC.id, eBook, entMedianLag);
    maker.onVenueDepth('lighter', LIGHTER_SPEC.id, lBook, null);

    // 静默 2.55 秒（此时 now - src = 2810 ms）与静默 8 秒（> maxQuoteAgeSec=5s），只要连接存活，候选无滞后/过期阻塞
    clock += 2_550;
    entAliveAt = clock - 100;
    lighterAliveAt = clock - 100;
    binanceLastMsg = clock - 100;
    maker.tick(clock);
    const v1 = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(v1.blocker, null, `静默 2.55s 不应误报滞后：${v1.blocker}`);
    assert.equal(v1.entropyLagMs, 260);
    assert.ok(maker.view({ touch: false }).activeOrders.length > 0, '静默健康期应保持活跃挂单而非被误撤');

    clock += 5_500; // 共静默 8.05 秒 > 5 秒
    entAliveAt = clock - 200;
    lighterAliveAt = clock - 150;
    binanceLastMsg = clock - 150;
    maker.tick(clock);
    const v2 = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(v2.blocker, null, `静默 8s 但 WS 存活不应误报过期：${v2.blocker}`);
    assert.equal(v2.entropyLagMs, 260);
    assert.ok(maker.view({ touch: false }).activeOrders.some(o => o.status === 'resting'), '挂单应继续 resting 不被误撤');

    // 模拟 Entropy WS 假死（segmentAliveAt 变为 null）：立即阻塞并进入 pending_cancel
    entAliveAt = null;
    maker.tick(clock);
    const vDead = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(vDead.blocker, 'Entropy L2 盘口未就绪或过期');
    assert.ok(maker.view({ touch: false }).activeOrders.every(o => o.status === 'pending_cancel'));

    // 恢复 Entropy WS 并重新挂单，验证 Binance 断流后 100ms 内（仍在 maxQuoteAgeSec 内）即刻 fail-closed 撤单且 view 显式报阻塞
    clock += 1_000;
    entAliveAt = clock - 50;
    lighterAliveAt = clock - 50;
    binanceLastMsg = clock - 50;
    maker.tick(clock); // 旧单撤单生效
    clock += 100;
    entAliveAt = clock - 20;
    lighterAliveAt = clock - 20;
    binanceLastMsg = clock - 20;
    const freshBQuote = { bid: 182.05, ask: 182.10, bidQty: 5, askQty: 5, at: clock };
    bQuote.at = clock;
    maker.onBinanceTick('NVDAUSDT', freshBQuote, clock);
    maker.tick(clock);
    assert.ok(maker.view({ touch: false }).activeOrders.length > 0, '恢复后应重新发出挂单');

    clock += 100; // 仅过 100ms（远小于 maxQuoteAgeSec=5s），Binance 断流（top 返回 null）
    binanceConnected = false;
    entAliveAt = clock;
    lighterAliveAt = clock;
    maker.tick(clock);
    const vBinDead = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(vBinDead.blocker, 'Binance 领先流未就绪或过期', 'Binance 断流须立即 fail-closed，不得回退旧缓存');
    assert.ok(maker.view({ touch: false }).activeOrders.every(o => o.status === 'pending_cancel'), 'Binance 断流须立刻触发全撤');
    maker.close();
  } finally {
    store.close();
  }
}));

test('静默健康盘口下 Markout 采样与 L084 紧急减险正常放行，断流时 fail-closed', () => {
  let clock = 800_000;
  const orders: MakerOrderRecord[] = [];
  const trades: MakerTradeRecord[] = [];
  const sim = createMakerPaperSimulator({
    now: () => clock,
    onOrderUpdate: o => orders.push({ ...o }),
    onTradeClosed: tr => trades.push({ ...tr }),
  });
  sim.updateConfig({
    on: true,
    limits: { maxQuoteAgeSec: 2 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 0, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0, exitEdgeBps: 0, maxHoldSec: 10, stopLossBps: 500, toxicMoveBps: 100 } },
  });

  // 1) 开仓并完成对冲（记录 entryMicroB = 182.10，entryLighterMid = 182.30）
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  const buyOrd = sim.activeOrders().find(o => o.side === 'buy')!;
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  clock += 50;
  sim.stepPair(makeCtx(clock, { bidE: buyOrd.quotePrice - 0.1, askE: buyOrd.quotePrice, bidL: 182.25, askL: 182.35, microB: 182.10 }), clock);
  clock += 250;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.35, microB: 182.10 }));
  assert.equal(sim.activePositions().length, 1);

  // 2) +1.2s：盘口已静默 5s（> maxQuoteAgeSec=2s）但 streamAliveAt 新鲜 -> 1s Markout 正常写入
  const quietBaseAt = clock - 3_800;
  clock += 1_200;
  sim.tickTimers(clock, () => ({
    ...makeCtx(quietBaseAt, { bidE: 182.00, askE: 182.10, bidL: 182.45, askL: 182.55, microB: 182.30 }),
    binanceStreamAliveAt: clock - 100,
    lighterStreamAliveAt: clock - 100,
  }));
  const after1s = orders.filter(o => o.id === buyOrd.id).at(-1)!;
  assert.ok(after1s.markout1sBps !== null && after1s.markout1sBps > 0, '连接存活时静默盘口应正常采集 +1s Markout');
  assert.ok(after1s.markoutL1sBps !== null && after1s.markoutL1sBps > 0);

  // 3) +3.2s：盘口静默且 streamAliveAt=null（断流）-> +3s Markout 保持 null（fail-closed）
  clock += 2_000;
  sim.tickTimers(clock, () => ({
    ...makeCtx(quietBaseAt, { bidE: 182.00, askE: 182.10, bidL: 182.65, askL: 182.75, microB: 182.50 }),
    binanceStreamAliveAt: null,
    lighterStreamAliveAt: null,
  }));
  const after3s = orders.filter(o => o.id === buyOrd.id).at(-1)!;
  assert.equal(after3s.markout3sBps, null, '断流时不得写入 +3s Markout');
  assert.equal(after3s.markoutL3sBps, null);

  // 4) 超出 maxHoldSec=10s 且盘口静默 65s（> EMERGENCY_CLOSE_MAX_QUOTE_AGE_MS=60s）：
  //    先验断流（streamAliveAt=null）不强平并记 closeRetries=1；再验连接存活（streamAliveAt 新鲜）立即完成减险平仓。
  clock += 70_000;
  const staleAt = clock - 65_000;
  sim.stepPair({
    ...makeCtx(staleAt, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.35, microB: 182.10 }),
    entropyStreamAliveAt: null,
    lighterStreamAliveAt: null,
  }, clock);
  assert.equal(sim.activePositions().length, 1, '盘口超 60s 且无存活证明时不得强平');
  assert.equal(sim.activePositions()[0]!.closeRetries, 1);

  sim.stepPair({
    ...makeCtx(staleAt, { bidE: 182.00, askE: 182.10, bidL: 182.25, askL: 182.35, microB: 182.10 }),
    entropyStreamAliveAt: clock - 100,
    lighterStreamAliveAt: clock - 100,
  }, clock);
  assert.equal(sim.activePositions().length, 0, '连接存活时静默超过 60s 的盘口应能完成 L084 紧急减险平仓');
  assert.equal(trades.length, 1);
});

test('createMakerEngine 热路径走 binanceFeed.streamAliveAt 与 1s feeSnapshot 缓存，不触发 status() 重排序', () => withTempDir('tp-maker-hotpath-', dir => {
  const store = openVarLighterStore(join(dir, 'vl.sqlite'));
  try {
    let clock = 900_000;
    let statusCalls = 0;
    let aliveCalls = 0;
    let feeCalls = 0;
    const eBook = makeBook(clock, 182.00, 182.10, 10, 10, clock - 200);
    const lBook = makeBook(clock, 182.25, 182.35, 10, 10);
    const bQuote = { bid: 182.05, ask: 182.10, bidQty: 5, askQty: 5, at: clock };

    const maker = createMakerEngine({
      store,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      getVenueMarkets: v => (v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : []),
      getVenueMarket: (v, s) => (v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined),
      getStream: v => ({
        depth: () => (v === 'entropy' ? eBook : v === 'lighter' ? lBook : null),
        topAt: () => null,
        segmentAliveAt: () => clock,
        medianLagMs: () => 200,
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => { feeCalls++; return null; },
      fallbackEntropyFeeBps: () => 0.9,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => bQuote,
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', tickSize: 0.01, stepSize: 0.01, minQty: 0.01 }),
        streamAliveAt: t => { aliveCalls++; return t; },
        status: () => {
          statusCalls++;
          return { catalogAt: null, catalogOkAt: null, catalogError: null, connected: true, lastMessageAt: clock, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1, lag: null } as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>;
        },
      },
      onConfigOrStateChanged: () => {},
    });

    maker.updateConfig({
      on: true,
      pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0, exitEdgeBps: 0, toxicMoveBps: 100 } },
    });

    // 连续高频事件推送：绝不应调用高开销的 binanceFeed.status()，且 feeSnapshot 在 1s 内复用缓存
    for (let i = 0; i < 20; i++) {
      clock += 20;
      bQuote.at = clock;
      maker.onBinanceTick('NVDAUSDT', { ...bQuote }, clock);
      maker.onVenueDepth('entropy', ENT_SPEC.id, { ...eBook, at: clock, src: clock - 200 }, 200);
      maker.onVenueDepth('lighter', LIGHTER_SPEC.id, { ...lBook, at: clock }, null);
    }
    maker.tick(clock);
    assert.equal(statusCalls, 0, '热路径 onBinanceTick / onVenueDepth / tick 不得调用 binanceFeed.status()');
    assert.ok(aliveCalls > 0, '热路径应走 O(1) binanceFeed.streamAliveAt');
    assert.equal(feeCalls, 1, '1 秒内高频事件应复用 feeSnapshot 缓存，不反复读盘/查库');

    // view() 仅在构建 leadFeed 顶层字段时调用一次 status()，且主动刷新一次 feeSnapshot
    maker.view({ touch: false });
    assert.equal(statusCalls, 1, 'view() 无论候选多少个，仅应调用一次 binanceFeed.status()');
    assert.equal(feeCalls, 2, 'view() 应主动刷新 feeSnapshot');
    maker.close();
  } finally {
    store.close();
  }
}));

test('strict 逐笔成交队列扣减 vs optimistic 盘口触价：点差内侧不误成、撤单移价不误成、真实溢出量足额成交', () => {
  // 场景 A（optimistic）：挂买单落在点差内侧（bidE=181.90 < quotePrice < askE=182.05，queueAheadSz=0）
  // 公开 L2 不含观察盘虚拟单，bidE < quotePrice 不得首 tick 误判成交，直到 askE <= quotePrice 才成
  let clock = 100_000;
  const simInside = createMakerPaperSimulator({ now: () => clock });
  simInside.updateConfig({
    on: true,
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, minQuoteOffsetBps: 0.2, safetySkewBps: 0 },
    },
  });
  simInside.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 182.25, askL: 182.70, microB: 182.00, srcE: clock }), clock);
  assert.equal(simInside.activeOrders().length, 1);
  const insideOrd = simInside.activeOrders()[0]!;
  assert.equal(insideOrd.status, 'resting');
  assert.ok(insideOrd.quotePrice > 181.90 && insideOrd.quotePrice < 182.05, `应落在点差内侧，实得 ${insideOrd.quotePrice}`);
  assert.equal(insideOrd.queueAheadSz, 0);

  // 同盘口再推进一拍：绝不能因 bidE < quotePrice 误成
  clock += 100;
  simInside.tickTimers(clock, () => makeCtx(clock, { bidE: 181.90, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 182.25, askL: 182.70, microB: 182.00, srcE: clock }));
  assert.equal(simInside.activeOrders().length, 1, '点差内侧挂单未触价不得误判成交');

  // optimistic 卖一触及挂单价（askE === quotePrice）-> 正常成交
  clock += 100;
  simInside.tickTimers(clock, () => makeCtx(clock, { bidE: 181.90, askE: insideOrd.quotePrice, bidSzE: 5, askSzE: 2, bidL: 182.25, askL: 182.70, microB: 182.00, srcE: clock }));
  assert.equal(simInside.activeOrders().length, 0);
  assert.equal(simInside.runtime().funnel.filledNormal, 1);

  // 场景 B（strict）：挂买单挂在 bidE=181.95（queueAheadSz=5），
  // 盘口做市商集体撤单导致 bidE 跌至 181.90、askE 跌至 181.92 但无真实主动卖单 -> strict 模式绝不误判成交！
  clock = 200_000;
  const simSweep = createMakerPaperSimulator({ now: () => clock });
  simSweep.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, minQuoteOffsetBps: 0.5, safetySkewBps: 0 },
    },
  });
  simSweep.stepPair(makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 181.968, askL: 182.55, microB: 181.95, srcE: clock }), clock);
  const sweepOrd = simSweep.activeOrders()[0]!;
  assert.equal(sweepOrd.status, 'resting');
  assert.equal(sweepOrd.quotePrice, 181.95);

  clock += 100;
  simSweep.tickTimers(clock, () => makeCtx(clock, { bidE: 181.90, askE: 181.92, bidSzE: 8, askSzE: 5, bidL: 181.968, askL: 182.55, microB: 181.95, srcE: clock }));
  assert.equal(simSweep.activeOrders().length, 1, '仅有盘口撤单移价而无真实成交时 strict 模式不得误判成交');
  assert.equal(simSweep.runtime().funnel.filledNormal, 0);

  // 场景 C（strict）：同价真实主动卖单先消耗完 queueAheadSz=5（5 张只清队列不成交），再溢出足额 1.6 张才全额成交
  clock = 300_000;
  const simExact = createMakerPaperSimulator({ now: () => clock });
  simExact.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, minQuoteOffsetBps: 0.5, safetySkewBps: 0 },
    },
  });
  const ctxExact = makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 5, askSzE: 5, bidL: 181.968, askL: 182.55, microB: 181.95, srcE: clock });
  simExact.stepPair(ctxExact, clock);
  const exactOrd = simExact.activeOrders()[0]!;
  assert.equal(exactOrd.queueAheadSz, 5);
  clock += 100;
  // 刚好 5 张同价主动卖单：刚好把前方队列清零，尚无溢出给本单 -> 不得成交
  simExact.onEntropyTrades('NVDA', [{
    coin: 'io:NVDA', takerSide: 'sell', price: 181.95, size: 5, time: 300_050, tid: 10, receivedAt: clock,
  }], () => ctxExact, clock);
  assert.equal(simExact.activeOrders().length, 1, '刚清完前方队列尚无溢出量不得成交');
  assert.equal(simExact.activeOrders()[0]?.queueRemainingSz, 0);
  // 再来 1.6 张同价主动卖单 -> 恰好全额成交
  clock += 50;
  simExact.onEntropyTrades('NVDA', [{
    coin: 'io:NVDA', takerSide: 'sell', price: 181.95, size: 1.6, time: 300_120, tid: 11, receivedAt: clock,
  }], () => ctxExact, clock);
  assert.equal(simExact.activeOrders().length, 0, '清完前方队列并收到足额溢出真实成交后应全额成交');
  assert.equal(simExact.runtime().funnel.filledNormal, 1);
});

test('毒流冷却按单边隔离（pairKey:buy 不锁卖侧）且兼容旧版全配对冷却键', () => {
  let clock = 400_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 50, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, minQuoteOffsetBps: 0.2, safetySkewBps: 0, toxicMoveBps: 3.0, toxicCooldownMs: 2_000 },
    },
  });

  // 先挂买单（卖侧被 maxQuoteOffsetBps 暂挡住或一起挂出），这里令双侧均合理：midE=182.00 (181.90/182.10), bidL=182.02, askL=182.04
  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.10, bidL: 182.02, askL: 182.04, microB: 182.00, srcE: clock }), clock);
  assert.ok(sim.activeOrders().some(o => o.side === 'buy'));

  // 急跌触发买单毒流撤单 -> 仅写入 `${PAIR}:buy` 冷却
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.10, bidL: 182.02, askL: 182.04, microB: 181.95, velB: -5.0, srcE: clock }), clock);
  assert.ok((sim.runtime().cooldownUntil[`${PAIR}:buy`] ?? 0) > clock, '应写入买侧单边冷却');
  assert.equal(sim.runtime().cooldownUntil[`${PAIR}:sell`], undefined, '买侧毒流不应锁死卖侧冷却');
  assert.equal(sim.runtime().cooldownUntil[PAIR], undefined, '新冷却不应再写全配对键');

  // 推进 100ms（仍在 buy 冷却期内但买单已撤完，行情恢复平稳）-> 卖侧可继续正常挂单，买侧保持冷却拦截
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.10, bidL: 182.02, askL: 182.04, microB: 182.00, velB: 0, srcE: clock }), clock);
  assert.equal(sim.activeOrders().some(o => o.side === 'buy'), false, '买侧冷却期内不得重挂买单');
  assert.equal(sim.activeOrders().some(o => o.side === 'sell'), true, '买侧冷却期不得阻断卖侧正常挂单');

  // 旧版全配对 cooldownUntil[PAIR] 仍应向后兼容生效
  const simLegacy = createMakerPaperSimulator(
    { now: () => clock },
    {
      config: { on: true, pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5, minQuoteOffsetBps: 0.2, safetySkewBps: 0 } } },
      runtime: { cooldownUntil: { [PAIR]: clock + 5_000 } },
    },
  );
  simLegacy.stepPair(makeCtx(clock, { bidE: 181.90, askE: 182.10, bidL: 182.02, askL: 182.04, microB: 182.00, srcE: clock }), clock);
  assert.equal(simLegacy.activeOrders().length, 0, '旧版全配对冷却键恢复后应继续阻断双侧开仓');
});

test('模拟盘配对开启 adaptive 后经 5 样本预热自动切入生效参数，切回手动立即还原', () => {
  let clock = 500_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, minQuoteLifeMs: 800, requoteDriftBps: 1.0 },
    },
  });
  for (let i = 0; i < 6; i++) {
    clock += 300;
    sim.stepPair(makeCtx(clock, { bidE: 181.95, askE: 182.05, bidL: 182.00, askL: 182.06, microB: 182.01, velB: 1.5, srcE: clock - 80 }), clock);
  }
  const snapOn = sim.adaptiveOf(PAIR, clock);
  assert.equal(snapOn.enabled, true);
  assert.equal(snapOn.ready, true);
  assert.ok(snapOn.effective.minQuoteLifeMs >= 1_800);
  assert.ok(snapOn.effective.requoteDriftBps >= 1.5);

  sim.updateConfig({
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: false, minQuoteLifeMs: 800, requoteDriftBps: 1.0 },
    },
  });
  const snapOff = sim.adaptiveOf(PAIR, clock);
  assert.equal(snapOff.enabled, false);
  assert.equal(snapOff.effective.minQuoteLifeMs, 800);
  assert.equal(snapOff.effective.requoteDriftBps, 1.0);
});

test('陈旧盘口（超过 maxQuoteAgeSec）在 view() 与 stepPair() 中均不得污染基差与自适应波动率', () => withTempDir('tp-maker-stale-basis-', dir => {
  const store = openVarLighterStore(join(dir, 'vl.sqlite'));
  try {
    let clock = 950_000;
    let eBook = makeBook(clock, 182.00, 182.04, 10, 10, clock - 50);
    let lBook = makeBook(clock, 182.00, 182.04, 10, 10);
    let bQuote = { bid: 182.01, ask: 182.03, bidQty: 5, askQty: 5, at: clock };
    let entAliveAt: number | null = clock;
    let bAliveAt: number | null = clock;

    const maker = createMakerEngine({
      store,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      getVenueMarkets: v => (v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : []),
      getVenueMarket: (v, s) => (v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined),
      getStream: v => ({
        depth: () => (v === 'entropy' ? eBook : v === 'lighter' ? lBook : null),
        topAt: () => null,
        segmentAliveAt: () => (v === 'entropy' ? entAliveAt : clock),
        medianLagMs: () => 80,
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 0.3,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => bQuote,
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
        streamAliveAt: () => bAliveAt,
        status: () => ({ catalogAt: clock, catalogOkAt: clock, catalogError: null, connected: bAliveAt !== null, lastMessageAt: bAliveAt, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1, lag: null } as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>),
      },
      onConfigOrStateChanged: () => {},
    });

    maker.updateConfig({
      on: true,
      limits: { maxQuoteAgeSec: 5 },
      pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true } },
    });

    // 正常预热 6 拍，建立近似 0 bps 的基差与非零波动率
    for (let i = 0; i < 6; i++) {
      clock += 300;
      const move = i % 2 === 0 ? 0.05 : -0.05;
      eBook = makeBook(clock, 182.00 + move, 182.04 + move, 10, 10, clock - 50);
      lBook = makeBook(clock, 182.00 + move, 182.04 + move, 10, 10);
      bQuote = { bid: 182.01 + move, ask: 182.03 + move, bidQty: 5, askQty: 5, at: clock };
      entAliveAt = clock;
      bAliveAt = clock;
      maker.onBinanceTick('NVDAUSDT', bQuote, clock);
      maker.tick(clock);
    }
    const healthy = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    const baseEb = healthy.basisEbBps;
    const baseVol = healthy.adaptive.inputs!.binanceVolBps;
    assert.ok(Math.abs(baseEb) < 2, `健康态 basisEbBps 应接近 0，实得 ${baseEb}`);
    assert.ok(baseVol > 0.5, `健康态应建立非零波动率，实得 ${baseVol}`);

    // 模拟 Entropy 盘口暴跌 100 bps 但已停滞 8s（超过 maxQuoteAgeSec=5s 且断流），反复轮询 view() 与 tick() 不得污染基差
    clock += 8_000;
    eBook = makeBook(clock - 8_000, 180.00, 180.04, 10, 10, clock - 8_050);
    entAliveAt = null;
    lBook = makeBook(clock, 182.00, 182.04, 10, 10);
    bQuote = { bid: 182.01, ask: 182.03, bidQty: 5, askQty: 5, at: clock };
    bAliveAt = clock;
    maker.tick(clock);
    const afterStaleView = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(afterStaleView.basisEbBps, baseEb, 'view() 不得把超期 Entropy 盘口写入 basisEbBps');
    const volBeforeBinStale = afterStaleView.adaptive.inputs!.binanceVolBps;
    assert.ok(volBeforeBinStale > 0.5, `断流前应有非零波动率，实得 ${volBeforeBinStale}`);

    // 模拟 Binance 过期断流（距离上次推送 959_800 超过 maxQuoteAgeSec=5s 且 bAliveAt = null），反复 tick() 不得衰减自适应波动率
    clock += 6_000;
    eBook = makeBook(clock, 182.00, 182.04, 10, 10, clock - 50);
    entAliveAt = clock;
    lBook = makeBook(clock, 182.00, 182.04, 10, 10);
    bQuote = { bid: 182.01, ask: 182.03, bidQty: 5, askQty: 5, at: clock - 6_000 };
    bAliveAt = null;
    for (let i = 0; i < 6; i++) {
      clock += 1_000;
      eBook = makeBook(clock, 182.00, 182.04, 10, 10, clock - 50);
      entAliveAt = clock;
      lBook = makeBook(clock, 182.00, 182.04, 10, 10);
      maker.tick(clock);
    }
    const afterBinStale = maker.view({ touch: false }).candidates.find(c => c.pairKey === PAIR)!;
    assert.equal(afterBinStale.adaptive.inputs!.binanceVolBps, volBeforeBinStale, 'Binance 断流期间不得把自适应波动率衰减归零');
    maker.close();
  } finally {
    store.close();
  }
}));

test('软/硬双阶段 maxHoldSec：1x 浮亏不硬砍留给让利 ALO，1x 浮盈止盈，2x 硬上限严格强平', () => {
  for (const outcome of ['recover_profit', 'hard_timeout'] as const) {
    let clock = 1_100_000;
    const trades: MakerTradeRecord[] = [];
    const sim = createMakerPaperSimulator({ now: () => clock, onTradeClosed: t => trades.push({ ...t }) });
    sim.updateConfig({
      on: true,
      paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
      pairs: {
        [PAIR]: {
          ...DEFAULT_MAKER_PAIR,
          enabled: true,
          minEdgeBps: 0.5,
          exitEdgeBps: 0.5,
          maxHoldSec: 60,
          stopLossBps: 30,
          minQuoteLifeMs: 500,
          toxicMoveBps: 100,
        },
      },
    });

    // 1. 开多仓并结算（entryE = 182.00, entryL = 182.06）
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.06, askL: 182.10, microB: 182.05 }), clock);
    const buyOrd = sim.activeOrders().find(o => o.side === 'buy')!;
    assert.ok(buyOrd);
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.06, askL: 182.10, microB: 182.05 }), clock);
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: buyOrd.quotePrice - 0.05, askE: buyOrd.quotePrice - 0.01, bidL: 182.06, askL: 182.10, microB: 182.05 }), clock);
    clock += 250;
    sim.tickTimers(clock, () => makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.06, askL: 182.10, microB: 182.05 }));
    const pos = sim.activePositions()[0]!;
    assert.equal(pos.hedgePending, false);
    const openedAt = pos.openedAt;

    // 2. 推进至 1.1x maxHoldSec (66s)，当前双边吃盘小幅浮亏（bidE=181.94, askL=182.10 => 亏约 5 bps，未触 30 bps stop_loss）
    // 软超时不得硬砍双边吃盘，不得累加 closeRetries，且应继续挂出让利 ALO 减仓卖单
    clock = openedAt + 66_000;
    const losingSoftCtx = makeCtx(clock, { bidE: 181.94, askE: 182.04, bidL: 182.05, askL: 182.10, microB: 182.00 });
    sim.stepPair(losingSoftCtx, clock);
    assert.equal(trades.length, 0, '软超时小幅浮亏不得提前双边吃盘硬砍');
    assert.equal(sim.activePositions().length, 1);
    assert.equal(sim.activePositions()[0]!.closeRetries, 0, '软超时跳过强平不得耗尽 L084 closeRetries');
    const closeOrd = sim.activeOrders().find(o => o.role === 'close' && o.side === 'sell');
    assert.ok(closeOrd, '软超时阶段应持续挂出让利减仓卖单');
    // 推进 100ms 令减仓卖单确认落盘进入 resting（srcE >= placeEffectiveAt）
    clock += 100;
    sim.stepPair(makeCtx(clock, { bidE: 181.94, askE: 182.04, bidL: 182.05, askL: 182.10, microB: 182.00 }), clock);
    assert.equal(closeOrd.status, 'resting');

    if (outcome === 'recover_profit') {
      // 3a. 推进至 1.3x maxHoldSec (78s)，Entropy 盘口仍在减仓卖单价下方（不触发 ALO 扫穿），但 Lighter 卖盘大幅回落使双边吃盘净浮盈：先撤在途减仓单，撤清后以盈利 max_hold 落袋
      clock = openedAt + 78_000;
      const bidE = Number((closeOrd.quotePrice - 0.08).toFixed(2));
      const askE = Number((closeOrd.quotePrice - 0.02).toFixed(2));
      const askL = Number((bidE - 0.04).toFixed(2));
      const bidL = Number((askL - 0.04).toFixed(2));
      const profitCtx = makeCtx(clock, { bidE, askE, bidL, askL, microB: (bidE + askE) / 2 });
      sim.stepPair(profitCtx, clock);
      assert.equal(closeOrd.status, 'pending_cancel');
      assert.equal(trades.length, 0);
      clock += 500;
      sim.stepPair(makeCtx(clock, { bidE, askE, bidL, askL, microB: (bidE + askE) / 2 }), clock);
      assert.equal(trades.length, 1);
      assert.equal(trades[0]!.reason, 'max_hold');
      assert.ok(trades[0]!.grossUsd >= 0 && trades[0]!.netUsd >= 0, '软超时提前落袋必须为盈利/保本');
    } else {
      // 3b. 持续浮亏推进至 2x maxHoldSec (120s) 硬上限：先撤在途减仓单，500ms 撤清后无条件触发 max_hold 强平
      clock = openedAt + 120_500;
      sim.stepPair(makeCtx(clock, { bidE: 181.94, askE: 182.04, bidL: 182.05, askL: 182.10, microB: 182.00 }), clock);
      assert.equal(closeOrd.status, 'pending_cancel');
      clock += 500;
      sim.stepPair(makeCtx(clock, { bidE: 181.94, askE: 182.04, bidL: 182.05, askL: 182.10, microB: 182.00 }), clock);
      assert.equal(trades.length, 1);
      assert.equal(trades[0]!.reason, 'max_hold');
      assert.equal(sim.activePositions().length, 0);
    }
  }
});

test('同 entropySymbol 跨场所开仓互斥：同批择优、滞回防互踢、撤清前禁并发与持仓硬锁', () => {
  const PAIR_L = 'lighter:NVDA|entropy:NVDA';
  const PAIR_R = 'rh:NVDA|entropy:NVDA';
  let clock = 1_200_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    limits: { maxOpen: 2 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: {
      [PAIR_L]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 1.0, minQuoteLifeMs: 800, requoteDriftBps: 30, toxicMoveBps: 100 },
      [PAIR_R]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 1.0, minQuoteLifeMs: 800, requoteDriftBps: 30, toxicMoveBps: 100 },
    },
  });

  const makePairCtx = (pairKey: string, hedgeVenue: 'lighter' | 'rh', bidL: number, askL: number, bidE = 182.00, askE = 182.10, microB = 182.05): MakerPairMarketContext => ({
    ...makeCtx(clock, { bidE, askE, bidL, askL, microB }),
    pairKey,
    hedgeVenue,
    lighterSpec: { ...LIGHTER_SPEC, venue: hedgeVenue },
  });

  // 1. 同批推进（中间故意穿插无关标的，验证严格弱序分组排序）：RH 买盘更高（182.22 vs Lighter 182.14，边际高出 ~4.4 bps），应仅由 RH 挂出开仓单，Lighter 不并发挂单
  const PAIR_OTHER = 'lighter:AAPL|entropy:AAPL';
  const rhBetter = () => [
    makePairCtx(PAIR_L, 'lighter', 182.14, 182.18),
    { ...makePairCtx(PAIR_OTHER, 'lighter', 220.00, 220.05, 219.95, 220.05, 220.00), entropySymbol: 'AAPL', lighterSymbol: 'AAPL' },
    makePairCtx(PAIR_R, 'rh', 182.22, 182.26),
  ];
  sim.stepPairs(rhBetter(), clock);
  assert.ok(sim.activeOrders().length > 0 && sim.activeOrders().every(o => o.pairKey === PAIR_R), '首拍同标的只允许边际更优的 RH 挂开仓单');
  assert.equal(sim.openOwnerForSymbol('NVDA')?.pairKey, PAIR_R);

  // 2. 留存不足 5s（仅过 2s），即便 Lighter 反超 3 bps 也不得互踢
  clock += 2_000;
  const lighterMuchBetter = () => [
    makePairCtx(PAIR_L, 'lighter', 182.30, 182.34),
    makePairCtx(PAIR_R, 'rh', 182.14, 182.18),
  ];
  sim.stepPairs(lighterMuchBetter(), clock);
  assert.ok(sim.activeOrders().every(o => o.pairKey === PAIR_R && o.status === 'resting'), '未满 5s 驻留期不得踢掉原开仓配对');

  // 3. 满 5s 驻留期但 Lighter 仅微弱领先 0.3 bps（< 1.0 bps 滞回门槛），仍不得互踢
  clock += 4_000;
  const lighterSlightlyBetter = () => [
    makePairCtx(PAIR_L, 'lighter', 182.15, 182.19),
    makePairCtx(PAIR_R, 'rh', 182.145, 182.185),
  ];
  sim.stepPairs(lighterSlightlyBetter(), clock);
  assert.ok(sim.activeOrders().every(o => o.pairKey === PAIR_R && o.status === 'resting'), '边际领先不足 1 bps 不得互踢');

  // 4. 满 5s 且 Lighter 边际领先 >= 1.0 bps：向 RH 发撤单，但在 500ms 撤单在途期间 Lighter 仍严禁并发下单！
  clock += 500;
  sim.stepPairs(lighterMuchBetter(), clock);
  assert.ok(sim.activeOrders().every(o => o.pairKey === PAIR_R && o.status === 'pending_cancel'), '切权须先撤旧配对挂单且撤清前禁止新配对并发下单');

  // 5. 500ms 撤单落地后，Lighter 正式接管开仓权
  clock += 500;
  sim.stepPairs(lighterMuchBetter(), clock);
  assert.ok(sim.activeOrders().length > 0 && sim.activeOrders().every(o => o.pairKey === PAIR_L), '旧单撤清后 Lighter 应接管开仓权');
  assert.equal(sim.openOwnerForSymbol('NVDA')?.pairKey, PAIR_L);

  // 6. Lighter 买单先落盘进入 resting，再被打穿成交建仓：同标的进入持仓硬锁，RH 无论边际多高均不得挂开仓单
  const lBuy = sim.activeOrders().find(o => o.pairKey === PAIR_L && o.side === 'buy')!;
  assert.ok(lBuy);
  clock += 100;
  sim.stepPairs(lighterMuchBetter(), clock);
  assert.equal(lBuy.status, 'resting');
  clock += 100;
  sim.stepPairs([
    makePairCtx(PAIR_L, 'lighter', 182.30, 182.34, lBuy.quotePrice - 0.05, lBuy.quotePrice - 0.01),
    makePairCtx(PAIR_R, 'rh', 182.50, 182.54, lBuy.quotePrice - 0.05, lBuy.quotePrice - 0.01),
  ], clock);
  assert.equal(sim.activePositions().length, 1);
  assert.equal(sim.activePositions()[0]!.pairKey, PAIR_L);
  assert.equal(sim.activeOrders().filter(o => o.pairKey === PAIR_R && o.role === 'open').length, 0, '同标的持仓期间另一配对严禁开仓');
  assert.deepEqual(sim.openOwnerForSymbol('NVDA'), { kind: 'position', pairKey: PAIR_L });
});

test('对冲腿边际失效即时撤单绕过 minQuoteLifeMs 与平仓 1.5x 防抖，并保留下单预期对冲价与挂单期漂移诊断', () => {
  let clock = 2_000_000;
  const recordedOrders: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({
    now: () => clock,
    onOrderUpdate: ord => { recordedOrders.push({ ...ord }); },
  });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 200, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR,
        enabled: true,
        minEdgeBps: 3.0,
        exitEdgeBps: 0.5,
        minQuoteLifeMs: 4_000, // 故意拉长至 4s 验证即时撤单不受其节流
        requoteDriftBps: 30,
        toxicMoveBps: 100,
        toxicCooldownMs: 2_000,
      },
    },
  });

  // 1. 开仓：Lighter 买一 182.12，Entropy 买一 182.00 / 卖一 182.10 => 挂买单（预期对冲价 182.12），推进 100ms 让 srcE 跨过 placeEffectiveAt 转为 resting
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.12, askL: 182.16, microB: 182.05 }), clock);
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.12, askL: 182.16, microB: 182.05 }), clock);
  const openBuy = sim.activeOrders().find(o => o.side === 'buy' && o.role === 'open')!;
  assert.ok(openBuy, '应成功挂出开仓买单');
  assert.equal(openBuy.status, 'resting');
  const origQuoteHedgePx = openBuy.hedgeExpectedPx;
  assert.ok(origQuoteHedgePx !== null && Math.abs(origQuoteHedgePx - 182.12) < 1e-9, `origQuoteHedgePx=${origQuoteHedgePx}`);

  // 2. 仅过 100ms（远小于 4000ms minQuoteLifeMs），Binance 纹丝不动，但 Lighter 买一暴跌至 181.98 击穿开仓边际底线 => 必须立刻 pending_cancel！
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 181.98, askL: 182.02, microB: 182.05 }), clock);
  const afterDrift = sim.activeOrders().find(o => o.id === openBuy.id)!;
  assert.equal(afterDrift.status, 'pending_cancel', '对冲腿漂移击穿开仓边际须绕过 minQuoteLifeMs 即时撤单');
  assert.match(afterDrift.cancelReason ?? '', /对冲腿漂移致开仓实时边际/);

  // 3. 在途撤单仅剩 100ms 时若盘口打穿，验证 filled_during_cancel 保留原 order.hedgeExpectedPx 且 note 写入挂单期漂移，对冲滑点按成交瞬间预期计算
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: openBuy.quotePrice - 0.05, askE: openBuy.quotePrice - 0.01, bidL: 182.02, askL: 182.06, microB: 182.05 }), clock);
  const filledRec = [...recordedOrders].reverse().find(o => o.id === openBuy.id && o.status === 'filled_during_cancel');
  assert.ok(filledRec, '在途撤单被打穿应记录 filled_during_cancel');
  assert.equal(filledRec.hedgeExpectedPx, origQuoteHedgePx, '严禁覆写下单时刻的 order.hedgeExpectedPx');
  assert.match(filledRec.note, /成交预期对冲 182\.02.*挂单期漂移 -5\.49 bps/, 'order.note 应记录挂单驻留期对冲漂移');

  // 4. 推进 250ms 完成开仓对冲落账（按 182.02 对冲），使 hedgeSlipBps 仍为 0 bps
  clock += 250;
  const ctxHedge = makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.02, askL: 182.06, microB: 182.05 });
  sim.tickTimers(clock, () => ctxHedge);
  sim.stepPair(ctxHedge, clock);
  const hedgedRec = [...recordedOrders].reverse().find(o => o.id === openBuy.id && o.hedgePrice !== null);
  assert.ok(hedgedRec);
  assert.ok(hedgedRec.hedgeSlipBps !== null && Math.abs(hedgedRec.hedgeSlipBps) < 1e-9, 'hedgeSlipBps 仍准确衡量成交瞬间至对冲执行的滑点');

  // 5. 持仓后挂出平仓卖单，先推进 100ms 使其进入 resting；再过 100ms（仍远小于 4000ms），Lighter 卖一逆向上涨击穿成本锚保本底线 => 平仓单也必须即时撤单，且撤成后 0ms 冷却立即重挂！
  const closeSell = sim.activeOrders().find(o => o.side === 'sell' && o.role === 'close')!;
  assert.ok(closeSell, '开仓对冲完成后应挂出平仓卖单');
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.02, askL: 182.06, microB: 182.05 }), clock);
  assert.equal(sim.activeOrders().find(o => o.id === closeSell.id)?.status, 'resting');
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.18, askL: 182.22, microB: 182.05 }), clock);
  const closeDrifted = sim.activeOrders().find(o => o.id === closeSell.id)!;
  assert.equal(closeDrifted.status, 'pending_cancel', '平仓单对冲腿边际失效须绕过 minQuoteLifeMs 与 1.5x 防抖即时撤单');
  assert.match(closeDrifted.cancelReason ?? '', /对冲腿漂移致平仓实时净利/);

  // 6. 撤单按 Entropy src 时间轴落地（保持 bidE 低于原卖单价避免撤单在途被扫穿成交），平仓 0ms 冷却应立即可挂出新平仓卖单
  clock += 300;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.30, bidL: 182.18, askL: 182.22, microB: 182.20 }), clock);
  const newClose = sim.activeOrders().find(o => o.side === 'sell' && o.role === 'close');
  assert.ok(newClose && newClose.id !== closeSell.id, '平仓撤单 0ms 冷却后应立即重挂');
});

test('同标的自适应开仓择优防倒挂：窄点差 Lighter 胜出宽点差 RH，满 5s 切权且撤清前零并发', () => {
  const PAIR_L = 'lighter:NVDA|entropy:NVDA';
  const PAIR_R = 'rh:NVDA|entropy:NVDA';
  let clock = 2_500_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    limits: { maxOpen: 2 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: {
      [PAIR_L]: { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, toxicMoveBps: 100 },
      [PAIR_R]: { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, toxicMoveBps: 100 },
    },
  });

  const makePairCtx = (pairKey: string, hedgeVenue: 'lighter' | 'rh', bidL: number, askL: number): MakerPairMarketContext => ({
    ...makeCtx(clock, { bidE: 182.00, askE: 182.03, bidL, askL, microB: 182.015 }),
    pairKey,
    hedgeVenue,
    lighterSpec: { ...LIGHTER_SPEC, venue: hedgeVenue },
  });

  // 1. 预热 6 拍：Lighter 窄点差（182.005/182.025，约 1.10 bps），RH 同中价但宽点差（181.985/182.045，约 3.30 bps）
  // 故意把 RH 排在数组前面，验证自适应启用后不会因 RH minEdgeBps 更高/挂更远而反压 Lighter
  for (let i = 0; i < 6; i++) {
    clock += 1_000;
    const ctxR = makePairCtx(PAIR_R, 'rh', 181.985, 182.045);
    const ctxL = makePairCtx(PAIR_L, 'lighter', 182.005, 182.025);
    sim.stepPairs([ctxR, ctxL], clock);
  }
  const adapL = sim.adaptiveOf(PAIR_L, clock);
  const adapR = sim.adaptiveOf(PAIR_R, clock);
  assert.ok(adapL.ready && adapR.ready, '双配对自适应均应完成预热');
  assert.ok(adapR.effective.minEdgeBps > adapL.effective.minEdgeBps, `宽点差 RH minEdgeBps(${adapR.effective.minEdgeBps}) 应高于 Lighter(${adapL.effective.minEdgeBps})`);
  assert.ok(sim.activeOrders().length > 0 && sim.activeOrders().every(o => o.pairKey === PAIR_L), '即使 RH 排在前面且 minEdgeBps 更高，开仓权仍须归窄点差 Lighter');
  assert.equal(sim.openOwnerForSymbol('NVDA')?.pairKey, PAIR_L);

  // 2. 反转盘口质量：RH 变为极窄点差且买盘更优，Lighter 变为宽点差；持续推进满 6s（超 5s 驻留与 5s 自适应刷新）触发礼貌让权
  let sawPendingCancel = false;
  for (let i = 0; i < 8; i++) {
    clock += 1_000;
    const ctxR = makePairCtx(PAIR_R, 'rh', 182.03, 182.04);
    const ctxL = makePairCtx(PAIR_L, 'lighter', 181.97, 182.05);
    sim.stepPairs([ctxL, ctxR], clock);
    const active = sim.activeOrders();
    const openOwners = new Set(active.filter(o => o.role === 'open').map(o => o.pairKey));
    assert.ok(openOwners.size <= 1, '同标的任意时刻严禁双场所并发存在开仓挂单');
    if (active.some(o => o.pairKey === PAIR_L && o.status === 'pending_cancel')) sawPendingCancel = true;
  }
  assert.ok(sawPendingCancel || sim.openOwnerForSymbol('NVDA')?.pairKey === PAIR_R);
  // 再推进 600ms 确保任何在途撤单落地且 RH 正式接管
  clock += 600;
  sim.stepPairs([
    makePairCtx(PAIR_L, 'lighter', 181.97, 182.05),
    makePairCtx(PAIR_R, 'rh', 182.03, 182.04),
  ], clock);
  assert.equal(sim.openOwnerForSymbol('NVDA')?.pairKey, PAIR_R, 'Lighter 劣化且满驻留期撤清后，RH 应顺利接管开仓权');
});

test('平仓守成期对冲腿小幅漂移触发正收益保护撤单并 0ms 冷却立即重挂', () => {
  let clock = 2_800_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 200, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR,
        enabled: true,
        minEdgeBps: 3.0,
        exitEdgeBps: 2.5,
        safetySkewBps: 0.5,
        maxHoldSec: 120,
        minQuoteLifeMs: 4_000,
        requoteDriftBps: 30,
        toxicMoveBps: 100,
        toxicCooldownMs: 2_000,
      },
    },
  });

  // 1. 开多仓并完成对冲（entryE = 182.00, entryL = 182.08，买盘开仓锁定约 +4.4 bps）
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.08, askL: 182.12, microB: 182.04 }), clock);
  const openBuy = sim.activeOrders().find(o => o.side === 'buy' && o.role === 'open')!;
  assert.ok(openBuy);
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.08, askL: 182.12, microB: 182.04 }), clock);
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: openBuy.quotePrice - 0.05, askE: openBuy.quotePrice - 0.01, bidL: 182.08, askL: 182.12, microB: 182.04 }), clock);
  clock += 250;
  const postHedgeCtx = makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.08, askL: 182.12, microB: 182.04 });
  sim.tickTimers(clock, () => postHedgeCtx);
  sim.stepPair(postHedgeCtx, clock);

  const pos = sim.activePositions()[0]!;
  assert.ok(pos && !pos.hedgePending);
  const closeSell = sim.activeOrders().find(o => o.side === 'sell' && o.role === 'close')!;
  assert.ok(closeSell, '开仓对冲后应立即挂出高目标止盈平仓卖单');
  clock += 100;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.08, askL: 182.12, microB: 182.04 }), clock);
  assert.equal(sim.activeOrders().find(o => o.id === closeSell.id)?.status, 'resting');

  // 2. 仍在守成平台期（holdRatio < 0.25）且仅过 100ms（<< 4000ms minQuoteLifeMs）：
  // Lighter 卖一向上漂移 +0.03（约 1.65 bps），使当前挂单实时净利从 ~+2.5 bps 降至 ~+0.85 bps（仍为正，未跌破 0 保本，但已击穿 closeFloorBps=1.5 - buffer=0.25 = 1.25 bps）
  clock += 100;
  const driftedAskL = Number((182.12 + 0.03).toFixed(2));
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: driftedAskL - 0.04, askL: driftedAskL, microB: 182.04 }), clock);
  const afterDrift = sim.activeOrders().find(o => o.id === closeSell.id)!;
  assert.equal(afterDrift.status, 'pending_cancel', '守成期实时净利虽仍为正，但跌破正收益护栏须绕过 minQuoteLifeMs 即时撤单');
  assert.match(afterDrift.cancelReason ?? '', /对冲腿漂移致平仓实时净利/);

  // 3. 200ms 撤单落地后（保持 askE 不越过原卖挂价避免撤单在途被扫穿成交），平仓 0ms 冷却立即以更高卖价重挂守住利润
  clock += 250;
  sim.stepPair(makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: driftedAskL - 0.04, askL: driftedAskL, microB: 182.04 }), clock);
  const reQuoted = sim.activeOrders().find(o => o.side === 'sell' && o.role === 'close');
  assert.ok(reQuoted && reQuoted.id !== closeSell.id, '撤清后平仓单应 0ms 冷却立即重挂');
  assert.ok(reQuoted.quotePrice > closeSell.quotePrice, `重挂卖价 (${reQuoted.quotePrice}) 须高于原卖价 (${closeSell.quotePrice}) 以守住盈利`);
});

test('HyperliquidStream trades 订阅/退订（无 fast）、A/B 方向映射、tid 跨重连去重、排序与不污染 medianLagMs', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let clock = 1_700_000_500_000;
  const sent: Record<string, unknown>[] = [];
  const sockets: SocketLike[] = [];
  const received: { id: number; trades: readonly MarketTrade[] }[] = [];

  const stream = new HyperliquidStream({
    venue: 'entropy',
    now: () => clock,
    fastDepth: true,
    connect: () => {
      const sock: SocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: data => { sent.push(JSON.parse(data) as Record<string, unknown>); },
        close: () => { sock.readyState = 3; },
      };
      sockets.push(sock);
      return sock;
    },
    onTrades: (id, trades) => { received.push({ id, trades }); },
  });

  stream.setMarkets(new Map([[2, 'io:NVDA']]));
  stream.setDepthMarkets(new Map([[2, 'io:NVDA']]));
  stream.setTradeMarkets(new Map([[2, 'io:NVDA']]));
  stream.start();
  sockets[0]!.onopen?.({});

  const subs = sent.filter(m => m.method === 'subscribe').map(m => m.subscription as Record<string, unknown>);
  const tradeSub = subs.find(s => s.type === 'trades' && s.coin === 'io:NVDA');
  const bookSub = subs.find(s => s.type === 'l2Book' && s.coin === 'io:NVDA');
  assert.ok(tradeSub, '应发出 trades 订阅');
  assert.equal('fast' in tradeSub!, false, 'trades 订阅不得带 fast 字段');
  assert.equal(bookSub?.fast, true, 'l2Book 订阅仍保留 fast: true');

  // 推送乱序且含旧时间历史成交（比 clock 早 10 分钟），须排序且不污染 medianLagMs
  sockets[0]!.onmessage?.({
    data: JSON.stringify({
      channel: 'trades',
      data: [
        { coin: 'io:NVDA', side: 'B', px: '182.10', sz: '0.5', time: clock - 600_000, tid: 102 },
        { coin: 'io:NVDA', side: 'A', px: '182.00', sz: '1.2', time: clock - 600_000, tid: 101 },
        { coin: 'io:OTHER', side: 'A', px: '10.00', sz: '5', time: clock, tid: 999 },
      ],
    }),
  });
  assert.equal(received.length, 1);
  assert.equal(received[0]!.id, 2);
  assert.deepEqual(
    received[0]!.trades.map(t => ({ side: t.takerSide, px: t.price, sz: t.size, tid: t.tid })),
    [
      { side: 'sell', px: 182.00, sz: 1.2, tid: 101 },
      { side: 'buy', px: 182.10, sz: 0.5, tid: 102 },
    ],
  );
  assert.equal(stream.medianLagMs(), null, '历史 trades.time 不得污染 medianLagMs');

  // 同一实例真实断线重连：onclose -> 定时重连建新 socket -> onopen 重新订阅 trades（无 fast）-> 重推 tid=101,102 与新 tid=103，只派发 tid=103
  sent.length = 0;
  sockets[0]!.onclose?.({});
  clock += 1_500;
  t.mock.timers.tick(1_500);
  assert.equal(sockets.length, 2, '断线后应自动触发重连并建立第 2 条连接');
  sockets[1]!.onopen?.({});
  const resubTrades = sent.find(m => m.method === 'subscribe' && (m.subscription as Record<string, unknown>)?.type === 'trades');
  assert.ok(resubTrades, '重连后应自动重订 trades 频道');
  assert.equal('fast' in (resubTrades!.subscription as Record<string, unknown>), false);

  sockets[1]!.onmessage?.({
    data: JSON.stringify({
      channel: 'trades',
      data: [
        { coin: 'io:NVDA', side: 'A', px: '182.00', sz: '1.2', time: clock - 1_000, tid: 101 },
        { coin: 'io:NVDA', side: 'B', px: '182.10', sz: '0.5', time: clock - 900, tid: 102 },
        { coin: 'io:NVDA', side: 'A', px: '182.05', sz: '0.7', time: clock, tid: 103 },
      ],
    }),
  });
  assert.equal(received.length, 2);
  assert.deepEqual(received[1]!.trades.map(tr => tr.tid), [103], '跨重连应保留 seenTids 去重仅放行新 tid=103');

  // 退订清理 seenTids 后再重订，旧 tid=103 可重新接收
  stream.setTradeMarkets(new Map());
  assert.ok(sent.some(m => m.method === 'unsubscribe' && (m.subscription as Record<string, unknown>)?.type === 'trades'));
  stream.setTradeMarkets(new Map([[2, 'io:NVDA']]));
  sockets[1]!.onmessage?.({
    data: JSON.stringify({ channel: 'trades', data: [{ coin: 'io:NVDA', side: 'A', px: '182.05', sz: '0.7', time: clock, tid: 103 }] }),
  });
  assert.equal(received.length, 3);
  assert.deepEqual(received[2]!.trades.map(tr => tr.tid), [103]);
  stream.close();
});

test('strict 逐笔成交门禁与 L208 零头收敛：历史/同块成交不击穿、反方向不成交、穿盘仍受真实量上限约束', () => {
  let clock = 600_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, minQuoteOffsetBps: 0.5, safetySkewBps: 0 },
    },
  });
  // ENT_SPEC minBase=0.1, minQuote=10, LIGHTER_SPEC sizeDecimals=1, minBase=0.1, minQuote=10 -> sharedDec=1, minExecQty=0.1, order.qty=1.6
  const ctx0 = makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 2, askSzE: 5, bidL: 181.968, askL: 182.55, microB: 181.95, srcE: 600_000 });
  sim.stepPair(ctx0, clock);
  const ord = sim.activeOrders()[0]!;
  assert.equal(ord.status, 'resting');
  assert.equal(ord.quotePrice, 181.95);
  assert.equal(ord.qty, 1.6);
  assert.equal(ord.queueAheadSz, 2);

  clock = 600_100;
  // 1) 同块历史成交（time === restingExchangeMs=600_000）+ 反方向主动买单（takerSide='buy'）均不得消耗队列或成交
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.80, size: 10, time: 600_000, tid: 1, receivedAt: clock },
    { coin: 'io:NVDA', takerSide: 'buy', price: 181.80, size: 10, time: 600_050, tid: 2, receivedAt: clock },
  ], () => ctx0, clock);
  assert.equal(sim.activeOrders()[0]?.queueRemainingSz, 2);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0);
  assert.equal(sim.activePositions().length, 0);

  // 2) 严格穿盘小单（size=0.05 < minExecQty=0.1）：清空队列但暂存碎单桶不成交（绝不凭空放大成 1.6）
  clock = 600_200;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.80, size: 0.05, time: 600_150, tid: 3, receivedAt: clock },
  ], () => ctx0, clock);
  assert.equal(sim.activeOrders()[0]?.queueRemainingSz, 0);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0);
  assert.equal(sim.activePositions().length, 0);

  // 3) 再来 0.08（桶累计 0.13 >= 0.1）-> 按共享步长 0.1 向下取整部分成交 0.1，余 1.5 继续挂单
  clock = 600_250;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.95, size: 0.08, time: 600_220, tid: 4, receivedAt: clock },
  ], () => ctx0, clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0.1);
  assert.equal(sim.activePositions()[0]?.qty, 0.1);

  // 4) 验证零头收敛不变式：当前 remaining=1.5, minExecQty=0.1, 桶余 0.03；
  // 再来 1.42（桶=1.45）-> 若成交 1.4 剩 0.1（>= 0.1 合法），实际成交 1.4，累计 1.5，余 0.1！
  clock = 600_300;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.95, size: 1.42, time: 600_280, tid: 5, receivedAt: clock },
  ], () => ctx0, clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 1.5);
  assert.equal(sim.activePositions()[0]?.qty, 1.5);

  // 5) 最后来 0.05（桶 0.05 + 0.05 = 0.10 >= remaining 0.1）-> 全额收尾
  clock = 600_350;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.95, size: 0.05, time: 600_330, tid: 6, receivedAt: clock },
  ], () => ctx0, clock);
  assert.equal(sim.activeOrders().length, 0);
  assert.equal(sim.activePositions()[0]?.qty, 1.6);
  assert.equal(sim.runtime().funnel.filledNormal, 1);
});

test('strict 开仓多次部分成交：分批 Lighter VWAP 对冲加权均价、残余撤清转平仓与在途撤单穿单判定（L203）', () => {
  let clock = 700_000;
  const orderUpdates: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onOrderUpdate: o => orderUpdates.push(o) });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 500, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, exitEdgeBps: -2.0,
        minQuoteOffsetBps: 0.5, safetySkewBps: 0, minQuoteLifeMs: 500, toxicMoveBps: 50,
      },
    },
  });

  const ctxBase = () => makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 0.1, askSzE: 5, bidL: 181.968, askL: 182.55, szL: 5, microB: 181.95, srcE: clock });
  sim.stepPair(ctxBase(), clock);
  const ord = sim.activeOrders()[0]!;
  assert.equal(ord.quotePrice, 181.95);
  assert.equal(ord.queueAheadSz, 0.1);
  assert.equal(ord.qty, 1.6);

  // 第 1 批正常部分成交：t=700_100，清掉 0.1 队列 + 成交 0.4
  clock = 700_100;
  sim.onEntropyTrades('NVDA', [{
    coin: 'io:NVDA', takerSide: 'sell', price: ord.quotePrice, size: 0.5, time: 700_050, tid: 201, receivedAt: clock,
  }], ctxBase, clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0.4);
  assert.equal(sim.activePositions()[0]?.qty, 0.4);
  assert.equal(sim.activePositions()[0]?.hedgePending, true);

  // t=700_670 第 1 批 0.4 对冲按 Lighter bid=182.10 结清
  clock = 700_670;
  const ctxHedge1 = makeCtx(clock, { bidE: 181.95, askE: 182.05, bidL: 182.10, askL: 182.20, szL: 5, microB: 181.95, srcE: clock });
  sim.tickTimers(clock, () => ctxHedge1);
  assert.equal(sim.activePositions()[0]?.hedgePending, false);
  assert.equal(sim.activePositions()[0]?.hedgedQty, 0.4);
  assert.ok(Math.abs(sim.activePositions()[0]!.entryPriceL - 182.10) < 1e-6);
  // 原开仓单仍在盘口挂余量 1.2，不提前挂减仓单
  sim.stepPair(ctxHedge1, clock);
  assert.equal(sim.activeOrders().length, 1);
  assert.equal(sim.activeOrders()[0]?.id, ord.id);

  // t=700_800 停用总开关触发撤单（cancelEffectiveAt = 701_300）
  clock = 700_800;
  sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
  assert.equal(sim.activeOrders()[0]?.status, 'pending_cancel');

  // t=701_000 撤单在途期间收到 0.6 成交（time=700_950 <= cancelExchangeMs=701_300）-> 记入在途穿单
  // 同时验证晚于 cancelExchangeMs=701_300 的成交（time=701_350）被截断不计入！
  clock = 701_000;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: ord.quotePrice, size: 0.6, time: 700_950, tid: 202, receivedAt: clock },
    { coin: 'io:NVDA', takerSide: 'sell', price: ord.quotePrice, size: 0.6, time: 701_350, tid: 203, receivedAt: clock },
  ], ctxBase, clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 1.0);
  assert.equal(sim.activePositions()[0]?.qty, 1.0);

  // t=701_300 撤单到期，余量 0.6 撤回；因在途有穿单 -> 状态判 filled_during_cancel
  clock = 701_300;
  sim.tickTimers(clock, ctxBase);
  assert.equal(sim.activeOrders().length, 0);
  const doneRec = orderUpdates.filter(u => u.id === ord.id).at(-1);
  assert.equal(doneRec?.status, 'filled_during_cancel');
  assert.match(doneRec?.note ?? '', /部分成交 1\/1\.6/);
  assert.equal(sim.runtime().funnel.filledDuringCancel, 1);

  // t=701_570 第 2 批 0.6 对冲按 Lighter bid=182.20 结清 -> 加权均价 (0.4*182.10 + 0.6*182.20)/1.0 = 182.16
  clock = 701_570;
  const ctxHedge2 = makeCtx(clock, { bidE: 181.95, askE: 182.05, bidL: 182.20, askL: 182.30, szL: 5, microB: 182.02, srcE: clock });
  sim.tickTimers(clock, () => ctxHedge2);
  const pos = sim.activePositions()[0]!;
  assert.equal(pos.qty, 1.0);
  assert.equal(pos.hedgedQty, 1.0);
  assert.equal(pos.hedgePending, false);
  assert.ok(Math.abs(pos.entryPriceL - 182.16) < 1e-6, `加权对冲均价应为 182.16，实得 ${pos.entryPriceL}`);
});

test('strict 平仓部分成交：即时分片落账与按比例拆费缩仓，Markout 回填全部分片', () => {
  let clock = 800_000;
  const trades: MakerTradeRecord[] = [];
  const backfills: string[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onTradeClosed: t => trades.push(t) });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: {
        ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, exitEdgeBps: -2.0,
        minQuoteOffsetBps: 0.5, safetySkewBps: 0, minQuoteLifeMs: 500, toxicMoveBps: 50,
      },
    },
  });

  // 1. 开多 1.6 并完成对冲
  const ctxOpen = () => makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 0, bidL: 182.10, askL: 182.16, szL: 10, microB: 182.02, srcE: clock });
  sim.stepPair(ctxOpen(), clock);
  const openOrd = sim.activeOrders()[0]!;
  clock = 800_100;
  sim.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'sell', price: openOrd.quotePrice, size: 1.6, time: 800_050, tid: 301, receivedAt: clock }], ctxOpen, clock);
  clock = 800_700;
  sim.tickTimers(clock, ctxOpen);
  assert.equal(sim.activePositions()[0]?.qty, 1.6);
  assert.equal(sim.activePositions()[0]?.hedgePending, false);
  const entryGrossFeeTotal = sim.activePositions()[0]!.entryGrossFeeUsd;

  // 2. 挂出 1.6 平仓卖单
  sim.stepPair(ctxOpen(), clock);
  const closeOrd = sim.activeOrders().find(o => o.role === 'close' && o.side === 'sell')!;
  assert.ok(closeOrd && closeOrd.qty === 1.6);

  // 3. 第 1 批平仓部分成交 0.6（主动买单吃我卖单）
  clock = 800_800;
  sim.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: closeOrd.quotePrice, size: 0.6, time: 800_750, tid: 302, receivedAt: clock }], ctxOpen, clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0.6);
  // t=801_370 第 1 批对冲结清：即时落账 1 条 0.6 成交记录，持仓缩至 1.0，费用按 0.6/1.6 拆出
  clock = 801_370;
  sim.tickTimers(clock, ctxOpen);
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.qty, 0.6);
  assert.equal(sim.activePositions()[0]?.qty, 1.0);
  assert.equal(sim.activePositions()[0]?.closingPending, false);
  assert.ok(Math.abs(sim.activePositions()[0]!.entryGrossFeeUsd - entryGrossFeeTotal * (1.0 / 1.6)) < 1e-6);

  // 4. 第 2 批平仓余量 1.0 成交并结清 -> 落账第 2 条记录（独立 trade.id），仓位清零
  clock = 801_400;
  sim.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: closeOrd.quotePrice, size: 1.0, time: 801_380, tid: 303, receivedAt: clock }], ctxOpen, clock);
  assert.equal(sim.activeOrders().length, 0);
  clock = 802_000;
  sim.tickTimers(clock, ctxOpen);
  assert.equal(trades.length, 2);
  assert.equal(trades[1]!.qty, 1.0);
  assert.notEqual(trades[0]!.id, trades[1]!.id);
  assert.equal(sim.activePositions().length, 0);

  // 5. +10s Markout 采样能同时回填全部 2 条平仓分片记录
  clock = 810_200;
  sim.tickTimers(clock, ctxOpen, tid => { backfills.push(tid); });
  assert.ok(backfills.includes(trades[0]!.id) && backfills.includes(trades[1]!.id));
});

test('部分已对冲持仓重启恢复只补未对冲差量', () => {
  let clock = 900_000;
  const sim = createMakerPaperSimulator(
    { now: () => clock },
    {
      positions: [{
        id: 'mp-boot-1',
        sessionId: 'mk-boot',
        mode: 'observe',
        pairKey: PAIR,
        symbol: 'NVDA',
        hedgeVenue: 'lighter',
        entropySymbol: 'NVDA',
        side: 'buy',
        qty: 1.0,
        hedgedQty: 0.4,
        notionalUsd: 182,
        openedAt: 899_000,
        entryOrderId: 'mo-boot-1',
        entryPriceE: 182.0,
        entryPriceL: 182.10,
        entryHedgeExpectedPx: 182.10,
        entryHedgeSlipBps: 0,
        entryGrossFeeUsd: 0.02,
        entryRebateUsd: 0,
        entryNetFeeUsd: 0.02,
        entryLighterTakerFeeBps: 0,
        hedgePending: true,
        closingPending: false,
        closeRetries: 0,
        entryMicroB: 182.0,
        entryLighterMid: 182.10,
        markout1sBps: null,
        markout3sBps: null,
        markout10sBps: null,
      }],
    },
  );
  assert.equal(sim.pendingHedgeCount(), 1);
  clock = 900_500;
  const ctx = makeCtx(clock, { bidE: 182.00, askE: 182.10, bidL: 182.20, askL: 182.30, szL: 10, microB: 182.05, srcE: clock });
  sim.tickTimers(clock, () => ctx);
  const pos = sim.activePositions()[0]!;
  assert.equal(pos.hedgePending, false);
  assert.equal(pos.hedgedQty, 1.0);
  // 只补了未对冲的 0.6 @ 182.20：加权均价 = (0.4 * 182.10 + 0.6 * 182.20) / 1.0 = 182.16
  assert.ok(Math.abs(pos.entryPriceL - 182.16) < 1e-6, `重启补差均价应为 182.16，实得 ${pos.entryPriceL}`);
});

test('strict 静默盘口外推上架交易所时间戳防幽灵成交，且撤单到期批次先吃在途成交再完成撤单', () => {
  let clock = 1_000_000;
  const updates: MakerOrderRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onOrderUpdate: o => updates.push(o) });
  sim.updateConfig({
    on: true,
    limits: { maxQuoteAgeSec: 10 },
    paper: { strictness: 'strict', simPlaceLatencyMs: 500, simCancelLatencyMs: 500, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, minQuoteOffsetBps: 0.5, safetySkewBps: 0 },
    },
  });

  // 静默 5 秒的健康盘口：at=995_000, src=994_900，medianLagMs=100
  const quietBook = makeBook(995_000, 181.95, 182.05, 0, 5, 994_900);
  const makeQuietCtx = (nowMs: number): MakerPairMarketContext => ({
    ...makeCtx(nowMs, { bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 5, bidL: 181.968, askL: 182.55, microB: 181.95 }),
    entropyDepth: quietBook,
    entropyStreamAliveAt: nowMs - 20,
    entropyMedianLagMs: 100,
    lighterStreamAliveAt: nowMs - 20,
    binanceStreamAliveAt: nowMs - 20,
  });

  // 1) t=1_000_000 下单（restingAt=1_000_500）
  sim.stepPair(makeQuietCtx(clock), clock);
  const ord = sim.activeOrders()[0]!;
  assert.equal(ord.status, 'pending_place');

  // 2) t=1_001_000（超过 lagWait）走静默盘口回退确认上架：restingExchangeMs 应外推至 ~1_000_400 而非倒退到旧 snap.src=994_900
  clock = 1_001_000;
  sim.stepPair(makeQuietCtx(clock), clock);
  assert.equal(sim.activeOrders()[0]?.status, 'resting');

  // 3) 推送挂单前的历史成交（time=999_000，虽大于 snap.src=994_900，但早于外推的 restingExchangeMs=1_000_400）：严禁幽灵成交
  clock = 1_001_100;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: 181.80, size: 10, time: 999_000, tid: 801, receivedAt: clock },
  ], () => makeQuietCtx(clock), clock);
  assert.equal(sim.activeOrders()[0]?.filledQty, 0, '静默盘口上架前历史成交不得触发幽灵成交');
  assert.equal(sim.activePositions().length, 0);

  // 4) t=1_001_200 发起撤单（cancelEffectiveAt=1_001_700, cancelExchangeMs≈1_001_600）
  clock = 1_001_200;
  sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
  assert.equal(sim.activeOrders()[0]?.status, 'pending_cancel');

  // 5) t=1_001_800（已过 cancelEffectiveAt，WS 滞后到达一笔撤单窗口内的成交 time=1_001_500 与一笔撤单后的成交 time=1_001_650）：
  // 须先吃掉 1_001_500 的 0.5 成交，忽略 1_001_650，再收敛为 filled_during_cancel
  clock = 1_001_800;
  sim.onEntropyTrades('NVDA', [
    { coin: 'io:NVDA', takerSide: 'sell', price: ord.quotePrice, size: 0.5, time: 1_001_500, tid: 802, receivedAt: clock },
    { coin: 'io:NVDA', takerSide: 'sell', price: ord.quotePrice, size: 0.5, time: 1_001_650, tid: 803, receivedAt: clock },
  ], () => makeQuietCtx(clock), clock);
  assert.equal(sim.activeOrders().length, 0);
  const doneRec = updates.filter(u => u.id === ord.id).at(-1);
  assert.equal(doneRec?.status, 'filled_during_cancel');
  assert.equal(sim.activePositions()[0]?.qty, 0.5, '撤单窗口内滞后成交应被计入且窗口外成交被截断');
});

test('strict 平仓分片跨重启写 SQLite 不发生 trade.id 主键覆盖', () => withTempDir('tp-maker-partial-restart-', dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  try {
    let clock = 1_100_000;
    const savedIds: string[] = [];
    const baseCfg = {
      on: true,
      paper: { strictness: 'strict' as const, simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 250, simHedgeLatencyMs: 320 },
      pairs: {
        [PAIR]: {
          ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, exitEdgeBps: -2.0,
          minQuoteOffsetBps: 0.5, safetySkewBps: 0, minQuoteLifeMs: 500, toxicMoveBps: 50,
        },
      },
    };
    const ctxAt = () => makeCtx(clock, { bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 0, bidL: 182.10, askL: 182.16, szL: 10, microB: 182.02, srcE: clock });

    // 1) 进程 1：开多 1.6 -> 平仓首片 0.6 落库
    const sim1 = createMakerPaperSimulator({
      now: () => clock,
      onTradeClosed: tr => { store.upsertMakerTrade(tr); savedIds.push(tr.id); },
    });
    sim1.updateConfig(baseCfg);
    sim1.stepPair(ctxAt(), clock);
    const openOrd = sim1.activeOrders()[0]!;
    clock += 50;
    sim1.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'sell', price: openOrd.quotePrice, size: 1.6, time: clock - 10, tid: 901, receivedAt: clock }], ctxAt, clock);
    clock += 600;
    sim1.tickTimers(clock, ctxAt);
    sim1.stepPair(ctxAt(), clock);
    const closeOrd1 = sim1.activeOrders().find(o => o.role === 'close')!;
    clock += 50;
    sim1.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: closeOrd1.quotePrice, size: 0.6, time: clock - 10, tid: 902, receivedAt: clock }], ctxAt, clock);
    clock += 600;
    sim1.tickTimers(clock, ctxAt);
    assert.equal(sim1.activePositions()[0]?.qty, 1.0);
    assert.equal(savedIds.length, 1);

    // 2) 模拟进程重启（新实例重置内存 tradeSeq）：沿用持久化持仓再分 2 片平完 0.4 + 0.6
    const sim2 = createMakerPaperSimulator(
      { now: () => clock, onTradeClosed: tr => { store.upsertMakerTrade(tr); savedIds.push(tr.id); } },
      { config: sim1.config(), runtime: sim1.runtime(), positions: sim1.activePositions() },
    );
    sim2.stepPair(ctxAt(), clock);
    const closeOrd2 = sim2.activeOrders().find(o => o.role === 'close')!;
    clock += 50;
    sim2.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: closeOrd2.quotePrice, size: 0.4, time: clock - 10, tid: 903, receivedAt: clock }], ctxAt, clock);
    clock += 600;
    sim2.tickTimers(clock, ctxAt);
    clock += 50;
    sim2.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: closeOrd2.quotePrice, size: 0.6, time: clock - 10, tid: 904, receivedAt: clock }], ctxAt, clock);
    clock += 600;
    sim2.tickTimers(clock, ctxAt);

    assert.equal(sim2.activePositions().length, 0);
    assert.equal(new Set(savedIds).size, 3, '跨重启 3 条分片平仓 trade.id 必须全部唯一');
    const rows = store.makerTradesRecent(0, clock + 10_000, PAIR, 10);
    assert.equal(rows.length, 3, 'SQLite maker_trades 应完整保留全部 3 条分片记录而不被主键覆盖');
    const sumQty = rows.reduce((s, r) => s + r.qty, 0);
    assert.ok(Math.abs(sumQty - 1.6) < 1e-6);
  } finally {
    store.close();
  }
}));

test('strict 双向开仓单反侧在途穿单按平仓对冲处理，不污染已有持仓', () => {
  let clock = 1_200_000;
  const trades: MakerTradeRecord[] = [];
  const sim = createMakerPaperSimulator({ now: () => clock, onTradeClosed: tr => trades.push(tr) });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 800, simFillNotifyMs: 200, simHedgeLatencyMs: 200 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0, exitEdgeBps: -5, minQuoteOffsetBps: 0, safetySkewBps: 0, toxicMoveBps: 100 },
    },
  });
  const ctxAt = (bidL = 182.25, askL = 182.35) => makeCtx(clock, { bidE: 182.00, askE: 182.20, bidSzE: 0, askSzE: 0, bidL, askL, szL: 10, microB: 182.10, srcE: clock });

  // 1) 双边开仓挂单均上架
  sim.stepPair(ctxAt(), clock);
  const buyOrd = sim.activeOrders().find(o => o.side === 'buy')!;
  const sellOrd = sim.activeOrders().find(o => o.side === 'sell')!;
  assert.equal(buyOrd.status, 'resting');
  assert.equal(sellOrd.status, 'resting');

  // 2) 买单先全额成交开多 1.6，卖单自动进入 pending_cancel（cancelEffectiveAt = clock + 800）
  clock += 50;
  sim.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'sell', price: buyOrd.quotePrice, size: 1.6, time: clock - 10, tid: 951, receivedAt: clock }], () => ctxAt(), clock);
  assert.equal(sim.activeOrders().find(o => o.id === sellOrd.id)?.status, 'pending_cancel');

  // 3) 450ms 后买单对冲完成（entryPriceL = 182.25），此时卖单仍在 pending_cancel 窗口内
  clock += 450;
  sim.tickTimers(clock, () => ctxAt(182.25, 182.35));
  const posBefore = sim.activePositions()[0]!;
  assert.equal(posBefore.side, 'buy');
  assert.equal(posBefore.qty, 1.6);
  assert.equal(posBefore.hedgedQty, 1.6);
  assert.ok(Math.abs(posBefore.entryPriceL - 182.25) < 1e-6);

  // 4) 撤单在途期间，反侧卖单被扫穿 0.6 -> 须按平仓对冲（抵消 0.6），绝不改写多头持仓的 side/entryPriceL/hedgedQty
  clock += 100;
  sim.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: sellOrd.quotePrice, size: 0.6, time: clock - 10, tid: 952, receivedAt: clock }], () => ctxAt(182.25, 182.40), clock);
  assert.equal(sim.activePositions()[0]?.side, 'buy');
  assert.ok(Math.abs(sim.activePositions()[0]!.entryPriceL - 182.25) < 1e-6, '反侧在途穿单不得覆盖既有开仓对冲均价');

  // 5) 对冲结清后，已落账 1 笔 0.6 抵消平仓记录，多头仓位净缩至 1.0 且 entryPriceL 仍为 182.25
  clock += 450;
  sim.tickTimers(clock, () => ctxAt(182.25, 182.40));
  assert.equal(trades.length, 1);
  assert.equal(trades[0]!.qty, 0.6);
  assert.equal(trades[0]!.reason, 'opposite_open_fill');
  const posAfter = sim.activePositions()[0]!;
  assert.equal(posAfter.side, 'buy');
  assert.equal(posAfter.qty, 1.0);
  assert.equal(posAfter.hedgedQty, 1.0);
  assert.ok(Math.abs(posAfter.entryPriceL - 182.25) < 1e-6);
});

test('strict 双向先成 0.6、反侧 1.0 对称翻仓，分笔、重试和恢复后两腿数量、费用与历史对冲价守恒', () => {
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
  for (const first of ['buy', 'sell'] as const) {
    for (const split of [false, true]) {
      let t = 1_400_000;
      const closed: MakerTradeRecord[] = [];
      const history = new Map<string, MakerOrderRecord>();
      const callbacks = {
        now: () => t,
        onOrderUpdate: (o: MakerOrderRecord) => history.set(o.id, o),
        onTradeClosed: (tr: MakerTradeRecord) => closed.push(tr),
      };
      let sim = createMakerPaperSimulator(callbacks);
      sim.updateConfig({
        on: true,
        paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 800, simFillNotifyMs: 200, simHedgeLatencyMs: 200 },
        pairs: {
          [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0, exitEdgeBps: -5, minQuoteOffsetBps: 0, safetySkewBps: 0, toxicMoveBps: 100 },
        },
      });
      const lFeeBps = split ? 0 : 0.1;
      const ctx = (szL = 10) => ({
        ...makeCtx(t, { bidE: 182.00, askE: 182.20, bidSzE: 0, askSzE: 0, bidL: 182.25, askL: 182.35, szL, microB: 182.10, srcE: t }),
        lighterTakerFeeBps: lFeeBps,
      });
      sim.stepPair(ctx(), t);
      const entry = sim.activeOrders().find(o => o.side === first)!;
      const reverse = sim.activeOrders().find(o => o.side !== first)!;
      const fill = (order: typeof entry, qty: number, tid: number): MarketTrade => ({
        coin: 'io:NVDA', takerSide: order.hedgeSide, price: order.quotePrice,
        size: qty, time: t - 10, receivedAt: t, tid,
      });
      const send = (tr: MarketTrade) => sim.onEntropyTrades('NVDA', [tr], () => ctx(), t);
      t += 50;
      const opening = fill(entry, 0.6, 1);
      if (split) {
        send(opening);
        t += 420;
        sim.tickTimers(t, () => ctx());
        assert.equal(sim.activePositions()[0]?.hedgedQty, 0.6);
      }
      t += 50;
      const hit = fill(reverse, split ? 0.4 : 1, 2);
      if (split) send(hit);
      else sim.onEntropyTrades('NVDA', [opening, hit], () => ctx(), t);
      send(hit);
      if (split) {
        const snap = sim.snapshot();
        t += 50;
        const second = fill(reverse, 0.4, 3);
        send(second);
        sim.restore(snap);
        send(second);
        t += 50;
        send(fill(reverse, 0.2, 4));
      }
      const batches = split ? 3 : 2;
      assert.equal(sim.pendingHedgeCount(), batches);
      t += 480;
      sim.tickTimers(t, () => ctx(0.1));
      assert.equal(sim.pendingHedgeCount(), batches, '第一笔等待深度时，小额尾笔也必须等待');
      assert.equal(closed.length, 0);
      assert.equal(history.get(reverse.id)?.hedgePrice, null);
      const saved = structuredClone({ config: sim.config(), runtime: sim.persistedRuntime(), positions: sim.activePositions() });
      sim = createMakerPaperSimulator(callbacks, saved);
      send(hit);
      assert.equal(sim.activeOrders().length, 0);
      assert.equal(sim.activePositions()[0]?.closingPending, true);
      assert.equal(sim.pendingHedgeCount(), batches);
      t += 210;
      sim.tickTimers(t, () => ctx(split ? 0.3 : 10));
      assert.equal(sim.pendingHedgeCount(), 0);
      const residue = sim.activePositions()[0]!;
      assert.equal(residue.side, reverse.side);
      assert.equal(residue.entryOrderId, reverse.id);
      assert.equal(residue.qty, 0.4);
      assert.equal(residue.hedgedQty, 0.4);
      assert.equal(residue.hedgePending || residue.closingPending, false);
      assert.equal(closed.length, split ? 2 : 1);
      near(closed.reduce((n, tr) => n + tr.qty, 0), 0.6);
      assert.ok(closed.every(tr => tr.reason === 'opposite_open_fill' && tr.side === first));

      const sign = first === 'buy' ? 1 : -1;
      const entryL = first === 'buy' ? 182.25 : 182.35;
      const top = first === 'buy' ? 182.35 : 182.25;
      const exitL = top + (split ? sign * 0.05 * 0.1 / 0.4 : 0);
      const reverseL = split ? 0.8 * exitL + 0.2 * top : top;
      near(residue.entryPriceL, (exitL + top) / 2);
      near(history.get(reverse.id)!.hedgePrice!, reverseL);
      assert.equal(history.get(reverse.id)?.status, 'filled_during_cancel');
      const backfilled = sim.snapshot().ordersById.find(([id]) => id === reverse.id)![1];
      assert.equal(backfilled.filledQty, 1);
      assert.equal(backfilled.hedgedQty, 1);
      const eValue = 0.6 * entry.quotePrice + reverse.quotePrice;
      const lFee = (0.6 * entryL + reverseL) * lFeeBps / 10_000;
      const rt = sim.runtime();
      near(rt.totalGrossUsd, sign * (reverse.quotePrice - entry.quotePrice + entryL - exitL) * 0.6);
      near(rt.totalGrossFeesUsd + residue.entryGrossFeeUsd, eValue * 0.3 / 10_000 + lFee);
      near(rt.totalRebateUsd + residue.entryRebateUsd, eValue * 0.39 / 10_000);
      near(rt.totalFeesUsd + residue.entryNetFeeUsd, eValue * -0.09 / 10_000 + lFee);
      near(rt.totalNetUsd, closed.reduce((n, tr) => n + tr.grossUsd - tr.feesUsd, 0));
    }
  }
});

function createCancelFixture(store: ReturnType<typeof openVarLighterStore>) {
  let clock = 1_300_000;
  let notifyCount = 0;
  const eBook = makeBook(clock, 181.95, 182.05, 5, 5, clock);
  const lBook = makeBook(clock, 182.20, 182.30, 20, 20, clock);
  const bQuote = { bid: 182.05, ask: 182.10, bidQty: 5, askQty: 5, at: clock };
  const build = () => createMakerEngine({
    store,
    now: () => clock,
    monoNow: () => clock,
    log: () => {},
    getVenueMarkets: v => (v === 'entropy' ? [ENT_SPEC] : v === 'lighter' ? [LIGHTER_SPEC] : []),
    getVenueMarket: (v, s) => (v === 'entropy' && s === 'NVDA' ? ENT_SPEC : v === 'lighter' && s === 'NVDA' ? LIGHTER_SPEC : undefined),
    getStream: v => ({
      depth: () => (v === 'entropy' ? { ...eBook, at: clock, src: clock } : { ...lBook, at: clock, src: clock }),
      topAt: () => null,
      segmentAliveAt: () => clock,
      medianLagMs: () => 0,
    }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
    isDepthSubscribed: () => true,
    isDepthSlotFull: () => false,
    streamsRunning: () => true,
    pairsSnapshot: () => [],
    feeSnapshot: () => null,
    fallbackEntropyFeeBps: () => 0.2,
    hedgeVenueFeeBps: () => 0,
    binanceFeed: {
      top: () => ({ ...bQuote, at: clock }),
      isSubscribed: () => true,
      matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
      streamAliveAt: () => clock,
      status: () => ({ catalogAt: clock, catalogOkAt: clock, catalogError: null, connected: true, lastMessageAt: clock, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1, lag: null }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>,
    },
    onConfigOrStateChanged: () => { notifyCount++; },
  });
  const maker = build();
  maker.rebuildCandidates();
  maker.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 400, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5 } },
  });
  maker.onBinanceTick('NVDAUSDT', { ...bQuote, at: clock }, clock);
  maker.onVenueDepth('entropy', ENT_SPEC.id, { ...eBook, at: clock, src: clock }, 0);
  return { maker, build, now: () => clock, advance: (ms: number) => clock += ms, notifications: () => notifyCount };
}

test('createMakerEngine 撤单落地与短时补记窗口结束后 tick 自动通知释放订阅槽位', () => withTempDir('tp-maker-slot-release-', dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  try {
    const { maker, advance, notifications } = createCancelFixture(store);
    assert.ok(maker.view({ touch: false }).activeOrders.length > 0);
    assert.ok(maker.activeDepthTargets().some(t => t.pairKey === PAIR));

    // 停用总开关：撤单进入 pending_cancel 期间仍须保留槽位
    maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
    assert.ok(maker.view({ touch: false }).activeOrders.every(o => o.status === 'pending_cancel'));
    assert.ok(maker.activeDepthTargets().some(t => t.pairKey === PAIR), '撤单在途期间仍须保留订阅槽位');

    // 活跃单准时撤掉，补记容差内继续接收逐笔，随后主动通知外层释放订阅。
    maker.tick(advance(500));
    assert.equal(maker.view({ touch: false }).activeOrders.length, 0);
    assert.equal(maker.activeDepthTargets().length, 1);
    assert.equal(maker.feedWanted(), true);
    const before = notifications();
    maker.tick(advance(2_000));
    assert.equal(maker.activeDepthTargets().length, 0);
    assert.equal(maker.feedWanted(), false);
    assert.ok(notifications() > before, '补记窗口结束应自动触发 onConfigOrStateChanged 释放订阅槽位');
    maker.close();
  } finally {
    store.close();
  }
}));

test('strict 生产 100ms 定时器先撤或逐笔先到的部分成交、对冲、Markout 与统计一致，重启重放不重计', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const run = (timerFirst: boolean) => withTempDir('tp-maker-late-', dir => {
    const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    const fixture = createCancelFixture(store);
    let maker = fixture.maker;
    try {
      const ord = maker.view({ touch: false }).activeOrders[0]!;
      const at = fixture.now();
      const cross = ord.side === 'buy' ? ord.quotePrice - 0.1 : ord.quotePrice + 0.1;
      const trade = (tid: number, ms: number, size: number, price = cross): MarketTrade => ({
        coin: 'io:NVDA', takerSide: ord.side === 'buy' ? 'sell' : 'buy',
        price, size, time: at + ms, tid, receivedAt: fixture.now(),
      });
      const history = () => store.makerOrdersRecent(at, fixture.now(), PAIR, 10).find(o => o.id === ord.id)!;
      maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
      maker.start();
      fixture.advance(500);
      if (timerFirst) {
        t.mock.timers.tick(100);
        assert.equal(history().status, 'canceled');
        assert.equal(maker.view({ touch: false }).activeOrders.length, 0);
      }
      const late = trade(12, 350, 0.5);
      maker.onEntropyTrades(ENT_SPEC.id, [
        trade(10, 0, 10), trade(11, 300, Math.max(0.01, ord.queueAheadSz / 2), ord.quotePrice),
        late, late, trade(13, 401, 1),
      ]);
      if (!timerFirst) t.mock.timers.tick(100);
      assert.equal(maker.positions()[0]?.qty, 0.5);
      assert.equal(history().status, 'filled_during_cancel');
      assert.equal(maker.view({ touch: false }).activeOrders.length, 0);
      assert.equal(maker.runtime().funnel.touchWithoutFill, 0);
      if (timerFirst) {
        maker.close();
        maker = fixture.build();
        maker.rebuildCandidates();
        maker.start();
      }
      fixture.advance(50);
      maker.onEntropyTrades(ENT_SPEC.id, [late, trade(14, 400, 0.2, ord.quotePrice)]);
      assert.equal(maker.positions()[0]?.qty, 0.7);
      assert.equal(maker.runtime().funnel.filledDuringCancel, 1);
      fixture.advance(1_000);
      t.mock.timers.tick(100);
      const record = history();
      const pos = maker.positions()[0]!;
      assert.equal(pos.hedgedQty, 0.7);
      assert.equal(pos.hedgePending, false);
      assert.ok(record.hedgePrice && record.hedgeAt);
      assert.ok(record.markoutL1sBps !== null);
      fixture.advance(1_000);
      maker.onEntropyTrades(ENT_SPEC.id, [trade(15, 390, 0.5)]);
      assert.equal(maker.positions()[0]?.qty, 0.7, '补记容差结束后不再接受历史逐笔');
      return {
        status: record.status, note: record.note, hedge: record.hedgePrice, markout: record.markoutL1sBps,
        qty: pos.qty, fees: pos.entryNetFeeUsd, entry: pos.entryPriceL, funnel: maker.runtime().funnel,
      };
    } finally {
      maker.close();
      store.close();
    }
  });
  assert.deepEqual(run(true), run(false));
});

test('strict 同侧改挂的两次盘口时钟偏移不同，旧单来源窗口内的成交和重放只扣一次', () => {
  let t = 1_000;
  const sim = createMakerPaperSimulator({ now: () => t });
  const ctx = (srcE: number) => makeCtx(t, {
    bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 0,
    bidL: 182.10, askL: 182.16, microB: 182.02, srcE,
  });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 400, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 1, minQuoteOffsetBps: 0.5, safetySkewBps: 0 } },
  });
  sim.stepPair(ctx(1_100));
  const old = sim.activeOrders().find(o => o.side === 'buy')!;
  assert.equal(old.restingExchangeMs, 1_100);
  t = 1_300;
  sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
  t = 1_700;
  sim.tickTimers(t, () => ctx(1_710));
  sim.updateConfig({ on: true });
  sim.stepPair(ctx(1_710));
  const replacement = sim.activeOrders().find(o => o.side === 'buy')!;
  assert.notEqual(replacement.id, old.id);
  t = 1_850;
  const hit: MarketTrade = { coin: 'io:NVDA', takerSide: 'sell', price: 181.5, size: 0.5, time: 1_740, tid: 80, receivedAt: t };
  const send = (tr: MarketTrade) => sim.onEntropyTrades('NVDA', [tr], () => ctx(t));
  send(hit);
  assert.equal(old.filledQty, 0.5);
  assert.equal(replacement.filledQty, 0);
  send(hit);
  assert.equal(sim.activePositions()[0]?.qty, 0.5);
  send({ ...hit, tid: 81, time: 1_800, size: old.qty - 0.5 });
  assert.equal(old.filledQty, old.qty);
  send(hit);
  assert.equal(replacement.filledQty, 0);
  send({ ...hit, tid: 82, time: 1_801 });
  assert.equal(replacement.filledQty, 0.5);
  assert.equal(sim.activePositions()[0]?.qty, old.qty + 0.5);
});

function preparePartialMakerClose(fx: ReturnType<typeof createCancelFixture>) {
  const { maker } = fx;
  maker.updateConfig({ pairs: { [PAIR]: { exitEdgeBps: -2, minQuoteLifeMs: 20_000 } } });
  const active = () => maker.view({ touch: false }).activeOrders;
  const fill = (ord: MakerOrderRecord, size: number, tid: number) => {
    const time = fx.advance(30);
    maker.onEntropyTrades(ENT_SPEC.id, [{
      coin: 'io:NVDA', price: ord.side === 'buy' ? 180 : 185, takerSide: ord.side === 'buy' ? 'sell' : 'buy',
      size, time, tid, receivedAt: time,
    }]);
    maker.tick(fx.advance(210));
  };
  const entry = active().find(o => o.role === 'open' && o.side === 'buy')!;
  assert.equal(entry.qty, 1.6);
  fill(entry, entry.qty, 401);
  maker.tick(fx.advance(250)); // 等反侧开仓单撤清后挂出减仓单。
  const close = active().find(o => o.role === 'close')!;
  assert.ok(close);
  fill(close, 0.6, 402);
  return { entry, close, fill };
}

test('strict SQLite 部分平仓余单仍 resting，10 秒 Markout 结束后重启保留成交终态和漏斗', () => withTempDir('tp-maker-resting-close-', dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  const fx = createCancelFixture(store);
  let maker = fx.maker;
  try {
    const { close } = preparePartialMakerClose(fx);
    const active = () => maker.view({ touch: false }).activeOrders;
    maker.tick(fx.advance(10_000));
    const rest = active().find(o => o.id === close.id)!;
    assert.equal(rest.status, 'resting');
    assert.equal(rest.filledQty, 0.6);
    assert.ok(rest.hedgePrice);
    assert.notEqual(rest.markoutL10sBps, null);
    assert.equal(maker.positions()[0]?.closingPending, false);
    maker.close();

    maker = fx.build();
    const view = maker.telemetryView();
    assert.equal(view.orders.find(o => o.id === close.id)?.status, 'filled');
    assert.equal(view.funnel.filledNormal, 2);
    assert.deepEqual(view.funnel, maker.runtime().funnel);
    assert.deepEqual(view.trades.map(t => t.qty), [0.6]);
    assert.equal(maker.positions()[0]?.qty, 1);
    assert.equal(maker.positions()[0]?.hedgedQty, 1);
    assert.equal(active().length, 0);
  } finally {
    maker.close();
    store.close();
  }
}));

test('strict SQLite 10 秒 Markout 已写订单但分片回填失败，恢复时仅重放原样本并可再次重试', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  for (const secondRestart of [false, true]) withTempDir('tp-maker-markout-retry-', dir => {
    const path = join(dir, VARLIGHTER_FILE);
    const store = openVarLighterStore(path);
    const fault = new DatabaseSync(path);
    const fx = createCancelFixture(store);
    let maker = fx.maker;
    try {
      const { entry, close, fill } = preparePartialMakerClose(fx);
      const secondQty = secondRestart ? 0.4 : 1;
      fill(close, secondQty, 403);
      maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
      maker.tick(fx.advance(500));
      assert.equal(maker.telemetryView().trades.length, 2);
      fault.exec(`CREATE TRIGGER fail_markout BEFORE UPDATE OF markout_10s_bps ON maker_trades
        WHEN NEW.markout_10s_bps IS NOT NULL BEGIN SELECT RAISE(ABORT, 'markout full'); END`);
      const at = fx.advance(10_000);
      maker.onBinanceTick('NVDAUSDT', { bid: 182.14, ask: 182.19, bidQty: 5, askQty: 5, at }, at);
      maker.tick();
      const sampled = maker.telemetryView().orders.find(o => o.id === entry.id)!;
      assert.ok(sampled.markout10sBps !== null && sampled.markout10sBps > 0);
      assert.deepEqual(maker.telemetryView().trades.map(tr => tr.markout10sBps), [null, null]);
      maker.close();

      fx.advance(12_000);
      maker = fx.build(); // 无新行情，首次恢复仍无法回填。
      assert.equal(maker.view({ touch: false }).dbPaused, true);
      if (secondRestart) maker.close();
      fault.exec('DROP TRIGGER fail_markout');
      if (secondRestart) maker = fx.build();
      else {
        assert.equal(maker.positions().length, 0);
        maker.start();
        t.mock.timers.tick(100); // 停用且空仓时仍需重试尚未提交的分片。
      }
      const rows = maker.telemetryView().trades;
      assert.deepEqual(rows.map(tr => tr.markout10sBps), [sampled.markout10sBps, sampled.markout10sBps]);
      assert.deepEqual(rows.map(tr => tr.qty).sort(), [0.6, secondQty].sort());
      assert.equal(maker.positions()[0]?.qty ?? 0, secondRestart ? 0.6 : 0);
      assert.equal(maker.view({ touch: false }).dbPaused, false);
    } finally {
      maker.close();
      fault.close();
      store.close();
    }
  });
});

test('strict SQLite 重启时收敛已对冲的部分成交，即使首拍无盘口也同步订单和漏斗', () => {
  for (const duringCancel of [false, true]) withTempDir('tp-maker-terminal-', dir => {
    const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    const fx = createCancelFixture(store);
    let maker = fx.maker;
    try {
      const ord = maker.view({ touch: false }).activeOrders[0]!;
      if (duringCancel) maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
      const time = fx.advance(30);
      maker.onEntropyTrades(ENT_SPEC.id, [{
        coin: 'io:NVDA', price: ord.side === 'buy' ? 180 : 185, takerSide: ord.side === 'buy' ? 'sell' : 'buy',
        size: 0.5, time, tid: 101, receivedAt: time,
      }]);
      maker.tick(fx.advance(210));
      if (!duringCancel) maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
      assert.equal(maker.positions()[0]?.hedgedQty, 0.5);
      assert.equal(maker.telemetryView().orders.find(o => o.id === ord.id)?.status, 'pending_cancel');
      maker.close();
      fx.advance(12_000);
      maker = fx.build();
      maker.tick(); // 没有候选表，首次定时推进无法获得行情。
      const view = maker.telemetryView();
      const done = view.orders.find(o => o.id === ord.id)!;
      assert.equal(done.status, duringCancel ? 'filled_during_cancel' : 'filled');
      assert.equal(done.markoutL1sBps, null);
      assert.ok(done.hedgePrice);
      assert.deepEqual(view.funnel, maker.runtime().funnel);
      assert.equal(maker.positions()[0]?.qty, 0.5);
      assert.equal(maker.positions()[0]?.hedgedQty, 0.5);
      assert.equal(maker.view({ touch: false }).activeOrders.length, 0);
    } finally {
      maker.close();
      store.close();
    }
  });
});

test('strict SQLite 已写 Markout 早于状态快照，停机跨过剩余采样点，重启新报价不得回填缺口', () => withTempDir('tp-maker-markout-', dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  const fx = createCancelFixture(store);
  let maker = fx.maker;
  try {
    const ord = maker.view({ touch: false }).activeOrders[0]!;
    const time = fx.advance(30);
    maker.onEntropyTrades(ENT_SPEC.id, [{
      coin: 'io:NVDA', price: ord.side === 'buy' ? 180 : 185, takerSide: ord.side === 'buy' ? 'sell' : 'buy',
      size: 0.5, time, tid: 201, receivedAt: time,
    }]);
    maker.tick(fx.advance(210));
    maker.updateConfig({ on: false, sessionId: maker.runtime().sessionId, mode: 'observe' });
    maker.tick(fx.advance(410));
    const stale = store.state(MAKER_RUNTIME_KEY);
    maker.tick(fx.advance(400));
    const nowSaved = store.state<{ pending: { markouts: [string, { done1s: boolean }][] } }>(MAKER_RUNTIME_KEY);
    assert.equal(nowSaved?.pending.markouts.find(([id]) => id === ord.id)?.[1].done1s, true);
    const original = maker.telemetryView().orders.find(o => o.id === ord.id)!;
    maker.close();
    store.setState(MAKER_RUNTIME_KEY, stale, fx.now());
    store.upsertMakerOrder({ ...original, markout1sBps: 17, markoutL1sBps: 19 });
    fx.advance(11_000);
    maker = fx.build();
    maker.rebuildCandidates();
    maker.tick();
    maker.tick(fx.advance(1_000));
    const replayed = maker.telemetryView().orders.find(o => o.id === ord.id)!;
    assert.deepEqual([replayed.markout1sBps, replayed.markoutL1sBps], [17, 19]);
    assert.equal(maker.positions()[0]?.markout1sBps, 17);
    assert.deepEqual([replayed.markout3sBps, replayed.markoutL3sBps, replayed.markout10sBps, replayed.markoutL10sBps], [null, null, null, null]);
  } finally {
    maker.close();
    store.close();
  }
}));

test('strict SQLite 分片成交补写与在途队列同事务，状态写失败后重启只结算一份', () => {
  for (const restartOnFailure of [false, true]) withTempDir('tp-maker-retry-', dir => {
    const path = join(dir, VARLIGHTER_FILE);
    const store = openVarLighterStore(path);
    const fault = new DatabaseSync(path);
    const fx = createCancelFixture(store);
    let maker = fx.maker;
    try {
      maker.close();
      const sim = createMakerPaperSimulator({ now: fx.now, onOrderUpdate: o => store.upsertMakerOrder(o) });
      const ctx = () => makeCtx(fx.now(), {
        bidE: 182.00, askE: 182.20, bidSzE: 0, askSzE: 0,
        bidL: 182.25, askL: 182.35, microB: 182.10, srcE: fx.now(),
      });
      fx.advance(1_000);
      sim.updateConfig({
        on: true,
        paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 800, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
        pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0, exitEdgeBps: -5, minQuoteOffsetBps: 0, safetySkewBps: 0 } },
      });
      sim.stepPair(ctx());
      const fill = (side: 'buy' | 'sell', size: number, tid: number) => {
        const time = fx.advance(10);
        sim.onEntropyTrades('NVDA', [{
          coin: 'io:NVDA', takerSide: side, price: side === 'sell' ? 180 : 185, size, tid, time, receivedAt: time,
        }], ctx);
      };
      fill('sell', 1, 301);
      sim.tickTimers(fx.advance(210), ctx);
      fill('buy', 0.3, 302);
      fill('buy', 0.4, 303);
      assert.equal(sim.pendingHedgeCount(), 2);
      sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
      store.setState(MAKER_CONFIG_KEY, sim.config(), fx.now());
      store.setState(MAKER_RUNTIME_KEY, sim.persistedRuntime(), fx.now());
      store.setState(MAKER_ACTIVE_KEY, sim.activePositions(), fx.now());
      maker = fx.build();
      maker.rebuildCandidates();
      fault.exec("CREATE TRIGGER fail_trade BEFORE INSERT ON maker_trades BEGIN SELECT RAISE(ABORT, 'trade full'); END");
      maker.tick(fx.advance(250));
      assert.equal(maker.runtime().totalTrades, 2);
      assert.equal(maker.telemetryView().trades.length, 0);
      fault.exec(`DROP TRIGGER fail_trade;
        CREATE TRIGGER fail_after_trade BEFORE UPDATE ON state WHEN NEW.key = '${MAKER_ACTIVE_KEY}' BEGIN SELECT RAISE(ABORT, 'state full'); END`);
      maker.flush(true);
      assert.equal(maker.telemetryView().trades.length, 0, '事务后半段失败必须回滚前面的两笔分片成交');
      assert.equal(store.state<{ pending: { hedges: unknown[] } }>(MAKER_RUNTIME_KEY)?.pending.hedges.length, 2);
      if (restartOnFailure) maker.close();
      fault.exec('DROP TRIGGER fail_after_trade');
      if (!restartOnFailure) maker.close();
      maker = fx.build();
      maker.rebuildCandidates();
      maker.tick(fx.advance(100));
      maker.tick(fx.advance(1_000));
      assert.equal(maker.runtime().totalTrades, 2);
      assert.deepEqual(maker.telemetryView().trades.map(tr => tr.qty).sort(), [0.3, 0.4]);
      assert.equal(maker.positions()[0]?.qty, 0.3);
      assert.equal(maker.positions()[0]?.closingPending, false);
    } finally {
      maker.close();
      fault.close();
      store.close();
    }
  });
});

function buildMakerEngineForTest(
  store: ReturnType<typeof openVarLighterStore>,
  opts: {
    now: () => number;
    entSpec?: MarketSpec;
    lighterSpec?: MarketSpec;
    eBook?: () => DepthSnapshot | null;
    lBook?: () => DepthSnapshot | null;
    bTop?: () => { bid: number; ask: number; bidQty: number; askQty: number; at: number } | null;
    isDepthSubscribed?: () => boolean;
    fallbackEntropyFeeBps?: () => number | null;
  },
) {
  const ent = opts.entSpec ?? ENT_SPEC;
  const lt = opts.lighterSpec ?? LIGHTER_SPEC;
  return createMakerEngine({
    store,
    now: opts.now,
    monoNow: opts.now,
    log: () => {},
    onConfigOrStateChanged: () => {},
    getVenueMarkets: v => (v === 'entropy' ? [ent] : v === 'lighter' ? [lt] : []),
    getVenueMarket: (v, s) => (v === 'entropy' && s === ent.symbol ? ent : v === 'lighter' && s === lt.symbol ? lt : undefined),
    getStream: v => ({
      depth: () => (v === 'entropy' ? (opts.eBook?.() ?? null) : (opts.lBook?.() ?? null)),
      topAt: () => null,
      segmentAliveAt: () => opts.now(),
      medianLagMs: () => 0,
    }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['getStream']>,
    isDepthSubscribed: () => opts.isDepthSubscribed?.() ?? true,
    isDepthSlotFull: () => false,
    streamsRunning: () => true,
    pairsSnapshot: () => [],
    feeSnapshot: () => null,
    fallbackEntropyFeeBps: () => (opts.fallbackEntropyFeeBps ? opts.fallbackEntropyFeeBps() : ent.takerFeeBps),
    hedgeVenueFeeBps: () => 0,
    binanceFeed: {
      top: () => opts.bTop?.() ?? null,
      isSubscribed: () => true,
      matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT' }),
      streamAliveAt: () => opts.now(),
      status: () => ({
        catalogAt: opts.now(), catalogOkAt: opts.now(), catalogError: null, connected: true,
        lastMessageAt: opts.now(), reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1, lag: null,
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>,
    },
  });
}

test('Maker dailyLoss：按北京日聚合全部实盘成交，超出最近 100 笔仍计入，观察盘不计入，NULL 不当 0', () => withTempDir('tp-maker-daily-', dir => {
  const file = join(dir, VARLIGHTER_FILE), DAY = 86_400_000;
  // 表结构禁止 NULL 净额；放开约束来验证读取端遇到缺失值时的行为。
  openVarLighterStore(file).close();
  const raw = new DatabaseSync(file);
  try {
    const { sql } = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'maker_trades'").get() as { sql: string };
    raw.exec('DROP TABLE maker_trades');
    raw.exec(sql.replace(/\bnet_usd REAL NOT NULL/, 'net_usd REAL'));
  } finally { raw.close(); }
  const store = openVarLighterStore(file);
  const start = Date.parse('2026-11-22T16:00:00Z'); // 北京时间 11-23 零点
  let clock = Date.parse('2026-11-23T15:00:00Z');
  const save = (id: string, closedAt: number, netUsd: number | null, mode: 'live' | 'observe' = 'live') => store.upsertMakerTrade({
    id, sessionId: 's', mode, pairKey: PAIR, symbol: 'NVDA', side: 'buy', strictness: 'strict', qty: 1, notionalUsd: 180, openedAt: closedAt - 1_000, closedAt,
    entryPriceE: 180, entryPriceL: 180, exitPriceE: 180, exitPriceL: 180, grossUsd: 0, feesUsd: 0, grossFeesUsd: 0, rebateUsd: 0, netBeforeRebateUsd: 0,
    netUsd: netUsd as number, reason: 'stop_loss', markout1sBps: null, markout3sBps: null, markout10sBps: null,
  });
  const engine = buildMakerEngineForTest(store, { now: () => clock });
  const view = () => engine.view({ touch: false });
  try {
    save('previous', start - 1, -1_000);
    save('first', start, -200);
    for (let index = 0; index < 120; index++) save(`recent${index}`, clock - 120_000 + index * 1_000, -1);
    save('next', start + DAY, -5_000);
    save('observe', clock - 10, -700, 'observe');
    save('observe-null', clock - 10, null, 'observe');
    assert.ok(!view().trades.some(trade => trade.id === 'first'), '日初那笔已被挤出最近 100 笔');
    assert.deepEqual(view().dailyLoss, { dayStartMs: start, netUsd: -320, complete: true, note: null });
    assert.equal(view().todayNetUsd, engine.runtime().dayNetUsd);

    save('unknown', clock - 5, null);
    assert.deepEqual(view().dailyLoss, { dayStartMs: start, netUsd: null, complete: false, note: '当日有 1 笔已平仓记录缺少净额' });

    clock = start + DAY - 1;
    assert.equal(view().dailyLoss.dayStartMs, start);
    clock = start + DAY;
    assert.deepEqual(view().dailyLoss, { dayStartMs: start + DAY, netUsd: -5_000, complete: true, note: null });
  } finally {
    engine.close();
    store.close();
  }
}));

test('R3 P0-10（Maker）：growthMode=null 与目录费率缺失均 fail-closed 拦截开仓', () => {
  let clock = 2_000_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    limits: { requireGrowthMode: true },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5 } },
  });

  // 1) growthMode === null 时不可视为 enabled，必须拦截开仓
  const base = makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.20, askL: 182.25, microB: 182.05, srcE: clock });
  sim.stepPair({ ...base, entropySpec: { ...ENT_SPEC, growthMode: null } }, clock);
  assert.equal(sim.activeOrders().length, 0, 'growthMode=null 时不得挂开仓单');

  // 2) entropyFeeUnknown === true（目录 takerFeeBps 缺失）时不可回退 0 bps，必须拦截开仓
  sim.stepPair({ ...base, entropyFeeUnknown: true }, clock);
  assert.equal(sim.activeOrders().length, 0, 'Entropy 目录费率缺失时不得挂开仓单');

  // 3) 引擎层 view() 对 takerFeeBps=null / growthMode=null 明确标出不可开仓原因
  withTempDir('tp-maker-p010-', dir => {
    const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    try {
      const noFeeSpec: MarketSpec = { ...ENT_SPEC, takerFeeBps: null, deployerFeeScale: null };
      const nullGrowthSpec: MarketSpec = { ...ENT_SPEC, growthMode: null };
      for (const [spec, expectedText] of [[noFeeSpec, '目录费率缺失'], [nullGrowthSpec, 'Growth Mode']] as const) {
        const engine = buildMakerEngineForTest(store, {
          now: () => clock,
          entSpec: spec,
          eBook: () => makeBook(clock, 181.90, 182.05, 5, 5, clock),
          lBook: () => makeBook(clock, 182.20, 182.25, 10, 10, clock),
          bTop: () => ({ bid: 182.00, ask: 182.04, bidQty: 5, askQty: 5, at: clock }),
        });
        try {
          engine.rebuildCandidates();
          const cand = engine.view({ touch: false }).candidates[0]!;
          assert.equal(cand.eligible, false);
          assert.ok(cand.blocker?.includes(expectedText), `应提示 ${expectedText}，实际 ${cand.blocker}`);
        } finally {
          engine.close();
        }
      }
    } finally {
      store.close();
    }
  });
});

test('R3 P1-33：停用配对不撤减仓挂单（防挂撤死循环）；日亏熔断与连续强平熔断原子落盘 on=false 防重启复活', () => withTempDir('tp-maker-p133-', dir => {
  const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
  let clock = 2_100_000;
  try {
    let curEBook = makeBook(clock, 181.95, 182.05, 5, 5, clock);
    let curLBook = makeBook(clock, 182.20, 182.25, 10, 10, clock);
    const build = () => buildMakerEngineForTest(store, {
      now: () => clock,
      eBook: () => ({ ...curEBook, at: clock, src: clock }),
      lBook: () => ({ ...curLBook, at: clock }),
      bTop: () => ({ bid: 182.00, ask: 182.04, bidQty: 5, askQty: 5, at: clock }),
    });
    let maker = build();
    try {
      maker.rebuildCandidates();
      maker.updateConfig({
        on: true,
        limits: { dailyLossUsd: 1 },
        paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 50, simHedgeLatencyMs: 50 },
        pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, exitEdgeBps: -2, minQuoteLifeMs: 5_000, stopLossBps: 50 } },
      });
      maker.tick(clock);
      const openOrd = maker.view({ touch: false }).activeOrders.find(o => o.role === 'open' && o.side === 'buy')!;
      assert.ok(openOrd);

      // 打穿开仓买单成交并完成对冲
      clock += 50;
      curEBook = makeBook(clock, openOrd.quotePrice - 0.1, openOrd.quotePrice - 0.02, 5, 5, clock);
      maker.tick(clock);
      clock += 150;
      curEBook = makeBook(clock, 181.95, 182.05, 5, 5, clock);
      maker.tick(clock);
      assert.equal(maker.positions().length, 1);

      // 挂出减仓单后停用该配对：减仓单必须保持 resting 不被撤单，也不出现挂撤死循环
      clock += 100;
      maker.tick(clock);
      const closeOrd = maker.view({ touch: false }).activeOrders.find(o => o.role === 'close')!;
      assert.ok(closeOrd, '持仓后应挂出减仓单');
      maker.updateConfig({ pairs: { [PAIR]: { enabled: false } } });
      clock += 100;
      maker.tick(clock);
      const stillClose = maker.view({ touch: false }).activeOrders.find(o => o.id === closeOrd.id);
      assert.equal(stillClose?.status, 'resting', '停用配对后减仓挂单须保持 resting，严禁立刻撤单');

      // 盘口巨幅逆向触发止损强平导致日亏超过 $1 -> 触发 halt 且 MAKER_CONFIG_KEY.on 原子落盘为 false
      clock += 100;
      curEBook = makeBook(clock, 180.00, 180.05, 5, 5, clock);
      curLBook = makeBook(clock, 183.50, 183.60, 10, 10, clock);
      maker.tick(clock); // 止损强平先撤在途减仓单
      clock += 2_200; // 过 2s 补记宽限后执行强平结算
      maker.tick(clock);
      assert.ok(maker.runtime().halt, '超过日亏上限后应进入 halt');
      assert.equal(maker.config().on, false);
      assert.equal(store.state<{ on: boolean }>(MAKER_CONFIG_KEY)?.on, false, '熔断后 MAKER_CONFIG_KEY.on 必须已原子落盘为 false');
      maker.close();

      // 重启恢复：不得复活为 on=true
      maker = build();
      assert.equal(maker.config().on, false, '熔断后重启不得复活 on=true');
      assert.ok(maker.runtime().halt);
    } finally {
      maker.close();
    }
  } finally {
    store.close();
  }
}));

test('R3 P1-34：同拍 maxOpen=1 成交立即撤他配对静置开仓单；深度槽位被逐仍推进并撤清在途单', () => {
  const PAIR2 = 'lighter:AAPL|entropy:AAPL';
  const ENT2: MarketSpec = { ...ENT_SPEC, symbol: 'AAPL', id: 3, coin: 'io:AAPL' };
  const LIGHT2: MarketSpec = { ...LIGHTER_SPEC, symbol: 'AAPL', id: 111, coin: 'AAPL' };
  let clock = 2_200_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    limits: { maxOpen: 1, maxNotionalUsd: 1000 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 50, simHedgeLatencyMs: 50 },
    pairs: {
      [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5 },
      [PAIR2]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5 },
    },
  });
  const ctx1 = makeCtx(clock, { bidE: 181.90, askE: 182.05, bidL: 182.20, askL: 182.25, microB: 182.05, srcE: clock });
  const ctx2: MakerPairMarketContext = { ...ctx1, pairKey: PAIR2, entropySymbol: 'AAPL', entropySpec: ENT2, lighterSpec: LIGHT2 };
  sim.stepPairs([ctx1, ctx2], clock);
  const ord1 = sim.activeOrders().find(o => o.pairKey === PAIR && o.side === 'buy')!;
  const ord2 = sim.activeOrders().find(o => o.pairKey === PAIR2 && o.side === 'buy')!;
  assert.ok(ord1 && ord2, '双配对初始均挂出开仓单');

  // PAIR 成交触发 maxOpen=1 上限 -> 必须立即撤回 PAIR2 的静置开仓单（不等 PAIR2 下次行情）
  clock += 50;
  sim.stepPair(makeCtx(clock, { bidE: ord1.quotePrice - 0.1, askE: ord1.quotePrice - 0.02, bidL: 182.20, askL: 182.25, microB: 182.05, srcE: clock }), clock);
  const ord2After = sim.activeOrders().find(o => o.id === ord2.id);
  assert.equal(ord2After?.status, 'pending_cancel', '达到 maxOpen 后应立即撤回其他配对的静置开仓单');

  // 深度槽位被驱逐（isDepthSubscribed=false）时，引擎仍须推进有在途挂单的配对并立即撤单
  withTempDir('tp-maker-slot-evict-', dir => {
    const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    let subscribed = true;
    const engine = buildMakerEngineForTest(store, {
      now: () => clock,
      eBook: () => makeBook(clock, 181.90, 182.05, 5, 5, clock),
      lBook: () => makeBook(clock, 182.20, 182.25, 10, 10, clock),
      bTop: () => ({ bid: 182.00, ask: 182.04, bidQty: 5, askQty: 5, at: clock }),
      isDepthSubscribed: () => subscribed,
    });
    try {
      engine.rebuildCandidates();
      engine.updateConfig({
        on: true,
        paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100 },
        pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5 } },
      });
      engine.tick(clock);
      assert.ok(engine.view({ touch: false }).activeOrders.length > 0);
      subscribed = false;
      clock += 100;
      engine.tick(clock);
      assert.ok(engine.view({ touch: false }).activeOrders.every(o => o.status === 'pending_cancel'), '深度槽位被驱逐后在途挂单必须立刻撤单，不得成僵尸单');
    } finally {
      engine.close();
      store.close();
    }
  });
});

test('R3 P1-35/P2-24：同侧旧单补记成交立即撤新单防双倍建仓、重启清理同步漏斗计数、负 Maker 费部分平仓净费守恒', () => {
  // 1) strict 补记窗内旧单 O1 迟到成交时，立即撤清同侧新挂的 O2
  let clock = 2_300_000;
  const sim = createMakerPaperSimulator({ now: () => clock });
  const ctx = (srcE = clock) => makeCtx(clock, {
    bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 0,
    bidL: 182.10, askL: 182.16, szL: 10, microB: 182.02, srcE,
  });
  sim.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 300, simFillNotifyMs: 100, simHedgeLatencyMs: 100 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5, minQuoteOffsetBps: 0.5, safetySkewBps: 0 } },
  });
  sim.stepPair(ctx(clock), clock);
  const o1 = sim.activeOrders().find(o => o.side === 'buy')!;
  clock += 100;
  sim.updateConfig({ on: false, sessionId: sim.runtime().sessionId, mode: 'observe' });
  clock += 350;
  sim.tickTimers(clock, () => ctx(clock));
  assert.equal(sim.activeOrders().length, 0);
  sim.updateConfig({ on: true });
  sim.stepPair(ctx(clock), clock);
  const o2 = sim.activeOrders().find(o => o.side === 'buy')!;
  assert.ok(o2 && o2.id !== o1.id);

  // 在 2s 补记窗内命中 O1 窗口的迟到逐笔到达 -> O1 成交且 O2 立即进入 pending_cancel
  const lateTrade: MarketTrade = {
    coin: 'io:NVDA', takerSide: 'sell', price: 181.5, size: 0.5,
    time: o1.restingExchangeMs! + 150, tid: 901, receivedAt: clock,
  };
  sim.onEntropyTrades('NVDA', [lateTrade], () => ctx(clock), clock);
  assert.equal(sim.activeOrders().find(o => o.id === o2.id)?.status, 'pending_cancel', '旧单 O1 迟到成交时必须立即撤回同侧新单 O2');

  // 2) 负 Maker 费率部分平仓时 grossFeesUsd - rebateUsd === feesUsd 严格守恒
  let clock2 = 2_400_000;
  const trades: MakerTradeRecord[] = [];
  const simNeg = createMakerPaperSimulator({ now: () => clock2, onTradeClosed: tr => trades.push(tr) });
  simNeg.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 100, simFillNotifyMs: 50, simHedgeLatencyMs: 50 },
    pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0, exitEdgeBps: -5, minQuoteOffsetBps: 0, safetySkewBps: 0 } },
  });
  const negCtx = (): MakerPairMarketContext => ({
    ...makeCtx(clock2, { bidE: 181.95, askE: 182.05, bidSzE: 0, askSzE: 0, bidL: 182.10, askL: 182.16, szL: 10, microB: 182.02, srcE: clock2 }),
    entropyMakerFee: { grossFeeBps: -0.2, rebateRate: 0.25, netFeeBps: -0.25 },
  });
  simNeg.stepPair(negCtx(), clock2);
  const entry = simNeg.activeOrders().find(o => o.side === 'buy')!;
  clock2 += 20;
  simNeg.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'sell', price: 180, size: entry.qty, tid: 910, time: clock2, receivedAt: clock2 }], negCtx, clock2);
  clock2 += 120;
  simNeg.tickTimers(clock2, negCtx);
  simNeg.stepPair(negCtx(), clock2);
  clock2 += 20;
  simNeg.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: 185, size: 0.6, tid: 911, time: clock2, receivedAt: clock2 }], negCtx, clock2);
  clock2 += 120;
  simNeg.tickTimers(clock2, negCtx);
  clock2 += 20;
  simNeg.onEntropyTrades('NVDA', [{ coin: 'io:NVDA', takerSide: 'buy', price: 185, size: entry.qty - 0.6, tid: 912, time: clock2, receivedAt: clock2 }], negCtx, clock2);
  clock2 += 120;
  simNeg.tickTimers(clock2, negCtx);
  assert.equal(trades.length, 2);
  for (const tr of trades) {
    assert.ok(Math.abs((tr.grossFeesUsd - tr.rebateUsd) - tr.feesUsd) < 1e-9, `负费率分片平仓费用守恒失败：gross=${tr.grossFeesUsd} rebate=${tr.rebateUsd} net=${tr.feesUsd}`);
  }

  // 3) 重启清理过期 resting 订单时，runtime.funnel.canceled 与 telemetryView().funnel 保持一致
  withTempDir('tp-maker-reconcile-funnel-', dir => {
    const store = openVarLighterStore(join(dir, VARLIGHTER_FILE));
    try {
      let t0 = 2_500_000;
      const e1 = buildMakerEngineForTest(store, {
        now: () => t0,
        eBook: () => makeBook(t0, 181.90, 182.05, 5, 5, t0),
        lBook: () => makeBook(t0, 182.20, 182.25, 10, 10, t0),
        bTop: () => ({ bid: 182.00, ask: 182.04, bidQty: 5, askQty: 5, at: t0 }),
      });
      e1.rebuildCandidates();
      e1.updateConfig({
        on: true,
        paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 100 },
        pairs: { [PAIR]: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5 } },
      });
      e1.tick(t0);
      const restingCount = e1.view({ touch: false }).activeOrders.length;
      assert.ok(restingCount >= 1);
      e1.close();

      t0 += 5_000;
      const e2 = buildMakerEngineForTest(store, { now: () => t0 });
      try {
        assert.equal(e2.runtime().funnel.canceled, restingCount);
        assert.equal(e2.telemetryView().funnel.canceled, restingCount);
      } finally {
        e2.close();
      }
    } finally {
      store.close();
    }
  });
});
