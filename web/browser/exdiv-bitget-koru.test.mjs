// Bitget 50× 跨所四腿 + 海力士保证金护盾（#/exdiv-arb/bitget-koru）无头 Chrome 双视口验收测试（全离线）。
// mock 100% 对齐 src/exdiv-arb/bitget-koru/types.ts（含 previewId / expectedTermsRevision / expiresAt / risk.reduceOnlyWindowActive）。
// 覆盖：1280/390 双视口零 CSP / 零内联 style / 零横向溢出、两步派息条款确认、预览→执行全参数绑定与防漂移清预览、
// OKX source/Override 键名、凭据保存与切页清零、busy 期间急停可点、409 preview_stale 与 503 degraded 错误提示。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath } from '../../src/trade-request.ts';
import { computeDividendTermsHash } from '../../web/src/exdiv-arb/bitget-koru-form.ts';
import { defaultExDivSettings } from '../../src/exdiv-arb/store.ts';
import { pairOrderType } from '../../src/exdiv-arb/bitget-koru/pricing.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../../src/exdiv-arb/http.ts';
import { createBitgetKoruEngine } from '../../src/exdiv-arb/bitget-koru/engine.ts';
import { createFakeBitgetKoruHarness } from '../../test/helpers/fake-bitget-koru.ts';
import { hash, hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';
import { lossBreakerView } from './loading-fixture.mjs';

function makeLegacyExDivState(now) {
  return {
    settings: { ...defaultExDivSettings(now), mode: 'live' },
    now,
    crossSession: 'a'.repeat(64),
    accounts: {
      binanceSource: 'dedicated',
      oilBinanceAvailable: false,
      dedicatedBinance: { configured: false, status: 'missing', error: null },
      hyperliquidXyz: { configured: false, status: 'missing', error: null },
      activeBinanceReady: false,
      activeHlReady: false,
    },
    events: [],
    positions: [],
    recentJobs: [],
    busySymbols: ['KORUUSDT'],
    attentionCount: 2,
    lastRefreshAt: now,
    lastRefreshError: null,
    cross: { rows: [], uid: '1001', binding: 'demo', liveBlock: null, nav: { day: '2026-12-23', SQQQ: 40, TQQQ: 54 } },
  };
}

function makeBitgetKoruState(now, overrides = {}) {
  const dividendTerms = {
    confirmed: true,
    inSettlementQueue: true,
    snapshotTimeUtc8: new Date(now + 86_400_000).toISOString(),
    basis: 'announced',
    expectedDividendPct: 2.8,
    reduceOnlyWindowStartUtc8: '',
    reduceOnlyWindowEndUtc8: '',
    termsRevision: 2,
    confirmedAt: now - 60_000,
    confirmedTermsHash: '',
  };
  dividendTerms.confirmedTermsHash = computeDividendTermsHash(dividendTerms);

  const legs = [
    {
      venue: 'bitget',
      symbol: 'KORUUSDT',
      venueSymbol: 'KORUUSDT',
      bids: [{ price: '49.800', size: '1200' }],
      asks: [{ price: '49.820', size: '1200' }],
      bestBid: '49.800',
      bestAsk: '49.820',
      mid: '49.810',
      spreadBps: 4.0,
      markPrice: '49.815',
      indexPrice: '49.850',
      fundingRate: 0.0002,
      fundingIntervalHours: 8,
      nextFundingTime: now + 3_600_000,
      spec: { venue: 'bitget', symbol: 'KORUUSDT', venueSymbol: 'KORUUSDT', tickSize: '0.001', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '50000', contractMultiplier: '1', minNotionalUsd: '5' },
      tiers: [{ maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 50, imr: 0.02, mmr: 0.01 }],
      tierSource: 'fallback',
      bookSourceTs: now - 180,
      bookReceivedAt: now - 100,
      effectiveBookAt: now - 180,
      error: null,
    },
    {
      venue: 'bitget',
      symbol: 'SKHYNIXUSDT',
      venueSymbol: 'SKHYNIXUSDT',
      bids: [{ price: '142.10', size: '300' }],
      asks: [{ price: '142.15', size: '300' }],
      bestBid: '142.10',
      bestAsk: '142.15',
      mid: '142.125',
      spreadBps: 3.5,
      markPrice: '142.12',
      indexPrice: '142.11',
      fundingRate: 0.00012,
      fundingIntervalHours: 8,
      nextFundingTime: now + 3_600_000,
      spec: { venue: 'bitget', symbol: 'SKHYNIXUSDT', venueSymbol: 'SKHYNIXUSDT', tickSize: '0.01', quantityStep: '0.01', minQuantity: '0.01', maxQuantity: '10000', contractMultiplier: '1', minNotionalUsd: '5' },
      tiers: [{ maxNotionalUsd: 200_000, maxShares: null, maxLeverage: 75, imr: 1 / 75, mmr: 0.00667 }],
      tierSource: 'fallback',
      bookSourceTs: now - 190,
      bookReceivedAt: now - 110,
      effectiveBookAt: now - 190,
      error: null,
    },
    {
      venue: 'binance',
      symbol: 'KORUUSDT',
      venueSymbol: 'KORUUSDT',
      bids: [{ price: '49.790', size: '1200' }],
      asks: [{ price: '49.810', size: '1200' }],
      bestBid: '49.790',
      bestAsk: '49.810',
      mid: '49.800',
      spreadBps: 4.0,
      markPrice: '49.805',
      indexPrice: '49.850',
      fundingRate: -0.00324,
      fundingIntervalHours: 8,
      nextFundingTime: now + 3_600_000,
      spec: { venue: 'binance', symbol: 'KORUUSDT', venueSymbol: 'KORUUSDT', tickSize: '0.001', quantityStep: '0.1', minQuantity: '0.1', maxQuantity: '50000', contractMultiplier: '1', minNotionalUsd: '5' },
      tiers: [{ maxNotionalUsd: 250_000, maxShares: null, maxLeverage: 25, imr: 0.04, mmr: 0.02 }],
      tierSource: 'venue',
      bookSourceTs: now - 160,
      bookReceivedAt: now - 90,
      effectiveBookAt: now - 160,
      error: null,
    },
    {
      venue: 'okx',
      symbol: 'KORUUSDT',
      venueSymbol: 'KORU-USDT-SWAP',
      bids: [{ price: '49.795', size: '1000' }],
      asks: [{ price: '49.815', size: '1000' }],
      bestBid: '49.795',
      bestAsk: '49.815',
      mid: '49.805',
      spreadBps: 4.0,
      markPrice: '49.808',
      indexPrice: '49.850',
      fundingRate: -0.0008,
      fundingIntervalHours: 8,
      nextFundingTime: now + 3_600_000,
      spec: { venue: 'okx', symbol: 'KORUUSDT', venueSymbol: 'KORU-USDT-SWAP', tickSize: '0.001', quantityStep: '1', minQuantity: '1', maxQuantity: '50000', contractMultiplier: '1', minNotionalUsd: '5' },
      tiers: [{ maxNotionalUsd: null, maxShares: 50_000, maxLeverage: 20, imr: 0.05, mmr: 0.025 }],
      tierSource: 'fallback',
      bookSourceTs: now - 210,
      bookReceivedAt: now - 120,
      effectiveBookAt: now - 210,
      error: null,
    },
  ];

  const risk = {
    bitgetEquityUsd: 32_000,
    bitgetImUsd: 7_500,
    bitgetMmUsd: 3_600,
    bitgetKoruNotionalUsd: 120_000,
    bitgetLagDropPct: 5.0,
    preShockBufferPct: 23.67,
    postShockBufferPct: 18.67,
    minBitgetLagBufferPct: 7.5,
    lagGuardStatus: 'ok',
    lagGuardReason: '扣减 -5.0% 冲击后仍余 18.67% 安全垫。',
    counterEquityUsd: 28_000,
    counterImUsd: 8_000,
    counterMmUsd: 4_000,
    counterKoruNotionalUsd: 120_000,
    tolerableBitgetDivergencePct: 23.67,
    tolerableCounterDivergencePct: 20.0,
    externalPositionsDetected: [
      {
        venue: 'binance',
        uidMasked: 'bn***4410',
        symbol: 'KORUUSDT',
        side: 'short',
        remoteQty: '2800',
        moduleOwnedQty: '2400',
        externalQty: '400',
        notionalUsd: 19_940,
        note: 'L205 外部存量，计入档位但不误平',
      },
    ],
    gateBlockers: [],
    reduceOnlyWindowActive: false,
  };

  return {
    version: 1,
    updatedAt: now,
    degradedReason: null,
    config: {
      revision: 3,
      counterVenue: 'binance',
      makerVenue: 'binance',
      maxDeviationUsd: 5000,
      resumeDeviationUsd: 2000,
      hynixRatio: 1.5,
      hynixSplitMode: 'split_50_50',
      lagDropPct: 5.0,
      minBitgetLagBufferPct: 7.5,
      poolFaultPolicy: 'pause_all',
      totalCapitalUsd: 60_000,
      defaultSliceUsd: 5_000,
      maxSlippageBps: 25,
      maxChaseAttempts: 3,
      chaseWaitMs: 1_500,
      sliceIntervalSec: 1,
      maxSpreadBps: 80,
      maxBookAgeMs: 10_000,
      fees: { bitgetMakerBps: 2, bitgetTakerBps: 6, binanceMakerBps: 0, binanceTakerBps: 5, okxMakerBps: 2, okxTakerBps: 5 },
      caps: { bitgetPerContractUsd: 200_000, binanceHynixPerContractUsd: 200_000, binanceKoruUsd: 250_000, okxHynixPerContractUsd: 200_000, okxKoruMaxShares: 50_000 },
      dividendTerms,
      fundingTrapThresholdBps: 25,
      warnCounterDivergencePct: 10,
      updatedAt: now - 1_000,
    },
    market: {
      refreshedAt: now - 200,
      stale: false,
      koruDiscountRealizedPct: 42.5,
      fundingTrap: {
        active: true,
        severity: 'critical',
        reason: '对手所 KORU 除息前资金费率为 -32.4 bp，超出 25 bp 陷阱阈值',
        nextSettlementUtc8: '2026-12-29 08:00 UTC+8',
        netCycleBps: -32.4,
        netDailyBps: -97.2,
        trappedSymbols: ['KORUUSDT'],
      },
      legs,
      errors: [],
    },
    accounts: {
      trading: [
        { venue: 'bitget', source: 'native', uidMasked: '7710…4421', accountMode: 'cross', importId: 'choose-bg', bound: false },
        { venue: 'binance', source: 'oil', uidMasked: '3308…8812', accountMode: 'portfolio-margin', importId: 'choose-bn', bound: false },
      ],
      bitget: {
        accountId: 'bitget-dedicated',
        venue: 'bitget',
        source: 'dedicated',
        label: 'Bitget 主号',
        enabled: true,
        configured: true,
        uidMasked: 'bg***8821',
        apiKeyMasked: 'bg_****a91f',
        accountMode: 'cross',
        posMode: 'one-way',
        status: 'ready',
        attentionReason: null,
        equityUsd: 32_000,
        availableUsd: 24_500,
        imUsd: 7_500,
        mmUsd: 3_600,
        maxKoruSharesOverride: null,
        maxHynixUsdOverride: null,
        ownedQtyBySymbol: { KORUUSDT: '2400', SKHYNIXUSDT: '630', SKHYUSDT: '630' },
        externalQtyBySymbol: { KORUUSDT: '0', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
        sharedMainUidGroup: null,
        warnings: [],
        error: null,
        updatedAt: now - 500,
      },
      binance: {
        accountId: 'binance-dedicated',
        venue: 'binance',
        source: 'dedicated',
        label: 'Binance 对手号',
        enabled: true,
        configured: true,
        uidMasked: 'bn***4410',
        apiKeyMasked: 'bn_****7c22',
        accountMode: 'standard',
        posMode: 'one-way',
        status: 'ready',
        attentionReason: null,
        equityUsd: 28_000,
        availableUsd: 20_000,
        imUsd: 8_000,
        mmUsd: 4_000,
        maxKoruSharesOverride: null,
        maxHynixUsdOverride: null,
        ownedQtyBySymbol: { KORUUSDT: '2400', SKHYNIXUSDT: '630', SKHYUSDT: '630' },
        externalQtyBySymbol: { KORUUSDT: '400', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
        sharedMainUidGroup: null,
        warnings: [],
        error: null,
        updatedAt: now - 500,
      },
      okx: [
        {
          accountId: 'okx-sub-1',
          venue: 'okx',
          source: 'dedicated',
          label: 'OKX-子户A',
          enabled: true,
          configured: true,
          uidMasked: 'ox***1001',
          apiKeyMasked: 'ox_****3e11',
          accountMode: 'cross',
          posMode: 'one-way',
          status: 'active_token',
          attentionReason: null,
          equityUsd: 26_000,
          availableUsd: 19_500,
          imUsd: 6_500,
          mmUsd: 3_200,
          maxKoruSharesOverride: 50_000,
          maxHynixUsdOverride: 200_000,
          ownedQtyBySymbol: { KORUUSDT: '1200', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
          externalQtyBySymbol: { KORUUSDT: '100', SKHYNIXUSDT: '0', SKHYUSDT: '0' },
          sharedMainUidGroup: 'grp-1',
          warnings: [],
          error: null,
          updatedAt: now - 500,
        },
      ],
    },
    risk,
    exposure: {
      koruBitgetLongShares: '2400',
      koruCounterShortShares: '2400',
      koruNetShares: '0',
      skhynixBitgetShortShares: '630',
      skhynixCounterLongShares: '630',
      skhynixNetShares: '0',
      skhyBitgetShortShares: '630',
      skhyCounterLongShares: '630',
      skhyNetShares: '0',
      totalNotionalDriftUsd: 0,
      balanced: true,
    },
    desk: {
      plan: {
        venue: 'binance', makerVenue: 'binance', asOf: now, expiresAt: now + 120_000, revision: 3, maximum: 120000, account: 'Binance',
        drop: 5, worst: 2100, stressIssue: null, issue: null,
        stress: [-5,0,10].flatMap(k => [-2,0,2].map(h => ({ k,h,bg: 10100 + 1000*k - 1500*h,ct: 24000 - 1000*k + 1500*h }))),
        quote: { targetUsd: 5000, shares: 100, until: now + 90000000, gross: 140, prices: [], entry: 6, exit: 3,
          funding: 4, periods: [{ at: now + 3600000, legs: ['binance/KORUUSDT'], cost: 4 }], fees: 14, takerFees: 24,
          net: 113, conservative: 103, maxEntryBp: 238, breakEvenPct: 0.54, roi: 0.188 },
      },
      events: [{ venue: 'OKX', text: 'KORU · SCHEDULED · LARGE', url: 'https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism', at: now, warning: true }],
      statement: { snapshot: now + 86400000, checked: now, qty: null, expected: null, received: null, funding: -2, note: '等待快照', bills: [] },
      portfolio: { expiresAt: now + 120_000, rows: [], realized: 301, fees: 28, floating: 19, exit: 255, exitFees: 26, carry: 21, issue: null },
      history: Array.from({ length: 50 }, (_,i) => ({ t: now - (49-i)*8000, bg: 10100 + 120 * Math.cos(i/6),
        ct: 12300 + 125*Math.sin(i/8), basis: i===22 ? null : 10 + Math.sin(i/6) + 0.2*Math.sin(i) })),
    },
    capitalPlan: {
      totalCapitalUsd: 60_000,
      counterVenue: 'binance',
      hynixRatio: 1.5,
      hynixSplitMode: 'split_50_50',
      recommendedBitgetUsd: 29_000,
      recommendedCounterUsd: 31_000,
      recommendedBitgetPct: 48.3,
      recommendedCounterPct: 51.7,
      safeMaxKoruUsd: 180_000,
      safeMaxKoruShares: '3610.83',
      bindingConstraint: '总本金（满足 -5% 滞后护栏）',
      legsBreakdown: [
        { venue: 'bitget', symbol: 'KORUUSDT', side: 'buy', notionalUsd: 180_000, shares: '3610.83', imUsd: 3_600, mmUsd: 1_800, maxLeverage: 50, tierSource: 'fallback', makerFeeBps: 2, takerFeeBps: 6 },
        { venue: 'binance', symbol: 'KORUUSDT', side: 'sell', notionalUsd: 180_000, shares: '3610.83', imUsd: 7_200, mmUsd: 3_600, maxLeverage: 25, tierSource: 'venue', makerFeeBps: 0, takerFeeBps: 5 },
      ],
      roundTripMakerFeeUsd: 180,
      roundTripMakerTakerFeeUsd: 396,
      roundTripTakerFeeUsd: 990,
      expectedGrossDividendUsd: 5_040,
      expectedFundingDragUsd: 450,
      expectedBasisCostUsd: 270,
      expectedNetPnlUsd: 3_924,
      expectedNetRoiPct: 2.18,
      expectedNetRoiOnCapitalPct: 6.54,
    },
    activeJob: null,
    recentJobs: [
      {
        id: 'job-bg-001',
        requestId: 'req-job-001',
        action: 'open',
        status: 'completed',
        message: '四腿分批建仓完成',
        targetKoruUsd: 20_000,
        targetKoruShares: '400',
        counterVenue: 'binance',
        l084Exempt: false,
        stopRequested: false,
        createdAt: now - 60_000,
        updatedAt: now - 30_000,
        orders: [
          {
            clOrdId: 'bk1aabbccddeeffbk000101',
            jobId: 'job-bg-001',
            venue: 'bitget',
            accountId: 'bitget-dedicated',
            uidMasked: 'bg***8821',
            role: 'bk',
            symbol: 'KORUUSDT',
            side: 'buy',
            orderType: 'post_only',
            reduceOnly: false,
            price: '49.800',
            qty: '600',
            remoteOrdId: 'bg-ord-1',
            status: 'filled',
            filledQty: '600',
            avgPx: '49.800',
            fee: '5.98',
            bookedFilledQty: '600',
            bookedFee: '5.98',
            fillsByTradeId: {},
            lastPossibleSendAt: null,
            consecutiveMisses: 0,
            lastError: null,
            createdAt: now - 55_000,
            updatedAt: now - 30_000,
          },
        ],
      },
    ],
    ledgerBlocked: false,
    ledgerBlockedReason: null,
    blockedUids: [],
    attentionAccounts: [],
    tokenHolderUid: 'ox***1001',
    ...overrides,
  };
}

// 开仓分拆两种海力士合约，平仓覆盖已有的 Binance 对手仓，各合约按股数配对。
function makePreviewPlan(close, config, slice) {
  const counter = close ? 'binance' : config.counterVenue;
  const legs = [];
  for (const [symbol, suffix, price] of [['KORUUSDT', 'k', 50], ['SKHYNIXUSDT', 's', 150], ['SKHYUSDT', 'a', 150]]) {
    const koru = symbol === 'KORUUSDT';
    const qty = (koru ? 400 : 100) * (close ? 6 : 1);
    for (const venue of ['bitget', counter]) {
      const bg = venue === 'bitget';
      const long = koru === bg;
      const orderType = pairOrderType(config, venue) ?? 'post_only';
      const fee = config.fees[venue + (orderType === 'market' ? 'TakerBps' : 'MakerBps')];
      const prefix = bg ? (close ? 'c' : 'b') : (close ? 'x' : 'o');
      legs.push({
        venue, symbol, role: prefix + suffix,
        accountId: bg ? 'bitget-dedicated' : counter === 'binance' ? 'binance-dedicated' : 'okx-sub-1',
        uidMasked: bg ? 'bg***8821' : counter === 'binance' ? 'bn***4410' : 'ox***1001',
        side: long !== close ? 'buy' : 'sell', reduceOnly: close, orderType,
        shares: String(qty), limitPrice: String(price), notionalUsd: qty * price,
        estimatedFeeUsd: qty * price * fee / 10_000,
      });
    }
  }
  const { makerVenue, maxDeviationUsd, resumeDeviationUsd } = config;
  const group = { completed: 0, total: Math.ceil((close ? 120_000 : 20_000) / slice), nextAt: null, pauseReason: null };
  return { legs, estimatedFeeUsd: legs.reduce((sum, leg) => sum + leg.estimatedFeeUsd, 0),
    parallel: config.counterVenue === 'binance' ? { makerVenue, maxDeviationUsd, resumeDeviationUsd,
      effectiveLimitUsd: Math.min(4000, maxDeviationUsd), deviationUsd: -100, koru: group, hynix: group } : undefined };
}

async function assertCleanLayout(page, label) {
  const report = await page.evaluate(() => {
    const inlineStyles = [...document.querySelectorAll('[style]')].filter(el => el.getAttribute('style')?.trim());
    const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
    const wraps = [...document.querySelectorAll('.exdiv-table-wrap')].map(el => ({
      overflowX: getComputedStyle(el).overflowX,
    }));
    return {
      inlineStyleCount: inlineStyles.length,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      overflow,
      wraps,
    };
  });
  assert.equal(report.inlineStyleCount, 0, `${label}: 严禁存在内联 style 属性`);
  assert.equal(report.overflow, false, `${label}: 页面不得横向溢出 (${report.scrollWidth} > ${report.clientWidth})`);
  for (const w of report.wraps) {
    assert.ok(w.overflowX === 'auto' || w.overflowX === 'scroll', `${label}: .exdiv-table-wrap 须支持独立横向滚动`);
  }
}

test('Bitget 50× 四腿专页：真实 types.ts 契约、双视口、两步确认、预览参数绑定、凭据清零、busy 急停与 409/503 提示', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({
    shell: () => ({ modules: { exdivArb: true }, monitor: null }),
  }));
  const now = Date.now();
  const nextSnapshot = new Date(now + 2 * 86_400_000).toISOString();
  let currentState = makeBitgetKoruState(now);
  const configPosts = [];
  const executePosts = [];
  const handoffPosts = [];
  const closePosts = [];
  const executedCloses = [];
  const rebalancePosts = [];
  const okxUpdatePosts = [];
  const imports = [];
  const pendingReviews = [];
  const stopPosts = [];
  const stopPath = tradeRequestWritePath('/api/exdiv-arb/bitget-koru/stop');
  let dropNextStop = false;
  let nextExecuteError = null;
  let allowExpectedHttpErrors = false;
  const consoleErrors = [];

  const setupCommonRoutes = async page => {
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      if (allowExpectedHttpErrors && /status of (409|503)/.test(msg.text())) return;
      if (msg.location().url.endsWith(stopPath) && /net::ERR_FAILED/.test(msg.text())) return;
      consoleErrors.push(msg.text());
    });
    page.on('response', res => {
      if (res.status() < 400) return;
      if (allowExpectedHttpErrors && (res.status() === 409 || res.status() === 503)) return;
      consoleErrors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
    });
    await page.route('**/api/risk/overview', route => json(route, { generatedAt: now, overallLevel: 'normal', asset: { available: false, imported: false }, strategySummary: { totalEnabled: 0, running: 0, paused: 0, stopped: 0, error: 0, attention: 0, idle: 0, attentionTotal: 0, pendingTotal: 0 }, strategies: [], risk: { level: 'normal', totalGrossNotionalUsd: 0, totalNetDeltaUsd: 0, symbolExposures: [], venueMargins: [], defiHealth: [], dataQuality: { partial: false, missingSources: [], note: null } }, alerts: { available: true, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null }, l205: { available: true, updatedAt: now, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] }, killSwitch: { available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null } }));
    await page.route('**/api/risk/loss-breaker', route => json(route, lossBreakerView()));
    await page.route('**/api/ticker-tape', route => json(route, { generatedAt: now, staleCount: 0, items: [] }));
    await page.route('**/api/update', route => json(route, { enabled: false }));
    await page.route('**/api/host', route => json(route, {
      generatedAt: now,
      cpu: { usagePercent: 12, cores: 4, loadAverage: [0.2, 0.2, 0.2] },
      memory: { totalBytes: 8e9, availableBytes: 5e9, usedBytes: 3e9, usedPercent: 37, swap: null },
      disks: [{ id: 'data', label: '数据盘', totalBytes: 100e9, availableBytes: 70e9, usedBytes: 30e9, usedPercent: 30 }],
      uptimeSeconds: 3600,
      process: { rssBytes: 1e8, heapUsedBytes: 5e7, uptimeSeconds: 3600, loopDelayMs: { mean: 1, p99: 2, max: 3 } },
      connections: [],
    }));
    await page.route('**/api/read-token', route => json(route, { tokens: [], max: 10, error: null }));
    await page.route('**/api/exdiv-arb/state', route => json(route, makeLegacyExDivState(now)));
    await page.route('**/api/exdiv-arb/bitget-koru/state', route => json(route, currentState));
    await page.route('**' + TRADE_REQUEST_STATUS_PATH + '?*', route => {
      const url = new URL(route.request().url());
      return json(route, {
        version: 1,
        domain: url.searchParams.get('domain') ?? 'exdiv-arb',
        operation: url.searchParams.get('operation') ?? 'bg-open',
        requestId: url.searchParams.get('requestId') ?? '',
        ...(url.searchParams.get('operation') === 'bg-stop'
          ? { state: 'unknown' }
          : { state: 'rejected', code: 'precondition_failed' }),
      });
    });
    await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/config'), async route => {
      const body = route.request().postDataJSON();
      configPosts.push(body);
      const nextTerms = { ...currentState.config.dividendTerms };
      if (body.dividendTerms) {
        Object.assign(nextTerms, body.dividendTerms);
        if (body.dividendTerms.confirmed === false) {
          nextTerms.termsRevision += 1;
          nextTerms.confirmed = false;
          nextTerms.confirmedAt = null;
          nextTerms.confirmedTermsHash = null;
        } else if (body.dividendTerms.confirmed === true) {
          nextTerms.confirmed = true;
          nextTerms.confirmedAt = now;
          nextTerms.confirmedTermsHash = computeDividendTermsHash(nextTerms);
        }
      }
      currentState = {
        ...currentState,
        updatedAt: now + configPosts.length,
        config: {
          ...currentState.config,
          revision: currentState.config.revision + 1,
          ...(body.counterVenue ? { counterVenue: body.counterVenue } : {}),
          ...(body.makerVenue ? { makerVenue: body.makerVenue, maxDeviationUsd: body.maxDeviationUsd, resumeDeviationUsd: body.resumeDeviationUsd } : {}),
          ...(body.poolFaultPolicy ? { poolFaultPolicy: body.poolFaultPolicy } : {}),
          dividendTerms: nextTerms,
        },
      };
      const { counterVenue, makerVenue, revision } = currentState.config;
      Object.assign(currentState.desk.plan, { venue: counterVenue, revision, makerVenue: counterVenue === 'binance' ? makerVenue : null });
      await json(route, currentState);
    });
    for (const venue of ['bitget', 'binance']) {
      await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/accounts/' + venue), async route => {
        const body = route.request().postDataJSON();
        if (body.source === 'dedicated' && body.pendingReviewId) pendingReviews.push(body.pendingReviewId);
        if (body.source !== 'dedicated') {
          imports.push(body);
          if (Object.values(currentState.accounts[venue].ownedQtyBySymbol).some(q => Number(q) !== 0)) {
            await json(route, { code: 'account_has_position_or_unresolved', message: '账户仍有持仓' }, 409);
            return;
          }
          const option = currentState.accounts.trading.find(a => a.venue === venue);
          option.bound = true;
          Object.assign(currentState.accounts[venue], { source: option.source, accountId: venue + '-' + option.source,
            uidMasked: option.uidMasked, accountMode: option.accountMode });
        }
        await json(route, currentState);
      });
    }
    await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/accounts/okx/update'), async route => {
      const body = route.request().postDataJSON();
      okxUpdatePosts.push(body);
      currentState.accounts.okx[0].enabled = body.enabled;
      await json(route, currentState);
    });
    await page.route('**/api/exdiv-arb/bitget-koru/refresh', route => json(route, currentState));
    await page.route('**' + stopPath, async route => {
      stopPosts.push(route.request().postDataJSON());
      if (dropNextStop) {
        dropNextStop = false;
        await route.abort('failed');
        return;
      }
      const job = currentState.activeJob && { ...currentState.activeJob, status: 'stopped', stopRequested: true };
      if (job) currentState = { ...currentState, activeJob: null, recentJobs: [job, ...currentState.recentJobs] };
      await json(route, { job, state: currentState });
    });
    await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/handoff'), async route => {
      const body = route.request().postDataJSON();
      handoffPosts.push(body);
      if (body.mode === 'record_conflict') {
        delete currentState.accounts.okx[0].conflictReview;
        return json(route, { job: { status: 'completed', message: '已接管冲突，保留隔离' }, state: currentState });
      }
      await json(route, { job: { status: 'completed', message: '单户下修完成' }, state: currentState });
    });
    await page.route('**/api/exdiv-arb/bitget-koru/preview/rebalance', async route => {
      rebalancePosts.push(route.request().postDataJSON());
      await json(route, {
        ok: false, action: 'rebalance', previewId: 'prv-rebalance', requestDigest: 'digest-rebalance',
        expectedTermsRevision: currentState.config.dividendTerms.termsRevision, expiresAt: now + 120_000,
        legs: [], totalKoruUsd: 0, totalKoruShares: '0', totalHynixUsd: 0, estimatedFeeUsd: 0,
        projectedRisk: currentState.risk, warnings: [], blockers: ['跨所净敞口已配平'],
        l084Exempt: true, requiresTermsHash: null, generatedAt: now,
      });
    });
    await page.route('**/api/exdiv-arb/bitget-koru/preview/plan', route => {
      const input = route.request().postDataJSON();
      const plan = currentState.desk.plan;
      return json(route, { capitalPlan: currentState.capitalPlan, plan: { ...plan, revision: currentState.config.revision,
        venue: input.counterVenue, makerVenue: input.counterVenue === 'binance' ? currentState.config.makerVenue : null,
        quote: { ...plan.quote, net: input.targetUsd === 2500 ? 51 : 113 } } });
    });
    await page.route('**/api/exdiv-arb/bitget-koru/preview/open', route => json(route, {
      ok: true,
      action: 'open',
      previewId: 'prv-open-001',
      requestDigest: 'digest0123456789abcdef',
      expectedTermsRevision: currentState.config.dividendTerms.termsRevision,
      expiresAt: now + 120_000,
      ...makePreviewPlan(false, currentState.config, 5_000),
      intervalSec: route.request().postDataJSON().intervalSec,
      sliceCount: 4,
      sliceUsd: 5_000,
      totalKoruUsd: 20_000,
      totalKoruShares: '400',
      totalHynixUsd: 60_000,
      projectedRisk: { ...currentState.risk, preShockBufferPct: 20.5, postShockBufferPct: 15.5, lagGuardStatus: 'ok', lagGuardReason: '预演缓冲充足' },
      warnings: ['除息前负资金费陷阱监测中，请复核对手所费率'],
      blockers: [],
      l084Exempt: false,
      requiresTermsHash: currentState.config.dividendTerms.confirmedTermsHash,
      generatedAt: now,
    }));
    await page.route('**/api/exdiv-arb/bitget-koru/preview/close', route => {
      const body = route.request().postDataJSON();
      closePosts.push(body);
      return json(route, {
      ok: true,
      action: 'close',
      previewId: 'prv-close-001',
      requestDigest: 'digestclose99887766',
      expectedTermsRevision: currentState.config.dividendTerms.termsRevision,
      expiresAt: now + 120_000,
      ...makePreviewPlan(true, currentState.config, body.sliceUsd),
      intervalSec: body.intervalSec ?? currentState.config.sliceIntervalSec,
      totalKoruUsd: 120_000,
      sliceCount: Math.ceil(120_000 / body.sliceUsd),
      sliceUsd: body.sliceUsd,
      totalKoruShares: '2400',
      totalHynixUsd: 360_000,
      projectedRisk: currentState.risk,
      warnings: [],
      blockers: [],
      l084Exempt: true,
      requiresTermsHash: null,
      generatedAt: now,
      });
    });
    await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/close'), async route => {
      executedCloses.push(route.request().postDataJSON());
      await json(route, { job: null, state: currentState });
    });
    await page.route('**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/open'), async route => {
      const body = route.request().postDataJSON();
      executePosts.push({ action: 'open', body });
      if (nextExecuteError) {
        const err = nextExecuteError;
        nextExecuteError = null;
        await json(route, err.body, err.status);
        return;
      }
      await json(route, { job: null, state: currentState });
    });
  };

  // === 1280×800 桌面验收 ===
  const desktop = await openPage(t, browser, site, viewport);
  await setupCommonRoutes(desktop);
  await desktop.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  await desktop.locator('[data-testid="bitget-koru-tab"]').waitFor();
  await desktop.locator('[data-testid="bg-direction-guard"]').waitFor();
  await desktop.locator('[data-testid="bg-funding-trap-alert"]').waitFor();
  await desktop.locator('[data-testid="bg-l205-binance"]').waitFor();
  await desktop.locator('[data-testid="bg-external-positions-table"]').waitFor();
  await assertCleanLayout(desktop, 'desktop-1280');
  assert.match(await desktop.getByTestId('bg-decision').textContent(), /113.00/);
  await desktop.getByText('联合压力', { exact: false }).first().waitFor();
  await desktop.getByTestId('bg-settlement').waitFor();
  assert.equal(await desktop.locator('.bk-stress tbody td').count(), 9);
  // 顶栏在 bitget-koru 子页签常驻保留运行模式、CrossEx UID、L205 提示条与 attentionCount 高对比角标
  await desktop.locator('.exdiv-header').getByText('2 笔待核对').waitFor();
  await desktop.locator('.exdiv-l205-bar').getByText(/KORUUSDT/).waitFor();
  assert.equal(await desktop.locator('.exdiv-tabs .exdiv-badge').textContent(), '2');
  const uxLayoutCheck = await desktop.evaluate(() => {
    const badge = document.querySelector('.exdiv-tabs .exdiv-badge');
    const numHeaders = [...document.querySelectorAll('table.data th.exdiv-bg-num')];
    const anchorIds = ['bk-settlement', 'bk-capital-calc', 'bk-market', 'bk-controls', 'bk-terms', 'bk-jobs', 'bk-accounts'];
    const tops = anchorIds.map(id => {
      const el = document.getElementById(id);
      return el ? el.getBoundingClientRect().top + window.scrollY : null;
    });
    return {
      badgeColor: badge ? getComputedStyle(badge).color : null,
      numHeaderCount: numHeaders.length,
      nonRightHeaders: numHeaders.filter(th => getComputedStyle(th).textAlign !== 'right').length,
      tops,
    };
  });
  assert.notEqual(uxLayoutCheck.badgeColor, 'rgb(255, 255, 255)', '.exdiv-badge 不得硬编码低对比度 #fff');
  assert.ok(uxLayoutCheck.numHeaderCount > 0);
  assert.equal(uxLayoutCheck.nonRightHeaders, 0, '全部 th.exdiv-bg-num 表头须右对齐');
  for (let i = 0; i < uxLayoutCheck.tops.length; i += 1) {
    assert.notEqual(uxLayoutCheck.tops[i], null, `快捷锚点 #${i} 必须存在`);
    if (i > 0) assert.ok(uxLayoutCheck.tops[i] > uxLayoutCheck.tops[i - 1], `快捷定位栏锚点须严格按纵向 DOM 顺序递增: ${JSON.stringify(uxLayoutCheck.tops)}`);
  }
  if (process.env.TP_KORU_SCREEN) await desktop.screenshot({ path: process.env.TP_KORU_SCREEN + '-1280.png' });
  await desktop.getByTestId('bg-calc-target').fill('2500');
  await desktop.getByTestId('bg-capital-calc-panel').getByText('+$51.00').waitFor();
  await desktop.getByTestId('bg-calc-target').fill('');
  await desktop.getByTestId('bg-open-spacing').fill('90');

  // 1) 两步派息条款确认
  assert.equal(await desktop.locator('[data-testid="bg-terms-badge"]').textContent(), '已确认');
  await desktop.locator('[data-testid="bg-terms-snapshot"]').fill(nextSnapshot);
  assert.equal(await desktop.locator('[data-testid="bg-terms-badge"]').textContent(), '条款已改需先保存');
  assert.equal(await desktop.locator('[data-testid="bg-terms-confirm"]').isChecked(), false);

  await desktop.locator('[data-testid="bg-save-terms-btn"]').click();
  await desktop.locator('[data-testid="bg-terms-badge"]').filter({ hasText: '待确认' }).waitFor();
  assert.equal(configPosts.at(-1).expectedRevision, 3);
  assert.equal(configPosts.at(-1).dividendTerms.confirmed, false);
  assert.equal(configPosts.at(-1).dividendTerms.snapshotTimeUtc8, nextSnapshot);

  await desktop.locator('[data-testid="bg-terms-confirm"]').check();
  await desktop.locator('[data-testid="bg-confirm-terms-btn"]').click();
  await desktop.locator('[data-testid="bg-terms-badge"]').filter({ hasText: '已确认' }).waitFor();
  assert.equal(configPosts.at(-1).expectedRevision, 4);
  assert.equal(configPosts.at(-1).dividendTerms.confirmed, true);
  assert.equal(configPosts.at(-1).dividendTerms.expectedTermsHash, computeDividendTermsHash(currentState.config.dividendTerms));

  // Binance 双向挂单，阈值与角色更改须撤下预览，保存后才能提交匹配的市价对冲。
  const settings = desktop.getByTestId('bg-execution-settings');
  const maker = settings.getByLabel('只挂单交易所');
  const ceiling = settings.getByLabel('偏离上限');
  const resume = settings.getByLabel('恢复阈值');
  const save = settings.getByRole('button', { name: '保存全部配置' });
  const closeBtn = desktop.getByRole('button', { name: '生成只减预览' });
  assert.equal(await maker.inputValue(), 'binance');
  assert.equal(await ceiling.inputValue(), '5000');
  assert.equal(await resume.inputValue(), '2000');
  const verifyPair = async (action, reversed) => {
    await (action === 'open' ? desktop.getByTestId('bg-preview-open-btn') : closeBtn).click();
    const preview = desktop.getByTestId('bg-preview-' + action);
    await preview.waitFor();
    assert.equal(await preview.getByText(/MARKET 市价/).count(), 3);
    assert.equal(await preview.getByText(/Post-Only Maker/).count(), 3);
    const bg = preview.getByRole('row').filter({ hasText: /BITGET.*KORUUSDT/ });
    const bn = preview.getByRole('row').filter({ hasText: /BINANCE.*KORUUSDT/ });
    assert.match(await bg.textContent(), reversed ? /Post-Only Maker/ : /MARKET 市价/);
    assert.match(await bn.textContent(), reversed ? /MARKET 市价/ : /Post-Only Maker/);
    assert.match(await bn.textContent(), action === 'open' ? /卖出/ : /买入.*只减/);
    assert.match(await preview.textContent(), /市价无成交限价/);
    await preview.getByRole('button', { name: /确认提交/ }).click();
    const modal = desktop.getByRole('dialog');
    const content = await modal.textContent();
    assert.match(content, reversed ? /Bitget 挂单 → Binance 市价对冲/ : /Binance 挂单 → Bitget 市价对冲/);
    assert.match(content, reversed ? /偏离上限 \$6000.*恢复阈值 \$0/ : /偏离上限 \$5000.*恢复阈值 \$2000/);
    assert.match(content, /市价无成交限价.*两组并行/);
    if (reversed && action === 'close') {
      await modal.getByRole('button', { name: '确认实盘提交' }).click();
      await preview.waitFor({ state: 'detached' });
    } else {
      await desktop.keyboard.press('Escape');
    }
    await modal.waitFor({ state: 'hidden' });
  };
  await verifyPair('open', false);
  await maker.selectOption('bitget');
  assert.equal(await desktop.getByTestId('bg-preview-open').count(), 0);
  assert.equal(await closeBtn.isDisabled(), true);
  await settings.getByRole('button', { name: '放弃配置修改' }).click();
  await verifyPair('close', false);
  await ceiling.fill('2000');
  assert.equal(await desktop.getByTestId('bg-preview-close').count(), 0);
  await settings.getByRole('alert').waitFor();
  assert.equal(await save.isDisabled(), true);
  await maker.selectOption('bitget');
  await ceiling.fill('6000');
  await resume.fill('0');
  await save.click();
  await save.waitFor({ state: 'detached' });
  assert.equal(configPosts.at(-1).makerVenue, 'bitget');
  assert.equal(configPosts.at(-1).maxDeviationUsd, 6000);
  assert.equal(configPosts.at(-1).resumeDeviationUsd, 0);
  await desktop.getByTestId('bg-capital-calc-panel').getByText(/开平均按Bitget 挂单/).waitFor();
  await verifyPair('open', true);
  await assertCleanLayout(desktop, 'desktop-parallel');
  if (process.env.TP_KORU_SCREEN) {
    await settings.screenshot({ path: process.env.TP_KORU_SCREEN + '-settings-1280.png' });
    await desktop.getByTestId('bg-preview-open').screenshot({ path: process.env.TP_KORU_SCREEN + '-preview-1280.png' });
  }
  await verifyPair('close', true);
  assert.equal(executedCloses[0].previewId, 'prv-close-001');
  assert.equal(executedCloses[0].requestDigest, 'digestclose99887766');
  assert.equal(executedCloses[0].makerVenue, 'bitget');
  assert.equal(executedCloses[0].maxDeviationUsd, 6000);
  assert.equal(executedCloses[0].resumeDeviationUsd, 0);
  assert.equal(executedCloses[0].requestId.length > 0, true);

  // 2) 切换对手所与 OKX override 字段
  await desktop.locator('[data-testid="bg-switch-okx"]').click();
  await desktop.locator('[data-testid="bg-okx-pool-table"]').waitFor();
  await desktop.locator('[data-testid="bg-okx-pool-table"]').getByRole('button', { name: '停用' }).click();
  assert.equal(okxUpdatePosts.length, 1);
  assert.equal(okxUpdatePosts[0].maxKoruSharesOverride, 50_000);
  assert.equal(okxUpdatePosts[0].maxHynixUsdOverride, 200_000);
  assert.equal('maxKoruShares' in okxUpdatePosts[0], false);
  await desktop.locator('[data-testid="bg-okx-pool-table"]').getByRole('button', { name: '启用' }).click();
  await desktop.getByLabel('开仓 OKX 对手账户').selectOption('okx-sub-1');

  // 修改在途预览的金额，迟到响应不能恢复旧的提交入口。
  const pendingOpen = await nextRequest(desktop, '**/api/exdiv-arb/bitget-koru/preview/open');
  await desktop.locator('[data-testid="bg-preview-open-btn"]').click();
  const openRoute = await pendingOpen.taken;
  await desktop.getByLabel('目标 KORU 名义额（USD）').fill('10000');
  await openRoute.fallback();
  await desktop.getByText('参数或持仓已变化，请重新预览。').waitFor();
  assert.equal(await desktop.locator('[data-testid="bg-preview-open"]').count(), 0);
  await desktop.getByLabel('目标 KORU 名义额（USD）').fill('20000');

  // 3) 预览→执行全参数绑定 + 409 preview_stale 提示渲染
  allowExpectedHttpErrors = true;
  await desktop.locator('[data-testid="bg-preview-open-btn"]').click();
  await desktop.locator('[data-testid="bg-preview-open"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-terms-open"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-risk-open"]').waitFor();
  assert.match(await desktop.getByTestId('bg-preview-slices').textContent(), /预计 4 批/);
  const openShield = '海力士全部护盾委托名义合计 $60,000.00';
  await desktop.getByTestId('bg-preview-open').getByText(openShield).waitFor();

  nextExecuteError = { status: 409, body: { code: 'preview_stale', error: 'preview_stale', message: 'preview expired' } };
  await desktop.locator('[data-testid="bg-preview-open"]').getByRole('button', { name: /确认提交/ }).click();
  assert.ok((await desktop.getByRole('dialog').textContent()).includes(openShield));
  await desktop.getByRole('dialog').getByRole('button', { name: '确认实盘提交' }).click();
  await desktop.getByText(/预览已过期、参数漂移/).waitFor();
  allowExpectedHttpErrors = false;
  assert.equal(executePosts.length, 1);
  assert.equal(executePosts[0].body.targetKoruUsd, 20_000);
  assert.equal(executePosts[0].body.accountId, 'okx-sub-1');
  assert.equal(executePosts[0].body.counterVenue, 'okx');
  assert.equal(executePosts[0].body.sliceUsd, 5_000);
  assert.equal(executePosts[0].body.intervalSec, 90);
  assert.equal(executePosts[0].body.previewId, 'prv-open-001');
  assert.equal(executePosts[0].body.requestDigest, 'digest0123456789abcdef');
  assert.equal(executePosts[0].body.expectedTermsRevision, currentState.config.dividendTerms.termsRevision);
  assert.equal(executePosts[0].body.expectedTermsHash, currentState.config.dividendTerms.confirmedTermsHash);

  // 4) 一键全平只减预览（L084 豁免）
  await desktop.getByLabel('退出方式').selectOption('ratio');
  await desktop.getByLabel('KORU 单边单批只减上限').fill('4000');
  await desktop.getByRole('button', { name: '一键全平预览' }).click();
  await desktop.locator('[data-testid="bg-preview-close"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-l084-close"]').waitFor();
  assert.equal(await desktop.getByLabel('退出方式').inputValue(), 'full');
  assert.deepEqual(closePosts.at(-1), { fullClose: true, ratio: 1, sliceUsd: 4_000 });
  assert.match(await desktop.getByTestId('bg-preview-route').textContent(), /沿用原分批流程/);
  assert.match(await desktop.getByTestId('bg-preview-slices').textContent(), /预计 30 批/);
  await desktop.getByTestId('bg-preview-close').getByText('海力士全部护盾委托名义合计 $360,000.00').waitFor();
  await desktop.getByLabel('调仓允许减仓的账户').selectOption('okx-sub-1');
  assert.equal(await desktop.getByTestId('bg-preview-close').count(), 0);
  await desktop.getByRole('button', { name: '生成调仓预览' }).click();
  const rebalance = desktop.getByTestId('bg-preview-rebalance');
  await rebalance.getByText('跨所净敞口已配平').waitFor();
  assert.equal(await rebalance.getByRole('button', { name: /确认提交/ }).isDisabled(), true);
  assert.deepEqual(rebalancePosts[0], { accountId: 'okx-sub-1' });

  // 单户交接必须重新勾选，弹窗与请求都绑定实际账户。
  await desktop.getByLabel('交接模式（L233）').selectOption('sync_remote');
  const handoff = desktop.getByRole('button', { name: '提交 L233 人工交接' });
  assert.equal(await handoff.isDisabled(), true);
  const handoffAck = desktop.getByLabel(/我已核对远端成交与持仓/);
  await desktop.getByLabel('交接账户').selectOption('binance-dedicated');
  await handoffAck.check();
  await desktop.getByLabel('交接账户').selectOption('okx-sub-1');
  assert.equal(await handoffAck.isChecked(), false);
  await handoffAck.check();
  await handoff.click();
  assert.match(await desktop.getByRole('dialog').textContent(), /OKX-子户A/);
  await desktop.getByRole('dialog').getByRole('button', { name: '执行交接' }).click();
  await desktop.getByText('单户下修完成').waitFor();
  assert.equal(handoffPosts[0].accountId, 'okx-sub-1');
  assert.equal(handoffPosts[0].mode, 'sync_remote');
  assert.equal(handoffPosts[0].confirmed, true);

  currentState.accounts.okx[0].conflictReview = { id: 'scope-of-conflict', orders: ['bk1-sample-conflict'] };
  await desktop.getByTestId('bg-refresh-btn').click();
  await desktop.locator('[data-testid="bg-refresh-btn"]:not([disabled])').waitFor();
  await desktop.getByLabel('交接模式（L233）').selectOption('record_conflict');
  const recordConflict = desktop.getByRole('button', { name: '登记冲突接管' });
  await desktop.getByLabel('交接账户').selectOption('binance-dedicated');
  assert.equal(await recordConflict.isDisabled(), true);
  await desktop.getByLabel('交接账户').selectOption('okx-sub-1');
  await desktop.getByLabel(/我已核对冲突原号/).check();
  await recordConflict.click();
  assert.match(await desktop.getByRole('dialog').textContent(), /继续隔离.*bk1-sample-conflict/);
  await desktop.getByRole('dialog').getByRole('button', { name: '执行交接' }).click();
  await desktop.getByText('已接管冲突，保留隔离').waitFor();
  assert.equal(handoffPosts[1].accountId, 'okx-sub-1');
  assert.equal(handoffPosts[1].mode, 'record_conflict');
  assert.equal(handoffPosts[1].conflictReviewId, 'scope-of-conflict');
  assert.equal(await recordConflict.isDisabled(), true);

  // 5) 凭据保存后清零
  currentState.accounts.bitget.pendingReviewId = 'review-original';
  await desktop.getByTestId('bg-refresh-btn').click();
  await desktop.locator('[data-testid="bg-refresh-btn"]:not([disabled])').waitFor();
  await desktop.locator('[data-testid="bg-account-bitget"] summary').click();
  await desktop.locator('[data-testid="bg-cred-bitget-key"]').fill('bg_test_key_123456');
  await desktop.locator('[data-testid="bg-cred-bitget-secret"]').fill('bg_test_secret_123456');
  await desktop.locator('[data-testid="bg-cred-bitget-pass"]').fill('bg_test_pass_123456');
  await desktop.locator('[data-testid="bg-cred-bitget-save"]').click();
  await desktop.getByRole('dialog').getByText(/原样保存保留现有版本/).waitFor();
  assert.deepEqual(pendingReviews, []);
  await desktop.getByRole('button', { name: '确认同户保存' }).click();
  await desktop.getByText(/本地密钥已清零/).waitFor();
  assert.deepEqual(pendingReviews, ['review-original']);
  delete currentState.accounts.bitget.pendingReviewId;
  assert.equal(await desktop.locator('[data-testid="bg-cred-bitget-key"]').inputValue(), '');
  assert.equal(await desktop.locator('[data-testid="bg-cred-bitget-secret"]').inputValue(), '');
  assert.equal(await desktop.locator('[data-testid="bg-cred-bitget-pass"]').inputValue(), '');

  // 6) 空闲态禁用红色“停止续批”防误触；在途实盘提交（exec-*）允许盲停；有任务且手动刷新在途时仍可急停且旧失败不覆盖停止结果。
  const refreshPath = '**/api/exdiv-arb/bitget-koru/refresh';
  const refreshBtn = desktop.getByTestId('bg-refresh-btn');
  const refreshReady = desktop.locator('[data-testid="bg-refresh-btn"]:not([disabled])');
  const stopBtn = desktop.getByTestId('bg-stop-btn');
  assert.equal(await stopBtn.isDisabled(), true, '空闲态停止续批按钮必须禁用');
  assert.equal(await stopBtn.getAttribute('title'), '当前无进行中或在途提交的分批任务');

  const staleIdleRefresh = await nextRequest(desktop, refreshPath);
  await refreshBtn.click();
  const idleRefreshRoute = await staleIdleRefresh.taken;
  assert.equal(await stopBtn.isDisabled(), true, '空闲态仅刷新行情期间停止按钮仍须禁用');
  await idleRefreshRoute.fallback();
  await refreshReady.waitFor();

  await desktop.getByRole('button', { name: '一键全平预览' }).click();
  await desktop.locator('[data-testid="bg-preview-close"]').waitFor();
  const pendingBlindClose = await nextRequest(desktop, '**' + tradeRequestWritePath('/api/exdiv-arb/bitget-koru/close'));
  await desktop.locator('[data-testid="bg-preview-close"]').getByRole('button', { name: /确认提交/ }).click();
  await desktop.getByRole('dialog').getByRole('button', { name: '确认实盘提交' }).click();
  const blindCloseRoute = await pendingBlindClose.taken;
  assert.equal(await stopBtn.isDisabled(), false, 'exec-* 在途提交期间盲停按钮必须可点');
  await stopBtn.click();
  const idle = desktop.getByText(/当前没有可停止的任务/);
  await idle.waitFor();
  assert.equal(stopPosts.length, 1);
  await blindCloseRoute.fallback();
  await refreshReady.waitFor();

  // 首次停发请求未抵达。重试必须核实同一任务并显式确认，保留未知原号。
  const jobId = 'bgj-running-002';
  currentState = {
    ...currentState,
    activeJob: { ...currentState.recentJobs[0], id: jobId, status: 'running', message: '正在执行第二批' },
  };
  await refreshBtn.click();
  const running = desktop.getByTestId('bg-overview-panel').getByText('正在执行第二批');
  await running.waitFor();
  const oldState = structuredClone(currentState);
  const staleRefresh = await nextRequest(desktop, refreshPath);
  await refreshBtn.click();
  const staleRoute = await staleRefresh.taken;
  dropNextStop = true;
  await stopBtn.click();
  await desktop.getByText(/仍在核对原请求/).waitFor();
  assert.equal(stopPosts.length, 2);
  assert.equal(stopPosts[1].jobId, jobId);
  const originalId = stopPosts[1].requestId;
  await stopBtn.click();
  const retryDialog = desktop.getByRole('dialog');
  await retryDialog.getByRole('button', { name: '确认再次停发' }).waitFor();
  assert.ok((await retryDialog.textContent()).includes(originalId));
  assert.ok((await retryDialog.textContent()).includes(jobId));
  assert.equal(stopPosts.length, 2);
  await retryDialog.getByRole('button', { name: '确认再次停发' }).click();
  const stopped = desktop.getByText('已发出停止续批指令，任务 ' + jobId);
  await stopped.waitFor();
  assert.equal(stopPosts.length, 3);
  assert.equal(stopPosts[2].jobId, jobId);
  assert.notEqual(stopPosts[2].requestId, originalId);
  await desktop.locator('[data-receipt-status="unknown"]').getByText(originalId).waitFor();
  assert.equal(await running.isVisible(), false);
  // 急停后的 GET 已确认任务结束。旧刷新响应不得恢复运行中任务或覆盖急停横幅。
  await json(staleRoute, oldState);
  await refreshReady.waitFor();
  assert.equal(await running.isVisible(), false);
  assert.equal(await stopped.isVisible(), true);

  // 二次确认期间切换任务，不能向新目标重发。新任务仍可直接停发。
  const beforeChange = { ...oldState.activeJob, id: 'bgj-running-003', message: '原任务仍在运行' };
  currentState = { ...currentState, activeJob: beforeChange };
  await refreshBtn.click();
  await desktop.getByTestId('bg-overview-panel').getByText(beforeChange.message).waitFor();
  dropNextStop = true;
  await stopBtn.click();
  await desktop.getByText(/仍在核对原请求/).waitFor();
  assert.equal(stopPosts[3].jobId, beforeChange.id);
  await stopBtn.click();
  await retryDialog.getByRole('button', { name: '确认再次停发' }).waitFor();
  const afterChange = { ...beforeChange, id: 'bgj-running-004', message: '新任务已启动' };
  currentState = { ...currentState, activeJob: afterChange };
  await retryDialog.getByRole('button', { name: '确认再次停发' }).click();
  await desktop.getByText('停发目标已变化，请核对当前状态').waitFor();
  await desktop.getByTestId('bg-overview-panel').getByText(afterChange.message).waitFor();
  assert.equal(stopPosts.length, 4);
  await stopBtn.click();
  await desktop.getByText('已发出停止续批指令，任务 ' + afterChange.id).waitFor();
  assert.equal(stopPosts[4].jobId, afterChange.id);

  // 7) 切页卸载清零 bitget-koru 明文凭据，同时 hidden 保活主除息工作区草稿（settings <-> bitget-koru 草稿不丢，desk 执行模式只读胶囊）
  await desktop.locator('[data-testid="bg-cred-bitget-key"]').fill('unsaved_key_999');
  await desktop.locator('[data-testid="bg-cred-bitget-secret"]').fill('unsaved_secret_999');
  await hash(desktop, '#/exdiv-arb/settings');
  await desktop.locator('[data-testid="bitget-koru-tab"]').waitFor({ state: 'detached' });
  const alertThresholdInput = desktop.getByLabel('飞书机会告警阈值（bp）');
  await alertThresholdInput.waitFor();
  await alertThresholdInput.fill('9876');
  await hash(desktop, '#/exdiv-arb/desk');
  await desktop.getByTestId('exdiv-desk-mode-pill').waitFor();
  await hash(desktop, '#/exdiv-arb/bitget-koru');
  await desktop.locator('[data-testid="bitget-koru-tab"]').waitFor();
  assert.equal(await desktop.locator('.exdiv-tabs .exdiv-badge').textContent(), '2');
  assert.equal(await desktop.getByTestId('exdiv-legacy-workspace').isHidden(), true);
  await hash(desktop, '#/exdiv-arb/settings');
  assert.equal(await desktop.getByLabel('飞书机会告警阈值（bp）').inputValue(), '9876', '切入 bitget-koru 再切回 settings 未保存草稿不得丢失');
  await hash(desktop, '#/exdiv-arb/bitget-koru');
  await desktop.locator('[data-testid="bitget-koru-tab"]').waitFor();
  await desktop.locator('[data-testid="bg-account-bitget"] summary').click();
  assert.equal(await desktop.locator('[data-testid="bg-cred-bitget-key"]').inputValue(), '');
  assert.equal(await desktop.locator('[data-testid="bg-cred-bitget-secret"]').inputValue(), '');

  // 8) 导入按当前交易账户确认，取消不提交，手填密钥不进入导入请求。
  const bg = desktop.getByTestId('bg-account-bitget');
  const bn = desktop.getByTestId('bg-account-binance');
  const importButton = { name: '从交易账户导入', exact: true };
  await bg.locator('summary').click();
  await bg.scrollIntoViewIfNeeded();
  if (process.env.TP_KORU_SCREEN) await desktop.getByTestId('bg-accounts-panel').screenshot({ path: process.env.TP_KORU_SCREEN + '-accounts.png' });
  await bg.locator('summary').click();
  await desktop.getByTestId('bg-cred-bitget-secret').fill('draft-not-for-import');
  await bg.getByRole('button', importButton).click();
  const dialog = desktop.getByRole('dialog');
  assert.match(await dialog.textContent(), /7710…4421.*清除原专用凭据/);
  await desktop.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(imports.length, 0);
  // 确认框仍指向旧 UID 时，恢复轮询已发现换号，不能按新账户提交。
  await bg.getByRole('button', importButton).click();
  await dialog.waitFor();
  await hidden(desktop, true);
  Object.assign(currentState.accounts.trading[0], { importId: 'new-bg', uidMasked: '7720…4455' });
  await hidden(desktop, false);
  await bg.getByText(/7720…4455/).waitFor();
  await dialog.getByRole('button', { name: '确认替换' }).click();
  await desktop.getByText(/账户信息已变化或过期/).waitFor();
  assert.equal(imports.length, 0);
  allowExpectedHttpErrors = true;
  await bg.getByRole('button', importButton).click();
  await dialog.getByRole('button', { name: '确认替换' }).click();
  await desktop.getByText(/仍存在本模块持仓或未决单/).waitFor();
  allowExpectedHttpErrors = false;
  assert.equal(imports.length, 1);
  assert.match(await bg.textContent(), /bg\*\*\*8821/);
  for (const account of [currentState.accounts.bitget, currentState.accounts.binance]) {
    account.ownedQtyBySymbol = { KORUUSDT: '0', SKHYNIXUSDT: '0', SKHYUSDT: '0' };
  }
  await refreshBtn.click();
  await refreshReady.waitFor();
  await desktop.getByTestId('bg-cred-bitget-secret').fill('draft-not-for-import');
  for (const card of [bg, bn]) {
    await card.getByRole('button', importButton).click();
    await dialog.getByRole('button', { name: '确认替换' }).click();
    await card.getByText('已导入', { exact: true }).waitFor();
  }
  assert.equal(await desktop.getByTestId('bg-cred-bitget-secret').inputValue(), '');
  assert.deepEqual(imports.map(({ requestId, ...body }) => { assert.ok(requestId); return body; }), [
    { source: 'native', importId: 'new-bg' },
    { source: 'native', importId: 'new-bg' }, { source: 'oil', importId: 'choose-bn' },
  ]);
  assert.notEqual(imports[0].requestId, imports[1].requestId);
  assert.equal(await desktop.evaluate(() => /choose-bg|new-bg|choose-bn/.test(JSON.stringify(sessionStorage))), false);
  currentState.accounts.trading = [];

  // === 390×844 手机端验收 ===
  currentState = makeBitgetKoruState(Date.now());
  currentState.accounts.trading = [];
  currentState.accounts.bitget.pendingReviewId = 'review-mobile';
  currentState.accounts.okx[0].conflictReview = { id: 'scope-mobile', orders: ['bk1-mobile-conflict'] };
  const phone = await openPage(t, browser, site, mobile);
  await setupCommonRoutes(phone);
  await phone.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  await phone.locator('[data-testid="bitget-koru-tab"]').waitFor();
  await phone.locator('[data-testid="bg-market-table"]').waitFor();
  await phone.locator('[data-testid="bg-okx-pool-table"]').waitFor();
  const mobileCard = phone.getByTestId('bg-account-bitget');
  await mobileCard.getByText('暂无可导入的 Bitget 交易账户').waitFor();
  assert.equal(await mobileCard.getByRole('link', { name: '管理交易账户' }).getAttribute('href'), '#/native-accounts/bitget');
  await mobileCard.scrollIntoViewIfNeeded();
  if (process.env.TP_KORU_SCREEN) await mobileCard.screenshot({ path: process.env.TP_KORU_SCREEN + '-account-mobile.png' });
  await assertCleanLayout(phone, 'mobile-390');
  await mobileCard.locator('summary').first().click();
  await phone.getByTestId('bg-cred-bitget-key').fill('bg_test_key_123456');
  await phone.getByTestId('bg-cred-bitget-secret').fill('bg_test_secret_123456');
  await phone.getByTestId('bg-cred-bitget-pass').fill('bg_test_pass_123456');
  await phone.getByTestId('bg-cred-bitget-save').click();
  await phone.getByRole('dialog').getByText(/只读复核旧单/).waitFor();
  await phone.getByRole('button', { name: '确认同户保存' }).click();
  await phone.getByText(/本地密钥已清零/).waitFor();
  assert.deepEqual(pendingReviews, ['review-original', 'review-mobile']);
  delete currentState.accounts.bitget.pendingReviewId;
  await phone.getByLabel('交接模式（L233）').selectOption('record_conflict');
  await phone.getByLabel('交接账户').selectOption('okx-sub-1');
  await phone.getByLabel(/我已核对冲突原号/).check();
  await phone.getByRole('button', { name: '登记冲突接管' }).click();
  assert.match(await phone.getByRole('dialog').textContent(), /继续隔离.*bk1-mobile-conflict/);
  await phone.getByRole('dialog').getByRole('button', { name: '执行交接' }).click();
  await phone.getByText('已接管冲突，保留隔离').waitFor();
  assert.equal(handoffPosts.at(-1).conflictReviewId, 'scope-mobile');
  if (process.env.TP_KORU_SCREEN) await phone.screenshot({ path: process.env.TP_KORU_SCREEN + '-390.png' });

  const mobileSettings = phone.getByTestId('bg-execution-settings');
  await mobileSettings.getByLabel('只挂单交易所').selectOption('bitget');
  await mobileSettings.getByLabel('恢复阈值').fill('900');
  await mobileSettings.getByRole('button', { name: '保存全部配置' }).click();
  await phone.getByTestId('bg-preview-open-btn').click();
  await phone.getByTestId('bg-preview-route').getByText(/Bitget 挂单 → Binance 市价对冲.*恢复阈值 \$900/).waitFor();
  await assertCleanLayout(phone, 'mobile-parallel');
  if (process.env.TP_KORU_SCREEN) {
    await mobileSettings.screenshot({ path: process.env.TP_KORU_SCREEN + '-settings-390.png' });
    await phone.getByTestId('bg-preview-open').screenshot({ path: process.env.TP_KORU_SCREEN + '-preview-390.png' });
  }
  const progress = makePreviewPlan(false, currentState.config, 5000).parallel;
  currentState.activeJob = { ...currentState.recentJobs[0], status: 'running', parallel: { ...progress,
    koru: { ...progress.koru, completed: 3, pauseReason: '偏离触限，等待海力士追赶' },
    hynix: { ...progress.hynix, completed: 1, nextAt: Date.now() + 60_000 } } };
  await phone.getByTestId('bg-refresh-btn').click();
  const status = phone.getByTestId('bg-parallel-progress');
  await status.getByText(/偏离触限/).waitFor();
  assert.match(await status.textContent(), /KORU 已核清 3 \/ 4 批.*海力士 已核清 1 \/ 4 批.*下一批等待/);
  assert.match(await status.textContent(), /-\$100.00.*有效上限 \$4,000.00/);
  await assertCleanLayout(phone, 'mobile-progress');
  if (process.env.TP_KORU_SCREEN) await status.screenshot({ path: process.env.TP_KORU_SCREEN + '-progress-390.png' });

  // 旧路由兼容回退
  await hash(phone, '#/exdiv-arb/okx-koru');
  await phone.locator('[data-testid="bitget-koru-tab"]').waitFor({ state: 'detached' });

  // === 503 degraded 错误提示渲染 ===
  const degradedPage = await openPage(t, browser, site, viewport);
  allowExpectedHttpErrors = true;
  await setupCommonRoutes(degradedPage);
  await degradedPage.unroute('**/api/exdiv-arb/bitget-koru/state');
  await degradedPage.route('**/api/exdiv-arb/bitget-koru/state', route => json(route, {
    code: 'exdiv_bitget_koru_degraded',
    error: 'exdiv_bitget_koru_degraded',
    message: '独立账本初始化失败',
  }, 503));
  await degradedPage.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  await degradedPage.getByText('Bitget 50× 四腿子引擎已降级').waitFor();
  await degradedPage.getByText('独立账本初始化失败').waitFor();
  allowExpectedHttpErrors = false;

  assert.deepEqual(consoleErrors, [], '不得出现意外 console.error 或未预期 4xx/5xx');
});

test('离线交易所替身贯通浏览器、HTTP、四腿预览与确认，切换挂单方后按原仓反向只减', async t => {
  const harness = createFakeBitgetKoruHarness();
  for (const key of ['bitget', 'binance']) harness.venues[key].uid = `browser-${key}-${process.pid}`;
  let engine;
  const site = await serve(t, ({ dir }) => {
    engine = createBitgetKoruEngine({ dataDir: dir, fetch: harness.fetch, now: harness.now, chaseWaitMs: 5 });
    t.after(() => engine.close());
    return {
      shell: () => ({ modules: { exdivArb: true }, monitor: null }),
      moduleHttp: registerModuleHttp([exdivArbHttp(undefined, null, engine)]),
      tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(undefined, engine) },
    };
  });
  await engine.configureBitgetAccount({ source: 'dedicated', label: 'Bitget 离线', apiKey: 'bg-key-1',
    apiSecret: 'bg-secret-1', passphrase: 'bg-passphrase-1' }, { requestId: 'browser-bg-1' });
  await engine.configureBinanceAccount({ source: 'dedicated', label: 'Binance 离线', accountMode: 'standard',
    apiKey: 'bn-key-1', apiSecret: 'bn-secret-1' }, { requestId: 'browser-bn-1' });
  await engine.saveConfig({ sliceIntervalSec: 0, dividendTerms: { inSettlementQueue: true,
    snapshotTimeUtc8: new Date(harness.now() + 86_400_000).toISOString(), basis: 'announced',
    expectedDividendPct: 8, confirmed: false } }, { requestId: 'browser-terms-1' });
  await engine.saveConfig({ dividendTerms: { confirmed: true } }, { requestId: 'browser-terms-2' });
  await engine.refreshMarket({ force: true });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.route('**/api/exdiv-arb/state', route => json(route, makeLegacyExDivState(harness.now())));
  await page.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  const settings = page.getByTestId('bg-execution-settings');
  await settings.waitFor();
  await page.getByLabel('目标 KORU 名义额（USD）').fill('10000');
  await page.getByLabel('KORU 单边单批上限（USD）').fill('5000');
  for (const action of ['open', 'close']) {
    const opening = action === 'open';
    if (!opening) {
      await settings.getByLabel('只挂单交易所').selectOption('bitget');
      await settings.getByLabel('偏离上限').fill('4500');
      await settings.getByLabel('恢复阈值').fill('1000');
      const save = settings.getByRole('button', { name: '保存全部配置' });
      await save.click();
      await save.waitFor({ state: 'detached' });
    }
    const maker = opening ? 'binance' : 'bitget';
    const path = '/api/exdiv-arb/bitget-koru/';
    const response = page.waitForResponse(r => r.url().endsWith(path + 'preview/' + action));
    await (opening ? page.getByTestId('bg-preview-open-btn') : page.getByRole('button', { name: '一键全平预览' })).click();
    const preview = await (await response).json();
    assert.equal(preview.ok, true, JSON.stringify(preview.blockers ?? preview.message));
    assert.equal(preview.parallel.makerVenue, maker);
    assert.equal(preview.parallel.maxDeviationUsd, opening ? 5000 : 4500);
    assert.equal(preview.parallel.resumeDeviationUsd, opening ? 2000 : 1000);
    assert.equal(preview.legs.length, 6);
    assert.ok(preview.legs.every(l => l.orderType === (l.venue === maker ? 'post_only' : 'market') && l.reduceOnly === !opening));
    const card = page.getByTestId('bg-preview-' + action);
    await card.waitFor();
    assert.equal(await card.getByText(/深度参考 /).count(), 3);
    await page.getByText(opening ? /Bitget 卖一 \/ Binance 卖一/ : /Bitget 买一 \/ Binance 买一/).waitFor();
    if (process.env.TP_KORU_SCREEN) await card.screenshot({ path: process.env.TP_KORU_SCREEN + '-engine-' + action + '.png' });
    await card.getByRole('button', { name: /确认提交/ }).click();
    const dialog = page.getByRole('dialog');
    assert.match(await dialog.textContent(), opening ? /Binance 挂单 → Bitget 市价对冲/ : /Bitget 挂单 → Binance 市价对冲/);
    const write = page.waitForResponse(r => r.url().endsWith(tradeRequestWritePath(path + action)));
    await dialog.getByRole('button', { name: '确认实盘提交' }).click();
    const result = await (await write).json();
    assert.equal(result.job?.status, 'completed', result.job?.message ?? result.message);
    assert.ok(result.job.orders.some(o => o.orderType === 'market'));
    assert.equal(result.state.exposure.balanced, true);
    assert.equal(Number(result.state.exposure.koruBitgetLongShares) > 0, opening);
    await card.waitFor({ state: 'detached' });
    await assertCleanLayout(page, 'engine-' + action);
  }
});
