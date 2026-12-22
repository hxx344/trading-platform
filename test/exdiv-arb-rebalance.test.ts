import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ContractError, type AccountBinding, type AccountSnapshot } from '../src/contracts.ts';
import type { AccountBalanceSnapshot } from '../src/connector.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { computeNyCutoffUtcMs } from '../src/exdiv-arb/calendar.ts';
import {
  createExDivReplay as createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome,
} from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { KORU_BASELINE_SHARES, KORU_EVENT_ID } from '../src/exdiv-arb/koru-monitor.ts';
import { createExDivMarketFeed, type ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import {
  effectiveLegQuoteAt,
  type ExDivEvent, type ExDivEventQuote, type ExDivJob, type ExDivLegQuote, type ExDivPosition, type KoruRebalanceConfig,
} from '../src/exdiv-arb/types.ts';
import type { ModuleRequest } from '../src/module-routes.ts';

const signal = new AbortController().signal;

const OIL_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'oil-bn-koru',
  accountMode: 'standard',
  credentialVersion: 1,
};

function makeFakeHlClient(): HlXyzClient {
  return {
    async info() { return {}; },
    async placeIocOrder(params) {
      return { outcome: 'filled', filledQty: String(params.size), avgPrice: String(params.price), remoteOrderId: 'hl-1', error: null };
    },
    async reconcileOrder() {
      return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'not found' };
    },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 5000, withdrawableUsd: 4000, positions: [] }; },
  };
}

interface QuoteSpec {
  koruMid: number;
  koruIndex: number | undefined;
  koruFunding: number;
  koruAgeMs: number;
  ewyMid: number;
  ewyIndex: number | undefined;
  ewyFunding: number;
  ewyAgeMs: number;
  ewyStepSize: string;
  ewyBookSizePerLevel: number;
}

function makeRebalanceHarness(t: TestContext, initNowMs = Date.UTC(2026, 11, 16, 20, 40, 0)) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-rebalance-'));
  let clock = initNowMs;
  const now = () => clock;
  let store = openExDivStore(dataDir, now);
  t.after(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dataDir, { recursive: true, force: true });
  });

  const hlClient = makeFakeHlClient();
  const credentials = { apiKey: 'koru-bn-key-1234567890', apiSecret: 'koru-bn-sec-1234567890' };
  const accounts = createExDivAccounts({
    dataDir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: credentials,
    hlClient,
  });

  const quoteSpec: QuoteSpec = {
    koruMid: 5.98,
    koruIndex: 6.0,
    koruFunding: 0,
    koruAgeMs: 1_000,
    ewyMid: 120.0,
    ewyIndex: 120.0,
    ewyFunding: 0,
    ewyAgeMs: 1_000,
    ewyStepSize: '0.01',
    ewyBookSizePerLevel: 1000,
  };

  const buildKoruQuote = (): ExDivLegQuote => ({
    venue: 'binance',
    symbol: 'KORUUSDT',
    bid: quoteSpec.koruMid - 0.01,
    ask: quoteSpec.koruMid + 0.01,
    mid: quoteSpec.koruMid,
    markPrice: quoteSpec.koruMid,
    ...(quoteSpec.koruIndex !== undefined ? { indexPrice: quoteSpec.koruIndex } : {}),
    fundingRate: quoteSpec.koruFunding,
    fundingIntervalHours: 8,
    nextFundingTimeMs: clock + 3_600_000,
    volume24hUsd: 40_000_000,
    openInterestUsd: null,
    bids: [{ price: quoteSpec.koruMid - 0.01, size: 100_000 }],
    asks: [{ price: quoteSpec.koruMid + 0.01, size: 100_000 }],
    stepSize: '0.1',
    tickSize: '0.001',
    minQty: '0.1',
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt: clock - quoteSpec.koruAgeMs,
  });

  const buildEwyQuote = (): ExDivLegQuote => ({
    venue: 'binance',
    symbol: 'EWYUSDT',
    bid: quoteSpec.ewyMid - 0.02,
    ask: quoteSpec.ewyMid + 0.02,
    mid: quoteSpec.ewyMid,
    markPrice: quoteSpec.ewyMid,
    ...(quoteSpec.ewyIndex !== undefined ? { indexPrice: quoteSpec.ewyIndex } : {}),
    fundingRate: quoteSpec.ewyFunding,
    fundingIntervalHours: 8,
    nextFundingTimeMs: clock + 3_600_000,
    volume24hUsd: 200_000_000,
    openInterestUsd: null,
    bids: [{ price: quoteSpec.ewyMid - 0.02, size: quoteSpec.ewyBookSizePerLevel }],
    asks: [{ price: quoteSpec.ewyMid + 0.02, size: quoteSpec.ewyBookSizePerLevel }],
    stepSize: quoteSpec.ewyStepSize,
    tickSize: '0.01',
    minQty: quoteSpec.ewyStepSize,
    minNotional: 5,
    szDecimals: null,
    hlAssetId: null,
    receivedAt: clock - quoteSpec.ewyAgeMs,
  });

  const feed: ExDivMarketFeed = {
    async refreshEvents(events) {
      const m = new Map<string, ExDivEventQuote>();
      for (const e of events) {
        if (e.id === KORU_EVENT_ID) {
          m.set(e.id, {
            eventId: e.id,
            leg1: buildKoruQuote(),
            leg2: buildEwyQuote(),
            fetchedAt: clock,
            stale: false,
            error: null,
          });
        }
      }
      return m;
    },
    async fetchEventQuote(event: ExDivEvent) {
      return {
        eventId: event.id,
        leg1: buildKoruQuote(),
        leg2: buildEwyQuote(),
        fetchedAt: clock,
        stale: false,
        error: null,
      };
    },
    async fetchBinanceQuote(symbol: string) {
      return symbol === 'KORUUSDT' ? buildKoruQuote() : buildEwyQuote();
    },
    getCachedQuote(eventId: string) {
      if (eventId !== KORU_EVENT_ID) return null;
      return {
        eventId,
        leg1: buildKoruQuote(),
        leg2: buildEwyQuote(),
        fetchedAt: clock,
        stale: false,
        error: null,
      };
    },
    getCachedBinanceQuote(symbol: string) {
      if (symbol === 'KORUUSDT') return buildKoruQuote();
      if (symbol === 'EWYUSDT') return buildEwyQuote();
      return null;
    },
    async resolveHlXyzAsset() {
      return { assetId: 110_001, szDecimals: 2 };
    },
    async resolveBinanceRule() {
      return { stepSize: quoteSpec.ewyStepSize, tickSize: '0.01', minQty: quoteSpec.ewyStepSize, minNotional: 5 };
    },
  };

  type PlaceCall = Parameters<ExDivBinanceAdapter['placeIoc']>[0];
  type QueryCall = Parameters<ExDivBinanceAdapter['queryOrder']>[0];
  const placed: PlaceCall[] = [];
  const queried: QueryCall[] = [];
  const alerts: Array<{ category: string; text: string }> = [];

  const remoteState = {
    koruShortQty: 1000,
    koruLongQty: 0,
    ewyLongQty: 140,
    ewyShortQty: 0,
    openOrders: [] as AccountSnapshot['openOrders'],
    extraPositions: [] as AccountSnapshot['positions'],
    onSnapshot: null as null | ((symbols: readonly string[]) => void | Promise<void>),
    availableMarginUsd: 25_000 as number | null,
    snapshotError: null as Error | null,
    balanceError: null as Error | null,
    externalConflicts: [] as string[],
  };

  const api = {
    place: async (p: PlaceCall): Promise<LegFillOutcome> => {
      p.beforeSend();
      const fillPx = quoteSpec.ewyMid;
      const qtyNum = Number(p.quantity);
      if (p.side === 'long') remoteState.ewyLongQty = Number((remoteState.ewyLongQty + qtyNum).toFixed(4));
      else remoteState.ewyLongQty = Math.max(0, Number((remoteState.ewyLongQty - qtyNum).toFixed(4)));
      return {
        status: 'filled',
        filledQty: p.quantity,
        avgPrice: String(fillPx),
        remoteOrderId: 'bn-' + p.clientOrderId,
        error: null,
      };
    },
    query: async (_p: QueryCall): Promise<LegFillOutcome> => ({
      status: 'uncertain',
      filledQty: '0',
      avgPrice: null,
      remoteOrderId: null,
      error: 'not found',
    }),
  };

  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(p) {
      placed.push(p);
      return await api.place(p);
    },
    async queryOrder(p) {
      queried.push(p);
      return await api.query(p);
    },
    async readAccountSnapshot({ symbols }) {
      if (remoteState.onSnapshot) await remoteState.onSnapshot(symbols);
      if (remoteState.snapshotError) throw remoteState.snapshotError;
      const positions: AccountSnapshot['positions'] = [];
      if (symbols.includes('KORUUSDT')) {
        if (remoteState.koruShortQty > 0) positions.push({ symbol: 'KORUUSDT', side: 'short', quantity: String(remoteState.koruShortQty) });
        if (remoteState.koruLongQty > 0) positions.push({ symbol: 'KORUUSDT', side: 'long', quantity: String(remoteState.koruLongQty) });
      }
      if (symbols.includes('EWYUSDT')) {
        if (remoteState.ewyLongQty > 0) positions.push({ symbol: 'EWYUSDT', side: 'long', quantity: String(remoteState.ewyLongQty) });
        if (remoteState.ewyShortQty > 0) positions.push({ symbol: 'EWYUSDT', side: 'short', quantity: String(remoteState.ewyShortQty) });
      }
      for (const extra of remoteState.extraPositions) {
        if (symbols.includes(extra.symbol)) positions.push(extra);
      }
      return {
        venue: 'binance',
        accountId: OIL_BINDING.accountId,
        positionModes: Object.fromEntries(symbols.map(s => [s, 'one-way' as const])),
        positions,
        openOrders: [...remoteState.openOrders],
        receivedAt: clock,
      };
    },
    async readAccountBalance() {
      if (remoteState.balanceError) throw remoteState.balanceError;
      const snap: AccountBalanceSnapshot = {
        venue: 'binance',
        accountId: OIL_BINDING.accountId,
        currency: 'USDT',
        equity: '50000',
        available: remoteState.availableMarginUsd === null ? null : String(remoteState.availableMarginUsd),
        walletBalance: '50000',
        unrealizedPnl: '0',
        initialMargin: '2000',
        maintMargin: '200',
        usdt: null,
        receivedAt: clock,
      };
      return snap;
    },
  };

  const start = () => createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    binanceAdapter,
    now,
    externalOilConflicts: () => remoteState.externalConflicts,
    remoteOilConflicts: async () => [],
    notify: (category, text) => alerts.push({ category, text }),
  });

  let engine = start();
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', maxSingleNotionalUsd: 20_000 } }, 'init-live', 's1');

  let cfgReqSeq = 0;
  function updateConfig(patch: Partial<KoruRebalanceConfig>) {
    const cur = store.getKoruRebalanceConfig();
    return engine.saveKoruRebalanceConfig(
      { expectedRevision: cur.revision, config: patch },
      `cfg-${++cfgReqSeq}`,
      's1',
    );
  }

  function seedPosition(overrides: Partial<ExDivPosition> = {}): ExDivPosition {
    const pos: ExDivPosition = {
      id: overrides.id ?? 'exp-koru-live-1',
      revision: overrides.revision ?? 0,
      eventId: KORU_EVENT_ID,
      eventName: 'KORU 3x 多韩国 / EWY 对冲',
      path: 'A',
      mode: 'live',
      status: 'open',
      leg1Venue: 'binance',
      leg1Symbol: 'KORUUSDT',
      leg1Side: 'short',
      leg1Qty: '1000',
      leg1EntryPrice: 5.8,
      leg1ClosePrice: null,
      leg2Venue: 'binance',
      leg2Symbol: 'EWYUSDT',
      leg2Side: 'long',
      leg2Qty: '140',
      leg2EntryPrice: 120,
      leg2ClosePrice: null,
      notionalLeg1Usd: 5800,
      initialLeg2NotionalUsd: 17_400,
      mergedSlices: 1,
      estimatedPnlUsd: 200,
      realizedPnlUsd: null,
      attentionReason: null,
      openedAt: clock - 3_600_000,
      closedAt: null,
      updatedAt: clock - 3_600_000,
      ...overrides,
    };
    store.upsertPosition(pos);
    if (pos.mode === 'live') {
      const bnKey = createHash('sha256')
        .update(JSON.stringify(['oil', OIL_BINDING.accountId, OIL_BINDING.accountMode, OIL_BINDING.environment, credentials.apiKey]))
        .digest('hex')
        .slice(0, 32);
      store.saveAccountKey('binance', bnKey);
    }
    return pos;
  }

  function seedFreshHoldings(sharesOutstanding = KORU_BASELINE_SHARES, fetchedAt = clock - 60_000) {
    store.setMeta('koru_holdings_cache', JSON.stringify({
      tradeDate: '2026-12-16',
      sharesOutstanding,
      physicalEwyShares: 3_122_750,
      physicalEwyMarketValueUsd: 377_228_200,
      physicalEwyWeightPct: 55.12,
      fetchedAt,
    }));
    engine = start();
  }

  return {
    get engine() { return engine; },
    get store() { return store; },
    feed, now,
    quoteSpec,
    remoteState,
    api,
    placed,
    queried,
    alerts,
    credentials,
    setClock(ms: number) { clock = ms; },
    advanceClock(ms: number) { clock += ms; },
    updateConfig,
    seedPosition,
    seedFreshHoldings,
    restart() {
      store.close();
      store = openExDivStore(dataDir, now);
      engine = start();
    },
  };
}

function fundingHarness(t: TestContext) {
  const h = makeRebalanceHarness(t, Date.UTC(2026, 11, 16, 20, 31));
  const http = { directory: null as unknown, attempts: 0, koruIndex: 6 };
  const feed = createExDivMarketFeed({
    now: h.now,
    async fetchImpl(url) {
      const { pathname, searchParams } = new URL(url);
      const ewy = searchParams.get('symbol') === 'EWYUSDT';
      const index = ewy ? 120 : http.koruIndex;
      switch (pathname) {
        case '/fapi/v1/exchangeInfo':
          return Response.json({ symbols: ['KORUUSDT', 'EWYUSDT'].map(symbol => ({ symbol, filters: [
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
          ] })) });
        case '/fapi/v1/fundingInfo':
          http.attempts++;
          return http.directory === null ? new Response('err', { status: 503 }) : Response.json(http.directory);
        case '/fapi/v1/depth':
          return Response.json({ E: h.now() - 11, bids: [[index - 0.01, 100]], asks: [[index + 0.01, 100]] });
        case '/fapi/v1/premiumIndex':
          return Response.json({ time: h.now() - 7, indexPrice: index, markPrice: index, lastFundingRate: ewy ? '0.0005' : '0' });
        case '/fapi/v1/ticker/24hr': return Response.json({ quoteVolume: '100000000' });
        default: throw Error('unexpected ' + pathname);
      }
    },
  });
  Object.assign(h.feed, feed);
  h.seedPosition();
  h.updateConfig({ enabled: true, pauseAddAboveDailyFundingBp: 75, maxOrderNotionalUsd: 2000 });
  const market = () => h.engine.stateView().koruMonitor!.market;
  return { ...h, http, market, evaluate: () => h.engine.evaluateKoruAutoRebalance(signal) };
}

test('#267 冷启动 503 和非法周期不按 8h 放行，恢复后 4h 日化 90bp 超过 75bp', async t => {
  const h = fundingHarness(t);
  for (const bad of [null, 0, -1, 'bad', 1.5, 25]) {
    h.http.directory = bad === null ? null : [{ symbol: 'EWYUSDT', fundingIntervalHours: bad }];
    const blocked = await h.evaluate();
    assert.equal(blocked.outcome, 'blocked_funding');
    assert.match(blocked.message!, /资金费周期/);
    assert.equal(h.market().quoteFresh, true);
    assert.equal(h.market().syntheticFundingCostBp, 15);
    assert.equal(h.market().dailySyntheticFundingCostBp, null);
    const quote = h.feed.getCachedBinanceQuote!('EWYUSDT')!;
    assert.equal(quote.fundingIntervalHours, null);
    assert.equal(quote.bookReceivedAt, h.now() - 11);
    assert.equal(quote.indexReceivedAt, h.now() - 7);
    assert.equal(h.placed.length, 0);
    h.advanceClock(61_000);
  }
  const preview = await h.engine.previewRebalance({}, signal);
  assert(preview.warnings.some(w => w.includes('资金费周期')));
  h.engine.evaluateKoruAlerts();
  assert(!h.alerts.some(a => a.text.includes('合成资金费飙升')));
  h.http.directory = [{ symbol: 'EWYUSDT', fundingIntervalHours: 4 }];
  const expensive = await h.evaluate();
  assert.equal(expensive.outcome, 'blocked_funding');
  assert.equal(h.market().ewyFundingIntervalHours, 4);
  assert.equal(h.market().koruFundingIntervalHours, 8);
  assert.equal(h.market().dailySyntheticFundingCostBp, 90);
  assert.match(expensive.message!, /90\.0 bp.*75 bp/);
  h.engine.evaluateKoruAlerts();
  assert(h.alerts.some(a => /合成资金费飙升.*日化净付 90\.0 bp/.test(a.text)));
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, null);
});

test('#267 有效空表为 8h，目录过期后持续失败拒绝加多，明确 8h 恢复为 45bp', async t => {
  const h = fundingHarness(t);
  h.http.directory = [];
  const event = h.store.getEvent(KORU_EVENT_ID)!;
  const sample = () => h.feed.refreshEvents([event], signal);
  await sample();
  assert.equal(h.market().dailySyntheticFundingCostBp, 45);
  h.advanceClock(600_000 - 1000);
  await sample();
  assert.equal(h.http.attempts, 1);
  h.advanceClock(1000);
  assert.equal(h.market().quoteFresh, true);
  assert.equal(h.market().dailySyntheticFundingCostBp, null);
  assert.equal(h.feed.getCachedQuote(event.id)?.leg2?.fundingIntervalHours, null);
  const pricing = h.engine.stateView().events.find(r => r.event.id === event.id)!.pricing;
  assert.equal(pricing.executable, false);
  assert(pricing.blockReasons.some(reason => reason.includes('资金费周期')));
  h.http.directory = null;
  for (let i = 0; i < 2; i++) {
    assert.equal((await h.evaluate()).outcome, 'blocked_funding');
    assert.equal(h.market().dailySyntheticFundingCostBp, null);
    assert.equal(h.placed.length, 0);
    h.advanceClock(61_000);
  }
  h.http.directory = [{ symbol: 'EWYUSDT', fundingIntervalHours: 8 }];
  assert.equal((await h.evaluate()).outcome, 'completed');
  assert.equal(h.market().dailySyntheticFundingCostBp, 45);
  assert.equal(h.placed.length, 1);
  assert.equal(h.placed[0]!.reduceOnly, false);
});

test('#267 核仓跨过目录有效期，保留新鲜盘口且零发单', async t => {
  const h = fundingHarness(t);
  h.http.directory = [];
  await h.feed.fetchBinanceQuote!('EWYUSDT', signal);
  h.advanceClock(599_500);
  h.remoteState.onSnapshot = () => { h.advanceClock(500); };
  assert.equal((await h.evaluate()).outcome, 'blocked_funding');
  assert.equal(h.market().quoteFresh, true);
  assert.equal(h.placed.length, 0);
});

test('#267 临发跨过周期目录有效期，beforeSend 拒绝本次加多', async t => {
  const h = fundingHarness(t);
  h.http.directory = [];
  await h.feed.fetchBinanceQuote!('EWYUSDT', signal);
  h.advanceClock(599_500);
  let sent = 0;
  const place = h.api.place;
  h.api.place = async p => {
    h.advanceClock(500);
    try { p.beforeSend(); }
    catch (err) {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: (err as Error).message };
    }
    sent++;
    return place(p);
  };
  const result = await h.evaluate();
  assert.equal(result.outcome, 'failed');
  assert.match(result.message!, /资金费周期/);
  assert.equal(sent, 0);
  assert.equal(h.remoteState.ewyLongQty, 140);
});

test('#267 第一笔加多成交后重新取双腿资金费，目录失效时停止后续拆单', async t => {
  const h = fundingHarness(t);
  h.updateConfig({ maxOrderNotionalUsd: 600, maxSlicesPerRound: 5 });
  h.http.directory = [];
  await h.feed.fetchBinanceQuote!('EWYUSDT', signal);
  h.advanceClock(599_500);
  const place = h.api.place;
  h.api.place = async p => {
    const receipt = await place(p);
    h.advanceClock(500);
    h.http.directory = null;
    return receipt;
  };
  const result = await h.evaluate();
  assert.equal(result.outcome, 'partial_stopped');
  assert.match(result.message!, /第 2 笔资金费周期/);
  assert.equal(h.placed.length, 1);
  assert.equal(Number(result.position!.leg2Qty), h.remoteState.ewyLongQty);
});

test('#267 资金费目录不可用时仍可只减', async t => {
  const h = fundingHarness(t);
  h.http.koruIndex = 5;
  assert.equal((await h.evaluate()).outcome, 'completed');
  assert.equal(h.placed.length, 1);
  assert.equal(h.placed[0]!.reduceOnly, true);
});

test('常规收盘窗、12/24 提前收盘窗触发自动加多；休市/窗外/过切价拦截；当日锁与全零成交有限重试', async t => {
  const h = makeRebalanceHarness(t);
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140', initialLeg2NotionalUsd: 18_000 });
  h.remoteState.koruShortQty = 1000;
  h.remoteState.ewyLongQty = 140;
  h.updateConfig({ enabled: true, maxOrderNotionalUsd: 2000, maxSlicesPerRound: 5 });

  // 1. 窗外（2026-12-16 15:15 ET = 20:15 UTC，距收盘 45m > 30m）→ 不发单
  h.setClock(Date.UTC(2026, 11, 16, 20, 15, 0));
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);

  // 2. 过晚窗外（15:57 ET = 20:57 UTC，距收盘 3m < 5m）→ 不发单
  h.setClock(Date.UTC(2026, 11, 16, 20, 57, 0));
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);

  // 3. 休市日（2026-12-25 圣诞节 15:40 ET）→ 不发单
  h.setClock(Date.UTC(2026, 11, 25, 20, 40, 0));
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);

  // 4. 过除息切价时刻（2026-12-29 01:00 UTC 之后）→ 不发单
  h.setClock(computeNyCutoffUtcMs('2026-12-29') + 60_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);

  // 5. 常规收盘窗（2026-12-16 15:40 ET = 20:40 UTC）：先测试全零成交不锁当日且最多 2 次、间隔 >= 60s
  const win16 = Date.UTC(2026, 11, 16, 20, 40, 0);
  h.setClock(win16);
  const origPlace = h.api.place;
  h.api.place = async () => ({ status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'ioc zero' });

  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 1);
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, null);
  assert.equal(h.store.getKoruRebalanceState().zeroFillAttempts?.count, 1);
  assert.equal(h.store.getPosition('exp-koru-live-1')?.status, 'open');

  // 30 秒内节流不重试
  h.setClock(win16 + 30_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 1);

  // 65 秒后第 2 次重试仍零成交 → 达上限 2 次，之后不再重试
  h.setClock(win16 + 65_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 2);
  assert.equal(h.store.getKoruRebalanceState().zeroFillAttempts?.count, 2);

  h.setClock(win16 + 200_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 2);

  // 6. 12/24 平安夜提前收盘窗（12:40 ET = 17:40 UTC，距 13:00 ET 收盘 20m）：正常成交 + 锁定当日 lastAutoNyDate
  h.api.place = origPlace;
  const win24 = Date.UTC(2026, 11, 24, 17, 40, 0);
  h.setClock(win24);
  await h.engine.evaluateKoruAutoRebalance(signal);
  // target = 1000 * 6 * 3 = 18000, current = 140 * 120 = 16800, delta = +1200 (+10 股 EWY)
  assert.equal(h.placed.length, 3);
  assert.equal(h.placed[2]!.symbol, 'EWYUSDT');
  assert.equal(h.placed[2]!.side, 'long');
  assert.equal(h.placed[2]!.reduceOnly, false);
  assert.equal(h.placed[2]!.quantity, '10');
  const posAfter = h.store.getPosition('exp-koru-live-1')!;
  assert.equal(posAfter.status, 'open');
  assert.equal(posAfter.leg2Qty, '150');
  assert.equal(posAfter.leg1Qty, '1000'); // KORU 空单不变
  assert.equal(posAfter.initialLeg2NotionalUsd, 18_000); // 基准不变
  const st24 = h.store.getKoruRebalanceState();
  assert.equal(st24.lastAutoNyDate, '2026-12-24');
  assert.equal(st24.lastAutoOutcome, 'completed');
  assert.ok(h.alerts.some(a => a.category === 'exdiv-arb-progress' && a.text.includes('自动调仓完成')));

  // 同交易日内再次波动超死区也不再自动执行（每日最多 1 次）
  h.quoteSpec.koruIndex = 6.5;
  h.setClock(win24 + 120_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 3);
});

test('缺新鲜 indexPrice 严格拒绝（不回退 mid/markPrice）与死区过滤（skipped_hold）', async t => {
  const h = makeRebalanceHarness(t);
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
  h.updateConfig({ enabled: true });

  // 1. 缺 indexPrice：自动记 skipped_index，手动预览返 409 index_unavailable
  h.quoteSpec.koruIndex = undefined;
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'skipped_index');
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );

  // 2. 盘口陈旧（> maxQuoteAgeMs）：同样拒绝
  h.quoteSpec.koruIndex = 6.0;
  h.quoteSpec.ewyAgeMs = 60_000;
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );

  // 3. 死区内（149 股 EWY = $17,880 vs 目标 $18,000 → delta $120 < $500 且 drift 0.67% < 2%）：自动 skipped_hold
  h.quoteSpec.ewyAgeMs = 1_000;
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '149' });
  h.remoteState.ewyLongQty = 149;
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'skipped_hold');
});

test('跌市减多 EWY（reduceOnly）无视全部加多护栏，且严格钳制保留至少 1*stepSize 防归零/反手', async t => {
  const h = makeRebalanceHarness(t);
  // 构造极端不利的加多条件：保证金 0、贴水 95%、日化资金费 200 bp、名义已超上限
  h.seedFreshHoldings(KORU_BASELINE_SHARES);
  h.quoteSpec.koruMid = 4.0;
  h.quoteSpec.koruIndex = 5.0; // target EWY = 1000 * 5 * 3 = 15,000
  h.quoteSpec.koruFunding = -0.006; // 极高资金费支出
  h.quoteSpec.ewyMid = 120;
  h.quoteSpec.ewyIndex = 120;
  h.remoteState.availableMarginUsd = 0;

  h.seedPosition({ leg1Qty: '1000', leg2Qty: '150', initialLeg2NotionalUsd: 10_000 }); // current = 18,000 > target 15,000 → 需减多 $3000 (-25股)
  h.remoteState.koruShortQty = 1000;
  h.remoteState.ewyLongQty = 150;
  h.updateConfig({
    enabled: true,
    maxEwyNotionalUsd: 5_000,
    minAvailableMarginUsd: 10_000,
    pauseAddAboveDiscountRealizedPct: 50,
    pauseAddAboveDailyFundingBp: 10,
    maxOrderNotionalUsd: 5_000,
  });

  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 1);
  assert.equal(h.placed[0]!.side, 'short');
  assert.equal(h.placed[0]!.reduceOnly, true);
  assert.equal(h.placed[0]!.quantity, '25');
  assert.equal(h.store.getPosition('exp-koru-live-1')!.leg2Qty, '125');
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'completed');

  // 极端暴跌：target EWY = 100 * 0.1 * 3 = $30 (< current 0.5 股 * $120 = $60)，且本地仅 0.05 股，stepSize = 0.01 → 最多减 0.04 股，保留 >= 0.01 股
  h.seedPosition({ leg1Qty: '1', leg2Qty: '0.5', initialLeg2NotionalUsd: 1000 });
  h.remoteState.koruShortQty = 1;
  h.remoteState.ewyLongQty = 0.5;
  h.quoteSpec.koruIndex = 0.01; // target = $0.03，rawDelta = -$59.97 (-0.49975 股) → 钳制到 0.49 股，剩 0.01 股
  const prv = await h.engine.previewRebalance({}, signal);
  assert.equal(prv.side, 'short');
  assert.equal(prv.reduceOnly, true);
  assert.equal(prv.plannedQty, '0.49');

  // 已仅剩 1 * stepSize（0.01 股）时，拒绝继续减仓以防归零
  h.seedPosition({ leg1Qty: '1', leg2Qty: '0.01', initialLeg2NotionalUsd: 1000 });
  h.remoteState.ewyLongQty = 0.01;
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.code === 'rebalance_hold',
  );
});

test('涨市加多四道硬护栏（绝对上限/倍数上限/部分截断/保证金/拆单中途跌破/贴水/资金费/陈旧CSV/revision破节流）', async t => {
  const h = makeRebalanceHarness(t);
  // target = 1000 * 7.0 * 3 = $21,000; current = 150 * 120 = $18,000 → rawDelta = +$3,000 (+25 股)
  h.quoteSpec.koruMid = 6.95;
  h.quoteSpec.koruIndex = 7.0;
  h.quoteSpec.ewyMid = 120;
  h.quoteSpec.ewyIndex = 120;
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '150', notionalLeg1Usd: 6000, initialLeg2NotionalUsd: undefined });
  h.remoteState.koruShortQty = 1000;
  h.remoteState.ewyLongQty = 150;

  // 1. 倍数上限（旧仓缺失 initialLeg2NotionalUsd 回退 notionalLeg1Usd * 3 = 18,000，maxEwyMultiplierOfBase=1.0 → 上限 18,000 已满）
  h.updateConfig({
    enabled: true,
    maxEwyNotionalUsd: 0,
    maxEwyMultiplierOfBase: 1.0,
    pauseAddAboveDiscountRealizedPct: 0,
    pauseAddAboveDailyFundingBp: 0,
  });
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'open'); // 绝不标 attention
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, null); // 绝不锁当日
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_cap');
  const faultCount1 = h.alerts.filter(a => a.category === 'exdiv-arb-fault').length;
  assert.equal(faultCount1, 1);

  // 同 revision 60s 内节流不重复触发、也不重复告警
  h.advanceClock(15_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.alerts.filter(a => a.category === 'exdiv-arb-fault').length, 1);

  // 2. 提高配置上限（递增 config.revision）应立即打破 60s 节流，并在绝对上限 $19,200 下部分截断（+$1,200 = +10 股 → partial_capped）
  // #43 P1-8: partial_capped 不锁当日 lastAutoNyDate，写入 lastBlockedCheck 节流，再次调高上限后同日窗口内可直接续调并完成
  h.updateConfig({ maxEwyMultiplierOfBase: 2.0, maxEwyNotionalUsd: 19_200, maxOrderNotionalUsd: 5_000 });
  h.advanceClock(5_000); // 仅过 5s (< 60s)
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 1);
  assert.equal(h.placed[0]!.quantity, '10');
  assert.equal(h.store.getPosition('exp-koru-live-1')!.leg2Qty, '160');
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'partial_capped');
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, null);
  assert.equal(h.store.getKoruRebalanceState().lastBlockedCheck?.outcome, 'partial_capped');

  // 再次调高上限至 $24,000（递增 config.revision）→ 同日窗口内打破节流并完成剩余加多，随后锁定当日 lastAutoNyDate='2026-12-16'
  h.updateConfig({ maxEwyNotionalUsd: 24_000 });
  h.advanceClock(5_000);
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'completed');
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, '2026-12-16');

  // 切到次日（2026-12-17 15:40 ET）继续测保证金、贴水、资金费护栏
  h.setClock(Date.UTC(2026, 11, 17, 20, 40, 0));
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140', initialLeg2NotionalUsd: 18_000 }); // current 16800 vs target 21000 (+4200)
  h.remoteState.ewyLongQty = 140;
  h.updateConfig({ maxEwyNotionalUsd: 0, maxEwyMultiplierOfBase: 2.0, minAvailableMarginUsd: 5_000 });

  // 3. 可用保证金不足 → blocked_margin（自动和手动均硬拦）
  h.remoteState.availableMarginUsd = 800;
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_margin');
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'open');
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.code === 'insufficient_margin',
  );

  // 余额接口失败也 fail-closed → insufficient_margin
  h.remoteState.balanceError = new Error('balance timeout');
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.code === 'insufficient_margin',
  );
  h.remoteState.balanceError = null;
  h.remoteState.availableMarginUsd = 20_000;

  // 4. 贴水兑现护栏：新鲜 CSV 下贴水兑现 >= 85% → 自动 blocked_discount，手动预览放行并带 warning
  h.seedFreshHoldings(KORU_BASELINE_SHARES, Date.UTC(2026, 11, 17, 20, 30, 0));
  h.quoteSpec.koruIndex = 7.0;
  h.quoteSpec.koruMid = 6.5; // basis = -714 bp, 保守估值约 500 bp → 兑现 > 100%
  h.updateConfig({ pauseAddAboveDiscountRealizedPct: 85, pauseAddAboveDailyFundingBp: 0 });
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_discount');
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, '2026-12-16'); // 未锁 12-17
  const manualDiscPrv = await h.engine.previewRebalance({}, signal);
  assert.ok(manualDiscPrv.warnings.some(w => w.includes('贴水已兑现')));

  // 陈旧 CSV（fetchedAt 超过 48h）不得误触发 blocked_discount
  h.seedFreshHoldings(KORU_BASELINE_SHARES, Date.UTC(2026, 11, 10, 0, 0, 0));
  h.updateConfig({ pauseAddAboveDiscountRealizedPct: 85, pauseAddAboveDailyFundingBp: 75 });
  // 同时测试资金费护栏：空 KORU 付 0.003 * 3 = 90 bp/day >= 75 → blocked_funding（且手动预览放行带 warning）
  h.quoteSpec.koruFunding = -0.003;
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_funding');
  const manualFundPrv = await h.engine.previewRebalance({}, signal);
  assert.ok(manualFundPrv.warnings.some(w => w.includes('日化合成资金费')));

  // 5. 多笔拆单中途保证金跌破底线 → 第 1 笔成交后停发后续拆单，状态 partial_stopped，仓位保 open
  h.quoteSpec.koruFunding = 0;
  h.quoteSpec.koruMid = 6.99;
  h.updateConfig({
    pauseAddAboveDiscountRealizedPct: 0,
    pauseAddAboveDailyFundingBp: 0,
    maxOrderNotionalUsd: 1_200, // $4200 拆为多笔，每笔 ~10 股
    maxSlicesPerRound: 5,
    minAvailableMarginUsd: 5_000,
  });
  h.remoteState.availableMarginUsd = 10_000;
  const origPlace = h.api.place;
  let sliceCalls = 0;
  h.api.place = async p => {
    sliceCalls++;
    const res = await origPlace(p);
    // 第 1 笔成交后可用保证金骤降到 1000 (< 5000)
    if (sliceCalls === 1) h.remoteState.availableMarginUsd = 1_000;
    return res;
  };
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(sliceCalls, 1);
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'open');
  assert.equal(h.store.getPosition('exp-koru-live-1')!.leg2Qty, '149.99'); // floorStep(1200 / ask=120.02, 0.01) = +9.99 股
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'partial_stopped');
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, '2026-12-16'); // 12-17 未被 partial_stopped 锁死
  assert.equal(h.store.getKoruRebalanceState().lastBlockedCheck?.nyDate, '2026-12-17');
  assert.ok(h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('部分停止')));
});

test('实仓交叉核对异常（超容差/远端挂单/反向仓/读取失败）：预览零副作用 409，自动与执行标 attention 零发单并告警', async t => {
  const h = makeRebalanceHarness(t);
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
  h.updateConfig({ enabled: true, positionMismatchTolerancePct: 2 });

  // 1. 快照读取失败：fail-closed 不发单、不标 attention，记录 lastPositionCheck.ok = false
  h.remoteState.snapshotError = new Error('binance 502');
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'open');
  assert.equal(h.store.getKoruRebalanceState().lastPositionCheck?.ok, false);
  h.remoteState.snapshotError = null;

  // 2. 远端数量超容差（本地 EWY 140 vs 远端 120）：手动预览返 409 position_mismatch 且零副作用（仓位仍 open）
  h.remoteState.ewyLongQty = 120;
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_mismatch',
  );
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'open');
  assert.equal(h.placed.length, 0);

  // 3. 自动触发发现超容差：零发单、标 position=attention、保留 L205 锁、记录 blocked_mismatch、发 exdiv-arb-fault
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  const posAttn = h.store.getPosition('exp-koru-live-1')!;
  assert.equal(posAttn.status, 'attention');
  assert.match(posAttn.attentionReason ?? '', /实仓交叉核对/);
  assert.ok(h.engine.busyBinanceSymbols().has('EWYUSDT'));
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_mismatch');
  assert.ok(h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('实仓核对异常')));

  // 4. 预览通过后、确认执行前远端出现挂单或反向仓 → executeRebalance 零发单并标 attention
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140', status: 'open', attentionReason: null });
  h.remoteState.ewyLongQty = 140;
  const prv = await h.engine.previewRebalance({}, signal);
  h.remoteState.openOrders = [{ symbol: 'EWYUSDT', clientOrderId: 'foreign-1', remoteId: 'o-1' }];
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-exec-mismatch', previewId: prv.previewId }, 'req-exec-mismatch', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_mismatch',
  );
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getPosition('exp-koru-live-1')!.status, 'attention');

  // 5. 反向仓位（KORU long > 0）同样拦截
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140', status: 'open', attentionReason: null });
  h.remoteState.openOrders = [];
  h.remoteState.koruLongQty = 5;
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_mismatch',
  );
});

test('多笔拆单第 2 笔 uncertain 立即停发第 3 笔、原号核单与 reconcilePosition 绝对幂等恢复', async t => {
  const h = makeRebalanceHarness(t);
  // target = 1000 * 7 * 3 = 21000, current = 140 * 120 = 16800 → delta = +4200 (+35 股)
  h.quoteSpec.koruIndex = 7.0;
  h.quoteSpec.koruMid = 6.98;
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140', initialLeg2NotionalUsd: 20_000 });
  h.remoteState.ewyLongQty = 140;
  h.updateConfig({
    enabled: true,
    maxOrderNotionalUsd: 1_200, // 每笔 10 股，需 4 笔
    maxSlicesPerRound: 5,
    pauseAddAboveDiscountRealizedPct: 0,
    pauseAddAboveDailyFundingBp: 0,
  });

  const origPlace = h.api.place;
  let sliceNum = 0;
  let secondCid = '';
  h.api.place = async p => {
    sliceNum++;
    if (sliceNum === 2) {
      secondCid = p.clientOrderId;
      return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'http 504' };
    }
    return await origPlace(p);
  };
  h.api.query = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'still unknown' });

  await h.engine.evaluateKoruAutoRebalance(signal);
  // 必须停在第 2 笔，绝不发第 3 笔；按原 clientOrderId 核单一次
  assert.equal(sliceNum, 2);
  assert.equal(h.placed.length, 2);
  assert.equal(h.queried.length, 1);
  assert.equal(h.queried[0]!.clientOrderId, secondCid);

  const posMid = h.store.getPosition('exp-koru-live-1')!;
  assert.equal(posMid.status, 'attention');
  assert.equal(posMid.leg2Qty, '149.99'); // 已确认的第 1 笔 floorStep(1200 / 120.02, 0.01) = 9.99 股已反映
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'attention');
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, '2026-12-16'); // 锁当日防重复发单
  assert.ok(h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('状态不确定')));

  // 后续 reconcilePosition 查到第 2 笔实际成交 9.99 股 @ 121 → 从 rebalanceStart 幂等重算至 159.98 股并恢复 open
  h.api.query = async p => {
    assert.equal(p.clientOrderId, secondCid);
    return { status: 'filled', filledQty: h.placed[1]!.quantity, avgPrice: '121', remoteOrderId: 'bn-s2', error: null };
  };
  const rec1 = await h.engine.reconcilePosition('exp-koru-live-1', 'rec-reb-1', 's1', signal);
  assert.equal(rec1.status, 'open');
  assert.equal(rec1.leg2Qty, '159.98'); // 140 + 9.99 + 9.99 = 159.98（绝不重复累加）

  // 再测另一分支：若第 2 笔查单结果为 canceled 零成交，也幂等恢复 open 并保持 149.99 股
  const job = h.store.listJobs().find(j => j.action === 'rebalance')!;
  h.store.upsertJob({ ...job, status: 'attention' });
  h.store.upsertJobLeg({ ...job.legs[1]!, status: 'uncertain', filledQty: '0', remoteOrderId: null });
  h.store.upsertPosition({ ...rec1, status: 'attention', attentionReason: 'replay test' });
  h.api.query = async () => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: 'bn-s2-c', error: null });
  const rec2 = await h.engine.reconcilePosition('exp-koru-live-1', 'rec-reb-2', 's1', signal);
  assert.equal(rec2.status, 'open');
  assert.equal(rec2.leg2Qty, '149.99'); // 从 rebalanceStart(140) + slice1(9.99) + slice2(0) = 149.99
});

test('崩溃重启 recoverInFlight 恢复运行中 rebalance 任务并标 attention 锁定当日', async t => {
  const h = makeRebalanceHarness(t);
  const pos = h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
  const t0 = Date.UTC(2026, 11, 16, 20, 40, 0);
  h.store.upsertJob({
    id: 'exj-reb-crash',
    requestId: 'req-reb-crash',
    eventId: KORU_EVENT_ID,
    positionId: pos.id,
    action: 'rebalance',
    mode: 'live',
    source: 'auto',
    status: 'running',
    notionalLeg1Usd: pos.notionalLeg1Usd,
    message: 'crashed mid-slice',
    rebalanceStart: {
      positionId: pos.id,
      side: 'long',
      ewyQtyBefore: '140',
      ewyEntryPriceBefore: 120,
      realizedPnlBefore: 0,
      targetDeltaQty: '20',
      nyDate: '2026-12-16',
      cappedAtUsd: null,
    },
    legs: [],
    createdAt: t0,
    updatedAt: t0,
  });
  h.store.upsertJobLeg({
    id: 'exj-reb-crash-1',
    jobId: 'exj-reb-crash',
    legIndex: 2,
    venue: 'binance',
    symbol: 'EWYUSDT',
    side: 'long',
    reduceOnly: false,
    clientOrderId: 'xd-crash-s1',
    remoteOrderId: 'bn-cs1',
    requestedQty: '10',
    filledQty: '10',
    limitPrice: '120.5',
    avgPrice: '120',
    feeUsd: null,
    status: 'filled',
    error: null,
    updatedAt: t0,
  });
  h.store.upsertJobLeg({
    id: 'exj-reb-crash-2',
    jobId: 'exj-reb-crash',
    legIndex: 2,
    venue: 'binance',
    symbol: 'EWYUSDT',
    side: 'long',
    reduceOnly: false,
    clientOrderId: 'xd-crash-s2',
    remoteOrderId: null,
    requestedQty: '10',
    filledQty: '0',
    limitPrice: '120.5',
    avgPrice: null,
    feeUsd: null,
    status: 'submitted',
    error: null,
    updatedAt: t0,
  });

  h.restart();
  const recoveredJob = h.store.getJob('exj-reb-crash')!;
  assert.equal(recoveredJob.status, 'attention');
  assert.equal(recoveredJob.legs[1]!.status, 'uncertain');
  const recoveredPos = h.store.getPosition(pos.id)!;
  assert.equal(recoveredPos.status, 'attention');
  assert.equal(recoveredPos.leg2Qty, '150'); // 从 140 + 已确认 10 重算
  assert.equal(h.store.getKoruRebalanceState().lastAutoNyDate, '2026-12-16');
  assert.ok(h.alerts.some(a => a.category === 'exdiv-arb-fault' && a.text.includes('重启恢复')));
});

test('L205 外部冲突、多笔 KORU 持仓拦截、beforeSend 凭据变更与停机 settled() 等待在途调仓', async t => {
  const h = makeRebalanceHarness(t);
  h.seedPosition({ id: 'exp-koru-1', leg1Qty: '1000', leg2Qty: '140' });
  h.updateConfig({ enabled: true });

  // 1. 多笔 live open 持仓 → 自动 blocked_multi_pos（不标 attention），手动预览 409 multiple_open_positions
  h.seedPosition({ id: 'exp-koru-2', leg1Qty: '500', leg2Qty: '70', openedAt: Date.UTC(2026, 11, 16, 19, 0, 0) });
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_multi_pos');
  assert.equal(h.store.getPosition('exp-koru-1')!.status, 'open');
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'multiple_open_positions',
  );

  // 移除第 2 笔，测 L205 外部冲突
  h.store.upsertPosition({ ...h.store.getPosition('exp-koru-2')!, status: 'closed', closedAt: Date.UTC(2026, 11, 16, 20, 0, 0) });
  h.remoteState.externalConflicts = ['EWYUSDT'];
  h.updateConfig({ enabled: true }); // revision++ 破节流
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'blocked_l205');
  h.remoteState.externalConflicts = [];

  // 2. beforeSend 检测密钥变更：抛出异常阻断发单（真实 exchange() 将其映射为 not-sent -> rejected），不产生实际成交
  const prv1 = await h.engine.previewRebalance({}, signal);
  const origKey = h.credentials.apiKey;
  let beforeSendThrew = false;
  h.api.place = async p => {
    h.credentials.apiKey = 'mutated-mid-flight-key';
    try {
      p.beforeSend();
    } catch (err) {
      beforeSendThrew = err instanceof ContractError && err.code === 'account_changed';
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: String(err) };
    }
    return { status: 'filled', filledQty: p.quantity, avgPrice: '120', remoteOrderId: 'should-not-happen', error: null };
  };
  const blockedRes = await h.engine.executeRebalance(
    { requestId: 'req-before-send', previewId: prv1.previewId },
    'req-before-send', 's1', signal,
  );
  assert.equal(beforeSendThrew, true);
  assert.equal((blockedRes as { job: ExDivJob }).job.status, 'failed');
  assert.equal(h.store.getPosition('exp-koru-1')!.leg2Qty, '140');
  h.credentials.apiKey = origKey;

  // 3. settled() 必须等待在途调仓收敛
  const prv2 = await h.engine.previewRebalance({}, signal);
  let releaseOrder!: () => void;
  let enteredOrder = false;
  h.api.place = async p => {
    p.beforeSend();
    enteredOrder = true;
    await new Promise<void>(resolve => { releaseOrder = resolve; });
    h.remoteState.ewyLongQty += Number(p.quantity);
    return { status: 'filled', filledQty: p.quantity, avgPrice: '120', remoteOrderId: 'bn-settled', error: null };
  };
  const running = h.engine.executeRebalance(
    { requestId: 'req-settled', previewId: prv2.previewId },
    'req-settled', 's1', signal,
  );
  while (!enteredOrder) await new Promise(resolve => setImmediate(resolve));
  let drained = false;
  const waitDrained = h.engine.settled().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  releaseOrder();
  assert.equal(((await running) as { job: ExDivJob }).job.status, 'completed');
  await waitDrained;
  assert.equal(drained, true);
});

test('手动调仓幂等重放、预览过期/持仓变更失效、只读令牌 403 与无任务 reconcile / sync-remote 恢复', async t => {
  const h = makeRebalanceHarness(t);
  const pos = h.seedPosition({ id: 'exp-a1b2c3d4e5f6', leg1Qty: '1000', leg2Qty: '140' });

  // 1. 预览过期与持仓 revision 变更作废
  const prvExp = await h.engine.previewRebalance({}, signal);
  h.advanceClock(25_000);
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-exp', previewId: prvExp.previewId }, 'req-exp', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.code === 'preview_expired',
  );

  const prvRev = await h.engine.previewRebalance({}, signal);
  h.store.upsertPosition({ ...pos, revision: (pos.revision ?? 0) + 1 });
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-rev', previewId: prvRev.previewId }, 'req-rev', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.code === 'position_changed',
  );

  // 2. 正常执行 + 同 requestId 幂等重放 + 异 payload 409 request_reused
  const prvOk = await h.engine.previewRebalance({}, signal);
  const res1 = await h.engine.executeRebalance({ requestId: 'req-idem-1', previewId: prvOk.previewId }, 'req-idem-1', 's1', signal) as { job: ExDivJob };
  const res2 = await h.engine.executeRebalance({ requestId: 'req-idem-1', previewId: prvOk.previewId }, 'req-idem-1', 's1', signal) as { job: ExDivJob };
  assert.equal(res1.job.id, res2.job.id);
  assert.equal(h.placed.length, 1);
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-idem-1', previewId: 'other-preview' }, 'req-idem-1', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );

  // 3. 无未决任务的实盘 attention 仓位：reconcilePosition 远端回归容差自动恢复 open
  const curPos = h.store.getPosition(pos.id)!;
  h.store.upsertPosition({ ...curPos, status: 'attention', attentionReason: '远端偏差待核' });
  // 此时远端仍与本地一致（1000 / 150）→ reconcilePosition 核对一致自动恢复 open
  const autoRestored = await h.engine.reconcilePosition(pos.id, 'rec-no-job-1', 's1', signal);
  assert.equal(autoRestored.status, 'open');
  assert.equal(autoRestored.attentionReason, null);

  // 4. syncPositionFromRemote：本地与币安不一致且标 attention 时，显式按币安实仓同步并恢复 open
  h.store.upsertPosition({ ...autoRestored, status: 'attention', attentionReason: '人工在币安补仓后偏差' });
  h.remoteState.koruShortQty = 950;
  h.remoteState.ewyLongQty = 142.5;
  // 有挂单时拒绝同步
  h.remoteState.openOrders = [{ symbol: 'EWYUSDT', clientOrderId: null, remoteId: 'open-1' }];
  await assert.rejects(
    h.engine.syncPositionFromRemote(pos.id, 'sync-blocked-ord', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.code === 'remote_open_orders',
  );
  h.remoteState.openOrders = [];

  const synced = await h.engine.syncPositionFromRemote(pos.id, 'sync-ok-1', 's1', signal);
  assert.equal(synced.status, 'open');
  assert.equal(synced.leg1Qty, '950');
  assert.equal(synced.leg2Qty, '142.5');
  assert.equal(synced.attentionReason, null);
  assert.ok((synced.revision ?? 0) > (autoRestored.revision ?? 0));

  // 已恢复为 open 后再次同步须被拒
  await assert.rejects(
    h.engine.syncPositionFromRemote(pos.id, 'sync-already-open', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.code === 'not_attention',
  );

  // 5. HTTP 路由：全部 4 条新增路由对只读令牌严格返回 403 read_token_forbidden，并已登记在 tradeRequests
  const http = exdivArbHttp(h.engine);
  const tr = exdivArbTradeRequests(h.engine);
  assert.ok(tr.operations.includes('koru-rebalance-config'));
  assert.ok(tr.operations.includes('rebalance'));
  assert.ok(tr.operations.includes('sync-remote'));

  const newPaths = [
    '/api/exdiv-arb/koru-rebalance/config',
    '/api/exdiv-arb/preview/rebalance',
    '/api/exdiv-arb/rebalance',
    `/api/exdiv-arb/positions/${pos.id}/sync-remote`,
  ];
  for (const path of newPaths) {
    const route = http.routes.find(r => (typeof r.path === 'string' ? r.path === path : r.path.test(path)));
    assert.ok(route, `route missing: ${path}`);
    const params = typeof route.path === 'string' ? [] : (route.path.exec(path)?.slice(1) ?? []);
    const req: ModuleRequest = {
      access: 'read-token',
      url: new URL('http://127.0.0.1' + path),
      method: 'POST',
      params,
      signal,
      readJson: async () => ({}),
      guardReply: () => {},
    };
    await assert.rejects(
      () => Promise.resolve(route.handle(req)),
      (err: unknown) => err instanceof ContractError && err.status === 403 && err.code === 'read_token_forbidden',
      `read-token must be 403 on ${path}`,
    );
  }
});

test('B-P0-1: 共享币安合约（路径 C EWYUSDT、双路径 B TMF/TBT、跨仓在途任务、外部 oil）与 local<=0 严格阻断实仓核对与调仓', async t => {
  const h = makeRebalanceHarness(t);
  const koruPos = h.seedPosition({ id: 'exp-koru-shared-1', leg1Qty: '1000', leg2Qty: '140' });
  h.remoteState.koruShortQty = 1000;
  h.remoteState.ewyLongQty = 140;
  h.updateConfig({ enabled: true });

  // 先生成一份有效调仓预览，稍后并发插入路径 C EWYUSDT 持仓验证 executeRebalance 拒绝且不误标 attention
  const prvBeforePathC = await h.engine.previewRebalance({}, signal);

  // 1. 路径 A KORU/EWY 与路径 C xyz:EWY/EWYUSDT 同账户并发持仓
  const pathCPos: ExDivPosition = {
    ...koruPos,
    id: 'exp-pathc-ewy-1',
    eventId: 'seed-c-ewy-2026-12-15',
    eventName: 'EWY 跨所',
    path: 'C',
    leg1Venue: 'hyperliquid-xyz',
    leg1Symbol: 'xyz:EWY',
    leg1Qty: '10',
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Qty: '10',
  };
  h.store.upsertPosition(pathCPos);

  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'multiple_open_positions',
  );
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-exec-pathc', previewId: prvBeforePathC.previewId }, 'req-exec-pathc', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'multiple_open_positions',
  );
  const autoPathC = await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoPathC.outcome, 'blocked_multi_pos');
  assert.equal(h.store.getPosition(koruPos.id)?.status, 'open');
  assert.equal(h.alerts.some(a => a.category === 'exdiv-arb-fault'), false);
  assert.equal(h.placed.length, 0);

  // 将 KORU 标记为 attention：syncPositionFromRemote 与 reconcilePosition 无任务分支均必须拒绝全账户核仓
  h.store.upsertPosition({ ...koruPos, status: 'attention', attentionReason: '待核实' });
  await assert.rejects(
    h.engine.syncPositionFromRemote(koruPos.id, 'sync-pathc-conflict', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'shared_binance_symbol',
  );
  const recPathC = await h.engine.reconcilePosition(koruPos.id, 'rec-pathc-conflict', 's1', signal);
  assert.equal(recPathC.status, 'attention');
  assert.match(recPathC.attentionReason ?? '', /EWYUSDT/);

  // 移除路径 C 仓位，恢复 KORU 为 open
  h.store.upsertPosition({ ...pathCPos, status: 'closed', closedAt: Date.now() });
  h.store.upsertPosition({ ...koruPos, status: 'open', attentionReason: null });

  // 2. 同合约两笔路径 B TMF/TBT 仓位共享币安合约：syncPositionFromRemote 409 且 reconcilePosition 不恢复 open
  const tmf1: ExDivPosition = {
    ...koruPos,
    id: 'exp-tmf-1',
    eventId: 'seed-b-tbt-tmf-tbt-2026-12-23',
    eventName: 'TBT/TMF',
    path: 'B',
    status: 'attention',
    attentionReason: '待核',
    leg1Symbol: 'TMFUSDT',
    leg2Symbol: 'TBTUSDT',
    leg1Qty: '20',
    leg2Qty: '20',
  };
  const tmf2: ExDivPosition = { ...tmf1, id: 'exp-tmf-2', status: 'open', attentionReason: null };
  h.store.upsertPosition(tmf1);
  h.store.upsertPosition(tmf2);
  h.remoteState.extraPositions = [
    { symbol: 'TMFUSDT', side: 'short', quantity: '20' },
    { symbol: 'TBTUSDT', side: 'long', quantity: '20' },
  ];
  await assert.rejects(
    h.engine.syncPositionFromRemote(tmf1.id, 'sync-tmf-shared', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'shared_binance_symbol',
  );
  const recTmf = await h.engine.reconcilePosition(tmf1.id, 'rec-tmf-shared', 's1', signal);
  assert.equal(recTmf.status, 'attention');
  assert.match(recTmf.attentionReason ?? '', /TMFUSDT|TBTUSDT/);
  h.store.upsertPosition({ ...tmf1, status: 'closed' });
  h.store.upsertPosition({ ...tmf2, status: 'closed' });

  // 3. 跨 positionId（positionId: null）的实盘在途任务占用 EWYUSDT（推进时钟 61s 避开 60s 阻断节流）
  h.advanceClock(61_000);
  const orphanJob: ExDivJob = {
    id: 'exj-orphan-ewy',
    requestId: 'req-orphan-ewy',
    eventId: 'seed-c-ewy-2026-12-15',
    positionId: null,
    action: 'open',
    mode: 'live',
    source: 'manual',
    status: 'running',
    notionalLeg1Usd: 500,
    message: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    legs: [{
      id: 'exj-orphan-ewy-2',
      jobId: 'exj-orphan-ewy',
      legIndex: 2,
      venue: 'binance',
      symbol: 'EWYUSDT',
      side: 'long',
      reduceOnly: false,
      clientOrderId: 'xd-orphan-ewy-2',
      remoteOrderId: null,
      requestedQty: '5',
      filledQty: '0',
      limitPrice: '120',
      avgPrice: null,
      feeUsd: null,
      status: 'submitted',
      error: null,
      updatedAt: Date.now(),
    }],
  };
  h.store.upsertJob(orphanJob);
  h.store.upsertJobLeg(orphanJob.legs[0]!);

  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'multiple_open_positions',
  );
  const autoOrphan = await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoOrphan.outcome, 'blocked_multi_pos');
  assert.equal(h.store.getPosition(koruPos.id)?.status, 'open');

  h.store.upsertPosition({ ...koruPos, status: 'attention', attentionReason: '待核' });
  await assert.rejects(
    h.engine.syncPositionFromRemote(koruPos.id, 'sync-orphan-job', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'shared_binance_symbol',
  );
  const recOrphan = await h.engine.reconcilePosition(koruPos.id, 'rec-orphan-job', 's1', signal);
  assert.equal(recOrphan.status, 'attention');
  assert.match(recOrphan.attentionReason ?? '', /未决实盘任务/);

  // 关闭在途任务，恢复 KORU 为 open
  h.store.upsertJob({ ...orphanJob, status: 'failed' });
  h.store.upsertPosition({ ...koruPos, status: 'open', attentionReason: null });

  // 4. 外部 oil 冲突拦截（绝不误标 attention，推进时钟 61s 避开 60s 阻断节流）
  h.advanceClock(61_000);
  h.remoteState.externalConflicts = ['EWYUSDT 正被 oil 模块占用'];
  await assert.rejects(
    h.engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'external_conflict',
  );
  const autoOil = await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoOil.outcome, 'blocked_l205');
  assert.equal(h.store.getPosition(koruPos.id)?.status, 'open');
  assert.equal(h.alerts.some(a => a.category === 'exdiv-arb-fault'), false);

  h.store.upsertPosition({ ...koruPos, status: 'attention', attentionReason: '待核' });
  await assert.rejects(
    h.engine.syncPositionFromRemote(koruPos.id, 'sync-oil-conflict', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'external_conflict',
  );
  const recOil = await h.engine.reconcilePosition(koruPos.id, 'rec-oil-conflict', 's1', signal);
  assert.equal(recOil.status, 'attention');
  assert.match(recOil.attentionReason ?? '', /oil/);
  h.remoteState.externalConflicts = [];

  // 5. checkBinanceRemotePosition 严格拒绝 local1 <= 0 或 local2 <= 0（绝不复活已归零持仓）
  h.remoteState.koruShortQty = 0;
  h.remoteState.ewyLongQty = 0;
  h.store.upsertPosition({ ...koruPos, status: 'attention', leg1Qty: '0', leg2Qty: '0', attentionReason: '已归零待核' });
  const recZero = await h.engine.reconcilePosition(koruPos.id, 'rec-zero-local', 's1', signal);
  assert.equal(recZero.status, 'attention');
  assert.equal(h.store.getKoruRebalanceState().lastPositionCheck?.ok, false);
  assert.match(h.store.getKoruRebalanceState().lastPositionCheck?.reason ?? '', /本地持仓双腿数量无效/);

  h.remoteState.koruShortQty = 1000;
  h.store.upsertPosition({ ...koruPos, status: 'attention', leg1Qty: '1000', leg2Qty: '0', attentionReason: '二腿归零' });
  const recZeroLeg2 = await h.engine.reconcilePosition(koruPos.id, 'rec-zero-leg2', 's1', signal);
  assert.equal(recZeroLeg2.status, 'attention');
  assert.equal(h.store.getKoruRebalanceState().lastPositionCheck?.ok, false);
  assert.match(h.store.getKoruRebalanceState().lastPositionCheck?.reason ?? '', /本地持仓双腿数量无效/);
});

test('B-P1-2: 调仓首笔行情新鲜度 quoteValidUntil 与预览过期 previewExpiresAt 严格 fail-closed 复核', async t => {
  const h = makeRebalanceHarness(t);
  h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
  h.remoteState.koruShortQty = 1000;
  h.remoteState.ewyLongQty = 140;
  h.updateConfig({ enabled: true });

  // 1. maxQuoteAgeMs (5000ms) < PREVIEW_TTL_MS (20000ms)：过 6000ms 预览未到期但盘口已过期 → quote_stale
  h.engine.saveSettings(
    { expectedRevision: h.store.getSettings().revision, settings: { maxQuoteAgeMs: 5_000 } },
    'set-short-quote-age', 's1',
  );
  const prv1 = await h.engine.previewRebalance({}, signal);
  h.advanceClock(6_000);
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-stale-1', previewId: prv1.previewId }, 'req-stale-1', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'quote_stale',
  );
  assert.equal(h.placed.length, 0);

  // 2. 异步查仓 readAccountSnapshot 耗时越过 quoteValidUntil → executeRebalance 拒绝发单
  const prv2 = await h.engine.previewRebalance({}, signal);
  h.remoteState.onSnapshot = () => { h.advanceClock(6_000); };
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-stale-snap', previewId: prv2.previewId }, 'req-stale-snap', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'quote_stale',
  );
  assert.equal(h.placed.length, 0);
  h.remoteState.onSnapshot = null;

  // 3. 异步查仓耗时越过 previewExpiresAt（但 maxQuoteAgeMs 更长）→ preview_expired
  h.engine.saveSettings(
    { expectedRevision: h.store.getSettings().revision, settings: { maxQuoteAgeMs: 60_000 } },
    'set-long-quote-age', 's1',
  );
  const prv3 = await h.engine.previewRebalance({}, signal);
  h.remoteState.onSnapshot = () => { h.advanceClock(25_000); };
  await assert.rejects(
    h.engine.executeRebalance({ requestId: 'req-exp-snap', previewId: prv3.previewId }, 'req-exp-snap', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'preview_expired',
  );
  assert.equal(h.placed.length, 0);
  h.remoteState.onSnapshot = null;

  // 4. 自动调仓查仓耗时越过 quoteValidUntil → 记 skipped_index 且零发单
  h.engine.saveSettings(
    { expectedRevision: h.store.getSettings().revision, settings: { maxQuoteAgeMs: 5_000 } },
    'set-short-auto-age', 's1',
  );
  h.remoteState.onSnapshot = () => { h.advanceClock(6_000); };
  const autoRes = await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoRes.outcome, 'skipped_index');
  assert.equal(h.placed.length, 0);
  h.remoteState.onSnapshot = null;
});

test('B-P1-3 & B-P2-2: 多笔拆单逐笔复核实盘模式/开关/配置版本/取消信号与跑满 maxSlicesPerRound 状态归类', async t => {
  // target = 3 * 1000 * 6 = 18000, current = 125 * 120 = 15000 → delta = 3000 (25 股)
  // maxOrderNotionalUsd = 1000 → 每笔约 8.32 股，需要 4 笔拆单

  // 1. 自动加多第 1 笔期间关闭 config.enabled → 停发第 2 笔并按 partial_stopped 收口
  {
    const h = makeRebalanceHarness(t);
    h.seedPosition({ leg1Qty: '1000', leg2Qty: '125', initialLeg2NotionalUsd: 18_000 });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 125;
    h.updateConfig({ enabled: true, maxOrderNotionalUsd: 1000, maxSlicesPerRound: 5 });
    const origPlace = h.api.place;
    h.api.place = async p => {
      const res = await origPlace(p);
      if (h.placed.length === 1) h.updateConfig({ enabled: false });
      return res;
    };
    const res = await h.engine.evaluateKoruAutoRebalance(signal);
    assert.equal(h.placed.length, 1);
    assert.equal(res.outcome, 'partial_stopped');
    assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'partial_stopped');
  }

  // 2. 手动加多第 1 笔期间切回 monitor → 停发第 2 笔并按 partial_stopped 收口
  {
    const h = makeRebalanceHarness(t);
    h.seedPosition({ leg1Qty: '1000', leg2Qty: '125', initialLeg2NotionalUsd: 18_000 });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 125;
    h.updateConfig({ maxOrderNotionalUsd: 1000, maxSlicesPerRound: 5 });
    const prv = await h.engine.previewRebalance({}, signal);
    const origPlace = h.api.place;
    h.api.place = async p => {
      const res = await origPlace(p);
      if (h.placed.length === 1) {
        h.engine.saveSettings({ expectedRevision: h.store.getSettings().revision, settings: { mode: 'monitor' } }, 'to-mon', 's1');
      }
      return res;
    };
    const res = await h.engine.executeRebalance({ requestId: 'req-mon-mid', previewId: prv.previewId }, 'req-mon-mid', 's1', signal) as { job: ExDivJob; position: ExDivPosition };
    assert.equal(h.placed.length, 1);
    assert.equal(res.job.status, 'completed');
    assert.ok(Number(res.position.leg2Qty) > 125 && Number(res.position.leg2Qty) < 150);
    assert.match(res.job.message ?? '', /切出实盘模式/);
  }

  // 3. 手动加多第 1 笔期间修改 config.revision → 停发第 2 笔；但减多 reduceOnly 按 L084 不受配置修订中断
  {
    const h = makeRebalanceHarness(t);
    h.seedPosition({ leg1Qty: '1000', leg2Qty: '125', initialLeg2NotionalUsd: 18_000 });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 125;
    h.updateConfig({ maxOrderNotionalUsd: 1000, maxSlicesPerRound: 5 });
    const prvAdd = await h.engine.previewRebalance({}, signal);
    const origPlace = h.api.place;
    h.api.place = async p => {
      const res = await origPlace(p);
      if (h.placed.length === 1) h.updateConfig({ minDeltaUsd: 80 });
      return res;
    };
    const resAdd = await h.engine.executeRebalance({ requestId: 'req-cfg-add', previewId: prvAdd.previewId }, 'req-cfg-add', 's1', signal) as { job: ExDivJob; position: ExDivPosition };
    assert.equal(h.placed.length, 1);
    assert.equal(resAdd.job.status, 'completed');
    assert.ok(Number(resAdd.position.leg2Qty) < 150);
    assert.match(resAdd.job.message ?? '', /配置版本已变更/);

    // 减多 reduceOnly（current 175 * 120 = 21000 > target 18000，delta = -25 股）：修改 config.revision 后仍须继续拆单完成
    const hRed = makeRebalanceHarness(t);
    hRed.seedPosition({ leg1Qty: '1000', leg2Qty: '175', initialLeg2NotionalUsd: 18_000 });
    hRed.remoteState.koruShortQty = 1000;
    hRed.remoteState.ewyLongQty = 175;
    hRed.updateConfig({ maxOrderNotionalUsd: 1000, maxSlicesPerRound: 5 });
    const prvRed = await hRed.engine.previewRebalance({}, signal);
    assert.equal(prvRed.reduceOnly, true);
    const origRedPlace = hRed.api.place;
    hRed.api.place = async p => {
      const res = await origRedPlace(p);
      if (hRed.placed.length === 1) hRed.updateConfig({ minDeltaUsd: 90 });
      return res;
    };
    const resRed = await hRed.engine.executeRebalance({ requestId: 'req-cfg-red', previewId: prvRed.previewId }, 'req-cfg-red', 's1', signal) as { job: ExDivJob; position: ExDivPosition };
    assert.ok(hRed.placed.length > 1);
    assert.equal(resRed.job.status, 'completed');
    assert.equal(resRed.position.leg2Qty, '150');
  }

  // 4. 第 1 笔期间触发 signal.abort() → 停发第 2 笔并按 partial_stopped 收口
  {
    const h = makeRebalanceHarness(t);
    h.seedPosition({ leg1Qty: '1000', leg2Qty: '125', initialLeg2NotionalUsd: 18_000 });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 125;
    h.updateConfig({ enabled: true, maxOrderNotionalUsd: 1000, maxSlicesPerRound: 5 });
    const ac = new AbortController();
    const origPlace = h.api.place;
    h.api.place = async p => {
      const res = await origPlace(p);
      if (h.placed.length === 1) ac.abort();
      return res;
    };
    const res = await h.engine.evaluateKoruAutoRebalance(ac.signal);
    assert.equal(h.placed.length, 1);
    assert.equal(res.outcome, 'partial_stopped');
    assert.match(res.job?.message ?? '', /取消信号/);
  }

  // 5. B-P2-2: 自然跑满 maxSlicesPerRound=2 仍有余量 → 自动记 partial_stopped 且摘要标明触达单轮最大拆单上限
  {
    const h = makeRebalanceHarness(t);
    h.seedPosition({ leg1Qty: '1000', leg2Qty: '125', initialLeg2NotionalUsd: 18_000 });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 125;
    h.updateConfig({ enabled: true, maxOrderNotionalUsd: 1000, maxSlicesPerRound: 2 });
    const res = await h.engine.evaluateKoruAutoRebalance(signal);
    assert.equal(h.placed.length, 2);
    assert.equal(res.job?.status, 'completed');
    assert.equal(res.outcome, 'partial_stopped');
    assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'partial_stopped');
    assert.match(res.job?.message ?? '', /已达单轮最大拆单上限（2 笔）/);
  }
});

test('B-P1-4: 异步查仓期间持仓 revision 变更或出现并发在途任务时 markMismatchAttention 不得覆盖新仓位', async t => {
  // 1. executeRebalance 查仓返回失配，但查仓期间 pos.revision 并发推进 → 绝不标 attention，不发故障告警
  {
    const h = makeRebalanceHarness(t);
    const pos = h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 140;
    const prv = await h.engine.previewRebalance({}, signal);

    // 预览后远端变为失配，且查仓期间并发更新 pos.revision
    h.remoteState.ewyLongQty = 100;
    h.remoteState.onSnapshot = () => {
      const latest = h.store.getPosition(pos.id)!;
      h.store.upsertPosition({ ...latest, revision: (latest.revision ?? 0) + 1, leg2Qty: '100' });
    };
    await assert.rejects(
      h.engine.executeRebalance({ requestId: 'req-mismatch-race', previewId: prv.previewId }, 'req-mismatch-race', 's1', signal),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_changed',
    );
    const after = h.store.getPosition(pos.id)!;
    assert.equal(after.status, 'open');
    assert.equal(after.leg2Qty, '100');
    assert.equal(after.revision, (pos.revision ?? 0) + 1);
    assert.equal(h.alerts.some(a => a.category === 'exdiv-arb-fault'), false);
  }

  // 2. evaluateKoruAutoRebalance 查仓返回失配，但查仓期间启动并发在途任务 → 跳过且绝不标 attention
  {
    const h = makeRebalanceHarness(t);
    const pos = h.seedPosition({ leg1Qty: '1000', leg2Qty: '140' });
    h.updateConfig({ enabled: true });
    h.remoteState.koruShortQty = 1000;
    h.remoteState.ewyLongQty = 100; // mismatch
    h.remoteState.onSnapshot = () => {
      h.store.upsertJob({
        id: 'exj-concurrent-close',
        requestId: 'req-conc-close',
        eventId: pos.eventId,
        positionId: pos.id,
        action: 'close',
        mode: 'live',
        source: 'manual',
        status: 'running',
        notionalLeg1Usd: pos.notionalLeg1Usd,
        message: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        legs: [],
      });
    };
    const res = await h.engine.evaluateKoruAutoRebalance(signal);
    assert.equal(res.outcome, 'skipped');
    assert.equal(res.message, 'position_changed_during_check');
    assert.equal(h.store.getPosition(pos.id)?.status, 'open');
    assert.equal(h.alerts.some(a => a.category === 'exdiv-arb-fault'), false);
  }
});

test('B-P1-5 & B-P2-1: syncPositionFromRemote/reconcilePosition 并发 pendingConfirmations、position_busy 不毒化回执与 initialLeg2NotionalUsd 缩放', async t => {
  const h = makeRebalanceHarness(t);
  const pos = h.seedPosition({ id: 'exp-sync-conc', status: 'attention', attentionReason: '待同步', leg1Qty: '1000', leg2Qty: '150', initialLeg2NotionalUsd: 18_000 });
  h.remoteState.koruShortQty = 500;
  h.remoteState.ewyLongQty = 75;

  // 1. syncPositionFromRemote 同 requestId 并发复用在途 Promise，异 requestId 遇 position_busy 且不落盘永久 rejected
  let snapshotCalls = 0;
  let enteredSnapshot = false;
  let releaseSnapshot!: () => void;
  const gate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  h.remoteState.onSnapshot = async () => {
    snapshotCalls++;
    enteredSnapshot = true;
    await gate;
  };

  const pA = h.engine.syncPositionFromRemote(pos.id, 'sync-same-1', 's1', signal);
  while (!enteredSnapshot) await new Promise(resolve => setImmediate(resolve));
  const pB = h.engine.syncPositionFromRemote(pos.id, 'sync-same-1', 's1', signal);
  await assert.rejects(
    h.engine.syncPositionFromRemote(pos.id, 'sync-busy-other', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_busy',
  );
  // position_busy 严禁写为永久 rejected
  assert.equal(h.store.getTradeRequestAnySubject('sync-busy-other'), null);
  // 同 requestId 异参数在途拒绝 409 request_reused
  await assert.rejects(
    h.engine.syncPositionFromRemote('exp-other-id', 'sync-same-1', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );

  releaseSnapshot();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(snapshotCalls, 1);
  assert.deepEqual(resA, resB);
  assert.equal(resA.status, 'open');
  assert.equal(resA.leg1Qty, '500');
  assert.equal(resA.leg2Qty, '75');
  // B-P2-1: leg1 从 1000 缩至 500 → initialLeg2NotionalUsd 等比从 18000 缩至 9000
  assert.equal(resA.initialLeg2NotionalUsd, 9000);

  // 解锁后使用刚才触发 position_busy 的原 requestId 重试，命中真实状态校验 not_attention（证明未被毒化）
  h.remoteState.onSnapshot = null;
  await assert.rejects(
    h.engine.syncPositionFromRemote(pos.id, 'sync-busy-other', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'not_attention',
  );

  // B-P2-1: leg1 不变仅 leg2 变化时，syncPositionFromRemote 保持原 initialLeg2NotionalUsd 基线不变
  h.store.upsertPosition({ ...resA, status: 'attention', attentionReason: '仅 EWY 变动' });
  h.remoteState.ewyLongQty = 80;
  const resLeg2Only = await h.engine.syncPositionFromRemote(pos.id, 'sync-leg2-only', 's1', signal);
  assert.equal(resLeg2Only.leg2Qty, '80');
  assert.equal(resLeg2Only.initialLeg2NotionalUsd, 9000);

  // 2. reconcilePosition 同 requestId 并发复用在途 Promise，异 requestId 遇 position_busy 不毒化回执
  h.store.upsertPosition({ ...resLeg2Only, status: 'attention', attentionReason: '核对测试' });
  let recSnapCalls = 0;
  let recEntered = false;
  let releaseRec!: () => void;
  const recGate = new Promise<void>(resolve => { releaseRec = resolve; });
  h.remoteState.onSnapshot = async () => {
    recSnapCalls++;
    recEntered = true;
    await recGate;
  };
  const rA = h.engine.reconcilePosition(pos.id, 'rec-same-1', 's1', signal);
  while (!recEntered) await new Promise(resolve => setImmediate(resolve));
  const rB = h.engine.reconcilePosition(pos.id, 'rec-same-1', 's1', signal);
  await assert.rejects(
    h.engine.reconcilePosition(pos.id, 'rec-busy-other', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_busy',
  );
  assert.equal(h.store.getTradeRequestAnySubject('rec-busy-other'), null);
  releaseRec();
  const [recResA, recResB] = await Promise.all([rA, rB]);
  assert.equal(recSnapCalls, 1);
  assert.deepEqual(recResA, recResB);
  assert.equal(recResA.status, 'open');
  h.remoteState.onSnapshot = null;
});

test('B-P2-5: saveKoruRebalanceConfig 范围校验、窗口约束、revision_conflict 与幂等重放', async t => {
  const h = makeRebalanceHarness(t);
  const rev0 = h.store.getKoruRebalanceConfig().revision;

  // 非法范围 / 非整数 / NaN → 400 invalid_rebalance_config
  const badConfigs: Array<Partial<KoruRebalanceConfig>> = [
    { windowStartBeforeCloseMin: 4 },
    { windowStartBeforeCloseMin: 61 },
    { windowStartBeforeCloseMin: 15.5 },
    { windowEndBeforeCloseMin: 0 },
    { windowEndBeforeCloseMin: 31 },
    { windowStartBeforeCloseMin: 10, windowEndBeforeCloseMin: 10 },
    { windowStartBeforeCloseMin: 8, windowEndBeforeCloseMin: 12 },
    { minDriftPct: 0.1 },
    { maxSlicesPerRound: 25 },
    { maxEwyMultiplierOfBase: 3.5 },
    { positionMismatchTolerancePct: 20 },
    { minDeltaUsd: Number.NaN },
  ];
  for (let i = 0; i < badConfigs.length; i++) {
    assert.throws(
      () => h.engine.saveKoruRebalanceConfig({ expectedRevision: rev0, config: badConfigs[i] }, `bad-cfg-${i}`, 's1'),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_rebalance_config',
      `bad config #${i}`,
    );
  }

  // revision_conflict
  assert.throws(
    () => h.engine.saveKoruRebalanceConfig({ expectedRevision: rev0 + 99, config: { enabled: true } }, 'rev-conflict', 's1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'revision_conflict',
  );

  // 正常保存 + 同 requestId 幂等重放 + 异 payload 409 request_reused
  const payload = { expectedRevision: rev0, config: { enabled: true, minDriftPct: 3 } };
  const saved1 = h.engine.saveKoruRebalanceConfig(payload, 'cfg-idem-1', 's1');
  const saved2 = h.engine.saveKoruRebalanceConfig(payload, 'cfg-idem-1', 's1');
  assert.equal(saved1.revision, rev0 + 1);
  assert.deepEqual(saved2, saved1);
  assert.throws(
    () => h.engine.saveKoruRebalanceConfig({ expectedRevision: rev0, config: { enabled: false } }, 'cfg-idem-1', 's1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );
});

test('#239: 真实 MarketFeed 慢响应/过期源时间不重标报价年龄，自动与人工 EWY 调仓及拆单严格零发单', async t => {
  const initNow = Date.UTC(2026, 11, 16, 20, 40, 0);
  let clock = initNow;
  const now = () => clock;
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-239-'));
  const store = openExDivStore(dataDir, now);
  t.after(() => {
    try { store.close(); } catch { /* closed */ }
    rmSync(dataDir, { recursive: true, force: true });
  });

  const hlClient = makeFakeHlClient();
  const credentials = { apiKey: 'koru-239-key-1234567890', apiSecret: 'koru-239-sec-1234567890' };
  const accounts = createExDivAccounts({
    dataDir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: credentials,
    hlClient,
  });

  type Scenario = {
    tickerAdvanceMs?: number;
    tickerFail?: boolean;
    depthAdvanceMs?: number;
    premiumAdvanceMs?: number;
    depthSourceOffsetMs?: number | null;
    premiumSourceOffsetMs?: number | null;
    hlBookSourceOffsetMs?: number | null;
    onTickerCall?: () => void;
  };
  let scenario: Scenario = {};

  const jsonRes = (data: unknown) => new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  const feed = createExDivMarketFeed({
    now,
    fetchImpl: async (url, init) => {
      if (url.includes('api.hyperliquid.xyz/info')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'perpDexs') return jsonRes([null, { name: 'xyz' }]);
        if (body.type === 'metaAndAssetCtxs') {
          return jsonRes([
            { universe: [{ name: 'xyz:URNM', szDecimals: 2 }] },
            [{ markPx: '50.00', funding: '0.0001', dayNtlVlm: '1000000', openInterest: '1000' }],
          ]);
        }
        if (body.type === 'l2Book') {
          const time = scenario.hlBookSourceOffsetMs === null
            ? undefined
            : clock + (scenario.hlBookSourceOffsetMs ?? 0);
          return jsonRes({
            ...(time !== undefined ? { time } : {}),
            levels: [[{ px: '49.95', sz: '100' }], [{ px: '50.05', sz: '100' }]],
          });
        }
      }
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return jsonRes({
          symbols: ['KORUUSDT', 'EWYUSDT', 'URNMUSDT'].map(symbol => ({
            symbol,
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          })),
        });
      }
      if (url.includes('/fapi/v1/fundingInfo')) {
        return jsonRes([{ symbol: 'KORUUSDT', fundingIntervalHours: 8 }]);
      }
      const sym = new URL(url).searchParams.get('symbol') ?? '';
      if (url.includes('/fapi/v1/depth')) {
        const started = clock;
        if (scenario.depthAdvanceMs) {
          await Promise.resolve();
          clock += scenario.depthAdvanceMs;
        }
        const px = sym === 'KORUUSDT' ? 5.98 : sym === 'EWYUSDT' ? 120.0 : 50.0;
        const sourceTime = scenario.depthSourceOffsetMs === null
          ? undefined
          : started + (scenario.depthSourceOffsetMs ?? 0);
        return jsonRes({
          ...(sourceTime !== undefined ? { E: sourceTime, T: sourceTime } : {}),
          bids: [[String(px - 0.02), '1000']],
          asks: [[String(px + 0.02), '1000']],
        });
      }
      if (url.includes('/fapi/v1/premiumIndex')) {
        const started = clock;
        if (scenario.premiumAdvanceMs) {
          await Promise.resolve();
          clock += scenario.premiumAdvanceMs;
        }
        const idx = sym === 'KORUUSDT' ? '6.00' : sym === 'EWYUSDT' ? '120.00' : '50.00';
        const sourceTime = scenario.premiumSourceOffsetMs === null
          ? undefined
          : started + (scenario.premiumSourceOffsetMs ?? 0);
        return jsonRes({
          symbol: sym,
          markPrice: idx,
          indexPrice: idx,
          lastFundingRate: '0',
          nextFundingTime: clock + 3_600_000,
          ...(sourceTime !== undefined ? { time: sourceTime } : {}),
        });
      }
      if (url.includes('/fapi/v1/ticker/24hr')) {
        scenario.onTickerCall?.();
        if (scenario.tickerAdvanceMs) {
          await Promise.resolve();
          clock += scenario.tickerAdvanceMs;
        }
        if (scenario.tickerFail) {
          return new Response('upstream error', { status: 500 });
        }
        return jsonRes({ quoteVolume: '100000000' });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const placed: Array<{ symbol: string; quantity: string }> = [];
  let remoteKoruShort = 1000;
  let remoteEwyLong = 140;
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(p) {
      p.beforeSend();
      placed.push({ symbol: p.symbol, quantity: p.quantity });
      remoteEwyLong += Number(p.quantity);
      return { status: 'filled', filledQty: p.quantity, avgPrice: '120', remoteOrderId: `bn-239-${placed.length}`, error: null };
    },
    async queryOrder() {
      return { status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: null, error: null };
    },
    async readAccountSnapshot(p): Promise<AccountSnapshot> {
      return {
        venue: 'binance',
        accountId: p.binding.accountId,
        positionModes: Object.fromEntries(p.symbols.map(s => [s, 'one-way' as const])),
        positions: [
          { symbol: 'KORUUSDT', side: 'short', quantity: String(remoteKoruShort) },
          { symbol: 'EWYUSDT', side: 'long', quantity: String(remoteEwyLong) },
        ],
        openOrders: [],
        receivedAt: clock,
      };
    },
    async readAccountBalance(): Promise<AccountBalanceSnapshot> {
      return {
        venue: 'binance',
        accountId: OIL_BINDING.accountId,
        currency: 'USDT',
        equity: '60000',
        available: '50000',
        walletBalance: '60000',
        unrealizedPnl: '0',
        initialMargin: '2000',
        maintMargin: '200',
        usdt: null,
        receivedAt: clock,
      };
    },
  };

  const engine = createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    binanceAdapter,
    now,
    log: () => {},
  });

  // 将 maxQuoteAgeMs 设为 3 秒、开启实盘与自动调仓
  engine.saveSettings(
    { expectedRevision: store.getSettings().revision, settings: { mode: 'live', binanceSource: 'oil', maxQuoteAgeMs: 3_000 } },
    'set-239-init', 's1',
  );
  engine.saveKoruRebalanceConfig(
    { expectedRevision: store.getKoruRebalanceConfig().revision, config: { enabled: true, maxOrderNotionalUsd: 2_000, maxSlicesPerRound: 5 } },
    'cfg-239-init', 's1',
  );

  // target = 3 * 1000 * 6 = 18000, current = 140 * 120 = 16800 → delta = +1200 (10 股)
  const pos: ExDivPosition = {
    id: 'exp-koru-239',
    eventId: KORU_EVENT_ID,
    eventName: 'KORU 3x 多韩国 / EWY 对冲',
    path: 'A',
    mode: 'live',
    status: 'open',
    leg1Venue: 'binance',
    leg1Symbol: 'KORUUSDT',
    leg1Side: 'short',
    leg1Qty: '1000',
    leg1EntryPrice: 6,
    leg1ClosePrice: null,
    leg2Venue: 'binance',
    leg2Symbol: 'EWYUSDT',
    leg2Side: 'long',
    leg2Qty: '140',
    leg2EntryPrice: 120,
    leg2ClosePrice: null,
    notionalLeg1Usd: 6000,
    initialLeg2NotionalUsd: 18_000,
    estimatedPnlUsd: 0,
    realizedPnlUsd: null,
    attentionReason: null,
    openedAt: initNow - 3_600_000,
    closedAt: null,
    updatedAt: initNow - 3_600_000,
  };
  store.upsertPosition(pos);
  const bnKey = createHash('sha256')
    .update(JSON.stringify(['oil', OIL_BINDING.accountId, OIL_BINDING.accountMode, OIL_BINDING.environment, credentials.apiKey]))
    .digest('hex')
    .slice(0, 32);
  store.saveAccountKey('binance', bnKey);

  // 1. 3 秒期限下 ticker/24hr 延迟 6 秒：receivedAt 保持采样起点，自动与人工均零发单
  const tTickerStart = clock;
  scenario = { tickerAdvanceMs: 6_000 };
  const slowTickerQuote = await feed.fetchBinanceQuote!('EWYUSDT', signal);
  assert.equal(slowTickerQuote.receivedAt, tTickerStart);
  assert.equal(slowTickerQuote.bookReceivedAt, tTickerStart);
  assert.equal(slowTickerQuote.indexReceivedAt, tTickerStart);
  assert.equal(effectiveLegQuoteAt(slowTickerQuote), tTickerStart);
  assert.equal(clock - slowTickerQuote.receivedAt, 6_000);

  const autoTicker = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoTicker.outcome, 'skipped_index');
  assert.equal(placed.length, 0);
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );
  assert.equal(placed.length, 0);

  // 2. depth 延迟 6 秒（premiumIndex 已早到）→ 两者均零发单
  scenario = { depthAdvanceMs: 6_000 };
  const autoDepth = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoDepth.outcome, 'skipped_index');
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );
  assert.equal(placed.length, 0);

  // 3. premiumIndex 延迟 6 秒（depth 已早到）→ 两者均零发单
  scenario = { premiumAdvanceMs: 6_000 };
  const autoPrem = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoPrem.outcome, 'skipped_index');
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );
  assert.equal(placed.length, 0);

  // 4. 可选 ticker/24hr 慢失败（延迟 6 秒后返回 HTTP 500）→ 仍判定过期零发单
  scenario = { tickerAdvanceMs: 6_000, tickerFail: true };
  assert.equal((await engine.evaluateKoruAutoRebalance(signal)).outcome, 'skipped_index');
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );
  assert.equal(placed.length, 0);

  // 5. 交易所源时间过期（depth.E/T 落后 4 秒，或 premiumIndex.time 落后 4 秒）即便 HTTP 瞬时返回也拒绝
  scenario = { depthSourceOffsetMs: -4_000 };
  const staleBookQ = await feed.fetchBinanceQuote!('EWYUSDT', signal);
  assert.equal(staleBookQ.bookSourceTimeMs, clock - 4_000);
  assert.equal(effectiveLegQuoteAt(staleBookQ), clock - 4_000);
  assert.equal((await engine.evaluateKoruAutoRebalance(signal)).outcome, 'skipped_index');
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'index_unavailable',
  );

  scenario = { premiumSourceOffsetMs: -4_000 };
  const staleIdxQ = await feed.fetchBinanceQuote!('EWYUSDT', signal);
  assert.equal(staleIdxQ.indexSourceTimeMs, clock - 4_000);
  assert.equal(effectiveLegQuoteAt(staleIdxQ), clock - 4_000);
  assert.equal((await engine.evaluateKoruAutoRebalance(signal)).outcome, 'skipped_index');
  assert.equal(placed.length, 0);

  // 6. 未来源时间（交易所时钟超前 +60s）绝不能延后本地有效期
  const tFuture = clock;
  scenario = { depthSourceOffsetMs: 60_000, premiumSourceOffsetMs: 60_000 };
  const futureQ = await feed.fetchBinanceQuote!('EWYUSDT', signal);
  assert.equal(futureQ.receivedAt, tFuture);
  assert.equal(effectiveLegQuoteAt(futureQ), tFuture);

  // 7. HL xyz 盘口源时间过期（l2Book.time 落后 4s）在 fetchEventQuote 保守保留真实采样时间
  const hlEvent: ExDivEvent = {
    id: 'ev-hl-239',
    path: 'C',
    name: 'URNM 跨所',
    issuer: 'test',
    exDate: '2026-12-29',
    cutoffUtcMs: computeNyCutoffUtcMs('2026-12-29'),
    leg1: { venue: 'hyperliquid-xyz', symbol: 'xyz:URNM', openSide: 'short', dividendUsd: 1, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'URNMUSDT', openSide: 'long', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'not_applicable',
    notes: '',
    builtin: false,
    enabled: true,
    createdAt: clock,
    updatedAt: clock,
  };
  scenario = { hlBookSourceOffsetMs: -4_000 };
  const hlEq = await feed.fetchEventQuote(hlEvent, signal);
  assert.ok(hlEq.leg1);
  assert.equal(hlEq.leg1.bookSourceTimeMs, clock - 4_000);
  assert.equal(effectiveLegQuoteAt(hlEq.leg1), clock - 4_000);

  // 8. 可选 ticker/24hr 立即失败（无延迟）不影响新鲜样本预览，但在确认前过期仍被 beforeSend 门禁拦截
  scenario = { tickerFail: true };
  const freshPrv = await engine.previewRebalance({}, signal);
  assert.equal(freshPrv.plannedQty, '10');
  clock += 3_500; // 越过 maxQuoteAgeMs=3000ms
  await assert.rejects(
    engine.executeRebalance({ requestId: 'req-239-exp', previewId: freshPrv.previewId }, 'req-239-exp', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'quote_stale',
  );
  assert.equal(placed.length, 0);

  // 9. 多笔拆单：第 1 笔新鲜成交，第 2 笔刷新遇到慢 ticker（+6s）立即停单且第 2 笔零发单
  engine.saveKoruRebalanceConfig(
    { expectedRevision: store.getKoruRebalanceConfig().revision, config: { maxOrderNotionalUsd: 600, maxSlicesPerRound: 5 } },
    'cfg-239-slice', 's1',
  );
  let tickerCalls = 0;
  scenario = {
    onTickerCall: () => {
      tickerCalls++;
      // 前 2 次（KORU + EWY 初始抓取）快速完成，第 3 次（第 2 笔拆单刷新 EWY）延迟 6s
      if (tickerCalls >= 3) {
        scenario.tickerAdvanceMs = 6_000;
      }
    },
  };
  const sliceRes = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(sliceRes.outcome, 'partial_stopped');
  assert.equal(placed.length, 1);
  assert.match(sliceRes.job?.message ?? '', /第 2 笔 EWYUSDT 盘口已过期/);

  // 10. #87 审查补充边界：(a) 慢旧并发响应不覆盖 bnSymbolCache/quoteCache；(b) 畸形源时间戳 fail-closed 拒收；(c) placeIoc 内推进时钟触发 beforeSend 拒单
  scenario = {};
  let releaseOldDepth!: () => void;
  const oldDepthGate = new Promise<void>(resolve => { releaseOldDepth = resolve; });
  let oldDepthEntered!: () => void;
  const oldDepthEnteredP = new Promise<void>(resolve => { oldDepthEntered = resolve; });
  let interceptOldDepth = false;
  let subClock = Date.UTC(2026, 11, 16, 20, 45, 0);
  let badDepthTime: unknown = undefined;
  let badPremTime: unknown = undefined;
  const raceFeed = createExDivMarketFeed({
    now: () => subClock,
    fetchImpl: (async (input) => {
      const url = String(input);
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: [{
            symbol: 'EWYUSDT',
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }],
        }), { status: 200 });
      }
      if (url.includes('/fapi/v1/fundingInfo')) return new Response(JSON.stringify([]), { status: 200 });
      if (url.includes('/fapi/v1/depth')) {
        if (badDepthTime !== undefined) {
          return new Response(JSON.stringify({ bids: [['120', '50']], asks: [['120.02', '50']], E: badDepthTime }), { status: 200 });
        }
        if (interceptOldDepth) {
          interceptOldDepth = false;
          const oldE = subClock;
          oldDepthEntered();
          await oldDepthGate;
          return new Response(JSON.stringify({ bids: [['110', '50']], asks: [['110.02', '50']], E: oldE }), { status: 200 });
        }
        return new Response(JSON.stringify({ bids: [['121', '50']], asks: [['121.02', '50']], E: subClock }), { status: 200 });
      }
      if (url.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({
          markPrice: '121', indexPrice: '121', lastFundingRate: '0', nextFundingTime: subClock + 3_600_000,
          time: badPremTime !== undefined ? badPremTime : subClock,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ quoteVolume: '1000000' }), { status: 200 });
    }) as typeof fetch,
  });

  // 先预热 catalog，再让旧请求进入 depth 后卡住，新请求随后完成并写入更新的缓存
  await raceFeed.fetchBinanceQuote!('EWYUSDT', signal);
  subClock += 1_000;
  interceptOldDepth = true;
  const pSlowOld = raceFeed.fetchBinanceQuote!('EWYUSDT', signal);
  await oldDepthEnteredP;
  subClock += 2_000;
  const qNew = await raceFeed.fetchBinanceQuote!('EWYUSDT', signal);
  assert.equal(qNew.bid, 121);
  releaseOldDepth();
  await pSlowOld;
  assert.equal(raceFeed.getCachedBinanceQuote!('EWYUSDT')?.bid, 121, '迟到的旧并发响应不得覆盖更新的 bnSymbolCache');

  badDepthTime = 'bad';
  await assert.rejects(raceFeed.fetchBinanceQuote!('EWYUSDT', signal), /时间戳无效/);
  badDepthTime = undefined;
  badPremTime = -1;
  await assert.rejects(raceFeed.fetchBinanceQuote!('EWYUSDT', signal), /时间戳无效/);
  badPremTime = undefined;

  // (c) placeIoc 内推进时钟，直接触发 beforeSend 拒单
  clock = Date.UTC(2026, 11, 16, 20, 48, 0);
  scenario = {};
  const prvBs = await engine.previewRebalance({}, signal);
  const origPlaceIoc = binanceAdapter.placeIoc;
  let beforeSendBlocked = false;
  binanceAdapter.placeIoc = async params => {
    clock += 4_000; // 越过 maxQuoteAgeMs=3000ms
    try {
      params.beforeSend();
    } catch (err) {
      beforeSendBlocked = true;
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: (err as Error).message };
    }
    return await origPlaceIoc(params);
  };
  const resBs = await engine.executeRebalance({ requestId: 'req-bs-stale', previewId: prvBs.previewId }, 'req-bs-stale', 's1', signal) as { job: ExDivJob };
  assert.equal(beforeSendBlocked, true);
  assert.equal(resBs.job.status, 'failed');
  assert.match(resBs.job.message ?? '', /盘口行情已过期/);
  binanceAdapter.placeIoc = origPlaceIoc;
});

test('P0-6: KORU/EWY 实盘加多严格接入 L205 配额仲裁（预览校验、确认预留/释放、自动映射 blocked_l205、减多豁免）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p06-'));
  let clock = Date.UTC(2026, 11, 16, 20, 40, 0);
  const now = () => clock;
  const store = openExDivStore(dir, now);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let koruIdx = 7.0; // target = 3 * 1000 * 7 = 21000 vs current 150 * 120 = 18000 (+3000 加多)
  let ewyIdx = 120.0;
  const makeQ = (symbol: string, idx: number): ExDivLegQuote => ({
    venue: 'binance', symbol, bid: idx - 0.02, ask: idx + 0.02, mid: idx, markPrice: idx, indexPrice: idx,
    fundingRate: 0, fundingIntervalHours: 8, nextFundingTimeMs: clock + 3_600_000,
    volume24hUsd: 1_000_000, openInterestUsd: null,
    bids: [{ price: idx - 0.02, size: 500 }], asks: [{ price: idx + 0.02, size: 500 }],
    stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5, szDecimals: null, hlAssetId: null,
    receivedAt: clock,
  });
  const feed: ExDivMarketFeed = {
    async refreshEvents() { return new Map(); },
    async fetchEventQuote(ev) {
      return { eventId: ev.id, leg1: makeQ('KORUUSDT', koruIdx), leg2: makeQ('EWYUSDT', ewyIdx), fetchedAt: clock, stale: false, error: null };
    },
    async fetchBinanceQuote(sym) { return makeQ(sym, sym === 'KORUUSDT' ? koruIdx : ewyIdx); },
    getCachedQuote: () => null,
    getCachedBinanceQuote: sym => makeQ(sym, sym === 'KORUUSDT' ? koruIdx : ewyIdx),
    async resolveHlXyzAsset() { return { assetId: 110000, szDecimals: 2 }; },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
  };
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({
    dataDir: dir, oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'k-p06', apiSecret: 's-p06' }, hlClient, now,
  });
  let ewyRemote = 150;
  let placedCount = 0;
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(p) {
      placedCount++;
      ewyRemote += p.side === 'long' ? Number(p.quantity) : -Number(p.quantity);
      return { status: 'filled', filledQty: p.quantity, avgPrice: p.limitPrice, remoteOrderId: `p06-${placedCount}`, error: null };
    },
    async queryOrder() { return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'missing' }; },
    async readAccountSnapshot() {
      return {
        venue: 'binance', accountId: OIL_BINDING.accountId,
        positionModes: { KORUUSDT: 'one-way', EWYUSDT: 'one-way' },
        positions: [
          { symbol: 'KORUUSDT', side: 'short', quantity: '1000' },
          { symbol: 'EWYUSDT', side: 'long', quantity: String(ewyRemote) },
        ],
        openOrders: [], receivedAt: clock,
      };
    },
    async readAccountBalance() {
      return {
        venue: 'binance', accountId: OIL_BINDING.accountId, currency: 'USDT',
        equity: '50000', available: '25000', walletBalance: '50000', unrealizedPnl: '0',
        initialMargin: '2000', maintMargin: '200', usdt: null, receivedAt: clock,
      };
    },
  };

  let quotaDeny = true;
  const quotaCalls: Array<{ stage: string; symbol: string; notionalUsd: number }> = [];
  let activeReservations = 0;
  const engine = createExDivEngine({
    store, feed, accounts, hlClient, binanceAdapter, now,
    checkL205Quota(input) {
      quotaCalls.push({ stage: input.stage, symbol: input.legs[0]?.symbol ?? '', notionalUsd: input.moduleNotionalUsd });
      if (quotaDeny) {
        throw new ContractError(409, 'l205_quota_exceeded', 'L205 账户名义配额已超限');
      }
      if (input.stage === 'confirm') {
        activeReservations++;
        return () => { activeReservations--; };
      }
    },
  });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', maxSingleNotionalUsd: 20_000 } }, 'set-live-p06', 's1');
  engine.saveKoruRebalanceConfig(
    { expectedRevision: 0, config: { enabled: true, maxOrderNotionalUsd: 10_000, pauseAddAboveDiscountRealizedPct: 0, pauseAddAboveDailyFundingBp: 0 } },
    'cfg-p06', 's1',
  );
  store.upsertPosition({
    id: 'exp-p06-1', revision: 0, eventId: KORU_EVENT_ID, eventName: 'KORU / EWY', path: 'A', mode: 'live', status: 'open',
    leg1Venue: 'binance', leg1Symbol: 'KORUUSDT', leg1Side: 'short', leg1Qty: '1000', leg1EntryPrice: 6, leg1ClosePrice: null,
    leg2Venue: 'binance', leg2Symbol: 'EWYUSDT', leg2Side: 'long', leg2Qty: '150', leg2EntryPrice: 120, leg2ClosePrice: null,
    notionalLeg1Usd: 6000, initialLeg2NotionalUsd: 18000, mergedSlices: 1, estimatedPnlUsd: 0, realizedPnlUsd: null,
    attentionReason: null, openedAt: clock - 86_400_000, closedAt: null, updatedAt: clock - 3_600_000,
  });
  const bnKeyHash = createHash('sha256')
    .update(JSON.stringify(['oil', OIL_BINDING.accountId, OIL_BINDING.accountMode, OIL_BINDING.environment, 'k-p06']))
    .digest('hex').slice(0, 32);
  store.saveAccountKey('binance', bnKeyHash);

  // 1. 配额超限时：手动预览直接 409 l205_quota_exceeded，自动调仓映射为 blocked_l205 且零发单
  await assert.rejects(
    engine.previewRebalance({}, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'l205_quota_exceeded',
  );
  const autoBlocked = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoBlocked.outcome, 'blocked_l205');
  assert.equal(placedCount, 0);
  assert.equal(activeReservations, 0);

  // 2. 放行配额后：手动预览校验 + 确认预留并在 finally 释放，无泄漏
  quotaDeny = false;
  quotaCalls.length = 0;
  const prvOk = await engine.previewRebalance({}, signal);
  assert.equal(quotaCalls.length, 1);
  assert.equal(quotaCalls[0]?.stage, 'preview');
  assert.equal(quotaCalls[0]?.symbol, 'EWYUSDT');
  const execOk = await engine.executeRebalance({ requestId: 'req-p06-exec', previewId: prvOk.previewId }, 'req-p06-exec', 's1', signal) as { job: ExDivJob };
  assert.equal(execOk.job.status, 'completed');
  assert.equal(quotaCalls.length, 2);
  assert.equal(quotaCalls[1]?.stage, 'confirm');
  assert.equal(activeReservations, 0, '调仓完成后必须释放 L205 配额预留');

  // 3. 跌市减多（reduceOnly）即使配额超限也必须放行豁免
  quotaDeny = true;
  koruIdx = 5.0; // target = 15000 < current 175 * 120 = 21000（减多）
  quotaCalls.length = 0;
  const prvReduce = await engine.previewRebalance({}, signal);
  assert.equal(prvReduce.reduceOnly, true);
  assert.equal(quotaCalls.length, 0);
  const execReduce = await engine.executeRebalance({ requestId: 'req-p06-red', previewId: prvReduce.previewId }, 'req-p06-red', 's1', signal) as { job: ExDivJob };
  assert.equal(execReduce.job.status, 'completed');
  assert.equal(quotaCalls.length, 0);
});

test('#274 / #48 P1-5 & P0-1: 无关模块 L205 故障豁免跌市减多与恢复路径（阻断涨市加多），且调仓查无收敛严格按 <= step/2', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-reb-p15-'));
  let clock = Date.UTC(2026, 6, 15, 19, 45, 0); // 美东 15:45 交易日收盘窗内
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  let koruIdx = 5.0;
  let ewyIdx = 100.0;
  let remoteKoru = 1000;
  let remoteEwy = 200; // current = 20,000；koruIdx=5 -> target = 15,000（跌市减多）
  const externalActions: (string | undefined)[] = [];
  let placeMode: 'fill' | 'timeout' = 'fill';
  let snapshots = 0;
  let hasOrder = false;

  const makeQ = (sym: string, px: number): ExDivLegQuote => ({
    venue: 'binance', symbol: sym, bid: px - 0.05, ask: px + 0.05, mid: px, markPrice: px, indexPrice: px,
    fundingRate: 0, fundingIntervalHours: 8, nextFundingTimeMs: null, volume24hUsd: 80_000_000, openInterestUsd: 20_000_000,
    bids: [{ price: px - 0.05, size: 10_000 }], asks: [{ price: px + 0.05, size: 10_000 }],
    stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5, szDecimals: null, hlAssetId: null,
    receivedAt: clock,
  });
  const feed: ExDivMarketFeed = {
    async refreshEvents() { return new Map(); },
    async fetchEventQuote(event) {
      return { eventId: event.id, leg1: makeQ('KORUUSDT', koruIdx), leg2: makeQ('EWYUSDT', ewyIdx), fetchedAt: clock, stale: false, error: null };
    },
    async fetchBinanceQuote(symbol) {
      return symbol === 'KORUUSDT' ? makeQ('KORUUSDT', koruIdx) : makeQ('EWYUSDT', ewyIdx);
    },
    getCachedQuote: () => ({ eventId: KORU_EVENT_ID, leg1: makeQ('KORUUSDT', koruIdx), leg2: makeQ('EWYUSDT', ewyIdx), fetchedAt: clock, stale: false, error: null }),
    getCachedBinanceQuote: sym => (sym === 'KORUUSDT' ? makeQ('KORUUSDT', koruIdx) : makeQ('EWYUSDT', ewyIdx)),
    async resolveHlXyzAsset() { return { assetId: 110_001, szDecimals: 2 }; },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
  };
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient: makeFakeHlClient(), now: () => clock,
    oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: 'k-p15', apiSecret: 's-p15' },
  });
  const binance: ExDivBinanceAdapter = {
    async placeIoc(p) {
      if (placeMode === 'timeout') {
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
      }
      const q = Number(p.quantity);
      remoteEwy = p.side === 'long' ? remoteEwy + q : remoteEwy - q;
      return { status: 'filled', filledQty: p.quantity, avgPrice: String(ewyIdx), remoteOrderId: `ord-${Date.now()}`, error: null };
    },
    async queryOrder() {
      return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: '-2013' };
    },
    async readAccountSnapshot() {
      snapshots++;
      return {
        venue: 'binance', accountId: OIL_BINDING.accountId,
        positionModes: { KORUUSDT: 'one-way', EWYUSDT: 'one-way' },
        positions: [
          { symbol: 'KORUUSDT', side: 'short', quantity: String(remoteKoru) },
          { symbol: 'EWYUSDT', side: 'long', quantity: String(remoteEwy) },
        ],
        openOrders: hasOrder ? [{ symbol: 'EWYUSDT', clientOrderId: 'pending', remoteId: '1' }] : [], receivedAt: clock,
      };
    },
    async readAccountBalance() {
      return {
        venue: 'binance', accountId: OIL_BINDING.accountId, currency: 'USDT',
        equity: '50000', available: '25000', walletBalance: '50000', unrealizedPnl: '0',
        initialMargin: '2000', maintMargin: '200', usdt: null, receivedAt: clock,
      };
    },
  };

  // 模拟 L205 无关模块存储故障：仅拦截 action === 'open'，对 action === 'close' 豁免返回 []
  const engine = createExDivEngine({
    store, feed, accounts, hlClient: makeFakeHlClient(), binanceAdapter: binance, now: () => clock,
    externalOilConflicts: (_syms, action) => {
      externalActions.push(action);
      return action === 'close' ? [] : ['unrelated module store degraded'];
    },
  });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', binanceSource: 'oil', maxSingleNotionalUsd: 50_000 } }, 'p15-set', 's1');
  engine.saveKoruRebalanceConfig({
    expectedRevision: 0,
    config: { enabled: true, maxOrderNotionalUsd: 10_000, maxEwyNotionalUsd: 500_000, positionMismatchTolerancePct: 2 },
  }, 'p15-cfg', 's1');

  const posId = 'exp-koru-p15';
  store.upsertPosition({
    id: posId, eventId: KORU_EVENT_ID, eventName: 'KORU/EWY', path: 'A', mode: 'live', status: 'open',
    leg1Venue: 'binance', leg1Symbol: 'KORUUSDT', leg1Side: 'short', leg1Qty: '1000', leg1EntryPrice: 5, leg1ClosePrice: null,
    leg2Venue: 'binance', leg2Symbol: 'EWYUSDT', leg2Side: 'long', leg2Qty: '200', leg2EntryPrice: 100, leg2ClosePrice: null,
    notionalLeg1Usd: 5000, initialLeg2NotionalUsd: 20_000, mergedSlices: 1, estimatedPnlUsd: 0, realizedPnlUsd: null,
    attentionReason: null, openedAt: clock - 86_400_000, closedAt: null, updatedAt: clock - 3_600_000,
  });
  const bnKeyHash = createHash('sha256')
    .update(JSON.stringify(['oil', OIL_BINDING.accountId, OIL_BINDING.accountMode, OIL_BINDING.environment, 'k-p15']))
    .digest('hex').slice(0, 32);
  store.saveAccountKey('binance', bnKeyHash);

  // 1. 跌市减多（reduceOnly: true）在无关模块故障时必须放行（preview + execute）
  const prvReduce = await engine.previewRebalance({ positionId: posId }, signal);
  assert.equal(prvReduce.reduceOnly, true);
  assert.ok(externalActions.every(a => a === 'close'));
  const execReduce = await engine.executeRebalance({ requestId: 'p15-red', previewId: prvReduce.previewId }, 'p15-red', 's1', signal) as { job: ExDivJob; position: ExDivPosition };
  assert.equal(execReduce.job.status, 'completed');
  assert.equal(execReduce.position.leg2Qty, '150');
  assert.equal(remoteEwy, 150);

  // 2. 涨市加多（reduceOnly: false）在无关模块故障时必须按 open 口径被阻断
  koruIdx = 8.0; // target = 24,000 > current 15,000（涨市加多）
  await assert.rejects(
    engine.previewRebalance({ positionId: posId }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && (err.code === 'external_conflict' || err.code === 'l205_conflict'),
  );
  const autoAddBlocked = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoAddBlocked.outcome, 'blocked_l205');

  // 3. 自动跌市减多同样豁免无关模块故障并放行
  koruIdx = 4.0; // target = 12,000 < current 15,000
  clock += 65_000; // 避开 lastBlockedCheck 60s 节流
  const autoReduce = await engine.evaluateKoruAutoRebalance(signal);
  assert.equal(autoReduce.outcome, 'completed');
  assert.equal(autoReduce.position?.leg2Qty, '120');

  // 4. 异常恢复路径（syncPositionFromRemote 与无任务 reconcilePosition）同样传 action='close' 豁免无关模块故障
  const curPos = store.getPosition(posId)!;
  store.upsertPosition({ ...curPos, status: 'attention', attentionReason: 'mismatch', updatedAt: clock });
  const synced = await engine.syncPositionFromRemote(posId, 'p15-sync', 's1', signal);
  assert.equal(synced.status, 'open');

  // 5. P0-1 调仓查无收敛：大仓（1000 EWY）小额调仓（10 EWY = 1% < 2% tolPct）实际已成交 -> strictHalfStep 拒绝误收敛
  const bigPos = store.getPosition(posId)!;
  store.upsertPosition({ ...bigPos, leg1Qty: '1000', leg2Qty: '1000', status: 'open', revision: (bigPos.revision ?? 0) + 1, updatedAt: clock });
  remoteKoru = 1000;
  remoteEwy = 1000;
  koruIdx = 33.0; // target = 99,000 < current 100,000 -> 减多 10 股（占 1000 股的 1%，小于 2% positionMismatchTolerancePct）
  const prvSmall = await engine.previewRebalance({ positionId: posId }, signal);
  assert.equal(prvSmall.plannedQty, '10');
  placeMode = 'timeout';
  const attnReb = await engine.executeRebalance({ requestId: 'p01-reb', previewId: prvSmall.previewId }, 'p01-reb', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(attnReb.position.status, 'attention');
  remoteEwy = 990; // 交易所实际已减多成交 10 股
  clock += 30_000;
  await engine.reconcilePosition(posId, 'p01-reb-rec-2', 's1', signal);
  clock += 100_000;
  externalActions.length = 0;
  snapshots = 0;
  const rebRec3 = await engine.reconcilePosition(posId, 'p01-reb-rec-3', 's1', signal);
  assert.deepEqual(externalActions, ['close']);
  assert.equal(snapshots, 1, '确实进入核仓，不能被无关模块故障提前拦截');
  assert.equal(rebRec3.status, 'attention', '调仓查无收敛禁止使用 2% 百分比容差抹除 1% 真成交');
  assert.equal(store.getJob(attnReb.job.id)?.legs[0]?.status, 'uncertain');
  clock += 6_000;
  remoteEwy = 999.9949;
  assert.equal((await engine.reconcilePosition(posId, 'p01-reb-over', 's1', signal)).status, 'attention');
  clock += 6_000;
  remoteEwy = 999.995;
  hasOrder = true;
  assert.equal((await engine.reconcilePosition(posId, 'p01-reb-order', 's1', signal)).status, 'attention');
  assert.equal(store.getJob(attnReb.job.id)?.legs[0]?.status, 'uncertain');
  clock += 6_000;
  hasOrder = false;
  externalActions.length = 0;
  const recovered = await engine.reconcilePosition(posId, 'p01-reb-half', 's1', signal);
  assert.equal(snapshots, 4);
  assert.deepEqual(externalActions, ['close', 'close']);
  assert.equal(recovered.status, 'open');
  assert.equal(recovered.leg2Qty, '1000');
  assert.equal(store.getJob(attnReb.job.id)?.legs[0]?.status, 'canceled');
});
