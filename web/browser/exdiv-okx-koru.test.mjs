// OKX 原生 3× EWY Maker + 1× KORU Taker 页签（#/exdiv-arb/okx-koru）无头 Chrome 双视口验收测试（全离线）。
// 覆盖 1280×800 桌面端与 390×844 移动端：
// - 零 console.error、零 pageerror、零 CSP 违规、零横向溢出（scrollWidth <= clientWidth）；
// - 切入 #/exdiv-arb/okx-koru 隐藏 CrossDesk、专户凭据保存后与切换页签返回时 secret/passphrase 清零；
// - 完整演练：双腿行情与费率试算 -> 预演并确认分批开仓 -> 持仓与审计明细 -> 预演并确认收盘调仓 -> 预演并确认一键全平；
// - attention 故障恢复：原号核单 -> 预演并确认限价补齐 -> L233 人工交接；
// - 设置 OKX_KORU_SCREENSHOT_DIR 时输出 okx-koru-desktop-1280.png 与 okx-koru-mobile-390.png。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  defaultOkxKoruConfig,
  formatOkxKoruClOrdId,
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  OKX_KORU_VERIFIED_SPECS,
} from '../../src/exdiv-arb/okx-koru/types.ts';
import { defaultExDivSettings } from '../../src/exdiv-arb/store.ts';
import { hash, json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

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

function createStubBackend(initialNow) {
  let now = initialNow;
  const config = { ...defaultOkxKoruConfig(now), revision: 1 };
  let dedicatedConfigured = false;
  let position = {
    status: 'flat',
    revision: 1,
    bindingUid: '8800…2233',
    accountSource: 'dedicated',
    posMode: 'one-way',
    ewyQty: '0',
    ewyAvgPx: null,
    koruQty: '0',
    koruAvgPx: null,
    initialEwyNotionalUsd: 0,
    realizedPnlUsd: 0,
    feesUsd: 0,
    attentionReason: null,
    openedAt: null,
    closedAt: null,
    updatedAt: now,
  };
  let activeJob = null;
  let recentJobs = [];
  let rebalanceState = {
    lastAutoNyDate: null,
    lastRunAt: null,
    lastOutcome: null,
    lastMessage: null,
    lastJobId: null,
  };
  let koruIndexPx = '50.000';
  let rebalanceAdvice = {
    action: 'no_position',
    targetEwyIndexNotionalUsd: null,
    currentEwyIndexNotionalUsd: null,
    deltaEwyUsd: null,
    deltaEwyShares: null,
    driftPct: null,
    reason: '暂无归属持仓',
  };

  const makeSpec = (instId) => {
    const s = OKX_KORU_VERIFIED_SPECS[instId];
    return {
      instId: s.instId,
      uly: s.uly,
      ctVal: s.ctVal,
      ctMult: s.ctMult,
      contractSize: '1',
      lotSz: s.lotSz,
      minSz: s.minSz,
      tickSz: s.tickSz,
      lever: s.lever,
      maxMktSz: s.maxMktSz,
      maxLmtSz: '200000',
      maxLmtAmt: s.maxLmtAmt,
      groupId: s.groupId,
      instCategory: s.instCategory,
      state: 'live',
      fetchedAt: now,
    };
  };

  const accountView = () => ({
    activeSource: config.accountSource,
    ready: dedicatedConfigured,
    uidMasked: dedicatedConfigured ? '8800…2233' : null,
    apiKeyMasked: dedicatedConfigured ? 'okx-…demo' : null,
    posMode: dedicatedConfigured ? 'one-way' : null,
    accountMode: dedicatedConfigured ? 'cross' : null,
    error: dedicatedConfigured ? null : '尚未保存 OKX 专户凭据',
    readOnlyAssetNote: '资产总账 OKX Key 为只读用途，不参与本策略下单。',
    sources: {
      dedicated: {
        available: dedicatedConfigured,
        configured: dedicatedConfigured,
        crossOnlyOk: dedicatedConfigured,
        uidMasked: dedicatedConfigured ? '8800…2233' : null,
        apiKeyMasked: dedicatedConfigured ? 'okx-…demo' : null,
        accountMode: dedicatedConfigured ? 'cross' : null,
        savedAt: dedicatedConfigured ? new Date(now).toISOString() : null,
        error: null,
      },
      native: {
        available: false,
        configured: false,
        crossOnlyOk: false,
        uidMasked: null,
        apiKeyMasked: null,
        accountMode: null,
        savedAt: null,
        error: null,
      },
      oil: {
        available: false,
        configured: false,
        crossOnlyOk: false,
        uidMasked: null,
        apiKeyMasked: null,
        accountMode: null,
        savedAt: null,
        error: null,
      },
    },
    balance: dedicatedConfigured
      ? { equityUsd: '200000.00', availUsdt: '150000.00', ewyLeverage: '5', koruLeverage: '5', fetchedAt: now }
      : null,
  });

  const stateView = () => {
    now = Date.now();
    return {
      now,
      degradedReason: null,
      ledgerBlocked: false,
      ledgerBlockReason: null,
      config,
      account: accountView(),
      market: {
        ewy: {
          instId: OKX_EWY_INST_ID,
          uly: OKX_EWY_ULY,
          spec: makeSpec(OKX_EWY_INST_ID),
          bids: [{ price: '100.00', size: '500' }],
          asks: [{ price: '100.02', size: '500' }],
          bestBid: '100.00',
          bestAsk: '100.02',
          mid: 100.01,
          bookSourceTs: now - 100,
          bookReceivedAt: now,
          indexPrice: '100.00',
          indexSourceTs: now - 100,
          indexReceivedAt: now,
          fundingRate: 0.0001,
          nextFundingRate: 0.0001,
          fundingTime: now + 3_600_000,
          nextFundingTime: now + 9 * 3_600_000,
          fundingIntervalHours: 8,
          fundingReceivedAt: now,
          effectiveBookAt: now - 100,
          effectiveIndexAt: now - 100,
          error: null,
        },
        koru: {
          instId: OKX_KORU_INST_ID,
          uly: OKX_KORU_ULY,
          spec: makeSpec(OKX_KORU_INST_ID),
          bids: [{ price: '49.800', size: '500' }],
          asks: [{ price: '49.820', size: '500' }],
          bestBid: '49.800',
          bestAsk: '49.820',
          mid: 49.81,
          bookSourceTs: now - 100,
          bookReceivedAt: now,
          indexPrice: koruIndexPx,
          indexSourceTs: now - 100,
          indexReceivedAt: now,
          fundingRate: -0.0001,
          nextFundingRate: -0.0001,
          fundingTime: now + 3_600_000,
          nextFundingTime: now + 9 * 3_600_000,
          fundingIntervalHours: 8,
          fundingReceivedAt: now,
          effectiveBookAt: now - 100,
          effectiveIndexAt: now - 100,
          error: null,
        },
        fresh: true,
        indexFresh: true,
        staleReason: null,
        metrics: {
          roundTripFeeKoruBp: 2 * (3 * config.makerFeeBp + config.takerFeeBp),
          roundTripFeeTotalBp: 2 * (0.75 * config.makerFeeBp + 0.25 * config.takerFeeBp),
          koruEntryBasisBp: 40.0,
          ewyEntryBasisBp: 0.0,
          netEntryBasisKoruBp: 40.0,
          koruPeriodFundingBp: 1.0,
          ewyPeriodFundingBp: 1.0,
          dailyNetFundingKoruBp: 12.0,
          cutoffUtcMs: Date.UTC(2026, 11, 29, 1, 0, 0),
          msToCutoff: Date.UTC(2026, 11, 29, 1, 0, 0) - now,
          pastCutoff: false,
          nyClose: {
            nyDate: '2026-12-24',
            isTradingDay: true,
            isEarlyClose: true,
            closeUtcMs: Date.UTC(2026, 11, 24, 18, 0, 0),
            nextCloseUtcMs: Date.UTC(2026, 11, 24, 18, 0, 0),
            inRebalanceWindow: true,
            minutesToClose: 20,
          },
          rebalanceAdvice,
        },
      },
      position,
      activeJob,
      recentJobs,
      rebalanceState,
      l205BusySymbols: [],
    };
  };

  return {
    stateView,
    accountView,
    saveDedicated() {
      dedicatedConfigured = true;
      return accountView();
    },
    executeOpen(requestId) {
      now = Date.now();
      const cidMo = formatOkxKoruClOrdId('11223344556677', 'mo', 1, 0);
      const cidHo = formatOkxKoruClOrdId('11223344556677', 'ho', 1, 0);
      const job = {
        id: 'job-open-001',
        requestId,
        action: 'open',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '120',
        completedEwyQty: '120',
        completedKoruQty: '80',
        plannedSlices: 2,
        completedSlices: 2,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '分批开仓已完成（2/2 批）',
        orders: [
          {
            clOrdId: cidMo, jobId: 'job-open-001', batchIndex: 1, role: 'mo', instId: OKX_EWY_INST_ID,
            side: 'buy', posSide: 'net', ordType: 'post_only', reduceOnly: false,
            requestedPx: '100.00', requestedSz: '120', remoteOrdId: '900001', status: 'filled',
            filledSz: '120', hedgedEwySz: '120', avgPx: '100.00', fee: '-2.40', cancelSource: null,
            errorCode: null, errorMessage: null, fillsByTradeId: {}, notFoundChecks: 0,
            firstNotFoundAt: null, lastNotFoundAt: null, sentAt: now, exchangeUpdatedAt: now, createdAt: now, updatedAt: now,
          },
          {
            clOrdId: cidHo, jobId: 'job-open-001', batchIndex: 1, role: 'ho', instId: OKX_KORU_INST_ID,
            side: 'sell', posSide: 'net', ordType: 'ioc', reduceOnly: false,
            requestedPx: '49.625', requestedSz: '80', remoteOrdId: '900002', status: 'filled',
            filledSz: '80', hedgedEwySz: '120', avgPx: '49.800', fee: '-1.99', cancelSource: null,
            errorCode: null, errorMessage: null, fillsByTradeId: {}, notFoundChecks: 0,
            firstNotFoundAt: null, lastNotFoundAt: null, sentAt: now, exchangeUpdatedAt: now, createdAt: now, updatedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      position = {
        ...position,
        status: 'open',
        revision: position.revision + 1,
        ewyQty: '120',
        ewyAvgPx: '100.00',
        koruQty: '80',
        koruAvgPx: '49.800',
        initialEwyNotionalUsd: 12_000,
        feesUsd: 4.39,
        openedAt: now,
        closedAt: null,
        updatedAt: now,
      };
      koruIndexPx = '55.000';
      rebalanceAdvice = {
        action: 'add_long_ewy',
        targetEwyIndexNotionalUsd: 13_200,
        currentEwyIndexNotionalUsd: 12_000,
        deltaEwyUsd: 1_200,
        deltaEwyShares: '12',
        driftPct: 10,
        reason: 'KORU 指数上涨，建议收盘前加多 EWY 12 股',
      };
      recentJobs = [job, ...recentJobs];
      return { job, position };
    },
    executeRebalance(requestId) {
      now = Date.now();
      const cidRb = formatOkxKoruClOrdId('22334455667788', 'rb', 1, 0);
      const job = {
        id: 'job-reb-001',
        requestId,
        action: 'rebalance',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '12',
        completedEwyQty: '12',
        completedKoruQty: '0',
        plannedSlices: 1,
        completedSlices: 1,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: 'EWY 收盘单腿加多完成（+12 股）',
        orders: [
          {
            clOrdId: cidRb, jobId: 'job-reb-001', batchIndex: 1, role: 'rb', instId: OKX_EWY_INST_ID,
            side: 'buy', posSide: 'net', ordType: 'post_only', reduceOnly: false,
            requestedPx: '100.00', requestedSz: '12', remoteOrdId: '900003', status: 'filled',
            filledSz: '12', hedgedEwySz: '0', avgPx: '100.00', fee: '-0.24', cancelSource: null,
            errorCode: null, errorMessage: null, fillsByTradeId: {}, notFoundChecks: 0,
            firstNotFoundAt: null, lastNotFoundAt: null, sentAt: now, exchangeUpdatedAt: now, createdAt: now, updatedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      position = {
        ...position,
        revision: position.revision + 1,
        ewyQty: '132',
        feesUsd: 4.63,
        updatedAt: now,
      };
      rebalanceAdvice = {
        action: 'hold',
        targetEwyIndexNotionalUsd: 13_200,
        currentEwyIndexNotionalUsd: 13_200,
        deltaEwyUsd: 0,
        deltaEwyShares: '0',
        driftPct: 0,
        reason: '敞口已平衡',
      };
      rebalanceState = {
        lastAutoNyDate: '2026-12-24',
        lastRunAt: now,
        lastOutcome: 'completed',
        lastMessage: '手动单腿加多 12 股完成',
        lastJobId: job.id,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position };
    },
    executeClose(requestId) {
      now = Date.now();
      const job = {
        id: 'job-close-001',
        requestId,
        action: 'close',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '132',
        completedEwyQty: '132',
        completedKoruQty: '80',
        plannedSlices: 2,
        completedSlices: 2,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '一键只减全平完成',
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      position = {
        ...position,
        status: 'flat',
        revision: position.revision + 1,
        ewyQty: '0',
        ewyAvgPx: null,
        koruQty: '0',
        koruAvgPx: null,
        initialEwyNotionalUsd: 0,
        realizedPnlUsd: 185.5,
        feesUsd: 8.8,
        closedAt: now,
        updatedAt: now,
      };
      rebalanceAdvice = {
        action: 'no_position',
        targetEwyIndexNotionalUsd: null,
        currentEwyIndexNotionalUsd: null,
        deltaEwyUsd: null,
        deltaEwyShares: null,
        driftPct: null,
        reason: '暂无归属持仓',
      };
      recentJobs = [job, ...recentJobs];
      return { job, position };
    },
    enterAttention() {
      now = Date.now();
      position = {
        ...position,
        status: 'attention',
        revision: position.revision + 1,
        ewyQty: '60',
        ewyAvgPx: '100.00',
        koruQty: '0',
        koruAvgPx: null,
        attentionReason: '首腿 EWY 成交 60 股，KORU IOC 对冲未成，需人工核单或修复',
        updatedAt: now,
      };
    },
    executeReconcile(requestId) {
      now = Date.now();
      const job = {
        id: 'job-rec-001',
        requestId,
        action: 'reconcile',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '0',
        completedEwyQty: '0',
        completedKoruQty: '0',
        plannedSlices: 0,
        completedSlices: 0,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '核单完成：远端 EWY 多 60 / KORU 空 0，建议限价补齐',
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      return {
        job,
        position,
        resolved: false,
        remoteEwyLong: '60',
        remoteKoruShort: '0',
        pendingOrderCount: 0,
        pendingAlgoCount: 0,
        recommendedRepair: 'hedge_fill',
        message: '检测到 60 股 EWY 未对冲残腿，建议执行 hedge_fill 补齐 40 张 KORU 空仓',
      };
    },
    executeRepair(requestId) {
      now = Date.now();
      const job = {
        id: 'job-rep-001',
        requestId,
        action: 'repair_hedge',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '0',
        completedEwyQty: '0',
        completedKoruQty: '40',
        plannedSlices: 1,
        completedSlices: 1,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '限价补齐 40 张 KORU 空仓完成，恢复 open',
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      position = {
        ...position,
        status: 'open',
        revision: position.revision + 1,
        ewyQty: '60',
        koruQty: '40',
        koruAvgPx: '49.800',
        attentionReason: null,
        updatedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position };
    },
    executeHandoff(requestId, mode) {
      now = Date.now();
      const job = {
        id: 'job-ho-001',
        requestId,
        action: 'handoff',
        status: 'completed',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '0',
        completedEwyQty: '0',
        completedKoruQty: '0',
        plannedSlices: 0,
        completedSlices: 0,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: `L233 人工交接完成（${mode}）`,
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      position = {
        ...position,
        status: mode === 'flat_confirm' ? 'flat' : 'open',
        revision: position.revision + 1,
        attentionReason: null,
        updatedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position, mode, message: 'L233 双读验证通过，人工交接完成' };
    },
    startRunningOpen(requestId) {
      now = Date.now();
      activeJob = {
        id: 'job-open-running',
        requestId,
        action: 'open',
        status: 'running',
        bindingUid: '8800…2233',
        totalTargetEwyQty: '120',
        completedEwyQty: '60',
        completedKoruQty: '40',
        plannedSlices: 2,
        completedSlices: 1,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '分批开仓执行中（1/2 批）',
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: null,
      };
      return activeJob;
    },
    requestStop(jobId) {
      now = Date.now();
      if (activeJob && activeJob.id === jobId) {
        activeJob = {
          ...activeJob,
          status: 'stopping',
          stopRequested: true,
          stopReason: '人工请求停止续批（当前对冲收敛即停）',
          updatedAt: now,
        };
      }
      return { job: activeJob, position };
    },
    finishStoppedOpen(requestId) {
      now = Date.now();
      const job = {
        ...(activeJob ?? {
          id: 'job-open-running',
          action: 'open',
          bindingUid: '8800…2233',
          totalTargetEwyQty: '120',
          completedEwyQty: '0',
          completedKoruQty: '0',
          plannedSlices: 2,
          completedSlices: 0,
          repostCount: 0,
          hedgeRetryCount: 0,
          errorMessage: null,
          orders: [],
          createdAt: now,
        }),
        requestId,
        status: 'stopped',
        stopRequested: true,
        stopReason: '人工请求停止续批（当前对冲收敛即停）',
        summary: '分批开仓已按停止指令安全停批',
        updatedAt: now,
        finishedAt: now,
      };
      activeJob = null;
      recentJobs = [job, ...recentJobs];
      return { job, position };
    },
  };
}

test('OKX 原生 1:3 页签：1280px/390px 零报错/CSP/溢出、隐藏 CrossDesk、清零凭据及开/调/平/恢复全流程', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ views: homeViews('nonempty', Date.now()) }));
  const screenshotDir = process.env.OKX_KORU_SCREENSHOT_DIR;
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  for (const size of [viewport, mobile]) {
    const stub = createStubBackend(Date.now());
    const page = await openPage(t, browser, site, size);
    const consoleErrors = [];
    const failedResponses = [];
    let expectIntentional409 = false;
    page.on('console', msg => {
      if (msg.type() === 'error') {
        if (expectIntentional409 && /status of 409/.test(msg.text())) return;
        consoleErrors.push(msg.text());
      }
    });
    page.on('response', res => {
      if (res.status() >= 400) {
        if (expectIntentional409 && res.status() === 409 && /\/exdiv-arb\/okx-koru\/handoff$/.test(new URL(res.url()).pathname)) {
          return;
        }
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    const recordedWrites = [];
    const previewCloseBodies = [];
    const rejectedRequestIds = new Set();
    let holdNextOpen = false;
    let releaseHeldOpen = null;
    let failNextHandoff409 = false;

    await page.route('**/api/shell', route => json(route, {
      generation: 1,
      retired: false,
      transport: 'simulated',
      modules: { exdivArb: true, crossExKoru: true },
      monitor: {},
    }));
    await page.route(/\/api\/update$/, route => json(route, {
      current: { version: 'v0.354.0', commit: 'deadbee', packaged: false },
      latest: null,
      checkedAt: Date.now(),
      checking: false,
      error: null,
      retryAt: null,
      manualAt: 0,
      available: false,
      enabled: false,
      pending: null,
      job: null,
    }));
    await page.route(/\/api\/read-token$/, route => json(route, { tokens: [], max: 8, error: null }));
    await page.route(/\/api\/host$/, route => json(route, {
      generatedAt: Date.now(),
      cpu: { usagePercent: 12.5, cores: 4, loadAverage: [0.3, 0.2, 0.1] },
      memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 5 * 1024 ** 3, usedBytes: 3 * 1024 ** 3, usedPercent: 37.5, swap: null },
      disks: [],
      uptimeSeconds: 3600,
      process: { rssBytes: 128 * 1024 ** 2, heapUsedBytes: 64 * 1024 ** 2, uptimeSeconds: 3600, loopDelayMs: { mean: 1, p99: 4, max: 8 } },
    }));
    await page.route(/\/api\/trade-requests\/v1\/status(?:\?|$)/, route => {
      const url = new URL(route.request().url());
      const reqId = url.searchParams.get('requestId') ?? '';
      if (rejectedRequestIds.has(reqId)) {
        return json(route, {
          version: 1,
          domain: url.searchParams.get('domain') ?? 'exdiv-arb',
          operation: url.searchParams.get('operation') ?? 'okx-handoff',
          requestId: reqId,
          state: 'rejected',
          code: 'precondition_failed',
        });
      }
      return json(route, {
        version: 1,
        domain: url.searchParams.get('domain') ?? 'exdiv-arb',
        operation: url.searchParams.get('operation') ?? 'okx-open',
        requestId: reqId,
        state: 'unknown',
      });
    });
    await page.route(/\/api\/exdiv-arb\/state$/, route => json(route, makeLegacyExDivState(Date.now())));
    await page.route(/\/api\/exdiv-arb\/okx-koru\/state$/, route => json(route, stub.stateView()));
    await page.route(/\/api\/exdiv-arb\/okx-koru\/refresh$/, route => json(route, stub.stateView()));
    await page.route(/\/api\/exdiv-arb\/okx-koru\/account\/dedicated$/, route => {
      recordedWrites.push({ op: 'dedicated', body: route.request().postDataJSON() });
      return json(route, stub.saveDedicated());
    });
    await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/open$/, route => {
      const s = stub.stateView();
      return json(route, {
        previewId: 'prev-open-1',
        expiresAt: s.now + 30_000,
        configRevision: s.config.revision,
        positionRevision: s.position.revision,
        accountSource: 'dedicated',
        uidMasked: '8800…2233',
        posMode: 'one-way',
        totalNotionalUsd: 16_000,
        ewyTargetNotionalUsd: 12_000,
        koruTargetNotionalUsd: 4_000,
        ewyTotalQty: '120',
        koruEstTotalQty: '80',
        sliceEwyNotionalUsd: 6_000,
        plannedSlices: 2,
        ewyMakerBidPx: '100.00',
        ewyIndexPx: '100.00',
        koruIndexPx: '50.000',
        koruEstIocLimitPx: '49.625',
        slippageBp: 35,
        maxChaseTicks: 5,
        maxRepostsPerSlice: 8,
        sliceIntervalSec: 2,
        estRoundTripFeeUsd: 8.8,
        roundTripFeeKoruBp: 22,
        koruEntryBasisBp: 40,
        dailyNetFundingKoruBp: 12,
        estRequiredMarginUsd: 3_200,
        availUsdt: '150000.00',
        ewyLeverage: '5',
        koruLeverage: '5',
        warnings: [],
      });
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/open$/, async route => {
      const body = route.request().postDataJSON();
      if (holdNextOpen) {
        holdNextOpen = false;
        recordedWrites.push({ op: 'open-held', body });
        stub.startRunningOpen(body.requestId);
        await new Promise(resolve => { releaseHeldOpen = resolve; });
        return json(route, stub.finishStoppedOpen(body.requestId));
      }
      recordedWrites.push({ op: 'open', body });
      return json(route, stub.executeOpen(body.requestId));
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/stop$/, route => {
      const body = route.request().postDataJSON();
      recordedWrites.push({ op: 'stop', body });
      return json(route, stub.requestStop(body.jobId));
    });
    await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/rebalance$/, route => {
      const s = stub.stateView();
      return json(route, {
        previewId: 'prev-reb-1',
        expiresAt: s.now + 30_000,
        configRevision: s.config.revision,
        positionRevision: s.position.revision,
        nyDate: '2026-12-24',
        direction: 'add_long_ewy',
        ewyIndexPx: '100.00',
        koruIndexPx: '55.000',
        targetEwyIndexNotionalUsd: 13_200,
        currentEwyIndexNotionalUsd: 12_000,
        deltaEwyUsd: 1_200,
        deltaEwyQty: '12',
        plannedSlices: 1,
        limitPx: '100.35',
        slippageBp: 35,
        cappedByGuard: false,
        guardNotes: [],
        warnings: [],
      });
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/rebalance$/, route => {
      const body = route.request().postDataJSON();
      recordedWrites.push({ op: 'rebalance', body });
      return json(route, stub.executeRebalance(body.requestId));
    });
    await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/close$/, route => {
      previewCloseBodies.push(route.request().postDataJSON());
      const s = stub.stateView();
      return json(route, {
        previewId: 'prev-close-1',
        expiresAt: s.now + 30_000,
        configRevision: s.config.revision,
        positionRevision: s.position.revision,
        accountSource: 'dedicated',
        uidMasked: '8800…2233',
        posMode: 'one-way',
        closeRatio: 1,
        ewyCloseQty: '132',
        koruEstCloseQty: '80',
        fullClose: true,
        sliceEwyNotionalUsd: 6_000,
        plannedSlices: 2,
        ewyMakerAskPx: '100.02',
        koruEstIocBuyPx: '49.994',
        slippageBp: 35,
        maxChaseTicks: 5,
        maxRepostsPerSlice: 8,
        sliceIntervalSec: 2,
        warnings: [],
      });
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/close$/, route => {
      const body = route.request().postDataJSON();
      recordedWrites.push({ op: 'close', body });
      return json(route, stub.executeClose(body.requestId));
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/reconcile$/, route => {
      const body = route.request().postDataJSON();
      recordedWrites.push({ op: 'reconcile', body });
      return json(route, stub.executeReconcile(body.requestId));
    });
    await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/repair$/, route => {
      const s = stub.stateView();
      return json(route, {
        previewId: 'prev-rep-1',
        expiresAt: s.now + 30_000,
        positionRevision: s.position.revision,
        mode: 'hedge_fill',
        instId: OKX_KORU_INST_ID,
        side: 'sell',
        reduceOnly: false,
        qty: '40',
        limitPx: '49.625',
        ewyIndexPx: '100.00',
        koruIndexPx: '50.000',
        remoteEwyLong: '60',
        remoteKoruShort: '0',
        residualDescription: '补齐 40 张 KORU 空仓以匹配 60 股 EWY 多仓',
        slippageBp: 35,
        warnings: [],
      });
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/repair$/, route => {
      const body = route.request().postDataJSON();
      recordedWrites.push({ op: 'repair', body });
      return json(route, stub.executeRepair(body.requestId));
    });
    await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/handoff$/, route => {
      const body = route.request().postDataJSON();
      if (failNextHandoff409) {
        failNextHandoff409 = false;
        rejectedRequestIds.add(body.requestId);
        recordedWrites.push({ op: 'handoff-409', body });
        return json(route, {
          code: 'handoff_open_orders',
          message: 'L233 第 1 次独立核查发现远端仍有活动挂单',
        }, 409);
      }
      recordedWrites.push({ op: 'handoff', body });
      return json(route, stub.executeHandoff(body.requestId, body.mode));
    });

    const assertNoOverflow = async (stage) => {
      const { overflow, inlineStyles } = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        // Playwright fullPage 截图为隐藏光标会临时设空 style="" 留在 <input> 上，仅校验非空内联样式。
        inlineStyles: [...document.querySelectorAll('[style]')]
          .filter(el => (el.getAttribute('style') ?? '').trim().length > 0)
          .map(el => `${el.tagName.toLowerCase()}.${el.className || ''}[style=${el.getAttribute('style')}]`),
      }));
      assert.equal(overflow, false, `${size.width}px 在「${stage}」不得出现横向溢出`);
      assert.equal(inlineStyles.length, 0, `${size.width}px 在「${stage}」不得存在任何内联 [style] 属性: ${inlineStyles.slice(0, 5).join('; ')}`);
    };

    // 1. 进入 #/exdiv-arb/okx-koru，确认隐藏 CrossDesk 且 9 大核心区块全部就位
    await page.goto(site.origin + '/#/exdiv-arb/okx-koru');
    await page.getByTestId('okx-koru-tab').waitFor();
    assert.equal(await page.locator('.exdiv-cross').count(), 0, '切入 okx-koru 页签时必须隐藏 CrossDesk');
    for (const tid of [
      'okx-account-panel',
      'okx-dedicated-form',
      'okx-market-panel',
      'okx-open-panel',
      'okx-close-panel',
      'okx-rebalance-panel',
      'okx-repair-panel',
      'okx-jobs-table',
    ]) {
      await page.getByTestId(tid).waitFor();
    }
    await page.getByTestId('okx-market-panel').getByText('22.0 bp（KORU 1×）').waitFor();
    await assertNoOverflow('初始页签');

    // 2. 专户凭据保存后立即清零，且切离页签再切回后 secret/passphrase 为空
    const dedForm = page.getByTestId('okx-dedicated-form');
    await dedForm.getByLabel('OKX 专户 API Key').fill('okx-browser-key-001');
    await dedForm.getByLabel('OKX 专户 API Secret').fill('okx-browser-secret-xyz');
    await dedForm.getByLabel('OKX 专户 Passphrase').fill('okx-browser-passphrase');
    await dedForm.getByRole('button', { name: '验证并保存 OKX 专户' }).click();
    await page.getByTestId('okx-account-panel').getByText('全仓账户就绪').waitFor();
    assert.equal(await dedForm.getByLabel('OKX 专户 API Secret').inputValue(), '', '保存后 apiSecret 必须清零');
    assert.equal(await dedForm.getByLabel('OKX 专户 Passphrase').inputValue(), '', '保存后 passphrase 必须清零');

    await dedForm.getByLabel('OKX 专户 API Secret').fill('unsaved-secret-must-clear');
    await dedForm.getByLabel('OKX 专户 Passphrase').fill('unsaved-pass-must-clear');
    await hash(page, '#/exdiv-arb');
    await page.locator('.exdiv-cross').waitFor();
    await hash(page, '#/exdiv-arb/okx-koru');
    await page.getByTestId('okx-dedicated-form').waitFor();
    assert.equal(await page.getByTestId('okx-dedicated-form').getByLabel('OKX 专户 API Secret').inputValue(), '', '切换页签返回后 apiSecret 须清零');
    assert.equal(await page.getByTestId('okx-dedicated-form').getByLabel('OKX 专户 Passphrase').inputValue(), '', '切换页签返回后 passphrase 须清零');

    // 3. 预演并确认分批开仓 -> 查看持仓与订单审计明细
    await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
    await page.getByTestId('okx-open-preview').waitFor();
    await page.getByTestId('okx-open-preview').getByRole('button', { name: '确认提交开仓' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认实盘开仓' }).click();

    await page.getByTestId('okx-close-panel').getByText('120 股').waitFor();
    await page.getByTestId('okx-close-panel').getByText('80 张').waitFor();
    await page.getByTestId('okx-jobs-table').getByText('ek111223344556677mo000100').waitFor();
    await assertNoOverflow('开仓完成含审计表');

    // 保存桌面与移动端验收截图（包含完整行情、持仓、调仓建议与任务审计表）
    if (screenshotDir) {
      const fileName = size.width >= 1000 ? 'okx-koru-desktop-1280.png' : 'okx-koru-mobile-390.png';
      await page.screenshot({ path: join(screenshotDir, fileName), fullPage: true });
    }

    // 4. 预演并确认收盘单腿调仓
    await page.getByTestId('okx-rebalance-panel').getByRole('button', { name: '预演调仓' }).click();
    await page.getByTestId('okx-rebalance-preview').waitFor();
    await page.getByTestId('okx-rebalance-preview').getByRole('button', { name: '确认执行调仓' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认执行调仓' }).click();
    await page.getByTestId('okx-close-panel').getByText('132 股').waitFor();

    // 5. F-P1-3：先切换平仓模式为 ratio，再点击「一键全平（预演）」必须成功弹出全平预览（不得静默丢弃），并确认完成全平
    const closePanel = page.getByTestId('okx-close-panel');
    await closePanel.getByLabel('退出方式').selectOption('ratio');
    await closePanel.getByLabel('平仓比例（%，0.01–100）').waitFor();
    await closePanel.getByRole('button', { name: '一键全平（预演）' }).click();
    await page.getByTestId('okx-close-preview').waitFor();
    await page.getByTestId('okx-close-preview').getByText(/一键全平/).waitFor();
    assert.equal(previewCloseBodies.at(-1)?.fullClose, true, `${size.width}px ratio 模式下点「一键全平（预演）」须发出 fullClose=true`);
    await page.getByTestId('okx-close-preview').getByRole('button', { name: '确认只减平仓' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认只减平仓' }).click();
    await closePanel.getByText('空仓', { exact: true }).waitFor();
    await assertNoOverflow('一键全平完成');

    // 5b. F-P1-2：模拟挂起中的分批开仓请求期间，「停止续批」按钮仍可点击并成功发出 okx-stop
    holdNextOpen = true;
    await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
    await page.getByTestId('okx-open-preview').waitFor();
    await page.getByTestId('okx-open-preview').getByRole('button', { name: '确认提交开仓' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认实盘开仓' }).click();

    const activeJobBox = page.getByTestId('okx-active-job');
    await activeJobBox.waitFor({ timeout: 10_000 });
    const stopBtn = activeJobBox.getByRole('button', { name: /停止续批/ });
    assert.equal(await stopBtn.isDisabled(), false, `${size.width}px 挂起开仓请求期间「停止续批」按钮不得被共享 busy 锁禁用`);
    await stopBtn.click();
    await page.getByText(/已发送停止续批指令/).waitFor();
    assert.ok(
      recordedWrites.some(w => w.op === 'stop' && w.body?.jobId === 'job-open-running'),
      `${size.width}px 必须成功发出 okx-stop 请求`,
    );
    releaseHeldOpen?.();
    await activeJobBox.waitFor({ state: 'detached' });
    await assertNoOverflow('挂起开仓期间停止续批完成');

    // 6. 故障恢复场景（模拟 attention）：原号核单 -> 残腿限价补齐 -> F-P1-1（409 拒绝后 status=rejected 不自锁，立即重试 L233 交接成功）
    stub.enterAttention();
    await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
    const repairPanel = page.getByTestId('okx-repair-panel');
    await repairPanel.getByText('需要核查修复').waitFor();

    await repairPanel.getByRole('button', { name: '原号核单（Reconcile）' }).click();
    await page.getByTestId('okx-reconcile-result').getByText('建议限价补齐（hedge_fill）').waitFor();

    await repairPanel.getByRole('button', { name: '预演限价补齐（hedge_fill）' }).click();
    await page.getByTestId('okx-repair-preview').waitFor();
    await page.getByTestId('okx-repair-preview').getByRole('button', { name: '确认执行残腿修复' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交修复单' }).click();
    await page.getByTestId('okx-close-panel').getByText('40 张').waitFor();

    // F-P1-1 + L233 人工交接交互：首次提交返回 409 handoff_open_orders 且 status=rejected -> 清晰展示错误指引且可换新号立即重试成功
    await repairPanel.getByRole('checkbox').check();
    failNextHandoff409 = true;
    expectIntentional409 = true;
    await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
    await page.getByText(/人工交接被拒绝（L233）/).waitFor();
    expectIntentional409 = false;
    await assertNoOverflow('409 拒绝指引展示');

    // 立即重新提交（不被 sessionStorage 未决请求自锁），换新 requestId 成功完成交接
    await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
    await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
    await page.getByText('L233 双读验证通过，人工交接完成').waitFor();
    const rejectedHo = recordedWrites.find(w => w.op === 'handoff-409');
    const succeededHo = recordedWrites.find(w => w.op === 'handoff');
    assert.ok(rejectedHo && succeededHo, `${size.width}px 须完整记录 409 拒绝与重试成功两次 handoff`);
    assert.notEqual(
      rejectedHo.body?.requestId,
      succeededHo.body?.requestId,
      `${size.width}px 409 拒绝经 status=rejected 释放后，立即重试必须使用全新 requestId`,
    );
    await assertNoOverflow('故障恢复完成');

    assert.deepEqual(failedResponses, [], `${size.width}px 不得出现意外 HTTP 4xx/5xx`);
    assert.deepEqual(consoleErrors, [], `${size.width}px 不得出现 console.error`);
    const ops = recordedWrites.map(w => w.op);
    for (const expectedOp of ['dedicated', 'open', 'open-held', 'stop', 'rebalance', 'close', 'reconcile', 'repair', 'handoff-409', 'handoff']) {
      assert.ok(ops.includes(expectedOp), `${size.width}px 缺少演练动作 ${expectedOp}`);
    }
  }
});
