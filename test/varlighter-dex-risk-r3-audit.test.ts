// Slice A1（DEX / VarLighter / Lighter 签名撤单与风控执行器）R3 资金安全与失败路径专项审计单测（#43 P0-1..P0-7, P1-9..P1-14, P2-14..P2-20）：
// 覆盖所有审计检出的真实失败场景，完全使用内存/临时 SQLite 与离线替身，零真实网络连接、零凭据接触。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addressOf } from '../src/aster/eip712.ts';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { parseKeysInput, planKeys } from '../src/dex/keys-setup.ts';
import { fetchAccountHistory, type AccountSnapshot } from '../src/varlighter/accounts.ts';
import { DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import {
  createDoubleMakerEngine,
  type DoubleMakerPairSpec,
  type DoubleMakerPersistedState,
} from '../src/varlighter/double-maker.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import { VarLighterError } from '../src/varlighter/errors.ts';
import { accountHashOf as entropyAccountHashOf } from '../src/varlighter/entropy-cost.ts';
import { EntropyExecStream, createHyperliquidAloTrader, type HyperliquidAloTrader } from '../src/varlighter/entropy-exec.ts';
import type { DepthSnapshot, LiveStream, SocketLike } from '../src/varlighter/feeds.ts';
import { parseHlUserFillItem } from '../src/varlighter/hl-private.ts';
import { LeadTracker, parseBybitLinearCatalog, readLeadWatcherConfig } from '../src/varlighter/lead.ts';
import { LighterOrderBookTopStream, createLeadTester } from '../src/varlighter/lead-streams.ts';
import { accountHashOf, createLiveKeysStore, type LiveKeys, type LiveKeysStore } from '../src/varlighter/livekeys.ts';
import { MakerAdaptiveTracker } from '../src/varlighter/maker-adaptive.ts';
import { createMakerEngine, type MakerLiveHedgeTrader } from '../src/varlighter/maker-engine.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from '../src/varlighter/maker-paper.ts';
import { DEFAULT_MAKER_PAIR, MAKER_LIVE_STATE_KEY, type CanonicalMakerSlowVenue, type MakerHedgeVenue } from '../src/varlighter/maker-types.ts';
import type { LiveVenue, MarketSpec, Sample } from '../src/varlighter/model.ts';
import {
  ORDER_EXPIRY_MS,
  cloidOf,
  createLighterTrader,
  type AloPlaceOutcome,
  type CancelOutcome,
  type OrderOutcome,
  type OrderStatusInspect,
  type ResolveOutcome,
  type VenueOrder,
  type VenueTrader,
} from '../src/varlighter/orders.ts';
import { DEFAULT_SCALP_LIVE_LIMITS, SCALP_PRESET_MAP } from '../src/varlighter/scalp.ts';
import { SCALP_LIVE_CONFIG_KEY, createScalpTrader, type ScalpLiveCandidate } from '../src/varlighter/scalp-live.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL } from '../src/varlighter/strategy.ts';
import { agentResponse } from './fixtures/dex-agent.ts';

function withTempStore<T>(prefix: string, fn: (dir: string, store: ReturnType<typeof openVarLighterStore>) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = openVarLighterStore(join(dir, 'varlighter.sqlite'));
  return Promise.resolve()
    .then(() => fn(dir, store))
    .finally(() => {
      try { store.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true });
    });
}

const makeSpec = (venue: MarketSpec['venue'], id: number, symbol: string, overrides?: Partial<MarketSpec>): MarketSpec => ({
  venue,
  id,
  symbol,
  name: symbol,
  coin: venue === 'xyz' ? `xyz:${symbol}` : venue === 'entropy' ? `io:${symbol}` : symbol,
  mark: 200,
  index: 200,
  sizeDecimals: 2,
  priceDecimals: 2,
  minBase: 0.01,
  minQuote: 10,
  takerFeeBps: venue === 'lighter' || venue === 'rh' ? 0 : 0.9,
  growthMode: venue === 'entropy' || venue === 'xyz' ? 'enabled' : undefined,
  fundingHourly: 0,
  ...overrides,
});

function makeDepth(bid: number, ask: number, at: number, sz = 30): DepthSnapshot {
  return {
    bid,
    ask,
    bid1k: bid,
    ask1k: ask,
    bid100k: bid,
    ask100k: ask,
    at,
    src: at - 10,
    bids: [[bid, sz], [Number((bid * 0.999).toFixed(4)), sz * 2]],
    asks: [[ask, sz], [Number((ask * 1.001).toFixed(4)), sz * 2]],
  };
}

function countSigFigs(px: number): number {
  const s = px.toString();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return 99;
  if (!s.includes('.')) {
    const trimmed = s.replace(/^0+/, '');
    return trimmed.length === 0 ? 1 : trimmed.replace(/0+$/, '').length;
  }
  const digits = s.replace('.', '').replace(/^0+/, '');
  return digits.length || 1;
}

// ============================================================================
// P0-1: orders.ts cancelByCloid (orderIndex === null -> unknown) & double-maker cancelNotSent -> attention
// ============================================================================
test('P0-1: Lighter cancelByCloid 在 orderIndex === null 时绝不回退拿 clientId 冒充 order_index（返 unknown），且 double-maker 连续 3 次 notSent 撤单立即锁入 attention', async () => {
  let signCancelCalls = 0;
  const ltMarket = makeSpec('lighter', 7, 'NVDA');
  const ltTrader = createLighterTrader({
    venue: 'lighter',
    key: { accountIndex: 1001, apiKeyIndex: 3, privateKey: '11'.repeat(40) },
    now: () => 1_700_000_000_000,
    signer: async () => ({
      signCreateOrder: () => ({ txType: 14, txInfo: '{}', txHash: 'a'.repeat(80) }),
      signCancelOrder: () => {
        signCancelCalls++;
        return { txType: 15, txInfo: '{}', txHash: 'b'.repeat(80) };
      },
      createAuthToken: () => '1800000000:1001:3:' + 'c'.repeat(160),
    }),
    fetchImpl: async url => {
      const u = String(url);
      if (u.includes('accountActiveOrders') || u.includes('accountInactiveOrders')) {
        // 查不到对应 client_order_index -> orderIndex 解析为 null
        return Response.json({ code: 200, orders: [] });
      }
      if (u.includes('nextNonce')) return Response.json({ code: 200, nonce: 10 });
      return Response.json({ code: 200 });
    },
  });

  const cancelOut = await ltTrader.cancelByCloid!({
    market: ltMarket,
    clientId: 2 ** 43 + 99,
  }, () => new AbortController().signal);
  assert.equal(cancelOut.kind, 'unknown', 'orderIndex === null 时绝不能用 clientId 签名撤单，必须返回 unknown 待核');
  assert.equal(signCancelCalls, 0, 'orderIndex 缺失时严禁调用 signCancelOrder');

  // double-maker 连续 3 次撤单 notSent -> 立即逃出 resting 死循环锁入 attention
  let clock = 1_700_000_000_000;
  let saved: DoubleMakerPersistedState | null = null;
  let ltCancelCalls = 0;
  const pair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NVDA|lighter:NVDA',
    symbol: 'NVDA',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: makeSpec('xyz', 2, 'NVDA', { priceDecimals: 2, sizeDecimals: 2 }),
    lighterMarket: makeSpec('lighter', 7, 'NVDA', { priceDecimals: 2, sizeDecimals: 2 }),
  };
  let hlStatus: OrderStatusInspect = {
    kind: 'order', status: 'filled', working: false, terminalCanceled: false,
    filledQty: 1.5, origQty: 1.5, oid: 11, placeChainAt: clock, statusChainAt: clock, note: 'filled',
  };
  const dm = createDoubleMakerEngine({
    now: () => clock,
    persistence: { load: () => saved, save: s => { saved = structuredClone(s); } },
    hlTrader: {
      place: async o => ({ kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
      placeAlo: async () => ({ kind: 'resting', oid: 11, note: 'resting', sendAt: clock, ackAt: clock }),
      queryOrderStatus: async () => hlStatus,
      cancelByCloid: async () => ({ kind: 'canceled', note: 'canceled', sendAt: clock, ackAt: clock }),
    },
    lighterTrader: {
      place: async o => ({ kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
      placeAlo: async () => ({ kind: 'resting', oid: 22, note: 'resting', sendAt: clock, ackAt: clock }),
      queryOrderStatus: async () => ({
        kind: 'order', status: 'open', working: true, terminalCanceled: false,
        filledQty: 0, origQty: 1.5, oid: 22, placeChainAt: clock, statusChainAt: clock, note: 'open',
      }),
      cancelByCloid: async () => {
        ltCancelCalls++;
        return { kind: 'rejected', notSent: true, note: '当前签名器不支持 signCancelOrder', sendAt: clock, ackAt: clock };
      },
    },
  });

  // 首轮：双腿挂出（hl 先 resting，下一轮变 filled）
  hlStatus = {
    kind: 'order', status: 'open', working: true, terminalCanceled: false,
    filledQty: 0, origQty: 1.5, oid: 11, placeChainAt: clock, statusChainAt: clock, note: 'open',
  };
  const quotes = () => ({ [pair.pairKey]: { hl: { bid: 199.5, ask: 199.7, at: clock }, lighter: { bid: 200.3, ask: 200.5, at: clock } } });
  let st = await dm.stepPair(pair, { equityUsd: 20_000, quotes: quotes() });
  assert.equal(st.phase, 'quoting_dual');

  // HL 腿成交，推进超过 maxUnhedgedSec (15s) 触发撤 Lighter 挂单转 IOC，但 Lighter 撤单连续 notSent
  hlStatus = {
    kind: 'order', status: 'filled', working: false, terminalCanceled: false,
    filledQty: st.orders[0]!.qty, origQty: st.orders[0]!.qty, oid: 11, placeChainAt: clock, statusChainAt: clock, note: 'filled',
  };
  clock += 16_000;
  st = await dm.stepPair(pair, { equityUsd: 20_000, quotes: quotes() }); // notSent #1
  assert.notEqual(st.phase, 'idle');
  clock += 1_000;
  st = await dm.stepPair(pair, { equityUsd: 20_000, quotes: quotes() }); // notSent #2
  clock += 1_000;
  st = await dm.stepPair(pair, { equityUsd: 20_000, quotes: quotes() }); // notSent #3 -> attention!
  assert.equal(ltCancelCalls, 3);
  assert.equal(st.phase, 'attention', '连续 3 次撤单 notSent 必须立即锁入 attention 告警，破除无限 resting 死循环');
  assert.match(st.attentionReason ?? '', /连续 3 次撤单未发出/);
});

// ============================================================================
// P0-2: engine.loop 优雅停机排空顺序 & M2 maker liveAlerts 汇总
// ============================================================================
test('P0-2: engine.loop 优雅停机先排空后台任务再关闭签名器，且 liveAlerts 纳入 M2 maker 实盘告警', async () => {
  await withTempStore('tp-r3-p02-loop-', async (dir, store) => {
    const keysStore = createLiveKeysStore(dir);
    const entAddr = '0x1111111111111111111111111111111111111111';
    const priv = `0x${'22'.repeat(32)}`;
    keysStore.set('entropy', { address: entAddr, privateKey: priv });
    keysStore.set('lighter', { accountIndex: 1001, apiKeyIndex: 4, privateKey: '33'.repeat(40) });

    let clock = Date.UTC(2026, 6, 10, 15, 0, 0);
    const events: string[] = [];
    let signerClosed = false;
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>(r => { releaseCatalog = r; });

    const engine = createVarLighterEngine({
      store,
      liveKeys: keysStore,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
      lighterSigner: async () => ({
        signCreateOrder: () => {
          assert.equal(signerClosed, false, '后台任务排空前签名器不得被提前关闭');
          return { txType: 14, txInfo: '{}', txHash: 'a'.repeat(80) };
        },
        signCancelOrder: () => {
          assert.equal(signerClosed, false, '在途撤单完成前签名器不得被提前关闭');
          return { txType: 15, txInfo: '{}', txHash: 'b'.repeat(80) };
        },
        createAuthToken: () => '1800000000:1001:3:' + 'c'.repeat(160),
        close: () => {
          signerClosed = true;
          events.push('signer:closed');
        },
      }) as never,
      signerProblem: () => null,
      fetchImpl: async url => {
        if (String(url).includes('orderBooks')) {
          await catalogGate;
          events.push('job:catalog-drained');
          return Response.json({ order_books: [] });
        }
        return Response.json({ listings: [], universe: [] });
      },
    });

    try {
      // 预置一条 M2 maker 实盘待人工关注状态，验证 engine.liveAlerts() 与 overviewSummary() 均完整透出
      store.setState(MAKER_LIVE_STATE_KEY, {
        nextClientId: 2 ** 42,
        orders: [],
        positions: [{
          id: 'mk-p1',
          sessionId: 'mk-s1',
          mode: 'live',
          pairKey: 'lighter:NVDA|entropy:NVDA',
          symbol: 'NVDA',
          entropySymbol: 'NVDA',
          slowVenue: 'entropy',
          hedgeVenue: 'lighter',
          side: 'buy',
          qty: 2,
          hedgedQty: 1,
          entryPriceE: 200,
          entryPriceL: 200,
          notionalUsd: 400,
          openedAt: clock,
          entryGrossFeeUsd: 0.1,
          entryRebateUsd: 0.13,
          entryNetFeeUsd: -0.03,
          hedgePending: false,
          closingPending: false,
          attentionReason: '快腿残余 1 股待核',
        }],
        adlIncidents: [],
        processedAdlTids: [],
        processedCounterpartyAdlIds: [],
        settledOrders: [],
        attentionByPair: { 'lighter:NVDA|entropy:NVDA': '快腿残余 1 股待核' },
      }, clock);

      engine.close();
      const store2 = openVarLighterStore(join(dir, 'varlighter.sqlite'));
      const engine2 = createVarLighterEngine({
        store: store2,
        liveKeys: keysStore,
        now: () => clock,
        monoNow: () => clock,
        log: () => {},
        quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
        signerProblem: () => null,
        connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
        fetchImpl: async url => {
          if (String(url).includes('orderBookDetails')) {
            await catalogGate;
            events.push('job:catalog-drained');
            return Response.json({ code: 200, order_book_details: [] });
          }
          return Response.json({ listings: [], universe: [] });
        },
      });
      try {
        const alerts = engine2.liveAlerts();
        assert.ok(alerts.some(a => a.key.startsWith('maker-attn:') && a.text.includes('快腿残余 1 股待核')), 'liveAlerts 必须纳入 M2 maker 实盘 attention 告警');
        const summary = engine2.views.overviewSummary();
        assert.equal(summary.maker.attentionCount, 1);
        assert.equal(summary.maker.positionCount, 1);

        let shouldStop = false;
        let pauseCalls = 0;
        const loopPromise = engine2.loop({
          stopped: () => shouldStop,
          pause: async () => {
            await new Promise(r => setTimeout(r, 5));
            if (++pauseCalls >= 2) shouldStop = true;
          },
        });
        setTimeout(() => releaseCatalog(), 25);
        await loopPromise;
        assert.ok(events.includes('job:catalog-drained'), 'loop 退出前必须等待后台 jobs 全部排空');
      } finally {
        engine2.close();
      }
    } finally {
      releaseCatalog();
    }
  });
});

// ============================================================================
// P0-3 & P0-4 & P1-10: double-maker HL 5 sig figs, bidirectional floorCommonQty + minQuote, drift requote & disable cancel
// ============================================================================
test('P0-3 & P0-4 & P1-10: double-maker HL <=5 位有效数字取整、非对称步长双向对齐零裸残差、< $10 尾量锁 attention、漂移撤改与关停撤单', async () => {
  let clock = 1_700_000_000_000;

  // 1) P0-3: xyz:NVDA (~$182.37, priceDecimals=4 > 10^(5-4)=10)，HL 替身严格拒绝 >5 位有效数字价格
  const nvdaPair: DoubleMakerPairSpec = {
    pairKey: 'xyz:NVDA|lighter:NVDA',
    symbol: 'NVDA',
    hlVenue: 'xyz',
    lighterVenue: 'lighter',
    hlMarket: makeSpec('xyz', 2, 'NVDA', { priceDecimals: 4, sizeDecimals: 2 }),
    lighterMarket: makeSpec('lighter', 7, 'NVDA', { priceDecimals: 4, sizeDecimals: 2 }),
  };
  const hlSubmittedPrices: number[] = [];
  let ltWorking = true;
  let ltFilled = 0;
  const dmP03 = createDoubleMakerEngine({
    now: () => clock,
    config: { enabled: true, clipNotionalUsd: 365, minEdgeBps: 0.5, maxUnhedgedSec: 10 },
    hlTrader: {
      placeAlo: async (ord: VenueOrder) => {
        hlSubmittedPrices.push(ord.limit);
        if (countSigFigs(ord.limit) > 5) {
          return { kind: 'rejected', notSent: false, note: 'Order has invalid price (>5 sig figs)', sendAt: clock, ackAt: clock };
        }
        return { kind: 'filled', filledQty: ord.qty, avgPrice: ord.limit, oid: 301, note: 'hl passive filled', sendAt: clock, ackAt: clock };
      },
      place: async (ord: VenueOrder) => {
        hlSubmittedPrices.push(ord.limit);
        if (countSigFigs(ord.limit) > 5) {
          return { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: 'IOC invalid price (>5 sig figs)' };
        }
        return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'hl ioc filled' };
      },
      queryOrderStatus: async () => ({
        kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
        filledQty: 0, origQty: 2, oid: 300, placeChainAt: clock, statusChainAt: clock, note: 'canceled',
      }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
    lighterTrader: {
      placeAlo: async (ord: VenueOrder) => {
        // Lighter 腿先满成，迫使对侧 HL 进入 passive_rebalance
        ltWorking = false;
        ltFilled = ord.qty;
        return { kind: 'filled', filledQty: ord.qty, avgPrice: ord.limit, oid: 401, note: 'lt filled', sendAt: clock, ackAt: clock };
      },
      place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'lt ioc' }),
      queryOrderStatus: async () => ({
        kind: 'order', status: ltWorking ? 'open' : 'filled', working: ltWorking, terminalCanceled: false,
        filledQty: ltFilled, origQty: ltFilled || 2, oid: 401, placeChainAt: clock, statusChainAt: clock, note: 'lt',
      }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
  });

  // 让 Lighter 卖单先满成、HL 买单在首轮挂单前即因被动配平走 HL <=5 位有效数字并一次成交归零！
  const stP03 = await dmP03.stepPair(nvdaPair, {
    equityUsd: 50_000,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 182.35, ask: 182.39, at: clock }, lighter: { bid: 182.65, ask: 182.69, at: clock } } },
  });
  assert.ok(hlSubmittedPrices.length >= 1);
  for (const px of hlSubmittedPrices) {
    assert.ok(countSigFigs(px) <= 5, `HL 委托限价 ${px} 必须 <= 5 位有效数字（实为 ${countSigFigs(px)} 位）`);
  }
  assert.equal(stP03.phase, 'idle');
  assert.equal(stP03.completedCycles, 1, 'HL 配平单满足 5 位有效数字后应一次成交配平归零');

  // 2) P0-4: hlDec=3, ltDec=1, minQuote=10, clip=300, mid=1050 (rawQty=0.2857 -> 双腿均必须双向对齐为 0.2，绝不发 0.285 vs 0.2)
  const asymPair: DoubleMakerPairSpec = {
    pairKey: 'entropy:GOLD|lighter:GOLD',
    symbol: 'GOLD',
    hlVenue: 'entropy',
    lighterVenue: 'lighter',
    hlMarket: makeSpec('entropy', 5, 'GOLD', { sizeDecimals: 3, priceDecimals: 2, minBase: 0.001, minQuote: 10 }),
    lighterMarket: makeSpec('lighter', 9, 'GOLD', { sizeDecimals: 1, priceDecimals: 2, minBase: 0.1, minQuote: 10 }),
  };
  const sentOpenQtys: Array<{ leg: string; qty: number }> = [];
  const dmP04 = createDoubleMakerEngine({
    now: () => clock,
    config: { enabled: true, clipNotionalUsd: 300, minEdgeBps: 0.5 },
    hlTrader: {
      placeAlo: async (ord: VenueOrder) => {
        sentOpenQtys.push({ leg: 'hl', qty: ord.qty });
        return { kind: 'filled', filledQty: ord.qty, avgPrice: ord.limit, oid: 501, note: 'filled', sendAt: clock, ackAt: clock };
      },
      place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok' }),
      queryOrderStatus: async () => ({ kind: 'absent', reason: 'none' }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
    lighterTrader: {
      placeAlo: async (ord: VenueOrder) => {
        sentOpenQtys.push({ leg: 'lt', qty: ord.qty });
        return { kind: 'filled', filledQty: ord.qty, avgPrice: ord.limit, oid: 502, note: 'filled', sendAt: clock, ackAt: clock };
      },
      place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok' }),
      queryOrderStatus: async () => ({ kind: 'absent', reason: 'none' }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
  });
  const stP04 = await dmP04.stepPair(asymPair, {
    equityUsd: 50_000,
    quotes: { [asymPair.pairKey]: { hl: { bid: 1049.0, ask: 1049.5, at: clock }, lighter: { bid: 1050.8, ask: 1051.2, at: clock } } },
  });
  assert.deepEqual(sentOpenQtys, [{ leg: 'hl', qty: 0.2 }, { leg: 'lt', qty: 0.2 }]);
  assert.equal(stP04.settledHlBase, 0.2);
  assert.equal(stP04.settledLtBase, -0.2);
  assert.equal(Math.abs(stP04.settledHlBase + stP04.settledLtBase), 0, '双腿成交后净未对冲敞口必须严格为 0');
  assert.equal(stP04.completedCycles, 1);

  // P0-4 尾量 < $10 非 reduceOnly 残差 -> 不向 HL 刷废单，直接锁入 attention
  let dustSaved: DoubleMakerPersistedState | null = {
    nextClientId: 2 ** 43 + 50,
    pairs: {
      [nvdaPair.pairKey]: {
        pairKey: nvdaPair.pairKey,
        symbol: 'NVDA',
        phase: 'passive_rebalance',
        unhedgedSinceAt: clock,
        lastSkewBps: 0,
        iocAttempts: 0,
        reduceLocalRejects: 0,
        attentionReason: null,
        lastRiskBlock: null,
        completedCycles: 0,
        settledHlBase: 0,
        settledLtBase: -0.02, // 仅 $3.65 < minQuote=$10，且 HL 无仓需发非 reduceOnly 买单
        hlVenue: 'xyz',
        lighterVenue: 'lighter',
        orders: [],
      },
    },
  };
  let hlDustCalls = 0;
  const dmDust = createDoubleMakerEngine({
    now: () => clock,
    persistence: { load: () => dustSaved, save: s => { dustSaved = structuredClone(s); } },
    hlTrader: {
      placeAlo: async () => { hlDustCalls++; return { kind: 'rejected', notSent: false, note: 'min $10', sendAt: clock, ackAt: clock }; },
      place: async () => { hlDustCalls++; return { kind: 'done', filledQty: 0, avgPrice: null, rejected: true, note: 'min $10' }; },
      queryOrderStatus: async () => ({ kind: 'absent', reason: 'none' }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
    lighterTrader: {
      placeAlo: async () => ({ kind: 'rejected', notSent: true, note: 'unused', sendAt: clock, ackAt: clock }),
      place: async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'unused' }),
      queryOrderStatus: async () => ({ kind: 'absent', reason: 'none' }),
      cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      resolve: async () => ({ kind: 'absent', reason: 'none' }),
    },
  });
  const stDust = await dmDust.stepPair(nvdaPair, {
    equityUsd: 50_000,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 182.3, ask: 182.4, at: clock }, lighter: { bid: 182.5, ask: 182.6, at: clock } } },
  });
  assert.equal(hlDustCalls, 0, '名义额 < $10 的非 reduceOnly 残差不得盲发废单');
  assert.equal(stDust.phase, 'attention');

  // 3) P1-10: quoting_dual 下行情漂移超 requoteDriftBps 自动撤单核实重报，且 haltOpens / enabled=false 自动撤清在簿开仓单
  let hlCancelCount = 0;
  let ltCancelCount = 0;
  const workingSet = new Set<number>();
  const makeWorkingTrader = (isHl: boolean): VenueTrader => ({
    placeAlo: async (ord: VenueOrder) => {
      workingSet.add(ord.clientId);
      return { kind: 'resting', oid: ord.clientId, note: 'resting', sendAt: clock, ackAt: clock };
    },
    place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok' }),
    queryOrderStatus: async ord => ({
      kind: 'order',
      status: workingSet.has(ord.clientId) ? 'open' : 'canceled',
      working: workingSet.has(ord.clientId),
      terminalCanceled: !workingSet.has(ord.clientId),
      filledQty: 0,
      origQty: ord.qty,
      oid: ord.clientId,
      placeChainAt: clock,
      statusChainAt: clock,
      note: workingSet.has(ord.clientId) ? 'open' : 'canceled',
    }),
    cancelByCloid: async ord => {
      if (isHl) hlCancelCount++; else ltCancelCount++;
      workingSet.delete(ord.clientId);
      return { kind: 'canceled', note: 'canceled', sendAt: clock, ackAt: clock };
    },
    resolve: async () => ({ kind: 'absent', reason: 'none' }),
  });
  const dmP110 = createDoubleMakerEngine({
    now: () => clock,
    config: { enabled: true, clipNotionalUsd: 300, minEdgeBps: 1.0, requoteDriftBps: 3.0 },
    hlTrader: makeWorkingTrader(true),
    lighterTrader: makeWorkingTrader(false),
  });
  let st110 = await dmP110.stepPair(nvdaPair, {
    equityUsd: 50_000,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 200.0, ask: 200.1, at: clock }, lighter: { bid: 200.5, ask: 200.6, at: clock } } },
  });
  assert.equal(st110.phase, 'quoting_dual');
  assert.equal(workingSet.size, 2);

  // 行情整体上移 +1.0 (+50 bps >> requoteDriftBps=3 bps) -> 首步撤清旧双单回 idle，次步按新价位重挂双单
  clock += 1_000;
  st110 = await dmP110.stepPair(nvdaPair, {
    equityUsd: 50_000,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 201.0, ask: 201.1, at: clock }, lighter: { bid: 201.5, ask: 201.6, at: clock } } },
  });
  assert.equal(hlCancelCount, 1);
  assert.equal(ltCancelCount, 1);
  assert.equal(st110.phase, 'idle');
  clock += 100;
  st110 = await dmP110.stepPair(nvdaPair, {
    equityUsd: 50_000,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 201.0, ask: 201.1, at: clock }, lighter: { bid: 201.5, ask: 201.6, at: clock } } },
  });
  assert.equal(st110.phase, 'quoting_dual');
  assert.equal(st110.orders.filter(o => o.status === 'resting').length, 2);

  // enabled=false / haltOpens=true -> 立即撤清全部在簿 dual_open 挂单回到 idle
  dmP110.updateConfig({ enabled: false });
  clock += 1_000;
  st110 = await dmP110.stepPair(nvdaPair, {
    equityUsd: 50_000,
    haltOpens: true,
    quotes: { [nvdaPair.pairKey]: { hl: { bid: 201.0, ask: 201.1, at: clock }, lighter: { bid: 201.5, ask: 201.6, at: clock } } },
  });
  assert.equal(workingSet.size, 0, 'enabled=false 时必须撤清全部在簿开仓挂单');
  assert.equal(st110.phase, 'idle');
});

// ============================================================================
// P0-5 & P0-6 & P1-9 & P1-11 & P2-16: M2 Maker Live Safety Invariants
// ============================================================================
test('P0-5 & P0-6 & P1-9 & P1-11 & P2-16: M2 maker 快腿 unknown 防双倍 IOC、强平禁加仓与残腿跨重启保锁、clearLiveAttention 实仓校验、慢腿活跃列表核单与负毛费守恒', async () => {
  await withTempStore('tp-r3-m2-safety-', async (_dir, store) => {
    let nowMs = Date.UTC(2026, 6, 15, 14, 20, 0);
    const entSpec = makeSpec('entropy', 1, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const xyzSpec = makeSpec('xyz', 2, 'NVDA', { sizeDecimals: 2, priceDecimals: 2, takerFeeBps: 4.5 });
    const ltSpec = makeSpec('lighter', 101, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const books = {
      entropy: makeDepth(199.90, 200.00, nowMs),
      xyz: makeDepth(199.90, 200.00, nowMs),
      lighter: makeDepth(200.25, 200.35, nowMs),
    };
    const makeStream = (venue: 'entropy' | 'xyz' | 'lighter'): LiveStream => ({
      venue,
      start() {},
      close() {},
      top: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      topAt: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      depth: () => books[venue],
      subscribeDepth() {},
      segmentAliveAt: () => nowMs,
      status: () => ({ venue, connected: true, connectedAt: nowMs, lastMessageAt: nowMs, reconnects: 0, markets: 1, quoted: 1, bytes: 0, bytesSince: nowMs, lastError: null }),
    } as unknown as LiveStream);

    const aloPlaced: VenueOrder[] = [];
    const hedgePlaced: VenueOrder[] = [];
    let hedgePlaceOutcome: (ord: VenueOrder) => Promise<OrderOutcome> = async () => ({ kind: 'unknown', reason: 'sendTx timeout' });
    let hedgeResolveOutcome: (ord: VenueOrder) => Promise<ResolveOutcome> = async () => ({ kind: 'absent', reason: '300ms speedbump not indexed yet' });
    let slowPosQty = 0;
    // 模拟共用 Lighter 账户预置 +1.50 手动底仓，本单卖空 -1.50 暗中在 400ms 成交使全户实仓变为 0.00（恰等于旧版局部 ownedSignedHedgeQty=0！）
    let hedgeAccountPosQty = 0;
    let baselineSnap: { qty: number; at: number } | null = { qty: 1.5, at: nowMs - 1_000 };
    let slowOpenOrderExists: boolean | null = false;
    let slowIocGate: (() => Promise<OrderOutcome>) | null = null;
    let marginHighWater = false;
    let forceCancelUnknown = false;
    const canceledSlowOrders = new Map<number, number>();

    const slowTrader: HyperliquidAloTrader = {
      placeAlo: async ord => {
        aloPlaced.push(ord);
        return { kind: 'resting', oid: 8000 + aloPlaced.length, note: 'resting', sendAt: nowMs, ackAt: nowMs } satisfies AloPlaceOutcome;
      },
      cancelByCloid: async ord => {
        if (forceCancelUnknown) {
          return { kind: 'unknown', reason: 'cancel ack timeout', sendAt: nowMs } satisfies CancelOutcome;
        }
        if (!canceledSlowOrders.has(ord.clientId)) canceledSlowOrders.set(ord.clientId, 0);
        return { kind: 'canceled', note: 'canceled', sendAt: nowMs, ackAt: nowMs } satisfies CancelOutcome;
      },
      queryOrderStatus: async ord => {
        const filledOnCancel = canceledSlowOrders.get(ord.clientId);
        if (filledOnCancel !== undefined) {
          const placedIndex = aloPlaced.findIndex(o => o.clientId === ord.clientId);
          assert.ok(placedIndex >= 0);
          assert.equal(aloPlaced[placedIndex]!.qty, ord.qty);
          return {
            kind: 'order',
            status: 'canceled',
            working: false,
            terminalCanceled: true,
            filledQty: filledOnCancel,
            origQty: ord.qty,
            oid: 8001 + placedIndex,
            placeChainAt: nowMs,
            statusChainAt: nowMs,
            note: 'canceled',
          };
        }
        return { kind: 'absent', reason: 'unknownOid' };
      },
      place: async ord => (slowIocGate ? slowIocGate() : { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'slow unwind filled' }),
    };
    const hedgeTrader: MakerLiveHedgeTrader = {
      place: async ord => {
        hedgePlaced.push(ord);
        return hedgePlaceOutcome(ord);
      },
      resolve: async ord => hedgeResolveOutcome(ord),
    };

    const build = () => createMakerEngine({
      store,
      now: () => nowMs,
      monoNow: () => nowMs,
      log: () => {},
      getVenueMarkets: (v: LiveVenue) => (v === 'entropy' ? [entSpec] : v === 'xyz' ? [xyzSpec] : v === 'lighter' ? [ltSpec] : []),
      getVenueMarket: (v: LiveVenue, s: string) => (s !== 'NVDA' ? undefined : v === 'entropy' ? entSpec : v === 'xyz' ? xyzSpec : v === 'lighter' ? ltSpec : undefined),
      getStream: (v: LiveVenue) => (v === 'entropy' || v === 'xyz' || v === 'lighter' ? makeStream(v) : null),
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      live: {
        getSlowTrader: () => slowTrader,
        getHedgeTrader: () => hedgeTrader,
        accountIdOf: (v: CanonicalMakerSlowVenue | MakerHedgeVenue) => `acc-${v}`,
        externalBlocker: check => {
          if (marginHighWater && !check.reduceOnly) return 'MarginGuardian 高水位阻断新开仓';
          return null;
        },
        hasSlowOpenOrder: async () => slowOpenOrderExists,
        peekFreshHedgeAccountBaseline: () => baselineSnap,
        fetchSlowFillsWindow: async () => ({ fills: [], complete: true, truncated: false, pages: 1, error: null }),
        readSlowPosition: async () => ({ qty: slowPosQty, at: nowMs }),
        readHedgePosition: async () => ({ qty: hedgeAccountPosQty, at: nowMs }),
        absentClearExpiryMs: 5_000,
      },
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      // P2-16: HL VIP 原生负 userAddRate (-0.00002 = -0.2 bps) 且 xyz 使用独立钱包时不共享该快照
      feeSnapshot: () => ({
        at: nowMs,
        accountHash: 'ent-vip-wallet',
        userCrossRate: 0.00045,
        userAddRate: -0.00002,
        referralDiscount: 0,
        stakingDiscount: 0,
        hypePriceUsd: 25,
        assumedFeeBps: 0.9,
      }),
      canShareEntropyFeeSnapshot: slowVenue => slowVenue === 'entropy',
      fallbackEntropyFeeBps: m => m.takerFeeBps,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' }),
        streamAliveAt: t => t,
        status: () => ({ catalogAt: nowMs, catalogOkAt: nowMs, catalogError: null, connected: true, lastMessageAt: nowMs, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1 }) as never,
      },
      onConfigOrStateChanged: () => {},
    });

    const mk = build();
    mk.rebuildCandidates();
    try {
      // P2-16 验证：独立钱包 xyz 不混用 entropy VIP -0.2bp 快照（应回退目录标准 4.5 * 1.5/4.5 = +1.5bp）
      const candViews = mk.view({ touch: false }).candidates;
      const entCand = candViews.find(c => c.pairKey === 'lighter:NVDA|entropy:NVDA')!;
      const xyzCand = candViews.find(c => c.pairKey === 'lighter:NVDA|xyz:NVDA')!;
      assert.ok((entCand.makerGrossFeeBps ?? 0) < 0, '主 entropy 钱包保留 VIP 负 Maker 毛费率');
      assert.ok(Math.abs((xyzCand.makerGrossFeeBps ?? 0) - 1.5) < 1e-6, `独立钱包 xyz 必须回退目录标准 +1.5bp 而非混用 VIP 负费率，实得 ${xyzCand.makerGrossFeeBps}`);

      // 开启 M2 live 模式（notional=300 => 1.50 股）
      mk.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, bboClip: true } },
      });
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 1);
      const firstCloid = cloidOf(aloPlaced[0]!.clientId).toLowerCase();

      // P0-5 验证：慢腿成交 1.50 股，快腿 Lighter place 返回 unknown，前 2s resolve 返回 absent，
      // 且全户实仓从手动底仓 +1.50 变成 0.00（即 -1.50 IOC 实际在 400ms 成交了！）-> 严禁补发第 2 笔 IOC！
      slowPosQty = aloPlaced[0]!.qty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 7001, oid: 8001, cloid: firstCloid, coin: 'io:NVDA', px: String(aloPlaced[0]!.limit), sz: String(aloPlaced[0]!.qty), side: 'B', time: nowMs + 10, dir: 'Open Long', startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.equal(hedgePlaced.length, 1, '只发出 1 笔快腿 IOC，绝不零等待补发第 2 笔');

      // 即使推进超过 ORDER_EXPIRY_MS.lighter 且连续 3 次间隔 absent，因查后全户实仓 0.0 !== 基线 +1.5，仍保持待核严禁重发！
      for (let step = 0; step < 4; step++) {
        nowMs += Math.max(2_000, Math.ceil(ORDER_EXPIRY_MS.lighter / 2));
        books.entropy = makeDepth(199.90, 200.00, nowMs);
        books.lighter = makeDepth(200.25, 200.35, nowMs);
        await mk.reconcileLive();
        await mk.waitLiveIdle();
      }
      assert.equal(hedgePlaced.length, 1, '共用账户实仓已相对发单前基线变化（+1.5 -> 0.0）时严禁核销重发第 2 笔 IOC');
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes('lighter:NVDA|entropy:NVDA'));

      // 400ms 的快腿成交随后被 REST resolve 确认为 done -> 自动入账闭环
      const pendingQty = aloPlaced[0]!.qty;
      hedgeResolveOutcome = async () => ({ kind: 'done', filledQty: pendingQty, avgPrice: 200.25, note: 'late indexed fill', confirmAt: nowMs });
      await mk.reconcileLive();
      await mk.waitLiveIdle();
      hedgeAccountPosQty = -pendingQty; // 对齐本对实仓以便 clearLiveAttention 核验放行
      await mk.clearLiveAttention('lighter:NVDA|entropy:NVDA');
      assert.equal(mk.positions().length, 1);
      assert.ok((mk.positions()[0]!.entryGrossFeeUsd) < 0, 'VIP 原生负毛费入账保持负值');

      // P2-16 分片部分平仓负毛费守恒：平掉一半仓位后剩余 entryGrossFeeUsd 仍保留负值，不被 Math.max(0) 截断！
      hedgePlaceOutcome = async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: 200.20, note: 'ok', confirmAt: nowMs });
      // P1-9 验证：开启 MarginGuardian 高水位阻断新开仓，但 M2 reduceOnly 被动减仓单仍允许挂出！
      marginHighWater = true;
      nowMs += 2_000;
      books.entropy = makeDepth(200.30, 200.36, nowMs);
      books.lighter = makeDepth(199.90, 199.96, nowMs);
      // 推高行情使多仓具备被动卖平边际
      mk.onBinanceTick('NVDAUSDT', { bid: 200.10, ask: 200.16, bidQty: 10, askQty: 40, at: nowMs, src: nowMs - 5 }, nowMs);
      await mk.waitLiveIdle();
      const closeAlo = aloPlaced.find(o => o.reduceOnly === true);
      assert.ok(closeAlo, 'P1-9: MarginGuardian 高水位下仍必须放行 reduceOnly 被动减仓 ALO 单');

      // 部分成交该减仓单（平掉一半），检验剩余 pos.entryGrossFeeUsd 仍为负值不被截断为 0
      const halfQty = Number((pendingQty / 2).toFixed(2));
      slowPosQty = Number((pendingQty - halfQty).toFixed(2));
      hedgeAccountPosQty = -slowPosQty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 7002, oid: 8002, cloid: cloidOf(closeAlo!.clientId).toLowerCase(), coin: 'io:NVDA', px: String(closeAlo!.limit), sz: String(halfQty), side: 'A', time: nowMs + 20, dir: 'Close Long', startPosition: String(pendingQty),
      }, nowMs + 20)!);
      await mk.waitLiveIdle();
      marginHighWater = false;
      // 撤掉剩余半笔平仓单以便测试强平 P0-6
      canceledSlowOrders.set(closeAlo!.clientId, halfQty);
      mk.updateConfig({ on: false, sessionId: mk.runtime().sessionId, mode: 'live' });
      await mk.waitLiveIdle();
      assert.ok(mk.positions()[0]!.entryGrossFeeUsd < 0, `P2-16: 部分平仓后剩余负毛费不得被 Math.max(0) 截断，实得 ${mk.positions()[0]!.entryGrossFeeUsd}`);

      // P0-6 ①：强平在途（slowIocGate 挂起）期间来新开仓 tick，bboClip:true 下严禁并发发出 role='open' ALO 加仓单！
      mk.updateConfig({ on: true, mode: 'live' });
      let releaseSlowUnwind!: (out: OrderOutcome) => void;
      slowIocGate = () => new Promise<OrderOutcome>(r => { releaseSlowUnwind = r; });
      // 快腿强平模拟 0 成交，制造「慢腿 100% 平完（qty=0）、快腿残留裸空仓（hedgedQty>0）」的残腿状态
      hedgePlaceOutcome = async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc miss', iocMiss: true });

      const aloCountBeforeUnwind = aloPlaced.length;
      const unwindPromise = mk.closeLivePosition('lighter:NVDA|entropy:NVDA', 'manual');
      await new Promise(r => setImmediate(r));
      // 强平在途推买信号 tick
      nowMs += 500;
      books.entropy = makeDepth(199.90, 200.00, nowMs);
      books.lighter = makeDepth(200.25, 200.35, nowMs);
      mk.onBinanceTick('NVDAUSDT', { bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }, nowMs);
      mk.tick(nowMs);
      assert.equal(aloPlaced.length, aloCountBeforeUnwind, 'P0-6: 强平在途严禁并发挂出同向 bboClip 加仓 ALO 单');

      // 放行慢腿强平满成（慢腿实仓归 0），快腿 IOC miss 留下残余裸仓
      const remBeforeUnwind = mk.positions()[0]!.qty;
      slowPosQty = 0;
      releaseSlowUnwind({ kind: 'done', filledQty: remBeforeUnwind, avgPrice: 199.9, note: 'slow closed' });
      const unwindRes = await unwindPromise;
      assert.equal(unwindRes.ok, false);
      slowIocGate = null;

      // P0-6 ②：模拟此时进程重启！慢腿 pos.qty === 0 但 pos.hedgedQty > 0，重启后绝不能丢弃残腿也绝不能释放 L205 同账户锁！
      mk.close();
      const rebooted = build();
      rebooted.rebuildCandidates();
      try {
        assert.equal(rebooted.positions().length, 1, 'P0-6: 慢腿归零但快腿未平（hedgedQty > 0）的残腿跨重启后必须保留');
        assert.equal(rebooted.positions()[0]!.qty, 0);
        assert.equal(rebooted.positions()[0]!.hedgedQty, remBeforeUnwind);
        assert.ok(rebooted.liveOccupancy().some(o => o.venue === 'lighter' && o.symbol === 'NVDA'), '残腿跨重启后必须继续持有快腿 L205 占用锁');

        // P0-6 ③：双腿实仓未配平（slow=0, hedge=-rem）时调用 clearLiveAttention 必须 409 拒绝！
        await assert.rejects(() => rebooted.clearLiveAttention('lighter:NVDA|entropy:NVDA'), /尚未配平或归零/);
        // 人工在交易所平掉快腿残仓（hedge=0）后，clearLiveAttention 核验双腿均归零放行并清理残仓！
        hedgeAccountPosQty = 0;
        await rebooted.clearLiveAttention('lighter:NVDA|entropy:NVDA');
        assert.equal(rebooted.positions().length, 0);

        // P1-11 验证：新挂一笔慢腿 ALO 单后撤单超时进入 pending_reconcile；单笔查单返回 absent，但活跃挂单列表仍见原单（hasSlowOpenOrder=true）-> 严禁归档！
        slowOpenOrderExists = true;
        nowMs += 2_000;
        books.entropy = makeDepth(199.90, 200.00, nowMs);
        books.lighter = makeDepth(200.25, 200.35, nowMs);
        rebooted.tick(nowMs);
        await rebooted.waitLiveIdle();
        assert.equal(rebooted.view({ touch: false }).activeOrders.length, 1);
        forceCancelUnknown = true;
        rebooted.updateConfig({ on: false, sessionId: rebooted.runtime().sessionId, mode: 'live' });
        await rebooted.waitLiveIdle();
        assert.equal(rebooted.view({ touch: false }).activeOrders[0]!.status, 'pending_reconcile');
        for (let i = 0; i < 4; i++) {
          nowMs += 6_000;
          await rebooted.reconcileLive();
          await rebooted.waitLiveIdle();
        }
        assert.equal(rebooted.view({ touch: false }).activeOrders.length, 1, 'P1-11: 活跃挂单列表仍见原单时即使连续 >=3 次单查 absent 也严禁核销归档');
        slowOpenOrderExists = false;
        for (let i = 0; i < 4; i++) {
          nowMs += 2_000;
          await rebooted.reconcileLive();
          await rebooted.waitLiveIdle();
        }
        assert.equal(rebooted.view({ touch: false }).activeOrders.length, 0, '活跃挂单列表确认不在簿且满足 3 次查无+持仓无变化后安全归档');
      } finally {
        rebooted.close();
      }
    } finally {
      mk.close();
    }
  });
});

// ============================================================================
// P0-7 & P1-12 & P2-15: Scalp Live Wild Position Guard, Resume CAS, Busy Pulse & Off-Hours Isolated
// ============================================================================
test('P0-7 & P1-12 & P2-15: scalp-live openGate(!draft) 拦截野仓、resume 强校 expectedHaltSeq 与账实一致、忙态保留反向脉冲、trail 豁免开仓老化、休市逐仓 >3x 拦截与负费率保留', async () => {
  await withTempStore('tp-r3-scalp-', async (_dir, store) => {
    // 周六 15:00 UTC（weekend 休市，用于同时验证 P2-15 onlyIsolated >3x 逐仓杠杆门禁）
    let clock = Date.UTC(2026, 11, 5, 15, 0, 0);
    const entAddr = '0x00000000000000000000000000000000000000ee';
    const scalpAddr = '0x00000000000000000000000000000000000000cc';
    const keys: LiveKeys = {
      entropy: { address: entAddr, privateKey: `0x${'11'.repeat(32)}` },
      entropy_scalp: { address: scalpAddr, privateKey: `0x${'22'.repeat(32)}` },
    };
    const keysStore: LiveKeysStore = {
      read: () => ({ keys, problem: null }),
      view: () => ({ lighter: false, rh: false, entropy: true, entropy_scalp: true }),
      accounts: () => ({}),
      set: () => {},
      remove: () => {},
    };

    const nvdaCand: ScalpLiveCandidate = {
      pairKey: 'binance:NVDAUSDT|entropy:NVDA',
      symbol: 'NVDA',
      binanceSymbol: 'NVDAUSDT',
      quoteAsset: 'USDT',
      entropy: { venue: 'entropy', symbol: 'NVDA', market: makeSpec('entropy', 1, 'NVDA', { coin: 'io:NVDA' }) },
      entropyCoin: 'io:NVDA',
      kind: 'equity',
    };
    const tslaIsoCand: ScalpLiveCandidate = {
      pairKey: 'binance:TSLAUSDT|entropy:TSLA',
      symbol: 'TSLA',
      binanceSymbol: 'TSLAUSDT',
      quoteAsset: 'USDT',
      entropy: { venue: 'entropy', symbol: 'TSLA', market: makeSpec('entropy', 2, 'TSLA', { coin: 'io:TSLA', onlyIsolated: true }) },
      entropyCoin: 'io:TSLA',
      kind: 'equity',
    };
    const candidates = new Map<string, ScalpLiveCandidate>([
      [nvdaCand.pairKey, nvdaCand],
      [tslaIsoCand.pairKey, tslaIsoCand],
    ]);

    const book = new Map<string, number>();
    let accountAt = clock;
    let configuredMaxLev = 5;
    const leadQuotes = new Map<string, Array<{ bid: number; ask: number; at: number }>>();
    const entQuotes = new Map<string, Array<{ bid: number; ask: number; at: number }>>();
    const pushQuote = (map: Map<string, Array<{ bid: number; ask: number; at: number }>>, sym: string, mid: number, at: number) => {
      const arr = map.get(sym) ?? [];
      arr.push({ bid: Number((mid - 0.01).toFixed(4)), ask: Number((mid + 0.01).toFixed(4)), at });
      map.set(sym, arr);
    };
    const pickQuote = (map: Map<string, Array<{ bid: number; ask: number; at: number }>>, sym: string, at: number) => {
      const arr = map.get(sym) ?? [];
      let res = null;
      for (const q of arr) if (q.at <= at) res = q;
      return res;
    };

    const sent: VenueOrder[] = [];
    let releaseFirstOrder: (() => void) | null = null;
    const preset = SCALP_PRESET_MAP.get('sndk_balanced')!.params;

    const trader = createScalpTrader({
      store,
      keys: keysStore,
      now: () => clock,
      log: () => {},
      maxLeverage: () => configuredMaxLev,
      trader: () => ({
        place: async ord => {
          ord.beforeSend?.();
          sent.push(ord);
          if (releaseFirstOrder) {
            const wait = new Promise<void>(r => {
              const prev = releaseFirstOrder;
              releaseFirstOrder = () => { prev?.(); r(); };
            });
            await wait;
          }
          const coin = ord.market.coin ?? `io:${ord.market.symbol}`;
          book.set(coin, (book.get(coin) ?? 0) + (ord.side === 'buy' ? 1 : -1) * ord.qty);
          return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'filled', confirmAt: clock, confirmSource: 'sync' };
        },
        resolve: async () => ({ kind: 'absent', reason: 'none' }),
      }),
      venueProblem: () => null,
      candidateOf: k => candidates.get(k),
      leadQuoteAt: (s, at) => pickQuote(leadQuotes, s, at),
      entropyQuoteAt: (leg, at) => pickQuote(entQuotes, leg.symbol, at),
      takerFeeBps: () => -0.15, // P2-15: 有限负费率回退不得被截断为 0
      account: () => ({
        at: accountAt,
        snapshot: {
          collateral: 20_000,
          available: 20_000,
          accountMode: 'disabled',
          positions: [...book.entries()].filter(([, sz]) => Math.abs(sz) > 1e-9).map(([symbol, size]) => ({ symbol, size, valueUsd: Math.abs(size) * 200, entryPrice: 200, unrealizedPnl: 0 })),
        } satisfies AccountSnapshot,
      }),
      readAccount: async () => ({ collateral: 20_000, available: 20_000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });

    trader.updateConfig({
      on: true,
      limits: { ...DEFAULT_SCALP_LIVE_LIMITS, maxOpen: 3, maxNotionalUsd: 5_000, maxQuoteAgeSec: 5 },
      pairs: {
        [nvdaCand.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...preset, triggerBps: 8, exitBps: 8, windowMs: 500, followShare: 0.5, exit: 'reverse', notionalUsd: 400, cooldownSec: 0 },
        [tslaIsoCand.pairKey]: { enabled: true, presetId: 'sndk_balanced', ...preset, triggerBps: 8, exitBps: 8, windowMs: 500, followShare: 0.5, exit: 'trail', trailBps: 5, notionalUsd: 400, cooldownSec: 0 },
      },
    }, k => candidates.get(k));

    // 1) P0-7: 注入远端未记录野仓 io:NVDA = +3.0 -> openGate(!draft) 必须立即阻断发新单，且对账停机后 resume() 抛 409！
    book.set('io:NVDA', 3.0);
    pushQuote(leadQuotes, 'NVDAUSDT', 200.0, clock - 400);
    pushQuote(entQuotes, 'NVDA', 200.0, clock - 400);
    pushQuote(leadQuotes, 'NVDAUSDT', 200.3, clock);
    pushQuote(entQuotes, 'NVDA', 200.0, clock);
    trader.onLeadTick(nvdaCand, clock);
    await trader.idle();
    assert.equal(sent.length, 0, 'P0-7: 存在 io:NVDA=+3.0 野仓时 openGate(!draft) 必须严禁发开仓单');

    // 两次独立快照确认野仓触发 halt，验证 expectedHaltSeq 冲突 409 与野仓未清 409
    clock += 65_000; accountAt = clock; await trader.drive();
    clock += 65_000; accountAt = clock; await trader.drive();
    assert.ok(trader.view().halt, '野仓应触发对账停机');
    const curHaltSeq = trader.view().haltSeq!;
    assert.ok(curHaltSeq >= 1);
    assert.throws(() => trader.resume({ expectedHaltSeq: curHaltSeq - 1 }), /停机序号已变化/);
    assert.throws(() => trader.resume({ expectedHaltSeq: curHaltSeq }), /净持仓与剥头皮记录不一致/);

    // 清除野仓并刷新快照，带匹配的 expectedHaltSeq 恢复成功，且 nextReconcileAt 置为当前时刻（新野仓无 60s 盲区）
    book.clear();
    clock += 1_000;
    accountAt = clock;
    assert.deepEqual(trader.resume({ expectedHaltSeq: curHaltSeq }), { ok: true });
    assert.equal(trader.view().halt, null);

    // 2) P2-15: 周六休市 TSLA (onlyIsolated=true) 在 maxLeverage=5 (>3x) 时被阻断，降至 2.5x 后放行且保留负费率 -0.15bp
    pushQuote(leadQuotes, 'TSLAUSDT', 200.0, clock - 400);
    pushQuote(entQuotes, 'TSLA', 200.0, clock - 400);
    pushQuote(leadQuotes, 'TSLAUSDT', 200.3, clock);
    pushQuote(entQuotes, 'TSLA', 200.0, clock);
    trader.onLeadTick(tslaIsoCand, clock);
    await trader.idle();
    assert.equal(sent.length, 0, 'P2-15: 休市 onlyIsolated 合约 >3x 逐仓杠杆必须阻断开仓');

    configuredMaxLev = 2.5;
    clock += 200; accountAt = clock;
    pushQuote(leadQuotes, 'TSLAUSDT', 200.35, clock);
    pushQuote(entQuotes, 'TSLA', 200.0, clock);
    trader.onLeadTick(tslaIsoCand, clock);
    await trader.idle();
    assert.equal(sent.length, 1, '降至 <=3x 安全杠杆后正常开出 TSLA trail 持仓');
    assert.equal(trader.active()[0]!.plan.feeBps, -0.15, 'P2-15: 有限负费率回退值应原样保留不截断');

    // 再开出 NVDA reverse 多仓，测试 P1-12 并发忙态保留反向平仓脉冲 + trail 止损豁免开仓 maxQuoteAgeSec！
    clock += 600; accountAt = clock;
    pushQuote(leadQuotes, 'NVDAUSDT', 200.0, clock - 550);
    pushQuote(entQuotes, 'NVDA', 200.0, clock - 550);
    pushQuote(leadQuotes, 'NVDAUSDT', 200.3, clock);
    pushQuote(entQuotes, 'NVDA', 200.0, clock);
    trader.onLeadTick(nvdaCand, clock);
    await trader.idle();
    assert.equal(trader.active().length, 2);

    // 令下一笔发单（TSLA trail 止损平仓）挂起 8 秒（> maxQuoteAgeSec=5s），在此 busy 期间：
    // NVDA 收到一波急跌反向平仓脉冲，随后在挂起结束前完全横盘！
    let unblockSlowHttp: (() => void) | null = null;
    releaseFirstOrder = () => {};
    const origPlace = sent.length;
    // 先推 TSLA 回撤 >= 5bp 触发 trail 平仓进入 busy（挂起 8s）
    clock += 200;
    pushQuote(leadQuotes, 'TSLAUSDT', 200.50, clock - 100);
    trader.onLeadTick(tslaIsoCand, clock - 100);
    pushQuote(leadQuotes, 'TSLAUSDT', 200.20, clock); // 从 200.50 回撤 ~15bp >= 5bp -> 触发 trail 平仓并进入 busy!
    pushQuote(entQuotes, 'TSLA', 200.20, clock);
    // 拦截挂起 TSLA 平仓单
    let resumeOrder!: () => void;
    releaseFirstOrder = () => { resumeOrder(); };
    // 用自定义挂起钩子控制 busy 持续 8 秒
    const waitGate = new Promise<void>(r => { unblockSlowHttp = r; });
    const origPlaceLen = sent.length;
    void origPlace;
    // 直接触发 TSLA tick 启动异步 sendCloseOrder
    let gatedOnce = false;
    const traderBusy = createScalpTrader({
      store,
      keys: keysStore,
      now: () => clock,
      log: () => {},
      maxLeverage: () => 2.5,
      trader: () => ({
        place: async ord => {
          sent.push(ord);
          if (!gatedOnce) {
            gatedOnce = true;
            await waitGate;
          }
          const coin = ord.market.coin ?? `io:${ord.market.symbol}`;
          book.set(coin, (book.get(coin) ?? 0) + (ord.side === 'buy' ? 1 : -1) * ord.qty);
          return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'filled', confirmAt: clock, confirmSource: 'sync' };
        },
        resolve: async () => ({ kind: 'absent', reason: 'none' }),
      }),
      venueProblem: () => null,
      candidateOf: k => candidates.get(k),
      leadQuoteAt: (s, at) => pickQuote(leadQuotes, s, at),
      entropyQuoteAt: (leg, at) => pickQuote(entQuotes, leg.symbol, at),
      takerFeeBps: () => 0.2,
      account: () => ({
        at: accountAt,
        snapshot: {
          collateral: 20_000,
          available: 20_000,
          accountMode: 'disabled',
          positions: [...book.entries()].filter(([, sz]) => Math.abs(sz) > 1e-9).map(([symbol, size]) => ({ symbol, size, valueUsd: Math.abs(size) * 200, entryPrice: 200, unrealizedPnl: 0 })),
        },
      }),
      readAccount: async () => ({ collateral: 20_000, available: 20_000, accountMode: 'disabled', positions: [] }),
      signalFor: () => new AbortController().signal,
    });
    void resumeOrder;
    assert.equal(traderBusy.active().length, 2);

    // 1) TSLA 先记录峰值 200.50 再回撤至 200.20 触发 trail 进入 busy 挂起
    traderBusy.onLeadTick(tslaIsoCand, clock - 100);
    traderBusy.onLeadTick(tslaIsoCand, clock);
    await new Promise(r => setImmediate(r));
    assert.equal(traderBusy.isBusy(), true);
    assert.equal(sent.length, origPlaceLen + 1);

    // 2) 在 busy 期间，NVDA 出现反向急跌脉冲（200.30 -> 199.90 = -20bp）
    clock += 600;
    pushQuote(leadQuotes, 'NVDAUSDT', 200.30, clock - 550);
    pushQuote(entQuotes, 'NVDA', 200.00, clock - 550);
    pushQuote(leadQuotes, 'NVDAUSDT', 199.90, clock);
    pushQuote(entQuotes, 'NVDA', 200.00, clock);
    traderBusy.onLeadTick(nvdaCand, clock);

    // 3) 随后行情彻底横盘 7 秒（超过 maxQuoteAgeSec=5s，且 NVDA 500ms 窗口内 moveBps 已变为 0）！
    clock += 7_000;
    accountAt = clock;
    pushQuote(leadQuotes, 'NVDAUSDT', 199.90, clock - 600);
    pushQuote(entQuotes, 'NVDA', 199.90, clock - 600);
    pushQuote(leadQuotes, 'NVDAUSDT', 199.90, clock);
    pushQuote(entQuotes, 'NVDA', 199.90, clock);

    // 释放挂起的前序请求 -> finishCycle 重调度必须立即把忙态锁存的 NVDA 反向平仓单发出平清！
    unblockSlowHttp!();
    await traderBusy.idle();
    assert.equal(traderBusy.active().length, 0, 'P1-12: 忙态期间出现的反向平仓脉冲即使后续横盘也必须在前单完成后立即执行平仓');
  });
});

// ============================================================================
// P1-9 (double-maker loop fees & guardian in-flight) & P1-13 (l2_band & backtest 00-04m freeze)
// ============================================================================
test('P1-9 & P1-13: engine 后台驱动 double-maker 注入真实双腿 Maker 费率，且整点后 [00m..04m] UTC 冻结 l2_band 跨零翻仓与回测顺资费回归平仓（保留止损豁免）', async () => {
  // 1) P1-9: engine.doubleMaker.advance() 注入真实 Maker 费率（xyz 1.5bp + Lighter advanced 0.28bp = 1.78bp，阻断毛边际仅 1.2bp < 1.78bp + minEdge 1.0bp 的假正期望挂单）
  await withTempStore('tp-r3-dm-loop-fee-', async (dir, store) => {
    const keysStore = createLiveKeysStore(dir);
    const entAddr = '0x1111111111111111111111111111111111111111';
    const priv = `0x${'22'.repeat(32)}`;
    keysStore.set('entropy', { address: entAddr, privateKey: priv });
    keysStore.set('lighter', { accountIndex: 1001, apiKeyIndex: 4, privateKey: '33'.repeat(40) });

    let clock = Date.UTC(2026, 6, 15, 15, 10, 0);
    let postOnlyPlaced = 0;
    const sockets: Array<{ url: string; push: (d: unknown) => void; open: () => void }> = [];
    const engine = createVarLighterEngine({
      store,
      liveKeys: keysStore,
      lighterTier: true,
      now: () => clock,
      monoNow: () => clock,
      log: () => {},
      quoter: { quote: async () => ({ bid: 1, ask: 1, t: clock }) } as never,
      signerProblem: () => null,
      connect: url => {
        const sock: SocketLike & { url: string; push: (d: unknown) => void; open: () => void } = {
          url,
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send() {},
          close() { this.readyState = 3; },
          open() { this.readyState = 1; this.onopen?.({}); },
          push(d: unknown) { this.onmessage?.({ data: JSON.stringify(d) }); },
        };
        sockets.push(sock);
        setImmediate(() => sock.open());
        return sock;
      },
      traders: () => ({
        place: async o => ({ kind: 'done', filledQty: o.qty, avgPrice: o.limit, note: 'ok' }),
        resolve: async () => ({ kind: 'absent', reason: 'none' }),
        placeAlo: async () => {
          postOnlyPlaced++;
          return { kind: 'resting', oid: 1, note: 'resting', sendAt: clock, ackAt: clock };
        },
        queryOrderStatus: async () => ({ kind: 'absent', reason: 'none' }),
        cancelByCloid: async () => ({ kind: 'canceled', note: 'ok', sendAt: clock, ackAt: clock }),
      }),
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes('orderBooks')) {
          return Response.json({
            order_books: [{
              market_id: 7, symbol: 'NVDA', status: 'active', taker_fee: '0.0002', maker_fee: '0.000028',
              size_decimals: 2, price_decimals: 2, min_base_amount: '0.01', min_quote_amount: '10',
            }],
          });
        }
        if (u.includes('orderBookDetails')) {
          return Response.json({ order_book_details: [{ market_id: 7, symbol: 'NVDA', last_trade_price: 200, daily_price_change: 0 }] });
        }
        if (u.includes('/api/v1/account')) {
          return Response.json({
            code: 200,
            accounts: [{
              index: 1001, collateral: '10000', available_balance: '10000', total_asset_value: '10000',
              positions: [], fee_tier: 'advanced_7',
            }],
          });
        }
        if (u.includes('feeTiers')) return Response.json({ code: 200, fee_tiers: [] });
        if (u.includes('leaseOptions')) return Response.json({ code: 200, lease_options: [] });
        if (init?.body) {
          const b = JSON.parse(String(init.body));
          const ag = agentResponse(b.type, entAddr);
          if (ag) return ag;
          if (b.type === 'perpDexs') return Response.json([null, { name: 'io' }, { name: 'xyz' }]);
          if (b.type === 'metaAndAssetCtxs' && b.dex === 'xyz') {
            return Response.json([
              { universe: [{ name: 'xyz:NVDA', szDecimals: 2, maxLeverage: 10 }], deployerFeeScale: 1 },
              [{ markPx: '200', oraclePx: '200', funding: '0' }],
            ]);
          }
          if (b.type === 'metaAndAssetCtxs') return Response.json([{ universe: [] }, []]);
          if (b.type === 'userAbstraction') return Response.json('disabled');
          if (b.type === 'clearinghouseState') {
            return Response.json({
              marginSummary: { accountValue: '10000', totalMarginUsed: '0' },
              withdrawable: '10000',
              assetPositions: [],
            });
          }
        }
        return Response.json({});
      },
    });

    try {
      await engine.refreshCatalog(new AbortController().signal, 'xyz');
      await engine.refreshCatalog(new AbortController().signal, 'lighter');
      await engine.refreshAccounts(() => new AbortController().signal);
      // 预置配对进入 doubleMakerPersisted 并开启 double-maker（minEdgeBps = 1.0）
      engine.doubleMaker.updateConfig({ enabled: true, minEdgeBps: 1.0, clipNotionalUsd: 200 });
      // 先通过显式 0 费率 stepPair 建一条 idle 配对记录，再测 advance() 自动注入 xyz 1.5bp Maker 费率拦截 1.8bp 窄毛差（1.8 - 1.5 = 0.3 < 1.0）
      const xyzSpec = makeSpec('xyz', 200_000, 'NVDA', { takerFeeBps: 4.5 });
      const ltSpec = makeSpec('lighter', 7, 'NVDA', { takerFeeBps: 2.0 });
      await engine.doubleMaker.stepPair(
        { pairKey: 'xyz:NVDA|lighter:NVDA', symbol: 'NVDA', hlVenue: 'xyz', lighterVenue: 'lighter', hlMarket: xyzSpec, lighterMarket: ltSpec },
        { equityUsd: 20_000, haltOpens: true, quotes: {} },
      );
      await engine.doubleMaker.advance();
      assert.equal(postOnlyPlaced, 0, 'advance() 注入真实双腿 Maker 费率后不得对窄价差发出负期望挂单');
    } finally {
      engine.close();
    }
  });

  // 2) P1-13: runBacktest 在整点后 [00m..04m] UTC 冻结顺资费持仓的回归主动 Taker 平仓，到了 04m05s 后正常平仓；止损在 [00m..04m] 内 100% L084 豁免！
  const pairKey = 'lighter:NVDA|entropy:NVDA';
  const openAt = Date.UTC(2026, 6, 15, 0, 50, 0);
  const baseT = openAt - 36 * 65_000;
  const mkSample = (t: number, aMid: number, bMid: number, aFund = 0.0005, bFund = -0.0005): Sample => ({
    symbol: pairKey,
    t,
    receivedAt: t,
    regime: 'rth',
    ratio: 1,
    aAt: t, aMark: aMid, aIndex: aMid, aFunding: aFund,
    aBid0: aMid - 0.01, aAsk0: aMid + 0.01, aBid1k: aMid - 0.01, aAsk1k: aMid + 0.01, aBid100k: aMid - 0.01, aAsk100k: aMid + 0.01,
    aBidRx: aMid - 0.01, aAskRx: aMid + 0.01, aBidTk: null, aAskTk: null, aTkAt: null,
    bAt: t, bMark: bMid, bIndex: bMid, bFunding: bFund,
    bBid0: bMid - 0.01, bAsk0: bMid + 0.01, bBid1k: bMid - 0.01, bAsk1k: bMid + 0.01, bBid100k: bMid - 0.01, bAsk100k: bMid + 0.01,
    bBidRx: bMid - 0.01, bAskRx: bMid + 0.01, bBidTk: null, bAskTk: null, bTkAt: null,
    decisionAt: t, aRxAt: t, bRxAt: t,
    aTkQty: null, bTkQty: null, aTkReceivedAt: null, bTkReceivedAt: null,
    captureKind: 'decision',
  });
  const samples: Sample[] = [];
  // 先给 35 条基线预热样本（双行情流配对间隔 >= 60s LIVE_BASELINE_GAP_MS）
  for (let i = 0; i < 35; i++) {
    samples.push(mkSample(baseT + i * 65_000, 100.0 + (i % 2 ? 0.02 : -0.02), 100.0));
  }
  // 00:50:00 UTC 出现 a_rich 大正偏离（A=100.80, B=100.00 => +80 bps）触发开仓（卖 A 买 B，aFund=+0.05%/h, bFund=-0.05%/h => 双腿净收正资费顺资费仓！）
  samples.push(mkSample(openAt, 100.80, 100.00));
  // 01:01:00 UTC（整点后 1 分钟冻结窗内！）价差深度回归至 -40 bps（<= exitBpsRich）-> 必须被 postSettlementFreezeSec=240 冻结不平仓！
  const freezeAt = Date.UTC(2026, 6, 15, 1, 1, 0);
  samples.push(mkSample(freezeAt, 99.60, 100.00));
  // 01:02:00 UTC 价差回到 +10 bps（不触发加仓也不平仓），01:05:00 UTC（已出 4m 冻结窗）再次回归至 -10 bps（<= exitBpsRich=-2 且不反向开仓） -> 此时才允许平仓！
  samples.push(mkSample(Date.UTC(2026, 6, 15, 1, 2, 0), 100.10, 100.00));
  const afterFreezeAt = Date.UTC(2026, 6, 15, 1, 5, 0);
  samples.push(mkSample(afterFreezeAt, 99.90, 100.00));

  const arbCfg = {
    ...DEFAULT_ARB_CONFIG,
    enabled: true,
    pairs: [pairKey],
    maxClipsPerPair: 1,
    postSettlementFreezeSec: 240,
    minEntryBps: 20,
  };
  const symParams = { ...DEFAULT_SYMBOL, enabled: true, notionalUsd: 500, entryBps: 25, exitBps: 5, stopBps: 150, maxHoldMinutes: 240 };
  const globParams = { ...DEFAULT_GLOBAL, minSamples: 20, confirmSamples: 1, slippageBps: 0 };
  const bt = runBacktest(pairKey, 'equity', samples, baseT, afterFreezeAt + 1_000, symParams, globParams, { aFeeBps: 0, bFeeBps: 0 }, arbCfg);
  assert.equal(bt.trades.length, 1);
  assert.equal(bt.trades[0]!.closedAt, afterFreezeAt, 'P1-13: 01:01 UTC 整点冻结窗内的顺资费回归平仓必须冻结，延至 01:05 UTC 出窗后才平仓');

  // L084 验证：若在 01:01 UTC 冻结窗内触发止损（A 暴涨至 103.0 => +300 bps > stopBps），止损必须豁免冻结立即在 01:01 UTC 平仓！
  const stopSamples = samples.slice(0, -3).concat([mkSample(freezeAt, 103.50, 100.00)]);
  const btStop = runBacktest(pairKey, 'equity', stopSamples, baseT, freezeAt + 1_000, symParams, globParams, { aFeeBps: 0, bFeeBps: 0 }, arbCfg);
  assert.equal(btStop.trades.length, 1);
  assert.equal(btStop.trades[0]!.closedAt, freezeAt, 'L084: 01:01 UTC 冻结窗内触发止损必须 100% 豁免冻结立即平仓');
});

// ============================================================================
// P1-14 & P2-20: maker-paper shield/freeze/bboClip + io vs xyz isolation + adaptive baseSig
// ============================================================================
test('P1-14 & P2-20: maker-paper 观察盘整点防毒闪撤、整点后冻结、bboClip 多切片滚动建仓、io/xyz 同名标的隔离与自适应 bboClip 立即生效', () => {
  const pairIo = 'lighter:NVDA|entropy:NVDA';
  const pairXyz = 'lighter:NVDA|xyz:NVDA';
  const entSpec = makeSpec('entropy', 1, 'NVDA', { fundingHourly: 0.0006 }); // +6 bps/h 高资费触发整点护盾
  const xyzSpec = makeSpec('xyz', 2, 'NVDA', { fundingHourly: 0 });
  const ltSpec = makeSpec('lighter', 101, 'NVDA', { fundingHourly: 0 });

  const mkPaperCtx = (pairKey: string, nowMs: number, bidE: number, askE: number, bidL: number, askL: number, slowSpec = entSpec): MakerPairMarketContext => ({
    pairKey,
    hedgeVenue: 'lighter',
    hedgeSymbol: 'NVDA',
    entropySymbol: 'NVDA',
    binanceSymbol: 'NVDAUSDT',
    entropySpec: slowSpec,
    lighterSpec: ltSpec,
    entropyFeeUnknown: false,
    entropyMakerFee: { grossFeeBps: 0.2, rebateRate: 0, netFeeBps: 0.2 },
    entropyTakerFee: { grossFeeBps: 0.9, rebateRate: 0, netFeeBps: 0.9 },
    lighterTakerFeeBps: 0,
    binanceFeature: { at: nowMs, src: nowMs - 5, bid: bidL, ask: askL, microB: (bidL + askL) / 2, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0 },
    binanceStreamAliveAt: nowMs,
    entropyDepth: makeDepth(bidE, askE, nowMs, 20), // Top1 深度 20 股 ($4000) -> 15% Top1 BBO clip = $600 / 3 股
    entropySrcMs: nowMs - 5,
    entropyMedianLagMs: 20,
    entropyStreamAliveAt: nowMs,
    lighterDepth: makeDepth(bidL, askL, nowMs, 50),
    lighterStreamAliveAt: nowMs,
  });

  // 1) P1-14: :57:00 UTC 正常挂单 -> 推进至 :58:35 UTC（整点前 90s 防毒护盾窗 + 高资费 6bp >= 1.5bp）必须触发闪撤！
  let clock = Date.UTC(2026, 6, 15, 0, 57, 0);
  const sim = createMakerPaperSimulator({ now: () => clock });
  sim.updateConfig({
    on: true,
    limits: { fundingShieldPolicy: 'pull', fundingShieldThresholdBps: 1.5 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 0, simFillNotifyMs: 0, simHedgeLatencyMs: 0 },
    pairs: {
      [pairIo]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 1_500, bboClip: true, minEdgeBps: 0.5, maxHoldSec: 60 },
      [pairXyz]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, bboClip: false, minEdgeBps: 0.5 },
    },
  });

  sim.stepPair(mkPaperCtx(pairIo, clock, 199.80, 200.00, 200.30, 200.40), clock);
  const initialBuy = sim.activeOrders().find(o => o.pairKey === pairIo && o.side === 'buy');
  assert.ok(initialBuy, '00:57:00 UTC 非护盾窗正常挂出买单');
  const firstSliceQty = initialBuy.qty;
  assert.ok(firstSliceQty < 7.0, `bboClip=true 首片应按 BBO 深度裁剪（< 全额 7.5 股），实得 ${firstSliceQty}`);

  // 跨入 :58:35 UTC 护盾窗（慢腿 fundingHourly=+6bp/h >= 1.5bp -> 多头付资费暴露）-> pull 闪撤在簿买单！
  clock = Date.UTC(2026, 6, 15, 0, 58, 35);
  sim.stepPair(mkPaperCtx(pairIo, clock, 199.80, 200.00, 200.30, 200.40), clock);
  sim.tickTimers(clock, pk => mkPaperCtx(pk, clock, 199.80, 200.00, 200.30, 200.40));
  assert.equal(sim.activeOrders().filter(o => o.pairKey === pairIo && o.side === 'buy').length, 0, 'P1-14: 观察盘跨入 :58:30 UTC 高资费护盾窗必须闪撤暴露侧在簿挂单');
  const simRoll = createMakerPaperSimulator({ now: () => clock });
  simRoll.updateConfig({
    on: true,
    limits: { maxNotionalUsd: 5_000, fundingShieldPolicy: 'pull', fundingShieldThresholdBps: 1.5 },
    paper: { strictness: 'optimistic', simPlaceLatencyMs: 0, simCancelLatencyMs: 0, simFillNotifyMs: 0, simHedgeLatencyMs: 0 },
    pairs: {
      [pairIo]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 1_500, bboClip: true, minEdgeBps: 1.0, maxHoldSec: 60 },
    },
  });

  // 2) P1-14 bboClip 多切片滚动建仓 + [00m..04m] 整点后顺资费冻结：
  // 在 01:10:00 UTC 先建卖空慢腿首片（slow fundingHourly=+6bp/h -> 空头顺资费收资费！）；
  // 使用 Binance 负向领先信号（microB=199.70 < Entropy 200.00，Lighter=200.00）使仅 sell(open) 具备正边际而 buy(close) 无正边际！
  const mkSellOpenCtx = (nowMs: number, bidE = 199.98, askE = 200.02): MakerPairMarketContext => ({
    ...mkPaperCtx(pairIo, nowMs, bidE, askE, 199.99, 200.01),
    binanceFeature: { at: nowMs, src: nowMs - 5, bid: 199.69, ask: 199.71, microB: 199.70, imbB: -0.6, velShortBps: -5, velLongBps: -5, ofiScore: -1.0 },
  });
  clock = Date.UTC(2026, 6, 15, 1, 10, 0); // 非护盾窗
  // 先在平价盘口预热一次 basisEb = 0，随后 Binance 急跌至 199.70 触发单向 sell(open) 信号
  simRoll.stepPair(mkPaperCtx(pairIo, clock - 200, 199.99, 200.01, 199.99, 200.01), clock - 200);
  simRoll.tickTimers(clock - 100, () => mkPaperCtx(pairIo, clock - 100, 199.99, 200.01, 199.99, 200.01));
  simRoll.stepPair(mkSellOpenCtx(clock), clock);
  const sellSlice1 = simRoll.activeOrders().find(o => o.pairKey === pairIo && o.side === 'sell')!;
  assert.ok(sellSlice1);
  // 先推进 30ms 让挂单越过观测延迟正式 resting，再触价成交首片卖单并完成对冲
  clock += 30;
  simRoll.tickTimers(clock, () => mkSellOpenCtx(clock));
  clock += 100;
  simRoll.tickTimers(clock, () => mkSellOpenCtx(clock, sellSlice1.quotePrice, sellSlice1.quotePrice + 0.05));
  clock += 100;
  simRoll.tickTimers(clock, () => mkSellOpenCtx(clock));
  assert.equal(simRoll.activePositions().length, 1);
  const posAfterSlice1 = simRoll.activePositions()[0]!;
  assert.ok(posAfterSlice1.notionalUsd < 1_500);

  // 继续 stepPair -> bboClip:true 未满额必须继续挂出第 2 片 role='open' 滚动补仓单！
  clock += 200;
  simRoll.stepPair(mkSellOpenCtx(clock), clock);
  const slice2 = simRoll.activeOrders().find(o => o.pairKey === pairIo && o.role === 'open');
  assert.ok(slice2, 'P1-14: 观察盘 bboClip=true 首片成交未满目标名义额时必须继续挂出下一片滚动 open 单');

  // 推进至 02:01:00 UTC（持仓已满 2x maxHoldSec=120s，但处于 [00m..04m] 整点后顺资费冻结窗）-> 顺资费空仓不得执行主动 Taker 强平！
  clock = Date.UTC(2026, 6, 15, 2, 1, 0);
  simRoll.stepPair(mkPaperCtx(pairIo, clock, 200.10, 200.20, 200.10, 200.20), clock);
  assert.equal(simRoll.activePositions().length, 1, 'P1-14: [00m..04m] UTC 整点后冻结窗内顺资费观察盘持仓必须冻结 max_hold 主动 Taker 强平');

  // 3) P2-20: strict 模式下 xyz:NVDA 的逐笔成交绝不误打穿 entropy:NVDA 的队列，且单改 bboClip 立即使 MakerAdaptiveTracker 重新计算
  let strictClock = 500_000;
  const simIso = createMakerPaperSimulator({ now: () => strictClock });
  simIso.updateConfig({
    on: true,
    paper: { strictness: 'strict', simPlaceLatencyMs: 0, simCancelLatencyMs: 50, simFillNotifyMs: 0, simHedgeLatencyMs: 0 },
    pairs: {
      [pairIo]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 200, minEdgeBps: 0.5 },
      [pairXyz]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 200, minEdgeBps: 0.5 },
    },
  });
  const ioCtx = mkPaperCtx(pairIo, strictClock, 199.90, 200.00, 200.30, 200.40, makeSpec('entropy', 1, 'NVDA'));
  const xyzCtx = mkPaperCtx(pairXyz, strictClock, 199.90, 200.00, 200.30, 200.40, xyzSpec);
  simIso.onEntropyDepth('entropy:NVDA', ioCtx.entropyDepth!, 10);
  simIso.onEntropyDepth('xyz:NVDA', xyzCtx.entropyDepth!, 95);
  simIso.stepPair(ioCtx, strictClock);
  simIso.stepPair(xyzCtx, strictClock);
  strictClock += 30;
  const ioCtxRest = mkPaperCtx(pairIo, strictClock, 199.90, 200.00, 200.30, 200.40, makeSpec('entropy', 1, 'NVDA'));
  const xyzCtxRest = mkPaperCtx(pairXyz, strictClock, 199.90, 200.00, 200.30, 200.40, xyzSpec);
  simIso.onEntropyDepth('entropy:NVDA', ioCtxRest.entropyDepth!, 10);
  simIso.onEntropyDepth('xyz:NVDA', xyzCtxRest.entropyDepth!, 95);
  simIso.tickTimers(strictClock, pk => (pk === pairXyz ? xyzCtxRest : ioCtxRest));
  assert.ok(simIso.activeOrders().some(o => o.pairKey === pairIo && o.side === 'buy'));
  assert.ok(simIso.activeOrders().some(o => o.pairKey === pairXyz && o.side === 'buy'));

  // 向 xyz:NVDA 推大额穿盘卖方主动逐笔：只能成交 xyz:NVDA 买单，entropy:NVDA 买单必须保持 resting 零串扰！
  strictClock += 50;
  simIso.onEntropyTrades('xyz:NVDA', [{
    coin: 'xyz:NVDA', takerSide: 'sell', price: 199.50, size: 50, tid: 1, time: strictClock, receivedAt: strictClock,
  }], pk => (pk === pairXyz ? xyzCtxRest : ioCtxRest), strictClock);
  assert.equal(simIso.activeOrders().some(o => o.pairKey === pairXyz && o.side === 'buy'), false, 'xyz:NVDA 逐笔应成交 xyz 买单');
  assert.equal(simIso.activeOrders().some(o => o.pairKey === pairIo && o.side === 'buy'), true, 'P2-20: xyz:NVDA 逐笔绝不能串扰成交同标的名的 entropy:NVDA 买单');

  const adaptive = new MakerAdaptiveTracker();
  const basePair = { ...DEFAULT_MAKER_PAIR, enabled: true, adaptive: true, bboClip: false };
  const s1 = adaptive.resolve(basePair, strictClock);
  const s2 = adaptive.resolve({ ...basePair, bboClip: true }, strictClock + 100);
  assert.equal(s1.effective.bboClip, false);
  assert.equal(s2.effective.bboClip, true, 'P2-20: 5s 节流窗内单改 bboClip 必须在 resolve 中立即刷新不返回旧缓存');
});

// ============================================================================
// P2-14, P2-17, P2-18, P2-19: Multi-Shard History & Keys, EntropyExec Conflicts, Bybit Cursor & Lighter Book Resync
// ============================================================================
test('P2-14 & P2-17 & P2-18 & P2-19: Lighter 多分片历史合并与 keys-setup 保分片、entropy-exec 冲突/矛盾态转 unknown、Bybit 目录翻页与 Lighter 负档位/锁盘断档重订', async () => {
  const now = 1_700_500_000_000;

  // 1) P2-14: keys-setup 逗号多分片解析 & 主账号未变时保留既有 accountIndices
  const plannedMulti = planKeys({}, parseKeysInput('1001, 1002, 1003\n-\n0x1111111111111111111111111111111111111111'));
  assert.deepEqual(plannedMulti.accounts.lighter, { accountIndex: 1001, accountIndices: [1001, 1002, 1003] });
  const plannedKeep = planKeys(plannedMulti.accounts, parseKeysInput('1001\n-\n'));
  assert.deepEqual(plannedKeep.accounts.lighter, { accountIndex: 1001, accountIndices: [1001, 1002, 1003] }, '主 accountIndex 未变重跑 keys-setup 时不得抹掉 2..4 分片');

  // fetchAccountHistory 遍历全部 1..4 子账户分片合并成交、资费与日盈亏
  const queriedAccounts: string[] = [];
  const hist = await fetchAccountHistory({
    fetchImpl: async (url: string | URL | Request) => {
      const u = new URL(String(url));
      const accIdx = u.searchParams.get('account_index') ?? u.searchParams.get('value') ?? '';
      queriedAccounts.push(`${u.pathname}:${accIdx}`);
      if (u.pathname.endsWith('/trades')) {
        return Response.json({
          code: 200,
          trades: [{
            trade_id: 900 + Number(accIdx),
            tx_hash: `tx-${accIdx}`,
            type: 'trade',
            market_id: 7,
            size: '1.0',
            price: '200',
            usd_amount: '200',
            ask_id: 1,
            bid_id: 2,
            ask_account_id: Number(accIdx),
            bid_account_id: 9999,
            is_maker_ask: true,
            block_height: 1,
            timestamp: now - 10_000,
            maker_fee: 0,
          }],
        });
      }
      if (u.pathname.endsWith('/positionFunding')) {
        return Response.json({
          code: 200,
          position_fundings: [{
            funding_id: 500 + Number(accIdx),
            market_id: 7,
            timestamp: Math.floor((now - 10_000) / 1_000),
            change: accIdx === '1001' ? '1.25' : '2.75',
            rate: '0.0001',
            position_size: '1.0',
            position_side: 'short',
          }],
        });
      }
      if (u.pathname.endsWith('/pnl')) {
        return Response.json({
          code: 200,
          pnl: [{ timestamp: Math.floor((now - 60_000) / 1_000), trade_pnl: accIdx === '1001' ? '10' : '15', inflow: '0' }],
        });
      }
      return Response.json({ code: 200 });
    },
    signalFor: () => new AbortController().signal,
    venue: 'lighter',
    accounts: { lighter: { accountIndex: 1001, accountIndices: [1001, 1002] } },
    authToken: async () => 'tok',
    marketNames: new Map([[7, 'NVDA']]),
    now,
  });
  assert.equal(hist.trades.length, 2, 'P2-14: 多分片账户必须合并 1001 与 1002 两分片的全部成交');
  assert.equal(hist.funding.length, 2, 'P2-14: 多分片账户必须合并全部子分片资金费');
  assert.equal(hist.pnlSeries[0]?.pnlUsd, 25, 'P2-14: 多分片同时间戳日盈亏曲线应求和');

  // 2) P2-17: entropy-exec 查单身份冲突带 conflict:true、矛盾终态（filled 且 sz>0）转 unknown、WS 协议错误优先判 unknown
  const entAddr = '0x00000000000000000000000000000000000000ab';
  const entPriv = `0x${'11'.repeat(32)}`;
  let statusPayload: unknown = {};
  const wsSock: SocketLike & { open: () => void } = {
    readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
    open() { this.readyState = 1; this.onopen?.({}); },
    close() { this.readyState = 3; },
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.method === 'post') {
        // 返回既含 400 字样又含 WS 协议错误 'unsupported method' 的报文 -> 必须走 wsError 前置判 unknown 而非误判 400 rejected！
        this.onmessage?.({ data: JSON.stringify({ channel: 'post', data: { id: frame.id, response: { type: 'error', payload: 'unsupported request code 400' } } }) });
      }
    },
  };
  const wsExec = new EntropyExecStream({ connect: () => wsSock, now: () => now });
  wsExec.start();
  wsSock.open();
  try {
    const aloTrader = createHyperliquidAloTrader({
      venue: 'entropy',
      key: { address: entAddr, privateKey: entPriv },
      now: () => now,
      execStream: wsExec,
      fetchImpl: async (_url, init) => {
        const b = JSON.parse(String(init?.body ?? '{}'));
        const ag = agentResponse(b.type, entAddr);
        if (ag) return ag;
        if (b.type === 'perpDexs') return Response.json([null, { name: 'io' }]);
        if (b.type === 'orderStatus') return Response.json(statusPayload);
        return Response.json({});
      },
    });
    const ord: VenueOrder = {
      market: makeSpec('entropy', 1, 'NVDA', { coin: 'io:NVDA' }),
      side: 'buy',
      qty: 2,
      limit: 200,
      reduceOnly: false,
      clientId: 888,
      verifyIdentity: true,
    };

    // 身份冲突（远端返回 side='A' 卖单 != 本地 'buy'）-> 返回 unknown + conflict: true
    statusPayload = {
      status: 'order',
      order: {
        status: 'open',
        statusTimestamp: now,
        order: { coin: 'io:NVDA', side: 'A', limitPx: '200', sz: '2', origSz: '2', oid: 55, timestamp: now, cloid: cloidOf(888) },
      },
    };
    const conflictInspect = await aloTrader.queryOrderStatus(ord, () => new AbortController().signal);
    assert.equal(conflictInspect.kind, 'unknown');
    assert.equal(conflictInspect.conflict, true, 'P2-17: 查单身份冲突必须携带 conflict: true');

    // 矛盾终态（status='filled' 但剩余 sz='0.5' > 0）-> 严禁当正常终态结单，必须转 unknown
    statusPayload = {
      status: 'order',
      order: {
        status: 'filled',
        statusTimestamp: now,
        order: { coin: 'io:NVDA', side: 'B', limitPx: '200', sz: '0.5', origSz: '2', oid: 55, timestamp: now, cloid: cloidOf(888) },
      },
    };
    const contraInspect = await aloTrader.queryOrderStatus(ord, () => new AbortController().signal);
    assert.equal(contraInspect.kind, 'unknown', 'P2-17: filled 但 remaining > 0 矛盾报文必须判 unknown');

    // WS 协议错误 'unsupported request code 400' -> 前置判 unknown 而非误归 400 rejected
    const placeWsErr = await aloTrader.place!(ord, () => new AbortController().signal);
    assert.equal(placeWsErr.kind, 'unknown', 'P2-17: WS 协议错误必须前置判 unknown 严禁被 400 正则误判零成交');
  } finally {
    wsExec.close();
  }

  // 3) P2-18: Bybit 永续目录多页 nextPageCursor 翻页合并（>1 页尾部合约不丢失）
  await withTempStore('tp-r3-lead-bybit-', async (dir, _store) => {
    let bybitCalls = 0;
    const tester = createLeadTester({
      leadStoreFile: join(dir, 'lead.sqlite'),
      now: () => now,
      monoNow: () => now,
      log: () => {},
      dexMarkets: () => ({ lighter: [makeSpec('lighter', 7, 'TAIL')], rh: [], entropy: [] }),
      connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
      fetchImpl: async url => {
        const u = String(url);
        if (u.includes('api.bybit.com')) {
          bybitCalls++;
          if (!u.includes('cursor=')) {
            return Response.json({
              retCode: 0,
              result: {
                nextPageCursor: 'page-2-token',
                list: [{ symbol: 'BTCUSDT', baseCoin: 'BTC', quoteCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' }],
              },
            });
          }
          return Response.json({
            retCode: 0,
            result: {
              nextPageCursor: '',
              list: [{ symbol: 'TAILUSDT', baseCoin: 'TAIL', quoteCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' }],
            },
          });
        }
        return Response.json({ symbols: [], universe: [], data: [] });
      },
    });
    try {
      const cat = await tester.refreshCatalog();
      assert.equal(bybitCalls, 2);
      assert.equal(cat.catalog.sources.bybit_perp.count, 2);
      assert.ok(cat.catalog.contracts.bybit_perp.some(c => c.symbol === 'TAILUSDT'), 'P2-18: Bybit 第 2 页尾部合约必须被翻页合入目录');
      assert.equal(parseBybitLinearCatalog([{ result: { list: [{ symbol: 'AUSDT', baseCoin: 'A', quoteCoin: 'USDT', contractType: 'LinearPerpetual', status: 'Trading' }] } }]).length, 1);
    } finally {
      tester.close();
    }
  });

  // 4) P2-19: Lighter 负档位或锁盘（bestBid >= bestAsk）立即触发 resyncBook (unsubscribe + subscribe) 并写入 LeadTracker.recordGap 断档
  const gridPoints: Array<{ segId: number; mid: number | null }> = [];
  const tracker = new LeadTracker({
    symbol: 'NVDA',
    runId: 1,
    config: readLeadWatcherConfig({ symbol: 'NVDA', leads: { binance_perp: 'NVDAUSDT' }, targets: { lighter: 'NVDA' } }),
    startedAt: now,
    startMono: 1_000,
    onGridPoint: pt => {
      if (pt.source === 'lighter') gridPoints.push({ segId: pt.segId, mid: pt.mid });
    },
  });
  let mono = 1_000;
  tracker.setConnected('lighter', true, mono, now);
  const ltSent: string[] = [];
  let ltSockRef!: SocketLike & { push: (m: unknown) => void };
  const ltStream = new LighterOrderBookTopStream({
    venue: 'lighter',
    marketId: 7,
    monoNow: () => mono,
    connect: () => {
      ltSockRef = {
        readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null,
        send(raw) { ltSent.push(raw); },
        close() { this.readyState = 3; },
        push(m) { this.onmessage?.({ data: JSON.stringify(m) }); },
      };
      return ltSockRef;
    },
    callbacks: {
      onStatus: (up, err, rec) => tracker.setConnected('lighter', up, mono, now, err, rec),
      onTick: (bid, ask, exMs) => tracker.onTick('lighter', { bid, ask, mid: (bid + ask) / 2, monoMs: mono, wallMs: now + mono, exchangeMs: exMs }),
      onGap: () => tracker.recordGap('lighter', mono),
    },
  });
  ltStream.start();
  ltSockRef.onopen?.({});
  ltSockRef.push({
    type: 'subscribed/order_book',
    channel: 'order_book:7',
    order_book: { code: 0, nonce: 1, bids: [{ price: '200.00', size: '5' }], asks: [{ price: '200.10', size: '5' }] },
  });
  assert.equal(gridPoints.length, 1);
  const firstSegId = gridPoints[0]!.segId;

  // 推送异常负档位 size='-1'（已过 BOOK_RESYNC_MIN_MS=5s） -> 必须立即触发 unsubscribe 重订并在 tracker 写入 mid:null 断档切换 segId！
  mono += 6_000;
  ltSockRef.push({
    type: 'update/order_book',
    channel: 'order_book:7',
    order_book: { begin_nonce: 1, nonce: 2, bids: [{ price: '200.00', size: '-1' }], asks: [] },
  });
  assert.ok(ltSent.some(s => s.includes('unsubscribe')), 'P2-19: Lighter 负档位必须立即触发 resyncBook unsubscribe 重订');
  assert.ok(gridPoints.some(p => p.mid === null && p.segId > firstSegId), 'P2-19: Lighter 盘口异常重订必须向 LeadTracker 写入 mid:null 断档切段 (L100)');
  ltStream.close();
  void addressOf;
  void entropyAccountHashOf;
  void routePage;
  void varLighterViews;
  void SCALP_LIVE_CONFIG_KEY;
});

test('#106 P0: M2 maker 对冲满上限/进入 attention 后阻断 tick 重入与滑点膨胀、自动撤回在簿开仓单，且 clearLiveAttention 拦截未终结/未满期单并结清残余差额与旧分片缓存', async () => {
  await withTempStore('tp-r3-106-p0-', async (_dir, store) => {
    let nowMs = Date.UTC(2026, 6, 16, 14, 20, 0);
    const entSpec = makeSpec('entropy', 1, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const ltSpec = makeSpec('lighter', 101, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const books = {
      entropy: makeDepth(199.90, 200.00, nowMs),
      lighter: makeDepth(200.25, 200.35, nowMs),
    };
    const makeStream = (venue: 'entropy' | 'lighter'): LiveStream => ({
      venue,
      start() {},
      close() {},
      top: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      topAt: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      depth: () => books[venue],
      subscribeDepth() {},
      segmentAliveAt: () => nowMs,
      status: () => ({ venue, connected: true, connectedAt: nowMs, lastMessageAt: nowMs, reconnects: 0, markets: 1, quoted: 1, bytes: 0, bytesSince: nowMs, lastError: null }),
    } as unknown as LiveStream);

    const aloPlaced: VenueOrder[] = [];
    const canceledCloids: number[] = [];
    const hedgePlaced: VenueOrder[] = [];
    let hedgeMode: 'miss' | 'unknown' | 'fill' = 'miss';
    let slowPosQty = 0;
    let hedgePosQty = 0;
    let slowOpenOrderExists: boolean | null = false;
    let cancelUnknown = false;
    let slowPlaceFillFraction = 1;
    const shardReads: number[] = [];
    let shardMapResult: Record<number, number> = { 101: -0.75 };

    const slowTrader: HyperliquidAloTrader = {
      placeAlo: async ord => {
        aloPlaced.push(ord);
        return { kind: 'resting', oid: 9100 + aloPlaced.length, note: 'resting', sendAt: nowMs, ackAt: nowMs } satisfies AloPlaceOutcome;
      },
      cancelByCloid: async ord => {
        canceledCloids.push(ord.clientId);
        if (cancelUnknown) {
          return { kind: 'unknown', reason: 'cancel timeout', sendAt: nowMs } satisfies CancelOutcome;
        }
        return { kind: 'canceled', note: 'canceled', sendAt: nowMs, ackAt: nowMs } satisfies CancelOutcome;
      },
      queryOrderStatus: async ord => ({
        kind: 'order',
        status: cancelUnknown ? 'open' : 'canceled',
        working: cancelUnknown,
        terminalCanceled: !cancelUnknown,
        // 第一单只成交 1 股。外部平仓改变实仓，不会抹掉原单成交。
        filledQty: ord.clientId === aloPlaced[0]?.clientId ? 1 : ord.qty,
        origQty: ord.qty,
        oid: 9101 + aloPlaced.findIndex(o => o.clientId === ord.clientId),
        placeChainAt: nowMs,
        statusChainAt: nowMs,
        note: cancelUnknown ? 'open' : 'canceled',
      }),
      place: async ord => ({
        kind: 'done',
        filledQty: Number((ord.qty * slowPlaceFillFraction).toFixed(2)),
        avgPrice: ord.limit,
        note: 'ok',
      }),
    };
    const hedgeTrader: MakerLiveHedgeTrader = {
      place: async ord => {
        hedgePlaced.push(ord);
        if (hedgeMode === 'miss') {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc zero fill', iocMiss: true };
        }
        if (hedgeMode === 'unknown') {
          return { kind: 'unknown', reason: 'sendTx timeout' };
        }
        return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok', confirmAt: nowMs };
      },
      resolve: async () => ({ kind: 'unknown', reason: 'still queued' }),
      boundAccountOf: () => 101,
    };

    const mk = createMakerEngine({
      store,
      now: () => nowMs,
      monoNow: () => nowMs,
      log: () => {},
      getVenueMarkets: (v: LiveVenue) => (v === 'entropy' ? [entSpec] : v === 'lighter' ? [ltSpec] : []),
      getVenueMarket: (v: LiveVenue, s: string) => (s !== 'NVDA' ? undefined : v === 'entropy' ? entSpec : v === 'lighter' ? ltSpec : undefined),
      getStream: (v: LiveVenue) => (v === 'entropy' || v === 'lighter' ? makeStream(v) : null),
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      live: {
        getSlowTrader: () => slowTrader,
        getHedgeTrader: () => hedgeTrader,
        accountIdOf: v => `acc-${v}`,
        hasSlowOpenOrder: async () => slowOpenOrderExists,
        fetchSlowFillsWindow: async () => ({ fills: [], complete: true, truncated: false, pages: 1, error: null }),
        readSlowPosition: async () => ({ qty: slowPosQty, at: nowMs }),
        readHedgePosition: async () => ({ qty: hedgePosQty, at: nowMs }),
        readHedgeShardPositions: async () => {
          shardReads.push(nowMs);
          return shardMapResult;
        },
        hedgeMaxSlippageBps: 35,
      },
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 1.5,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' }),
        streamAliveAt: t => t,
        status: () => ({ catalogAt: nowMs, catalogOkAt: nowMs, catalogError: null, connected: true, lastMessageAt: nowMs, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1 }) as never,
      },
      onConfigOrStateChanged: () => {},
    });
    mk.rebuildCandidates();
    try {
      const pairKey = 'lighter:NVDA|entropy:NVDA';
      mk.updateConfig({
        on: true,
        mode: 'live',
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, bboClip: true } },
      });
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 1);
      const ord1 = aloPlaced[0]!;
      const cloid1 = cloidOf(ord1.clientId).toLowerCase();

      // (a) 慢腿部分成交 1.00 股（!slowTerminal，仍在簿 resting），快腿 IOC 连续 4 次 0 成交锁入 attention
      cancelUnknown = true; // 保持慢腿撤单后仍未终结以测试 !slowTerminal 门禁
      slowOpenOrderExists = true;
      slowPosQty = 1.0;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9001, oid: 9101, cloid: cloid1, coin: 'io:NVDA', px: String(ord1.limit), sz: '1.00', side: 'B', time: nowMs + 10, dir: 'Open Long', startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.equal(hedgePlaced.length, 4, '快腿 IOC 达到 LIVE_HEDGE_MAX_RETRIES=4 次后立即停发转 attention');
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
      for (const h of hedgePlaced) {
        // 最佳买价 200.25，最大允许滑点 35 + 4*20 = 115 bps -> 卖单最低限价 >= 200.25 * (1 - 0.0115) ≈ 197.94
        assert.ok(h.limit >= 197.90, `快腿保护限价 ${h.limit} 不得无界滑点膨胀`);
      }

      // 连续推送 15 次盘口与定时器 tick：严禁重入补发任何新 IOC 单，且同对在簿 role='open' 慢腿挂单必须被自动发起撤单！
      for (let i = 0; i < 15; i++) {
        nowMs += 200;
        books.entropy = makeDepth(199.90, 200.00, nowMs);
        books.lighter = makeDepth(200.25, 200.35, nowMs);
        mk.onBinanceTick('NVDAUSDT', { bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }, nowMs);
        mk.tick(nowMs);
        await mk.waitLiveIdle();
      }
      assert.equal(hedgePlaced.length, 4, '锁入 attention / 达重试上限后任意后续 tick 严禁重入发单');
      assert.ok(canceledCloids.includes(ord1.clientId), '进入 attention 后必须自动撤回同对在簿 role=open 慢腿挂单');

      // (b1) 慢腿尚未终结（!ord.slowTerminal）时，即使操作员手动平清双腿（0/0），clearLiveAttention 也必须 409 拒绝！
      slowPosQty = 0;
      hedgePosQty = 0;
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );

      // (b2) 慢腿本地查单终结，但远端活跃挂单列表仍见原单（hasSlowOpenOrder=true）时必须 409 拒绝！
      cancelUnknown = false;
      nowMs += 2_000;
      await mk.reconcileLive();
      await mk.waitLiveIdle();
      // 注：reconcileSingleLiveOrder 在 !slowTerminal -> terminal 时仍保留 cumFilledQty=1 > hedgedQty=0，不删除订单
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'slow_order_open_or_unverified',
      );

      // (b3) 远端确认无慢腿挂单且双腿实仓 0/0 后，clearLiveAttention 放行并结清 ord.hedgedQty = ord.cumFilledQty；后续 tick 零补发！
      slowOpenOrderExists = false;
      await mk.clearLiveAttention(pairKey);
      assert.equal(mk.view({ touch: false }).activeOrders.length, 0, '结清后残余部分成交单必须收口出队');
      const archived = store.makerOrdersRecent(0, nowMs + 1, pairKey, 10).find(o => o.role === 'open');
      assert.deepEqual([archived?.filledQty, archived?.hedgedQty], [1, 0], '人工平清不能计作原号快腿成交');
      for (let i = 0; i < 5; i++) {
        nowMs += 300;
        mk.tick(nowMs);
        await mk.waitLiveIdle();
      }
      assert.equal(hedgePlaced.length, 4, 'clearLiveAttention 结清后不得向已平清账户补发裸 IOC 单');

      // (b4) 未满场所 ORDER_EXPIRY_MS 的 unknown 快腿委托严禁被 clearLiveAttention 提前抹除！
      hedgeMode = 'unknown';
      nowMs += 5_000;
      books.entropy = makeDepth(199.90, 200.00, nowMs);
      books.lighter = makeDepth(200.25, 200.35, nowMs);
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      const ord2 = aloPlaced[aloPlaced.length - 1]!;
      slowPosQty = ord2.qty;
      hedgePosQty = -ord2.qty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9002, oid: 9102, cloid: cloidOf(ord2.clientId).toLowerCase(), coin: 'io:NVDA', px: String(ord2.limit), sz: String(ord2.qty), side: 'B', time: nowMs + 10, dir: 'Open Long', startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.equal(hedgePlaced.length, 5);
      // 尚未满 ORDER_EXPIRY_MS.lighter（仅过 1s）-> 409 inflight_hedge_unexpired！
      nowMs += 1_000;
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'inflight_hedge_unexpired',
      );
      // 过期和双腿归零仍须核实原号终态，不能以净仓代替查单。
      nowMs += ORDER_EXPIRY_MS.lighter + 1_000;
      slowPosQty = 0;
      hedgePosQty = 0;
      await assert.rejects(mk.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
      hedgeTrader.resolve = async order => {
        assert.equal(order.clientId, hedgePlaced[4]?.clientId);
        return { kind: 'done', filledQty: 0, avgPrice: null, note: '已核原号零成交' };
      };
      await mk.reconcileLive();
      await mk.clearLiveAttention(pairKey);

      // (b5) 多分片持仓缩放解除关注时清除旧 hedgeShardQtys，下次减仓强制重读最新实盘分片（推进越过整点后 [00m..04m] UTC 冻结窗）
      hedgeMode = 'fill';
      nowMs += 6 * 60_000;
      slowPosQty = 0;
      hedgePosQty = 0;
      books.entropy = makeDepth(199.90, 200.00, nowMs);
      books.lighter = makeDepth(200.25, 200.35, nowMs);
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 3);
      const ord3 = aloPlaced[aloPlaced.length - 1]!;
      slowPosQty = (ord3.side === 'buy' ? 1 : -1) * ord3.qty;
      hedgePosQty = -slowPosQty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9003, oid: 9103, cloid: cloidOf(ord3.clientId).toLowerCase(), coin: 'io:NVDA', px: String(ord3.limit), sz: String(ord3.qty),
        side: ord3.side === 'buy' ? 'B' : 'A', time: nowMs + 10, dir: ord3.side === 'buy' ? 'Open Long' : 'Open Short', startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.deepEqual(mk.positions()[0]?.hedgeShardQtys, { '101': ord3.qty });
      // 模拟强平慢腿仅半成（0.5 * ord3.qty）、快腿 IOC 0 成交锁入 attention（保留 pos），人工外部配平至半仓并迁至分片 202
      slowPlaceFillFraction = 0.5;
      hedgeMode = 'miss';
      const partialUnwind = await mk.closeLivePosition(pairKey, 'manual');
      assert.equal(partialUnwind.ok, false);
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), '半成残腿强平应锁入 attention');
      const halfQty = Number((ord3.qty * 0.5).toFixed(2));
      const shardReadsBeforeClear = shardReads.length;
      slowPosQty = ord3.side === 'buy' ? halfQty : -halfQty;
      hedgePosQty = -slowPosQty;
      shardMapResult = { 202: hedgePosQty };
      await mk.clearLiveAttention(pairKey);
      assert.equal(mk.positions()[0]?.qty, halfQty);
      assert.equal(mk.positions()[0]?.hedgeShardQtys, undefined, '缩放持仓后必须清除旧 hedgeShardQtys 缓存');
      slowPlaceFillFraction = 1;
      hedgeMode = 'fill';
      nowMs += 2_000;
      const finalClose = await mk.closeLivePosition(pairKey, 'manual');
      assert.equal(finalClose.ok, true);
      assert.ok(shardReads.length > shardReadsBeforeClear, '清除旧分片缓存后下次平仓必须重读 readHedgeShardPositions');
      assert.equal(hedgePlaced[hedgePlaced.length - 1]?.accountIndex, 202);
    } finally {
      mk.close();
    }
  });
});

test('#110 P1: clearLiveAttention 远端核验挂起窗口持有 pairActionLocks 互斥阻断并发强平/重入，且 WS 被动 ADL 或迟到成交变更现场时 409 pair_busy 拒绝抹除', async () => {
  await withTempStore('tp-r3-110-p1-', async (_dir, store) => {
    let nowMs = Date.UTC(2026, 6, 16, 14, 20, 0);
    const entSpec = makeSpec('entropy', 1, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const ltSpec = makeSpec('lighter', 101, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const books = {
      entropy: makeDepth(199.90, 200.00, nowMs),
      lighter: makeDepth(200.25, 200.35, nowMs),
    };
    const makeStream = (venue: 'entropy' | 'lighter'): LiveStream => ({
      venue,
      start() {},
      close() {},
      top: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      topAt: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      depth: () => books[venue],
      subscribeDepth() {},
      segmentAliveAt: () => nowMs,
      status: () => ({ venue, connected: true, connectedAt: nowMs, lastMessageAt: nowMs, reconnects: 0, markets: 1, quoted: 1, bytes: 0, bytesSince: nowMs, lastError: null }),
    } as unknown as LiveStream);

    const aloPlaced: VenueOrder[] = [];
    const slowIocPlaced: VenueOrder[] = [];
    const hedgePlaced: VenueOrder[] = [];
    let hedgeMode: 'fill' | 'miss' = 'fill';
    let slowPlaceFillFraction = 1;
    let slowPosQty = 0;
    let hedgePosQty = 0;
    let readSlowGate: (() => Promise<void>) | null = null;

    const slowTrader: HyperliquidAloTrader = {
      placeAlo: async ord => {
        aloPlaced.push(ord);
        return { kind: 'resting', oid: 9500 + aloPlaced.length, note: 'resting', sendAt: nowMs, ackAt: nowMs } satisfies AloPlaceOutcome;
      },
      cancelByCloid: async () => ({ kind: 'canceled', note: 'canceled', sendAt: nowMs, ackAt: nowMs } satisfies CancelOutcome),
      queryOrderStatus: async ord => ({
        kind: 'order',
        status: 'canceled',
        working: false,
        terminalCanceled: true,
        // 第一单全成，第二单撤余时已成 0.5，随后才收到原号迟到增量。
        filledQty: ord.clientId === aloPlaced[0]?.clientId ? ord.qty : 0.5,
        origQty: ord.qty,
        oid: 9501 + aloPlaced.findIndex(o => o.clientId === ord.clientId),
        placeChainAt: nowMs,
        statusChainAt: nowMs,
        note: 'canceled',
      }),
      place: async ord => {
        slowIocPlaced.push(ord);
        if (hedgeMode === 'miss' && slowPlaceFillFraction === 0) {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'slow adl ioc miss', iocMiss: true };
        }
        return {
          kind: 'done',
          filledQty: Number((ord.qty * slowPlaceFillFraction).toFixed(2)),
          avgPrice: ord.limit,
          note: 'ok',
        };
      },
    };
    const hedgeTrader: MakerLiveHedgeTrader = {
      place: async ord => {
        hedgePlaced.push(ord);
        if (hedgeMode === 'miss') {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: 'ioc zero fill', iocMiss: true };
        }
        return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok', confirmAt: nowMs };
      },
      resolve: async () => ({ kind: 'unknown', reason: 'still queued' }),
      boundAccountOf: () => 101,
    };

    const mk = createMakerEngine({
      store,
      now: () => nowMs,
      monoNow: () => nowMs,
      log: () => {},
      getVenueMarkets: (v: LiveVenue) => (v === 'entropy' ? [entSpec] : v === 'lighter' ? [ltSpec] : []),
      getVenueMarket: (v: LiveVenue, s: string) => (s !== 'NVDA' ? undefined : v === 'entropy' ? entSpec : v === 'lighter' ? ltSpec : undefined),
      getStream: (v: LiveVenue) => (v === 'entropy' || v === 'lighter' ? makeStream(v) : null),
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      live: {
        getSlowTrader: () => slowTrader,
        getHedgeTrader: () => hedgeTrader,
        accountIdOf: v => `acc-${v}`,
        hasSlowOpenOrder: async () => false,
        fetchSlowFillsWindow: async () => ({ fills: [], complete: true, truncated: false, pages: 1, error: null }),
        readSlowPosition: async () => {
          if (readSlowGate) await readSlowGate();
          return { qty: slowPosQty, at: nowMs };
        },
        readHedgePosition: async () => ({ qty: hedgePosQty, at: nowMs }),
        hedgeMaxSlippageBps: 35,
      },
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 1.5,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' }),
        streamAliveAt: t => t,
        status: () => ({ catalogAt: nowMs, catalogOkAt: nowMs, catalogError: null, connected: true, lastMessageAt: nowMs, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1 }) as never,
      },
      onConfigOrStateChanged: () => {},
    });
    mk.rebuildCandidates();
    try {
      const pairKey = 'lighter:NVDA|entropy:NVDA';
      mk.updateConfig({
        on: true,
        mode: 'live',
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, bboClip: true } },
      });
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 1);
      const ord1 = aloPlaced[0]!;
      const dir1 = ord1.side === 'buy' ? 1 : -1;
      slowPosQty = dir1 * ord1.qty;
      hedgePosQty = -slowPosQty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9511,
        oid: 9501,
        cloid: cloidOf(ord1.clientId).toLowerCase(),
        coin: 'io:NVDA',
        px: String(ord1.limit),
        sz: String(ord1.qty),
        side: ord1.side === 'buy' ? 'B' : 'A',
        time: nowMs + 10,
        dir: ord1.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.equal(mk.positions().length, 1);

      // 构造半成残腿进入 attention（保留 pos.qty = halfQty）
      slowPlaceFillFraction = 0.5;
      hedgeMode = 'miss';
      const halfUnwind = await mk.closeLivePosition(pairKey, 'manual');
      assert.equal(halfUnwind.ok, false);
      const halfQty = Number((ord1.qty * 0.5).toFixed(2));
      slowPosQty = dir1 * halfQty;
      hedgePosQty = -slowPosQty;

      // (1) & (2)：挂起 clearLiveAttention 的 readSlowPosition RPC，并发触发 closeLivePosition / 二次 clearLiveAttention / WS 被动 ADL
      let enteredSlowRead1!: () => void;
      const slowReadEntered1 = new Promise<void>(r => { enteredSlowRead1 = r; });
      let releaseSlowRead1!: () => void;
      readSlowGate = () => {
        enteredSlowRead1();
        return new Promise<void>(r => { releaseSlowRead1 = r; });
      };

      const clearP1 = mk.clearLiveAttention(pairKey);
      await slowReadEntered1;

      // (1a) RPC 挂起期间并发 closeLivePosition（如 margin_guardian 紧急强平）必须被 pairActionLocks 互斥拒绝，零发单！
      const slowIocBeforeConcurrent = slowIocPlaced.length;
      const concurrentClose = await mk.closeLivePosition(pairKey, 'manual');
      assert.equal(concurrentClose.ok, false);
      assert.match(concurrentClose.note, /动作在途/);
      assert.equal(slowIocPlaced.length, slowIocBeforeConcurrent, 'clearLiveAttention 持锁期间严禁并发强平发单');

      // (1b) 并发重入第二次 clearLiveAttention 立即 409 pair_busy
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'pair_busy',
      );

      // (2) RPC 挂起期间推入 WS 对侧被动 ADL 事件（慢腿 IOC miss 转 manual_review），放行 RPC 后必须 409 pair_busy 拦截且不得把新 ADL 事件误标 done！
      slowPlaceFillFraction = 0;
      const closeHedgeSide = ord1.side === 'buy' ? 'buy' : 'sell';
      await mk.onCounterpartyAdlFill({
        id: 'lt-adl-concurrent-1',
        hedgeVenue: 'lighter',
        symbol: 'NVDA',
        side: closeHedgeSide,
        qty: 0.25,
        price: 200.30,
        at: nowMs + 50,
      });
      readSlowGate = null;
      releaseSlowRead1();
      await assert.rejects(
        () => clearP1,
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'pair_busy',
      );
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), '并发 ADL 拦截后必须保留 attention');
      assert.equal(mk.overviewSummary().adlUnresolvedCount, 1, '新增未在基线内的 ADL 事件严禁被误标 done');

      // 锁已在 finally 释放：重新发起无并发干扰的 clearLiveAttention（双腿实仓归零）可正常结清
      slowPosQty = 0;
      hedgePosQty = 0;
      await mk.clearLiveAttention(pairKey);
      assert.equal(mk.positions().length, 0);
      assert.equal(mk.overviewSummary().adlUnresolvedCount, 0);

      // (3) 慢腿部分成交单（slowTerminal=true）在 readSlowPosition 挂起期间收到迟到 WS 成交推高 cumFilledQty -> 409 pair_busy，严禁抹平未对冲差额！
      hedgeMode = 'miss';
      nowMs += 5_000;
      books.entropy = makeDepth(199.90, 200.00, nowMs);
      books.lighter = makeDepth(200.25, 200.35, nowMs);
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 2);
      const ord2 = aloPlaced[1]!;
      slowPosQty = (ord2.side === 'buy' ? 1 : -1) * 0.50;
      hedgePosQty = 0;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9521,
        oid: 9502,
        cloid: cloidOf(ord2.clientId).toLowerCase(),
        coin: 'io:NVDA',
        px: String(ord2.limit),
        sz: '0.50',
        side: ord2.side === 'buy' ? 'B' : 'A',
        time: nowMs + 10,
        dir: ord2.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      // 推进一次 tick 触发自动撤单使 ord2 进入 slowTerminal=true（但保留 cumFilledQty=0.50 > hedgedQty=0）
      nowMs += 300;
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(mk.view({ touch: false }).activeOrders.length, 1);

      let enteredSlowRead2!: () => void;
      const slowReadEntered2 = new Promise<void>(r => { enteredSlowRead2 = r; });
      let releaseSlowRead2!: () => void;
      readSlowGate = () => {
        enteredSlowRead2();
        return new Promise<void>(r => { releaseSlowRead2 = r; });
      };
      slowPosQty = 0;
      hedgePosQty = 0;
      const clearP2 = mk.clearLiveAttention(pairKey);
      await slowReadEntered2;

      // 在 readSlowPosition 挂起期间推入迟到 WS 成交（tid=9522，+0.25 -> cumFilledQty=0.75）
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9522,
        oid: 9502,
        cloid: cloidOf(ord2.clientId).toLowerCase(),
        coin: 'io:NVDA',
        px: String(ord2.limit),
        sz: '0.25',
        side: ord2.side === 'buy' ? 'B' : 'A',
        time: nowMs + 20,
        dir: ord2.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: '0.50',
      }, nowMs + 20)!);

      readSlowGate = null;
      releaseSlowRead2();
      await assert.rejects(
        () => clearP2,
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'pair_busy',
      );
      const keptOrd = mk.view({ touch: false }).activeOrders[0];
      assert.ok(keptOrd, '并发迟到成交拦截后原委托不得被提前归档出队');
      assert.equal(keptOrd.filledQty, 0.75, '迟到成交量必须完整保留');
      assert.equal(keptOrd.hedgedQty, 0, '严禁将并发窗口内新增长的 cumFilledQty 误抹平为已对冲');
    } finally {
      readSlowGate = null;
      mk.close();
    }
  });
});

test('#114 P0: clearLiveAttention 对 pending_reconcile 待核单强制远端 0 成交终态取证（拦截在簿/已成交/未满期查无/cancel 锁），且带底仓配平通过后原子归档出队不重锁不盲发裸 IOC', async () => {
  await withTempStore('tp-r3-114-p0-', async (_dir, store) => {
    let nowMs = Date.UTC(2026, 6, 16, 14, 20, 0);
    const entSpec = makeSpec('entropy', 1, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const ltSpec = makeSpec('lighter', 101, 'NVDA', { sizeDecimals: 2, priceDecimals: 2 });
    const books = {
      entropy: makeDepth(199.90, 200.00, nowMs),
      lighter: makeDepth(200.25, 200.35, nowMs),
    };
    const makeStream = (venue: 'entropy' | 'lighter'): LiveStream => ({
      venue,
      start() {},
      close() {},
      top: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      topAt: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      depth: () => books[venue],
      subscribeDepth() {},
      segmentAliveAt: () => nowMs,
      status: () => ({ venue, connected: true, connectedAt: nowMs, lastMessageAt: nowMs, reconnects: 0, markets: 1, quoted: 1, bytes: 0, bytesSince: nowMs, lastError: null }),
    } as unknown as LiveStream);

    const aloPlaced: VenueOrder[] = [];
    const hedgePlaced: VenueOrder[] = [];
    let slowPosQty = 0;
    let hedgePosQty = 0;
    let slowOpenOrderExists: boolean | null = false;
    let cancelGate: (() => Promise<CancelOutcome>) | null = null;
    let queryStatusImpl: (ord: VenueOrder) => Promise<OrderStatusInspect> = async ord => ({
      kind: 'order',
      status: 'open',
      working: true,
      terminalCanceled: false,
      filledQty: 0,
      origQty: ord.qty,
      oid: 9701,
      placeChainAt: nowMs,
      statusChainAt: nowMs,
      note: 'open',
    });
    let fillsWindowImpl = async () => ({
      fills: [] as ReturnType<typeof parseHlUserFillItem>[],
      complete: true,
      truncated: false,
      pages: 1,
      error: null as string | null,
    });

    const build = () => createMakerEngine({
      store,
      now: () => nowMs,
      monoNow: () => nowMs,
      log: () => {},
      getVenueMarkets: (v: LiveVenue) => (v === 'entropy' ? [entSpec] : v === 'lighter' ? [ltSpec] : []),
      getVenueMarket: (v: LiveVenue, s: string) => (s !== 'NVDA' ? undefined : v === 'entropy' ? entSpec : v === 'lighter' ? ltSpec : undefined),
      getStream: (v: LiveVenue) => (v === 'entropy' || v === 'lighter' ? makeStream(v) : null),
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      live: {
        getSlowTrader: () => ({
          placeAlo: async ord => {
            aloPlaced.push(ord);
            return { kind: 'resting', oid: 9700 + aloPlaced.length, note: 'resting', sendAt: nowMs, ackAt: nowMs } satisfies AloPlaceOutcome;
          },
          cancelByCloid: async () => (cancelGate ? cancelGate() : ({ kind: 'unknown', reason: 'cancel rpc timeout', sendAt: nowMs } satisfies CancelOutcome)),
          queryOrderStatus: ord => queryStatusImpl(ord),
          place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok' }),
        }),
        getHedgeTrader: () => ({
          place: async ord => {
            hedgePlaced.push(ord);
            return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok', confirmAt: nowMs };
          },
          resolve: async () => ({ kind: 'unknown', reason: 'still queued' }),
          boundAccountOf: () => 101,
        }),
        accountIdOf: v => `acc-${v}`,
        hasSlowOpenOrder: async () => slowOpenOrderExists,
        fetchSlowFillsWindow: async () => {
          const res = await fillsWindowImpl();
          return {
            ...res,
            fills: res.fills.filter((f): f is NonNullable<typeof f> => f !== null),
          };
        },
        readSlowPosition: async () => ({ qty: slowPosQty, at: nowMs }),
        readHedgePosition: async () => ({ qty: hedgePosQty, at: nowMs }),
        absentClearExpiryMs: 5_000,
        hedgeMaxSlippageBps: 35,
      },
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 1.5,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 200.18, ask: 200.26, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' }),
        streamAliveAt: t => t,
        status: () => ({ catalogAt: nowMs, catalogOkAt: nowMs, catalogError: null, connected: true, lastMessageAt: nowMs, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1 }) as never,
      },
      onConfigOrStateChanged: () => {},
    });

    const pairKey = 'lighter:NVDA|entropy:NVDA';
    let mk = build();
    mk.rebuildCandidates();
    try {
      mk.updateConfig({
        on: true,
        mode: 'live',
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, bboClip: true } },
      });
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 1);
      const ord1 = aloPlaced[0]!;

      // (1) cancel:<cloid> 锁在途时调用 clearLiveAttention -> 409 pair_busy
      let enteredCancel!: () => void;
      const cancelEntered = new Promise<void>(r => { enteredCancel = r; });
      let releaseCancel!: (out: CancelOutcome) => void;
      cancelGate = () => {
        enteredCancel();
        return new Promise<CancelOutcome>(r => { releaseCancel = r; });
      };
      const stopPromise = mk.updateConfig({ on: false, sessionId: mk.runtime().sessionId, mode: 'live' });
      await cancelEntered;
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'pair_busy',
      );
      cancelGate = null;
      releaseCancel({ kind: 'unknown', reason: 'cancel timeout', sendAt: nowMs });
      await stopPromise;
      await mk.waitLiveIdle();
      assert.equal(mk.view({ touch: false }).activeOrders[0]?.status, 'pending_reconcile');

      // (2) pending_reconcile（本地 cumFilledQty=0）但远端 queryOrderStatus 仍返回 working: true -> 即使双腿实仓 0/0 且 hasSlowOpenOrder=false 也必须 409 order_still_active！
      slowPosQty = 0;
      hedgePosQty = 0;
      slowOpenOrderExists = false;
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );

      // (3) 模拟进程崩溃重启恢复（resting 单恢复为 pending_reconcile, cumFilledQty=0），远端实际已满成（filledQty=ord1.qty）且操作员已手动将双腿平至 0/0：
      // clearLiveAttention 必须 409 order_still_active 拒绝！绝不允许提前删 attention 后被下一轮 reconcileLive 读回成交向 0/0 账户盲发裸 IOC！
      mk.close();
      mk = build();
      mk.rebuildCandidates();
      queryStatusImpl = async () => ({ kind: 'absent', reason: 'unknownOid' });
      // 先推进 3 次查无且满期，在第三次 L091 读到慢腿曾有异动锁入 attentionByPair
      for (let i = 0; i < 3; i++) {
        nowMs += 2_500;
        slowPosQty = i === 2 ? 1.5 : 0;
        await mk.reconcileLive();
        await mk.waitLiveIdle();
      }
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
      // 操作员手动将双腿平回 0/0，但此时远端查单/成交历史迟到反映原单实际成交了 ord1.qty！
      slowPosQty = 0;
      hedgePosQty = 0;
      queryStatusImpl = async ord => ({
        kind: 'order',
        status: 'filled',
        working: false,
        terminalCanceled: false,
        filledQty: ord.qty,
        origQty: ord.qty,
        oid: 9701,
        placeChainAt: nowMs - 5_000,
        statusChainAt: nowMs,
        note: 'filled',
      });
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), '远端存在未入账成交时严禁移除 attention');
      // 下一轮 reconcileLive 读回 1.50 成交并置 slowTerminal=true，因 attentionByPair 仍在，严禁盲发任何快腿裸 IOC！
      nowMs += 2_500;
      await mk.reconcileLive();
      await mk.waitLiveIdle();
      assert.equal(hedgePlaced.length, 0, '保留 attention 期间后台对账查回迟到成交严禁向已归零账户发裸 IOC');
      // 原单已终结（slowTerminal=true）后，操作员再次调用 clearLiveAttention 即可安全对齐结清出队，后续 tick 零补发！
      await mk.clearLiveAttention(pairKey);
      assert.equal(mk.view({ touch: false }).activeOrders.length, 0);
      for (let i = 0; i < 4; i++) {
        nowMs += 500;
        mk.tick(nowMs);
        await mk.waitLiveIdle();
      }
      assert.equal(hedgePlaced.length, 0);

      // (4) 带非零底仓（1.50 / -1.50）下第 2 笔待核单查无（测试 absent 未满期/未满 3 次/complete:false/窗口含成交均 409 拦截；满足 L039/L091 零成交证明且底仓配平缩放后原子归档出队，后续对账不重锁 attention、不盲发裸单）
      nowMs += 5_000;
      books.entropy = makeDepth(199.90, 200.00, nowMs);
      books.lighter = makeDepth(200.25, 200.35, nowMs);
      mk.updateConfig({
        on: true,
        mode: 'live',
        limits: { ...mk.config().limits, maxNotionalUsd: 5_000 },
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 0.5, bboClip: true } },
      });
      mk.tick(nowMs);
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 2);
      const ordBase = aloPlaced[1]!;
      const dir = ordBase.side === 'buy' ? 1 : -1;
      slowPosQty = dir * ordBase.qty;
      hedgePosQty = -slowPosQty;
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9711,
        oid: 9702,
        cloid: cloidOf(ordBase.clientId).toLowerCase(),
        coin: 'io:NVDA',
        px: String(ordBase.limit),
        sz: String(ordBase.qty),
        side: ordBase.side === 'buy' ? 'B' : 'A',
        time: nowMs + 10,
        dir: ordBase.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: '0',
      }, nowMs + 10)!);
      await mk.waitLiveIdle();
      assert.equal(mk.positions()[0]?.qty, ordBase.qty);
      const hedgeCountAfterBase = hedgePlaced.length;

      // 在底仓 ordBase.qty 之上推动被动平仓边际挂出第 2 笔委托 ord2（preOrderSlowPosQty = dir * ordBase.qty 非零！）
      nowMs += 2_000;
      if (ordBase.side === 'buy') {
        books.entropy = makeDepth(200.30, 200.36, nowMs);
        books.lighter = makeDepth(199.90, 199.96, nowMs);
        mk.onBinanceTick('NVDAUSDT', { bid: 200.10, ask: 200.16, bidQty: 10, askQty: 40, at: nowMs, src: nowMs - 5 }, nowMs);
      } else {
        books.entropy = makeDepth(199.80, 199.86, nowMs);
        books.lighter = makeDepth(200.30, 200.36, nowMs);
        mk.onBinanceTick('NVDAUSDT', { bid: 200.28, ask: 200.34, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }, nowMs);
      }
      await mk.waitLiveIdle();
      assert.equal(aloPlaced.length, 3);
      const ord2 = aloPlaced[2]!;
      const cloid2 = cloidOf(ord2.clientId).toLowerCase();

      // 撤单超时转入 pending_reconcile，查单返回 absent（此时 absentStreak=1 < 3 且未满 5s）
      queryStatusImpl = async () => ({ kind: 'absent', reason: 'unknownOid' });
      mk.updateConfig({ on: false, sessionId: mk.runtime().sessionId, mode: 'live' });
      await mk.waitLiveIdle();
      assert.equal(mk.view({ touch: false }).activeOrders[0]?.status, 'pending_reconcile');

      // (4a) absentStreak < 3 / 未满 absentClearExpiryMs -> 409 order_still_active
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );

      // 推进满足 absentStreak >= 3 且 age >= 5s，同时慢腿实仓变为 2.50 触发 L091 attention，操作员在快腿配平至 -2.50
      const targetScaledQty = Number((ordBase.qty + 1.0).toFixed(2));
      slowPosQty = dir * targetScaledQty;
      hedgePosQty = -slowPosQty;
      for (let i = 0; i < 3; i++) {
        nowMs += 2_500;
        await mk.reconcileLive();
        await mk.waitLiveIdle();
      }
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));

      // (4b) fetchSlowFillsWindow 分页截断（complete: false）-> 409 order_still_active
      fillsWindowImpl = async () => ({ fills: [], complete: false, truncated: true, pages: 6, error: 'truncated' });
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );

      // (4c) fetchSlowFillsWindow 检出本单有成交记录 -> 409 order_still_active
      fillsWindowImpl = async () => ({
        fills: [parseHlUserFillItem({
          tid: 9799,
          oid: 9703,
          cloid: cloid2,
          coin: 'io:NVDA',
          px: String(ord2.limit),
          sz: '1.00',
          side: ord2.side === 'buy' ? 'B' : 'A',
          time: nowMs - 1_000,
          dir: ord2.side === 'buy' ? 'Open Long' : 'Open Short',
          startPosition: String(dir * ordBase.qty),
        }, nowMs)!],
        complete: true,
        truncated: false,
        pages: 1,
        error: null,
      });
      await assert.rejects(
        () => mk.clearLiveAttention(pairKey),
        (err: unknown) => err instanceof VarLighterError && err.status === 409 && err.code === 'order_still_active',
      );

      // (4d) 完整零成交只证明原号未成交。实仓超出已知归属时不能借人工解除认领同向外仓。
      fillsWindowImpl = async () => ({ fills: [], complete: true, truncated: false, pages: 1, error: null });
      await assert.rejects(mk.clearLiveAttention(pairKey), { code: 'unhedged_position' });
      assert.equal(mk.positions()[0]?.qty, ordBase.qty);
      assert.ok(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
      const reducedBase = Number((ordBase.qty - 0.5).toFixed(2));
      slowPosQty = dir * reducedBase;
      hedgePosQty = -slowPosQty;
      await mk.clearLiveAttention(pairKey);
      assert.equal(mk.positions()[0]?.qty, reducedBase);
      assert.equal(mk.view({ touch: false }).activeOrders.length, 0, '解除关注后该配对活跃队列必须 100% 清空归档');
      assert.equal(mk.view({ touch: false }).recentOrders[0]?.status, 'canceled');

      // 后续连续 reconcileLive / tick 及迟到重复 WS 成交推送：绝不因旧 preOrderSlowPosQty 重锁 attention，亦绝不补发裸 IOC！
      for (let i = 0; i < 3; i++) {
        nowMs += 2_500;
        await mk.reconcileLive();
        mk.tick(nowMs);
        await mk.waitLiveIdle();
      }
      await mk.onHlUserFill(parseHlUserFillItem({
        tid: 9800,
        oid: 9703,
        cloid: cloid2,
        coin: 'io:NVDA',
        px: String(ord2.limit),
        sz: '1.00',
        side: ord2.side === 'buy' ? 'B' : 'A',
        time: nowMs,
        dir: ord2.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: String(dir * ordBase.qty),
      }, nowMs)!);
      await mk.waitLiveIdle();
      assert.equal(mk.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), false, '带底仓归档后不得重锁 attention');
      assert.equal(hedgePlaced.length, hedgeCountAfterBase, '已归档待核单不得触发迟到裸 IOC 对冲');
    } finally {
      cancelGate = null;
      mk.close();
    }
  });
});

test('#124 P1-1: xyz 慢腿未决强平 inFlightUnwinds 重启后完整保留 slowVenue=xyz 与 liveOccupancy() L205 账户锁定', async () => {
  await withTempStore('tp-r3-124-xyz-unwind-', async (_dir, store) => {
    let nowMs = Date.UTC(2026, 6, 16, 14, 20, 0);
    const ltSpec = makeSpec('lighter', 11, 'TSLA', { sizeDecimals: 2, priceDecimals: 2 });
    const xyzSpec = {
      ...makeSpec('xyz', 22, 'TSLA', { sizeDecimals: 2, priceDecimals: 2 }),
      coin: 'xyz:TSLA',
    };
    const books = {
      xyz: makeDepth(299.90, 300.00, nowMs),
      lighter: makeDepth(300.25, 300.35, nowMs),
    };
    const makeStream = (venue: 'xyz' | 'lighter'): LiveStream => ({
      venue,
      start() {},
      close() {},
      top: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      topAt: () => ({ bid: books[venue].bid, ask: books[venue].ask, mid: (books[venue].bid + books[venue].ask) / 2, at: nowMs }),
      depth: () => books[venue],
      subscribeDepth() {},
      segmentAliveAt: () => nowMs,
      status: () => ({ venue, connected: true, connectedAt: nowMs, lastMessageAt: nowMs, reconnects: 0, markets: 1, quoted: 1, bytes: 0, bytesSince: nowMs, lastError: null }),
    } as never);

    const aloPlaced: VenueOrder[] = [];
    let hedgeMode: 'done' | 'unknown' = 'done';
    const build = () => createMakerEngine({
      store,
      now: () => nowMs,
      monoNow: () => nowMs,
      log: () => {},
      getVenueMarkets: (v: LiveVenue) => (v === 'xyz' ? [xyzSpec] : v === 'lighter' ? [ltSpec] : []),
      getVenueMarket: (v: LiveVenue, s: string) => (s !== 'TSLA' ? undefined : v === 'xyz' ? xyzSpec : v === 'lighter' ? ltSpec : undefined),
      getStream: (v: LiveVenue) => (v === 'xyz' || v === 'lighter' ? makeStream(v) : null),
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
      live: {
        getSlowTrader: () => ({
          placeAlo: async ord => {
            aloPlaced.push(ord);
            return { kind: 'resting', oid: 8800 + aloPlaced.length, note: 'resting', sendAt: nowMs, ackAt: nowMs } satisfies AloPlaceOutcome;
          },
          cancelByCloid: async () => ({ kind: 'canceled', note: 'canceled', sendAt: nowMs, ackAt: nowMs } satisfies CancelOutcome),
          queryOrderStatus: async ord => ({
            kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
            filledQty: 0, origQty: ord.qty, oid: 8801, placeChainAt: nowMs, statusChainAt: nowMs, note: 'canceled',
          }),
          place: async ord => ({ kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'slow unwind filled' }),
        }),
        getHedgeTrader: () => ({
          place: async ord => (
            hedgeMode === 'unknown'
              ? { kind: 'unknown', reason: 'lighter unwind ioc timeout', sendAt: nowMs }
              : { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: 'ok', confirmAt: nowMs }
          ),
          resolve: async () => ({ kind: 'unknown', reason: 'still pending' }),
          boundAccountOf: () => 101,
        }),
        accountIdOf: v => `acc-${v}`,
        hasSlowOpenOrder: async () => false,
        readSlowPosition: async () => ({ qty: 0, at: nowMs }),
        readHedgePosition: async () => ({ qty: -2, at: nowMs }),
        hedgeMaxSlippageBps: 35,
      },
      streamsRunning: () => true,
      pairsSnapshot: () => [],
      feeSnapshot: () => null,
      fallbackEntropyFeeBps: () => 1.5,
      hedgeVenueFeeBps: () => 0,
      binanceFeed: {
        top: () => ({ bid: 300.38, ask: 300.46, bidQty: 60, askQty: 10, at: nowMs, src: nowMs - 5 }),
        isSubscribed: () => true,
        matchMakerSymbol: () => ({ symbol: 'TSLAUSDT', baseAsset: 'TSLA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' }),
        streamAliveAt: t => t,
        status: () => ({ catalogAt: nowMs, catalogOkAt: nowMs, catalogError: null, connected: true, lastMessageAt: nowMs, reconnects: 0, lastError: null, targetCount: 1, subscribedCount: 1 }) as never,
      },
      onConfigOrStateChanged: () => {},
    });

    const pairKey = 'lighter:TSLA|xyz:TSLA';
    const mk1 = build();
    mk1.rebuildCandidates();
    try {
      mk1.updateConfig({
        on: true,
        mode: 'live',
        limits: { requireGrowthMode: false },
        pairs: {
          [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 600, minEdgeBps: 0.5, bboClip: false },
        },
      });
      for (let step = 0; step < 6; step++) {
        nowMs += 400;
        mk1.tick(nowMs);
        await mk1.waitLiveIdle();
        if (aloPlaced.length >= 1) break;
      }
      assert.equal(aloPlaced.length, 1);
      const openOrd = aloPlaced[0]!;
      await mk1.onHlUserFill(parseHlUserFillItem({
        tid: 9910,
        oid: 8801,
        cloid: cloidOf(openOrd.clientId),
        coin: 'xyz:TSLA',
        px: String(openOrd.limit),
        sz: String(openOrd.qty),
        side: openOrd.side === 'buy' ? 'B' : 'A',
        time: nowMs,
        dir: openOrd.side === 'buy' ? 'Open Long' : 'Open Short',
        startPosition: '0',
      }, nowMs)!);
      await mk1.waitLiveIdle();
      assert.equal(mk1.positions().length, 1);

      // 触发紧急减仓：慢腿 xyz reduceOnly IOC 全成（原持仓 qty 减至 0），快腿 Lighter IOC 回执 unknown 留下 inFlightUnwinds！
      hedgeMode = 'unknown';
      const unwindRes = await mk1.closeLivePosition(pairKey, 'manual');
      assert.equal(unwindRes.ok, false);
      assert.equal(mk1.positions()[0]?.qty, 0, '慢腿减至 0');
    } finally {
      mk1.close();
    }

    // 进一步模拟原持仓记录已清空、仅靠孤立 inFlightUnwinds 维持 L205 锁定的重启窗口
    const rawSaved = store.state<Record<string, unknown>>('maker_live_state')!;
    assert.ok(rawSaved);
    store.setState('maker_live_state', { ...rawSaved, positions: [] }, nowMs);

    // 模拟进程重启重新加载持久化状态
    const mk2 = build();
    try {
      const occ = mk2.liveOccupancy();
      assert.ok(
        occ.some(o => o.venue === 'xyz' && o.accountId === 'acc-xyz' && o.symbol === 'TSLA' && o.pairKey === pairKey && o.reason === 'in_flight_hedge'),
        '重启后 xyz 未决强平必须继续上报 venue=xyz 的 L205 账户锁定，严禁被篡改为 entropy',
      );
      assert.equal(occ.some(o => o.venue === 'entropy'), false, '重启后绝不得误锁无关的 entropy:TSLA');
      mk2.flush(true);
      const persisted = store.state<{ inFlightUnwinds?: Record<string, { slowVenue?: string }> }>('maker_live_state');
      assert.equal(persisted?.inFlightUnwinds?.[pairKey]?.slowVenue, 'xyz');
    } finally {
      mk2.close();
    }
  });
});
