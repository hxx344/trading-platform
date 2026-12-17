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
  createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome,
} from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { KORU_BASELINE_SHARES, KORU_EVENT_ID } from '../src/exdiv-arb/koru-monitor.ts';
import type { ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type {
  ExDivEvent, ExDivEventQuote, ExDivJob, ExDivLegQuote, ExDivPosition, KoruRebalanceConfig,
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
  h.updateConfig({ maxEwyMultiplierOfBase: 2.0, maxEwyNotionalUsd: 19_200, maxOrderNotionalUsd: 5_000 });
  h.advanceClock(5_000); // 仅过 5s (< 60s)
  await h.engine.evaluateKoruAutoRebalance(signal);
  assert.equal(h.placed.length, 1);
  assert.equal(h.placed[0]!.quantity, '10');
  assert.equal(h.store.getPosition('exp-koru-live-1')!.leg2Qty, '160');
  assert.equal(h.store.getKoruRebalanceState().lastAutoOutcome, 'partial_capped');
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
