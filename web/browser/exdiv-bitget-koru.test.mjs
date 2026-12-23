// Bitget 50× 跨所四腿 + 海力士保证金护盾（#/exdiv-arb/bitget-koru）无头 Chrome 双视口验收测试（全离线）。
// 验收范围：1280×800 与 390×844 双宽度、零 console.error、零 pageerror、零 CSP 违规、零内联 [style]、
// 零页面横向溢出（宽表在 .exdiv-table-wrap 内独立滚动），交互覆盖：条款编辑需重确认、资金试算、切换 BN/OKX、
// 开仓/只减预览弹窗（含 L084、termsHash、-5% 冲击预演）、资金费陷阱告警与 L205 外部存量仓位提示。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultExDivSettings } from '../../src/exdiv-arb/store.ts';
import { hash, json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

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
    busySymbols: [],
    attentionCount: 0,
    lastRefreshAt: now,
    lastRefreshError: null,
    cross: { rows: [], uid: '1001', binding: 'demo', liveBlock: null, nav: { day: '2026-12-23', SQQQ: 40, TQQQ: 54 } },
  };
}

function makeBitgetKoruState(now, overrides = {}) {
  return {
    version: 1,
    updatedAt: now,
    degradedReason: null,
    config: {
      revision: 3,
      updatedAt: now - 1_000,
      counterVenue: 'binance',
      hynixRatio: 1.5,
      hynixSplitMode: 'split_50_50',
      lagDropPct: 5.0,
      minBitgetLagBufferPct: 7.5,
      poolFaultPolicy: 'pause_all',
      totalCapitalUsd: 60_000,
      defaultSliceUsd: 5_000,
      maxSlippageBps: 35,
      maxChaseAttempts: 5,
      chaseWaitMs: 1_500,
      sliceIntervalSec: 2,
      maxSpreadBps: 40,
      maxBookAgeMs: 5_000,
      fees: {
        bitgetMakerBps: 2,
        bitgetTakerBps: 6,
        binanceMakerBps: 0,
        binanceTakerBps: 5,
        okxMakerBps: 2,
        okxTakerBps: 5,
      },
      caps: {
        bitgetPerContractUsd: 200_000,
        binanceHynixPerContractUsd: 200_000,
        binanceKoruUsd: 250_000,
        okxHynixPerContractUsd: 200_000,
        okxKoruMaxShares: 50_000,
      },
      dividendTerms: {
        inQueue: true,
        snapshotAt: '2026-12-29 05:00 UTC+8',
        basis: 'announced',
        expectedDividendRatePct: 2.8,
        expectedDividendUsdPerShare: 1.4,
        reduceOnlyWindowActive: false,
        reduceOnlyStartAt: '',
        reduceOnlyEndAt: '',
        note: '已核对 Bitget 公告',
        confirmed: true,
        confirmedAt: now - 60_000,
        termsRevision: 2,
        termsHash: 'terms99887766aabb',
      },
      fundingTrapThresholdBps: 25,
      warnCounterDivergencePct: 8,
    },
    market: {
      refreshedAt: now - 200,
      stale: false,
      koruDiscountRealizedPct: 42.5,
      fundingTrap: {
        active: true,
        severity: 'danger',
        windowLabel: '冬令时 08:00 UTC+8',
        fundingRateBps: -32.4,
        thresholdBps: 25,
        message: '对手所 KORU 除息前资金费率为 -32.4 bp，超出 25 bp 陷阱阈值',
      },
      legs: [
        { venue: 'bitget', symbol: 'KORUUSDT', bid: '49.800', ask: '49.820', mid: '49.810', spreadBps: 4.0, indexPrice: '49.850', markPrice: '49.815', fundingRateBps: 2.0, fundingIntervalHours: 8, maxLeverage: 50, imr: 0.02, mmr: 0.01, tierLabel: '50× 档', tierSource: 'fallback', bookAgeMs: 180 },
        { venue: 'bitget', symbol: 'SKHYNIXUSDT', bid: '142.10', ask: '142.15', mid: '142.12', spreadBps: 3.5, indexPrice: '142.11', markPrice: '142.12', fundingRateBps: 1.2, fundingIntervalHours: 8, maxLeverage: 75, imr: 0.01333, mmr: 0.00667, tierLabel: '75× 甜点', tierSource: 'fallback', bookAgeMs: 190 },
        { venue: 'binance', symbol: 'KORUUSDT', bid: '49.790', ask: '49.810', mid: '49.800', spreadBps: 4.0, indexPrice: '49.850', markPrice: '49.805', fundingRateBps: -32.4, fundingIntervalHours: 8, maxLeverage: 25, imr: 0.04, mmr: 0.02, tierLabel: '25× 甜点', tierSource: 'fallback', bookAgeMs: 160 },
        { venue: 'okx', symbol: 'KORU-USDT-SWAP', bid: '49.795', ask: '49.815', mid: '49.805', spreadBps: 4.0, indexPrice: '49.850', markPrice: '49.808', fundingRateBps: -8.0, fundingIntervalHours: 8, maxLeverage: 20, imr: 0.05, mmr: 0.025, tierLabel: '20× 档', tierSource: 'fallback', bookAgeMs: 210 },
      ],
      errors: [],
    },
    accounts: {
      bitget: {
        configured: true,
        label: 'Bitget 主号',
        uidMasked: 'bg***8821',
        apiKeyMasked: 'bg_****a91f',
        posMode: 'one_way',
        marginMode: 'crossed',
        enabled: true,
        status: 'ready',
        equityUsd: 32_000,
        availUsd: 24_500,
        imUsd: 7_500,
        mmUsd: 3_600,
        koruNotionalUsd: 120_000,
        skhynixNotionalUsd: 90_000,
        skhyNotionalUsd: 90_000,
        capLimitUsd: 200_000,
      },
      binance: {
        configured: true,
        label: 'Binance 对手号',
        accountMode: 'standard',
        uidMasked: 'bn***4410',
        apiKeyMasked: 'bn_****7c22',
        enabled: true,
        status: 'ready',
        equityUsd: 28_000,
        availUsd: 20_000,
        imUsd: 8_000,
        mmUsd: 4_000,
        koruNotionalUsd: 120_000,
        skhynixNotionalUsd: 90_000,
        skhyNotionalUsd: 90_000,
        capLimitUsd: 250_000,
      },
      okx: [
        {
          accountId: 'okx-sub-1',
          kind: 'dedicated',
          label: 'OKX-子户A',
          uidMasked: 'ox***1001',
          apiKeyMasked: 'ox_****3e11',
          enabled: true,
          status: 'ready',
          positionStatus: 'open',
          isTokenHolder: true,
          equityUsd: 26_000,
          imUsd: 6_500,
          mmUsd: 3_200,
          koruShares: 1_200,
          maxKoruShares: 50_000,
          maxHynixUsd: 200_000,
          externalPositionCount: 1,
        },
      ],
    },
    risk: {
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
          totalRemoteShares: 2_800,
          moduleOwnedShares: 2_400,
          externalShares: 400,
          notionalUsd: 19_940,
          source: 'CrossEx 存量',
          note: 'L205 外部存量，计入档位但不误平',
        },
      ],
      gateBlockers: [],
    },
    exposure: {
      koruBitgetLongShares: 2_400,
      koruCounterShortShares: 2_400,
      koruNetShares: 0,
      skhynixBitgetShortShares: 630,
      skhynixCounterLongShares: 630,
      skhynixNetShares: 0,
      skhyBitgetShortShares: 630,
      skhyCounterLongShares: 630,
      skhyNetShares: 0,
      totalNotionalDriftUsd: 0,
      balanced: true,
    },
    capitalPlan: null,
    activeJob: null,
    recentJobs: [
      {
        id: 'job-bg-001',
        action: 'open',
        status: 'completed',
        summary: '四腿分批建仓完成',
        completedSlices: 4,
        totalSlices: 4,
        updatedAt: now - 30_000,
        orders: [
          {
            clOrdId: 'bk1aabbccddeeffbk000101',
            venue: 'bitget',
            symbol: 'KORUUSDT',
            side: 'buy',
            orderType: 'post_only',
            requestedQty: '600',
            filledQty: '600',
            avgPrice: '49.800',
            fee: '5.98',
            status: 'filled',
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

async function assertCleanLayout(page, label) {
  const report = await page.evaluate(() => {
    const inlineStyles = [...document.querySelectorAll('[style]')].filter(el => el.getAttribute('style')?.trim());
    const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth;
    const wraps = [...document.querySelectorAll('.exdiv-table-wrap')].map(el => ({
      cls: el.className,
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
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

test('Bitget 50× 四腿专页：1280 与 390 双视口零 CSP / 零内联 style / 零横向溢出 + 完整核心交互', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({
    shell: () => ({
      modules: { exdivArb: true },
      monitor: null,
    }),
  }));
  const now = Date.now();
  let currentState = makeBitgetKoruState(now);
  const consoleErrors = [];

  const setupRoutes = async page => {
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', res => {
      if (res.status() >= 400) consoleErrors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
    });
    await page.route('**/api/risk/overview', route => json(route, { generatedAt: now, overallLevel: 'normal', asset: { available: false, imported: false }, strategySummary: { totalEnabled: 0, running: 0, paused: 0, stopped: 0, error: 0, attention: 0, idle: 0, attentionTotal: 0, pendingTotal: 0 }, strategies: [], risk: { level: 'normal', totalGrossNotionalUsd: 0, totalNetDeltaUsd: 0, symbolExposures: [], venueMargins: [], defiHealth: [], dataQuality: { partial: false, missingSources: [], note: null } }, alerts: { available: true, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null }, l205: { available: true, updatedAt: now, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] }, killSwitch: { available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null } }));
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
    await page.route('**/api/exdiv-arb/bitget-koru/preview/open', route => json(route, {
      ok: true,
      action: 'open',
      requestDigest: 'digest0123456789abcdef',
      previewId: 'prev-open-1',
      legs: [
        { venue: 'bitget', symbol: 'KORUUSDT', side: 'buy', orderMode: 'post_only', qtyShares: 400, notionalUsd: 20_000, limitPrice: '49.800', estimatedFeeUsd: 4.0 },
        { venue: 'binance', symbol: 'KORUUSDT', side: 'short', orderMode: 'ioc', qtyShares: 400, notionalUsd: 20_000, limitPrice: '49.790', estimatedFeeUsd: 10.0 },
        { venue: 'bitget', symbol: 'SKHYNIXUSDT', side: 'short', orderMode: 'post_only', qtyShares: 105, notionalUsd: 15_000, limitPrice: '142.15', estimatedFeeUsd: 3.0 },
        { venue: 'binance', symbol: 'SKHYNIXUSDT', side: 'long', orderMode: 'ioc', qtyShares: 105, notionalUsd: 15_000, limitPrice: '142.14', estimatedFeeUsd: 7.5 },
      ],
      totalKoruUsd: 20_000,
      totalKoruShares: 400,
      totalHynixUsd: 30_000,
      estimatedFeeUsd: 24.5,
      projectedRisk: {
        bitgetLagDropPct: 5.0,
        preShockBufferPct: 20.5,
        postShockBufferPct: 15.5,
        minBitgetLagBufferPct: 7.5,
        lagGuardStatus: 'ok',
        lagGuardReason: '预演缓冲充足',
      },
      warnings: ['除息前负资金费陷阱监测中，请复核对手所费率'],
      blockers: [],
      l084Exempt: false,
      requiresTermsHash: 'terms99887766aabb',
      generatedAt: now,
      expiresAt: now + 60_000,
    }));
    await page.route('**/api/exdiv-arb/bitget-koru/preview/close', route => json(route, {
      ok: true,
      action: 'close',
      requestDigest: 'digestclose99887766',
      previewId: 'prev-close-1',
      legs: [
        { venue: 'bitget', symbol: 'KORUUSDT', side: 'sell', orderMode: 'post_only', reduceOnly: true, qtyShares: 2_400, notionalUsd: 120_000, limitPrice: '49.820', estimatedFeeUsd: 24.0 },
      ],
      totalKoruUsd: 120_000,
      totalKoruShares: 2_400,
      totalHynixUsd: 180_000,
      estimatedFeeUsd: 48.0,
      projectedRisk: null,
      warnings: [],
      blockers: [],
      l084Exempt: true,
      requiresTermsHash: null,
      generatedAt: now,
      expiresAt: now + 60_000,
    }));
  };

  // === 1280×800 桌面验收 ===
  const desktop = await openPage(t, browser, site, viewport);
  await setupRoutes(desktop);
  await desktop.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  await desktop.locator('[data-testid="bitget-koru-tab"]').waitFor();
  await desktop.locator('[data-testid="bg-direction-guard"]').waitFor();
  await desktop.locator('[data-testid="bg-funding-trap-alert"]').waitFor();
  await desktop.locator('[data-testid="bg-l205-binance"]').waitFor();
  await desktop.locator('[data-testid="bg-external-positions-table"]').waitFor();

  await assertCleanLayout(desktop, 'desktop-1280');

  // 1) 编辑派息快照时间 -> 自动清除确认勾选并切换为「条款变更需重确认」
  assert.equal(await desktop.locator('[data-testid="bg-terms-badge"]').textContent(), '已确认');
  await desktop.locator('[data-testid="bg-terms-snapshot"]').fill('2026-12-29 09:00 UTC+8');
  assert.equal(await desktop.locator('[data-testid="bg-terms-badge"]').textContent(), '条款变更需重确认');
  assert.equal(await desktop.locator('[data-testid="bg-terms-confirm"]').isChecked(), false);

  // 2) 交互式修改本金试算器
  const beforeCalc = await desktop.locator('[data-testid="bg-calc-summary"]').textContent();
  await desktop.locator('[data-testid="bg-calc-capital"]').fill('120000');
  const afterCalc = await desktop.locator('[data-testid="bg-calc-summary"]').textContent();
  assert.notEqual(beforeCalc, afterCalc, '调整试算总本金后配比与 ROI 摘要须即时更新');

  // 3) 切换对手所 BN -> OKX
  await desktop.locator('[data-testid="bg-switch-okx"]').click();
  await desktop.locator('[data-testid="bg-okx-pool-table"]').waitFor();

  // 4) 触发开仓预览弹窗并校验条款摘要 & -5% 冲击预演
  await desktop.locator('[data-testid="bg-preview-open-btn"]').click();
  await desktop.locator('[data-testid="bg-preview-open"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-terms-open"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-risk-open"]').waitFor();

  // 5) 触发一键全平只减预览并校验 L084 豁免徽标
  await desktop.getByRole('button', { name: '一键全平预览' }).click();
  await desktop.locator('[data-testid="bg-preview-close"]').waitFor();
  await desktop.locator('[data-testid="bg-preview-l084-close"]').waitFor();

  await assertCleanLayout(desktop, 'desktop-1280-after-interactions');

  // === 390×844 手机端验收 ===
  const phone = await openPage(t, browser, site, mobile);
  await setupRoutes(phone);
  await phone.goto(site.origin + '/#/exdiv-arb/bitget-koru');
  await phone.locator('[data-testid="bitget-koru-tab"]').waitFor();
  await phone.locator('[data-testid="bg-market-table"]').waitFor();
  await phone.locator('[data-testid="bg-okx-pool-table"]').waitFor();
  await assertCleanLayout(phone, 'mobile-390');

  // 校验路由切换兼容性（旧 #/exdiv-arb/okx-koru 回退默认总览）
  await hash(phone, '#/exdiv-arb/okx-koru');
  await phone.locator('[data-testid="bitget-koru-tab"]').waitFor({ state: 'detached' });
  assert.equal(await phone.locator('[data-testid="bitget-koru-tab"]').count(), 0);

  assert.deepEqual(consoleErrors, [], '不得出现 console.error');
});
