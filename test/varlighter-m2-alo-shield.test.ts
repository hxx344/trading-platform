// 策略 3（docs/dexspread.md §66.5 M2）实盘 Hyperliquid ALO 挂撤单、泛化私有流（entropy/xyz/hl 主盘）、
// 动态 BBO 深度限幅微切片、每小时 :58:30–:01:30 UTC 整点防毒护盾、[00m..04m] 顺资费禁主动 Taker 平仓（L084 豁免）
// 与双腿 ADL 被动减仓对侧三档保护限价 reduceOnly IOC 同步减仓完整单测及 R3 失败路径测试。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { createMarginGuardian } from '../src/varlighter/margin-guardian.ts';
import { accountHashOf } from '../src/varlighter/livekeys.ts';
import {
  readArbConfig,
  computeArbCarryBpsPerHour,
  evaluateArbPostSettlementTakerClose,
  isPostSettlementUnwindWindow,
} from '../src/varlighter/arb-adaptive.ts';
import {
  EntropyExecStream,
  createHyperliquidAloTrader,
  type HyperliquidAloTrader,
} from '../src/varlighter/entropy-exec.ts';
import type { DepthSnapshot, LiveStream, SocketLike } from '../src/varlighter/feeds.ts';
import {
  HL_ADL_MAX_ATTEMPTS,
  HL_FILL_PAGE_LIMIT,
  HyperliquidPrivateStream,
  classifyHlOpenOrdersForSettledLag,
  classifyHyperliquidAdlFill,
  fetchHyperliquidClearinghousePositions,
  fetchHyperliquidOpenOrders,
  fetchHyperliquidUserFillsWindow,
  parseHlOrderUpdateItem,
  parseHlUserFillItem,
  planCounterpartyAdlReduceIoc,
  scrubHlPrivate,
  selectHlAdlTier,
  type HlOpenOrderEntry,
  type HlUserFillEvent,
  type HlUserFillsWindowResult,
  type SettledOwnHlOrder,
} from '../src/varlighter/hl-private.ts';
import {
  evaluatePostSettlementUnwindGuard,
  planL2BandArb,
} from '../src/varlighter/l2-arb.ts';
import {
  createMakerEngine,
  type HlMainMarketInput,
  type MakerLiveExecutionDeps,
  type MakerLiveHedgeTrader,
} from '../src/varlighter/maker-engine.ts';
import {
  checkToxicCancelForOrder,
  computeBboMicroClipUsd,
  computeBookTopDepthUsd,
  evaluateMakerPostSettlementTakerFreeze,
  evaluateMakerSignal,
  evaluateSettlementClockShield,
} from '../src/varlighter/maker-signal.ts';
import {
  DEFAULT_MAKER_CONFIG,
  DEFAULT_MAKER_PAIR,
  MAKER_LIVE_STATE_KEY,
  makerSlowCoinOf,
  parseHyperliquidCoin,
  parseMakerConfig,
  parseMakerPairKey,
  type CanonicalMakerSlowVenue,
  type MakerHedgeVenue,
  type MakerOrderRecord,
} from '../src/varlighter/maker-types.ts';
import type { LiveVenue, MarketSpec } from '../src/varlighter/model.ts';
import {
  cloidOf,
  ORDER_EXPIRY_MS,
  type AloPlaceOutcome,
  type CancelOutcome,
  type OrderOutcome,
  type OrderStatusInspect,
  type ResolveOutcome,
  type VenueOrder,
} from '../src/varlighter/orders.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { routePage, varLighterViews } from '../src/dex/host.ts';
import { createLiveKeysStore, effectiveEntropyKey } from '../src/varlighter/livekeys.ts';
import { createVarLighterEngine } from '../src/varlighter/engine.ts';
import {
  MAKER_LIMIT_RANGES as FORM_LIMIT_RANGES,
  makerConfigToForm,
  parseMakerConfigForm,
} from '../web/src/varlighter/varlighter-maker-form.ts';

// 仅测试用途的确定性虚拟私钥与地址（非真实链上账户）
const TEST_PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const TEST_USER_ADDRESS = '0x1234567890abcdef1234567890abcdef12345678';

function makeSpec(
  venue: MarketSpec['venue'],
  id: number,
  symbol: string,
  overrides?: Partial<MarketSpec>,
): MarketSpec {
  return {
    venue,
    id,
    symbol,
    name: symbol,
    coin: venue === 'entropy' ? `io:${symbol}` : venue === 'xyz' ? `xyz:${symbol}` : symbol,
    mark: 100,
    index: 100,
    sizeDecimals: 2,
    priceDecimals: 2,
    minBase: 0.1,
    minQuote: 10,
    takerFeeBps: venue === 'lighter' || venue === 'rh' ? 0 : 0.9,
    growthMode: venue === 'entropy' || venue === 'xyz' ? 'enabled' : undefined,
    fundingHourly: 0,
    ...overrides,
  };
}

function makeHlMainSpec(id: number, symbol: string, overrides?: Partial<HlMainMarketInput>): HlMainMarketInput {
  return {
    venue: 'hl',
    id,
    symbol,
    name: symbol,
    coin: symbol,
    mark: 100,
    index: 100,
    sizeDecimals: 3,
    priceDecimals: 1,
    minBase: 0.01,
    minQuote: 10,
    takerFeeBps: 4.5,
    fundingHourly: 0,
    ...overrides,
  };
}

function makeBook(
  bid: number,
  ask: number,
  at: number,
  topSz = 20,
  deepSz = 60,
): DepthSnapshot & { bids: [number, number][]; asks: [number, number][] } {
  const tick = bid >= 1_000 ? 1 : 0.05;
  return {
    bid,
    ask,
    bid1k: bid,
    ask1k: ask,
    bid100k: bid,
    ask100k: ask,
    at,
    src: at - 20,
    bids: [
      [bid, topSz],
      [Number((bid - tick).toFixed(4)), deepSz],
      [Number((bid - tick * 2).toFixed(4)), deepSz],
    ],
    asks: [
      [ask, topSz],
      [Number((ask + tick).toFixed(4)), deepSz],
      [Number((ask + tick * 2).toFixed(4)), deepSz],
    ],
  };
}

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  send(data: string): void {
    this.sent.push(data);
  }

  pushJson(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

function createFakeStream(books: Map<number, DepthSnapshot>, clock: () => number): LiveStream {
  return {
    venue: 'entropy',
    start() {},
    close() {},
    top(marketId: number) {
      const b = books.get(marketId);
      return b ? { bid: b.bid, ask: b.ask, mid: (b.bid + b.ask) / 2, at: b.at } : null;
    },
    topAt(marketId: number) {
      const b = books.get(marketId);
      return b ? { bid: b.bid, ask: b.ask, mid: (b.bid + b.ask) / 2, at: b.at } : null;
    },
    depth(marketId: number): DepthSnapshot | null {
      return books.get(marketId) ?? null;
    },
    subscribeDepth() {},
    segmentAliveAt(nowMs: number) {
      return nowMs;
    },
    status(markets = books.size) {
      return {
        venue: 'entropy',
        connected: true,
        connectedAt: clock(),
        lastMessageAt: clock(),
        reconnects: 0,
        markets,
        quoted: books.size,
        bytes: 0,
        bytesSince: clock(),
        lastError: null,
      };
    },
  } as unknown as LiveStream;
}

interface LiveRigOptions {
  initialClock?: number;
  slowResolve?: HyperliquidAloTrader['resolve'];
  slowTraders?: Partial<Record<CanonicalMakerSlowVenue, HyperliquidAloTrader | null>>;
  hedgeTraders?: Partial<Record<MakerHedgeVenue, MakerLiveHedgeTrader | null>>;
  accountIdOf?: (venue: CanonicalMakerSlowVenue | MakerHedgeVenue) => string | null;
  externalBlocker?: MakerLiveExecutionDeps['externalBlocker'];
  hasSlowOpenOrder?: MakerLiveExecutionDeps['hasSlowOpenOrder'];
  fetchSlowFillsWindow?: MakerLiveExecutionDeps['fetchSlowFillsWindow'];
  readSlowPosition?: MakerLiveExecutionDeps['readSlowPosition'];
  readHedgePosition?: MakerLiveExecutionDeps['readHedgePosition'];
  readHedgeShardPositions?: MakerLiveExecutionDeps['readHedgeShardPositions'];
  hedgeAccountIndices?: MakerLiveExecutionDeps['hedgeAccountIndices'];
  peekFreshHedgeAccountBaseline?: MakerLiveExecutionDeps['peekFreshHedgeAccountBaseline'];
  absentClearExpiryMs?: number;
}

function createLiveTestRig(opts?: LiveRigOptions) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-vl-m2-alo-'));
  const store = openVarLighterStore(join(dir, 'varlighter.sqlite'));
  let nowMs = opts?.initialClock ?? Date.UTC(2026, 5, 15, 14, 20, 0);

  const lighterNvda = makeSpec('lighter', 101, 'NVDA', { mark: 200 });
  const lighterBtc = makeSpec('lighter', 102, 'BTC', { mark: 60_000, sizeDecimals: 3, priceDecimals: 1, minBase: 0.01 });
  const rhNvda = makeSpec('rh', 201, 'NVDA', { mark: 200 });
  const entropyNvda = makeSpec('entropy', 1, 'NVDA', { mark: 200, takerFeeBps: 0.9, growthMode: 'enabled' });
  const xyzNvda = makeSpec('xyz', 2, 'NVDA', { mark: 200, takerFeeBps: 0.9, growthMode: 'enabled' });
  const hlMainBtc = makeHlMainSpec(0, 'BTC', { mark: 60_000 });

  const books = {
    lighter: new Map<number, DepthSnapshot>([
      [101, makeBook(200.20, 200.30, nowMs)],
      [102, makeBook(60_020, 60_030, nowMs, 2, 5)],
    ]),
    rh: new Map<number, DepthSnapshot>([[201, makeBook(200.20, 200.30, nowMs)]]),
    entropy: new Map<number, DepthSnapshot>([[1, makeBook(199.90, 200.00, nowMs)]]),
    xyz: new Map<number, DepthSnapshot>([[2, makeBook(199.90, 200.00, nowMs)]]),
    hl: new Map<number, DepthSnapshot>([[0, makeBook(59_980, 60_000, nowMs, 2, 5)]]),
  };

  const streams = {
    lighter: createFakeStream(books.lighter, () => nowMs),
    rh: createFakeStream(books.rh, () => nowMs),
    entropy: createFakeStream(books.entropy, () => nowMs),
    xyz: createFakeStream(books.xyz, () => nowMs),
    hl: createFakeStream(books.hl, () => nowMs),
  };

  const binanceQuotes = new Map<string, { bid: number; ask: number; bidQty: number; askQty: number; at: number; src: number }>([
    ['NVDAUSDT', { bid: 200.15, ask: 200.25, bidQty: 40, askQty: 10, at: nowMs, src: nowMs - 5 }],
    ['BTCUSDT', { bid: 60_015, ask: 60_025, bidQty: 5, askQty: 1, at: nowMs, src: nowMs - 5 }],
  ]);

  const placedAloCalls: Array<{ venue: CanonicalMakerSlowVenue; order: VenueOrder; cloid: string }> = [];
  const cancelCalls: Array<{ venue: CanonicalMakerSlowVenue; clientId: number; cloid: string }> = [];
  const slowIocCalls: Array<{ venue: CanonicalMakerSlowVenue; order: VenueOrder }> = [];
  const hedgeIocCalls: Array<{ venue: MakerHedgeVenue; order: VenueOrder }> = [];

  let nextOid = 50_000;
  const defaultPlaceAloHandler = async (venue: CanonicalMakerSlowVenue, order: VenueOrder): Promise<AloPlaceOutcome> => {
    placedAloCalls.push({ venue, order, cloid: cloidOf(order.clientId) });
    return { kind: 'resting', oid: ++nextOid, note: '已挂入簿', sendAt: nowMs, ackAt: nowMs };
  };
  let placeAloImpl: (venue: CanonicalMakerSlowVenue, order: VenueOrder) => Promise<AloPlaceOutcome> = defaultPlaceAloHandler;
  let cancelImpl: (venue: CanonicalMakerSlowVenue, order: Pick<VenueOrder, 'market' | 'clientId'>) => Promise<CancelOutcome> = async (venue, order) => {
    cancelCalls.push({ venue, clientId: order.clientId, cloid: cloidOf(order.clientId) });
    return { kind: 'canceled', note: '已撤单', sendAt: nowMs, ackAt: nowMs };
  };
  let queryStatusImpl: (venue: CanonicalMakerSlowVenue, order: VenueOrder) => Promise<OrderStatusInspect> = async (venue, order) => {
    const index = placedAloCalls.findIndex(c => c.venue === venue && c.order.clientId === order.clientId);
    if (index < 0) return { kind: 'absent', reason: '未找到指定委托' };
    return {
      kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
      filledQty: 0, origQty: placedAloCalls[index]!.order.qty, oid: 50001 + index,
      placeChainAt: nowMs, statusChainAt: nowMs, note: '已撤单',
    };
  };
  let slowIocImpl: (venue: CanonicalMakerSlowVenue, order: VenueOrder) => Promise<OrderOutcome> = async (venue, order) => {
    slowIocCalls.push({ venue, order });
    return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '慢腿 IOC 成交', confirmAt: nowMs, confirmSource: 'sync' };
  };
  let hedgePlaceImpl: (venue: MakerHedgeVenue, order: VenueOrder) => Promise<OrderOutcome> = async (venue, order) => {
    hedgeIocCalls.push({ venue, order });
    const book = venue === 'lighter' ? books.lighter.get(order.market.id) : books.rh.get(order.market.id);
    const px = book ? (order.side === 'buy' ? book.ask : book.bid) : order.limit;
    return { kind: 'done', filledQty: order.qty, avgPrice: px, note: 'Lighter 0bps IOC 成交', confirmAt: nowMs, confirmSource: 'sync' };
  };
  let hedgeResolveImpl: ((venue: MakerHedgeVenue, order: VenueOrder) => Promise<ResolveOutcome>) | null = null;

  const makeDefaultSlowTrader = (venue: CanonicalMakerSlowVenue): HyperliquidAloTrader => ({
    placeAlo: (order) => placeAloImpl(venue, order),
    cancelByCloid: (order) => cancelImpl(venue, order),
    queryOrderStatus: (order) => queryStatusImpl(venue, order),
    place: (order) => slowIocImpl(venue, order),
    resolve: opts?.slowResolve,
  });

  const makeDefaultHedgeTrader = (venue: MakerHedgeVenue): MakerLiveHedgeTrader => ({
    place: (order) => hedgePlaceImpl(venue, order),
    resolve: (order) => hedgeResolveImpl ? hedgeResolveImpl(venue, order) : Promise.resolve({ kind: 'unknown', reason: '未注入 resolve' }),
  });

  const slowTraders: Record<CanonicalMakerSlowVenue, HyperliquidAloTrader | null> = {
    entropy: opts?.slowTraders && 'entropy' in opts.slowTraders ? opts.slowTraders.entropy! : makeDefaultSlowTrader('entropy'),
    xyz: opts?.slowTraders && 'xyz' in opts.slowTraders ? opts.slowTraders.xyz! : makeDefaultSlowTrader('xyz'),
    hl: opts?.slowTraders && 'hl' in opts.slowTraders ? opts.slowTraders.hl! : makeDefaultSlowTrader('hl'),
  };
  const hedgeTraders: Record<MakerHedgeVenue, MakerLiveHedgeTrader | null> = {
    lighter: opts?.hedgeTraders && 'lighter' in opts.hedgeTraders ? opts.hedgeTraders.lighter! : makeDefaultHedgeTrader('lighter'),
    rh: opts?.hedgeTraders && 'rh' in opts.hedgeTraders ? opts.hedgeTraders.rh! : makeDefaultHedgeTrader('rh'),
  };

  let hasSlowOpenOrderImpl = opts?.hasSlowOpenOrder;
  let fetchFillsImpl = opts?.fetchSlowFillsWindow;
  let readSlowPosImpl = opts?.readSlowPosition;
  let readHedgePosImpl = opts?.readHedgePosition;

  const buildEngine = () => createMakerEngine({
    store,
    now: () => nowMs,
    monoNow: () => nowMs,
    log: () => {},
    getVenueMarkets(venue: LiveVenue): readonly MarketSpec[] {
      if (venue === 'lighter') return [lighterNvda, lighterBtc];
      if (venue === 'rh') return [rhNvda];
      if (venue === 'entropy') return [entropyNvda];
      if (venue === 'xyz') return [xyzNvda];
      return [];
    },
    getVenueMarket(venue: LiveVenue, symbol: string): MarketSpec | undefined {
      const list = this.getVenueMarkets(venue);
      return list.find(m => m.symbol === symbol);
    },
    getStream(venue: LiveVenue): LiveStream | null {
      return streams[venue] ?? null;
    },
    isDepthSubscribed: () => true,
    isDepthSlotFull: () => false,
    hlMain: {
      getMarkets: () => [hlMainBtc],
      getMarket: (sym) => (sym === 'BTC' ? hlMainBtc : undefined),
      getStream: () => streams.hl,
      isDepthSubscribed: () => true,
      isDepthSlotFull: () => false,
    },
    live: {
      getSlowTrader: v => slowTraders[v],
      getHedgeTrader: v => hedgeTraders[v],
      accountIdOf: opts?.accountIdOf,
      externalBlocker: opts?.externalBlocker,
      hasSlowOpenOrder: (v, cloid, oid, sig) => (hasSlowOpenOrderImpl ? hasSlowOpenOrderImpl(v, cloid, oid, sig) : Promise.resolve(false)),
      fetchSlowFillsWindow: req => (fetchFillsImpl ? fetchFillsImpl(req) : Promise.resolve({ fills: [], complete: true, truncated: false, pages: 1, error: null })),
      readSlowPosition: (v, s, sig) => (readSlowPosImpl ? readSlowPosImpl(v, s, sig) : Promise.resolve({ qty: 0, at: nowMs })),
      readHedgePosition: (v, s, sig) => (readHedgePosImpl ? readHedgePosImpl(v, s, sig) : Promise.resolve({ qty: 0, at: nowMs })),
      readHedgeShardPositions: opts?.readHedgeShardPositions,
      hedgeAccountIndices: opts?.hedgeAccountIndices,
      peekFreshHedgeAccountBaseline: opts?.peekFreshHedgeAccountBaseline,
      privateStreamsConnected: () => 1,
      absentClearExpiryMs: opts?.absentClearExpiryMs ?? 5_000,
    },
    streamsRunning: () => true,
    pairsSnapshot: () => [],
    feeSnapshot: () => ({
      at: nowMs,
      accountHash: 'test-hash',
      userCrossRate: 0.00045,
      userAddRate: 0,
      referralDiscount: 0,
      stakingDiscount: 0,
      hypePriceUsd: 25,
      assumedFeeBps: 0.9,
    }),
    fallbackEntropyFeeBps: m => m.takerFeeBps,
    hedgeVenueFeeBps: () => 0,
    binanceFeed: {
      top: (sym) => binanceQuotes.get(sym) ?? null,
      isSubscribed: () => true,
      matchMakerSymbol: (sym) => {
        if (sym === 'NVDA') return { symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY' };
        if (sym === 'BTC') return { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', contractType: 'PERPETUAL', underlyingType: 'COIN' };
        return null;
      },
      streamAliveAt: t => t,
      status: () => ({
        catalogAt: nowMs,
        catalogOkAt: nowMs,
        catalogError: null,
        connected: true,
        lastMessageAt: nowMs,
        reconnects: 0,
        lastError: null,
        targetCount: 2,
        subscribedCount: 2,
      }) as unknown as ReturnType<Parameters<typeof createMakerEngine>[0]['binanceFeed']['status']>,
    },
    onConfigOrStateChanged: () => {},
  });

  const engine = buildEngine();
  engine.rebuildCandidates();

  const advanceClock = (deltaMs: number) => {
    nowMs += deltaMs;
    for (const map of Object.values(books)) {
      for (const [id, b] of map) {
        map.set(id, { ...b, at: nowMs, src: nowMs - 20 });
      }
    }
    for (const [sym, q] of binanceQuotes) {
      binanceQuotes.set(sym, { ...q, at: nowMs, src: nowMs - 5 });
    }
  };

  const cleanup = () => {
    engine.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    store,
    engine,
    buildEngine,
    books,
    specs: { lighterNvda, lighterBtc, rhNvda, entropyNvda, xyzNvda, hlMainBtc },
    binanceQuotes,
    placedAloCalls,
    cancelCalls,
    slowIocCalls,
    hedgeIocCalls,
    now: () => nowMs,
    setClock: (next: number) => {
      const diff = next - nowMs;
      advanceClock(diff);
    },
    advanceClock,
    setPlaceAloImpl: (fn: typeof placeAloImpl) => { placeAloImpl = fn; },
    setCancelImpl: (fn: typeof cancelImpl) => { cancelImpl = fn; },
    setQueryStatusImpl: (fn: typeof queryStatusImpl) => { queryStatusImpl = fn; },
    setSlowIocImpl: (fn: typeof slowIocImpl) => { slowIocImpl = fn; },
    setHedgePlaceImpl: (fn: typeof hedgePlaceImpl) => { hedgePlaceImpl = fn; },
    setHedgeResolveImpl: (fn: typeof hedgeResolveImpl) => { hedgeResolveImpl = fn; },
    setHasSlowOpenOrderImpl: (fn: typeof hasSlowOpenOrderImpl) => { hasSlowOpenOrderImpl = fn; },
    setFetchFillsImpl: (fn: typeof fetchFillsImpl) => { fetchFillsImpl = fn; },
    setReadSlowPosImpl: (fn: typeof readSlowPosImpl) => { readSlowPosImpl = fn; },
    setReadHedgePosImpl: (fn: typeof readHedgePosImpl) => { readHedgePosImpl = fn; },
    cleanup,
  };
}

test('Maker 核零先归档：重启后沿原号、双户和分片解除关注，迟到反证和旧归档缺证仅可登记接管', async () => {
  const pairKey = 'lighter:NVDA|entropy:NVDA';
  for (const scenario of ['原单', '旧活动单', '迟到成交', '原号反证', '旧无绑定'] as const) {
    let changed = '', indices = scenario === '原单' ? [101] : [101, 102], truncated = true;
    let opposed = false;
    const rig = createLiveTestRig({
      accountIdOf: v => (v === changed ? 'new-' : 'old-') + v,
      hedgeAccountIndices: () => indices,
      readHedgeShardPositions: async () => ({ 101: opposed ? 1 : 0, 102: opposed ? -1 : 0 }),
      fetchSlowFillsWindow: async () => ({ fills: [], complete: !truncated, truncated, pages: 1, error: null }),
    });
    let engine = rig.engine;
    const restart = () => { engine.close(); engine = rig.buildEngine(); };
    const current = () => engine.view({ touch: false });
    const snapshot = () => rig.store.state<{ orders: { hedgeIndices?: number[] }[]; attentionOrders?: unknown[] }>(MAKER_LIVE_STATE_KEY)!;
    try {
      engine.updateConfig({ on: true, mode: 'live',
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1 } } });
      engine.tick();
      await engine.waitLiveIdle();
      rig.setCancelImpl(async () => ({ kind: 'unknown', reason: '断线' }));
      rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '查无' }));
      rig.advanceClock(100);
      rig.binanceQuotes.set('NVDAUSDT', { bid: 198.2, ask: 198.3, bidQty: 2, askQty: 80, at: rig.now(), src: rig.now() });
      engine.tick();
      await engine.waitLiveIdle();
      rig.advanceClock(6000);
      await engine.reconcileLive();
      truncated = false;
      rig.setReadSlowPosImpl(async () => ({ qty: 1.5, at: rig.now() }));
      rig.advanceClock(2000);
      await engine.reconcileLive();
      assert.deepEqual(current().liveStatus?.attentionPairs, [pairKey]);
      engine.close();
      if (scenario === '旧活动单') {
        const old = snapshot();
        delete old.orders[0]!.hedgeIndices;
        rig.store.setState(MAKER_LIVE_STATE_KEY, old, rig.now());
      }
      engine = rig.buildEngine();
      if (scenario === '旧活动单') {
        rig.setReadSlowPosImpl(async () => { changed = 'entropy'; return { qty: 0, at: rig.now() }; });
        rig.advanceClock(2000);
        await engine.reconcileLive();
        assert.equal(snapshot().orders.length, 1);
        assert.equal(snapshot().attentionOrders?.length, 0);
        changed = '';
        rig.setQueryStatusImpl(async (_venue, order) => ({
          kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0, origQty: order.qty, oid: 50001,
          placeChainAt: rig.now(), statusChainAt: rig.now(), note: '已撤单',
        }));
      }
      rig.setReadSlowPosImpl(async () => ({ qty: 0, at: rig.now() }));
      rig.advanceClock(2000);
      await engine.reconcileLive();
      await engine.waitLiveIdle();
      assert.equal(current().activeOrders.length, 0);
      assert.equal(snapshot().attentionOrders?.length, 1);
      assert.deepEqual(current().liveStatus?.attentionPairs, [pairKey]);
      assert.equal(engine.liveOccupancy().length, 2);
      const funnel = current().funnel;
      if (scenario === '旧无绑定') {
        engine.close();
        const legacy = snapshot();
        delete legacy.attentionOrders;
        rig.store.setState(MAKER_LIVE_STATE_KEY, legacy, rig.now());
        engine = rig.buildEngine();
      } else restart();
      const clear = () => engine.clearLiveAttention(pairKey);
      if (scenario === '迟到成交' || scenario === '原号反证' || scenario === '旧无绑定') {
        if (scenario === '原号反证') {
          rig.setQueryStatusImpl(async () => ({ kind: 'unknown', conflict: true, reason: '原标的或原数量冲突' }));
          await assert.rejects(clear, { code: 'order_still_active' });
          restart();
          rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '查无' }));
        }
        if (scenario === '迟到成交') {
          const placed = rig.placedAloCalls[0]!;
          await engine.onHlUserFill(parseHlUserFillItem({ tid: 8011, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA',
            px: String(placed.order.limit), sz: '0.1', side: 'B', time: rig.now() }, rig.now())!);
          restart();
        }
        await assert.rejects(clear, { code: scenario === '旧无绑定' ? 'account_changed' : 'archive_conflict' });
        assert.equal(engine.recordArchiveHandoff(pairKey).isolated, true);
        restart();
        assert.equal(current().liveStatus?.archiveHandoffs?.[0]?.at, rig.now());
        engine.recordArchiveHandoff(pairKey);
        assert.equal(rig.store.events(20).filter(e => e.message.includes('已登记人工接管')).length, 1);
        assert.deepEqual(current().liveStatus?.attentionPairs, [pairKey]);
      } else {
        if (scenario === '原单') {
          rig.setQueryStatusImpl(async () => ({ kind: 'unknown', reason: '节点临时不可读' }));
          await assert.rejects(clear, { code: 'order_still_active' });
          restart();
          rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '查无' }));
        }
        for (changed of ['lighter', 'entropy']) await assert.rejects(clear, { code: 'account_changed' });
        changed = '';
        if (scenario === '原单') {
          indices = [102];
          await assert.rejects(clear, { code: 'account_changed' });
          indices = [101];
        } else {
          rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '归档后单号过期' }));
          await assert.rejects(clear, /streak=1/);
          await assert.rejects(clear, /streak=1/);
          restart();
          rig.advanceClock(2000);
          await assert.rejects(clear, /streak=2/);
          rig.advanceClock(2000);
          opposed = true;
          await assert.rejects(clear, { code: 'hedge_shard_unverified' });
          opposed = false;
        }
        truncated = true;
        await assert.rejects(clear, /未完整/);
        truncated = false;
        rig.setReadSlowPosImpl(async () => { changed = 'entropy'; return { qty: 0, at: rig.now() }; });
        await assert.rejects(clear, { code: 'account_changed' });
        changed = '';
        rig.setReadSlowPosImpl(async () => ({ qty: 0, at: rig.now() }));
        const first = clear();
        await assert.rejects(clear, { code: 'pair_busy' });
        await first;
        restart();
        await clear();
        assert.deepEqual(current().liveStatus?.attentionPairs, []);
        assert.deepEqual(engine.liveOccupancy(), []);
        assert.equal(rig.store.events(20).filter(e => e.message.includes('人工复核已解除')).length, 1);
      }
      assert.deepEqual(current().funnel, funnel);
      assert.deepEqual([rig.placedAloCalls.length, rig.hedgeIocCalls.length, rig.slowIocCalls.length], [1, 0, 0]);
    } finally { engine.close(); rig.cleanup(); }
  }
});

describe('§66.5 M2 泛化场所（entropy / xyz / hl 主盘）、ALO 连接器与私有流对账', () => {
  test('parseMakerPairKey 与 parseHyperliquidCoin 精确隔离 io / xyz / hl 主盘，拒绝现货与其他未授权子盘（D1）', () => {
    const ent = parseMakerPairKey('lighter:NVDA|entropy:NVDA');
    assert.deepEqual(ent, {
      hedgeVenue: 'lighter',
      hedgeSymbol: 'NVDA',
      slowVenue: 'entropy',
      rawSlowVenue: 'entropy',
      entropySymbol: 'NVDA',
      slowSymbol: 'NVDA',
    });
    const xyz = parseMakerPairKey('rh:TSLA|xyz:TSLA');
    assert.equal(xyz?.slowVenue, 'xyz');
    const hlMain = parseMakerPairKey('lighter:BTC|hl-main:BTC');
    assert.equal(hlMain?.slowVenue, 'hl');
    assert.equal(hlMain?.rawSlowVenue, 'hl-main');
    assert.equal(parseMakerPairKey('lighter:BTC|para:BTC'), null);

    assert.deepEqual(parseHyperliquidCoin('io:NVDA'), { slowVenue: 'entropy', dex: 'io', symbol: 'NVDA', coin: 'io:NVDA' });
    assert.deepEqual(parseHyperliquidCoin('xyz:NVDA'), { slowVenue: 'xyz', dex: 'xyz', symbol: 'NVDA', coin: 'xyz:NVDA' });
    assert.deepEqual(parseHyperliquidCoin('BTC'), { slowVenue: 'hl', dex: null, symbol: 'BTC', coin: 'BTC' });
    // D1：严禁把 @ 现货索引、/ 现货交易对或 para:* 混入本策略慢腿
    assert.equal(parseHyperliquidCoin('@107'), null);
    assert.equal(parseHyperliquidCoin('PURR/USDC'), null);
    assert.equal(parseHyperliquidCoin('para:ANTH'), null);
    assert.equal(makerSlowCoinOf('hl-main', 'BTC', 'hl:BTC'), 'BTC');
  });

  test('createHyperliquidAloTrader 支持 hl 主盘免 perpDexs 直连 asset=id、xyz/entropy 子盘映射及 L084 撤单豁免 verifyAgent', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let verifyCalls = 0;
    const clientId = 0x4000_0000_0001;
    const expectedCloid = cloidOf(clientId);

    const fetchImpl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      requests.push({ url: String(url), body });
      if (body.type === 'perpDexs') {
        return Response.json([null, { name: 'xyz' }, { name: 'io' }]);
      }
      if (body.type === 'orderStatus') {
        return Response.json({
          status: 'order',
          order: {
            status: 'open',
            statusTimestamp: 1_700_000_000_100,
            order: {
              oid: 8899,
              cloid: expectedCloid,
              coin: requests.some(r => r.body.type === 'perpDexs') ? 'xyz:NVDA' : 'BTC',
              side: 'B',
              origSz: '0.5',
              sz: '0.5',
              limitPx: '60000',
              timestamp: 1_700_000_000_050,
            },
          },
        });
      }
      const action = body.action as Record<string, unknown> | undefined;
      if (action?.type === 'cancelByCloid') {
        return Response.json({ status: 'ok', response: { type: 'cancel', data: { statuses: ['success'] } } });
      }
      return Response.json({ status: 'ok', response: { type: 'order', data: { statuses: [{ resting: { oid: 8899 } }] } } });
    };

    // 1) HL 主盘（venue = 'hl-main'）：不请求 perpDexs，直接使用 market.id = 0；撤单跳过 verifyAgent（L084）
    const hlTrader = createHyperliquidAloTrader({
      key: { address: TEST_USER_ADDRESS, privateKey: TEST_PRIVATE_KEY },
      venue: 'hl-main',
      fetchImpl,
      now: () => 1_700_000_000_000,
      verifyAgent: async () => {
        verifyCalls++;
        return () => {};
      },
    });
    const btcMarket = makeSpec('entropy', 0, 'BTC', { coin: 'BTC', sizeDecimals: 3, priceDecimals: 1 });
    const order: VenueOrder = { market: btcMarket, side: 'buy', qty: 0.5, limit: 60_000, reduceOnly: false, clientId, verifyIdentity: true };
    const placedHl = await hlTrader.placeAlo(order, () => new AbortController().signal);
    assert.equal(placedHl.kind, 'resting');
    assert.equal(verifyCalls, 1);
    assert.equal(requests.some(r => r.body.type === 'perpDexs'), false, 'HL 主盘不应请求 perpDexs');
    const hlOrderAction = (requests[0]!.body.action as { orders: Array<{ a: number; t: { limit: { tif: string } } }> }).orders[0]!;
    assert.equal(hlOrderAction.a, 0);
    assert.equal(hlOrderAction.t.limit.tif, 'Alo');

    const inspectedHl = await hlTrader.queryOrderStatus(order, () => new AbortController().signal);
    assert.equal(inspectedHl.kind, 'order');

    // L084：即使 verifyAgent 在此刻因 /info 故障抛错，cancelByCloid 也必须成功跳过门禁发出撤单！
    const hlCancelTrader = createHyperliquidAloTrader({
      key: { address: TEST_USER_ADDRESS, privateKey: TEST_PRIVATE_KEY },
      venue: 'hl',
      fetchImpl,
      now: () => 1_700_000_000_200,
      verifyAgent: async () => { throw new Error('/info 503 故障'); },
    });
    const canceledHl = await hlCancelTrader.cancelByCloid({ market: btcMarket, clientId }, () => new AbortController().signal);
    assert.equal(canceledHl.kind, 'canceled');

    // 2) XYZ 子盘（venue = 'xyz'）：自动解析 perpDexs 序号 1 -> hip3Asset(1, 7) = 110007
    const xyzTrader = createHyperliquidAloTrader({
      key: { address: TEST_USER_ADDRESS, privateKey: TEST_PRIVATE_KEY },
      venue: 'xyz',
      fetchImpl,
      now: () => 1_700_000_000_300,
      verifyAgent: async () => () => {},
    });
    const xyzMarket = makeSpec('xyz', 7, 'NVDA');
    const placedXyz = await xyzTrader.placeAlo({ ...order, market: xyzMarket }, () => new AbortController().signal);
    assert.equal(placedXyz.kind, 'resting');
    const xyzSendReq = requests.at(-1)!;
    const xyzAsset = (xyzSendReq.body.action as { orders: Array<{ a: number }> }).orders[0]!.a;
    assert.equal(xyzAsset, 110_007);
  });

  test('EntropyExecStream 在 socket.send 之后断线一律返回 unknown 严禁回退 HTTP 重发（L039/L212）', async () => {
    let sock: FakeSocket | null = null;
    const stream = new EntropyExecStream({
      connect: () => {
        sock = new FakeSocket();
        return sock;
      },
      now: () => 1_000,
    });
    stream.start();
    sock!.open();
    assert.equal(stream.isReady(), true);

    const postPromise = stream.postAction({ action: { type: 'order' } }, new AbortController().signal);
    assert.equal(sock!.sent.length, 1);
    sock!.close();
    const res = await postPromise;
    assert.equal(res.kind, 'unknown', '已进入 socket.send 的请求断线后必须返回 unknown 绝不可返回 unavailable');
    stream.close();
  });

  test('HyperliquidPrivateStream 消费三盘 orderUpdates/userFills、去重 tid、区分快照/实时 ADL 并脱敏地址（L093/L207/L234）', async () => {
    const sockets: FakeSocket[] = [];
    const orderEvents: string[] = [];
    const fillTids: number[] = [];
    const adlTids: number[] = [];
    let reconnectCalls = 0;
    let clock = 1_750_000_000_000;

    const ownCloid = cloidOf(0x4000_0000_0010);
    const priv = new HyperliquidPrivateStream({
      user: TEST_USER_ADDRESS,
      connect: () => {
        const s = new FakeSocket();
        sockets.push(s);
        return s;
      },
      now: () => clock,
      monoNow: () => clock,
      knownOwnCloids: () => new Set([ownCloid]),
      onOrderUpdate: ev => orderEvents.push(`${ev.slowVenue}:${ev.symbol}:${ev.status}`),
      onUserFill: ev => fillTids.push(ev.tid),
      onAdlFill: ev => adlTids.push(ev.tid),
      onReconnected: () => { reconnectCalls++; },
    });

    priv.start();
    sockets[0]!.open();
    assert.equal(sockets[0]!.sent.length, 2);

    sockets[0]!.pushJson({ channel: 'subscriptionResponse', data: { subscription: { type: 'orderUpdates' } } });
    sockets[0]!.pushJson({ channel: 'subscriptionResponse', data: { subscription: { type: 'userFills' } } });
    assert.equal(priv.isSubscribed(), true);
    assert.equal(reconnectCalls, 0, '首次订阅不应误触发断线回补回调');

    // 三盘 orderUpdates（io / xyz / hl 主盘）正确分流，@107 现货自动过滤
    sockets[0]!.pushJson({
      channel: 'orderUpdates',
      data: [
        { status: 'open', statusTimestamp: clock, order: { oid: 1, cloid: ownCloid, coin: 'io:NVDA', side: 'B', limitPx: '200', origSz: '1.5', sz: '1.5' } },
        { status: 'filled', statusTimestamp: clock, order: { oid: 2, coin: 'xyz:TSLA', side: 'A', limitPx: '300', origSz: '1', sz: '0' } },
        { status: 'open', statusTimestamp: clock, order: { oid: 3, coin: 'BTC', side: 'B', limitPx: '60000', origSz: '0.1', sz: '0.1' } },
        { status: 'open', statusTimestamp: clock, order: { oid: 4, coin: '@107', side: 'B', limitPx: '10', origSz: '1', sz: '1' } },
      ],
    });
    assert.deepEqual(orderEvents, ['entropy:NVDA:open', 'xyz:TSLA:filled', 'hl:BTC:open']);

    // 初次连接快照中的历史 ADL 不触发实时 onAdlFill；重复 tid 严格去重；实时新 ADL 触发 onAdlFill
    sockets[0]!.pushJson({
      channel: 'userFills',
      data: {
        user: TEST_USER_ADDRESS,
        isSnapshot: true,
        fills: [
          { tid: 100, coin: 'io:NVDA', px: '200', sz: '1', side: 'A', time: clock - 9_000, dir: 'Auto-Deleveraging', startPosition: '2' },
        ],
      },
    });
    sockets[0]!.pushJson({
      channel: 'userFills',
      data: {
        user: TEST_USER_ADDRESS,
        isSnapshot: false,
        fills: [
          { tid: 100, coin: 'io:NVDA', px: '200', sz: '1', side: 'A', time: clock - 9_000, dir: 'Auto-Deleveraging', startPosition: '2' },
          { tid: 101, coin: 'xyz:NVDA', px: '201', sz: '0.8', side: 'A', time: clock, dir: 'Auto-Deleveraging', startPosition: '1.5' },
        ],
      },
    });
    assert.deepEqual(fillTids, [100, 101]);
    assert.deepEqual(adlTids, [101]);

    // 错误脱敏校验（L207）：地址不得出现在公开 status().lastError 中
    sockets[0]!.pushJson({ channel: 'error', data: `Subscription failed for ${TEST_USER_ADDRESS}` });
    assert.equal(priv.status().lastError?.includes(TEST_USER_ADDRESS), false);
    assert.equal(scrubHlPrivate(`err ${TEST_USER_ADDRESS}`).includes('1234567890abcdef'), false);

    // 模拟断线并重连 -> 触发 onReconnected
    clock += 2_000;
    priv.close();

    // L093：userFillsByTime 满 2000 条自动二分时间窗并按 tid 去重，达预算上限标记 complete:false / truncated:true
    let pageCalls = 0;
    const fullPageFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      pageCalls++;
      const req = JSON.parse(String(init?.body ?? '{}')) as { startTime: number; endTime: number };
      if (pageCalls === 1) {
        const rows = Array.from({ length: HL_FILL_PAGE_LIMIT }, (_, idx) => ({
          tid: 10_000 + idx,
          coin: 'BTC',
          px: '60000',
          sz: '0.01',
          side: 'B',
          time: req.startTime + Math.floor((idx / HL_FILL_PAGE_LIMIT) * 5_000),
        }));
        return Response.json(rows);
      }
      return Response.json([
        { tid: 11_999, coin: 'BTC', px: '60000', sz: '0.01', side: 'B', time: req.startTime },
        { tid: 12_000, coin: 'io:NVDA', px: '200', sz: '0.5', side: 'A', time: req.endTime },
      ]);
    };
    const pagedRes = await fetchHyperliquidUserFillsWindow({
      fetchImpl: fullPageFetch,
      user: TEST_USER_ADDRESS,
      startTime: 1_000_000,
      endTime: 1_010_000,
    });
    assert.equal(pagedRes.complete, true);
    assert.equal(pagedRes.pages, 2);
    assert.equal(pagedRes.fills.length, 2_001);

    const truncatedRes = await fetchHyperliquidUserFillsWindow({
      fetchImpl: async () => Response.json(
        Array.from({ length: HL_FILL_PAGE_LIMIT }, (_, idx) => ({
          tid: 50_000 + idx,
          coin: 'BTC',
          px: '60000',
          sz: '0.01',
          side: 'B',
          time: 1_000_000,
        })),
      ),
      user: TEST_USER_ADDRESS,
      startTime: 1_000_000,
      endTime: 1_020_000,
      maxPages: 1,
    });
    assert.equal(truncatedRes.complete, false);
    assert.equal(truncatedRes.truncated, true);

    // L234：刚结清本单 10s 内滞留 openOrders 全字段校验
    const settledMap = new Map<string, SettledOwnHlOrder>([[
      ownCloid,
      { cloid: ownCloid, oid: 77, coin: 'io:NVDA', side: 'buy', limitPx: 200, origSz: 1.5, reduceOnly: false, settledAt: 50_000 },
    ]]);
    const openRows: HlOpenOrderEntry[] = [
      { oid: 77, cloid: ownCloid, coin: 'io:NVDA', slowVenue: 'entropy', dex: 'io', symbol: 'NVDA', side: 'buy', limitPx: 200, origSz: 1.5, remainingSz: 1.5, reduceOnly: false, tif: 'Alo', timestamp: 49_000 },
      { oid: 78, cloid: ownCloid, coin: 'io:NVDA', slowVenue: 'entropy', dex: 'io', symbol: 'NVDA', side: 'buy', limitPx: 205, origSz: 1.5, remainingSz: 1.5, reduceOnly: false, tif: 'Alo', timestamp: 49_000 },
      { oid: 79, cloid: null, coin: 'BTC', slowVenue: 'hl', dex: null, symbol: 'BTC', side: 'sell', limitPx: 60_000, origSz: 0.2, remainingSz: 0.2, reduceOnly: false, tif: 'Gtc', timestamp: 49_500 },
    ];
    const lagCheck = classifyHlOpenOrdersForSettledLag(openRows, settledMap, 55_000);
    assert.equal(lagCheck.staleSettled.length, 1);
    assert.equal(lagCheck.staleSettled[0]?.oid, 77);
    assert.equal(lagCheck.liveOrForeign.length, 2, '价格不符或外部挂单绝不能被当作结清滞留静默忽略');

    // openOrders 与 clearinghouseState 跨三盘读取
    const openFetched = await fetchHyperliquidOpenOrders({
      fetchImpl: async (_u, init) => {
        const b = JSON.parse(String(init?.body ?? '{}')) as { dex?: string };
        const coin = b.dex === 'io' ? 'io:NVDA' : b.dex === 'xyz' ? 'xyz:NVDA' : 'BTC';
        return Response.json([{ oid: 1, cloid: ownCloid, coin, side: 'B', limitPx: '100', origSz: '1', sz: '1' }]);
      },
      user: TEST_USER_ADDRESS,
    });
    assert.equal(openFetched.complete, true);
    assert.equal(openFetched.orders.length, 3);

    const posSnap = await fetchHyperliquidClearinghousePositions({
      fetchImpl: async () => Response.json({
        time: 99_000,
        marginSummary: { accountValue: '12500.5' },
        assetPositions: [{ position: { coin: 'NVDA', szi: '-1.5' } }],
      }),
      user: TEST_USER_ADDRESS,
      dex: 'xyz',
    });
    assert.equal(posSnap?.byCoin.get('xyz:NVDA'), -1.5);
  });
});

describe('M2 Maker 待核下界', () => {
  const pairKey = 'lighter:NVDA|entropy:NVDA';
  const conflict = { kind: 'unknown', conflict: true, observedFilledQty: 0.4, reason: '原号订单页被截断' } as const;
  type Pending = { clientId: number; qty: number; accountIndex?: number; observedFilledQty?: number; absenceBlocked?: true };
  type Rig = ReturnType<typeof createLiveTestRig>;
  const snapshot = (rig: Rig) => rig.store.state<{
    orders: {
      inFlightHedge: Pending | null; hedgedQty: number; hedgeRetries: number; manualSlowClosedQty?: number; slowTerminal: boolean;
      cumFilledQty: number; seenFillTids: number[]; tidFilledQty?: number; tidQuoteSum?: number; creditedSlowQuote?: number;
      fillCheckPending?: boolean; oid: number | null; fillQuoteSum: number; exactFillCost?: boolean;
      pendingOpeningAdls?: { tid: number }[];
    }[];
    positions: { qty: number; hedgedQty: number; closingPending?: boolean; attentionReason?: string; hedgeShardQtys?: Record<string, number> }[];
    attentionByPair: Record<string, string>;
    adlIncidents: { pendingHedge?: Pending; pendingSlow?: Pending; status: string; reducedQty: number; attempts: number; adlQty?: number; remainingQty?: number }[];
    inFlightUnwinds: Record<string, { pendingHedge?: Pending; pendingSlow?: Pending; hedgeStatus: string; slowFilledQty: number;
      hedgedQty: number; slices?: (Pending & { filledQty: number })[] }>;
  }>(MAKER_LIVE_STATE_KEY)!;
  async function open(rig: Rig, fills = [1]) {
    rig.engine.updateConfig({
      on: true, mode: 'live',
      pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 200, minEdgeBps: 1.0 } },
    });
    rig.engine.tick();
    await rig.engine.waitLiveIdle();
    const placed = rig.placedAloCalls[0]!;
    assert.equal(placed.order.qty, 1);
    for (const [i, qty] of fills.entries()) {
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 91211 + i, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(placed.order.limit),
        sz: String(qty), side: 'B', time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();
    }
  }

  const adlFill = (rig: Rig, qty = 1) => parseHlUserFillItem({
    tid: 91212, coin: 'io:NVDA', px: '201', sz: String(qty), side: 'A', time: rig.now() + 50,
    dir: 'Auto-Deleveraging', startPosition: '1',
  }, rig.now() + 50)!;

  const counterpartyAdl = (rig: Rig, qty: number, accountIndex?: number) => rig.engine.onCounterpartyAdlFill({ accountIndex,
    id: 'lt-passive', hedgeVenue: 'lighter', symbol: 'NVDA', side: 'buy', qty, price: 200.3,
  });
  function pauseRequest() {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { started = resolve; });
    return { release, waiting, wait: async () => { started(); await gate; } };
  }

  for (const scenario of ['重读失败', '恢复', '换户', '撤销', '换向', '持续危险', '全池危险', '统一转分账', '全池转分账', '空仓转分账'] as const) {
    test('#300 逐仓复核 ' + scenario + '，二读完成前审计不能触发 M2 平仓', async () => {
      const accounts = { entropy: { address: '0x' + '1'.repeat(40) }, lighter: { accountIndex: 101 } };
      const rig = createLiveTestRig({ accountIdOf: v => accountHashOf(v, accounts) });
      const gate = pauseRequest();
      try {
        await open(rig);
        const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65, guardianIntervalSec: 30 });
        const pool = scenario.startsWith('全池');
        const shared = scenario.endsWith('分账');
        let switched = false;
        let liquidationPrice = 95, size = 1, reads = 0;
        const audit: string[] = [];
        const guardian = createMarginGuardian({
          now: rig.now, maxAgeMs: 30_000, activeVenues: () => shared ? ['entropy', 'xyz'] : ['entropy'], accounts: () => accounts,
          readAccount: venue => ({ at: rig.now(), error: null, snapshot: {
            accountMode: shared ? (switched && venue === 'entropy' ? 'default' : 'unifiedAccount') : undefined,
            collateral: 1000, equity: 1000, marginUsed: pool ? 800 : 200, available: pool ? 200 : 800,
            positions: venue === 'xyz' || (switched && scenario === '空仓转分账') ? [] : [{ symbol: 'io:NVDA', size, valueUsd: 100, liquidationPrice, marginMode: pool ? 'cross' : 'isolated' }],
          } }),
          makerTargets: rig.engine.guardianTargets, openPositions: () => [], requestClosePosition: () => false,
          refreshAccounts: async () => {}, onAuditEvent: e => { audit.push(e.kind); },
          recheckAccountBeforeUnwind: async () => {
            if (++reads === 1) {
              await gate.wait();
              if (scenario === '重读失败' || scenario === '持续危险') throw new Error('离线读取失败');
            }
          },
        });
        const run = () => guardian.runCycle(cfg, new AbortController().signal);
        const first = run();
        await Promise.race([gate.waiting, first.then(() => assert.fail('未启动复核'))]);
        assert.ok(audit.includes(pool ? 'triggered' : 'liq_triggered'));
        assert.equal(rig.slowIocCalls.length, 0);
        if (scenario === '恢复') liquidationPrice = 50;
        if (scenario === '换户') accounts.entropy.address = '0x' + '2'.repeat(40);
        if (scenario === '撤销') guardian.syncConfig({ ...cfg, guardianEnabled: false });
        if (scenario === '换向') size = -1;
        if (shared) switched = true;
        gate.release();
        await first;
        if (scenario === '持续危险') {
          assert.equal(rig.slowIocCalls.length, 0);
          await run();
          await run();
        }
        if (scenario === '空仓转分账') {
          assert.equal(audit.includes('recovered'), false);
          assert.equal(rig.slowIocCalls.length, 0);
          switched = false;
          liquidationPrice = 88;
          await run();
          assert.equal(guardian.canSendOrder(cfg, 'entropy').allowed, false);
        }
        const allowed = scenario === '持续危险' || (pool && !shared) || scenario === '空仓转分账';
        assert.deepEqual(rig.slowIocCalls.map(c => c.order.reduceOnly), allowed ? [true] : []);
        assert.deepEqual(rig.hedgeIocCalls.slice(1).map(c => c.order.reduceOnly), allowed ? [true] : []);
      } finally { gate.release(); rig.cleanup(); }
    });
  }

  for (const scenario of ['换慢户', '换快户', '旧强平', '分片缺失', '旧归属缺失'] as const) {
    test('#299 #301 重启后' + scenario + '，禁止误减仓和人工误释放', async () => {
      let changed = '';
      const rig = createLiveTestRig({
        accountIdOf: v => (v === changed ? 'new-' : 'old-') + v,
        hedgeAccountIndices: () => [101, 102], readHedgeShardPositions: async () => null,
        hedgeTraders: { lighter: { boundAccountOf: () => 101, async place(o) {
          assert.equal(o.reduceOnly, false);
          return { kind: 'done', filledQty: o.qty, avgPrice: 201, note: '101 建仓' };
        } } },
      });
      let reboot: Rig['engine'] | undefined;
      try {
        await open(rig);
        await counterpartyAdl(rig, 0.4, 102);
        assert.equal(snapshot(rig).positions[0]?.hedgedQty, 1);
        assert.equal(snapshot(rig).adlIncidents.length, 0);
        rig.engine.close();
        const state = snapshot(rig);
        if (scenario === '旧强平') state.positions[0]!.closingPending = true;
        if (scenario === '分片缺失') delete state.positions[0]!.hedgeShardQtys;
        if (scenario === '旧归属缺失') Reflect.deleteProperty(state, 'entryEvidence');
        if (scenario === '换慢户') changed = 'entropy';
        if (scenario === '换快户') changed = 'lighter';
        rig.store.setState(MAKER_LIVE_STATE_KEY, state, rig.now());
        reboot = rig.buildEngine();
        assert.equal((await reboot.closeLivePosition(pairKey, 'manual')).ok, false);
        await reboot.onCounterpartyAdlFill({ id: 'other', hedgeVenue: 'lighter', accountIndex: 101,
          symbol: 'NVDA', side: 'buy', qty: 0.1, price: 201 });
        await reboot.onHlUserFill(adlFill(rig, 0.2));
        assert.equal(rig.slowIocCalls.length, 0);
        assert.equal(snapshot(rig).positions[0]?.hedgedQty, scenario === '旧强平' ? 0.9 : 1);
        if (changed || scenario === '旧归属缺失') assert.equal(snapshot(rig).positions[0]?.qty, 1);
        await assert.rejects(reboot.clearLiveAttention(pairKey), /原号|建仓|分片/);
        assert.ok(reboot.liveOccupancy().length);
      } finally { reboot?.close(); rig.cleanup(); }
    });
  }

  test('#299 强平原号重连自动核查上限跨重启，人工入口只能复查', async () => {
    const ids: number[] = [];
    const rig = createLiveTestRig({ slowResolve: async order => {
      ids.push(order.clientId);
      return { kind: 'absent', reason: '未见' };
    } });
    let reboot: Rig['engine'] | undefined;
    try {
      await open(rig);
      rig.setSlowIocImpl(async () => ({ kind: 'unknown', reason: '未回报' }));
      await rig.engine.closeLivePosition(pairKey, 'manual');
      for (let i = 0; i < 9; i++) await rig.engine.reconcileLive();
      rig.engine.close();
      reboot = rig.buildEngine();
      for (let i = 0; i < 12; i++) await reboot.reconcileLive();
      assert.equal(ids.length, 16);
      await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'unwind_unexpired' });
      rig.advanceClock(ORDER_EXPIRY_MS.entropy + 1);
      await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
      assert.equal(ids.length, 17);
      assert.equal(new Set(ids).size, 1);
      assert.equal(rig.hedgeIocCalls.length, 1);
    } finally { reboot?.close(); rig.cleanup(); }
  });

  for (const scenario of ['全池', '逐仓', '挪片', '缺片'] as const) {
    test('#300 两个同向子号' + scenario + '，逐片核清、跳过无归属目标', async () => {
      const accounts = { entropy: { address: '0x' + '1'.repeat(40) }, lighter: { accountIndex: 101, accountIndices: [101, 102] } };
      const closed: number[] = [];
      let opening = 0;
      const rig = createLiveTestRig({ accountIdOf: v => accountHashOf(v, accounts),
        hedgeAccountIndices: () => accounts.lighter.accountIndices,
        hedgeTraders: { lighter: {
          boundAccountOf: () => 101 + opening,
          async place(o) {
            if (o.reduceOnly) closed.push(o.accountIndex!);
            else opening = o.qty === 0.4 ? 0 : 1;
            return { kind: 'done', filledQty: o.qty, avgPrice: 201, note: '已确认' };
          },
        } },
      });
      try {
        await open(rig, [0.4, 0.6]);
        const isolated = scenario === '逐仓';
        const cfg = readArbConfig({ enabled: true, guardianEnabled: true, guardianTriggerPct: 75, guardianRecoverPct: 65 });
        const row = (size: number, danger: boolean) => ({
          symbol: 'NVDA', size, valueUsd: -size * 100, liquidationPrice: danger ? 105 : 150,
          marginMode: isolated ? 'isolated' as const : 'cross' as const,
        });
        const first = row(-0.4, false), second = row(-0.6, true);
        const guardian = createMarginGuardian({
          now: rig.now, maxAgeMs: 30_000, activeVenues: () => ['lighter'], accounts: () => accounts,
          readAccount: () => ({ at: rig.now(), error: null, snapshot: {
            collateral: 1000, equity: 1000, marginUsed: isolated ? 200 : 800, available: isolated ? 800 : 200,
            positions: [first, second], lighterShardPositions: scenario === '缺片' ? undefined
              : scenario === '挪片' ? { 101: [second], 102: [first] } : { 101: [first], 102: [second] },
          } }),
          makerTargets: () => {
            const targets = rig.engine.guardianTargets();
            const fast = targets.find(t => t.venue === 'lighter')!;
            return [{ ...fast, id: 'stale', symbol: 'BTC' }, ...targets];
          },
          openPositions: () => [], requestClosePosition: () => false, refreshAccounts: async () => {},
          recheckAccountBeforeUnwind: async () => {},
        });
        await guardian.runCycle(cfg, new AbortController().signal);
        assert.deepEqual(closed, isolated || scenario === '全池' ? [102, 101] : []);
      } finally { rig.cleanup(); }
    });
  }

  test('#298 其他配对新建仓后保留已平待复查的归属，重启仍能核查解除', async () => {
    const rig = createLiveTestRig({ hedgeAccountIndices: () => [101], accountIdOf: v => 'owner-' + v });
    const oldPair = 'lighter:BTC|hl:BTC';
    let engine: Rig['engine'] | undefined;
    try {
      rig.engine.close();
      rig.store.setState(MAKER_LIVE_STATE_KEY, {
        orders: [], positions: [], attentionByPair: { [oldPair]: '原号已核清，双腿待复查' },
        entryEvidence: [{ pairKey: oldPair, positionId: 'closed', orderId: 'old', at: rig.now(),
          accountId: 'owner-hl', hedgeAccountId: 'owner-lighter' }],
      }, rig.now());
      engine = rig.buildEngine();
      engine.rebuildCandidates();
      await open({ ...rig, engine });
      assert.ok(snapshot(rig).attentionByPair[oldPair]);
      engine.close();
      engine = rig.buildEngine();
      await engine.clearLiveAttention(oldPair);
      assert.equal(snapshot(rig).attentionByPair[oldPair], undefined);
      assert.equal(snapshot(rig).positions[0]?.qty, 1);
    } finally { engine?.close(); rig.cleanup(); }
  });

  test('#301 多分片快腿 ADL 缺来源子号，只留待核，不扣已证实归属', async () => {
    const rig = createLiveTestRig({
      hedgeAccountIndices: () => [101, 102],
      hedgeTraders: { lighter: { boundAccountOf: () => 101,
        async place(o) { return { kind: 'done', filledQty: o.qty, avgPrice: 201, note: '101 成交' }; } } },
    });
    try {
      await open(rig);
      await counterpartyAdl(rig, 0.4);
      const state = snapshot(rig);
      assert.equal(state.positions[0]?.hedgedQty, 1);
      assert.deepEqual(state.positions[0]?.hedgeShardQtys, { 101: 1 });
      assert.equal(state.adlIncidents[0]?.status, 'manual_review');
      assert.equal(rig.slowIocCalls.length, 0);
    } finally { rig.cleanup(); }
  });

  for (const slow of [true, false]) for (const qty of [0.004, 0.006, 0.010, 0.016]) {
    test('#301 ' + (slow ? '慢腿' : '快腿') + '被动 ' + qty + ' 原量入账，向下对齐，重启重复不多扣', async () => {
      const rig = createLiveTestRig();
      let reboot: Rig['engine'] | undefined;
      try {
        Object.assign(rig.specs.entropyNvda, { sizeDecimals: slow ? 3 : 2, minBase: 0.001, minQuote: 0 });
        Object.assign(rig.specs.lighterNvda, { sizeDecimals: slow ? 2 : 3, minBase: 0.001, minQuote: 0 });
        await open(rig);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        const fire = (engine: Rig['engine']) => slow ? engine.onHlUserFill(adlFill(rig, qty))
          : engine.onCounterpartyAdlFill({ id: 'cp', hedgeVenue: 'lighter', symbol: 'NVDA', side: 'buy', qty, price: 200 });
        await fire(rig.engine);
        await fire(rig.engine);
        rig.engine.close();
        reboot = rig.buildEngine();
        await fire(reboot);
        const reduced = qty < 0.01 ? 0 : 0.01;
        const inc = snapshot(rig).adlIncidents[0]!;
        assert.deepEqual([inc.adlQty, inc.reducedQty, inc.remainingQty, inc.status],
          [qty, reduced, Number((qty - reduced).toFixed(3)), qty === reduced ? 'done' : 'manual_review']);
        const p = reboot.positions()[0]!;
        assert.deepEqual([p.qty, p.hedgedQty], slow ? [1 - qty, 1 - reduced] : [1 - reduced, 1 - qty]);
        assert.deepEqual([...rig.hedgeIocCalls.slice(1), ...rig.slowIocCalls].map(v => v.order.qty), reduced ? [reduced] : []);
        if (qty !== reduced) {
          rig.setReadSlowPosImpl(async () => ({ qty: 1, at: rig.now() }));
          await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        }
      } finally { reboot?.close(); rig.cleanup(); }
    });
  }

  test('#301 连续两笔不足一步的减仓准确累计并保持交接，旧快照不能释放', async () => {
    const rig = createLiveTestRig();
    try {
      Object.assign(rig.specs.entropyNvda, { sizeDecimals: 3 });
      await open(rig);
      await rig.engine.onHlUserFill(adlFill(rig, 0.004));
      await rig.engine.onHlUserFill({ ...adlFill(rig, 0.006), tid: 91213 });
      assert.deepEqual(snapshot(rig).adlIncidents.map(i => i.remainingQty), [0.004, 0.006]);
      assert.deepEqual(rig.engine.positions().map(p => [p.qty, p.hedgedQty]), [[0.99, 1]]);
      assert.equal(rig.hedgeIocCalls.length, 1);
    } finally { rig.cleanup(); }
  });

  test('#299 慢腿未知跨重启只查原号，迟到 0.106 入账后禁止再按原仓量急平', async () => {
    const ids: number[] = [];
    let confirmed = false;
    const rig = createLiveTestRig({ slowResolve: async order => {
      ids.push(order.clientId);
      return confirmed ? { kind: 'done', filledQty: 0.106, avgPrice: 200, note: '晚到终态' }
        : { kind: 'absent', reason: '未见' };
    } });
    let reboot: Rig['engine'] | undefined;
    try {
      Object.assign(rig.specs.entropyNvda, { sizeDecimals: 3 });
      await open(rig);
      let original = 0;
      rig.setSlowIocImpl(async (_, order) => {
        original = order.clientId;
        assert.equal(snapshot(rig).inFlightUnwinds[pairKey]?.pendingSlow?.clientId, original);
        return { kind: 'unknown', reason: '超时' };
      });
      await rig.engine.closeLivePosition(pairKey, 'manual');
      rig.engine.close();
      reboot = rig.buildEngine();
      await reboot.reconcileLive();
      assert.equal((await reboot.closeLivePosition(pairKey, 'manual')).ok, false);
      confirmed = true;
      await reboot.reconcileLive();
      await reboot.reconcileLive();
      assert.deepEqual(ids, [original, original]);
      const p = snapshot(rig).positions[0]!;
      assert.deepEqual([p.qty, p.hedgedQty, p.closingPending], [0.894, 1, false]);
      assert.equal(snapshot(rig).inFlightUnwinds[pairKey]?.slowFilledQty, 0.106);
      assert.equal(rig.hedgeIocCalls.length, 1);
      assert.equal((await reboot.closeLivePosition(pairKey, 'manual')).ok, false);
    } finally { reboot?.close(); rig.cleanup(); }
  });

  test('#299 慢腿部分成交在等待选片前落盘，快腿只发 0.10，0.006 交接', async () => {
    const pause = pauseRequest();
    const rig = createLiveTestRig({ readHedgeShardPositions: async () => { await pause.wait(); return { 101: -1 }; } });
    try {
      Object.assign(rig.specs.entropyNvda, { sizeDecimals: 3 });
      await open(rig);
      rig.setSlowIocImpl(async () => ({ kind: 'done', filledQty: 0.106, avgPrice: 200, note: '部分' }));
      const close = rig.engine.closeLivePosition(pairKey, 'manual');
      await Promise.race([pause.waiting, close.then(() => assert.fail('未选片'))]);
      const state = snapshot(rig);
      assert.deepEqual([state.inFlightUnwinds[pairKey]?.slowFilledQty, state.positions[0]?.qty], [0.106, 0.894]);
      pause.release();
      assert.equal((await close).ok, false);
      assert.deepEqual(rig.hedgeIocCalls.slice(1).map(o => o.order.qty), [0.1]);
      assert.deepEqual(rig.engine.positions().map(p => [p.qty, p.hedgedQty]), [[0.894, 0.9]]);
      assert.equal((await rig.engine.closeLivePosition(pairKey, 'manual')).ok, false);
    } finally { pause.release(); rig.cleanup(); }
  });

  for (const source of ['慢腿被动', '快腿被动'] as const) {
    test(`减仓互斥：${source} ADL 挂起时禁止止损、超时和手动发新号，待核跨重启保留`, async () => {
      const rig = createLiveTestRig(), paused = pauseRequest();
      const sends: VenueOrder[] = [];
      try {
        await open(rig);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        const place = async (_venue: string, order: VenueOrder): Promise<OrderOutcome> => {
          sends.push(order);
          if (sends.length === 1) await paused.wait();
          return { kind: 'unknown', reason: '回执丢失' };
        };
        rig.setSlowIocImpl(place);
        rig.setHedgePlaceImpl(place);
        const adl = source === '慢腿被动' ? rig.engine.onHlUserFill(adlFill(rig, 0.6)) : counterpartyAdl(rig, 0.6);
        await paused.waiting;
        rig.advanceClock(1_000);
        rig.books.entropy.set(1, makeBook(190, 190.1, rig.now()));
        rig.engine.tick();
        rig.advanceClock(125_000);
        rig.books.entropy.set(1, makeBook(199.9, 200, rig.now()));
        rig.engine.tick();
        const manual = await rig.engine.closeLivePosition(pairKey, 'manual');
        paused.release();
        await adl;
        await rig.engine.waitLiveIdle();
        assert.equal(manual.ok, false);
        assert.deepEqual(sends.map(o => o.qty), [0.6]);
        const pending = snapshot(rig).adlIncidents[0]!;
        assert.equal((pending.pendingSlow ?? pending.pendingHedge)?.clientId, sends[0]?.clientId);
        assert.equal((await rig.engine.closeLivePosition(pairKey, 'margin_guardian')).ok, false);
        rig.engine.close();
        const reboot = rig.buildEngine();
        try {
          reboot.rebuildCandidates();
          reboot.tick();
          await reboot.waitLiveIdle();
          assert.equal((await reboot.closeLivePosition(pairKey, 'manual')).ok, false);
          assert.equal(sends.length, 1);
          assert.equal(reboot.overviewSummary().adlUnresolvedCount, 1);
        } finally { reboot.close(); }
      } finally { paused.release(); rig.cleanup(); }
    });
  }

  test('减仓互斥：强平慢腿已发时快腿发生 ADL，原号成交仍入账，未发分片交人工', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    const slow: number[] = [];
    try {
      await open(rig);
      rig.setSlowIocImpl(async (_, order) => {
        slow.push(order.clientId);
        if (slow.length === 1) await paused.wait();
        return { kind: 'done', filledQty: 0.6, avgPrice: 201, note: '原号已成 0.6' };
      });
      const unwind = rig.engine.closeLivePosition(pairKey, 'manual');
      await paused.waiting;
      await counterpartyAdl(rig, 0.4);
      await counterpartyAdl(rig, 0.4);
      paused.release();
      assert.equal((await unwind).ok, false);
      await rig.engine.waitLiveIdle();
      const state = snapshot(rig);
      assert.deepEqual([slow.length, rig.hedgeIocCalls.length, state.adlIncidents.length, state.adlIncidents[0]?.status], [1, 1, 1, 'manual_review']);
      assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.4, 0.6]);
    } finally { paused.release(); rig.cleanup(); }
  });

  test('减仓互斥：强平撤 ALO 期间 ADL 到达，撤清后不按原量下单', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    try {
      await open(rig);
      await quoteClose(rig);
      rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
      rig.setCancelImpl(async () => { await paused.wait(); return { kind: 'canceled', note: '撤清' }; });
      const unwind = rig.engine.closeLivePosition(pairKey, 'manual');
      await paused.waiting;
      await rig.engine.onHlUserFill(adlFill(rig, 0.3));
      paused.release();
      assert.equal((await unwind).ok, false);
      await rig.engine.waitLiveIdle();
      const state = snapshot(rig);
      assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty, state.adlIncidents[0]?.status], [0.7, 1, 'manual_review']);
      assert.deepEqual([rig.slowIocCalls.length, rig.hedgeIocCalls.length], [0, 1]);
    } finally { paused.release(); rig.cleanup(); }
  });

  function confirmPartialClose(rig: Rig) {
    rig.setQueryStatusImpl(async () => ({
      kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0.4, origQty: 1,
      oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '部分成交后已撤余',
    }));
  }

  for (const adl of [true, false]) {
    test(`ALO 平仓互斥：强平撤单期间 ALO 成交 0.4，选片时${adl ? '快腿已被动减 0.4，只记实际残量' : '无 ADL 仍可按增量对冲'}`, async () => {
      const rig = createLiveTestRig(), paused = pauseRequest();
      try {
        await open(rig);
        const close = await quoteClose(rig);
        rig.setCancelImpl(async () => { await paused.wait(); return { kind: 'canceled', note: '撤清' }; });
        confirmPartialClose(rig);
        const unwind = rig.engine.closeLivePosition(pairKey, 'manual');
        await paused.waiting;
        const fill = rig.engine.onHlUserFill(parseHlUserFillItem({
          tid: 93115, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
          sz: '0.4', side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
        }, rig.now())!);
        if (adl) await counterpartyAdl(rig, 0.4);
        await fill;
        paused.release();
        assert.equal((await unwind).ok, false);
        await rig.engine.waitLiveIdle();
        const state = snapshot(rig);
        assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.6, 0.6]);
        assert.deepEqual(rig.hedgeIocCalls.map(c => c.order.qty), adl ? [1] : [1, 0.4]);
        assert.equal(rig.slowIocCalls.length, 0);
        assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), adl ? [] : [0.4]);
        if (adl) {
          assert.equal(state.adlIncidents[0]?.status, 'manual_review');
          assert.equal(state.orders[0]?.hedgedQty, 0);
          assert.equal(state.orders[0]?.slowTerminal, true, '原号撤后终态必须在定时刷新和关闭之前入库');
          assert.ok(state.attentionByPair[pairKey]);
        }
      } finally { paused.release(); rig.cleanup(); }
    });
  }

  for (const multi of [false, true]) {
    test(`ALO 平仓互斥：${multi ? '多分片' : '单号'}重启后增量只扣一次，人工解除复查账号与残仓`, async () => {
      const configured = multi ? [101, 102] : [101];
      let indices: number[] | null = configured, shards: Record<number, number> | null = null;
      const sent: VenueOrder[] = [];
      const rig = createLiveTestRig({
        hedgeAccountIndices: () => indices,
        readHedgeShardPositions: async () => shards,
        hedgeTraders: { lighter: {
          boundAccountOf: () => 101,
          async place(order) {
            sent.push(order);
            return { kind: 'done', filledQty: order.qty, avgPrice: 201, note: '原号成交' };
          },
        } },
      });
      try {
        await open(rig);
        const close = await quoteClose(rig);
        const fill = (tid: number, qty: number) => parseHlUserFillItem({
          tid, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
          sz: String(qty), side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
        }, rig.now())!;
        const first = fill(93116, 0.4), next = fill(93117, 0.1);
        let reported = 0.4;
        rig.setQueryStatusImpl(async () => ({
          kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
          filledQty: reported, origQty: 1, oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '同号撤余',
        }));
        const pending = rig.engine.onHlUserFill(first);
        await counterpartyAdl(rig, 0.4, 101);
        await pending;
        await rig.engine.waitLiveIdle();
        assert.equal(rig.slowIocCalls.length, 0);
        assert.equal(snapshot(rig).orders[0]?.manualSlowClosedQty, 0.4);
        rig.engine.close();
        const reboot = rig.buildEngine();
        try {
          await reboot.onHlUserFill(first);
          reported = 0.5;
          await reboot.onHlUserFill(next);
          await reboot.onHlUserFill(next);
          await reboot.reconcileLive();
          await reboot.waitLiveIdle();
          const state = snapshot(rig);
          assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.5, 0.6]);
          assert.deepEqual([state.orders[0]?.manualSlowClosedQty, state.orders[0]?.hedgedQty], [0.5, 0]);
          assert.deepEqual(sent.map(o => o.qty), [1]);
          rig.setReadSlowPosImpl(async () => ({ qty: 0.5, at: rig.now() }));
          rig.setReadHedgePosImpl(async () => ({ qty: -0.5, at: rig.now() }));
          for (indices of [null, [201]]) {
            await assert.rejects(reboot.clearLiveAttention(pairKey), /账号|账户|分片/);
          }
          indices = configured;
          if (multi) {
            const invalid: Array<Record<number, number> | null> = [null, { 101: -0.5 }, { 101: -0.6, 102: 0.1 }, { 101: -0.4, 102: 0 }];
            for (shards of invalid) {
              await assert.rejects(reboot.clearLiveAttention(pairKey), /分片/);
              assert.equal(snapshot(rig).orders.length, 1);
            }
            shards = { 101: -0.5, 102: 0 };
          }
          rig.setReadSlowPosImpl(async () => ({ qty: 0.6, at: rig.now() }));
          await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'unhedged_position' });
          rig.setReadSlowPosImpl(async () => ({ qty: 0.5, at: rig.now() }));
          await reboot.clearLiveAttention(pairKey);
          assert.equal(snapshot(rig).orders.length, 0);
          assert.deepEqual(snapshot(rig).positions[0]?.hedgeShardQtys, { 101: 0.5 });
          assert.equal(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).length, 0);
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  test('Maker 归档数量：旧表升级保留无数量的旧记录，重复打开仍按实际量读写', async () => {
    const rig = createLiveTestRig();
    const dir = mkdtempSync(join(tmpdir(), 'maker-order-upgrade-'));
    const path = join(dir, 'varlighter.sqlite');
    try {
      await open(rig);
      const order = rig.store.makerOrdersRecent(0, rig.now() + 1, pairKey, 10)[0]!;
      const first = openVarLighterStore(path);
      try { first.upsertMakerOrder(order); } finally { first.close(); }
      const old = new DatabaseSync(path);
      try {
        const columns = old.prepare('PRAGMA table_info(maker_orders)').all();
        for (const field of ['filled_qty', 'hedged_qty']) {
          if (columns.some(c => c.name === field)) old.exec('ALTER TABLE maker_orders DROP COLUMN ' + field);
        }
      } finally { old.close(); }
      for (let i = 0; i < 2; i++) {
        const upgraded = openVarLighterStore(path);
        try {
          const rows = upgraded.makerOrdersRecent(0, rig.now() + 1, pairKey, 10);
          const legacy = rows.find(r => r.id === order.id)!;
          assert.equal(legacy.qty, 1);
          assert.equal(legacy.filledQty, undefined);
          assert.equal(legacy.hedgedQty, undefined);
          if (i === 0) {
            upgraded.upsertMakerOrder({ ...order, id: 'new', filledQty: 0.4, hedgedQty: 0 });
          } else {
            const added = rows.find(r => r.id === 'new')!;
            assert.deepEqual([added.filledQty, added.hedgedQty], [0.4, 0]);
          }
        } finally { upgraded.close(); }
      }
    } finally { rig.cleanup(); rmSync(dir, { recursive: true, force: true }); }
  });

  for (const filled of [0.4, 0.2]) {
    test(`ALO 交接归属：原号已成 ${filled}，被动减仓后拒绝相抵分片且保留原号实际成交`, async () => {
      const paused = pauseRequest();
      let shards: Record<number, number> | null = null;
      const rig = createLiveTestRig({
        hedgeAccountIndices: () => [101, 102],
        readHedgeShardPositions: async () => shards,
        hedgeTraders: { lighter: {
          boundAccountOf: () => 101,
          async place(order) {
            if (order.reduceOnly) await paused.wait();
            return { kind: 'done', filledQty: order.reduceOnly ? filled : order.qty, avgPrice: 201, note: '同号已核' };
          },
        } },
      });
      const fault = interruptWrites(rig, state => filled < 0.4 && state.orders[0]?.hedgedQty === filled && !state.orders[0]?.inFlightHedge);
      try {
        await open(rig);
        const close = await quoteClose(rig);
        confirmPartialClose(rig);
        const active = rig.engine.onHlUserFill(parseHlUserFillItem({
          tid: 93128, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
          sz: '0.4', side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
        }, rig.now())!);
        await paused.waiting;
        await rig.engine.onHlUserFill(adlFill(rig, 0.3));
        paused.release();
        await active;
        await rig.engine.waitLiveIdle();
        fault.restored = true;
        if (filled < 0.4) assert.ok(fault.count >= 2);
        rig.setReadSlowPosImpl(async () => ({ qty: 0.3, at: rig.now() }));
        rig.setReadHedgePosImpl(async () => ({ qty: -0.3, at: rig.now() }));
        const restarted = filled === 0.4;
        if (restarted) rig.engine.close();
        const engine = restarted ? rig.buildEngine() : rig.engine;
        try {
          await assert.rejects(engine.clearLiveAttention(pairKey), /分片/);
          shards = { 101: -0.6, 102: 0.3 };
          await assert.rejects(engine.clearLiveAttention(pairKey), /分片/);
          const order = snapshot(rig).orders[0]!;
          assert.equal(order.hedgedQty, filled);
          assert.equal(order.manualSlowClosedQty ?? 0, 0.4 - filled);
          shards = { 101: -0.1, 102: -0.2 };
          await engine.clearLiveAttention(pairKey);
          assert.equal(snapshot(rig).orders.length, 0);
          assert.deepEqual(snapshot(rig).positions[0]?.hedgeShardQtys, { 101: 0.1, 102: 0.2 });
          assert.equal(rig.store.makerOrdersRecent(0, rig.now() + 1, pairKey, 10).find(o => o.role === 'close')?.hedgedQty, filled);
          assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), [filled]);
        } finally { if (restarted) engine.close(); }
      } finally { fault.restored = true; paused.release(); rig.cleanup(); }
    });
  }

  test('ALO 交接归属：已配对部分成交，后到 ADL 正常同步完成后归档撤余终态', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    try {
      await open(rig);
      const close = await quoteClose(rig);
      confirmPartialClose(rig);
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 93129, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
        sz: '0.4', side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
      }, rig.now())!);
      rig.setSlowIocImpl(async (_, order) => {
        await paused.wait();
        return { kind: 'done', filledQty: order.qty, avgPrice: 200, note: '已核清' };
      });
      const adl = counterpartyAdl(rig, 0.2);
      await paused.waiting;
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(snapshot(rig).orders[0]?.slowTerminal, true);
      paused.release();
      await adl;
      await rig.engine.waitLiveIdle();
      assert.equal(snapshot(rig).adlIncidents[0]?.status, 'done');
      assert.equal(snapshot(rig).orders.length, 0);
    } finally { paused.release(); rig.cleanup(); }
  });

  test('ALO 平仓互斥：快腿已发后被动减仓，先按原号核清 0.2 再交接差额，不能补新号', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    const sent: number[] = [], queried: number[] = [];
    let confirmed = false;
    try {
      await open(rig);
      const close = await quoteClose(rig);
      rig.setHedgePlaceImpl(async (_, order) => {
        sent.push(order.clientId);
        await paused.wait();
        return { kind: 'unknown', reason: '原号未回报' };
      });
      rig.setHedgeResolveImpl(async (_, order) => {
        queried.push(order.clientId);
        return confirmed ? { kind: 'done', filledQty: 0.2, avgPrice: 200, note: '同号已成' }
          : { kind: 'unknown', reason: '待核' };
      });
      rig.setQueryStatusImpl(async () => ({
        kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
        filledQty: 0.4, origQty: 1, oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '同号撤余',
      }));
      const pending = rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 93118, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
        sz: '0.4', side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
      }, rig.now())!);
      await paused.waiting;
      await counterpartyAdl(rig, 0.3);
      paused.release();
      await pending;
      await rig.engine.waitLiveIdle();
      assert.equal(rig.slowIocCalls.length, 0);
      assert.equal(snapshot(rig).orders[0]?.inFlightHedge?.clientId, sent[0]);
      rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), /原号/);
      confirmed = true;
      await rig.engine.reconcileLive();
      await rig.engine.waitLiveIdle();
      assert.equal(sent.length, 1);
      assert.ok(queried.length >= 2 && queried.every(id => id === sent[0]));
      const state = snapshot(rig);
      assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.6, 0.5]);
      assert.deepEqual([state.orders[0]?.manualSlowClosedQty, state.orders[0]?.hedgedQty], [0.2, 0.2]);
      assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), [0.2]);
    } finally { paused.release(); rig.cleanup(); }
  });

  for (const failure of ['正常', '终态写故障', '累计写故障']) {
    test(failure + '：ALO 平仓互斥：反向 ADL 已发期间撤单核到 0.4，保留慢腿增量与原号，不新发快腿', async () => {
      const rig = createLiveTestRig(), paused = pauseRequest();
      const slow: number[] = [];
      try {
        await open(rig);
        await quoteClose(rig);
        const fault = interruptWrites(rig, state => Boolean(state.adlIncidents[0]?.pendingSlow)
          && (failure === '终态写故障' ? Boolean(state.orders[0]?.slowTerminal)
            : failure === '累计写故障' && state.orders[0]?.cumFilledQty === 0.4));
        rig.setQueryStatusImpl(async () => ({
          kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
          filledQty: 0.4, origQty: 1, oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '撤余',
        }));
        rig.setSlowIocImpl(async (_, order) => {
          slow.push(order.qty);
          await paused.wait();
          return { kind: 'done', filledQty: 0.6, avgPrice: 201, note: '同号全部成交' };
        });
        const pending = counterpartyAdl(rig, 0.6);
        await paused.waiting;
        await rig.engine.waitLiveIdle();
        if (failure !== '正常') {
          assert.ok(fault.count >= 2);
          fault.restored = true;
          if (failure === '终态写故障') await assert.rejects(rig.engine.clearLiveAttention(pairKey), /仍有挂撤单/);
        }
        const before = snapshot(rig);
        if (failure !== '累计写故障') assert.equal(before.orders[0]?.manualSlowClosedQty, 0.4);
        assert.ok(before.adlIncidents[0]?.pendingSlow?.clientId);
        paused.release();
        await pending;
        await rig.engine.reconcileLive();
        const state = snapshot(rig);
        assert.equal(state.orders[0]?.manualSlowClosedQty, 0.4);
        assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0, 0.4]);
        assert.ok(state.attentionByPair[pairKey]);
        assert.equal(rig.hedgeIocCalls.length, 1);
        assert.deepEqual(slow, [0.6]);
        assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), [0.6]);
      } finally { paused.release(); rig.cleanup(); }
    });
  }

  test('ALO 平仓互斥：反向 ADL 已发，512 个编号后查无，完整历史补量写入中断仍交接新增 0.4', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    const slow: VenueOrder[] = [];
    try {
      await open(rig);
      const close = await quoteClose(rig);
      const fill = (tid: number, sz: string, startPosition: string) => parseHlUserFillItem({
        tid, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
        sz, side: 'A', time: rig.now(), dir: 'Close Long', startPosition,
      }, rig.now())!;
      const first = fill(1, '0.2', '1');
      await rig.engine.onHlUserFill(first);
      await rig.engine.waitLiveIdle();
      rig.engine.close();
      const seeded = snapshot(rig), ord = seeded.orders[0]!;
      assert.deepEqual([ord.cumFilledQty, ord.hedgedQty], [0.2, 0.2]);
      ord.seenFillTids = Array.from({ length: 512 }, (_, i) => i + 1);
      rig.store.setState(MAKER_LIVE_STATE_KEY, seeded, rig.now());
      rig.advanceClock(50);
      const next = fill(513, '0.4', '0.8');
      rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '撤余后查无' }));
      rig.setFetchFillsImpl(async () => ({
        fills: [first, next], complete: true, truncated: false, pages: 1, error: null,
      }));
      rig.setSlowIocImpl(async (_, order) => {
        slow.push(order);
        await paused.wait();
        return { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '同号全部成交' };
      });
      const reboot = rig.buildEngine();
      try {
        const fault = interruptWrites(rig, state => Boolean(state.adlIncidents[0]?.pendingSlow)
          && state.orders[0]?.cumFilledQty === 0.6);
        const pending = counterpartyAdl({ ...rig, engine: reboot }, 0.4);
        await paused.waiting;
        await reboot.waitLiveIdle();
        const before = snapshot(rig);
        fault.restored = true;
        paused.release();
        await pending;
        reboot.tick();
        await reboot.waitLiveIdle();
        assert.ok(fault.count >= 2);
        assert.equal(before.adlIncidents[0]?.pendingSlow?.clientId, slow[0]?.clientId);
        assert.equal(before.orders[0]?.cumFilledQty, 0.2);
        assert.deepEqual(slow.map(o => o.qty), [0.4]);
        assert.deepEqual(rig.hedgeIocCalls.map(c => c.order.qty), [1, 0.2]);
        const state = snapshot(rig), order = state.orders[0];
        assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0, 0.4]);
        assert.deepEqual([order?.cumFilledQty, order?.hedgedQty, order?.manualSlowClosedQty], [0.6, 0.2, 0.4]);
        assert.ok(state.attentionByPair[pairKey]);
        const trades = rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10);
        assert.deepEqual(trades.map(t => t.qty), [0.4, 0.2]);
      } finally { reboot.close(); }
    } finally { paused.release(); rig.cleanup(); }
  });

  test('减仓互斥：ADL 读仓时另一侧也被动减仓，两个事件各扣一次，双方均不发新号', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    try {
      await open(rig);
      rig.setReadHedgePosImpl(async () => { await paused.wait(); return { qty: -1, at: rig.now() }; });
      const first = rig.engine.onHlUserFill(adlFill(rig, 0.6));
      await paused.waiting;
      await counterpartyAdl(rig, 0.4);
      paused.release();
      await first;
      await rig.engine.waitLiveIdle();
      const state = snapshot(rig);
      assert.deepEqual([rig.slowIocCalls.length, rig.hedgeIocCalls.length], [0, 1]);
      assert.deepEqual(state.adlIncidents.map(i => i.status), ['manual_review', 'manual_review']);
      assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.4, 0.6]);
    } finally { paused.release(); rig.cleanup(); }
  });

  test('减仓互斥：反向 ADL 的慢腿已发，第二事件到达后部分成交只核原号且不重复扣快腿', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    let slow = 0;
    try {
      await open(rig);
      rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
      rig.setSlowIocImpl(async () => {
        if (++slow === 1) await paused.wait();
        return { kind: 'done', filledQty: 0.2, avgPrice: 201, note: '部分成交' };
      });
      const first = counterpartyAdl(rig, 0.6);
      await paused.waiting;
      await rig.engine.onHlUserFill(adlFill(rig, 0.3));
      paused.release();
      await first;
      const state = snapshot(rig);
      assert.deepEqual([slow, rig.hedgeIocCalls.length, state.positions[0]?.qty, state.positions[0]?.hedgedQty], [1, 1, 0.5, 0.4]);
      assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), [0.2]);
      assert.deepEqual(state.adlIncidents.map(i => i.status), ['manual_review', 'manual_review']);
    } finally { paused.release(); rig.cleanup(); }
  });

  test('减仓互斥：慢腿归零后仅余快腿，下一笔被动减仓照实扣减且重启保留', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    const slow: number[] = [];
    try {
      await open(rig);
      rig.setSlowIocImpl(async (_, order) => {
        slow.push(order.qty);
        await paused.wait();
        return { kind: 'done', filledQty: order.qty, avgPrice: 201, note: '原号全部成交' };
      });
      const first = counterpartyAdl(rig, 0.6);
      await paused.waiting;
      await rig.engine.onHlUserFill(adlFill(rig, 0.4));
      paused.release();
      await first;
      const remaining = () => snapshot(rig).positions.map(p => [p.qty, p.hedgedQty]);
      assert.deepEqual(remaining(), [[0, 0.4]]);
      const event = { id: 'lt-passive-2', hedgeVenue: 'lighter', symbol: 'NVDA', side: 'buy', qty: 0.1, price: 200.3 } as const;
      await rig.engine.onCounterpartyAdlFill(event);
      assert.deepEqual(remaining(), [[0, 0.3]]);
      assert.equal(snapshot(rig).adlIncidents.at(-1)?.status, 'manual_review');
      rig.engine.close();
      const reboot = rig.buildEngine();
      try {
        await reboot.onCounterpartyAdlFill(event);
        await reboot.reconcileLive();
        await reboot.waitLiveIdle();
        assert.deepEqual(reboot.positions().map(p => [p.qty, p.hedgedQty]), [[0, 0.3]]);
        assert.ok(reboot.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
        assert.deepEqual(slow, [0.6]);
        assert.equal(rig.hedgeIocCalls.length, 1);
      } finally { reboot.close(); }
    } finally { paused.release(); rig.cleanup(); }
  });

  test('减仓互斥：强平分片已发送后发生 ADL，已成首片入账但停止第二片', async () => {
    const paused = pauseRequest(), opens = new Map<number, number>(), closes: VenueOrder[] = [];
    const trader: MakerLiveHedgeTrader = {
      boundAccountOf: id => opens.get(id) ?? null,
      async place(order) {
        if (!order.reduceOnly) opens.set(order.clientId, 101 + opens.size);
        else {
          closes.push(order);
          if (closes.length === 1) await paused.wait();
        }
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '分片已成交' };
      },
    };
    const rig = createLiveTestRig({ hedgeTraders: { lighter: trader } });
    try {
      await open(rig, [0.5, 0.5]);
      const unwind = rig.engine.closeLivePosition(pairKey, 'manual');
      await paused.waiting;
      await counterpartyAdl(rig, 0.3, 102);
      paused.release();
      assert.equal((await unwind).ok, false);
      const state = snapshot(rig);
      assert.deepEqual(closes.map(o => [o.accountIndex, o.qty]), [[101, 0.5]]);
      assert.deepEqual([rig.slowIocCalls.length, state.positions[0]?.qty, state.positions[0]?.hedgedQty], [1, 0, 0.2]);
      assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), [0.5]);
      assert.equal(state.adlIncidents[0]?.status, 'manual_review');
    } finally { paused.release(); rig.cleanup(); }
  });

  async function quoteClose(rig: Rig) {
    rig.advanceClock(2_000);
    rig.books.entropy.set(1, makeBook(200.30, 200.36, rig.now()));
    rig.books.lighter.set(101, makeBook(199.90, 199.96, rig.now()));
    rig.engine.onBinanceTick('NVDAUSDT', {
      bid: 200.10, ask: 200.16, bidQty: 10, askQty: 40, at: rig.now(), src: rig.now() - 5,
    }, rig.now());
    await rig.engine.waitLiveIdle();
    const close = rig.placedAloCalls.find(c => c.order.reduceOnly);
    assert.ok(close);
    return close;
  }

  function interruptWrites(rig: Rig, trigger: (state: ReturnType<typeof snapshot>) => boolean) {
    const fault = { count: 0, restored: false };
    const save = rig.store.setState;
    rig.store.setState = (key, value, at) => {
      if (key === MAKER_LIVE_STATE_KEY && !fault.restored && (fault.count || trigger(value as ReturnType<typeof snapshot>))) {
        fault.count++;
        throw new Error('offline SQLITE_BUSY');
      }
      save(key, value, at);
    };
    return fault;
  }

  async function twoUnitOrder(rig: Rig, units = 2) {
    rig.engine.updateConfig({
      on: true, mode: 'live',
      pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: units * 200, minEdgeBps: 1.0 } },
    });
    rig.engine.tick();
    await rig.engine.waitLiveIdle();
    const placed = rig.placedAloCalls[0]!;
    assert.equal(placed.order.qty, units);
    const fill = (tid: number, px: number, qty = 1) => parseHlUserFillItem({
      tid, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(px), sz: String(qty), side: 'B', time: rig.now(),
    }, rig.now())!;
    const update = (qty: number, status = 'open') => parseHlOrderUpdateItem({
      status, statusTimestamp: rig.now(),
      order: {
        oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', side: 'B',
        limitPx: String(placed.order.limit), origSz: String(units), sz: String(units - qty),
      },
    }, rig.now())!;
    const status = (qty: number, working = qty < units): OrderStatusInspect => ({
      kind: 'order', status: working ? 'open' : qty === units ? 'filled' : 'canceled', working,
      terminalCanceled: !working && qty < units, filledQty: qty, origQty: units, oid: 50001,
      placeChainAt: rig.now(), statusChainAt: rig.now(), note: '核对同号累计量',
    });
    return { fill, update, status, placed, sent: () => rig.hedgeIocCalls.map(c => c.order.qty) };
  }

  for (const replay of [false, true]) {
    test('#297 累计满成先归档，' + (replay ? '重启回放' : '晚到明细') + '只修正金额，保留两端守卫归属', async () => {
      const rig = createLiveTestRig({ accountIdOf: v => 'account-' + v });
      let reboot: Rig['engine'] | undefined;
      try {
        const { fill, update, status, sent } = await twoUnitOrder(rig, 1);
        const detail = fill(77301, 198);
        rig.setQueryStatusImpl(async () => status(1));
        await rig.engine.onHlOrderUpdate(update(1, 'filled'));
        await rig.engine.waitLiveIdle();
        assert.equal(snapshot(rig).orders.length, 0);
        assert.equal(rig.engine.guardianTargets().length, 2);
        if (replay) {
          rig.engine.close();
          rig.advanceClock(120_000);
          reboot = rig.buildEngine();
          rig.setFetchFillsImpl(async req => ({
            fills: req.knownOwnCloids.has(detail.cloid!) && req.startTime <= detail.time && req.endTime >= detail.time
              ? [detail, detail, adlFill(rig)] : [],
            complete: true, truncated: false, pages: 1, error: null,
          }));
          await reboot.reconcileLive();
        } else {
          await rig.engine.onHlUserFill(detail);
          await rig.engine.onHlUserFill(detail);
        }
        const engine = reboot ?? rig.engine;
        assert.equal(engine.positions()[0]?.notionalUsd, 198);
        assert.equal(engine.guardianTargets().length, 2);
        assert.equal(rig.store.makerOrdersRecent(0, rig.now() + 1, pairKey, 10)[0]?.fillPrice, 198);
        assert.deepEqual(sent(), [1]);
      } finally { reboot?.close(); rig.cleanup(); }
    });
  }

  for (const detailFirst of [false, true]) {
    test('#297 先到' + (detailFirst ? '明细' : '累计') + '，10 成 3 后重启重放并新增 2，合计只对冲 5', async () => {
      const rig = createLiveTestRig();
      let reboot: Rig['engine'] | undefined;
      try {
        const { fill, update, status, sent } = await twoUnitOrder(rig, 10);
        const first = fill(5301, 199, 3), second = fill(5302, 201, 2);
        rig.setQueryStatusImpl(async () => status(3));
        if (detailFirst) await rig.engine.onHlUserFill(first);
        await rig.engine.onHlOrderUpdate(update(3));
        await rig.engine.onHlUserFill(first);
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent(), [3]);
        rig.engine.close();
        reboot = rig.buildEngine();
        rig.setFetchFillsImpl(async () => ({ fills: [first, first], complete: true, truncated: false, pages: 1, error: null }));
        await reboot.onHlPrivateReconnected({ disconnectedSince: rig.now() - 1_000 });
        await reboot.waitLiveIdle();
        assert.deepEqual(sent(), [3]);
        rig.setQueryStatusImpl(async () => status(5));
        await reboot.onHlUserFill(second);
        await reboot.onHlOrderUpdate(update(5));
        await reboot.onHlUserFill(second);
        await reboot.waitLiveIdle();
        assert.deepEqual(sent(), [3, 2]);
        assert.deepEqual([snapshot(rig).orders[0]?.tidFilledQty, reboot.positions()[0]?.notionalUsd], [5, 999]);
      } finally { reboot?.close(); rig.cleanup(); }
    });
  }

  for (const path of ['写入中断重连', '重启', '旧快照重启'] as const) {
    test(`逐笔与聚合重合：${path}后同一笔回放不增量，第二笔实际成交才再对冲`, async () => {
      const rig = createLiveTestRig();
      const fault = interruptWrites(rig, state => path === '写入中断重连' && state.positions[0]?.qty === 1);
      let reboot: Rig['engine'] | undefined;
      try {
        const { fill, update, status, sent } = await twoUnitOrder(rig);
        const first = fill(17001, 100), second = fill(17002, 120);
        rig.setQueryStatusImpl(async () => status(1));
        await rig.engine.onHlOrderUpdate(update(1));
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent(), [1]);
        if (path === '写入中断重连') {
          assert.ok(fault.count >= 2);
          await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 5_000 });
          fault.restored = true;
        } else {
          rig.engine.close();
          if (path === '旧快照重启') {
            const legacy = snapshot(rig);
            const order = legacy.orders[0]!;
            delete order.tidFilledQty;
            delete order.tidQuoteSum;
            delete order.creditedSlowQuote;
            order.seenFillTids = [first.tid];
            rig.store.setState(MAKER_LIVE_STATE_KEY, legacy, rig.now());
          }
          reboot = rig.buildEngine();
        }
        rig.setFetchFillsImpl(async () => ({ fills: [first, first], complete: true, truncated: false, pages: 1, error: null }));
        const engine = reboot ?? rig.engine;
        if (reboot) await reboot.reconcileLive();
        else rig.engine.updateConfig({ on: true });
        await engine.waitLiveIdle();
        assert.deepEqual(sent(), [1], '原号累计 1 与同笔回放不可相加');
        const state = snapshot(rig);
        assert.equal(state.orders[0]?.tidFilledQty, 1);
        assert.equal(state.orders[0]?.tidQuoteSum, 100);
        await engine.onHlUserFill(second);
        await engine.onHlUserFill(second);
        await engine.waitLiveIdle();
        assert.deepEqual(sent(), [1, 1]);
        assert.equal(engine.positions()[0]?.qty, 2);
        assert.equal(engine.positions()[0]?.entryPriceE, 110);
      } finally { fault.restored = true; reboot?.close(); rig.cleanup(); }
    });
  }

  test('同号历史复核：512 个编号后旧完整窗口读回时，不能清掉并发到达的 0.2 待核', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    try {
      const { fill, update, status, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlOrderUpdate(update(1));
      rig.engine.close();
      const saved = snapshot(rig), raw = saved.orders[0]!;
      raw.seenFillTids = Array.from({ length: 512 }, (_, i) => i + 1);
      raw.tidFilledQty = 1;
      raw.tidQuoteSum = 100;
      rig.store.setState(MAKER_LIVE_STATE_KEY, saved, rig.now());
      let checks = 0;
      rig.setQueryStatusImpl(async () => ++checks === 1 ? { kind: 'absent', reason: '暂时查无' } : status(1.2));
      rig.setFetchFillsImpl(async () => {
        await paused.wait();
        return { fills: [fill(513, 100)], complete: true, truncated: false, pages: 1, error: null };
      });
      const reboot = rig.buildEngine();
      try {
        const older = reboot.onHlUserFill(fill(513, 100));
        await paused.waiting;
        await reboot.onHlUserFill(fill(514, 120, 0.2));
        assert.equal(checks, 1);
        paused.release();
        await older;
        assert.equal(snapshot(rig).orders[0]?.fillCheckPending, true, '旧窗口不得覆盖等待期间到达的成交');
        assert.deepEqual(sent(), [1]);
        rig.advanceClock(1_500);
        await reboot.onHlUserFill(fill(514, 120, 0.2));
        await reboot.waitLiveIdle();
        assert.equal(checks, 2);
        assert.deepEqual(sent(), [1, 0.2]);
        assert.ok(!snapshot(rig).orders[0]?.fillCheckPending);
      } finally { paused.release(); reboot.close(); }
    } finally { paused.release(); rig.cleanup(); }
  });

  test('同号历史复核：窗口内自己补入逐笔不触发无谓复核', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlOrderUpdate(update(1));
      let checks = 0;
      rig.setQueryStatusImpl(async () => { checks++; return { kind: 'absent', reason: '查无' }; });
      const first = fill(18101, 100, 0.4), second = fill(18102, 100, 0.6);
      rig.setFetchFillsImpl(async () => ({ fills: [first, second], complete: true, truncated: false, pages: 1, error: null }));
      await rig.engine.onHlUserFill(first);
      rig.advanceClock(1_500);
      await rig.engine.onHlUserFill(second);
      await rig.engine.waitLiveIdle();
      assert.equal(checks, 1);
      assert.ok(!snapshot(rig).orders[0]?.fillCheckPending);
      assert.deepEqual(sent(), [1]);
    } finally { rig.cleanup(); }
  });

  test('同号历史复核：回补先归并同号两笔明细再对冲，防止按首条查单提早结清', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, status, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlOrderUpdate(update(1));
      const a = fill(18111, 100), b = fill(18112, 120);
      rig.setQueryStatusImpl(async () => status(2));
      rig.setFetchFillsImpl(async () => ({
        fills: [a, { ...b, oid: 70001, cloid: null, tid: 18113 }, b, b],
        complete: true, truncated: false, pages: 1, error: null,
      }));
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 10_000 });
      await rig.engine.waitLiveIdle();
      const p = rig.engine.positions()[0]!;
      assert.deepEqual(sent(), [1, 1]);
      assert.deepEqual([p.qty, p.notionalUsd, p.entryPriceE], [2, 220, 110]);
      assert.equal(rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]?.fillPrice, 110);
      assert.deepEqual(snapshot(rig).orders, []);
    } finally { rig.cleanup(); }
  });

  for (const path of ['先见客户号', '后见客户号', '同笔补号', '同客户号异订单'] as const) {
    test(`首窗绑定原号：${path}，只合并同来源唯一归属的逐笔`, async () => {
      const rig = createLiveTestRig();
      try {
        const { fill, sent } = await twoUnitOrder(rig);
        rig.engine.close();
        const saved = snapshot(rig);
        saved.orders[0]!.oid = null;
        rig.store.setState(MAKER_LIVE_STATE_KEY, saved, rig.now());
        const a = fill(18141, 100), b = { ...fill(18142, 120), cloid: null };
        const fills = path === '同笔补号' ? [{ ...a, oid: null }, a, b]
          : path === '后见客户号' ? [b, a]
          : path === '同客户号异订单' ? [a, { ...b, cloid: a.cloid, oid: 70001 }] : [a, b];
        rig.setQueryStatusImpl(async () => ({ kind: 'unknown', reason: '查单暂不可读' }));
        rig.setFetchFillsImpl(async () => ({
          fills: [...fills, { ...b, tid: 18143, oid: 70002 }], complete: true, truncated: false, pages: 1, error: null,
        }));
        const reboot = rig.buildEngine();
        try {
          await reboot.onHlPrivateReconnected({ disconnectedSince: rig.now() - 2_000 });
          await reboot.waitLiveIdle();
          if (path === '同客户号异订单') {
            assert.deepEqual(sent(), []);
            const pending = snapshot(rig).orders[0]!;
            assert.deepEqual([pending.oid, pending.cumFilledQty, pending.fillCheckPending], [null, 0, true]);
          } else {
            assert.deepEqual(sent(), [2]);
            const p = reboot.positions()[0]!;
            assert.deepEqual([p.qty, p.notionalUsd, p.entryPriceE], [2, 220, 110]);
            assert.deepEqual(snapshot(rig).orders, []);
          }
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  for (const inconsistent of [{ oid: 70001 }, { origQty: 3 }]) {
    test(`撤单原号冲突：${Object.keys(inconsistent)[0]} 不得覆盖原委托，真号仅对冲一次`, async () => {
      const rig = createLiveTestRig();
      try {
        const { status, sent } = await twoUnitOrder(rig);
        rig.advanceClock(120);
        rig.setQueryStatusImpl(async () => ({ ...status(2), ...inconsistent }));
        rig.binanceQuotes.set('NVDAUSDT', {
          bid: 198.5, ask: 198.6, bidQty: 5, askQty: 90, at: rig.now(), src: rig.now() - 2,
        });
        rig.engine.tick();
        await rig.engine.waitLiveIdle();
        assert.equal(rig.cancelCalls.length, 1);
        assert.deepEqual(sent(), []);
        const o = snapshot(rig).orders[0]!;
        assert.deepEqual([o.oid, o.cumFilledQty, o.slowTerminal, o.fillCheckPending], [50001, 0, false, true]);
        rig.setQueryStatusImpl(async () => status(2));
        rig.advanceClock(5_000);
        await rig.engine.reconcileLive();
        await rig.engine.reconcileLive();
        assert.deepEqual(sent(), [2]);
        assert.deepEqual(snapshot(rig).orders, []);
      } finally { rig.cleanup(); }
    });
  }

  test('撤单原号冲突：零成交待核人工解除也须核对原号，外号或原量不符仍占用', async () => {
    const rig = createLiveTestRig();
    try {
      const { status, sent } = await twoUnitOrder(rig);
      rig.advanceClock(100);
      rig.setQueryStatusImpl(async () => ({ kind: 'unknown', reason: '查单断线' }));
      rig.binanceQuotes.set('NVDAUSDT', {
        bid: 198.5, ask: 198.6, bidQty: 5, askQty: 90, at: rig.now(), src: rig.now() - 2,
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.engine.view({ touch: false }).activeOrders[0]?.status, 'pending_reconcile');
      for (const conflict of [{ oid: 70001 }, { origQty: 3 }]) {
        rig.setQueryStatusImpl(async () => ({ ...status(0, false), ...conflict }));
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), /身份或数量/);
        assert.equal(snapshot(rig).orders[0]?.oid, 50001);
      }
      rig.setQueryStatusImpl(async () => status(0, false));
      await rig.engine.clearLiveAttention(pairKey);
      assert.deepEqual(snapshot(rig).orders, []);
      assert.deepEqual(sent(), []);
    } finally { rig.cleanup(); }
  });

  test('人工解除尾差：慢腿 +0.104 与快腿 −0.10 不得按半步容差释放，实仓归齐才归档', async () => {
    const rig = createLiveTestRig();
    try {
      Object.assign(rig.specs.entropyNvda, { sizeDecimals: 3 });
      const { update, status, sent } = await twoUnitOrder(rig);
      rig.setQueryStatusImpl(async () => status(0.104, false));
      await rig.engine.onHlOrderUpdate(update(0.104, 'canceled'));
      await rig.engine.waitLiveIdle();
      assert.deepEqual(sent(), [0.1]);
      assert.match(snapshot(rig).attentionByPair[pairKey] ?? '', /0\.004/);
      for (const [slow, hedge] of [[0.104, -0.10], [0.004, 0]] as const) {
        rig.setReadSlowPosImpl(async () => ({ qty: slow, at: rig.now() }));
        rig.setReadHedgePosImpl(async () => ({ qty: hedge, at: rig.now() }));
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        assert.equal(snapshot(rig).orders[0]?.cumFilledQty, 0.104);
        assert.ok(rig.engine.liveOccupancy().some(o => o.pairKey === pairKey));
      }
      rig.setReadSlowPosImpl(async () => ({ qty: 0.1, at: rig.now() }));
      rig.setReadHedgePosImpl(async () => ({ qty: -0.1, at: rig.now() }));
      await rig.engine.clearLiveAttention(pairKey);
      assert.deepEqual(snapshot(rig).orders, []);
      assert.equal(snapshot(rig).positions[0]?.qty, 0.1);
      const archived = rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]!;
      assert.deepEqual([archived.filledQty, archived.hedgedQty, sent()], [0.104, 0.1, [0.1]]);
    } finally { rig.cleanup(); }
  });

  for (const path of ['虚增低报', '虚增无回报', '实际两笔', '实际两笔无窗口'] as const) {
    test(`同号历史复核：旧快照未发第二笔，${path}时核对原号与已入账首笔金额`, async () => {
      const rig = createLiveTestRig();
      try {
        const { fill, status, sent } = await twoUnitOrder(rig);
        const a = fill(18121, 100), b = fill(18122, 120);
        await rig.engine.onHlUserFill(a);
        rig.engine.close();
        const saved = snapshot(rig), ord = saved.orders[0]!;
        const real = path.startsWith('实际');
        delete ord.tidFilledQty;
        delete ord.tidQuoteSum;
        delete ord.creditedSlowQuote;
        delete ord.exactFillCost;
        ord.seenFillTids = real ? [a.tid, b.tid] : [a.tid];
        ord.cumFilledQty = 2;
        ord.fillQuoteSum = real ? 220 : 200;
        ord.slowTerminal = true;
        rig.store.setState(MAKER_LIVE_STATE_KEY, saved, rig.now());
        let checked = false, dispatchedBeforeCheck = false;
        rig.setFetchFillsImpl(async () => {
          if (path === '实际两笔') checked = true;
          return {
            fills: path === '实际两笔' ? [a, b] : path === '虚增低报' ? [a] : [],
            complete: true, truncated: false, pages: 1, error: null,
          };
        });
        rig.setQueryStatusImpl(async () => {
          if (real) checked = true;
          return path === '虚增无回报' ? { kind: 'unknown', reason: '原号暂时不可读' } : status(real ? 2 : 1);
        });
        rig.setHedgePlaceImpl(async (venue, order) => {
          if (!checked) dispatchedBeforeCheck = true;
          rig.hedgeIocCalls.push({ venue, order });
          return { kind: 'done', filledQty: order.qty, avgPrice: 201, note: '增量成交' };
        });
        const reboot = rig.buildEngine();
        try {
          if (path === '虚增无回报') reboot.tick();
          await reboot.reconcileLive();
          await reboot.waitLiveIdle();
          assert.equal(dispatchedBeforeCheck, false);
          assert.deepEqual(sent(), real ? [1, 1] : [1]);
          const p = reboot.positions()[0]!;
          if (real) {
            assert.deepEqual([p.qty, p.entryPriceE, p.notionalUsd], [2, 110, 220]);
            assert.deepEqual(snapshot(rig).orders, []);
          } else {
            assert.deepEqual([p.qty, p.entryPriceE, p.notionalUsd], [1, 100, 100]);
            assert.ok(snapshot(rig).orders[0]?.fillCheckPending);
            assert.ok(reboot.liveOccupancy().some(o => o.pairKey === pairKey));
            await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'order_still_active' });
            if (path === '虚增低报') assert.ok(snapshot(rig).attentionByPair[pairKey]);
          }
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  test('同号历史复核：旧快照已有快腿在途号，先核该号再核慢腿，不能重复发单', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, status, placed } = await twoUnitOrder(rig);
      await rig.engine.onHlUserFill(fill(18123, 100));
      const sent: number[] = [];
      rig.setHedgePlaceImpl(async (_, order) => {
        sent.push(order.clientId);
        return { kind: 'unknown', reason: '快腿发送未回报' };
      });
      await rig.engine.onHlUserFill(fill(18124, 120));
      await rig.engine.waitLiveIdle();
      assert.equal(sent.length, 1);
      rig.engine.close();
      const saved = snapshot(rig), ord = saved.orders[0]!;
      assert.equal(ord.inFlightHedge?.clientId, sent[0]);
      delete ord.tidFilledQty;
      delete ord.tidQuoteSum;
      delete ord.creditedSlowQuote;
      delete ord.exactFillCost;
      rig.store.setState(MAKER_LIVE_STATE_KEY, saved, rig.now());
      const checks: number[] = [];
      rig.setHedgeResolveImpl(async (_, order) => {
        checks.push(order.clientId);
        return { kind: 'done', filledQty: order.qty, avgPrice: 201, note: '在途原号全部成交' };
      });
      rig.setQueryStatusImpl(async (_, order) => { checks.push(order.clientId); return status(2); });
      const reboot = rig.buildEngine();
      try {
        await reboot.reconcileLive();
        await reboot.waitLiveIdle();
        assert.deepEqual(checks, [sent[0], placed.order.clientId]);
        assert.equal(sent.length, 1);
        const pos = reboot.positions()[0]!;
        assert.deepEqual([pos.qty, pos.hedgedQty, pos.entryPriceE], [2, 2, 110]);
      } finally { reboot.close(); }
    } finally { rig.cleanup(); }
  });

  test('同号历史复核：平仓成交明细之间穿插 ADL，先交接被动事件，不能发出多余快腿', async () => {
    const rig = createLiveTestRig();
    try {
      await open(rig);
      const close = await quoteClose(rig);
      const partial = (tid: number, sz: string) => parseHlUserFillItem({
        tid, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit), sz,
        side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
      }, rig.now())!;
      rig.setQueryStatusImpl(async () => ({
        kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0.5,
        origQty: 1, oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '同号部分成交撤余',
      }));
      const first = partial(18125, '0.4'), second = partial(18126, '0.1');
      const adl = adlFill(rig, 0.2);
      rig.setFetchFillsImpl(async () => ({
        fills: [first, adl, { ...second, time: adl.time + 1 }], complete: true, truncated: false, pages: 1, error: null,
      }));
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 1_000 });
      await rig.engine.waitLiveIdle();
      const state = snapshot(rig);
      assert.deepEqual(state.adlIncidents.map(i => i.status), ['manual_review']);
      assert.ok(state.attentionByPair[pairKey]);
      assert.deepEqual([state.positions[0]?.qty, state.positions[0]?.hedgedQty], [0.3, 1]);
      assert.deepEqual([state.orders[0]?.hedgedQty, state.orders[0]?.manualSlowClosedQty], [0, 0.5]);
      assert.deepEqual([rig.slowIocCalls.length, rig.hedgeIocCalls.length], [0, 1]);
    } finally { rig.cleanup(); }
  });

  test('同号历史复核：挂单列表外号、反向、量价冲突均不能覆盖原委托，合法同号可继续核量', async () => {
    const rig = createLiveTestRig();
    try {
      const { update, status, sent } = await twoUnitOrder(rig);
      const order = { ...update(1), tif: 'Alo', timestamp: rig.now() };
      rig.setQueryStatusImpl(async () => status(0));
      const bad = [
        { ...order, oid: 70001 }, { ...order, side: 'sell' as const }, { ...order, coin: 'io:BTC' },
        { ...order, origSz: 3 }, { ...order, limitPx: order.limitPx + 1 }, { ...order, reduceOnly: true },
        { ...order, remainingSz: -1 },
      ];
      for (const foreign of bad) {
        await rig.engine.reconcileLive({ openOrders: [foreign] });
        assert.equal(snapshot(rig).orders[0]?.oid, 50001);
        assert.deepEqual(sent(), []);
      }
      rig.advanceClock(1_500);
      rig.setQueryStatusImpl(async () => status(1));
      await rig.engine.reconcileLive({ openOrders: [order] });
      await rig.engine.waitLiveIdle();
      assert.deepEqual(sent(), [1]);
      assert.equal(snapshot(rig).orders[0]?.oid, 50001);
    } finally { rig.cleanup(); }
  });

  for (const path of ['逐笔', '聚合', '完整历史'] as const) {
    test(`同号历史复核：慢腿三位快腿两位，${path}成交 0.106 不得发 0.11，残量等待或交接`, async () => {
      const rig = createLiveTestRig();
      try {
        Object.assign(rig.specs.entropyNvda, { sizeDecimals: 3 });
        const { fill, update, status, sent } = await twoUnitOrder(rig);
        const a = fill(18131, 100, 0.106);
        rig.setQueryStatusImpl(async () => status(0.106));
        if (path === '逐笔') await rig.engine.onHlUserFill(a);
        else if (path === '聚合') await rig.engine.onHlOrderUpdate(update(0.106));
        else {
          rig.setFetchFillsImpl(async () => ({ fills: [a], complete: true, truncated: false, pages: 1, error: null }));
          await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 1_000 });
        }
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent(), [0.1]);
        assert.equal(snapshot(rig).orders[0]?.cumFilledQty, 0.106);
        if (path !== '聚合') assert.equal(rig.engine.positions()[0]?.entryPriceE, 100);
        assert.ok(!snapshot(rig).attentionByPair[pairKey]);
        if (path === '逐笔') {
          await rig.engine.onHlUserFill(fill(18132, 100, 0.094));
          assert.deepEqual(sent(), [0.1, 0.1]);
          assert.equal(snapshot(rig).orders[0]?.cumFilledQty, 0.2);
        } else {
          await rig.engine.onHlOrderUpdate(update(0.106, 'canceled'));
          assert.deepEqual(sent(), [0.1]);
          assert.match(snapshot(rig).attentionByPair[pairKey] ?? '', /0\.006/);
          assert.ok(!snapshot(rig).orders[0]?.fillCheckPending);
        }
      } finally { rig.cleanup(); }
    });
  }

  test('逐笔与聚合重合：两个增量分别按 100 与 120 入账，持仓均价 110 而非 105', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlUserFill(fill(17003, 100));
      await rig.engine.onHlUserFill(fill(17004, 120));
      await rig.engine.waitLiveIdle();
      assert.deepEqual(sent(), [1, 1]);
      const pos = rig.engine.positions()[0]!;
      assert.deepEqual([pos.qty, pos.entryPriceE, pos.notionalUsd], [2, 110, 220]);
      assert.equal(rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]?.fillPrice, 110);
    } finally { rig.cleanup(); }
  });

  test('逐笔与聚合重合：只有一条逐笔但原号累计已到 2，按真实总量补齐且不撤正常在簿单', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, status, sent, placed } = await twoUnitOrder(rig);
      const ids: number[] = [];
      rig.setQueryStatusImpl(async (_, order) => {
        ids.push(order.clientId);
        return status(2);
      });
      await rig.engine.onHlOrderUpdate(update(1));
      await rig.engine.onHlUserFill(fill(17005, 120));
      await rig.engine.waitLiveIdle();
      assert.deepEqual(ids, [placed.order.clientId]);
      assert.deepEqual(sent(), [1, 1]);
      assert.equal(rig.cancelCalls.length, 0);
    } finally { rig.cleanup(); }
  });

  test('逐笔与聚合重合：核单低于已知量或暂不可用时不释放、不撤在簿，按原间隔再查', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, status, sent } = await twoUnitOrder(rig);
      let reads = 0;
      rig.setQueryStatusImpl(async () => ++reads === 1 ? status(0, false)
        : reads === 2 ? { kind: 'unknown', reason: '未核清' } : status(1));
      await rig.engine.onHlOrderUpdate(update(1));
      await rig.engine.onHlUserFill(fill(17006, 100));
      await rig.engine.onHlUserFill(fill(17006, 100));
      assert.equal(reads, 1);
      assert.equal(snapshot(rig).orders[0]?.fillCheckPending, true);
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'order_still_active' });
      assert.deepEqual(sent(), [1]);
      assert.ok(rig.engine.liveOccupancy().some(o => o.reason === 'active_order'));
      for (const elapsed of [1_500, 0, 1_500]) {
        rig.advanceClock(elapsed);
        await rig.engine.onHlUserFill(fill(17006, 100));
        await rig.engine.waitLiveIdle();
      }
      assert.equal(reads, 3);
      assert.equal(Boolean(snapshot(rig).orders[0]?.fillCheckPending), false);
      assert.deepEqual(sent(), [1]);
      assert.equal(rig.cancelCalls.length, 0);
    } finally { rig.cleanup(); }
  });

  test('逐笔与聚合重合：512 个编号已满，重启收到新笔后再回放首笔，不把逐出编号重加', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, status, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlOrderUpdate(update(1));
      rig.engine.close();
      const seeded = snapshot(rig), ord = seeded.orders[0]!;
      ord.seenFillTids = Array.from({ length: 512 }, (_, i) => i + 1);
      ord.tidFilledQty = 1;
      ord.tidQuoteSum = 100;
      rig.store.setState(MAKER_LIVE_STATE_KEY, seeded, rig.now());
      rig.setQueryStatusImpl(async () => status(1.2));
      const reboot = rig.buildEngine();
      try {
        await reboot.onHlUserFill(fill(513, 120, 0.2));
        await reboot.onHlUserFill(fill(1, 100, 0.1));
        await reboot.waitLiveIdle();
        assert.deepEqual(sent(), [1, 0.2]);
        assert.ok(snapshot(rig).orders[0]?.seenFillTids.includes(1));
      } finally { reboot.close(); }
    } finally { rig.cleanup(); }
  });

  test('逐笔与聚合重合：512 个编号后查无，仅完整同号去重窗口可补累计，截断页不释放', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, sent } = await twoUnitOrder(rig);
      await rig.engine.onHlOrderUpdate(update(1));
      rig.engine.close();
      const seeded = snapshot(rig), ord = seeded.orders[0]!;
      ord.seenFillTids = Array.from({ length: 512 }, (_, i) => i + 1);
      ord.tidFilledQty = 1;
      ord.tidQuoteSum = 100;
      rig.store.setState(MAKER_LIVE_STATE_KEY, seeded, rig.now());
      const next = fill(513, 120, 0.2);
      let complete = false;
      rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '暂时查无' }));
      rig.setFetchFillsImpl(async () => ({
        fills: [fill(1, 100), next, next, { ...next, tid: 514, cloid: null, oid: 50011 }],
        complete, truncated: !complete, pages: 1, error: null,
      }));
      const reboot = rig.buildEngine();
      try {
        await reboot.onHlUserFill(next);
        await reboot.waitLiveIdle();
        assert.deepEqual(sent(), [1]);
        assert.equal(snapshot(rig).orders[0]?.fillCheckPending, true);
        complete = true;
        rig.advanceClock(2_000);
        await reboot.onHlUserFill(next);
        await reboot.waitLiveIdle();
        assert.deepEqual(sent(), [1, 0.2]);
        assert.equal(snapshot(rig).orders[0]?.cumFilledQty, 1.2);
        assert.ok(snapshot(rig).orders[0]?.seenFillTids.includes(1));
      } finally { reboot.close(); }
    } finally { rig.cleanup(); }
  });

  test('逐笔与聚合重合：外号或反向逐笔不占编号，已知成交 1 后原号撤单报 0 不得释放', async () => {
    const rig = createLiveTestRig();
    try {
      const { fill, update, status, sent } = await twoUnitOrder(rig);
      const same = fill(17007, 100);
      await rig.engine.onHlUserFill({ ...same, oid: 99991 });
      await rig.engine.onHlUserFill({ ...same, side: 'sell' });
      assert.deepEqual(sent(), []);
      await rig.engine.onHlUserFill(same);
      await rig.engine.onHlOrderUpdate(update(0, 'canceled'));
      assert.equal(snapshot(rig).orders[0]?.fillCheckPending, true);
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'order_still_active' });
      rig.setQueryStatusImpl(async () => status(1, false));
      rig.advanceClock(2_000);
      await rig.engine.onHlUserFill(same);
      await rig.engine.waitLiveIdle();
      assert.deepEqual(sent(), [1]);
      assert.equal(snapshot(rig).orders.length, 0);
      assert.equal(rig.engine.positions()[0]?.qty, 1);
    } finally { rig.cleanup(); }
  });

  for (const owner of ['普通快腿', 'ADL', '强平'] as const) {
    test(`人工解除最终提交故障：${owner}整批保留，重试须重新读取双腿`, async () => {
      const rig = createLiveTestRig();
      const originalWrite = rig.store.writeLiveTransaction;
      const originalSet = rig.store.setState;
      let failCommit = false, transactions = 0, slowReads = 0, hedgeReads = 0, slowQty = 0;
      try {
        if (owner !== '普通快腿') await open(rig);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        rig.setHedgePlaceImpl(async () => owner === '普通快腿' ? { kind: 'unknown', reason: '无回执' } : conflict);
        if (owner === '普通快腿') await open(rig);
        else if (owner === 'ADL') await rig.engine.onHlUserFill(adlFill(rig, 0.6));
        else await rig.engine.closeLivePosition(pairKey, 'manual');
        await rig.engine.waitLiveIdle();
        rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
        rig.setReadSlowPosImpl(async () => { slowReads++; return { qty: slowQty, at: rig.now() }; });
        rig.setReadHedgePosImpl(async () => { hedgeReads++; return { qty: 0, at: rig.now() }; });
        const occupancy = () => rig.engine.liveOccupancy().filter(row => row.pairKey === pairKey);
        // 人工解除须在原号终态已入账后单独提交，仍要验证最终事务失败不会清占用。
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
        rig.setHedgeResolveImpl(async () => ({ kind: 'done', filledQty: owner === '普通快腿' ? 0 : 0.4, avgPrice: 201, note: '已核原号' }));
        await rig.engine.reconcileLive();
        slowReads = hedgeReads = 0;
        const before = occupancy(), disk = snapshot(rig);
        const funnel = rig.engine.view({ touch: false }).funnel;
        assert.ok(before.length > 0);
        let observedDuringCommit: ReturnType<typeof occupancy> = [];
        rig.store.writeLiveTransaction = work => { transactions++; originalWrite(work); };
        rig.store.setState = (key, value, at) => {
          originalSet(key, value, at);
          if (key === MAKER_LIVE_STATE_KEY && failCommit) {
            observedDuringCommit = occupancy();
            throw new Error('offline SQLITE_BUSY');
          }
        };
        failCommit = true;
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), /SQLITE_BUSY/);
        failCommit = false;
        assert.deepEqual([transactions, slowReads, hedgeReads], [1, 1, 1]);
        assert.deepEqual(occupancy(), before, '原号和持仓占用不能提前解除');
        assert.deepEqual(observedDuringCommit, before, '提交成功前不允许对外发布解除');
        assert.deepEqual(snapshot(rig), disk);
        assert.deepEqual(rig.engine.view({ touch: false }).funnel, funnel);
        assert.ok(rig.engine.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
        slowQty = 1;
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        assert.deepEqual(occupancy(), before);
        slowQty = 0;
        transactions = 0;
        await rig.engine.clearLiveAttention(pairKey);
        assert.deepEqual([transactions, slowReads, hedgeReads], [1, 3, 3]);
        assert.deepEqual(occupancy(), []);
        if (owner === '普通快腿') {
          assert.equal(rig.engine.view({ touch: false }).funnel.filledNormal, funnel.filledNormal + 1);
          assert.equal(rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]?.status, 'filled');
        }
      } finally { failCommit = false; rig.cleanup(); }
    });
  }

  for (const source of ['发单', '查单'] as const) {
    test(`快腿终态补存：${source}全量已核实但事务失败，恢复后订单与持仓一次归档`, async () => {
      const rig = createLiveTestRig();
      const fault = interruptWrites(rig, state => state.positions[0]?.qty === 1);
      const sent: number[] = [], queried: number[] = [];
      try {
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order.clientId);
          return source === '发单' ? { kind: 'done', filledQty: 1, avgPrice: 201, note: '全成' } : { kind: 'unknown', reason: '超时' };
        });
        rig.setHedgeResolveImpl(async (_, order) => {
          queried.push(order.clientId);
          return { kind: 'done', filledQty: 1, avgPrice: 201, note: '原号全成' };
        });
        await open(rig);
        assert.ok(fault.count >= 2);
        const orderRow = () => rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]!;
        assert.equal(snapshot(rig).orders[0]?.inFlightHedge?.clientId, sent[0]);
        assert.equal(orderRow().hedgeAt, null);
        assert.ok(rig.engine.liveOccupancy().some(row => row.pairKey === pairKey && row.reason !== 'open_position'));
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'hedge_write_pending' });
        fault.restored = true;
        await rig.engine.reconcileLive();
        await rig.engine.reconcileLive();
        assert.deepEqual([orderRow().status, orderRow().qty, orderRow().hedgePrice], ['filled', 1, 201]);
        assert.ok(orderRow().doneAt && orderRow().hedgeAt);
        assert.deepEqual([snapshot(rig).orders.length, snapshot(rig).positions[0]?.qty, snapshot(rig).positions[0]?.hedgedQty], [0, 1, 1]);
        assert.deepEqual([sent.length, ...queried], source === '发单' ? [1] : [1, sent[0]]);
        assert.equal(rig.engine.view({ touch: false }).funnel.filledNormal, 1);
        assert.equal(rig.engine.liveOccupancy().every(row => row.reason === 'open_position'), true);
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  for (const action of ['原地补写', '配置事务回滚', '停机事务回滚', '补写后新单重连'] as const) {
    test(`快腿终态补存：被动平仓已确认，${action}后订单、成交与清仓一起提交`, async () => {
      const rig = createLiveTestRig();
      let armed = false;
      const fault = interruptWrites(rig, state => armed && state.positions.length === 0);
      try {
        await open(rig);
        const close = await quoteClose(rig);
        armed = true;
        await rig.engine.onHlUserFill(parseHlUserFillItem({
          tid: 92115, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
          sz: String(close.order.qty), side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
        }, rig.now())!);
        await rig.engine.waitLiveIdle();
        assert.ok(fault.count >= 2);
        const trades = () => rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10);
        const day = () => rig.engine.view({ touch: false }).dailyLoss;
        assert.deepEqual([day().complete, day().netUsd], [false, null]);
        assert.equal(trades().length, 0);
        assert.equal(snapshot(rig).positions[0]?.qty, 1);
        assert.ok(rig.engine.liveOccupancy().some(o => o.pairKey === pairKey));
        fault.restored = true;
        if (action === '配置事务回滚' || action === '停机事务回滚') {
          const before = rig.engine.liveOccupancy(), disk = snapshot(rig);
          let during: typeof before = [];
          const command = Object.assign((write: () => void) => rig.store.writeLiveTransaction(() => {
            write();
            during = rig.engine.liveOccupancy();
            throw new Error('outer rollback');
          }), { requestId: 'dex-offline-rollback' });
          assert.throws(() => action === '配置事务回滚'
            ? rig.engine.updateConfig({ on: true }, command)
            : rig.engine.stop({ emergency: true }, command), /outer rollback/);
          assert.deepEqual(during, before, '最外层提交前保留占用');
          assert.deepEqual(rig.engine.liveOccupancy(), before);
          assert.deepEqual(snapshot(rig), disk);
          assert.equal(trades().length, 0);
          assert.deepEqual([day().complete, day().netUsd], [false, null]);
        }
        await rig.engine.reconcileLive();
        await rig.engine.reconcileLive();
        assert.deepEqual(trades().map(t => t.qty), [1]);
        assert.equal(day().complete, true);
        assert.ok(Math.abs((day().netUsd ?? NaN) - trades()[0]!.netUsd) < 1e-9);
        assert.equal(rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10).find(o => o.role === 'close')?.status, 'filled');
        assert.deepEqual([snapshot(rig).orders.length, snapshot(rig).positions.length, rig.engine.liveOccupancy().length], [0, 0, 0]);
        assert.deepEqual(rig.hedgeIocCalls.map(c => [c.order.qty, c.order.reduceOnly]), [[1, false], [1, true]]);
        if (action === '补写后新单重连') {
          const starts: number[] = [];
          rig.setFetchFillsImpl(async req => {
            starts.push(req.startTime);
            return { fills: [], complete: true, truncated: false, pages: 1, error: null };
          });
          rig.engine.updateConfig({ on: true });
          rig.advanceClock(15_000);
          rig.books.entropy.set(1, makeBook(199.90, 200.10, rig.now()));
          rig.books.lighter.set(101, makeBook(200.20, 200.30, rig.now()));
          rig.engine.onBinanceTick('NVDAUSDT', {
            bid: 200.15, ask: 200.25, bidQty: 40, askQty: 10, at: rig.now(), src: rig.now() - 5,
          }, rig.now());
          await rig.engine.waitLiveIdle();
          assert.ok(rig.placedAloCalls.length >= 3, '补写清仓后产生新单');
          await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 90_000 });
          assert.deepEqual(starts, [rig.now() - 95_000], '清仓同步返回后新单仍须补查断线窗口');
        }
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  test('快腿终态补存：写入受阻期间的重连请求合并为最早断线窗口，事务恢复后自动回放', async () => {
    const rig = createLiveTestRig();
    const fault = interruptWrites(rig, state => state.positions[0]?.qty === 1);
    try {
      await open(rig);
      const starts: number[] = [];
      rig.setFetchFillsImpl(async req => {
        starts.push(req.startTime);
        return { fills: [], complete: true, truncated: false, pages: 1, error: null };
      });
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 100_000 });
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: rig.now() - 5_000 });
      assert.deepEqual(starts, []);
      fault.restored = true;
      rig.engine.updateConfig({ on: true });
      await rig.engine.waitLiveIdle();
      assert.deepEqual(starts, [rig.now() - 105_000]);
      assert.equal(rig.hedgeIocCalls.length, 1);
    } finally { fault.restored = true; rig.cleanup(); }
  });

  for (const failure of ['拒绝', '截断', '不完整', '部分错误'] as const) {
    test(`断线成交窗口：仅余持仓时首次${failure}，重启仍从旧断点补读，完整才清除`, async () => {
      const rig = createLiveTestRig();
      try {
        await open(rig);
        const since = rig.now() - 100_000, starts: number[] = [];
        const recordedSince = () => rig.store.state<{ reconnectSince?: number }>(MAKER_LIVE_STATE_KEY)?.reconnectSince;
        rig.setFetchFillsImpl(async req => {
          starts.push(req.startTime);
          if (starts.length === 1) {
            if (failure === '拒绝') throw new Error('断线');
            return { fills: [], complete: failure !== '不完整', truncated: failure === '截断',
              error: failure === '部分错误' ? '盘口不可用' : null, pages: 1 };
          }
          return { fills: [], complete: true, truncated: false, error: null, pages: 1 };
        });
        await rig.engine.onHlPrivateReconnected({ disconnectedSince: since });
        await rig.engine.waitLiveIdle();
        assert.deepEqual(starts, [since - 5_000], '失败不能触发微任务循环');
        assert.equal(recordedSince(), since);
        rig.engine.close();
        const reboot = rig.buildEngine();
        try {
          await reboot.reconcileLive();
          assert.equal(recordedSince(), undefined);
          await reboot.reconcileLive();
          assert.deepEqual(starts, [since - 5_000, since - 5_000, rig.now() - 65_000]);
          assert.equal(rig.hedgeIocCalls.length, 1);
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  for (const path of ['夹在两笔间', '先到', '查无', '已有少量', '首次写失败', '聚合在先', '早于开仓'] as const) {
    test(`首仓回补交接：ADL ${path}，不能按未减仓整单对冲`, async () => {
      let shards: Record<number, number> = { 101: 0, 102: 0 };
      const rig = createLiveTestRig({ hedgeAccountIndices: () => [101, 102], readHedgeShardPositions: async () => shards });
      try {
        const prior = path === '已有少量' ? 0.1 : 0;
        await open(rig, prior ? [prior] : []);
        const placed = rig.placedAloCalls[0]!, t = rig.now();
        rig.advanceClock(100);
        const entry = (n: number, sz: number) => parseHlUserFillItem({
          tid: 95850 + n, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(placed.order.limit),
          sz: String(sz), side: 'B', time: t + n,
        }, rig.now())!;
        const event = { ...adlFill(rig, 0.2), tid: 95890, time: t + (path === '早于开仓' ? -50 : 20) };
        const start = entry(10, 0.5), end = entry(30, 0.5 - prior);
        const fills = path === '先到' ? [event, end, start] : [start, event, end];
        rig.setFetchFillsImpl(async () => ({ fills, complete: true, truncated: false, pages: 1, error: null }));
        const confirmed = async (): Promise<OrderStatusInspect> => ({
          kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: 1, origQty: 1,
          oid: 50001, placeChainAt: t, statusChainAt: t + 30, note: '同号全成',
        });
        rig.setQueryStatusImpl(confirmed);
        const fault = interruptWrites(rig, s => path === '首次写失败' && s.adlIncidents.length > 0);
        if (path === '查无') {
          rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '撤后查无' }));
          rig.binanceQuotes.set('NVDAUSDT', {
            bid: 198.5, ask: 198.6, bidQty: 5, askQty: 90, at: rig.now(), src: rig.now() - 2,
          });
          rig.engine.tick();
        } else if (path === '聚合在先') {
          const order = parseHlOrderUpdateItem({
            status: 'open', statusTimestamp: rig.now(),
            order: { oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', side: 'B', limitPx: String(placed.order.limit), origSz: '1', sz: '0.5' },
          }, rig.now())!;
          const delayed = pauseRequest();
          rig.setFetchFillsImpl(async () => {
            await delayed.wait();
            return { fills, complete: true, truncated: false, pages: 1, error: null };
          });
          const reading = rig.engine.reconcileLive({ openOrders: [{ ...order, tif: 'Alo', timestamp: rig.now() }] });
          await delayed.waiting;
          try {
            rig.engine.tick();
            await rig.engine.onHlOrderUpdate(order);
            assert.deepEqual(rig.hedgeIocCalls, [], '读取期间定时器和私有流不能抢发');
          } finally { delayed.release(); }
          await reading;
        } else await rig.engine.onHlPrivateReconnected({ disconnectedSince: t });
        await rig.engine.waitLiveIdle();
        const sent = () => rig.hedgeIocCalls.map(c => c.order.qty);
        if (path === '早于开仓') {
          assert.deepEqual(sent(), [1]);
          assert.equal(snapshot(rig).adlIncidents.length, 0);
          return;
        }
        if (path === '首次写失败') {
          assert.ok(fault.count >= 1);
          assert.deepEqual(sent(), []);
          fault.restored = true;
        }
        rig.setQueryStatusImpl(confirmed);
        await rig.engine.reconcileLive();
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent(), prior ? [prior] : []);
        const saved = snapshot(rig), o = saved.orders[0]!;
        assert.deepEqual([o.cumFilledQty, o.hedgedQty, o.slowTerminal], [1, prior, true]);
        assert.deepEqual(saved.adlIncidents.map(i => [i.status, i.reducedQty, i.attempts]), [['manual_review', 0, 0]]);
        assert.equal(saved.positions[0]?.qty ?? 0, prior);
        assert.ok(saved.attentionByPair[pairKey]);
        rig.engine.close();
        const reboot = rig.buildEngine();
        try {
          await reboot.reconcileLive();
          assert.deepEqual(sent(), prior ? [prior] : []);
          assert.equal(snapshot(rig).adlIncidents.length, 1);
          rig.setReadSlowPosImpl(async () => ({ qty: 0.8, at: rig.now() }));
          await assert.rejects(reboot.clearLiveAttention(pairKey), { code: 'unhedged_position' });
          rig.setReadSlowPosImpl(async () => ({ qty: 0, at: rig.now() }));
          shards = { 101: 1, 102: -1 };
          await assert.rejects(reboot.clearLiveAttention(pairKey), /分片/);
          shards = { 101: 0, 102: 0 };
          await reboot.clearLiveAttention(pairKey);
          assert.deepEqual(snapshot(rig).orders, []);
          const archived = rig.store.makerOrdersRecent(0, rig.now(), pairKey, 10)[0]!;
          assert.deepEqual([archived.filledQty, archived.hedgedQty], [1, prior]);
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  for (const path of ['同号回放', '历史无该号', '截断后重启', '失败后重启', '同刻', '旧新混合', '查无回补'] as const) {
    test(`实时首仓源时：${path}，取样后实时到达的旧 ADL 不归入本单`, async () => {
      const rig = createLiveTestRig({ hedgeAccountIndices: () => [101] }), gate = pauseRequest();
      let reboot: Rig['engine'] | undefined;
      try {
        const { fill, update, sent, status } = await twoUnitOrder(rig);
        rig.advanceClock(100);
        const a = fill(96881, 100, 0.5);
        const event = { ...adlFill(rig, 0.2), tid: 96882, time: a.time - (path === '同刻' ? 0 : 50) };
        const overlap = { ...event, tid: 96883, time: a.time + 20 };
        const recovery = path.endsWith('重启');
        rig.setQueryStatusImpl(async () => status(0.5));
        rig.setFetchFillsImpl(async () => {
          await gate.wait();
          if (path === '失败后重启') throw new Error('离线读取故障');
          return { fills: path === '历史无该号' ? [a] : [event, a], complete: !recovery, truncated: recovery, pages: 1, error: null };
        });
        if (path === '查无回补') {
          rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '撤后查无' }));
          rig.binanceQuotes.set('NVDAUSDT', {
            bid: 198.5, ask: 198.6, bidQty: 5, askQty: 90, at: rig.now(), src: rig.now() - 2,
          });
          rig.engine.tick();
        }
        const pending = path === '查无回补' ? rig.engine.waitLiveIdle()
          : rig.engine.reconcileLive({ openOrders: [{ ...update(0.5), tif: 'Alo', timestamp: rig.now() }] });
        await gate.waiting;
        rig.advanceClock(100);
        await rig.engine.onHlUserFill(event);
        await rig.engine.onHlAdlFill(event);
        if (path === '旧新混合') await rig.engine.onHlAdlFill(overlap);
        const during = snapshot(rig);
        gate.release();
        await pending;
        await rig.engine.waitLiveIdle();
        if (recovery) {
          assert.deepEqual(sent(), []);
          assert.deepEqual(snapshot(rig).orders[0]?.pendingOpeningAdls?.map(a => a.tid), [event.tid]);
          await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'order_still_active' });
          rig.engine.close();
          rig.setFetchFillsImpl(async () => ({ fills: [a], complete: true, truncated: false, pages: 1, error: null }));
          reboot = rig.buildEngine();
          await reboot.reconcileLive();
          await reboot.waitLiveIdle();
        }
        const after = snapshot(rig), conflict = path === '同刻' || path === '旧新混合';
        assert.deepEqual(sent(), conflict ? [] : [0.5]);
        assert.deepEqual(after.adlIncidents.map(i => [i.status, i.adlQty]), conflict ? [['manual_review', 0.2]] : []);
        assert.equal(after.orders[0]?.pendingOpeningAdls, undefined);
        assert.deepEqual(during.orders[0]?.pendingOpeningAdls?.map(a => a.tid),
          path === '旧新混合' ? [event.tid, overlap.tid] : [event.tid]);
        assert.equal(during.adlIncidents.length, 0);
      } finally { gate.release(); reboot?.close(); rig.cleanup(); }
    });
  }

  for (const path of [
    '逐笔无回放', '逐笔重复回放', '聚合无回放', '聚合旧事件',
    '聚合旧事件截断', '聚合旧事件实时重复', '逐笔重复回放截断', '聚合实时重复截断',
  ] as const) {
    test(`取窗交叉核验：先发快腿在等待中建仓，${path}按源时归属`, async () => {
      const rig = createLiveTestRig({ hedgeAccountIndices: () => [101] }), gate = pauseRequest(), hedge = pauseRequest();
      const issued: number[] = [];
      try {
        const { fill, update, status } = await twoUnitOrder(rig);
        const old = path.includes('旧事件'), truncated = path.endsWith('截断');
        let fetched = 0;
        const a = fill(96911, 100, 0.5), event = { ...adlFill(rig, 0.2), tid: 96912, time: a.time + (old ? -50 : 20) };
        const b = { ...fill(96913, 120, 0.5), time: a.time + 30 };
        rig.setQueryStatusImpl(async () => status(old ? 1 : 0.5));
        rig.setHedgePlaceImpl(async (_, ord) => {
          issued.push(ord.qty);
          await hedge.wait();
          return { kind: 'done', filledQty: ord.qty, avgPrice: 200, note: '原号实成' };
        });
        rig.setFetchFillsImpl(async () => {
          await gate.wait();
          if (truncated && ++fetched === 1) return { fills: [event, a], complete: false, truncated: true, pages: 1, error: null };
          return { fills: old ? [event, a, b] : path === '逐笔重复回放' ? [a, event] : [a],
            complete: true, truncated: false, pages: 1, error: null };
        });
        const placing = path.startsWith('聚合') ? rig.engine.onHlOrderUpdate(update(0.5)) : rig.engine.onHlUserFill(a);
        await hedge.waiting;
        const reading = rig.engine.reconcileLive();
        await gate.waiting;
        rig.advanceClock(100);
        await rig.engine.onHlAdlFill(event);
        hedge.release();
        await placing;
        assert.equal(snapshot(rig).positions[0]?.qty, 0.5);
        if (path.includes('实时重复')) await rig.engine.onHlUserFill(event);
        gate.release();
        await reading;
        await rig.engine.waitLiveIdle();
        if (truncated) {
          const during = snapshot(rig);
          assert.deepEqual(during.orders[0]?.pendingOpeningAdls?.map(e => e.tid), [event.tid]);
          assert.deepEqual(during.adlIncidents, []);
          assert.deepEqual(issued, [0.5]);
        }
        await rig.engine.reconcileLive();
        const s = snapshot(rig);
        if (old) {
          assert.deepEqual(issued, [0.5, 0.5]);
          assert.deepEqual(s.adlIncidents, []);
          assert.equal(s.positions[0]?.qty, 1);
          return;
        }
        assert.deepEqual(s.adlIncidents.map(i => [i.status, i.adlQty, i.remainingQty]), [['manual_review', 0.2, 0.2]]);
        assert.deepEqual(issued, [0.5]);
        assert.ok(s.attentionByPair[pairKey]);
        assert.equal(s.orders[0]?.pendingOpeningAdls, undefined);
      } finally { gate.release(); hedge.release(); rig.cleanup(); }
    });
  }

  for (const path of ['原号终态', '连续查无'] as const) {
    test(`取窗交叉核验：无成交的开仓原号按${path}核清，不能被旧仓事件永久卡住`, async () => {
      const rig = createLiveTestRig({ absentClearExpiryMs: 5_000 }), gate = pauseRequest();
      try {
        const { sent, status } = await twoUnitOrder(rig);
        let complete = false, terminal = false;
        rig.setQueryStatusImpl(async () => terminal ? status(0, false) : { kind: 'absent', reason: '查无' });
        rig.setFetchFillsImpl(async () => {
          await gate.wait();
          return { fills: [], complete, truncated: !complete, pages: 1, error: null };
        });
        rig.advanceClock(100);
        rig.binanceQuotes.set('NVDAUSDT', {
          bid: 198.5, ask: 198.6, bidQty: 5, askQty: 90, at: rig.now(), src: rig.now() - 2,
        });
        rig.engine.tick();
        await gate.waiting;
        await rig.engine.onHlAdlFill(adlFill(rig, 0.2));
        gate.release();
        await rig.engine.waitLiveIdle();
        assert.equal(snapshot(rig).orders[0]?.pendingOpeningAdls?.length, 1);
        assert.deepEqual(sent(), []);
        rig.advanceClock(6_000);
        await rig.engine.reconcileLive();
        assert.equal(snapshot(rig).orders.length, 1, '截断不能解除');
        complete = true;
        terminal = path === '原号终态';
        rig.setReadSlowPosImpl(async () => ({ qty: 0.1, at: rig.now() }));
        rig.advanceClock(2_000);
        await rig.engine.reconcileLive();
        if (!terminal) {
          assert.equal(snapshot(rig).orders.length, 1, '现读有差异不能解除');
          rig.setReadSlowPosImpl(async () => ({ qty: 0, at: rig.now() }));
          rig.advanceClock(2_000);
          await rig.engine.reconcileLive();
        }
        assert.deepEqual(snapshot(rig).orders.map(o => o.oid), []);
        assert.deepEqual(sent(), []);
      } finally { gate.release(); rig.cleanup(); }
    });
  }

  for (const included of [false, true]) {
    test(`首仓回补交接：等待读取时实时收到 ADL，回包${included ? '重复该事件' : '不含该事件'}仍须交接一次`, async () => {
      const rig = createLiveTestRig({ hedgeAccountIndices: () => [101] }), gate = pauseRequest();
      try {
        const { fill, update, sent } = await twoUnitOrder(rig);
        const a = fill(96811, 100, 0.5), event = { ...adlFill(rig, 0.2), tid: 96812 };
        rig.setFetchFillsImpl(async () => {
          await gate.wait();
          return { fills: included ? [a, event] : [a], complete: true, truncated: false, pages: 1, error: null };
        });
        const reading = rig.engine.reconcileLive({ openOrders: [{ ...update(0.5), tif: 'Alo', timestamp: rig.now() }] });
        await gate.waiting;
        rig.advanceClock(100);
        await rig.engine.onHlUserFill(event);
        gate.release();
        await reading;
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent(), []);
        const s = snapshot(rig);
        assert.deepEqual(s.adlIncidents.map(i => [i.status, i.adlQty, i.remainingQty]), [['manual_review', 0.2, 0.2]]);
        assert.deepEqual([s.orders[0]?.cumFilledQty, s.orders[0]?.hedgedQty], [0.5, 0]);
        assert.ok(s.attentionByPair[pairKey]);
      } finally { gate.release(); rig.cleanup(); }
    });
  }

  for (const truncated of [false, true]) {
    test(`首仓回补交接：${truncated ? '截断' : '完整'}窗口中另一笔等量 0.1 不能让 0.2 被动减仓截短`, async () => {
      const rig = createLiveTestRig({ hedgeAccountIndices: () => [101] });
      try {
        await open(rig, [0.1]);
        const placed = rig.placedAloCalls[0]!, t = rig.now();
        rig.advanceClock(100);
        const event = { ...adlFill(rig, 0.2), tid: 96130, time: t + 20 };
        const extra = parseHlUserFillItem({
          tid: 96129, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(placed.order.limit),
          sz: '0.1', side: 'B', time: t + 10,
        }, rig.now())!;
        rig.setQueryStatusImpl(async () => ({
          kind: 'order', status: 'canceled', working: false, terminalCanceled: true, filledQty: 0.2, origQty: 1,
          oid: 50001, placeChainAt: t, statusChainAt: t + 30, note: '撤余',
        }));
        rig.setFetchFillsImpl(async () => ({
          fills: [event, extra, extra], complete: !truncated, truncated, pages: 1, error: null,
        }));
        await rig.engine.onHlPrivateReconnected({ disconnectedSince: t });
        await rig.engine.waitLiveIdle();
        const state = snapshot(rig);
        assert.deepEqual(state.adlIncidents.map(i => [i.status, i.adlQty, i.remainingQty, i.attempts]),
          [['manual_review', 0.2, 0.2, 0]]);
        assert.equal(state.orders[0]?.cumFilledQty, 0.2);
        assert.deepEqual(rig.hedgeIocCalls.map(c => c.order.qty), [0.1]);
      } finally { rig.cleanup(); }
    });
  }

  test('旧平仓交接：原号仅确认 0.2 时不得按快照 0.4 扣仓，后续证实增量只交接一次', async () => {
    const rig = createLiveTestRig();
    try {
      await open(rig);
      const close = await quoteClose(rig);
      const first = parseHlUserFillItem({
        tid: 97121, oid: 50002, cloid: close.cloid, coin: 'io:NVDA', px: String(close.order.limit),
        sz: '0.2', side: 'A', time: rig.now(), dir: 'Close Long', startPosition: '1',
      }, rig.now())!;
      await rig.engine.onHlUserFill(first);
      await rig.engine.waitLiveIdle();
      rig.engine.close();
      const seeded = snapshot(rig), o = seeded.orders[0]!;
      assert.deepEqual([o.cumFilledQty, o.hedgedQty, seeded.positions[0]?.qty], [0.2, 0.2, 0.8]);
      delete o.tidFilledQty;
      delete o.tidQuoteSum;
      o.cumFilledQty = 0.4;
      seeded.attentionByPair[pairKey] = 'ADL 待核';
      seeded.adlIncidents.push(Object.assign({ status: 'manual_review', attempts: 0, reducedQty: 0 }, {
        id: 'adl-previous', pairKey, slowVenue: 'entropy', hedgeVenue: 'lighter', symbol: 'NVDA', tid: 97122,
        adlQty: 0.2, remainingQty: 0.2, tier: 1, note: 'ADL 待核', at: rig.now(),
      }));
      rig.store.setState(MAKER_LIVE_STATE_KEY, seeded, rig.now());
      let qty = 0.2;
      rig.setQueryStatusImpl(async () => ({
        kind: 'order', status: 'canceled', working: false, terminalCanceled: true,
        filledQty: qty, origQty: 1, oid: 50002, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '撤余',
      }));
      rig.setFetchFillsImpl(async () => ({
        fills: qty === 0.2 ? [first] : [first, { ...first, tid: 97123 }], complete: true, truncated: false, pages: 1, error: null,
      }));
      const reboot = rig.buildEngine();
      try {
        await reboot.reconcileLive();
        const conflict = snapshot(rig);
        assert.deepEqual([conflict.positions[0]?.qty, conflict.orders[0]?.manualSlowClosedQty ?? 0], [0.8, 0]);
        assert.ok(conflict.orders[0]?.fillCheckPending);
        qty = 0.4;
        rig.advanceClock(2000);
        await reboot.reconcileLive();
        await reboot.reconcileLive();
        const checked = snapshot(rig);
        assert.deepEqual([checked.positions[0]?.qty, checked.orders[0]?.manualSlowClosedQty], [0.6, 0.2]);
        assert.deepEqual(rig.hedgeIocCalls.map(c => c.order.qty), [1, 0.2]);
      } finally { reboot.close(); }
    } finally { rig.cleanup(); }
  });

  for (const reverse of [true, false]) {
    test(`断线 ADL 归属：同一原号较早的开仓成交迟到，回放${reverse ? '先见 ADL' : '先见成交'}仍计入本仓`, async () => {
      const rig = createLiveTestRig();
      try {
        await open(rig, []);
        const placed = rig.placedAloCalls[0]!, t = rig.now();
        rig.advanceClock(50);
        const entry = (n: number) => parseHlUserFillItem({
          tid: 95800 + n, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(placed.order.limit),
          sz: '0.5', side: 'B', time: t + n,
        }, rig.now())!;
        await rig.engine.onHlUserFill(entry(30));
        await rig.engine.waitLiveIdle();
        assert.equal(snapshot(rig).positions[0]?.qty, 0.5);
        const earlier = entry(10), event = { ...adlFill(rig, 0.2), time: t + 20 };
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        rig.setQueryStatusImpl(async () => ({
          kind: 'order', status: 'filled', working: false, terminalCanceled: false, filledQty: 1, origQty: 1,
          oid: 50001, placeChainAt: t, statusChainAt: t + 30, note: '已核清',
        }));
        rig.setFetchFillsImpl(async () => ({
          fills: reverse ? [event, earlier] : [earlier, event], complete: true, truncated: false, pages: 1, error: null,
        }));
        await rig.engine.onHlPrivateReconnected({ disconnectedSince: t });
        await rig.engine.waitLiveIdle();
        assert.equal(snapshot(rig).adlIncidents.length, 1);
        assert.equal(snapshot(rig).positions[0]?.qty, 0.8);
      } finally { rig.cleanup(); }
    });
  }

  for (const kind of ['旧仓', '原号缺证', '正常迟到'] as const) {
    test(`断线 ADL 归属：${kind}，重启后按开仓慢腿成交时刻与原号归属核实`, async () => {
      const rig = createLiveTestRig();
      try {
        const start = rig.now();
        await open(rig);
        const event = { ...adlFill(rig, 0.4), time: kind === '旧仓' ? start - 90_000 : start + 20 };
        rig.advanceClock(500);
        rig.engine.close();
        const live = rig.store.state<{ entryEvidence?: unknown; positions: {openedAt: number}[] }>(MAKER_LIVE_STATE_KEY)!;
        if (kind === '原号缺证') delete live.entryEvidence;
        live.positions[0]!.openedAt = start + 300;
        rig.store.setState(MAKER_LIVE_STATE_KEY, live, rig.now());
        const reboot = rig.buildEngine();
        try {
          let calls = 0;
          rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
          rig.setFetchFillsImpl(async req => {
            if (++calls === 1) throw new Error('断线');
            return { fills: req.startTime <= event.time ? [event] : [], complete: true, truncated: false, error: null, pages: 1 };
          });
          await reboot.onHlPrivateReconnected({ disconnectedSince: start - 100_000 });
          await reboot.reconcileLive();
          await reboot.reconcileLive();
          await reboot.waitLiveIdle();
          assert.equal(snapshot(rig).positions[0]?.qty, kind === '正常迟到' ? 0.6 : 1);
          if (kind === '原号缺证') assert.equal(snapshot(rig).adlIncidents[0]?.status, 'manual_review');
          if (kind === '旧仓') assert.equal(snapshot(rig).adlIncidents.length, 0);
          if (kind !== '正常迟到') assert.equal(rig.hedgeIocCalls.length, 1);
          else assert.equal(snapshot(rig).adlIncidents.length, 1);
        } finally { reboot.close(); }
      } finally { rig.cleanup(); }
    });
  }

  test('断线成交窗口：超过常规 65 秒的被动减仓，在截断、完整两次读取中只处理一次', async () => {
    const rig = createLiveTestRig();
    try {
      await open(rig);
      const since = rig.now(), event = adlFill(rig, 0.4);
      rig.advanceClock(100_000);
      const starts: number[] = [];
      rig.setFetchFillsImpl(async req => {
        starts.push(req.startTime);
        const complete = starts.length > 1;
        return { fills: req.startTime <= event.time ? [event] : [], complete, truncated: !complete, error: null, pages: 1 };
      });
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: since });
      await rig.engine.reconcileLive();
      await rig.engine.waitLiveIdle();
      assert.deepEqual(starts, [since - 5_000, since - 5_000]);
      assert.equal(snapshot(rig).adlIncidents.length, 1);
      assert.equal(snapshot(rig).positions[0]?.qty, 0.6);
    } finally { rig.cleanup(); }
  });

  test('断线成交窗口：在途新断点比首次更早，完整回包不能清掉第二次请求', async () => {
    const rig = createLiveTestRig(), paused = pauseRequest();
    try {
      await open(rig);
      const starts: number[] = [], t = rig.now();
      rig.setFetchFillsImpl(async req => {
        starts.push(req.startTime);
        if (starts.length === 1) await paused.wait();
        return { fills: [], complete: true, truncated: false, error: null, pages: 1 };
      });
      const a = rig.engine.onHlPrivateReconnected({ disconnectedSince: t - 110_000 });
      await paused.waiting;
      const b = rig.engine.onHlPrivateReconnected({ disconnectedSince: t - 180_000 });
      assert.equal(rig.store.state<{ reconnectSince?: number }>(MAKER_LIVE_STATE_KEY)?.reconnectSince, t - 180_000);
      paused.release();
      await Promise.all([a, b]);
      await rig.engine.waitLiveIdle();
      assert.deepEqual(starts, [t - 115_000, t - 185_000]);
      assert.equal(rig.store.state<{ reconnectSince?: number }>(MAKER_LIVE_STATE_KEY)?.reconnectSince, undefined);
    } finally { paused.release(); rig.cleanup(); }
  });

  test('断线成交窗口：自动重试有间隔和上限，仍未完成时告警，显式复核成功后恢复', async () => {
    const rig = createLiveTestRig();
    try {
      await open(rig);
      const since = rig.now() - 100_000, starts: number[] = [];
      let ok = false;
      rig.setFetchFillsImpl(async req => {
        starts.push(req.startTime);
        return { fills: [], complete: ok, truncated: !ok, error: null, pages: 1 };
      });
      await rig.engine.onHlPrivateReconnected({ disconnectedSince: since });
      const tick = async (ms: number) => {
        rig.advanceClock(ms);
        rig.engine.tick();
        await rig.engine.waitLiveIdle();
      };
      await tick(500);
      assert.equal(starts.length, 1);
      for (let i = 0; i < 5; i++) await tick(30_000);
      assert.deepEqual(starts, Array(4).fill(since - 5_000));
      assert.ok(rig.engine.liveAlerts().some(a => a.key === 'maker-reconnect-incomplete'));
      ok = true;
      await rig.engine.reconcileLive();
      assert.equal(starts.length, 5);
      assert.equal(starts[4], since - 5_000);
      assert.ok(!rig.engine.liveAlerts().some(a => a.key === 'maker-reconnect-incomplete'));
    } finally { rig.cleanup(); }
  });

  for (const source of ['发单', '原号查询'] as const) {
    test(`快腿第四次部分成交补写：${source}回报到限时残余 0.6 必须保留关注且不发第五笔`, async () => {
      const rig = createLiveTestRig();
      const fault = interruptWrites(rig, state => state.positions[0]?.qty === 0.4);
      const sent: number[] = [];
      const result = (order: VenueOrder): OrderOutcome => ({
        kind: 'done', note: '原号已核清', avgPrice: 201, filledQty: sent.length < 4 ? 0 : sent.length === 4 ? 0.4 : order.qty,
      });
      try {
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order.clientId);
          return source === '发单' ? result(order) : { kind: 'unknown', reason: '未回报' };
        });
        rig.setHedgeResolveImpl(async (_, order) => result(order));
        await open(rig);
        assert.ok(fault.count >= 2);
        fault.restored = true;
        await rig.engine.reconcileLive();
        await rig.engine.reconcileLive();
        const state = snapshot(rig);
        assert.deepEqual([sent.length, state.orders[0]?.hedgeRetries, state.orders[0]?.inFlightHedge], [4, 4, null]);
        assert.match(state.attentionByPair[pairKey] ?? '', /残余 0\.6/);
        assert.equal(state.positions[0]?.attentionReason, state.attentionByPair[pairKey]);
        assert.ok(rig.engine.liveAlerts().some(a => /残余 0\.6/.test(a.text)));
        assert.ok(rig.engine.liveOccupancy().some(o => o.pairKey === pairKey));
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  test('快腿第四次部分成交补写：第三次后重启仍核第四个原号，未核清不增次数，核清后到限保留人工关注', async () => {
    const rig = createLiveTestRig();
    const ids: number[] = [];
    let recovered = false;
    try {
      rig.setHedgePlaceImpl(async (_, order) => {
        ids.push(order.clientId);
        return ids.length < 4 ? { kind: 'done', filledQty: 0, avgPrice: 201, note: '原号已核清' }
          : { kind: 'unknown', reason: '第四笔待核' };
      });
      rig.setHedgeResolveImpl(async (_, order) => {
        assert.equal(order.clientId, ids[3]);
        return recovered ? { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '已核同号' }
          : { kind: 'unknown', reason: '第四笔待核' };
      });
      await open(rig);
      assert.equal(snapshot(rig).orders[0]?.hedgeRetries, 3);
      rig.engine.close();
      const reboot = rig.buildEngine();
      try {
        await reboot.reconcileLive();
        assert.equal(snapshot(rig).orders[0]?.hedgeRetries, 3);
        assert.equal(snapshot(rig).orders[0]?.inFlightHedge?.clientId, ids[3]);
        recovered = true;
        await reboot.reconcileLive();
        await reboot.reconcileLive();
        await reboot.waitLiveIdle();
        assert.equal(snapshot(rig).orders[0]?.hedgeRetries, 4);
        assert.match(snapshot(rig).attentionByPair[pairKey] ?? '', /残余 0\.6/);
        assert.equal(ids.length, 4);
      } finally { reboot.close(); }
    } finally { rig.cleanup(); }
  });

  for (const sequence of [['unknown'], ['absent', 'unknown'], ['unknown', 'absent']] as const) {
    test('#298 临时查询结果 ' + sequence.join('/') + ' 之后同号终态只补差额', async () => {
      const rig = createLiveTestRig();
      const sent: number[] = [];
      let n = 0;
      try {
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order.qty);
          return sent.length === 1 ? { kind: 'unknown', reason: '未回报' }
            : { kind: 'done', filledQty: order.qty, avgPrice: 201, note: '补差额' };
        });
        rig.setHedgeResolveImpl(async () => {
          const kind = sequence[n++];
          return kind ? { kind, reason: '临时未核实' } : { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '稍后确认' };
        });
        await open(rig);
        for (let i = 0; i < sequence.length; i++) await rig.engine.reconcileLive();
        assert.deepEqual(sent, [1, 0.6]);
      } finally { rig.cleanup(); }
    });
  }

  for (const multi of [true, false]) test('#298 查无次数有界，人工仅按原号核查，拒绝' + (multi ? '跨片相抵' : '单号外仓'), async () => {
    const queried: number[] = [];
    let queries = 0, sends = 0, done = false;
    const rig = createLiveTestRig({
      hedgeAccountIndices: () => multi ? [101, 102] : [101], readHedgeShardPositions: async () => ({ 101: -0.4, 102: 0.4 }),
      hedgeTraders: { lighter: {
        boundAccountOf: () => 101,
        async place() { sends++; return { kind: 'unknown', reason: '超时' }; },
        async resolve(o) {
          queried.push(o.clientId);
          queries++;
          return done ? { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '晚到终态' } : { kind: 'absent', reason: '暂查无' };
        },
      } },
    });
    try {
      await open(rig);
      rig.advanceClock(ORDER_EXPIRY_MS.lighter);
      const original = snapshot(rig).orders[0]?.inFlightHedge?.clientId;
      for (let i = 0; i < 20; i++) { rig.advanceClock(2_000); await rig.engine.reconcileLive(); }
      assert.equal(queries, 16);
      assert.equal(sends, 1);
      assert.equal(snapshot(rig).orders[0]?.inFlightHedge?.clientId, original);
      done = true;
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
      assert.equal(rig.engine.positions()[0]?.qty, 0.4);
      if (!multi) {
        rig.setReadSlowPosImpl(async () => ({ qty: 1, at: rig.now() }));
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
      }
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: multi ? 'hedge_shard_unverified' : 'unhedged_position' });
      assert.deepEqual([...new Set(queried)], [original]);
      assert.equal(rig.engine.positions()[0]?.qty, 0.4);
      assert.ok(rig.engine.liveOccupancy().length);
      assert.equal(queries, 17);
      assert.equal(sends, 1);
    } finally { rig.cleanup(); }
  });

  for (const delayed of [false, true]) {
    test(`快腿三空终验：等待实仓时${delayed ? '新增同号 0.4 反证保留原号' : '原号稳定、查后零仓仍保留原号'}`, async () => {
      const initialClock = Date.UTC(2026, 5, 15, 14, 20, 0);
      const rig = createLiveTestRig({ initialClock, peekFreshHedgeAccountBaseline: () => ({ qty: 0, at: initialClock }) });
      const sent: VenueOrder[] = [], queried: number[] = [];
      let resume!: () => void, started!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const reading = new Promise<void>(resolve => { started = resolve; });
      try {
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order);
          return { kind: 'unknown', reason: '未回报' };
        });
        rig.setHedgeResolveImpl(async (_, order) => {
          queried.push(order.clientId);
          return { kind: 'absent', reason: '查无此单' };
        });
        await open(rig);
        rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
        await rig.engine.reconcileLive();
        rig.advanceClock(2_000);
        rig.setReadHedgePosImpl(async () => {
          started();
          await gate;
          return { qty: 0, at: rig.now() };
        });
        const settling = rig.engine.reconcileLive();
        await Promise.race([reading, settling.then(() => assert.fail('缺少第三次原号查单后的实仓核对'))]);
        if (delayed) sent[0]!.onUnconfirmed!(conflict);
        resume();
        await settling;
        assert.equal(sent.length, 1);
        assert.deepEqual(queried, Array(3).fill(sent[0]!.clientId));
        const pending = snapshot(rig).orders[0]?.inFlightHedge;
        assert.deepEqual([pending?.clientId, pending?.observedFilledQty], [sent[0]!.clientId, delayed ? 0.4 : undefined]);
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
        rig.setHedgeResolveImpl(async (_, ord) => ord.clientId === sent[0]!.clientId
          ? { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '确认原号' }
          : { kind: 'absent', reason: '新原号在途' });
        await rig.engine.reconcileLive();
        assert.deepEqual([sent.length, rig.engine.positions()[0]?.qty], [delayed ? 1 : 2, 0.4]);
        if (!delayed) {
          assert.equal(sent[1]?.qty, 0.6);
          assert.notEqual(sent[1]?.clientId, sent[0]?.clientId);
        }
      } finally { resume(); rig.cleanup(); }
    });
  }

  for (const source of ['发单回调', '查单回调', '发单返回'] as const) {
    test(`快腿连续写入失败：${source}留原号，原地补写成功前禁止再查`, async () => {
      const rig = createLiveTestRig();
      const fault = interruptWrites(rig, s => s.orders[0]?.inFlightHedge?.observedFilledQty === 0.4);
      const sent: number[] = [], queried: number[] = [];
      try {
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order.clientId);
          if (source === '发单回调') {
            try { order.onUnconfirmed!(conflict); } catch { /* 模拟连接器吞错后仍给出终态 */ }
            return { kind: 'done', filledQty: 1, avgPrice: 201, note: '不能越过待补写' };
          }
          return source === '发单返回' ? conflict : { kind: 'unknown', reason: '未回报' };
        });
        rig.setHedgeResolveImpl(async (_, order) => {
          queried.push(order.clientId);
          if (!fault.restored) order.onUnconfirmed!(conflict);
          return { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '已核清' };
        });
        await open(rig);
        assert.ok(fault.count >= 2);
        const priorQueries = source === '查单回调' ? 1 : 0;
        await rig.engine.reconcileLive();
        assert.deepEqual([sent.length, queried.length, rig.engine.positions().length], [1, priorQueries, 0]);
        assert.ok(rig.engine.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { status: 409, code: 'hedge_write_pending' });
        fault.restored = true;
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
        const pending = snapshot(rig).orders[0]?.inFlightHedge;
        const highest = source === '发单回调' ? 1 : 0.4;
        assert.deepEqual([pending?.clientId, pending?.observedFilledQty], [sent[0], highest]);
        await rig.engine.reconcileLive();
        if (highest === 1) {
          assert.equal(rig.engine.positions().length, 0, '已见 1 后低量 0.4 不可结清');
          assert.equal(snapshot(rig).orders[0]?.inFlightHedge?.observedFilledQty, 1);
          rig.setHedgeResolveImpl(async (_, order) => {
            queried.push(order.clientId);
            return { kind: 'done', filledQty: 1, avgPrice: 201, note: '原号全量已核清' };
          });
          await rig.engine.reconcileLive();
          return assert.deepEqual([sent.length, ...queried, rig.engine.positions()[0]?.qty], [1, sent[0], sent[0], 1]);
        }
        assert.deepEqual([sent.length, queried.length, ...new Set(queried), rig.engine.positions()[0]?.qty], [1, priorQueries + 1, sent[0], 0.4]);
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  for (const path of ['ADL 事件', 'ADL 发单前', 'ADL 发单回调', 'ADL 核单回调', 'ADL 发单返回', '强平发单回调'] as const) {
    test(`减险连续写入失败：${path}原地转人工，慢腿只扣一次并在解除前补写`, async () => {
      const rig = createLiveTestRig();
      const early = path === 'ADL 事件' || path === 'ADL 发单前';
      const unwind = path === '强平发单回调';
      const fault = interruptWrites(rig, state => {
        const adl = state.adlIncidents[0];
        if (early) return path === 'ADL 事件' ? !!adl : !!adl?.pendingHedge;
        const pending = unwind ? state.inFlightUnwinds?.[pairKey]?.pendingHedge : adl?.pendingHedge;
        return pending?.observedFilledQty === 0.4;
      });
      const sent: number[] = [];
      let resolves = 0;
      try {
        await open(rig);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        rig.setSlowIocImpl(async () => ({ kind: 'done', filledQty: 0.6, avgPrice: 200, note: '慢腿部分成交' }));
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order.clientId);
          if (path === 'ADL 核单回调') return { kind: 'unknown', reason: '待查' };
          if (path !== 'ADL 发单返回') order.onUnconfirmed!(conflict);
          return conflict;
        });
        rig.setHedgeResolveImpl(async (_, order) => {
          resolves++;
          order.onUnconfirmed!(conflict);
          return { kind: 'done', filledQty: 0.6, avgPrice: 201, note: '不应结清' };
        });
        const fill = adlFill(rig, 0.6);
        if (unwind) assert.equal((await rig.engine.closeLivePosition(pairKey, 'manual')).ok, false);
        else {
          await rig.engine.onHlUserFill(fill);
          await rig.engine.onHlUserFill(fill);
        }
        await rig.engine.waitLiveIdle();
        assert.ok(fault.count >= 2);
        assert.deepEqual([sent.length, resolves], [early ? 0 : 1, path === 'ADL 核单回调' ? 1 : 0]);
        const view = rig.engine.view({ touch: false }).liveStatus!;
        assert.ok(view.attentionPairs.includes(pairKey));
        if (!unwind) assert.equal(view.adlIncidents[0]?.status, 'manual_review');
        assert.equal(rig.engine.positions()[0]?.qty, 0.4);
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { status: 409, code: 'hedge_write_pending' });
        fault.restored = true;
        rig.setReadSlowPosImpl(async () => ({ qty: 0.4, at: rig.now() }));
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        if (!early) {
          await assert.rejects(rig.engine.clearLiveAttention(pairKey), /签名有效期/);
          rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
          rig.setHedgeResolveImpl(async () => ({ kind: 'absent', reason: '暂查无' }));
        }
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        const saved = snapshot(rig), pending = unwind ? saved.inFlightUnwinds[pairKey]?.pendingHedge : saved.adlIncidents[0]?.pendingHedge;
        assert.deepEqual([pending?.clientId, pending?.observedFilledQty], [sent[0], early ? undefined : 0.4]);
        assert.equal(unwind ? saved.inFlightUnwinds[pairKey]?.hedgeStatus : saved.adlIncidents[0]?.status, unwind ? 'unknown' : 'manual_review');
        assert.deepEqual([saved.positions[0]?.qty, saved.positions[0]?.hedgedQty], [0.4, 1]);
        if (!early) {
          rig.setHedgeResolveImpl(async (_, order) => {
            assert.equal(order.clientId, sent[0]);
            return { kind: 'done', filledQty: 0.6, avgPrice: 201, note: '已核清' };
          });
          await rig.engine.reconcileLive();
          assert.equal(snapshot(rig).positions[0]?.hedgedQty, 0.4);
        }
        rig.setReadHedgePosImpl(async () => ({ qty: -0.4, at: rig.now() }));
        await rig.engine.clearLiveAttention(pairKey);
        assert.equal(rig.engine.positions()[0]?.qty, 0.4);
        assert.equal(rig.engine.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), false);
        assert.equal(sent.length, early ? 0 : 1);
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  for (const source of ['事件', '发单前', '回执未知', '已确认部分'] as const) {
    test(`反向 ADL 连续写入失败：${source}仅扣一次快腿，原地补写后验仓交接`, async () => {
      let terminal = false;
      const rig = createLiveTestRig({ slowResolve: async () => terminal
        ? { kind: 'done', filledQty: 0, avgPrice: null, note: '原号零成交' }
        : { kind: 'absent', reason: '暂查无' } });
      const fault = interruptWrites(rig, state => {
        const adl = state.adlIncidents[0];
        if (!adl) return false;
        if (source === '事件') return true;
        if (source === '发单前') return adl.attempts > 0;
        return source === '回执未知' ? adl.status === 'manual_review' : adl.reducedQty > 0;
      });
      const sent: number[] = [];
      try {
        await open(rig);
        rig.setSlowIocImpl(async (_, order) => {
          sent.push(order.clientId);
          if (source === '回执未知') return { kind: 'unknown', reason: '回执超时' };
          return { kind: 'done', filledQty: 0.2, avgPrice: 200, note: '原号真实成交 0.2' };
        });
        const event = { id: 90111, hedgeVenue: 'lighter', symbol: 'NVDA', side: 'buy', qty: 0.6, price: 200.3 } as const;
        await rig.engine.onCounterpartyAdlFill(event);
        await rig.engine.onCounterpartyAdlFill(event);
        const credited = source === '已确认部分' ? 0.2 : 0;
        assert.ok(fault.count >= 2);
        assert.equal(sent.length, source === '事件' || source === '发单前' ? 0 : 1);
        assert.equal(rig.engine.view({ touch: false }).liveStatus?.adlIncidents[0]?.status, 'manual_review');
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { status: 409, code: 'hedge_write_pending' });
        fault.restored = true;
        rig.setReadSlowPosImpl(async () => ({ qty: 1 - credited, at: rig.now() }));
        rig.setReadHedgePosImpl(async () => ({ qty: -0.4, at: rig.now() }));
        if (source === '回执未知') {
          await assert.rejects(rig.engine.clearLiveAttention(pairKey), /签名有效期/);
          assert.equal(snapshot(rig).adlIncidents[0]?.pendingSlow?.clientId, sent[0]);
          rig.advanceClock(ORDER_EXPIRY_MS.entropy + 1_000);
        }
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        const saved = snapshot(rig);
        assert.deepEqual([saved.positions[0]?.qty, saved.positions[0]?.hedgedQty, saved.adlIncidents[0]?.reducedQty], [1 - credited, 0.4, credited]);
        rig.setReadSlowPosImpl(async () => ({ qty: 0.4, at: rig.now() }));
        if (source === '回执未知') {
          await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
          terminal = true;
          await rig.engine.reconcileLive();
        }
        await rig.engine.clearLiveAttention(pairKey);
        assert.equal(rig.engine.overviewSummary().adlUnresolvedCount, 0);
        assert.deepEqual(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).map(t => t.qty), credited ? [0.2] : []);
      } finally { fault.restored = true; rig.cleanup(); }
    });
  }

  test('ADL 事件已入库但发单前写入中断，重启后仍可人工复核且不自动发单', async () => {
    const rig = createLiveTestRig();
    const fault = interruptWrites(rig, state => !!state.adlIncidents[0]?.pendingHedge);
    try {
      await open(rig);
      rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
      await rig.engine.onHlUserFill(adlFill(rig, 0.6));
      rig.engine.close();
      assert.equal(snapshot(rig).adlIncidents[0]?.status, 'reducing');
      fault.restored = true;
      const restarted = rig.buildEngine();
      try {
        assert.equal(restarted.view({ touch: false }).liveStatus?.adlIncidents[0]?.status, 'manual_review');
        await assert.rejects(restarted.clearLiveAttention(pairKey), { code: 'unhedged_position' });
        rig.setReadHedgePosImpl(async () => ({ qty: 0, at: rig.now() }));
        await restarted.clearLiveAttention(pairKey);
        assert.equal(restarted.overviewSummary().adlUnresolvedCount, 0);
        assert.equal(rig.hedgeIocCalls.length, 1, '只有首次建仓');
      } finally { restarted.close(); }
    } finally { fault.restored = true; rig.cleanup(); }
  });

  test('强平分片连续写入失败：前一分片先入账，后一分片保留原号，原地补存不重记', async () => {
    const opens = new Map<number, number>(), closes: VenueOrder[] = [];
    const trades = () => rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10);
    let creditedBeforeSecond = 0;
    const trader: MakerLiveHedgeTrader = {
      boundAccountOf: id => opens.get(id) ?? null,
      async place(order) {
        if (!order.reduceOnly) opens.set(order.clientId, 101 + opens.size);
        else {
          closes.push(order);
          if (closes.length > 1) {
            creditedBeforeSecond = trades().length;
            order.onUnconfirmed!(conflict);
            return conflict;
          }
        }
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: '分片已成交' };
      },
    };
    const rig = createLiveTestRig({ hedgeTraders: { lighter: trader } });
    const fault = interruptWrites(rig, state => state.inFlightUnwinds?.[pairKey]?.pendingHedge?.observedFilledQty === 0.4);
    try {
      await open(rig, [0.5, 0.5]);
      assert.equal((await rig.engine.closeLivePosition(pairKey, 'manual')).ok, false);
      assert.deepEqual(closes.map(o => [o.accountIndex, o.qty]), [[101, 0.5], [102, 0.5]]);
      assert.equal(creditedBeforeSecond, 1);
      assert.ok(fault.count >= 2);
      fault.restored = true;
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), /签名有效期/);
      const saved = snapshot(rig), pending = saved.inFlightUnwinds[pairKey]?.pendingHedge;
      assert.deepEqual([pending?.clientId, pending?.accountIndex, pending?.observedFilledQty], [closes[1]?.clientId, 102, 0.4]);
      assert.deepEqual([saved.positions[0]?.qty, saved.positions[0]?.hedgedQty], [0, 0.5]);
      rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
      await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
      assert.deepEqual(trades().map(t => t.qty), [0.5]);
      trader.resolve = async order => {
        assert.deepEqual([order.clientId, order.accountIndex], [closes[1]?.clientId, 102]);
        return { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '分片确认' };
      };
      await rig.engine.reconcileLive();
      await rig.engine.reconcileLive();
      const settled = snapshot(rig).inFlightUnwinds[pairKey]!;
      assert.deepEqual(settled.slices?.map(s => [s.accountIndex, s.filledQty]), [[101, 0.5], [102, 0.4]]);
      assert.equal(settled.hedgedQty, 0.9);
      assert.deepEqual(trades().map(t => t.qty).sort(), [0.4, 0.5]);
      await rig.engine.clearLiveAttention(pairKey);
      assert.equal(closes.length, 2);
    } finally { fault.restored = true; rig.cleanup(); }
  });

  for (const owner of ['普通快腿', 'ADL', '强平'] as const) {
    test(`人工解除等待实仓时${owner}原号新增 0.4，拒绝旧请求并保留在途证据`, async () => {
      const rig = createLiveTestRig();
      let resume!: () => void, started!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const reading = new Promise<void>(resolve => { started = resolve; });
      const sent: VenueOrder[] = [];
      const pending = () => owner === '普通快腿' ? snapshot(rig).orders[0]?.inFlightHedge
        : owner === 'ADL' ? snapshot(rig).adlIncidents[0]?.pendingHedge : snapshot(rig).inFlightUnwinds?.[pairKey]?.pendingHedge;
      try {
        if (owner !== '普通快腿') await open(rig);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        rig.setHedgePlaceImpl(async (_, order) => {
          sent.push(order);
          return owner === '普通快腿' ? { kind: 'unknown', reason: '无应答' } : { ...conflict, observedFilledQty: 0.2 };
        });
        if (owner === '普通快腿') await open(rig);
        else if (owner === 'ADL') await rig.engine.onHlUserFill(adlFill(rig));
        else await rig.engine.closeLivePosition(pairKey, 'manual');
        await rig.engine.waitLiveIdle();
        assert.equal(pending()?.clientId, sent[0]!.clientId);
        rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
        rig.setReadHedgePosImpl(async () => {
          started();
          await gate;
          return { qty: 0, at: rig.now() };
        });
        const clearing = rig.engine.clearLiveAttention(pairKey);
        await Promise.race([reading, clearing.then(() => assert.fail('未读取实仓即解除'))]);
        if (owner === '普通快腿') {
          rig.setHedgeResolveImpl(async (_, order) => {
            assert.equal(order.clientId, sent[0]!.clientId);
            return conflict;
          });
          await rig.engine.reconcileLive();
        } else sent[0]!.onUnconfirmed!(conflict);
        assert.equal(pending()?.observedFilledQty, 0.4);
        resume();
        await assert.rejects(clearing, { status: 409, code: 'pair_busy' });
        assert.deepEqual([sent.length, pending()?.clientId, pending()?.observedFilledQty], [1, sent[0]!.clientId, 0.4]);
        assert.ok(rig.engine.liveOccupancy().some(item => item.pairKey === pairKey));
        await assert.rejects(rig.engine.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
        if (owner !== '普通快腿') {
          rig.setHedgeResolveImpl(async () => ({ kind: 'done', filledQty: 0.4, avgPrice: 201, note: '同号已核实' }));
          await rig.engine.reconcileLive();
          await rig.engine.clearLiveAttention(pairKey);
        }
      } finally { resume(); rig.cleanup(); }
    });
  }

  for (const source of ['发单', '发单回调', '查单回调', '反证写盘中断'] as const) {
    test(`${source} 0.4 后迟到的零终态和重启后三空不能触发补单，核清 0.4 只记一次`, async () => {
      const initialClock = Date.UTC(2026, 5, 15, 14, 20, 0);
      const rig = createLiveTestRig({ initialClock, peekFreshHedgeAccountBaseline: () => ({ qty: 0, at: initialClock }) });
      const sent: number[] = [], queried: number[] = [];
      const seen = () => snapshot(rig).orders[0]?.inFlightHedge;
      let beforeNext: number | undefined;
      let writeFault = false;
      const save = rig.store.setState;
      if (source === '反证写盘中断') rig.store.setState = (key, value, at) => {
        if (key === MAKER_LIVE_STATE_KEY && !writeFault && JSON.stringify(value).includes('"observedFilledQty":0.4')) {
          writeFault = true;
          throw new Error('首次落盘失败');
        }
        save(key, value, at);
      };
      try {
        rig.setHedgePlaceImpl(async (_, ord) => {
          sent.push(ord.clientId);
          if (sent.length > 1) return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: '误补单' };
          if (source === '发单' || source === '反证写盘中断') return conflict;
          if (source === '发单回调') {
            ord.onUnconfirmed?.(conflict);
            beforeNext = seen()?.observedFilledQty;
            return { kind: 'done', filledQty: 0, avgPrice: null, note: '迟到零量' };
          }
          return { kind: 'unknown', reason: '超时' };
        });
        rig.setHedgeResolveImpl(async (_, ord) => {
          queried.push(ord.clientId);
          if (source === '查单回调') ord.onUnconfirmed?.(conflict);
          beforeNext ??= seen()?.observedFilledQty;
          return { kind: 'done', filledQty: 0, avgPrice: null, note: '迟到零量' };
        });
        await open(rig);
        assert.equal(writeFault, source === '反证写盘中断');
        assert.deepEqual([sent.length, beforeNext, seen()?.clientId, seen()?.observedFilledQty, snapshot(rig).orders[0]?.hedgedQty],
          [1, 0.4, sent[0], 0.4, 0]);
        rig.engine.close();
        const restarted = rig.buildEngine();
        try {
          rig.setHedgeResolveImpl(async (_, ord) => { queried.push(ord.clientId); return { kind: 'absent', reason: '暂时查无' }; });
          rig.setQueryStatusImpl(async () => ({
            kind: 'order', status: 'filled', working: false, terminalCanceled: false,
            filledQty: 1, origQty: 1, oid: 50001, placeChainAt: rig.now(), statusChainAt: rig.now(), note: '慢腿全成',
          }));
          rig.advanceClock(ORDER_EXPIRY_MS.lighter);
          for (let i = 0; i < 4; i++) {
            rig.advanceClock(2_000);
            await restarted.reconcileLive();
            await restarted.waitLiveIdle();
          }
          assert.equal(seen()?.observedFilledQty, 0.4);
          await assert.rejects(restarted.clearLiveAttention(pairKey), /原号.*核/);
          rig.setHedgeResolveImpl(async (_, ord) => {
            queried.push(ord.clientId);
            return { kind: 'done', filledQty: 0.4, avgPrice: 200.25, note: '累计 0.4 已核清' };
          });
          for (let i = 0; i < 2; i++) {
            rig.advanceClock(2_000);
            await restarted.reconcileLive();
            await restarted.waitLiveIdle();
          }
          assert.equal(restarted.positions()[0]?.qty, 0.4);
          assert.deepEqual([sent.length, ...new Set(queried)], [1, sent[0]]);
          assert.ok(!seen());
        } finally { restarted.close(); }
      } finally { rig.cleanup(); }
    });
  }

  for (const path of ['ADL 冲突', 'ADL 核清', '强平冲突'] as const) {
    test(`${path}时保留同号证据，未核清不动已确认量`, async () => {
      const rig = createLiveTestRig();
      try {
        await open(rig);
        assert.equal(rig.engine.positions()[0]?.qty, 1);
        rig.setReadHedgePosImpl(async () => ({ qty: -1, at: rig.now() }));
        const sent: VenueOrder[] = [];
        const isUnwind = path === '强平冲突';
        const pending = () => isUnwind ? snapshot(rig).inFlightUnwinds[pairKey]?.pendingHedge : snapshot(rig).adlIncidents[0]?.pendingHedge;
        let beforeSend: number | undefined, beforeNext: number | undefined;
        rig.setHedgePlaceImpl(async (_, ord) => {
          sent.push(ord);
          if (sent.length > 1) return { kind: 'done', filledQty: ord.qty, avgPrice: ord.limit, note: '后续确认' };
          beforeSend = pending()?.clientId;
          if (!isUnwind) return conflict;
          ord.onUnconfirmed?.(conflict);
          beforeNext = pending()?.observedFilledQty;
          return { kind: 'done', filledQty: 0, avgPrice: null, note: '迟到零量' };
        });
        rig.setHedgeResolveImpl(async () => {
          beforeNext = pending()?.observedFilledQty;
          return { kind: 'done', filledQty: path === 'ADL 核清' ? 0.4 : 0, avgPrice: 200.35, note: '原号回报' };
        });
        const adl = adlFill(rig);
        if (isUnwind) await rig.engine.closeLivePosition(pairKey, 'manual');
        else await rig.engine.onHlUserFill(adl);
        await rig.engine.waitLiveIdle();
        assert.deepEqual(sent.map(o => o.qty), path === 'ADL 核清' ? [1, 0.6] : [1]);
        assert.deepEqual([beforeSend, beforeNext], [sent[0]!.clientId, 0.4]);
        if (path === 'ADL 核清') {
          assert.equal(snapshot(rig).adlIncidents[0]?.reducedQty, 1);
          assert.ok(!pending());
          return;
        }
        if (isUnwind) assert.equal(snapshot(rig).inFlightUnwinds[pairKey]?.hedgeStatus, 'unknown');
        else assert.deepEqual([snapshot(rig).adlIncidents[0]?.status, snapshot(rig).adlIncidents[0]?.reducedQty], ['manual_review', 0]);
        rig.engine.close();
        const restarted = rig.buildEngine();
        try {
          if (!isUnwind) await restarted.onHlUserFill(adl);
          await restarted.reconcileLive();
          await restarted.waitLiveIdle();
          assert.deepEqual([sent.length, pending()?.clientId, pending()?.observedFilledQty], [1, sent[0]!.clientId, 0.4]);
          assert.ok(restarted.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey));
          rig.setReadHedgePosImpl(async () => ({ qty: 0, at: rig.now() }));
          await assert.rejects(restarted.clearLiveAttention(pairKey), /签名有效期/);
          rig.advanceClock(ORDER_EXPIRY_MS.lighter + 1_000);
          await assert.rejects(restarted.clearLiveAttention(pairKey), { code: 'inflight_hedge_unverified' });
          rig.setHedgeResolveImpl(async (_, order) => {
            assert.equal(order.clientId, sent[0]!.clientId);
            return { kind: 'done', filledQty: 0.4, avgPrice: 201, note: '原号核清' };
          });
          await restarted.reconcileLive();
          await restarted.clearLiveAttention(pairKey);
          assert.equal(restarted.view({ touch: false }).liveStatus?.attentionPairs.includes(pairKey), false);
        } finally { restarted.close(); }
      } finally { rig.cleanup(); }
    });
  }
});

describe('§66.5 M2 R3 实盘幂等状态机与全部失败路径', () => {
  test('实盘 ALO 挂单贯通 entropy / xyz / hl 主盘，成交后即时触发 Lighter 0bps IOC 对冲且仅 Entropy 计 T3 130% 返佣（D1）', async () => {
    const rig = createLiveTestRig();
    try {
      const pairs = {
        'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 },
        'lighter:NVDA|xyz:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: false, notionalUsd: 300, minEdgeBps: 1.0 },
        'lighter:BTC|hl:BTC': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 1_200, minEdgeBps: 1.0 },
      };
      rig.engine.updateConfig({ on: true, mode: 'live', pairs });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      assert.equal(rig.placedAloCalls.length, 2, 'entropy:NVDA 与 hl:BTC 应各发出一笔实盘 ALO 挂单');
      const entCall = rig.placedAloCalls.find(c => c.venue === 'entropy')!;
      const hlCall = rig.placedAloCalls.find(c => c.venue === 'hl')!;
      assert.ok(entCall && hlCall);

      // 推送两笔私有 WS 成交 -> 立即触发 Lighter 0.00 bps IOC 对冲
      const entFill = parseHlUserFillItem({
        tid: 3001,
        oid: 50001 + rig.placedAloCalls.indexOf(entCall),
        cloid: entCall.cloid,
        coin: 'io:NVDA',
        px: String(entCall.order.limit),
        sz: String(entCall.order.qty),
        side: entCall.order.side === 'buy' ? 'B' : 'A',
        time: rig.now(),
      }, rig.now())!;
      const hlFill = parseHlUserFillItem({
        tid: 3002,
        oid: 50001 + rig.placedAloCalls.indexOf(hlCall),
        cloid: hlCall.cloid,
        coin: 'BTC',
        px: String(hlCall.order.limit),
        sz: String(hlCall.order.qty),
        side: hlCall.order.side === 'buy' ? 'B' : 'A',
        time: rig.now(),
      }, rig.now())!;

      await rig.engine.onHlUserFill(entFill);
      await rig.engine.onHlUserFill(hlFill);
      await rig.engine.waitLiveIdle();

      assert.equal(rig.hedgeIocCalls.length, 2);
      const positions = rig.engine.positions();
      assert.equal(positions.length, 2);
      const entPos = positions.find(p => p.pairKey === 'lighter:NVDA|entropy:NVDA')!;
      const hlPos = positions.find(p => p.pairKey === 'lighter:BTC|hl:BTC')!;
      assert.equal(entPos.slowVenue, 'entropy');
      assert.equal(hlPos.slowVenue, 'hl');
      assert.equal(hlPos.entryRebateUsd, 0, 'D1：HL 主盘绝不能虚记 Entropy T3 返佣');

      // 核对 candidate 视图中 xyz 与 hl 主盘的返佣率均为 0，仅 entropy 有返佣
      const v = rig.engine.view({ touch: false });
      const xyzCand = v.candidates.find(c => c.pairKey === 'lighter:NVDA|xyz:NVDA')!;
      const hlCand = v.candidates.find(c => c.pairKey === 'lighter:BTC|hl:BTC')!;
      assert.equal(xyzCand.makerRebateBps, 0);
      assert.equal(hlCand.makerRebateBps, 0);
      assert.equal(v.liveStatus?.available, true);
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 1（L212 发单前落盘）：SQLite 写库事务失败时阻断发单，零网络包发出', async () => {
    const rig = createLiveTestRig();
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } },
      });

      const origTx = rig.store.writeLiveTransaction.bind(rig.store);
      let failWrites = true;
      rig.store.writeLiveTransaction = ((fn: () => unknown) => {
        if (failWrites) throw new Error('模拟磁盘满 SQLITE_FULL');
        return origTx(fn as () => void);
      }) as typeof rig.store.writeLiveTransaction;

      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      assert.equal(rig.placedAloCalls.length, 0, '写库失败绝不能向交易所发出 ALO 挂单');
      assert.equal(rig.engine.view({ touch: false }).dbPaused, true);
      failWrites = false;
    } finally {
      rig.cleanup();
    }
  });

  test('实盘平仓成交写库失败：当日净额标不完整，恢复后补写且只计一次', async () => {
    const rig = createLiveTestRig();
    try {
      const pairKey = 'lighter:NVDA|entropy:NVDA';
      rig.engine.updateConfig({ on: true, mode: 'live', pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } } });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const placed = rig.placedAloCalls[0]!;
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 91001, oid: 50001, cloid: placed.cloid, coin: 'io:NVDA', px: String(placed.order.limit), sz: String(placed.order.qty),
        side: placed.order.side === 'buy' ? 'B' : 'A', time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();
      assert.equal(rig.engine.positions().length, 1);
      assert.equal(rig.engine.view({ touch: false }).dailyLoss.complete, true);

      const origTx = rig.store.writeLiveTransaction.bind(rig.store);
      let failWrites = false;
      rig.store.writeLiveTransaction = ((fn: () => unknown) => {
        if (failWrites) throw new Error('模拟磁盘满 SQLITE_FULL');
        return origTx(fn as () => void);
      }) as typeof rig.store.writeLiveTransaction;
      // 快腿成交回来之后才开始写不进库。
      rig.setHedgePlaceImpl(async (_venue, order) => {
        failWrites = true;
        return { kind: 'done', filledQty: order.qty, avgPrice: 210, note: '成交', confirmAt: rig.now(), confirmSource: 'sync' };
      });
      await assert.rejects(rig.engine.closeLivePosition(pairKey, 'margin_guardian'), /SQLITE_FULL/);
      assert.equal(rig.engine.positions().length, 0);
      const lost = rig.engine.view({ touch: false }).dailyLoss;
      assert.deepEqual([lost.netUsd, lost.complete], [null, false]);

      failWrites = false;
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const saved = rig.engine.view({ touch: false });
      assert.equal(saved.dailyLoss.complete, true, saved.dailyLoss.note ?? '');
      assert.ok(saved.dailyLoss.netUsd! < -5);
      assert.ok(Math.abs(saved.dailyLoss.netUsd! - saved.todayNetUsd) < 1e-6);
      assert.equal(rig.store.makerTradesRecent(0, rig.now() + 1, pairKey, 10).length, 1);
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 2（alo_rejected）：ALO 触盘被拒安全闭环，不触发快腿误对冲且立即释放配对锁', async () => {
    const rig = createLiveTestRig();
    try {
      rig.setPlaceAloImpl(async (venue, order) => {
        rig.placedAloCalls.push({ venue, order, cloid: cloidOf(order.clientId) });
        return {
          kind: 'rejected',
          aloRejected: true,
          note: '未挂入簿：Post only order would have immediately matched',
          sendAt: rig.now(),
          ackAt: rig.now(),
        };
      });

      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      assert.equal(rig.placedAloCalls.length, 1);
      assert.equal(rig.hedgeIocCalls.length, 0, 'alo_rejected 严禁触发 Lighter 对冲');
      const v = rig.engine.view({ touch: false });
      assert.equal(v.funnel.aloRejected, 1);
      assert.equal(v.activeOrders.length, 0);
      assert.equal(v.liveStatus?.pendingReconcilePairs.length, 0);
      assert.equal(v.recentOrders[0]?.status, 'alo_rejected');
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 3（filled_during_cancel & L203）：撤单在途被穿透时保留首次撤单耗时并精确补齐快腿 IOC 对冲', async () => {
    const rig = createLiveTestRig();
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1);
      const placed = rig.placedAloCalls[0]!;

      // 推进 120ms 后模拟撤单时交易所返回 "already canceled, or filled"，原号 queryOrderStatus 确认在撤单途中全部成交！
      rig.advanceClock(120);
      rig.setCancelImpl(async (venue, ord) => {
        rig.cancelCalls.push({ venue, clientId: ord.clientId, cloid: cloidOf(ord.clientId) });
        rig.advanceClock(45);
        return { kind: 'rejected', note: '撤单失败：Order was never placed, already canceled, or filled.' };
      });
      rig.setQueryStatusImpl(async (_v, ord) => ({
        kind: 'order',
        status: 'filled',
        working: false,
        terminalCanceled: false,
        filledQty: ord.qty,
        origQty: ord.qty,
        oid: 50001,
        placeChainAt: rig.now() - 165,
        statusChainAt: rig.now(),
        note: '查单结果：filled',
      }));

      // 注入 Binance 急跌毒流触发立即撤单
      rig.binanceQuotes.set('NVDAUSDT', {
        bid: 198.5,
        ask: 198.6,
        bidQty: 5,
        askQty: 90,
        at: rig.now(),
        src: rig.now() - 2,
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      assert.equal(rig.cancelCalls.length, 1);
      assert.equal(rig.hedgeIocCalls.length, 1, '撤单在途穿透必须精确触发一笔快腿对冲');
      assert.equal(rig.hedgeIocCalls[0]?.order.qty, placed.order.qty);
      const v = rig.engine.view({ touch: false });
      assert.equal(v.funnel.filledDuringCancel, 1);
      const storedOrd = v.recentOrders.find((o: MakerOrderRecord) => o.pairKey === 'lighter:NVDA|entropy:NVDA' && o.status === 'filled_during_cancel')!;
      assert.ok(storedOrd, '库中必须落盘 filled_during_cancel 订单记录');
      assert.equal(storedOrd.status, 'filled_during_cancel');
      assert.ok((storedOrd.cancelTotalMs ?? -1) >= 45, 'L203：必须记录从首次发起撤单到确认终态的完整耗时');
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 4（L212 防双倍对冲）：WS userFills + WS orderUpdates + REST 回补重复推送同一成交与分片成交，快腿仅对冲 cumFilledQty - hedgedQty 差额一次', async () => {
    const rig = createLiveTestRig();
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 400, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const placed = rig.placedAloCalls[0]!;
      const totalQty = placed.order.qty;
      const part1 = Number((totalQty / 2).toFixed(2));
      const part2 = Number((totalQty - part1).toFixed(2));
      const rawSide = placed.order.side === 'buy' ? 'B' : 'A';

      const fill1 = parseHlUserFillItem({
        tid: 70001,
        oid: 50001,
        cloid: placed.cloid,
        coin: 'io:NVDA',
        px: String(placed.order.limit),
        sz: String(part1),
        side: rawSide,
        time: rig.now(),
      }, rig.now())!;
      const fill2 = parseHlUserFillItem({
        tid: 70002,
        oid: 50001,
        cloid: placed.cloid,
        coin: 'io:NVDA',
        px: String(placed.order.limit),
        sz: String(part2),
        side: rawSide,
        time: rig.now() + 10,
      }, rig.now() + 10)!;

      // 配置断线重连 REST userFillsByTime 同样返回这两条相同 tid 成交
      rig.setFetchFillsImpl(async (): Promise<HlUserFillsWindowResult> => ({
        fills: [fill1, fill2],
        complete: true,
        truncated: false,
        pages: 1,
        error: null,
      }));
      rig.setQueryStatusImpl(async () => ({
        kind: 'order',
        status: 'filled',
        working: false,
        terminalCanceled: false,
        filledQty: totalQty,
        origQty: totalQty,
        oid: 50001,
        placeChainAt: rig.now(),
        statusChainAt: rig.now(),
        note: 'filled',
      }));

      // 并发轰炸：WS fill1 (x2) + WS orderUpdate 部分成交 + REST 重连回补 + WS fill2 (x2) + WS orderUpdate 全成
      const updPartial = parseHlOrderUpdateItem({
        status: 'open',
        statusTimestamp: rig.now(),
        order: {
          oid: 50001,
          cloid: placed.cloid,
          coin: 'io:NVDA',
          side: rawSide,
          limitPx: String(placed.order.limit),
          origSz: String(totalQty),
          sz: String(part2),
        },
      }, rig.now())!;
      const updFull = parseHlOrderUpdateItem({
        status: 'filled',
        statusTimestamp: rig.now() + 10,
        order: {
          oid: 50001,
          cloid: placed.cloid,
          coin: 'io:NVDA',
          side: rawSide,
          limitPx: String(placed.order.limit),
          origSz: String(totalQty),
          sz: '0',
        },
      }, rig.now() + 10)!;

      await Promise.all([
        rig.engine.onHlUserFill(fill1),
        rig.engine.onHlUserFill(fill1),
        rig.engine.onHlOrderUpdate(updPartial),
        rig.engine.onHlPrivateReconnected({ reconnectCount: 1, disconnectedSince: rig.now() - 1_000, at: rig.now() }),
        rig.engine.onHlUserFill(fill2),
        rig.engine.onHlUserFill(fill2),
        rig.engine.onHlOrderUpdate(updFull),
      ]);
      await rig.engine.waitLiveIdle();

      const totalHedgedSent = rig.hedgeIocCalls.reduce((sum, c) => sum + c.order.qty, 0);
      assert.ok(Math.abs(totalHedgedSent - totalQty) <= 1e-9, `累计快腿对冲量 ${totalHedgedSent} 必须精确等于真实成交量 ${totalQty}，严禁双倍对冲`);
      assert.equal(rig.engine.positions()[0]?.qty, totalQty);
      assert.equal(rig.engine.positions()[0]?.hedgedQty, totalQty);
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 5（L039/L091/L093 撤单查无转 pending_reconcile）：阻塞同对盲发、截断/仓位异常保持挂起、过期+完整零成交+查后现读持仓一致方可核销，且重启不丢待核态', async () => {
    const rig = createLiveTestRig({ absentClearExpiryMs: 5_000 });
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1);

      // 撤单超时返回 unknown，且原号查单返回 absent (unknownOid)，同时 userFillsByTime 分页未完整（complete: false）
      rig.setCancelImpl(async (venue, ord) => {
        rig.cancelCalls.push({ venue, clientId: ord.clientId, cloid: cloidOf(ord.clientId) });
        return { kind: 'unknown', reason: 'WS 撤单断线超时' };
      });
      rig.setQueryStatusImpl(async () => ({ kind: 'absent', reason: '交易所查无此单' }));
      rig.setFetchFillsImpl(async () => ({ fills: [], complete: false, truncated: true, pages: 6, error: '分页截断' }));

      // 推进 100ms 并触发毒流撤单 -> 必须进入 pending_reconcile
      rig.advanceClock(100);
      rig.binanceQuotes.set('NVDAUSDT', { bid: 198.2, ask: 198.3, bidQty: 2, askQty: 80, at: rig.now(), src: rig.now() });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      let v = rig.engine.view({ touch: false });
      assert.deepEqual(v.liveStatus?.pendingReconcilePairs, ['lighter:NVDA|entropy:NVDA']);
      assert.equal(v.activeOrders[0]?.status, 'pending_reconcile');

      // 恢复正常行情并多次 tick -> 同配对被 pending_reconcile 严格阻塞，绝不盲发第二笔新单！
      rig.advanceClock(6_000);
      rig.binanceQuotes.set('NVDAUSDT', { bid: 200.15, ask: 200.25, bidQty: 40, askQty: 10, at: rig.now(), src: rig.now() });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1, 'pending_reconcile 期间严禁盲目重发新单');
      assert.equal(rig.engine.view({ touch: false }).activeOrders[0]?.status, 'pending_reconcile', 'L093：成交分页未读全时即使过期也绝不能核销');

      // L091：分页完整 0 成交，但查后现读慢腿持仓意外变成 +1.5（说明暗中成交了！）-> 严禁核销并升级 attentionPairs！
      rig.setFetchFillsImpl(async () => ({ fills: [], complete: true, truncated: false, pages: 1, error: null }));
      rig.setReadSlowPosImpl(async () => ({ qty: 1.5, at: rig.now() }));
      rig.advanceClock(2_000);
      await rig.engine.reconcileLive();
      await rig.engine.waitLiveIdle();
      v = rig.engine.view({ touch: false });
      assert.equal(v.activeOrders[0]?.status, 'pending_reconcile', 'L091：查后现读持仓不符时严禁核销');
      assert.deepEqual(v.liveStatus?.attentionPairs, ['lighter:NVDA|entropy:NVDA']);

      // 模拟进程重启：store.reconcileStaleMakerOrders 运行后，新引擎必须从 MAKER_LIVE_STATE_KEY 恢复 pending_reconcile 而非静默当已撤单！
      assert.ok(rig.store.state(MAKER_LIVE_STATE_KEY));
      rig.engine.close();
      const rebooted = rig.buildEngine();
      try {
        const vBoot = rebooted.view({ touch: false });
        assert.equal(vBoot.mode, 'live');
        assert.equal(vBoot.activeOrders[0]?.status, 'pending_reconcile', '进程重启后未决实盘单必须恢复为 pending_reconcile');

        // 人工核清 attention：慢腿仍为 +1.5 未配平时必须 409 阻断；确认双腿归 0 后方可放行核销闭环！
        await assert.rejects(() => rebooted.clearLiveAttention('lighter:NVDA|entropy:NVDA'), /尚未配平或归零/);
        rig.setReadSlowPosImpl(async () => ({ qty: 0, at: rig.now() }));
        await rebooted.clearLiveAttention('lighter:NVDA|entropy:NVDA');
        rig.advanceClock(2_000);
        await rebooted.reconcileLive();
        await rebooted.waitLiveIdle();
        const vCleared = rebooted.view({ touch: false });
        assert.equal(vCleared.activeOrders.length, 0, '满足过期+完整零成交+查后现读持仓一致后安全核销');
        assert.equal(vCleared.recentOrders[0]?.status, 'canceled');
      } finally {
        rebooted.close();
      }
    } finally {
      rig.cleanup();
    }
  });

  test('R3 失败路径 6（L205 同账户锁与外部引擎互斥）：同账户同标的占用及外部自适应套利锁严格阻塞新发单', async () => {
    let extBlocked = true;
    const rig = createLiveTestRig({
      accountIdOf: v => (v === 'entropy' || v === 'xyz' ? 'hl-shared-uid-1' : `acc-${v}`),
      externalBlocker: ({ pairKey }) => (extBlocked && pairKey === 'lighter:NVDA|entropy:NVDA' ? '自适应套利在途占用 lighter:NVDA (L205)' : null),
    });
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: {
          'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 },
          'rh:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: false, notionalUsd: 300, minEdgeBps: 1.0 },
        },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();

      // 1) lighter:NVDA|entropy:NVDA 被 externalBlocker 单独拦截，0 笔挂单发出
      assert.equal(rig.placedAloCalls.length, 0);
      assert.equal(
        rig.engine.view({ touch: false }).candidates.find(c => c.pairKey === 'lighter:NVDA|entropy:NVDA')?.blocker,
        '自适应套利在途占用 lighter:NVDA (L205)',
      );

      // 2) 开启 rh:NVDA|entropy:NVDA（先挂出 1 笔占用 hl-shared-uid-1 的 entropy:NVDA），再解除外部锁 -> lighter:NVDA|entropy:NVDA 仍被 L205 同账户慢腿锁拦截！
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: {
          'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 },
          'rh:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 },
        },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1);
      extBlocked = false;
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1, 'L205：同慢腿账户同标的在途挂单必须阻塞另一配对并发下单');
      assert.match(
        rig.engine.view({ touch: false }).candidates.find(c => c.pairKey === 'lighter:NVDA|entropy:NVDA')?.blocker ?? '',
        /L205/,
      );
      assert.ok(rig.engine.liveOccupancy().length >= 2);
    } finally {
      rig.cleanup();
    }
  });
});

describe('动态 BBO 深度限幅微切片（0.15 * top1BboUsd / 0.08 * top3DepthUsd）', () => {
  test('computeBboMicroClipUsd 精确执行 15% Top1 / 8% Top3 限幅、薄盘安全跳过与滚动微切片防碎单', () => {
    const bids: [number, number][] = [[100, 6], [100, 7], [100, 7]]; // Top1 = $600, Top3 = $2000
    const depth = computeBookTopDepthUsd(bids);
    assert.equal(depth.top1BboUsd, 600);
    assert.equal(depth.top3DepthUsd, 2_000);

    // 0.15 * 600 = $90, 0.08 * 2000 = $160 -> clipUsd = $90
    const c1 = computeBboMicroClipUsd({ notionalUsd: 500, top1BboUsd: depth.top1BboUsd, top3DepthUsd: depth.top3DepthUsd, minExecUsd: 20 });
    assert.equal(c1.ok, true);
    assert.equal(c1.clipUsd, 90);

    // Top1 充足 ($1000 -> 15%=$150)，Top3 偏薄 ($1000 -> 8%=$80) -> clipUsd = $80
    const c2 = computeBboMicroClipUsd({ notionalUsd: 500, top1BboUsd: 1_000, top3DepthUsd: 1_000, minExecUsd: 20 });
    assert.equal(c2.ok, true);
    assert.equal(c2.clipUsd, 80);

    // 盘口过薄：Top1 = $80 (15%=$12 < minExecUsd $20) -> 安全跳过挂单
    const thin = computeBboMicroClipUsd({ notionalUsd: 500, top1BboUsd: 80, top3DepthUsd: 400, minExecUsd: 20 });
    assert.equal(thin.ok, false);
    assert.equal(thin.skippedThinBook, true);

    // 防碎单：残余目标 $95，BBO 上限 $85，minExecUsd $20 -> 若切 $85 会剩 $10 粉尘，自动收缩为 $75 留 $20 合法下一片！
    const antiDust = computeBboMicroClipUsd({ notionalUsd: 95, top1BboUsd: 1_000, top3DepthUsd: 1_062.5, minExecUsd: 20 });
    assert.equal(antiDust.ok, true);
    assert.equal(antiDust.clipUsd, 75);
  });

  test('evaluateMakerSignal 在 bboClip=true 下支持开仓微切片、未满目标滚动补仓与减仓滚动微切片', () => {
    const now = 1_750_000_000_000;
    const entSpec = makeSpec('entropy', 1, 'NVDA', { minBase: 0.1, minQuote: 20 });
    const litSpec = makeSpec('lighter', 101, 'NVDA', { minBase: 0.1, minQuote: 20 });
    // Top1 = 4 * $200 = $800 (15% = $120), Top3 ≈ $4000 (8% ≈ $320) -> 单片限幅 ~$120 (0.59/0.60 股)
    const entDepth = makeBook(199.90, 200.10, now, 4, 8);
    const litDepth = makeBook(200.35, 200.45, now, 30, 50);
    const binance = { at: now, src: now, bid: 200.25, ask: 200.35, microB: 200.30, imbB: 0.3, velShortBps: 0.5, velLongBps: 0.5, ofiScore: 0.2 };
    const params = { ...DEFAULT_MAKER_PAIR, enabled: true, bboClip: true, notionalUsd: 400, minEdgeBps: 1.0, exitEdgeBps: 0.2, minQuoteOffsetBps: 0.2 };

    // 1) 空仓首片开仓：$400 目标被微切为 ~$120 -> qty <= 0.6（远小于整单 2.0）
    const openEval = evaluateMakerSignal({
      now,
      params,
      maxQuoteAgeMs: 5_000,
      maxEntropyLagMs: 800,
      binance,
      entropyDepth: entDepth,
      entropySrcMs: now - 10,
      lighterDepth: litDepth,
      basisEbBps: 0,
      entropySpec: entSpec,
      lighterSpec: litSpec,
      entropyMakerNetFeeBps: -0.09,
      lighterTakerFeeBps: 0,
      openPosition: null,
    });
    assert.equal(openEval.buyQuote?.role, 'open');
    assert.ok((openEval.buyQuote?.qty ?? 0) >= 0.5 && (openEval.buyQuote?.qty ?? 99) <= 0.65);

    // 2) 已持多仓 1.2 股 ($240 < $400 目标)：买侧允许继续滚动微切片补仓 (role='open')，卖侧同时允许微切片减仓 (role='close', qty < 1.2)
    const rollingOpenEval = evaluateMakerSignal({
      now,
      params,
      maxQuoteAgeMs: 5_000,
      maxEntropyLagMs: 800,
      binance,
      entropyDepth: entDepth,
      entropySrcMs: now - 10,
      lighterDepth: litDepth,
      basisEbBps: 0,
      entropySpec: entSpec,
      lighterSpec: litSpec,
      entropyMakerNetFeeBps: -0.09,
      lighterTakerFeeBps: 0,
      openPosition: { side: 'buy', qty: 1.2, entryPriceE: 199.9, entryPriceL: 200.35, openedAt: now - 5_000, hedgePending: false },
    });
    assert.equal(rollingOpenEval.buyQuote?.role, 'open', '未满目标名义额时同侧应允许滚动微切片补仓');

    const rollingCloseEval = evaluateMakerSignal({
      now,
      params,
      maxQuoteAgeMs: 5_000,
      maxEntropyLagMs: 800,
      binance: { ...binance, bid: 200.55, ask: 200.65, microB: 200.60, velShortBps: 0, ofiScore: 0 },
      entropyDepth: makeBook(200.40, 200.60, now, 4, 8),
      entropySrcMs: now - 10,
      lighterDepth: makeBook(200.35, 200.45, now, 30, 50),
      basisEbBps: 0,
      entropySpec: entSpec,
      lighterSpec: litSpec,
      entropyMakerNetFeeBps: -0.09,
      lighterTakerFeeBps: 0,
      openPosition: { side: 'buy', qty: 1.5, entryPriceE: 199.9, entryPriceL: 200.35, openedAt: now - 5_000, hedgePending: false },
    });
    assert.equal(rollingCloseEval.sellQuote?.role, 'close', '对侧减仓微切片应将 1.5 股大仓切为小片');
    assert.ok((rollingCloseEval.sellQuote?.qty ?? 99) < 1.0 && (rollingCloseEval.sellQuote?.qty ?? 0) >= 0.5);
  });
});

describe('整点 :58:30–:01:30 UTC 资金费防毒护盾 & [00m..04m] 平仓防踩踏与 L084 100% 豁免', () => {
  test(':58:30–:01:30 UTC 节前防抢息与节后防踩踏翻转暴露侧，支持 pull 闪撤与 widen 动态拉宽偏移', async () => {
    const preTs = Date.UTC(2026, 5, 15, 13, 58, 45); // 13:58:45 UTC（节前 75s）
    const postTs = Date.UTC(2026, 5, 15, 14, 0, 30); // 14:00:30 UTC（节后 30s）
    const calmTs = Date.UTC(2026, 5, 15, 14, 15, 0); // 14:15:00 UTC（窗口外）

    // 慢腿资费 +2.5 bps/h（0.00025，多付空 >= 1.5 bps/h 阈值）
    const prePull = evaluateSettlementClockShield({
      now: preTs,
      slowFundingHourly: 0.00025,
      hedgeFundingHourly: 0,
      policy: 'pull',
      thresholdBps: 1.5,
    });
    assert.equal(prePull.inWindow, true);
    assert.equal(prePull.windowPhase, 'pre_settlement');
    assert.equal(prePull.buy.pullQuote, true, '节前多付空时买挂暴露于抢空砸盘毒流，必须闪撤');
    assert.equal(prePull.sell.pullQuote, false, '节前顺收息卖挂侧不应被误撤');

    // 节后 [00:00..01:30] 暴露侧翻转为卖挂（空头拿完资费集中买平拉盘踩踏）
    const postPull = evaluateSettlementClockShield({
      now: postTs,
      slowFundingHourly: 0.00025,
      hedgeFundingHourly: 0,
      policy: 'pull',
      thresholdBps: 1.5,
    });
    assert.equal(postPull.windowPhase, 'post_settlement');
    assert.equal(postPull.sell.pullQuote, true, '节后空头抢平买回，卖挂暴露于拉盘毒流，必须闪撤');
    assert.equal(postPull.buy.pullQuote, false);

    // widen 策略：动态拉宽 safetySkewBps +max(4.0, 1.5 * 4.0) = +6.0 bps
    const preWiden = evaluateSettlementClockShield({
      now: preTs,
      slowFundingHourly: 0.0004,
      hedgeFundingHourly: 0,
      policy: 'widen',
      thresholdBps: 1.5,
    });
    assert.equal(preWiden.buy.pullQuote, false);
    assert.equal(preWiden.buy.extraSkewBps, 6.0);

    // 窗口外或低于阈值不触发
    assert.equal(evaluateSettlementClockShield({ now: calmTs, slowFundingHourly: 0.0004, hedgeFundingHourly: 0 }).buy.exposed, false);
    assert.equal(evaluateSettlementClockShield({ now: preTs, slowFundingHourly: 0.00008, hedgeFundingHourly: 0 }).buy.exposed, false);

    // 实盘引擎联动验证：进入 13:58:45 UTC 时已在簿的暴露买单自动触发 Quote-Pull 撤单！
    const rig = createLiveTestRig({ initialClock: Date.UTC(2026, 5, 15, 13, 55, 0) });
    try {
      rig.specs.entropyNvda.fundingHourly = 0.00025; // +2.5 bps/h
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        limits: { ...DEFAULT_MAKER_CONFIG.limits, fundingShieldPolicy: 'pull', fundingShieldThresholdBps: 1.5 },
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.placedAloCalls.length, 1);
      assert.equal(rig.placedAloCalls[0]?.order.side, 'buy');

      // 时钟推进到 13:58:45 UTC -> 立即触发整点护盾闪撤！
      rig.setClock(preTs);
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.cancelCalls.length, 1, '进入 :58:30 防毒窗口后暴露买挂必须立即触发 Quote-Pull 撤单');
    } finally {
      rig.cleanup();
    }
  });

  test('[00m00s, 04m00s] UTC 顺资费持仓冻结主动 Taker 平仓（l2-arb / arb-adaptive / maker-engine），但 stop / stopLossBps / MarginGuardian / ADL 100% L084 豁免', async () => {
    const freezeTs = Date.UTC(2026, 5, 15, 14, 2, 0); // 14:02:00 UTC（处于 [00m..04m] 窗口内）
    assert.equal(isPostSettlementUnwindWindow(freezeTs), true);
    assert.equal(isPostSettlementUnwindWindow(Date.UTC(2026, 5, 15, 14, 4, 30)), false);

    // 1) l2-arb.ts：heldDirection='a_rich'（空 A 多 B），当 A 资费 +3 bps/h、B 资费 0 时净收息 +3 bps/h -> 常规平仓冻结，L084 紧急减险 100% 放行
    const guardFrozen = evaluatePostSettlementUnwindGuard({
      now: freezeTs,
      heldDirection: 'a_rich',
      aFundingHourly: 0.0003,
      bFundingHourly: 0,
      closeReason: 'band_close',
    });
    assert.equal(guardFrozen.blocked, true);
    assert.equal(guardFrozen.recommendPassiveAlo, true);

    const aBook = makeBook(100.0, 100.05, freezeTs);
    const bBook = makeBook(100.5, 100.55, freezeTs);
    const specA = makeSpec('lighter', 1, 'NVDA');
    const specB = makeSpec('entropy', 2, 'NVDA');
    const l2Pair = { ratio: 1, a: { market: specA }, b: { market: specB } };
    const bandFrozen = planL2BandArb({
      pair: l2Pair,
      direction: 'a_cheap',
      aBook,
      bBook,
      aFeeBps: 0,
      bFeeBps: 0,
      midlineBps: 0,
      bandBps: 5,
      invAddBps: 0,
      takeFraction: 0.5,
      minOrderUsd: 10,
      maxOrderUsd: 200,
      now: freezeTs,
      unwindContext: { heldDirection: 'a_rich', aFundingHourly: 0.0003, bFundingHourly: 0, closeReason: 'band_close' },
    });
    assert.equal(bandFrozen.ok, false);
    if (!bandFrozen.ok) {
      assert.equal(bandFrozen.postSettlementFrozen, true);
      assert.equal(bandFrozen.recommendPassiveAlo, true);
    }

    for (const reason of ['stop', 'stop_loss', 'margin_guardian', 'adl'] as const) {
      const bandExempt = planL2BandArb({
        pair: l2Pair,
        direction: 'a_cheap',
        aBook,
        bBook,
        aFeeBps: 0,
        bFeeBps: 0,
        midlineBps: 0,
        bandBps: 5,
        invAddBps: 0,
        takeFraction: 0.5,
        minOrderUsd: 10,
        maxOrderUsd: 200,
        now: freezeTs,
        unwindContext: { heldDirection: 'a_rich', aFundingHourly: 0.0003, bFundingHourly: 0, closeReason: reason },
      });
      assert.equal(bandExempt.ok, true, `L084：${reason} 必须 100% 豁免 [00m..04m] 平仓冻结`);
    }

    // 2) arb-adaptive.ts + maker-signal.ts：顺资费冻结 vs L084 止损/守护/ADL 100% 豁免
    assert.ok(computeArbCarryBpsPerHour('a_rich', { aHourly: 0.0003, bHourly: 0 }) > 0);
    assert.equal(
      evaluateArbPostSettlementTakerClose({ now: freezeTs, heldDirection: 'a_rich', funding: { aHourly: 0.0003, bHourly: 0 } }).frozen,
      true,
    );
    assert.equal(
      evaluateArbPostSettlementTakerClose({ now: freezeTs, heldDirection: 'a_rich', funding: { aHourly: 0.0003, bHourly: 0 }, stopLossHit: true }).frozen,
      false,
    );
    assert.equal(
      evaluateArbPostSettlementTakerClose({ now: freezeTs, heldDirection: 'a_rich', funding: { aHourly: 0.0003, bHourly: 0 }, guardianTriggered: true }).frozen,
      false,
    );
    assert.equal(
      evaluateMakerPostSettlementTakerFreeze({ now: freezeTs, positionSide: 'buy', slowFundingHourly: -0.00025, hedgeFundingHourly: 0, stopLossHit: true }).exemptedL084,
      true,
    );

    // 3) maker-engine.ts 实盘持仓：在 14:02:00 UTC 顺资费下 maxHoldSec 超时冻结主动 Taker 强平，但 stopLossBps 与 MarginGuardian 立即强平！
    const rig = createLiveTestRig({ initialClock: Date.UTC(2026, 5, 15, 13, 50, 0) });
    try {
      // buy 慢腿 + sell 快腿：设慢腿资费 -2.5 bps/h（空付多，多头收息 => carry = +2.5 bps/h > 0）
      rig.specs.entropyNvda.fundingHourly = -0.00025;
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        limits: { ...DEFAULT_MAKER_CONFIG.limits, fundingShieldPolicy: 'off' },
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300, minEdgeBps: 1.0, maxHoldSec: 60, stopLossBps: 25 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const placed = rig.placedAloCalls[0]!;
      const fill = parseHlUserFillItem({
        tid: 81001,
        oid: 50001,
        cloid: placed.cloid,
        coin: 'io:NVDA',
        px: String(placed.order.limit),
        sz: String(placed.order.qty),
        side: 'B',
        time: rig.now(),
      }, rig.now())!;
      await rig.engine.onHlUserFill(fill);
      await rig.engine.waitLiveIdle();
      assert.equal(rig.engine.positions().length, 1);
      const hedgesAfterOpen = rig.hedgeIocCalls.length;

      // 推进到 14:02:00 UTC（持仓已 12 分钟 >> maxHoldSec 60s，但未触及 stopLossBps）-> 顺资费主动 Taker 强平被冻结！
      rig.setClock(freezeTs);
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      assert.equal(rig.slowIocCalls.length, 0, '[00m..04m] UTC 顺资费持仓超时禁止触发主动 Taker 强平');
      assert.equal(rig.engine.view({ touch: false }).candidates.find(c => c.pairKey === 'lighter:NVDA|entropy:NVDA')?.postUnwindFrozen, true);

      // L084 豁免验证：MarginGuardian 紧急减险调用 closeLivePosition('...', 'margin_guardian') 在同一 14:02:00 UTC 必须 100% 放行！
      const emergencyOut = await rig.engine.closeLivePosition('lighter:NVDA|entropy:NVDA', 'margin_guardian');
      await rig.engine.waitLiveIdle();
      assert.equal(emergencyOut.ok, true, `MarginGuardian 必须 100% 豁免整点平仓冻结：${emergencyOut.note}`);
      assert.equal(rig.slowIocCalls.length, 1);
      assert.equal(rig.hedgeIocCalls.length, hedgesAfterOpen + 1);
      assert.equal(rig.engine.positions().length, 0);
    } finally {
      rig.cleanup();
    }
  });
});

describe('双腿 ADL 被动减仓对侧三档保护限价 reduceOnly IOC 同步减仓（L084 / L205）', () => {
  test('classifyHyperliquidAdlFill 排除本机已知 cloid（L205），planCounterpartyAdlReduceIoc 支持三档冲击递进与保护限价封顶', () => {
    const ownCloid = cloidOf(0x4000_0000_0099);
    const ownFill = classifyHyperliquidAdlFill({
      side: 'A',
      sz: '1.5',
      cloid: ownCloid,
      dir: 'Auto-Deleveraging',
      startPosition: '2.0',
    });
    assert.equal(ownFill.isAdl, false, 'L205：携带本模块 cloid 的成交绝不能误判为被动 ADL');

    const realAdl = classifyHyperliquidAdlFill({
      side: 'A',
      sz: '1.5',
      dir: 'Auto-Deleveraging',
      startPosition: '1.2',
    });
    assert.equal(realAdl.isAdl, true);
    assert.equal(realAdl.reducedQty, 1.2);

    // Tier-1 (12 bps) 深度不足，自动递进到 Tier-2 (25 bps) 规划出带缓冲且受 maxLimitFromBestBps 封顶的 reduceOnly IOC
    const thinBestBook: DepthSnapshot = {
      bid: 199.9,
      ask: 200.0,
      bid1k: 199.9,
      ask1k: 200.0,
      bid100k: 199.9,
      ask100k: 200.0,
      at: 1_000,
      src: 1_000,
      bids: [[199.9, 10]],
      asks: [
        [200.0, 0.05], // < minBase 0.1
        [200.36, 2.0], // +18 bps > Tier-1 12bps，但 <= Tier-2 25bps
      ],
    };
    const spec = makeSpec('lighter', 101, 'NVDA', { minBase: 0.1, minQuote: 10, priceDecimals: 2, sizeDecimals: 2 });
    const planned = planCounterpartyAdlReduceIoc({
      closeSide: 'buy',
      targetReduceQty: 1.2,
      ownedCounterpartyQty: 1.5,
      counterpartyBook: thinBestBook,
      counterpartySpec: spec,
      startTier: selectHlAdlTier(1, 0),
    });
    assert.equal(planned.ok, true);
    if (planned.ok) {
      assert.equal(planned.tier, 2);
      assert.equal(planned.qty, 1.2);
      assert.equal(planned.reduceOnly, true);
      assert.ok(planned.limitPrice >= 200.36 && planned.limitPrice <= 200.0 * (1 + 35 / 10_000));
    }
  });

  test('捕获 HL userFills ADL 成交后极速触发 Lighter reduceOnly IOC 同步减仓、重复 tid 幂等，且超 L084 重试上限转人工确认', async () => {
    const rig = createLiveTestRig();
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 400, minEdgeBps: 1.0 } },
      });
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const placed = rig.placedAloCalls[0]!;
      const openQty = placed.order.qty; // 2.0

      // 建仓成交 -> 持有 2.0 多 io:NVDA + 2.0 空 lighter:NVDA
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 91001,
        oid: 50001,
        cloid: placed.cloid,
        coin: 'io:NVDA',
        px: String(placed.order.limit),
        sz: String(openQty),
        side: 'B',
        time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();
      assert.equal(rig.engine.positions()[0]?.qty, openQty);
      const hedgesBeforeAdl = rig.hedgeIocCalls.length;
      rig.setReadHedgePosImpl(async () => ({ qty: -openQty, at: rig.now() }));

      // 1) 推送 HL 被动 ADL 卖出减仓 1.2 股 -> 立即触发 Lighter buy reduceOnly:true IOC 1.2 股！
      const adlFill: HlUserFillEvent = parseHlUserFillItem({
        tid: 91002,
        oid: 99999,
        coin: 'io:NVDA',
        px: '201.00',
        sz: '1.2',
        side: 'A',
        time: rig.now() + 50,
        dir: 'Auto-Deleveraging',
        startPosition: String(openQty),
      }, rig.now() + 50)!;
      assert.equal(adlFill.isAdl, true);

      await rig.engine.onHlUserFill(adlFill);
      // 重复推送同一 tid 必须 100% 幂等忽略
      await rig.engine.onHlUserFill(adlFill);
      await rig.engine.waitLiveIdle();

      assert.equal(rig.hedgeIocCalls.length, hedgesBeforeAdl + 1, 'ADL 同步减仓必须精确发送一笔对侧 IOC，重复 tid 零重发');
      const adlHedgeOrder = rig.hedgeIocCalls.at(-1)!.order;
      assert.equal(adlHedgeOrder.side, 'buy');
      assert.equal(adlHedgeOrder.reduceOnly, true);
      assert.equal(adlHedgeOrder.qty, 1.2);
      assert.equal(rig.engine.positions()[0]?.qty, Number((openQty - 1.2).toFixed(2)));
      const v1 = rig.engine.view({ touch: false });
      assert.equal(v1.liveStatus?.adlIncidents[0]?.status, 'done');
      assert.equal(v1.trades[0]?.reason, 'adl_sync');

      // 2) R3 失败路径：剩余 0.8 股再遭 ADL，但对侧 IOC 连续 0 成交直至达到 HL_ADL_MAX_ATTEMPTS (5 次) -> 必须有界停止并转 manual_review 人工确认！
      let failAttempts = 0;
      rig.setReadHedgePosImpl(async () => ({ qty: -0.8, at: rig.now() }));
      rig.setHedgePlaceImpl(async (venue, order) => {
        failAttempts++;
        rig.hedgeIocCalls.push({ venue, order });
        return { kind: 'done', filledQty: 0, avgPrice: null, note: 'IOC 未成交', iocMiss: true };
      });
      const adlFill2 = parseHlUserFillItem({
        tid: 91003,
        oid: 99998,
        coin: 'io:NVDA',
        px: '201.50',
        sz: '0.8',
        side: 'A',
        time: rig.now() + 100,
        dir: 'Auto-Deleveraging',
        startPosition: '0.8',
      }, rig.now() + 100)!;

      await rig.engine.onHlUserFill(adlFill2);
      await rig.engine.waitLiveIdle();

      assert.equal(failAttempts, HL_ADL_MAX_ATTEMPTS, 'L084：ADL 对侧同步减仓必须严格受限于独立重试上限');
      const v2 = rig.engine.view({ touch: false });
      const lastIncident = v2.liveStatus?.adlIncidents.at(-1);
      assert.equal(lastIncident?.status, 'manual_review');
      assert.equal(lastIncident?.tier, 3, '连续未成交时应已递进至第 3 档保护限价');
      assert.deepEqual(v2.liveStatus?.attentionPairs, ['lighter:NVDA|entropy:NVDA']);
    } finally {
      rig.cleanup();
    }
  });
});

describe('前端 M2 表单校验与参数同步（varlighter-maker-form.ts）', () => {
  test('allowLive=true 时开放 mode=live、整点防毒护盾与 BBO 微切片配置，allowLive 缺省保持 M1 门禁兼容', () => {
    assert.ok('fundingShieldThresholdBps' in FORM_LIMIT_RANGES);
    const cfg = parseMakerConfig(
      {
        on: true,
        mode: 'live',
        limits: { fundingShieldPolicy: 'widen', fundingShieldThresholdBps: 2.0 },
        pairs: {
          'lighter:BTC|hl:BTC': { ...DEFAULT_MAKER_PAIR, enabled: true, bboClip: true, notionalUsd: 600 },
        },
      },
      DEFAULT_MAKER_CONFIG,
      { allowLive: true },
    );
    const form = makerConfigToForm(cfg, []);
    assert.equal(form.mode, 'live');
    assert.equal(form.limits.fundingShieldPolicy, 'widen');
    assert.equal(form.pairs['lighter:BTC|hl:BTC']?.bboClip, true);

    assert.equal(parseMakerConfigForm(form).ok, false, '未传 allowLive 时须拦截 live 模式兼容 M1 测试');
    const parsedLive = parseMakerConfigForm(form, { allowLive: true });
    assert.equal(parsedLive.ok, true);
    if (parsedLive.ok) {
      assert.equal(parsedLive.value.mode, 'live');
      assert.equal(parsedLive.value.limits.fundingShieldPolicy, 'widen');
      assert.equal(parsedLive.value.limits.fundingShieldThresholdBps, 2.0);
      assert.equal(parsedLive.value.pairs['lighter:BTC|hl:BTC']?.bboClip, true);
    }
  });
});

describe('R3 Track-A 修复回归：减仓单豁免整点 pull 护盾、M2 多分片平仓拆单路由、host HTTP 写路径与 ADL 人工解锁 / HL 主盘凭据回退', () => {
  test('[P1-1] :58:30–:01:30 UTC 防毒护盾（policy=pull）对 role=close 被动减仓单豁免禁挂与闪撤（L084），同时仍闪撤 role=open 开仓单', () => {
    // 14:00:30 UTC（节后防毒窗口），slowFunding = +3.0 bps/h >= 1.5 bps/h -> sell 侧触发护盾
    const postWindowTs = Date.UTC(2026, 5, 15, 14, 0, 30);
    const eSpec = makeSpec('entropy', 1, 'NVDA', { mark: 200, fundingHourly: 0.0003 });
    const lSpec = makeSpec('lighter', 101, 'NVDA', { mark: 200, fundingHourly: 0 });
    const eBook = makeBook(199.90, 200.00, postWindowTs, 10, 50);
    const lBook = makeBook(200.30, 200.40, postWindowTs, 10, 50);
    const bFeat = {
      at: postWindowTs,
      src: postWindowTs - 2,
      bid: 200.05,
      ask: 200.15,
      microB: 200.10,
      imbB: 0,
      ofiScore: 0,
      velShortBps: 0,
      velLongBps: 0,
      volBps: 1.0,
    };

    // 空仓时 sell 侧为 role='open' -> 被 policy='pull' 禁挂
    const openEval = evaluateMakerSignal({
      now: postWindowTs,
      params: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5, exitEdgeBps: -5 },
      binance: bFeat,
      entropyDepth: eBook,
      lighterDepth: lBook,
      entropySrcMs: postWindowTs - 5,
      maxQuoteAgeMs: 5_000,
      maxEntropyLagMs: 1_000,
      basisEbBps: 0,
      entropySpec: eSpec,
      lighterSpec: lSpec,
      entropyMakerNetFeeBps: -0.1,
      lighterTakerFeeBps: 0,
      fundingShieldPolicy: 'pull',
      fundingShieldThresholdBps: 1.5,
      openPosition: null,
    });
    assert.equal(openEval.sellQuote, null, '空仓开空单在节后护盾窗口必须被 pull 拦截');

    // 持有多仓（openPosition.side === 'buy'）时 sell 侧为 role='close' (reduceOnly) -> 豁免 pull 禁挂！
    const closeEval = evaluateMakerSignal({
      now: postWindowTs,
      params: { ...DEFAULT_MAKER_PAIR, enabled: true, minEdgeBps: 0.5, exitEdgeBps: -5, maxHoldSec: 60 },
      binance: bFeat,
      entropyDepth: eBook,
      lighterDepth: lBook,
      entropySrcMs: postWindowTs - 5,
      maxQuoteAgeMs: 5_000,
      maxEntropyLagMs: 1_000,
      basisEbBps: 0,
      entropySpec: eSpec,
      lighterSpec: lSpec,
      entropyMakerNetFeeBps: -0.1,
      lighterTakerFeeBps: 0,
      fundingShieldPolicy: 'pull',
      fundingShieldThresholdBps: 1.5,
      openPosition: { side: 'buy', qty: 1.5, entryPriceE: 199.8, entryPriceL: 200.2, openedAt: postWindowTs - 120_000 },
    });
    assert.ok(closeEval.sellQuote !== null, 'L084：role=close 减仓挂单必须豁免整点 pull 禁挂防饥饿');
    assert.equal(closeEval.sellQuote?.role, 'close');

    // [#49 P1-1] 验证 0 <= holdRatio < 1.0（holdRatio = 0.5 与 0.8，含默认 safetySkewBps=1.0 与高偏移 2.5）下：
    // evaluateMakerSignal 生成的 role='close' 被动减仓单在下一拍调用 checkToxicCancelForOrder 必须 100% 通过（toxic=false），根除每拍「挂单 -> 秒撤 -> 重挂」死循环！
    for (const [ratioCase, skewCase] of [[0.5, 2.5], [0.8, 1.0], [0.8, 2.5]] as const) {
      const openedAtCase = postWindowTs - Math.round(ratioCase * 60_000);
      const pairParams = { ...DEFAULT_MAKER_PAIR, enabled: true, safetySkewBps: skewCase, minEdgeBps: 0.5, exitEdgeBps: -8, maxHoldSec: 60 };
      const evalCase = evaluateMakerSignal({
        now: postWindowTs,
        params: pairParams,
        binance: bFeat,
        entropyDepth: eBook,
        lighterDepth: lBook,
        entropySrcMs: postWindowTs - 5,
        maxQuoteAgeMs: 5_000,
        maxEntropyLagMs: 1_000,
        basisEbBps: 0,
        entropySpec: eSpec,
        lighterSpec: lSpec,
        entropyMakerNetFeeBps: -0.1,
        lighterTakerFeeBps: 0,
        slowFundingHourly: 0.0004,
        hedgeFundingHourly: 0,
        fundingShieldPolicy: 'pull',
        fundingShieldThresholdBps: 1.5,
        openPosition: { side: 'buy', qty: 1.5, entryPriceE: 199.8, entryPriceL: 200.2, openedAt: openedAtCase },
      });
      assert.ok(evalCase.sellQuote !== null, `holdRatio=${ratioCase}, safetySkewBps=${skewCase} 下应正常产出 role=close 卖挂单`);
      const nextTickToxic = checkToxicCancelForOrder(
        'sell',
        evalCase.sellQuote!.quotePrice,
        evalCase.predFairE!,
        bFeat,
        pairParams,
        undefined,
        {
          role: 'close',
          holdRatio: ratioCase,
          now: postWindowTs,
          slowFundingHourly: 0.0004,
          hedgeFundingHourly: 0,
          fundingShieldPolicy: 'pull',
          fundingShieldThresholdBps: 1.5,
        },
      );
      assert.equal(
        nextTickToxic.toxic,
        false,
        `[#49 P1-1] holdRatio=${ratioCase}, safetySkewBps=${skewCase} 在簿减仓单不得被误判毒流秒撤：${nextTickToxic.reason ?? ''}`,
      );
    }
  });

  test('[P0-1] & [P1-2] M2 实盘跨双分片 [101, 102] BBO 微切片建仓后按各分片实仓精确拆单 reduceOnly 平仓，且经 host routePage 驱动 maker/close、maker/clear-attention 与 HL 凭据回退', async () => {
    const shards = [101, 102];
    let shardRr = 0;
    const boundByClient = new Map<number, number>();
    const shardPositions = new Map<number, number>([[101, 0], [102, 0]]);
    const placedShards: Array<{ accountIndex: number; side: string; qty: number; reduceOnly: boolean }> = [];

    const shardedHedgeTrader: MakerLiveHedgeTrader = {
      boundAccountOf: cid => boundByClient.get(cid) ?? null,
      async place(order) {
        const chosen = order.accountIndex ?? shards[shardRr++ % shards.length]!;
        boundByClient.set(order.clientId, chosen);
        const cur = shardPositions.get(chosen) ?? 0;
        if (order.reduceOnly) {
          // 模拟真实 Lighter 分片校验：若落入空仓分片，reduceOnly 直接 0 成交拒单！
          if ((order.side === 'buy' && !(cur < -1e-9)) || (order.side === 'sell' && !(cur > 1e-9))) {
            return { kind: 'done', filledQty: 0, avgPrice: null, note: `分片 ${chosen} 无反方向持仓，reduceOnly 拒单`, rejected: true };
          }
        }
        const delta = order.side === 'buy' ? order.qty : -order.qty;
        shardPositions.set(chosen, Number((cur + delta).toFixed(4)));
        placedShards.push({ accountIndex: chosen, side: order.side, qty: order.qty, reduceOnly: order.reduceOnly });
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok', confirmAt: rig.now(), confirmSource: 'sync' };
      },
      async resolve(order) {
        return { kind: 'done', filledQty: order.qty, avgPrice: order.limit, note: 'ok' };
      },
    };

    const rig = createLiveTestRig({ hedgeTraders: { lighter: shardedHedgeTrader } });
    try {
      rig.engine.updateConfig({
        on: true,
        mode: 'live',
        pairs: {
          'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 400, minEdgeBps: 0.5 },
        },
      });
      // ALO 挂单分两笔部分成交 -> 第 1 笔快腿 IOC 落入分片 101，第 2 笔轮转落入分片 102
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const alo1 = rig.placedAloCalls[0]!;
      const part1 = Number((alo1.order.qty * 0.4).toFixed(2));
      const part2 = Number((alo1.order.qty - part1).toFixed(2));
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 95001, oid: 50001, cloid: alo1.cloid, coin: 'io:NVDA', px: String(alo1.order.limit), sz: String(part1), side: 'B', time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();

      rig.advanceClock(500);
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 95002, oid: 50001, cloid: alo1.cloid, coin: 'io:NVDA', px: String(alo1.order.limit), sz: String(part2), side: 'B', time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();

      const held = rig.engine.positions()[0]!;
      assert.equal(held.qty, alo1.order.qty, '两笔分片对冲合并进同一持仓并记录各分片归属');
      assert.ok((shardPositions.get(101) ?? 0) < 0 && (shardPositions.get(102) ?? 0) < 0, '两分片各自持有独立 Lighter 空仓');

      // 调用 closeLivePosition 紧急平仓 -> 快腿必须按 101 与 102 各自分片持仓拆成两笔带 accountIndex 的 reduceOnly 单全部平回 0！
      const unwound = await rig.engine.closeLivePosition('lighter:NVDA|entropy:NVDA', 'manual');
      await rig.engine.waitLiveIdle();
      assert.equal(unwound.ok, true, `跨分片持仓紧急平仓必须 100% 路由原分片成功：${unwound.note}`);
      assert.equal(shardPositions.get(101), 0);
      assert.equal(shardPositions.get(102), 0);
      assert.equal(rig.engine.positions().length, 0);

      // 再建一笔仓位，触发慢腿 ADL 且对侧失败进入 manual_review：验证慢腿 qty 已同步扣减 adlQty，且 clearLiveAttention 同时结清 manual_review adlIncidents！
      rig.advanceClock(2_000);
      rig.engine.tick();
      await rig.engine.waitLiveIdle();
      const alo3 = rig.placedAloCalls.at(-1)!;
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 95003, oid: 50001 + rig.placedAloCalls.indexOf(alo3), cloid: alo3.cloid, coin: 'io:NVDA', px: String(alo3.order.limit), sz: String(alo3.order.qty), side: 'B', time: rig.now(),
      }, rig.now())!);
      await rig.engine.waitLiveIdle();
      const fullQty = alo3.order.qty;

      // 让快腿 IOC 模拟未成交以触发 ADL manual_review（慢腿仅部分 ADL 40%）
      const origPlace = shardedHedgeTrader.place;
      shardedHedgeTrader.place = async () => ({ kind: 'done', filledQty: 0, avgPrice: null, note: 'miss', iocMiss: true });
      const partialAdlQty = Number((fullQty * 0.4).toFixed(2));
      await rig.engine.onHlUserFill(parseHlUserFillItem({
        tid: 95004, oid: 99991, coin: 'io:NVDA', px: '201.0', sz: String(partialAdlQty), side: 'A', time: rig.now() + 20, dir: 'Auto-Deleveraging', startPosition: String(fullQty),
      }, rig.now() + 20)!);
      await rig.engine.waitLiveIdle();
      shardedHedgeTrader.place = origPlace;

      const posAfterAdlFail = rig.engine.positions()[0]!;
      assert.equal(posAfterAdlFail.qty, Number((fullQty - partialAdlQty).toFixed(2)), '[P1-2] ① 慢腿已发生的 ADL 数量即使对侧未满成也必须从慢腿预期实仓扣减');
      assert.equal(rig.engine.view({ touch: false }).liveStatus?.adlIncidents.at(-1)?.status, 'manual_review');

      await rig.engine.clearLiveAttention('lighter:NVDA|entropy:NVDA');
      const vCleared = rig.engine.view({ touch: false });
      assert.deepEqual(vCleared.liveStatus?.attentionPairs, []);
      assert.equal(vCleared.liveStatus?.adlIncidents.some(a => a.status !== 'done'), false, '[P1-2] ① clearLiveAttention 必须同步结清 manual_review 的 adlIncidents 防永久阻塞');
    } finally {
      rig.cleanup();
    }

    // 验证 host.ts routePage HTTP 写路径（maker/close、maker/clear-attention、live/keys hl 独立录入与主 Entropy 回退）
    const hostDir = mkdtempSync(join(tmpdir(), 'tp-host-m2-'));
    const hostStore = openVarLighterStore(join(hostDir, 'varlighter.sqlite'));
    const keysStore = createLiveKeysStore(hostDir);
    const entAddr = '0x1111111111111111111111111111111111111111';
    const hlSubAddr = '0x2222222222222222222222222222222222222222';
    const priv = `0x${'22'.repeat(32)}`;
    keysStore.set('entropy', { address: entAddr, privateKey: priv });
    assert.equal(effectiveEntropyKey('hl', keysStore.read().keys)?.address, entAddr, '[P1-2] ② 未单独配置 hl 时必须回退复用主 entropy 凭据');

    const fullEngine = createVarLighterEngine({
      store: hostStore,
      liveKeys: keysStore,
      now: () => Date.now(),
      monoNow: () => Date.now(),
      log: () => {},
      quoter: { quote: async () => ({ bid: 1, ask: 1, t: Date.now() }) } as never,
      fetchImpl: async (_url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.type === 'userRole') {
          if (String(body.user ?? '').toLowerCase() === hlSubAddr) {
            return Response.json({ role: 'subAccount', data: { master: entAddr } });
          }
          return Response.json({ role: 'agent', data: { user: entAddr } });
        }
        if (body.type === 'extraAgents') {
          const { addressOf } = await import('../src/aster/eip712.ts');
          return Response.json([{ name: 'bot', address: addressOf(priv), validUntil: 4_102_444_800_000 }]);
        }
        if (body.type === 'subAccounts') return Response.json([{ subAccountUser: hlSubAddr }]);
        return Response.json({ listings: [] });
      },
    });
    try {
      const views = varLighterViews({ engine: fullEngine, error: null });
      const resHlKey = await routePage(views, {
        method: 'POST',
        path: 'live/keys',
        query: [],
        body: { venue: 'hl', address: hlSubAddr, master: entAddr, privateKey: priv },
      }, () => {});
      assert.equal(resHlKey.status, 200, `POST live/keys venue=hl 应成功录入：${JSON.stringify(resHlKey.body)}`);
      assert.equal(effectiveEntropyKey('hl', keysStore.read().keys)?.address, hlSubAddr);

      const resClear = await routePage(views, {
        method: 'POST',
        path: 'maker/clear-attention',
        query: [],
        body: { pairKey: 'lighter:BTC|hl:BTC' },
      }, () => {});
      assert.equal(resClear.status, 200);

      const resClose = await routePage(views, {
        method: 'POST',
        path: 'maker/close',
        query: [],
        body: { pairKey: 'lighter:BTC|hl:BTC', reason: 'manual' },
      }, () => {});
      assert.equal(resClose.status, 200);

      const resDmGet = await routePage(views, { method: 'GET', path: 'double-maker', query: [] }, () => {});
      assert.equal(resDmGet.status, 200);
      const resDmCfg = await routePage(views, { method: 'POST', path: 'double-maker/config', query: [], body: { enabled: false } }, () => {});
      assert.equal(resDmCfg.status, 200);
    } finally {
      fullEngine.close();
      try { hostStore.close(); } catch { /* fullEngine.close() 已关库 */ }
      rmSync(hostDir, { recursive: true, force: true });
    }
  });
});
