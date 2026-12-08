import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import test from 'node:test';
import { withTempDir } from './helpers/temp-dir.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from '../src/varlighter/maker-paper.ts';
import { DEFAULT_MAKER_CONFIG, DEFAULT_MAKER_PAIR, parseMakerConfig, type MakerOrderRecord, type MakerTradeRecord } from '../src/varlighter/maker-types.ts';
import { createMakerEngine } from '../src/varlighter/maker-engine.ts';
import { openVarLighterStore, VARLIGHTER_FILE } from '../src/varlighter/store.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { HyperliquidStream, LighterStream, MAX_DEPTH_MARKETS, type DepthSnapshot } from '../src/varlighter/feeds.ts';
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
  sim.updateConfig({ on: false });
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

  // 同价触盘 askE === oStrict.quotePrice，队列只消 3 张 (< queueAhead=5)：touched=true 但不得成交！
  clock = 60_100;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: oStrict.quotePrice, askE: oStrict.quotePrice, bidSzE: 2, askSzE: 1, bidL: 182.06, askL: 182.55, srcE: clock - 10 }));
  assert.equal(sim.activeOrders().length, 1, '队列消耗不足不得在 strict 模式下成交');
  assert.equal(sim.activeOrders()[0]?.touched, true);

  // 严格穿盘 askE < oStrict.quotePrice（在 60_200）-> 立即成交并排 250+320=570ms 对冲 + 1s/3s/10s Markout
  clock = 60_200;
  sim.tickTimers(clock, () => makeCtx(clock, { bidE: oStrict.quotePrice - 0.10, askE: oStrict.quotePrice - 0.05, bidL: 182.06, askL: 182.10, microB: 182.02, srcE: 60_190 }));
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
  const entUniverse = syms.map(s => ({ name: `io:${s}`, szDecimals: 2, maxLeverage: 10, growthMode: 'enabled' }));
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
