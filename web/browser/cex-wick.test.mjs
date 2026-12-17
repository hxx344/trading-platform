// CEX 接针页（Gate + Bitget -> Binance 同步对冲）真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { cexWickHttp, cexWickTradeRequests } from '../../src/cex-wick/http.ts';
import { DEFAULT_WICK_CONFIG, normalizeWickConfig } from '../../src/cex-wick/types.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { hidden, json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';
import { homeCockpitHttp, homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close().catch(() => {}); });

async function checkLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const root = document.querySelector('[data-cex-wick]');
    const styled = root
      ? Array.from(root.querySelectorAll('[style]')).filter(el => !el.closest('.svg-plot-tooltip')).length
      : 0;
    return { overflow, styled, hasRoot: Boolean(root) };
  });
  assert.equal(metrics.hasRoot, true, `${label}: 缺少 [data-cex-wick] 容器`);
  assert.equal(metrics.styled, 0, `${label}: 严禁出现内联 style=`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

function createMockCexWickViews({ configured = true, observeOnly = false, setupError = null, venueErrors = {} } = {}) {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);
  let active = configured;
  let observe = observeOnly;
  let errText = setupError;
  let config = normalizeWickConfig(DEFAULT_WICK_CONFIG);
  let configRevision = 1;
  const sessionId = 'cw-s-1-1700000000000';
  let status = observe ? 'stopped' : 'shadow';

  const closedGatePos = {
    id: 'pos-gate-wif-1',
    venue: 'gate',
    mode: 'shadow',
    symbol: 'WIFUSDT',
    direction: 'long_catch',
    status: 'closed',
    catchQty: '540',
    catchAvgPrice: '1.8380',
    catchClosedQty: '540',
    catchCloseAvgPrice: '1.8520',
    binanceQty: '540',
    binanceAvgPrice: '1.8510',
    binanceClosedQty: '540',
    binanceCloseAvgPrice: '1.8500',
    residualQty: '0',
    catchMakerFeeRate: '0.0002',
    catchTakerFeeRate: '0.0005',
    binanceTakerFeeRate: '0.0004',
    triggerBinMid: '1.8514',
    postDelayBinMid: '1.8510',
    adverseSelectionBps: 2.16,
    shadowHedgeDelayMs: 75,
    entrySpreadBps: 70.2,
    exitSpreadBps: 10.8,
    realizedPnlUsd: '8.10',
    feesUsd: '1.30',
    netPnlUsd: '6.80',
    openedAt: now - 3_600_000,
    hedgedAt: now - 3_599_925,
    unwindingAt: now - 3_580_000,
    closedAt: now - 3_560_000,
    attentionReason: null,
    updatedAt: now - 3_560_000,
  };

  const closedBgPos = {
    ...closedGatePos,
    id: 'pos-bitget-bonk-2',
    venue: 'bitget',
    symbol: 'BONKUSDT',
    direction: 'short_catch',
    catchTakerFeeRate: '0.0006',
    adverseSelectionBps: 3.51,
    netPnlUsd: '2.38',
    feesUsd: '1.22',
    closedAt: now - 1_800_000,
  };

  const attentionPos = {
    ...closedBgPos,
    id: 'pos-bitget-attn-3',
    venue: 'bitget',
    mode: 'live',
    symbol: 'WIFUSDT',
    status: 'attention',
    residualQty: '40',
    closedAt: null,
    attentionReason: 'Binance 二轮对冲部分成交，残余 40 WIF 待人工核查',
  };

  const openPos = {
    ...closedGatePos,
    id: 'pos-gate-popcat-4',
    venue: 'gate',
    symbol: 'POPCATUSDT',
    status: 'hedged',
    netPnlUsd: null,
    feesUsd: null,
    realizedPnlUsd: null,
    closedAt: null,
  };

  const setupView = () => ({
    stage: (active || observe) ? 'ready' : 'none',
    managed: false,
    observeOnly: !active && observe,
    liveReady: active,
    gate: { configured: active, source: active ? 'dedicated' : null, accountName: active ? 'gate-wick-demo' : null, accountId: active ? '***6001' : null },
    bitget: { configured: active, source: active ? 'platform' : null, accountName: active ? 'bitget-plat-demo' : null, accountId: active ? '***8899' : null },
    platformBitgetAvailable: true,
    platformBitgetAccountId: '***8899',
    binanceSource: active ? 'oil' : null,
    binanceAccountId: active ? '***1001' : null,
    binanceAccountMode: active ? 'standard' : null,
    oilBinanceAvailable: true,
    oilBinanceAccountId: '***1001',
    oilBinanceAccountMode: 'standard',
    storedFileOnDisk: active || Boolean(errText),
    confirmToken: active ? 'cfg-deadbeef12345678' : null,
    canManage: (!active && !observe) ? true : status === 'stopped',
    manageBlockedReasons: (!active && !observe) || status === 'stopped' ? [] : ['CEX 接针正在运行，请先停止后再接入或更换账户'],
    engineHalted: false,
    error: errText,
    updatedAt: active ? now : null,
  });

  const baseVenueState = (venue) => ({
    venue,
    configured: active || observe,
    enabled: config.venues[venue].enabled,
    liveReady: active,
    accountName: active ? (venue === 'gate' ? 'gate-wick-demo' : 'bitget-plat-demo') : null,
    accountId: active ? (venue === 'gate' ? '***6001' : '***8899') : null,
    source: active ? (venue === 'gate' ? 'dedicated' : 'platform') : null,
    availableUsd: active ? (venue === 'gate' ? '12450.25' : '15800.80') : null,
    marginUsd: active ? (venue === 'gate' ? '15200.00' : '18900.00') : null,
    freeRatio: active ? 0.82 : null,
    balanceUpdatedAt: active ? now : null,
    streamHealthy: true,
    wsOutageGuarded: false,
    marginGuarded: false,
    publicFeedHealth: {
      venue,
      connected: !venueErrors[venue],
      subscribedCount: venueErrors[venue] ? 0 : 4,
      activeConnections: venueErrors[venue] ? 0 : 1,
      startedAt: now - 3_600_000,
      lastMessageAt: venueErrors[venue] ? null : now - 100,
      lastMessageAgeMs: venueErrors[venue] ? null : 100,
      outageCount: 0,
      lastError: null,
    },
    privateStreamHealth: { connected: active, lastMessageAt: active ? now - 200 : null, lastError: null, reconnectCount: 0 },
    activeOrders: 2,
    activeOrderNotionalUsd: 2000,
    openPositions: 1,
    dailyStats: { dayStartUtc: now - 43_200_000, mode: 'shadow', trades: 1, wins: 1, losses: 0, consecutiveLosses: 0, netPnlUsd: venue === 'gate' ? 6.8 : 2.38 },
    budgetSummary: {
      venue,
      active: true,
      enterBudgetUsd: 8000,
      retainBudgetUsd: 10000,
      occupiedQuoteMarginUsd: 400,
      positionMarginUsd: 200,
      quoteMarginFactor: 1,
      balanceStale: false,
      degradedLeverageSymbols: 0,
      skippedSymbols: 0,
      trimmedSymbols: 0,
    },
    pausedReason: null,
  });

  const savedConfigs = [];
  const setups = [];

  const views = {
    state() {
      const legacyAsterNotice = {
        exists: true,
        unsettled: true,
        unreadable: false,
        reasons: ['旧 aster-wick.sqlite 存在 1 笔待核对仓位'],
      };
      if (!active && !observe) {
        return { setup: setupView(), legacyAsterNotice };
      }
      return {
        observeOnly: !active && observe,
        mode: 'shadow',
        status,
        sessionId,
        readGeneration: 3,
        configRevision,
        config,
        haltReason: null,
        pauseReason: null,
        lossCooldownUntil: null,
        recoveryNotice: null,
        legacyAsterNotice,
        wsOutageGuarded: false,
        marginGuarded: false,
        account: {
          gateName: active ? 'gate-wick-demo' : null,
          gateAccountIdMasked: active ? '***6001' : null,
          gateSource: active ? 'dedicated' : null,
          bitgetName: active ? 'bitget-plat-demo' : null,
          bitgetAccountIdMasked: active ? '***8899' : null,
          bitgetSource: active ? 'platform' : null,
          binanceSource: active ? 'oil' : 'none',
          binanceAccountIdMasked: active ? '***1001' : null,
        },
        venues: {
          gate: baseVenueState('gate'),
          bitget: baseVenueState('bitget'),
        },
        balances: {
          binanceAvailableUsd: '25000.00',
          binanceEquityUsd: '25000.00',
          updatedAt: now,
          byVenue: {
            gate: { availableUsd: '12450.25', marginUsd: '15200.00', freeRatio: 0.82, updatedAt: now },
            bitget: { availableUsd: '15800.80', marginUsd: '18900.00', freeRatio: 0.84, updatedAt: now },
          },
        },
        health: {
          binanceFeed: {
            connected: true,
            subscribedCount: 4,
            activeConnections: 3,
            startedAt: now - 3_600_000,
            lastMessageAt: now - 50,
            lastMessageAgeMs: 50,
            stableSince: now - 3_600_000,
            outageCount: 0,
            lastError: null,
          },
          byVenue: {
            gate: { ...baseVenueState('gate').publicFeedHealth, privateConnected: true },
            bitget: { ...baseVenueState('bitget').publicFeedHealth, privateConnected: true },
          },
        },
        universe: {
          scannedAt: now,
          activeCount: 2,
          totalCandidates: 5,
          l205BlockedCount: 1,
          l205BlockedSymbols: ['ETHUSDT'],
          error: null,
          venueErrors,
          byVenueCount: { gate: 1, bitget: venueErrors.bitget ? 0 : 1 },
        },
        activeQuotes: [
          { venue: 'gate', symbol: 'WIFUSDT', side: 'buy', tier: 1, clientOrderId: 't-cw-wif-b1', price: '1.8380', qty: '540', targetBps: 70, liveDistanceBps: 72.1, status: 'resting' },
          { venue: 'bitget', symbol: 'BONKUSDT', side: 'sell', tier: 1, clientOrderId: 'cw-bonk-s1', price: '0.02875', qty: '30000', targetBps: 80, liveDistanceBps: 83.0, status: 'resting' },
        ],
        positions: [openPos],
        attentionPositions: [attentionPos],
        dailyStats: { dayStartUtc: now - 43_200_000, mode: 'shadow', trades: 2, wins: 2, losses: 0, consecutiveLosses: 0, netPnlUsd: 9.18 },
        todayStats: {
          live: { dayStartUtc: now - 43_200_000, mode: 'live', trades: 0, wins: 0, losses: 0, consecutiveLosses: 0, netPnlUsd: 0 },
          shadow: { dayStartUtc: now - 43_200_000, mode: 'shadow', trades: 2, wins: 2, losses: 0, consecutiveLosses: 0, netPnlUsd: 9.18 },
        },
        marginBudget: {
          active: true,
          enterBudgetUsd: 18_000,
          retainBudgetUsd: 22_000,
          occupiedQuoteMarginUsd: 800,
          positionMarginUsd: 400,
          balanceStale: false,
          degradedLeverageSymbols: 0,
          skippedSymbols: 0,
          trimmedSymbols: 0,
          byVenue: {
            gate: baseVenueState('gate').budgetSummary,
            bitget: baseVenueState('bitget').budgetSummary,
          },
        },
        recording: {
          enabled: true,
          active: true,
          sessionId,
          retentionDays: 7,
          written: { books: 120, trades: 45, scans: 4, events: 8 },
          dropped: 0,
          pending: 0,
          bytes: 65536,
          freeBytes: 10_000_000_000,
          full: false,
          lastWriteAt: now,
          checkedAt: now,
          error: null,
          dbFile: 'cex-wick-recording.sqlite',
        },
        thread: { running: true, ready: true, restarting: false, degradedReason: null, loopDelayMs: { p50: 1.2, p95: 3.1, max: 5.4, sampleAt: now } },
        updatedAt: now,
        setup: setupView(),
      };
    },
    universe() {
      const rule = {
        tickSize: '0.0001', minPrice: '0.0001', maxPrice: '1000',
        catchQtyStep: '1', catchMinQty: '1', catchMaxQty: '100000', catchMinNotional: '5',
        binanceQtyStep: '1', binanceMinQty: '1', binanceMaxMarketQty: '100000', binanceMinNotional: '5', commonQtyStep: '1',
      };
      return {
        scannedAt: now,
        active: [
          { venue: 'gate', venueKey: 'gate:WIFUSDT', symbol: 'WIFUSDT', baseAsset: 'WIF', tier: 'A', score: 92.4, catchVol24hUsd: 4_800_000, binanceVol24hUsd: 95_000_000, catchDepth50BpsUsd: 45_000, binanceDepth50BpsUsd: 220_000, binanceSlipBps: 2.1, catchMid: '1.8520', binanceMid: '1.8522', liveBasisBps: 1.1, emaBasisBps: 0.9, catchFundingRatePct: 0.01, binanceFundingRatePct: 0.01, nextFundingTime: now + 7_200_000, basisPaused: false, fundingPaused: false, momentumCoolingUntil: null, effectiveLeverage: 5, leverageDegraded: false, budgetState: 'quoting', rules: rule },
          { venue: 'bitget', venueKey: 'bitget:BONKUSDT', symbol: 'BONKUSDT', baseAsset: 'BONK', tier: 'B', score: 84.1, catchVol24hUsd: 2_900_000, binanceVol24hUsd: 62_000_000, catchDepth50BpsUsd: 16_000, binanceDepth50BpsUsd: 140_000, binanceSlipBps: 3.4, catchMid: '0.02850', binanceMid: '0.02851', liveBasisBps: 3.5, emaBasisBps: 2.8, catchFundingRatePct: 0.015, binanceFundingRatePct: 0.012, nextFundingTime: now + 7_200_000, basisPaused: false, fundingPaused: false, momentumCoolingUntil: null, effectiveLeverage: 5, leverageDegraded: false, budgetState: 'quoting', rules: rule },
        ],
        excluded: [
          { venue: 'shared', symbol: 'ETHUSDT', reason: 'L205：Binance 侧与原生跨所/执行器占用冲突', category: 'l205' },
        ],
        l205BlockedSymbols: ['ETHUSDT'],
        error: null,
        venueErrors,
      };
    },
    history({ venue = 'all' }) {
      const all = [closedBgPos, closedGatePos];
      const items = venue === 'all' ? all : all.filter(x => x.venue === venue);
      return { items, hasMore: false, mode: 'all', venue, nextBefore: null };
    },
    telemetry(hours) {
      const m = { hedgeCount: 1, p50RoundTripMs: 74, p90RoundTripMs: 88, maxRoundTripMs: 92, p50WsDelayMs: 28, avgSlipBps: 1.9, avgAdverseSelectionBps: 2.84, cancelCount: 1, momentumCancelCount: 1, gtxRejectCount: 0, wsOutageCount: 0 };
      return {
        hours,
        hedgeCount: 2,
        p50RoundTripMs: 78,
        p90RoundTripMs: 92,
        maxRoundTripMs: 96,
        p50WsDelayMs: 31,
        avgSlipBps: 2.1,
        avgAdverseSelectionBps: 2.84,
        cancelCount: 2,
        momentumCancelCount: 1,
        gtxRejectCount: 0,
        wsOutageCount: 0,
        byVenue: { gate: m, bitget: m },
        equityCurve: [
          { at: now - 3_600_000, venue: 'gate', mode: 'shadow', symbol: 'WIFUSDT', netPnlUsd: 6.8, cumNetPnlUsd: 6.8 },
          { at: now - 1_800_000, venue: 'bitget', mode: 'shadow', symbol: 'BONKUSDT', netPnlUsd: 2.38, cumNetPnlUsd: 9.18 },
        ],
        recentSamples: [],
      };
    },
    recordingSummary(hours) {
      return {
        exists: true,
        hours,
        fromAt: now - hours * 3_600_000,
        toAt: now,
        bytes: 65536,
        counts: { sessions: 1, books: 120, trades: 45, scans: 4, events: 60 },
        eventKinds: { wick_spike: 60 },
        symbolsCount: 2,
        earliestAt: now - 3_600_000,
        latestAt: now,
        topSymbols: [{ venue: 'gate', symbol: 'WIFUSDT', spikes: 2, maxSpikeBps: 74, momentumCancels: 1, shadowFills: 1, shadowCloses: 1 }],
      };
    },
    recordingSessions() {
      return [{ id: 1, sessionId, startedAt: now - 3_600_000, endedAt: null, startReason: 'start', endReason: null, configRevision: 1, config }];
    },
    recordingExport(query) {
      const { table, venue, symbol } = query;
      const items = table === 'events' ? Array.from({ length: Math.min(query.limit, 60) }, (_, i) => {
        const id = query.latest ? 60 - i : i + 1;
        return { id, at: now - (60 - id) * 1000, venue: 'gate', symbol: 'WIFUSDT', kind: 'wick_spike', refId: `event-${id}` };
      }) : table === 'scans'
        ? [{ id: 4, sessionId, scannedAt: now, activeCount: 1, excludedCount: 0, l205Count: 0, error: null }]
        : table === 'trades'
          ? [{ venue, symbol, recvMs: now, tradeMs: now, price: '1.852', qty: '15', isBuyerMaker: false }]
          : [{ venue, symbol, recvMs: now, srcMs: now, bid: '1.851', ask: '1.852' }];
      return { table, latest: query.latest, items, nextAfter: null, hasMore: table === 'events' };
    },
    positionOrders(positionId, query) {
      const pos = [closedGatePos, closedBgPos, attentionPos, openPos].find(x => x.id === positionId) ?? closedGatePos;
      return {
        position: pos,
        leg: query.leg,
        items: [
          {
            leg: query.leg,
            venue: query.leg === 'catch' ? pos.venue : 'binance',
            role: query.leg === 'catch' ? 'catch' : 'hedge',
            clientOrderId: query.leg === 'catch' ? 't-cw-wif-entry-1' : 'cwh-wif-hedge-1',
            venueOrderId: query.leg === 'catch' ? 'gate-9001' : 'bn-9001',
            side: query.leg === 'catch' ? 'buy' : 'sell',
            orderType: query.leg === 'catch' ? 'GTX' : 'LIMIT_IOC',
            price: query.leg === 'catch' ? '1.8380' : '1.8445',
            qty: '540',
            tier: 1,
            attempt: 1,
            placedAt: now - 3_600_000,
            reportAt: now - 3_599_900,
            closedAt: now - 3_599_900,
            status: 'filled',
            terminal: true,
            needsStatusCheck: false,
            filledQty: '540',
            avgPrice: query.leg === 'catch' ? '1.8380' : '1.8510',
            filledNotional: '992.52',
            accountedQty: '540',
            accountedNotional: '992.52',
            accounting: 'complete',
            feeUsd: query.leg === 'catch' ? '0.20' : '0.40',
            feeSource: 'simulated',
            error: null,
          },
        ],
        nextAfter: null,
        totals: [],
        gaps: [],
      };
    },
    async saveConfig(input) {
      config = normalizeWickConfig(input.config);
      configRevision += 1;
      savedConfigs.push(input.expectedRevision);
      return views.state();
    },
    async start() { status = 'shadow'; return views.state(); },
    async pause() { status = 'paused'; return views.state(); },
    async stop() { status = 'stopped'; return views.state(); },
    async emergencyCancel() { status = 'halted'; return views.state(); },
    async forceUnwindPosition() { return attentionPos; },
    async dismissPosition() { return attentionPos; },
    async setup(body) {
      setups.push(body);
      active = true;
      observe = false;
      errText = null;
      return { ok: true, setup: setupView() };
    },
    async reset() {
      active = false;
      observe = true;
      errText = null;
      return { ok: true, setup: setupView() };
    },
    tradeRequestStatus() {
      return { state: 'unknown' };
    },
  };

  return { views, savedConfigs, setups };
}

describe('cex-wick browser', { concurrency: 2 }, () => {
  test('多所总览、选币、参数、历史/订单抽屉与已下线 #/aster-wick 回落在 1280/390 零溢出零 CSP', async t => {
    const mock = createMockCexWickViews({ configured: true });
    const statusViews = homeViews('nonempty');
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([cexWickHttp(mock.views), homeCockpitHttp('nonempty')]),
      tradeRequests: { 'cex-wick': cexWickTradeRequests(mock.views) },
      shell: () => ({ modules: { cexWick: true, oil: true }, monitor: null }),
      views: {
        status: statusViews.status,
        dependencyHistory: statusViews.dependencyHistory,
      },
    }));

    for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
      const page = await openPage(t, browser, site, size);
      const postedPaths = [];
      const recordingReads = [];
      page.on('request', req => {
        if (req.method() === 'POST') postedPaths.push(new URL(req.url()).pathname);
        if (req.url().includes('/api/cex-wick/recording/')) recordingReads.push(new URL(req.url()));
      });

      await page.goto(`${site.origin}/#/cex-wick`);
      await page.locator('[data-venue-card="gate"]').waitFor();
      await page.locator('[data-venue-card="bitget"]').waitFor();
      await page.getByText('今日实盘净盈亏').first().waitFor();
      await page.getByText('待人工核对仓位').first().waitFor();
      const styleCheck = await page.evaluate(() => {
        const tabs = document.querySelector('nav.vl-tabs');
        const head = document.querySelector('[data-venue-card="gate"] .section-head');
        const badge = document.querySelector('[data-venue-card="gate"] .vl-badge');
        return {
          tabsDisplay: tabs ? getComputedStyle(tabs).display : null,
          headDisplay: head ? getComputedStyle(head).display : null,
          badgeDisplay: badge ? getComputedStyle(badge).display : null,
          badgeHeight: badge ? getComputedStyle(badge).height : null,
        };
      });
      assert.equal(styleCheck.tabsDisplay, 'flex', `${label}: .vl-tabs 须加载 varlighter.css`);
      assert.equal(styleCheck.headDisplay, 'flex', `${label}: .cw-page .section-head 须生效`);
      assert.equal(styleCheck.badgeDisplay, 'flex', `${label}: .vl-badge 须加载 varlighter.css`);
      assert.equal(styleCheck.badgeHeight, '18px', `${label}: .vl-badge 高度须加载 varlighter.css`);
      if (label === 'desktop-1280') {
        await page.locator('[data-cex-wick-attention] button', { hasText: '明细' }).first().click();
        await page.locator('[data-cex-wick-order-detail]').waitFor();
        await page.getByRole('button', { name: '关闭明细', exact: true }).click();
      }
      await checkLayout(page, `${label}:overview`);

      // 通过点击页签切换，验证真实跳转与 aria-current 高亮
      await page.locator('nav.vl-tabs a', { hasText: '选币与挂单网' }).click();
      await page.getByText('双所入选标的池').first().waitFor();
      assert.equal(await page.evaluate(() => location.hash), '#/cex-wick/universe');
      assert.equal(await page.locator('nav.vl-tabs a[aria-current="page"]').textContent(), '选币与挂单网');
      await page.getByText('ETHUSDT').first().waitFor();
      await page.getByRole('button', { name: 'Bitget' }).click();
      await page.getByText('BONKUSDT').first().waitFor();
      await checkLayout(page, `${label}:universe`);

      await page.locator('nav.vl-tabs a', { hasText: '参数与风控' }).click();
      await page.locator('[data-cex-wick-config-form]').waitFor();
      await page.locator('[data-cex-wick-account-card]').waitFor();
      assert.equal(await page.evaluate(() => location.hash), '#/cex-wick/settings');
      assert.equal(await page.locator('nav.vl-tabs a[aria-current="page"]').textContent(), '参数与风控');
      assert.ok(await page.locator('[data-venue-config="gate"] input').count() >= 24);
      await checkLayout(page, `${label}:settings`);

      if (label === 'desktop-1280') {
        await page.locator('[data-save-config]').click();
        await page.getByText('策略与双所参数已保存生效').first().waitFor();
        assert.equal(mock.savedConfigs.length, 1);
        assert.ok(postedPaths.includes('/api/trade-requests/v1/write/cex-wick/config'));
        assert.equal(postedPaths.includes('/api/cex-wick/config'), false);
      }

      await page.locator('nav.vl-tabs a', { hasText: '历史与录制' }).click();
      await page.getByText('多所链路延时与校准统计').first().waitFor();
      assert.equal(await page.evaluate(() => location.hash), '#/cex-wick/history');
      assert.equal(await page.locator('nav.vl-tabs a[aria-current="page"]').textContent(), '历史与录制');
      await page.getByText('已平仓历史记录').first().waitFor();
      await page.getByRole('button', { name: '订单证据' }).first().click();
      await page.locator('[data-cex-wick-order-detail]').waitFor();
      await page.getByRole('button', { name: 'Binance 对冲腿' }).click();
      await page.getByText('cwh-wif-hedge-1').first().waitFor();
      const panel = page.locator('[data-cex-wick-recording]');
      const toggle = panel.locator('summary');
      const session = panel.getByText('cw-s-1-1700000000000', { exact: true });
      const table = panel.locator('[data-recording-table]');
      const venue = panel.locator('[data-recording-venue]');
      const symbol = panel.locator('[data-recording-symbol]');
      const query = panel.locator('[data-recording-query]');
      const rows = panel.locator('[data-recording-samples] tbody tr');
      const hotspot = panel.locator('[data-recording-pick-symbol="WIFUSDT"]');
      assert.deepEqual(recordingReads, [], '录制面板折叠时不读取统计和会话');
      await toggle.click();
      await session.waitFor();
      await hotspot.waitFor();
      assert.deepEqual(recordingReads.map(url => url.pathname.split('/').at(-1)).sort(), ['sessions', 'summary']);
      await query.click();
      await rows.first().waitFor();
      assert.deepEqual(Object.fromEntries(recordingReads.at(-1).searchParams), { table: 'events', latest: '1', limit: '50' });
      assert.equal(await rows.count(), 50);
      assert.match(await rows.first().textContent(), /插针触发.*event-60/);
      assert.match(await rows.last().textContent(), /event-11/);
      await checkLayout(page, `${label}:history`);
      if (label === 'desktop-1280') {
        const exportPath = '**/api/cex-wick/recording/export?*';
        await page.route(exportPath, route => json(route, { message: '录制读取繁忙' }, 503), { times: 1 });
        await query.click();
        await panel.getByRole('alert').filter({ hasText: /录制读取繁忙.*已过期/ }).waitFor();
        assert.equal(await rows.count(), 50, '同一条件下刷新失败时保留已标明过期的结果');
        await page.route(exportPath, route => route.fulfill({ status: 200, body: 'null' }), { times: 1 });
        await query.click();
        await panel.getByRole('alert').filter({ hasText: /响应无法解析，请重新查询/ }).waitFor();
        await page.route(exportPath, route => json(route, mock.views.recordingExport({ table: 'events', limit: 50 })), { times: 1 });
        await query.click();
        await panel.getByRole('alert').filter({ hasText: /未返回倒序样本.*已过期/ }).waitFor();
        assert.match(await rows.first().textContent(), /event-60/, '回滚后旧接口的正序响应不能冒充最近样本');
        await table.selectOption('trades');
        assert.equal(await rows.count(), 0);
        assert.equal(await panel.getByRole('alert').count(), 0);
        assert.equal(await venue.locator('option[value="binance"]').isDisabled(), true);
        assert.equal(await query.isDisabled(), true);
        await symbol.fill('wifusdt');
        assert.equal(await query.isDisabled(), true, '逐笔缺场所');
        await venue.selectOption('gate');
        await symbol.fill(' ');
        assert.equal(await query.isDisabled(), true, '逐笔缺合约');
        assert.equal(recordingReads.filter(url => url.pathname.endsWith('/export')).length, 4);
        await symbol.fill(' wifusdt ');
        await query.click();
        await rows.first().waitFor();
        assert.deepEqual(Object.fromEntries(recordingReads.at(-1).searchParams),
          { table: 'trades', latest: '1', limit: '50', venue: 'gate', symbol: 'WIFUSDT' });
        await table.selectOption('books');
        await venue.selectOption('binance');
        const held = await nextRequest(page, exportPath);
        await query.click();
        const stale = await held.taken;
        await hotspot.click();
        assert.equal(await venue.inputValue(), 'gate');
        assert.equal(await query.isEnabled(), true);
        await query.click();
        await rows.filter({ hasText: 'gate' }).waitFor();
        await lateReply(stale, { table: 'books', latest: true, nextAfter: null, items: [{ venue: 'binance', symbol: 'WIFUSDT', bid: '123' }] });
        assert.match(await rows.first().textContent(), /gate.*1\.851/, '迟到的 Binance 响应不能覆盖热点所选的 Gate 盘口');
        await venue.selectOption('binance');
        await table.selectOption('scans');
        assert.equal(await venue.inputValue(), 'all');
        assert.equal(await venue.locator('option[value="binance"]').isDisabled(), true);
        await hotspot.click();
        await query.click();
        await rows.filter({ hasText: '入选 1 · 排除 0 · L205 隔离 0' }).waitFor();
        assert.deepEqual(Object.fromEntries(recordingReads.at(-1).searchParams),
          { table: 'scans', latest: '1', limit: '50', venue: 'gate', symbol: 'WIFUSDT' });
        const refreshing = await nextRequest(page, exportPath);
        await query.click();
        const inFlight = await refreshing.taken;
        await toggle.click();
        await toggle.getByText('展开详情').waitFor();
        await lateReply(inFlight, mock.views.recordingExport({ table: 'scans', latest: true }));
        const foldedCount = recordingReads.length;
        await hidden(page, true);
        await hidden(page, false);
        assert.equal(recordingReads.length, foldedCount, '收起后恢复前台也不应刷新录制');
        await toggle.click();
        await session.waitFor();
        assert.equal(await rows.count(), 0, '重新展开不恢复上次样本');
      }

      // 旧 #/aster-wick 路由必须无报错回落到默认总览驾驶舱页
      await page.goto(`${site.origin}/#/aster-wick`);
      await page.locator('[data-overview-cockpit]').waitFor();
    }
  });

  test('多所账户接入向导：Gate 独立 + Bitget 复用平台 + 非阻塞旧库提醒，1280/390 提交切入总览', async t => {
    const mock = createMockCexWickViews({ configured: false });
    const statusViews = homeViews('nonempty');
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([cexWickHttp(mock.views), homeCockpitHttp('nonempty')]),
      tradeRequests: { 'cex-wick': cexWickTradeRequests(mock.views) },
      shell: () => ({ modules: { cexWick: true, oil: true }, monitor: null }),
      views: {
        status: statusViews.status,
        dependencyHistory: statusViews.dependencyHistory,
      },
    }));

    const mobilePage = await openPage(t, browser, site, mobile);
    await mobilePage.goto(`${site.origin}/#/cex-wick`);
    await mobilePage.locator('[data-cex-wick-setup]').waitFor();
    assert.equal(await mobilePage.locator('nav.vl-tabs').count(), 0, '未激活向导态不应显示无效页签栏');
    await mobilePage.getByText('旧版遗留提醒（非阻塞）').first().waitFor();
    await checkLayout(mobilePage, 'mobile-390:setup');

    const desktopPage = await openPage(t, browser, site, viewport);
    await desktopPage.goto(`${site.origin}/#/cex-wick`);
    await desktopPage.locator('[data-cex-wick-setup]').waitFor();
    assert.equal(await desktopPage.getByText('当前页面使用明文 HTTP 连接').count(), 0);
    await desktopPage.locator('[data-setup-gate-key]').fill('gate-demo-key-1');
    await desktopPage.locator('[data-setup-gate-secret]').fill('gate-demo-secret-1');
    await desktopPage.locator('[data-setup-submit]').click();
    await desktopPage.locator('[data-venue-card="gate"]').waitFor();
    assert.equal(mock.setups.length, 1);
    assert.equal(mock.setups[0].gate.source, 'dedicated');
    assert.equal(mock.setups[0].bitget.source, 'platform');
    assert.equal(mock.setups[0].binanceSource, 'oil');
    await checkLayout(desktopPage, 'desktop-1280:post-setup');
  });

  test('免 API 观察模式直进完整页面、锁定实盘按钮，并可经设置页热接入实盘账户（1280/390）', async t => {
    const mock = createMockCexWickViews({
      configured: false,
      observeOnly: true,
      venueErrors: { bitget: '合约目录异常（模拟）' },
    });
    const statusViews = homeViews('nonempty');
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([cexWickHttp(mock.views), homeCockpitHttp('nonempty')]),
      tradeRequests: { 'cex-wick': cexWickTradeRequests(mock.views) },
      shell: () => ({ modules: { cexWick: true, oil: true }, monitor: null }),
      views: {
        status: statusViews.status,
        dependencyHistory: statusViews.dependencyHistory,
      },
    }));

    const mobilePage = await openPage(t, browser, site, mobile);
    await mobilePage.goto(`${site.origin}/#/cex-wick`);
    await mobilePage.locator('[data-cex-wick-observe-bar]').waitFor();
    await mobilePage.locator('[data-venue-card="gate"]').waitFor();
    assert.equal(await mobilePage.locator('[data-cex-wick-setup]').count(), 0);
    assert.equal(await mobilePage.locator('[data-action-start-live]').isDisabled(), true);
    await checkLayout(mobilePage, 'mobile-390:observe');

    const desktopPage = await openPage(t, browser, site, viewport);
    await desktopPage.goto(`${site.origin}/#/cex-wick`);
    await desktopPage.locator('[data-cex-wick-observe-bar]').waitFor();
    assert.equal(await desktopPage.locator('[data-action-start-live]').isDisabled(), true);
    await desktopPage.locator('[data-action-start-shadow]').click();
    await desktopPage.getByText('已启动 CEX 接针模拟盘').first().waitFor();
    // 单所选币异常在总览卡片与选币页均应给出明确提示（而非误报「公有 断」）
    const bgCard = desktopPage.locator('[data-venue-card="bitget"]');
    await bgCard.getByText('选币异常', { exact: true }).waitFor();
    await bgCard.getByText('未订阅（选币异常）（免 API）', { exact: true }).waitFor();
    await bgCard.getByText('Bitget 选币异常').waitFor();
    await desktopPage.locator('nav.vl-tabs a', { hasText: '选币与挂单网' }).click();
    await desktopPage.getByText('Bitget 选币出错：合约目录异常（模拟）').first().waitFor();
    await desktopPage.locator('nav.vl-tabs a', { hasText: '总览' }).click();
    await desktopPage.locator('[data-venue-card="bitget"]').waitFor();
    // 模拟盘运行中不允许直接展开接入实盘表单，提示先停止模拟盘
    await desktopPage.getByText('请先停止当前模拟盘后再前往设置页接入').first().waitFor();
    await checkLayout(desktopPage, 'desktop-1280:observe-running');

    // 停止模拟盘后，点击观察横幅里的「接入实盘账户」跳至设置页并自动展开实盘接入表单
    await desktopPage.locator('[data-action-stop]').click();
    await desktopPage.getByRole('button', { name: '确认停止' }).click();
    await desktopPage.getByRole('button', { name: '接入实盘账户' }).waitFor();
    await desktopPage.getByRole('button', { name: '接入实盘账户' }).click();
    await desktopPage.locator('[data-cex-wick-setup-form]').waitFor();
    await desktopPage.locator('[data-setup-gate-key]').fill('gate-live-key-1');
    await desktopPage.locator('[data-setup-gate-secret]').fill('gate-live-secret-1');
    await desktopPage.locator('[data-setup-submit]').click();
    await desktopPage.locator('[data-cex-wick-setup-form]').waitFor({ state: 'detached' });
    await desktopPage.goto(`${site.origin}/#/cex-wick`);
    await desktopPage.locator('[data-action-start-live]').waitFor();
    assert.equal(await desktopPage.locator('[data-action-start-live]').isDisabled(), false);
    assert.equal(mock.setups.length, 1);
    await checkLayout(desktopPage, 'desktop-1280:observe-upgraded');
  });
});
