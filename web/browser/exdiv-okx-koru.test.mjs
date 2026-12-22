// OKX 原生 3× EWY Maker + 1× KORU Taker 页签（#/exdiv-arb/okx-koru）无头 Chrome 双视口验收测试（全离线）。
// 覆盖 1280×800 桌面端与 390×844 移动端：
// - 零 console.error、零 pageerror、零 CSP 违规、零意外 4xx/5xx、零非空内联 [style]、零横向溢出（scrollWidth <= clientWidth）；
// - 宽表（.exdiv-okx-pool-table / .exdiv-okx-alloc-table / .exdiv-okx-audit-table）在 .exdiv-table-wrap 内独立横向滚动；
// - 一期单账户向后兼容全流程回归（!state.pool 回退模式）；
// - 二期多账户甜点档池完整验收：3 账户（专户 A + 专户 B + native）凭据池管理与密钥清零、409 duplicate_uid、
//   行内硬帽编辑/启停/移除阻塞与空仓移除、故障隔离策略切换、单令牌轮转高亮与挂起急停（F-P1-2）、
//   池级开仓 40× 硬帽分摊预演与满帽跳过、IM/MM/有效杠杆总览、委托审计按账户筛选、
//   收盘调仓 950 股跨档硬顶拦截与显式确认（confirmCrossTier950: true）、
//   单号 attention 故障暂停与定向恢复（reconcile/repair/409 handoff 重试）、单号只减与全池一键全平；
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

function makeSpec(instId, now) {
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
}

function makeMarketView(now, config, koruIndexPx, rebalanceAdvice) {
  return {
    ewy: {
      instId: OKX_EWY_INST_ID,
      uly: OKX_EWY_ULY,
      spec: makeSpec(OKX_EWY_INST_ID, now),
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
      spec: makeSpec(OKX_KORU_INST_ID, now),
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
  };
}

async function installCommonShellRoutes(page, rejectedRequestIds) {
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
}

function createLayoutAsserter(page, size) {
  return async (stage, { expectWideTables = [], checkMobileControls = false } = {}) => {
    const report = await page.evaluate(({ expected, isMobile, checkControls }) => {
      const docEl = document.documentElement;
      const overflow = docEl.scrollWidth > docEl.clientWidth;
      // Playwright fullPage 截图为隐藏光标会临时设空 style="" 留在 <input> 上，仅校验非空内联样式。
      const inlineStyles = [...document.querySelectorAll('[style]')]
        .filter(el => (el.getAttribute('style') ?? '').trim().length > 0)
        .map(el => `${el.tagName.toLowerCase()}.${el.className || ''}[style=${el.getAttribute('style')}]`);

      const wideTableIssues = [];
      const wideSelectors = ['.exdiv-okx-pool-table', '.exdiv-okx-alloc-table', '.exdiv-okx-audit-table'];
      for (const sel of wideSelectors) {
        const tables = [...document.querySelectorAll(sel)];
        if (expected.includes(sel) && tables.length === 0) {
          wideTableIssues.push(`预期宽表 ${sel} 未渲染`);
          continue;
        }
        for (const table of tables) {
          const wrap = table.closest('.exdiv-table-wrap');
          if (!wrap) {
            wideTableIssues.push(`${sel} 缺少 .exdiv-table-wrap 滚动容器`);
            continue;
          }
          const wrapStyle = getComputedStyle(wrap);
          if (wrapStyle.overflowX !== 'auto' && wrapStyle.overflowX !== 'scroll') {
            wideTableIssues.push(`${sel} 容器 overflow-x=${wrapStyle.overflowX}，应为 auto/scroll`);
          }
          const wrapRect = wrap.getBoundingClientRect();
          if (wrapRect.right > docEl.clientWidth + 1.5) {
            wideTableIssues.push(`${sel} 容器右边界 ${wrapRect.right.toFixed(1)} 超出视口 ${docEl.clientWidth}`);
          }
          if (isMobile && wrapRect.width > 0) {
            if (wrap.scrollWidth <= wrap.clientWidth) {
              wideTableIssues.push(`390px 下 ${sel} 容器 scrollWidth(${wrap.scrollWidth}) <= clientWidth(${wrap.clientWidth})`);
            } else {
              const prevLeft = wrap.scrollLeft;
              wrap.scrollLeft = 120;
              const movedLeft = wrap.scrollLeft;
              wrap.scrollLeft = prevLeft;
              if (movedLeft <= 0) {
                wideTableIssues.push(`390px 下 ${sel} 容器无法在 .exdiv-table-wrap 内独立横向滚动`);
              }
            }
          }
        }
      }

      const mobileControlIssues = [];
      if (isMobile && checkControls) {
        const inputs = [...document.querySelectorAll(
          '.exdiv-okx-tab .exdiv-field input:not([type="checkbox"]), .exdiv-okx-tab .exdiv-field select, .exdiv-okx-inline-edit input:not([type="checkbox"]), .exdiv-okx-inline-edit select',
        )];
        for (const el of inputs) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          const fs = Number.parseFloat(getComputedStyle(el).fontSize);
          if (!Number.isFinite(fs) || fs < 16) {
            mobileControlIssues.push(`表单控件 ${el.tagName.toLowerCase()} font-size=${fs}px < 16px`);
          }
          if (rect.right > docEl.clientWidth + 1.5) {
            mobileControlIssues.push(`表单控件 ${el.tagName.toLowerCase()} 超出 390px 视口右边界 (${rect.right.toFixed(1)})`);
          }
        }
        const buttons = [...document.querySelectorAll('.exdiv-okx-tab button')]
          .filter(btn => !btn.closest('.exdiv-table-wrap'));
        for (const btn of buttons) {
          const rect = btn.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.right > docEl.clientWidth + 1.5) {
            mobileControlIssues.push(`按钮「${(btn.textContent ?? '').trim().slice(0, 20)}」超出 390px 右边界 (${rect.right.toFixed(1)})`);
          }
          if (rect.height < 24) {
            mobileControlIssues.push(`按钮「${(btn.textContent ?? '').trim().slice(0, 20)}」点击高度过小 (${rect.height.toFixed(1)}px)`);
          }
        }
        // FE-P2-4：390px 移动端下 .exdiv-okx-scope-bar .exdiv-field 不得被 flex-basis:200px 竖向撑高至 ~200px
        const scopeFields = [...document.querySelectorAll('.exdiv-okx-scope-bar .exdiv-field')];
        for (const field of scopeFields) {
          const rect = field.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (rect.height > 120) {
            mobileControlIssues.push(`.exdiv-okx-scope-bar .exdiv-field 竖向高度被撑高 (${rect.height.toFixed(1)}px > 120px)`);
          }
        }
      }

      return { overflow, inlineStyles, wideTableIssues, mobileControlIssues };
    }, { expected: expectWideTables, isMobile: size.width <= 640, checkControls: checkMobileControls });

    assert.equal(report.overflow, false, `${size.width}px 在「${stage}」不得出现横向溢出`);
    assert.equal(
      report.inlineStyles.length,
      0,
      `${size.width}px 在「${stage}」不得存在任何非空内联 [style] 属性: ${report.inlineStyles.slice(0, 5).join('; ')}`,
    );
    assert.deepEqual(report.wideTableIssues, [], `${size.width}px 在「${stage}」宽表容器独立滚动校验失败`);
    assert.deepEqual(report.mobileControlIssues, [], `${size.width}px 在「${stage}」移动端表单字号与按钮可达性校验失败`);
  };
}

function createLegacyStubBackend(initialNow) {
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
      market: makeMarketView(now, config, koruIndexPx, rebalanceAdvice),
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

function round2(n) {
  return Math.round(n * 100) / 100;
}

function fmtNum(n) {
  const r = Math.round(n * 100) / 100;
  return Number.isInteger(r) ? String(r) : r.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function createPoolStubBackend(initialNow) {
  let now = initialNow;
  let config = { ...defaultOkxKoruConfig(now), revision: 1 };
  let poolRevision = 1;
  let aggregatePositionRevision = 1;
  let realizedPnlUsd = 0;
  let feesUsd = 0;
  let accounts = [];
  let activeJob = null;
  let recentJobs = [];
  let koruIndexPx = '50.000';
  let previewSeq = 1;
  const closePreviewScopes = new Map();
  const repairPreviewTargets = new Map();
  let rebalanceState = {
    lastAutoNyDate: null,
    lastRunAt: null,
    lastOutcome: null,
    lastMessage: null,
    lastJobId: null,
  };
  let tokenOverride = null;

  const findAccount = (id) => accounts.find(a => a.accountId === id) ?? null;

  const toRow = (acc) => {
    const effectiveMaxEwyShares = acc.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount;
    const effectiveMaxKoruShares = acc.maxKoruSharesOverride ?? config.defaultMaxKoruSharesPerAccount;
    const ewyNum = Number(acc.ewyQty);
    const koruNum = Number(acc.koruQty);
    const ewyRemaining = Math.max(0, round2(effectiveMaxEwyShares - ewyNum));
    const koruRemaining = Math.max(0, round2(effectiveMaxKoruShares - koruNum));
    const ewyTierStatus = ewyNum > 950
      ? 'crossed_20x'
      : ewyNum > effectiveMaxEwyShares
        ? 'buffer_zone'
        : 'sweet_40x';
    let status;
    if (acc.positionStatus === 'attention') status = 'attention';
    else if (acc.holdingToken) status = 'active_token';
    else if (!acc.enabled) status = 'disabled';
    else if (ewyNum >= effectiveMaxEwyShares) status = 'capped';
    else status = 'healthy';

    const canRemove = acc.positionStatus === 'flat'
      && ewyNum === 0
      && koruNum === 0
      && !acc.hasUncertainOrder
      && !acc.holdingToken;
    let removeBlockedReason = null;
    if (!canRemove) {
      if (acc.positionStatus === 'attention' || acc.hasUncertainOrder) {
        removeBlockedReason = '账户处于待人工核对状态，禁止移除';
      } else if (acc.holdingToken) {
        removeBlockedReason = '账户正在持令牌执行，禁止移除';
      } else {
        removeBlockedReason = '存在活跃持仓，禁止移除';
      }
    }

    return {
      accountId: acc.accountId,
      label: acc.label,
      kind: acc.kind,
      enabled: acc.enabled,
      status,
      holdingToken: acc.holdingToken,
      uidMasked: acc.uidMasked,
      apiKeyMasked: acc.apiKeyMasked,
      sharedMainUidGroup: acc.sharedMainUidGroup,
      accountMode: 'cross',
      posMode: acc.posMode,
      savedAt: acc.savedAt,
      maxEwySharesOverride: acc.maxEwySharesOverride,
      maxKoruSharesOverride: acc.maxKoruSharesOverride,
      effectiveMaxEwyShares,
      effectiveMaxKoruShares,
      ewyInflightQty: acc.ewyInflightQty,
      ewyRemainingCapShares: fmtNum(ewyRemaining),
      ewyTierStatus,
      koruRemainingCapShares: fmtNum(koruRemaining),
      positionRevision: acc.positionRevision,
      positionStatus: acc.positionStatus,
      ewyQty: acc.ewyQty,
      ewyAvgPx: acc.ewyAvgPx,
      koruQty: acc.koruQty,
      koruAvgPx: acc.koruAvgPx,
      driftPct: acc.driftPct,
      deltaEwyShares: acc.deltaEwyShares,
      equityUsd: acc.equityUsd,
      availUsdt: acc.availUsdt,
      imUsd: acc.imUsd,
      mmUsd: acc.mmUsd,
      marginBufferPct: acc.marginBufferPct,
      mgnRatio: acc.mgnRatio,
      ewyLeverage: acc.ewyLeverage,
      koruLeverage: acc.koruLeverage,
      l205BusySymbols: [],
      hasUncertainOrder: acc.hasUncertainOrder,
      attentionReason: acc.attentionReason,
      error: null,
      canEdit: acc.canEdit ?? !acc.accountId.startsWith('orphan-'),
      editBlockedReason: acc.editBlockedReason ?? null,
      canRemove,
      removeBlockedReason,
    };
  };

  const poolView = () => {
    const rows = accounts.map(toRow);
    const totalEwyNum = rows.reduce((sum, r) => sum + Number(r.ewyQty), 0);
    const totalKoruNum = rows.reduce((sum, r) => sum + Number(r.koruQty), 0);
    const totalEwyNotionalUsd = round2(totalEwyNum * 100);
    const totalKoruNotionalUsd = round2(totalKoruNum * Number(koruIndexPx));
    const totalNotionalUsd = round2(totalEwyNotionalUsd + totalKoruNotionalUsd);
    const enabledRows = rows.filter(r => r.enabled);
    const totalEwyCapShares = enabledRows.reduce((sum, r) => sum + r.effectiveMaxEwyShares, 0);
    const remainingEwyCapShares = round2(enabledRows.reduce((sum, r) => sum + Number(r.ewyRemainingCapShares), 0));
    const totalKoruCapShares = enabledRows.reduce((sum, r) => sum + r.effectiveMaxKoruShares, 0);
    const remainingKoruCapShares = round2(enabledRows.reduce((sum, r) => sum + Number(r.koruRemainingCapShares), 0));
    const totalEquityUsd = rows.length > 0 ? round2(rows.reduce((s, r) => s + Number(r.equityUsd ?? 0), 0)) : null;
    const totalAvailUsdt = rows.length > 0 ? round2(rows.reduce((s, r) => s + Number(r.availUsdt ?? 0), 0)) : null;
    const totalImUsd = rows.length > 0 ? round2(rows.reduce((s, r) => s + Number(r.imUsd ?? 0), 0)) : null;
    const totalMmUsd = rows.length > 0 ? round2(rows.reduce((s, r) => s + Number(r.mmUsd ?? 0), 0)) : null;
    const effectiveLeverage = totalEquityUsd && totalEquityUsd > 0 ? round2(totalNotionalUsd / totalEquityUsd) : null;
    const buffers = rows.map(r => r.marginBufferPct).filter(v => typeof v === 'number');
    const minMarginBufferPct = buffers.length > 0 ? Math.min(...buffers) : null;
    const attentionAccountCount = rows.filter(r => r.status === 'attention').length;
    const readyAccountCount = rows.filter(r => r.status === 'healthy' || r.status === 'active_token').length;
    const cappedAccountCount = rows.filter(r => r.status === 'capped').length;
    const hasSharedMainUid = rows.some(r => Boolean(r.sharedMainUidGroup));
    const pausedByFault = config.poolFaultPolicy === 'pause_all' && attentionAccountCount > 0;

    const token = tokenOverride
      ? { ...tokenOverride, pausedByFault, pauseReason: pausedByFault ? '故障暂停全池' : null }
      : {
          holderAccountId: null,
          holderLabel: null,
          holderUidMasked: null,
          jobId: null,
          action: null,
          rotationOrder: enabledRows.map(r => r.accountId),
          currentStepIndex: 0,
          totalPlannedSteps: 0,
          cooldownUntilMs: null,
          pausedByFault,
          pauseReason: pausedByFault
            ? '子户-B 进入待人工核对（attention），按「任一号异常暂停全池」策略已冻结新开仓与续批'
            : null,
        };

    const nativeInPool = accounts.some(a => a.kind === 'native');
    return {
      faultPolicy: config.poolFaultPolicy,
      summary: {
        poolRevision,
        totalAccountCount: rows.length,
        enabledAccountCount: enabledRows.length,
        readyAccountCount,
        cappedAccountCount,
        attentionAccountCount,
        totalEwyQty: fmtNum(totalEwyNum),
        totalKoruQty: fmtNum(totalKoruNum),
        totalEwyNotionalUsd,
        totalKoruNotionalUsd,
        totalNotionalUsd,
        totalEwyCapShares,
        remainingEwyCapShares,
        totalKoruCapShares,
        remainingKoruCapShares,
        totalEquityUsd,
        totalAvailUsdt,
        totalImUsd,
        totalMmUsd,
        effectiveLeverage,
        minMarginBufferPct,
        poolDriftPct: totalEwyNum > 0 ? 3.2 : null,
        realizedPnlUsd,
        feesUsd,
        hasSharedMainUid,
      },
      token,
      accounts: rows,
      platformSources: {
        native: {
          available: true,
          configured: true,
          crossOnlyOk: true,
          uidMasked: '9900…6677',
          apiKeyMasked: 'okx-…nat1',
          accountMode: 'cross',
          savedAt: new Date(initialNow).toISOString(),
          error: null,
          alreadyInPool: nativeInPool,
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
          alreadyInPool: false,
        },
      },
    };
  };

  const accountView = () => {
    const primary = accounts[0] ?? null;
    return {
      activeSource: primary?.kind ?? config.accountSource,
      ready: accounts.some(a => a.enabled),
      uidMasked: primary?.uidMasked ?? null,
      apiKeyMasked: primary?.apiKeyMasked ?? null,
      posMode: primary?.posMode ?? null,
      accountMode: primary ? 'cross' : null,
      error: accounts.length > 0 ? null : '账户池尚未配置任何全仓账户',
      readOnlyAssetNote: '资产总账 OKX Key 为只读用途，永不参与本策略下单。',
      sources: {
        dedicated: {
          available: accounts.some(a => a.kind === 'dedicated'),
          configured: accounts.some(a => a.kind === 'dedicated'),
          crossOnlyOk: accounts.some(a => a.kind === 'dedicated'),
          uidMasked: accounts.find(a => a.kind === 'dedicated')?.uidMasked ?? null,
          apiKeyMasked: accounts.find(a => a.kind === 'dedicated')?.apiKeyMasked ?? null,
          accountMode: accounts.some(a => a.kind === 'dedicated') ? 'cross' : null,
          savedAt: accounts.find(a => a.kind === 'dedicated')?.savedAt ?? null,
          error: null,
        },
        native: {
          available: true,
          configured: true,
          crossOnlyOk: true,
          uidMasked: '9900…6677',
          apiKeyMasked: 'okx-…nat1',
          accountMode: 'cross',
          savedAt: new Date(initialNow).toISOString(),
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
      balance: primary
        ? {
            equityUsd: primary.equityUsd,
            availUsdt: primary.availUsdt,
            imUsd: primary.imUsd,
            mmUsd: primary.mmUsd,
            mgnRatio: primary.mgnRatio,
            marginBufferPct: primary.marginBufferPct,
            ewyLeverage: primary.ewyLeverage,
            koruLeverage: primary.koruLeverage,
            fetchedAt: now,
          }
        : null,
    };
  };

  const aggregatePosition = () => {
    const totalEwy = round2(accounts.reduce((s, a) => s + Number(a.ewyQty), 0));
    const totalKoru = round2(accounts.reduce((s, a) => s + Number(a.koruQty), 0));
    const anyAttention = accounts.some(a => a.positionStatus === 'attention');
    const anyOpen = accounts.some(a => a.positionStatus === 'open');
    const status = anyAttention ? 'attention' : anyOpen ? 'open' : 'flat';
    return {
      status,
      revision: aggregatePositionRevision,
      bindingUid: accounts[0]?.uidMasked ?? null,
      accountSource: accounts[0]?.kind ?? 'dedicated',
      posMode: accounts[0]?.posMode ?? 'one-way',
      ewyQty: fmtNum(totalEwy),
      ewyAvgPx: totalEwy > 0 ? '100.00' : null,
      koruQty: fmtNum(totalKoru),
      koruAvgPx: totalKoru > 0 ? '49.800' : null,
      initialEwyNotionalUsd: totalEwy > 0 ? 183_500 : 0,
      realizedPnlUsd,
      feesUsd,
      attentionReason: accounts.find(a => a.attentionReason)?.attentionReason ?? null,
      openedAt: totalEwy > 0 ? initialNow : null,
      closedAt: totalEwy === 0 && realizedPnlUsd > 0 ? now : null,
      updatedAt: now,
    };
  };

  const rebalanceAdvice = () => {
    const totalEwy = accounts.reduce((s, a) => s + Number(a.ewyQty), 0);
    if (totalEwy <= 0) {
      return {
        action: 'no_position',
        targetEwyIndexNotionalUsd: null,
        currentEwyIndexNotionalUsd: null,
        deltaEwyUsd: null,
        deltaEwyShares: null,
        driftPct: null,
        reason: '暂无归属持仓',
      };
    }
    const accA = findAccount('acc-a');
    if (accA && Number(accA.ewyQty) === 935) {
      return {
        action: 'add_long_ewy',
        targetEwyIndexNotionalUsd: 186_500,
        currentEwyIndexNotionalUsd: 183_500,
        deltaEwyUsd: 3_000,
        deltaEwyShares: '30',
        driftPct: 3.2,
        reason: 'KORU 指数上涨，建议收盘前为主户-A 加多 EWY 30 股（将触碰 950 股 40× 红线）',
      };
    }
    return {
      action: 'hold',
      targetEwyIndexNotionalUsd: round2(totalEwy * 100),
      currentEwyIndexNotionalUsd: round2(totalEwy * 100),
      deltaEwyUsd: 0,
      deltaEwyShares: '0',
      driftPct: 0,
      reason: '敞口已平衡',
    };
  };

  const stateView = () => {
    now = Date.now();
    return {
      now,
      degradedReason: null,
      ledgerBlocked: false,
      ledgerBlockReason: null,
      config,
      account: accountView(),
      pool: poolView(),
      market: makeMarketView(now, config, koruIndexPx, rebalanceAdvice()),
      position: aggregatePosition(),
      activeJob,
      recentJobs,
      rebalanceState,
      l205BusySymbols: [],
    };
  };

  return {
    stateView,
    addAccount(body) {
      now = Date.now();
      if (body.kind === 'dedicated') {
        if (body.apiKey === 'okx-key-dup-uid') {
          return { duplicate: true };
        }
        if (body.apiKey === 'okx-key-pool-full') {
          return { poolFull: true };
        }
        if (accounts.some(a => a.label === body.label)) {
          return { duplicateLabel: true };
        }
        const isFirstDedicated = !findAccount('acc-a');
        const id = isFirstDedicated ? 'acc-a' : 'acc-b';
        const acc = {
          accountId: id,
          label: body.label,
          kind: 'dedicated',
          uidMasked: isFirstDedicated ? '8800…2233' : '8800…4455',
          apiKeyMasked: isFirstDedicated ? 'okx-…a001' : 'okx-…b002',
          sharedMainUidGroup: isFirstDedicated ? null : 'M-8800',
          enabled: body.enabled ?? true,
          posMode: isFirstDedicated ? 'one-way' : 'hedge',
          maxEwySharesOverride: body.maxEwySharesOverride ?? null,
          maxKoruSharesOverride: body.maxKoruSharesOverride ?? null,
          positionStatus: 'flat',
          positionRevision: 1,
          ewyQty: '0',
          ewyAvgPx: null,
          koruQty: '0',
          koruAvgPx: null,
          ewyInflightQty: '0',
          driftPct: null,
          deltaEwyShares: null,
          equityUsd: isFirstDedicated ? '50000.00' : '40000.00',
          availUsdt: isFirstDedicated ? '45000.00' : '36000.00',
          imUsd: '0.00',
          mmUsd: '0.00',
          marginBufferPct: 100,
          mgnRatio: '—',
          ewyLeverage: '40',
          koruLeverage: '20',
          holdingToken: false,
          hasUncertainOrder: false,
          attentionReason: null,
          savedAt: new Date(now).toISOString(),
        };
        accounts.push(acc);
        if (!isFirstDedicated) {
          const accA = findAccount('acc-a');
          if (accA) accA.sharedMainUidGroup = 'M-8800';
        }
        poolRevision += 1;
        return { account: toRow(acc), pool: poolView(), accountView: accountView() };
      }

      const acc = {
        accountId: 'slot-native',
        label: body.label || '复用交易账户',
        kind: 'native',
        uidMasked: '9900…6677',
        apiKeyMasked: 'okx-…nat1',
        sharedMainUidGroup: null,
        enabled: body.enabled ?? true,
        posMode: 'one-way',
        maxEwySharesOverride: body.maxEwySharesOverride ?? null,
        maxKoruSharesOverride: body.maxKoruSharesOverride ?? null,
        positionStatus: 'flat',
        positionRevision: 1,
        ewyQty: '0',
        ewyAvgPx: null,
        koruQty: '0',
        koruAvgPx: null,
        ewyInflightQty: '0',
        driftPct: null,
        deltaEwyShares: null,
        equityUsd: '30000.00',
        availUsdt: '28000.00',
        imUsd: '0.00',
        mmUsd: '0.00',
        marginBufferPct: 100,
        mgnRatio: '—',
        ewyLeverage: '40',
        koruLeverage: '20',
        holdingToken: false,
        hasUncertainOrder: false,
        attentionReason: null,
        savedAt: new Date(now).toISOString(),
      };
      accounts.push(acc);
      poolRevision += 1;
      return { account: toRow(acc), pool: poolView(), accountView: accountView() };
    },
    updateAccount(body) {
      now = Date.now();
      const acc = findAccount(body.accountId);
      assert.ok(acc, `未知账户 ${body.accountId}`);
      if (typeof body.label === 'string') acc.label = body.label;
      if (typeof body.enabled === 'boolean') acc.enabled = body.enabled;
      if ('maxEwySharesOverride' in body) acc.maxEwySharesOverride = body.maxEwySharesOverride;
      if ('maxKoruSharesOverride' in body) acc.maxKoruSharesOverride = body.maxKoruSharesOverride;
      poolRevision += 1;
      return { account: toRow(acc), pool: poolView(), accountView: accountView() };
    },
    rotateCredentials(body) {
      now = Date.now();
      const acc = findAccount(body.accountId);
      assert.ok(acc, `凭据轮换未知账户 ${body.accountId}`);
      if (body.apiKey === 'okx-key-wrong-uid') {
        return { accountChanged: true };
      }
      const tail = String(body.apiKey ?? 'rot1').slice(-4);
      acc.apiKeyMasked = `okx-…${tail}`;
      acc.savedAt = new Date(now).toISOString();
      poolRevision += 1;
      return { account: toRow(acc), pool: poolView(), accountView: accountView() };
    },
    bumpServerRevision() {
      now = Date.now();
      poolRevision += 1;
      aggregatePositionRevision += 1;
      return { poolRevision, aggregatePositionRevision };
    },
    setAccountPatchForTest(accountId, patch) {
      now = Date.now();
      const acc = findAccount(accountId);
      assert.ok(acc, `setAccountPatchForTest 未知账户 ${accountId}`);
      Object.assign(acc, patch);
      acc.positionRevision += 1;
      poolRevision += 1;
      aggregatePositionRevision += 1;
    },
    addOrphanAccount() {
      now = Date.now();
      if (findAccount('orphan-uid-9999')) return;
      accounts.push({
        accountId: 'orphan-uid-9999',
        label: '孤儿残仓-9999',
        kind: 'dedicated',
        uidMasked: '7700…9999',
        apiKeyMasked: null,
        sharedMainUidGroup: null,
        enabled: false,
        posMode: 'one-way',
        maxEwySharesOverride: null,
        maxKoruSharesOverride: null,
        positionStatus: 'attention',
        positionRevision: 1,
        ewyQty: '50',
        ewyAvgPx: '100.00',
        koruQty: '33.33',
        koruAvgPx: '49.800',
        ewyInflightQty: '0',
        driftPct: 0,
        deltaEwyShares: '0',
        equityUsd: null,
        availUsdt: null,
        imUsd: null,
        mmUsd: null,
        marginBufferPct: null,
        mgnRatio: null,
        ewyLeverage: null,
        koruLeverage: null,
        holdingToken: false,
        hasUncertainOrder: true,
        attentionReason: '凭据文件已缺失，检测到未结残仓，仅支持原号核单或人工交接',
        canEdit: false,
        editBlockedReason: '凭据失效的孤儿残仓仅支持核单/人工交接',
        savedAt: null,
      });
      poolRevision += 1;
      aggregatePositionRevision += 1;
    },
    removeAccount(body) {
      now = Date.now();
      accounts = accounts.filter(a => a.accountId !== body.accountId);
      poolRevision += 1;
      return { removedAccountId: body.accountId, pool: poolView(), accountView: accountView() };
    },
    saveConfig(body) {
      now = Date.now();
      config = {
        ...config,
        ...(body.config ?? {}),
        revision: config.revision + 1,
        updatedAt: now,
      };
      return config;
    },
    previewOpen() {
      now = Date.now();
      const pv = poolView();
      if (pv.summary.readyAccountCount === 0 && pv.summary.cappedAccountCount > 0) {
        return { allCapped: true };
      }
      const id = `prev-pool-open-${previewSeq++}`;
      const accA = findAccount('acc-a');
      const accB = findAccount('acc-b');
      const accNative = findAccount('slot-native');
      const alreadyOpened = Boolean(accA && Number(accA.ewyQty) >= 935);

      if (!alreadyOpened) {
        const allocs = [
          {
            accountId: 'acc-a',
            label: accA?.label ?? '主户-A',
            uidMasked: '8800…2233',
            posMode: 'one-way',
            currentEwyQty: '0',
            plannedEwyQty: '935',
            projectedEwyQty: '935',
            effectiveMaxEwyShares: accA?.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '0',
            plannedKoruEstQty: '623.33',
            projectedKoruQty: '623.33',
            plannedSlices: 2,
            estRequiredMarginUsd: 2_337.5,
            availUsdt: '45000.00',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: true,
            skippedReason: null,
          },
          {
            accountId: 'acc-b',
            label: accB?.label ?? '子户-B',
            uidMasked: '8800…4455',
            posMode: 'hedge',
            currentEwyQty: '0',
            plannedEwyQty: '600',
            projectedEwyQty: '600',
            effectiveMaxEwyShares: accB?.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '0',
            plannedKoruEstQty: '400',
            projectedKoruQty: '400',
            plannedSlices: 2,
            estRequiredMarginUsd: 1_500,
            availUsdt: '36000.00',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: false,
            skippedReason: null,
          },
          {
            accountId: 'slot-native',
            label: accNative?.label ?? '复用交易账户',
            uidMasked: '9900…6677',
            posMode: 'one-way',
            currentEwyQty: '0',
            plannedEwyQty: '300',
            projectedEwyQty: '300',
            effectiveMaxEwyShares: accNative?.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '0',
            plannedKoruEstQty: '200',
            projectedKoruQty: '200',
            plannedSlices: 1,
            estRequiredMarginUsd: 750,
            availUsdt: '28000.00',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: false,
            skippedReason: null,
          },
        ];
        return {
          previewId: id,
          expiresAt: now + 30_000,
          configRevision: config.revision,
          positionRevision: aggregatePositionRevision,
          poolRevision,
          accountSource: 'dedicated',
          uidMasked: '8800…2233',
          posMode: 'one-way',
          totalNotionalUsd: 244_666,
          ewyTargetNotionalUsd: 183_500,
          koruTargetNotionalUsd: 61_166,
          ewyTotalQty: '1835',
          koruEstTotalQty: '1223.33',
          sliceEwyNotionalUsd: 50_000,
          plannedSlices: 5,
          ewyMakerBidPx: '100.00',
          ewyIndexPx: '100.00',
          koruIndexPx: '50.000',
          koruEstIocLimitPx: '49.625',
          slippageBp: 35,
          maxChaseTicks: 5,
          maxRepostsPerSlice: 8,
          sliceIntervalSec: 2,
          estRoundTripFeeUsd: 134.56,
          roundTripFeeKoruBp: 22,
          koruEntryBasisBp: 40,
          dailyNetFundingKoruBp: 12,
          estRequiredMarginUsd: 4_587.5,
          availUsdt: '109000.00',
          ewyLeverage: '40',
          koruLeverage: '20',
          unallocatedEwyQty: '0',
          allocations: allocs,
          warnings: [],
        };
      }

      // 主户-A 已达 935 股硬帽后的二次加仓预演：展示主户-A 满帽跳过 + 余号分摊 + 未分摊余量警示
      return {
        previewId: id,
        expiresAt: now + 30_000,
        configRevision: config.revision,
        positionRevision: aggregatePositionRevision,
        poolRevision,
        accountSource: 'dedicated',
        uidMasked: '8800…2233',
        posMode: 'one-way',
        totalNotionalUsd: 66_667,
        ewyTargetNotionalUsd: 50_000,
        koruTargetNotionalUsd: 16_667,
        ewyTotalQty: '500',
        koruEstTotalQty: '333.33',
        sliceEwyNotionalUsd: 25_000,
        plannedSlices: 2,
        ewyMakerBidPx: '100.00',
        ewyIndexPx: '100.00',
        koruIndexPx: koruIndexPx,
        koruEstIocLimitPx: '49.625',
        slippageBp: 35,
        maxChaseTicks: 5,
        maxRepostsPerSlice: 8,
        sliceIntervalSec: 2,
        estRoundTripFeeUsd: 36.7,
        roundTripFeeKoruBp: 22,
        koruEntryBasisBp: 40,
        dailyNetFundingKoruBp: 12,
        estRequiredMarginUsd: 1_250,
        availUsdt: '115412.50',
        ewyLeverage: '40',
        koruLeverage: '20',
        unallocatedEwyQty: '100',
        allocations: [
          {
            accountId: 'acc-a',
            label: accA.label,
            uidMasked: '8800…2233',
            posMode: 'one-way',
            currentEwyQty: '935',
            plannedEwyQty: '0',
            projectedEwyQty: '935',
            effectiveMaxEwyShares: accA.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '623.33',
            plannedKoruEstQty: '0',
            projectedKoruQty: '623.33',
            plannedSlices: 0,
            estRequiredMarginUsd: 0,
            availUsdt: '47662.50',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: true,
            skippedReason: '已达单号 40× 硬帽（935 股），满帽跳过',
          },
          {
            accountId: 'acc-b',
            label: accB?.label ?? '子户-B',
            uidMasked: '8800…4455',
            posMode: 'hedge',
            currentEwyQty: '600',
            plannedEwyQty: '300',
            projectedEwyQty: '900',
            effectiveMaxEwyShares: accB?.maxEwySharesOverride ?? 900,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '400',
            plannedKoruEstQty: '200',
            projectedKoruQty: '600',
            plannedSlices: 1,
            estRequiredMarginUsd: 750,
            availUsdt: '38500.00',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: true,
            skippedReason: null,
          },
          {
            accountId: 'slot-native',
            label: accNative?.label ?? '复用交易账户',
            uidMasked: '9900…6677',
            posMode: 'one-way',
            currentEwyQty: '300',
            plannedEwyQty: '200',
            projectedEwyQty: '500',
            effectiveMaxEwyShares: accNative?.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
            projectedEwyTier: 'sweet_40x',
            currentKoruQty: '200',
            plannedKoruEstQty: '133.33',
            projectedKoruQty: '333.33',
            plannedSlices: 1,
            estRequiredMarginUsd: 500,
            availUsdt: '29250.00',
            ewyLeverage: '40',
            koruLeverage: '20',
            cappedByAccountLimit: false,
            skippedReason: null,
          },
        ],
        warnings: ['主户-A 已满 40× 甜点档硬帽（935 股），本次轮转自动跳过主户-A'],
      };
    },
    startRunningPoolOpen(requestId) {
      now = Date.now();
      const accA = findAccount('acc-a');
      if (accA) {
        accA.holdingToken = true;
        accA.ewyInflightQty = '120';
      }
      tokenOverride = {
        holderAccountId: 'acc-a',
        holderLabel: accA?.label ?? '主户-A',
        holderUidMasked: '8800…2233',
        jobId: 'job-pool-open-running',
        action: 'open',
        rotationOrder: accounts.filter(a => a.enabled).map(a => a.accountId),
        currentStepIndex: 1,
        totalPlannedSteps: 5,
        cooldownUntilMs: now + 3_000,
      };
      activeJob = {
        id: 'job-pool-open-running',
        requestId,
        action: 'open',
        status: 'running',
        bindingUid: '8800…2233',
        scope: 'pool',
        participatingAccountCount: accounts.length,
        currentAccountId: 'acc-a',
        currentAccountLabel: accA?.label ?? '主户-A',
        totalTargetEwyQty: '1835',
        completedEwyQty: '120',
        completedKoruQty: '80',
        plannedSlices: 5,
        completedSlices: 1,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '全池单令牌轮转开仓执行中（当前持令牌：主户-A）',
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
      return { job: activeJob, position: aggregatePosition() };
    },
    finishStoppedOpen(requestId) {
      now = Date.now();
      const accA = findAccount('acc-a');
      if (accA) {
        accA.holdingToken = false;
        accA.ewyInflightQty = '0';
      }
      tokenOverride = null;
      const job = {
        ...(activeJob ?? {
          id: 'job-pool-open-running',
          action: 'open',
          bindingUid: '8800…2233',
          scope: 'pool',
          participatingAccountCount: accounts.length,
          totalTargetEwyQty: '1835',
          completedEwyQty: '0',
          completedKoruQty: '0',
          plannedSlices: 5,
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
        summary: '全池单令牌轮转开仓已按急停指令安全停批',
        updatedAt: now,
        finishedAt: now,
      };
      activeJob = null;
      recentJobs = [job, ...recentJobs];
      return { job, position: aggregatePosition() };
    },
    executePoolOpen(requestId) {
      now = Date.now();
      const accA = findAccount('acc-a');
      const accB = findAccount('acc-b');
      const accNative = findAccount('slot-native');
      if (accA) {
        accA.positionStatus = 'open';
        accA.positionRevision += 1;
        accA.ewyQty = '935';
        accA.ewyAvgPx = '100.00';
        accA.koruQty = '623.33';
        accA.koruAvgPx = '49.800';
        accA.driftPct = 3.2;
        accA.deltaEwyShares = '+30';
        accA.imUsd = '2337.50';
        accA.mmUsd = '467.50';
        accA.availUsdt = '47662.50';
        accA.marginBufferPct = 95.3;
        accA.mgnRatio = '107.0';
      }
      if (accB) {
        accB.positionStatus = 'open';
        accB.positionRevision += 1;
        accB.ewyQty = '600';
        accB.ewyAvgPx = '100.00';
        accB.koruQty = '400';
        accB.koruAvgPx = '49.800';
        accB.driftPct = 0.0;
        accB.deltaEwyShares = '0';
        accB.imUsd = '1500.00';
        accB.mmUsd = '300.00';
        accB.availUsdt = '38500.00';
        accB.marginBufferPct = 96.2;
        accB.mgnRatio = '133.3';
      }
      if (accNative) {
        accNative.positionStatus = 'open';
        accNative.positionRevision += 1;
        accNative.ewyQty = '300';
        accNative.ewyAvgPx = '100.00';
        accNative.koruQty = '200';
        accNative.koruAvgPx = '49.800';
        accNative.driftPct = 0.0;
        accNative.deltaEwyShares = '0';
        accNative.imUsd = '750.00';
        accNative.mmUsd = '150.00';
        accNative.availUsdt = '29250.00';
        accNative.marginBufferPct = 97.5;
        accNative.mgnRatio = '200.0';
      }
      feesUsd = 67.28;
      koruIndexPx = '50.000';
      poolRevision += 1;
      aggregatePositionRevision += 1;

      const orders = [
        {
          clOrdId: formatOkxKoruClOrdId('aa112233445566', 'mo', 1, 0),
          jobId: 'job-pool-open-001',
          accountId: 'acc-a',
          accountLabel: accA?.label ?? '主户-A',
          uidMasked: '8800…2233',
          batchIndex: 1,
          role: 'mo',
          instId: OKX_EWY_INST_ID,
          side: 'buy',
          posSide: 'net',
          ordType: 'post_only',
          reduceOnly: false,
          requestedPx: '100.00',
          requestedSz: '935',
          remoteOrdId: '910001',
          status: 'filled',
          filledSz: '935',
          hedgedEwySz: '935',
          avgPx: '100.00',
          fee: '-18.70',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          clOrdId: formatOkxKoruClOrdId('aa112233445566', 'ho', 1, 0),
          jobId: 'job-pool-open-001',
          accountId: 'acc-a',
          accountLabel: accA?.label ?? '主户-A',
          uidMasked: '8800…2233',
          batchIndex: 1,
          role: 'ho',
          instId: OKX_KORU_INST_ID,
          side: 'sell',
          posSide: 'net',
          ordType: 'ioc',
          reduceOnly: false,
          requestedPx: '49.625',
          requestedSz: '623.33',
          remoteOrdId: '910002',
          status: 'filled',
          filledSz: '623.33',
          hedgedEwySz: '935',
          avgPx: '49.800',
          fee: '-15.52',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          clOrdId: formatOkxKoruClOrdId('bb223344556677', 'mo', 2, 0),
          jobId: 'job-pool-open-001',
          accountId: 'acc-b',
          accountLabel: accB?.label ?? '子户-B',
          uidMasked: '8800…4455',
          batchIndex: 2,
          role: 'mo',
          instId: OKX_EWY_INST_ID,
          side: 'buy',
          posSide: 'long',
          ordType: 'post_only',
          reduceOnly: false,
          requestedPx: '100.00',
          requestedSz: '600',
          remoteOrdId: '910003',
          status: 'filled',
          filledSz: '600',
          hedgedEwySz: '600',
          avgPx: '100.00',
          fee: '-12.00',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          clOrdId: formatOkxKoruClOrdId('bb223344556677', 'ho', 2, 0),
          jobId: 'job-pool-open-001',
          accountId: 'acc-b',
          accountLabel: accB?.label ?? '子户-B',
          uidMasked: '8800…4455',
          batchIndex: 2,
          role: 'ho',
          instId: OKX_KORU_INST_ID,
          side: 'sell',
          posSide: 'short',
          ordType: 'ioc',
          reduceOnly: false,
          requestedPx: '49.625',
          requestedSz: '400',
          remoteOrdId: '910004',
          status: 'filled',
          filledSz: '400',
          hedgedEwySz: '600',
          avgPx: '49.800',
          fee: '-9.96',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          clOrdId: formatOkxKoruClOrdId('cc334455667788', 'mo', 3, 0),
          jobId: 'job-pool-open-001',
          accountId: 'slot-native',
          accountLabel: accNative?.label ?? '复用交易账户',
          uidMasked: '9900…6677',
          batchIndex: 3,
          role: 'mo',
          instId: OKX_EWY_INST_ID,
          side: 'buy',
          posSide: 'net',
          ordType: 'post_only',
          reduceOnly: false,
          requestedPx: '100.00',
          requestedSz: '300',
          remoteOrdId: '910005',
          status: 'filled',
          filledSz: '300',
          hedgedEwySz: '300',
          avgPx: '100.00',
          fee: '-6.00',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          clOrdId: formatOkxKoruClOrdId('cc334455667788', 'ho', 3, 0),
          jobId: 'job-pool-open-001',
          accountId: 'slot-native',
          accountLabel: accNative?.label ?? '复用交易账户',
          uidMasked: '9900…6677',
          batchIndex: 3,
          role: 'ho',
          instId: OKX_KORU_INST_ID,
          side: 'sell',
          posSide: 'net',
          ordType: 'ioc',
          reduceOnly: false,
          requestedPx: '49.625',
          requestedSz: '200',
          remoteOrdId: '910006',
          status: 'filled',
          filledSz: '200',
          hedgedEwySz: '300',
          avgPx: '49.800',
          fee: '-4.98',
          cancelSource: null,
          errorCode: null,
          errorMessage: null,
          fillsByTradeId: {},
          notFoundChecks: 0,
          firstNotFoundAt: null,
          lastNotFoundAt: null,
          sentAt: now,
          exchangeUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ];
      const job = {
        id: 'job-pool-open-001',
        requestId,
        action: 'open',
        status: 'completed',
        bindingUid: '8800…2233',
        scope: 'pool',
        participatingAccountCount: 3,
        totalTargetEwyQty: '1835',
        completedEwyQty: '1835',
        completedKoruQty: '1223.33',
        plannedSlices: 5,
        completedSlices: 5,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: '多账户甜点档池分批开仓完成（3 户 · EWY 1835 股 / KORU 1223.33 张）',
        orders,
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position: aggregatePosition() };
    },
    previewRebalance() {
      now = Date.now();
      const accA = findAccount('acc-a');
      const blocked = config.rebalanceBlockAboveTierLine;
      if (blocked) {
        return {
          previewId: `prev-pool-reb-blocked-${previewSeq++}`,
          expiresAt: now + 30_000,
          configRevision: config.revision,
          positionRevision: aggregatePositionRevision,
          poolRevision,
          scope: 'pool',
          nyDate: '2026-12-24',
          direction: 'add_long_ewy',
          ewyIndexPx: '100.00',
          koruIndexPx: '52.000',
          targetEwyIndexNotionalUsd: 186_500,
          currentEwyIndexNotionalUsd: 183_500,
          deltaEwyUsd: 0,
          deltaEwyQty: '0',
          plannedSlices: 0,
          limitPx: '100.35',
          slippageBp: 35,
          cappedByGuard: true,
          guardNotes: ['主户-A 补多 30 股将越过 950 股 40× 红线，已按硬顶拦截'],
          tierCrossBlocked: true,
          tierCrossRequiresConfirm: false,
          tierCrossAccounts: [
            {
              accountId: 'acc-a',
              label: accA?.label ?? '主户-A',
              currentEwyQty: '935',
              projectedEwyQty: '965',
              tierLineShares: 950,
            },
          ],
          allocations: [
            {
              accountId: 'acc-a',
              label: accA?.label ?? '主户-A',
              uidMasked: '8800…2233',
              direction: 'add_long_ewy',
              currentEwyQty: '935',
              deltaEwyQty: '0',
              projectedEwyQty: '935',
              projectedEwyTier: 'sweet_40x',
              plannedSlices: 0,
              cappedByTier950: true,
              cappedByGuard: false,
              guardNotes: ['触碰 950 股 40× 硬顶拦截'],
              skippedReason: '硬顶拦截（950 股红线）',
            },
          ],
          warnings: ['当前策略开启 950 股 40× 硬顶拦截，已禁止跨档补多'],
        };
      }
      return {
        previewId: 'prev-pool-reb-confirm-1',
        expiresAt: now + 30_000,
        configRevision: config.revision,
        positionRevision: aggregatePositionRevision,
        poolRevision,
        scope: 'pool',
        nyDate: '2026-12-24',
        direction: 'add_long_ewy',
        ewyIndexPx: '100.00',
        koruIndexPx: '52.000',
        targetEwyIndexNotionalUsd: 186_500,
        currentEwyIndexNotionalUsd: 183_500,
        deltaEwyUsd: 3_000,
        deltaEwyQty: '30',
        plannedSlices: 1,
        limitPx: '100.35',
        slippageBp: 35,
        cappedByGuard: false,
        guardNotes: ['关闭硬顶拦截后，手动调仓须显式勾选确认跨 950 股红线'],
        tierCrossBlocked: false,
        tierCrossRequiresConfirm: true,
        tierCrossAccounts: [
          {
            accountId: 'acc-a',
            label: accA?.label ?? '主户-A',
            currentEwyQty: '935',
            projectedEwyQty: '965',
            tierLineShares: 950,
          },
        ],
        allocations: [
          {
            accountId: 'acc-a',
            label: accA?.label ?? '主户-A',
            uidMasked: '8800…2233',
            direction: 'add_long_ewy',
            currentEwyQty: '935',
            deltaEwyQty: '30',
            projectedEwyQty: '965',
            projectedEwyTier: 'crossed_20x',
            plannedSlices: 1,
            cappedByTier950: false,
            cappedByGuard: false,
            guardNotes: [],
            skippedReason: null,
          },
        ],
        warnings: ['主户-A 执行后将持有 965 股 EWY，跌入 20× 档位'],
      };
    },
    executeRebalance(body) {
      now = Date.now();
      const accA = findAccount('acc-a');
      if (accA) {
        accA.ewyQty = '965';
        accA.positionRevision += 1;
        accA.driftPct = 0.0;
        accA.deltaEwyShares = '0';
        accA.imUsd = '4825.00';
        accA.mmUsd = '965.00';
        accA.availUsdt = '45175.00';
        accA.marginBufferPct = 90.4;
      }
      poolRevision += 1;
      aggregatePositionRevision += 1;
      const job = {
        id: 'job-pool-reb-001',
        requestId: body.requestId,
        action: 'rebalance',
        status: 'completed',
        bindingUid: '8800…2233',
        scope: 'pool',
        participatingAccountCount: 1,
        targetAccountId: 'acc-a',
        targetAccountLabel: accA?.label ?? '主户-A',
        totalTargetEwyQty: '30',
        completedEwyQty: '30',
        completedKoruQty: '0',
        plannedSlices: 1,
        completedSlices: 1,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: 'EWY 收盘单腿加多完成（主户-A +30 股，已显式确认跨 950 股）',
        orders: [
          {
            clOrdId: formatOkxKoruClOrdId('dd445566778899', 'rb', 1, 0),
            jobId: 'job-pool-reb-001',
            accountId: 'acc-a',
            accountLabel: accA?.label ?? '主户-A',
            uidMasked: '8800…2233',
            batchIndex: 1,
            role: 'rb',
            instId: OKX_EWY_INST_ID,
            side: 'buy',
            posSide: 'net',
            ordType: 'post_only',
            reduceOnly: false,
            requestedPx: '100.00',
            requestedSz: '30',
            remoteOrdId: '910010',
            status: 'filled',
            filledSz: '30',
            hedgedEwySz: '0',
            avgPx: '100.00',
            fee: '-0.60',
            cancelSource: null,
            errorCode: null,
            errorMessage: null,
            fillsByTradeId: {},
            notFoundChecks: 0,
            firstNotFoundAt: null,
            lastNotFoundAt: null,
            sentAt: now,
            exchangeUpdatedAt: now,
            createdAt: now,
            updatedAt: now,
          },
        ],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      rebalanceState = {
        lastAutoNyDate: '2026-12-24',
        lastRunAt: now,
        lastOutcome: 'completed',
        lastMessage: '手动跨档确认加多 30 股完成',
        lastJobId: job.id,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position: aggregatePosition() };
    },
    enterAccountAttention(accountId) {
      now = Date.now();
      const acc = findAccount(accountId);
      assert.ok(acc, `未知账户 ${accountId}`);
      acc.positionStatus = 'attention';
      acc.positionRevision += 1;
      acc.ewyQty = '660';
      acc.koruQty = '400';
      acc.hasUncertainOrder = true;
      acc.attentionReason = `${acc.label} 首腿 EWY 成交 60 股，KORU IOC 对冲未成，需人工核单或修复`;
      poolRevision += 1;
      aggregatePositionRevision += 1;
    },
    executeReconcile(requestId, accountId) {
      now = Date.now();
      const acc = findAccount(accountId);
      assert.ok(acc, `reconcile 缺少目标账户 ${accountId}`);
      const job = {
        id: `job-pool-rec-${accountId}`,
        requestId,
        action: 'reconcile',
        status: 'completed',
        bindingUid: acc.uidMasked,
        scope: 'account',
        targetAccountId: acc.accountId,
        targetAccountLabel: acc.label,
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
        summary: `核单完成（${acc.label}）：远端 EWY 多 ${acc.ewyQty} / KORU 空 ${acc.koruQty}，建议限价补齐`,
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      return {
        job,
        position: aggregatePosition(),
        accountId: acc.accountId,
        accountLabel: acc.label,
        uidMasked: acc.uidMasked,
        resolved: false,
        remoteEwyLong: acc.ewyQty,
        remoteKoruShort: acc.koruQty,
        pendingOrderCount: 0,
        pendingAlgoCount: 0,
        recommendedRepair: 'hedge_fill',
        message: `${acc.label} 检测到 60 股 EWY 未对冲残腿，建议执行 hedge_fill 补齐 40 张 KORU 空仓`,
      };
    },
    previewRepair(body) {
      now = Date.now();
      const acc = findAccount(body.accountId);
      assert.ok(acc, `preview/repair 缺少目标账户 ${body.accountId}`);
      const id = `prev-pool-rep-${previewSeq++}`;
      repairPreviewTargets.set(id, acc.accountId);
      return {
        previewId: id,
        expiresAt: now + 30_000,
        positionRevision: acc.positionRevision,
        mode: body.mode ?? 'hedge_fill',
        instId: OKX_KORU_INST_ID,
        side: 'sell',
        reduceOnly: false,
        qty: '40',
        limitPx: '49.625',
        ewyIndexPx: '100.00',
        koruIndexPx: '50.000',
        remoteEwyLong: acc.ewyQty,
        remoteKoruShort: acc.koruQty,
        residualDescription: `为 ${acc.label} 补齐 40 张 KORU 空仓以匹配 660 股 EWY 多仓`,
        slippageBp: 35,
        accountId: acc.accountId,
        accountLabel: acc.label,
        uidMasked: acc.uidMasked,
        warnings: [],
      };
    },
    executeRepair(body) {
      now = Date.now();
      const targetId = repairPreviewTargets.get(body.previewId) ?? 'acc-b';
      const acc = findAccount(targetId);
      assert.ok(acc, `repair 找不到目标账户 ${targetId}`);
      acc.positionStatus = 'open';
      acc.positionRevision += 1;
      acc.ewyQty = '660';
      acc.koruQty = '440';
      acc.hasUncertainOrder = false;
      acc.attentionReason = null;
      poolRevision += 1;
      aggregatePositionRevision += 1;
      const job = {
        id: `job-pool-rep-${targetId}`,
        requestId: body.requestId,
        action: 'repair_hedge',
        status: 'completed',
        bindingUid: acc.uidMasked,
        scope: 'account',
        targetAccountId: acc.accountId,
        targetAccountLabel: acc.label,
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
        summary: `${acc.label} 限价补齐 40 张 KORU 空仓完成，恢复 open`,
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position: aggregatePosition() };
    },
    executeHandoff(body) {
      now = Date.now();
      const acc = findAccount(body.accountId);
      assert.ok(acc, `handoff 缺少目标账户 ${body.accountId}`);
      acc.positionStatus = body.mode === 'flat_confirm' ? 'flat' : 'open';
      acc.positionRevision += 1;
      acc.attentionReason = null;
      acc.hasUncertainOrder = false;
      poolRevision += 1;
      aggregatePositionRevision += 1;
      const job = {
        id: `job-pool-ho-${acc.accountId}`,
        requestId: body.requestId,
        action: 'handoff',
        status: 'completed',
        bindingUid: acc.uidMasked,
        scope: 'account',
        targetAccountId: acc.accountId,
        targetAccountLabel: acc.label,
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
        summary: `${acc.label} L233 人工交接完成（${body.mode}）`,
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return {
        job,
        position: aggregatePosition(),
        accountId: acc.accountId,
        accountLabel: acc.label,
        uidMasked: acc.uidMasked,
        mode: body.mode,
        message: `${acc.label} L233 双读验证通过，人工交接完成`,
      };
    },
    previewClose(body) {
      now = Date.now();
      const id = `prev-pool-close-${previewSeq++}`;
      if (body.accountId) {
        const acc = findAccount(body.accountId);
        assert.ok(acc, `preview/close 找不到单号 ${body.accountId}`);
        const effCap = acc.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount;
        const closeEwy = body.ewyCloseQty && Number(body.ewyCloseQty) > 0 && Number(body.ewyCloseQty) < Number(acc.ewyQty)
          ? String(body.ewyCloseQty)
          : acc.ewyQty;
        const ratio = Number(acc.ewyQty) > 0 ? round2(Number(closeEwy) / Number(acc.ewyQty)) : 1;
        const closeKoru = fmtNum(Number(acc.koruQty) * ratio);
        closePreviewScopes.set(id, { scope: 'account', accountId: acc.accountId });
        return {
          previewId: id,
          expiresAt: now + 30_000,
          configRevision: config.revision,
          positionRevision: aggregatePositionRevision,
          poolRevision,
          scope: 'account',
          targetAccountId: acc.accountId,
          targetAccountLabel: acc.label,
          accountSource: acc.kind,
          uidMasked: acc.uidMasked,
          posMode: acc.posMode,
          closeRatio: ratio,
          ewyCloseQty: closeEwy,
          koruEstCloseQty: closeKoru,
          fullClose: Boolean(body.fullClose),
          sliceEwyNotionalUsd: 50_000,
          plannedSlices: 2,
          ewyMakerAskPx: '100.02',
          koruEstIocBuyPx: '49.994',
          slippageBp: 35,
          maxChaseTicks: 5,
          maxRepostsPerSlice: 8,
          sliceIntervalSec: 2,
          allocations: [
            {
              accountId: acc.accountId,
              label: acc.label,
              uidMasked: acc.uidMasked,
              posMode: acc.posMode,
              currentEwyQty: acc.ewyQty,
              closeEwyQty: closeEwy,
              currentKoruQty: acc.koruQty,
              estCloseKoruQty: closeKoru,
              plannedSlices: 2,
              skippedReason: null,
              effectiveMaxEwyShares: effCap,
            },
          ],
          warnings: [],
        };
      }
      const openAccounts = accounts.filter(a => a.positionStatus === 'open' && (Number(a.ewyQty) > 0 || Number(a.koruQty) > 0));
      const totalEwy = round2(openAccounts.reduce((s, a) => s + Number(a.ewyQty), 0));
      const totalKoru = round2(openAccounts.reduce((s, a) => s + Number(a.koruQty), 0));
      const reqEwy = body.ewyCloseQty && Number(body.ewyCloseQty) > 0 && Number(body.ewyCloseQty) < totalEwy
        ? Number(body.ewyCloseQty)
        : totalEwy;
      const ratio = totalEwy > 0 ? round2(reqEwy / totalEwy) : 1;
      const estKoru = round2(totalKoru * ratio);
      let remToAlloc = reqEwy;
      closePreviewScopes.set(id, { scope: 'pool', accountId: null });
      return {
        previewId: id,
        expiresAt: now + 30_000,
        configRevision: config.revision,
        positionRevision: aggregatePositionRevision,
        poolRevision,
        scope: 'pool',
        targetAccountId: null,
        targetAccountLabel: null,
        accountSource: 'dedicated',
        uidMasked: openAccounts[0]?.uidMasked ?? '8800…4455',
        posMode: openAccounts[0]?.posMode ?? 'hedge',
        closeRatio: ratio,
        ewyCloseQty: fmtNum(reqEwy),
        koruEstCloseQty: fmtNum(estKoru),
        fullClose: Boolean(body.fullClose),
        sliceEwyNotionalUsd: 50_000,
        plannedSlices: openAccounts.length,
        ewyMakerAskPx: '100.02',
        koruEstIocBuyPx: '49.994',
        slippageBp: 35,
        maxChaseTicks: 5,
        maxRepostsPerSlice: 8,
        sliceIntervalSec: 2,
        allocations: openAccounts.map(acc => {
          const curEwy = Number(acc.ewyQty);
          const allocEwy = body.fullClose ? curEwy : Math.min(curEwy, remToAlloc);
          remToAlloc = Math.max(0, round2(remToAlloc - allocEwy));
          const accRatio = curEwy > 0 ? allocEwy / curEwy : 0;
          const allocKoru = body.fullClose ? Number(acc.koruQty) : round2(Number(acc.koruQty) * accRatio);
          return {
            accountId: acc.accountId,
            label: acc.label,
            uidMasked: acc.uidMasked,
            posMode: acc.posMode,
            currentEwyQty: acc.ewyQty,
            closeEwyQty: fmtNum(allocEwy),
            currentKoruQty: acc.koruQty,
            estCloseKoruQty: fmtNum(allocKoru),
            plannedSlices: allocEwy > 0 ? 1 : 0,
            skippedReason: null,
            effectiveMaxEwyShares: acc.maxEwySharesOverride ?? config.defaultMaxEwySharesPerAccount,
          };
        }),
        warnings: [],
      };
    },
    executeClose(body) {
      now = Date.now();
      const plan = closePreviewScopes.get(body.previewId) ?? { scope: 'pool', accountId: null };
      const targets = plan.scope === 'account' && plan.accountId
        ? accounts.filter(a => a.accountId === plan.accountId)
        : accounts.filter(a => a.positionStatus === 'open' && (Number(a.ewyQty) > 0 || Number(a.koruQty) > 0));
      const closedEwy = round2(targets.reduce((s, a) => s + Number(a.ewyQty), 0));
      const closedKoru = round2(targets.reduce((s, a) => s + Number(a.koruQty), 0));
      for (const acc of targets) {
        acc.positionStatus = 'flat';
        acc.positionRevision += 1;
        acc.ewyQty = '0';
        acc.ewyAvgPx = null;
        acc.koruQty = '0';
        acc.koruAvgPx = null;
        acc.driftPct = null;
        acc.deltaEwyShares = null;
        acc.imUsd = '0.00';
        acc.mmUsd = '0.00';
        acc.marginBufferPct = 100;
        acc.mgnRatio = '—';
      }
      realizedPnlUsd = round2(realizedPnlUsd + (plan.scope === 'account' ? 240.5 : 310.0));
      feesUsd = round2(feesUsd + 24.5);
      poolRevision += 1;
      aggregatePositionRevision += 1;
      const single = plan.scope === 'account' && targets[0] ? targets[0] : null;
      const job = {
        id: single ? `job-pool-close-${single.accountId}` : 'job-pool-close-all',
        requestId: body.requestId,
        action: 'close',
        status: 'completed',
        bindingUid: single?.uidMasked ?? '8800…4455',
        scope: plan.scope,
        targetAccountId: single?.accountId ?? null,
        targetAccountLabel: single?.label ?? null,
        participatingAccountCount: targets.length,
        totalTargetEwyQty: fmtNum(closedEwy),
        completedEwyQty: fmtNum(closedEwy),
        completedKoruQty: fmtNum(closedKoru),
        plannedSlices: targets.length,
        completedSlices: targets.length,
        repostCount: 0,
        hedgeRetryCount: 0,
        stopRequested: false,
        stopReason: null,
        errorMessage: null,
        summary: single ? `单号 ${single.label} 只减平仓完成` : '全池一键只减全平完成',
        orders: [],
        createdAt: now,
        updatedAt: now,
        finishedAt: now,
      };
      recentJobs = [job, ...recentJobs];
      return { job, position: aggregatePosition() };
    },
  };
}

test('OKX 原生 1:3 页签：1280px/390px 一期单账户回归与二期多账户甜点档池全流程验收', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ views: homeViews('nonempty', Date.now()) }));
  const screenshotDir = process.env.OKX_KORU_SCREENSHOT_DIR;
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });

  await t.test('一期单账户向后兼容回归（1280px/390px）', async st => {
    for (const size of [viewport, mobile]) {
      const stub = createLegacyStubBackend(Date.now());
      const page = await openPage(st, browser, site, size);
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

      await installCommonShellRoutes(page, rejectedRequestIds);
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

      const assertLayout = createLayoutAsserter(page, size);

      // 1. 进入 #/exdiv-arb/okx-koru，确认隐藏 CrossDesk 且一期核心区块就位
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
      await assertLayout('一期初始页签');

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
      await assertLayout('一期开仓完成含审计表', { expectWideTables: ['.exdiv-okx-audit-table'] });

      // 4. 预演并确认收盘单腿调仓（FE-P2-7：断言预演区与确认弹窗实际显示 12 股而非 undefined）
      await page.getByTestId('okx-rebalance-panel').getByRole('button', { name: '预演调仓' }).click();
      const rebPreview = page.getByTestId('okx-rebalance-preview');
      await rebPreview.waitFor();
      await rebPreview.getByText(/买入加多 EWY-USDT-SWAP 12 股/).waitFor();
      assert.equal(await rebPreview.getByText(/undefined/).count(), 0, `${size.width}px 一期调仓预演区不得出现 undefined`);
      await rebPreview.getByRole('button', { name: '确认执行调仓' }).click();
      const rebDialog = page.locator('dialog.tp-dialog');
      await rebDialog.getByText(/买入加多 12 股/).waitFor();
      assert.equal(await rebDialog.getByText(/undefined/).count(), 0, `${size.width}px 一期调仓确认弹窗不得出现 undefined`);
      await rebDialog.getByRole('button', { name: '确认执行调仓' }).click();
      await page.getByTestId('okx-close-panel').getByText('132 股').waitFor();

      // 5. F-P1-3：ratio 模式下点「一键全平（预演）」必须发 fullClose=true 并完成全平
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
      await assertLayout('一期一键全平完成');

      // 5b. F-P1-2：挂起开仓期间停止续批按钮不被共享 busy 锁禁用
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
      await assertLayout('一期挂起开仓期间停止续批完成');

      // 6. 故障恢复：原号核单 -> 限价补齐 -> F-P1-1（409 后换新 requestId 重试成功）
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

      await repairPanel.getByRole('checkbox').check();
      failNextHandoff409 = true;
      expectIntentional409 = true;
      await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
      await page.getByText(/人工交接被拒绝（L233）/).waitFor();
      expectIntentional409 = false;

      await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
      await page.getByText('L233 双读验证通过，人工交接完成').waitFor();
      const rejectedHo = recordedWrites.find(w => w.op === 'handoff-409');
      const succeededHo = recordedWrites.find(w => w.op === 'handoff');
      assert.ok(rejectedHo && succeededHo, `${size.width}px 须完整记录 409 拒绝与重试成功两次 handoff`);
      assert.notEqual(rejectedHo.body?.requestId, succeededHo.body?.requestId, `${size.width}px 重试必须使用全新 requestId`);
      await assertLayout('一期故障恢复完成');

      assert.deepEqual(failedResponses, [], `${size.width}px 一期回归不得出现意外 HTTP 4xx/5xx`);
      assert.deepEqual(consoleErrors, [], `${size.width}px 一期回归不得出现 console.error`);
      const ops = recordedWrites.map(w => w.op);
      for (const expectedOp of ['dedicated', 'open', 'open-held', 'stop', 'rebalance', 'close', 'reconcile', 'repair', 'handoff-409', 'handoff']) {
        assert.ok(ops.includes(expectedOp), `${size.width}px 一期回归缺少演练动作 ${expectedOp}`);
      }
    }
  });

  await t.test('二期多账户甜点档池全流程验收（1280px/390px）', async st => {
    for (const size of [viewport, mobile]) {
      const stub = createPoolStubBackend(Date.now());
      const page = await openPage(st, browser, site, size);
      const consoleErrors = [];
      const failedResponses = [];
      /** @type {'accounts/add' | 'handoff' | null} */
      let expected409Route = null;

      page.on('console', msg => {
        if (msg.type() === 'error') {
          if (expected409Route && /status of 409/.test(msg.text())) return;
          consoleErrors.push(msg.text());
        }
      });
      page.on('response', res => {
        if (res.status() >= 400) {
          const pathname = new URL(res.url()).pathname;
          if (expected409Route === 'accounts/add' && res.status() === 409 && /\/exdiv-arb\/okx-koru\/accounts\/add$/.test(pathname)) {
            return;
          }
          if (expected409Route === 'handoff' && res.status() === 409 && /\/exdiv-arb\/okx-koru\/handoff$/.test(pathname)) {
            return;
          }
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      const recordedWrites = [];
      const previewCloseBodies = [];
      const previewRepairBodies = [];
      const rejectedRequestIds = new Set();
      let holdNextOpen = false;
      let releaseHeldOpen = null;
      let failNextHandoff409 = false;

      await installCommonShellRoutes(page, rejectedRequestIds);
      await page.route(/\/api\/exdiv-arb\/okx-koru\/state$/, route => json(route, stub.stateView()));
      await page.route(/\/api\/exdiv-arb\/okx-koru\/refresh$/, route => json(route, stub.stateView()));
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/config$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'config', body });
        return json(route, stub.saveConfig(body));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/accounts\/add$/, route => {
        const body = route.request().postDataJSON();
        const res = stub.addAccount(body);
        if (res.duplicate) {
          recordedWrites.push({ op: 'accounts-add-409', body });
          return json(route, {
            code: 'duplicate_uid',
            message: '真实 UID 8800…2233 已存在于账户池中',
          }, 409);
        }
        recordedWrites.push({ op: 'accounts-add', body });
        return json(route, res);
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/accounts\/update$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'accounts-update', body });
        return json(route, stub.updateAccount(body));
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/accounts\/remove$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'accounts-remove', body });
        return json(route, stub.removeAccount(body));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/open$/, route => json(route, stub.previewOpen()));
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/open$/, async route => {
        const body = route.request().postDataJSON();
        if (holdNextOpen) {
          holdNextOpen = false;
          recordedWrites.push({ op: 'open-held', body });
          stub.startRunningPoolOpen(body.requestId);
          await new Promise(resolve => { releaseHeldOpen = resolve; });
          return json(route, stub.finishStoppedOpen(body.requestId));
        }
        recordedWrites.push({ op: 'open', body });
        return json(route, stub.executePoolOpen(body.requestId));
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/stop$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'stop', body });
        return json(route, stub.requestStop(body.jobId));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/rebalance$/, route => json(route, stub.previewRebalance()));
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/rebalance$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'rebalance', body });
        return json(route, stub.executeRebalance(body));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/close$/, route => {
        const body = route.request().postDataJSON();
        previewCloseBodies.push(body);
        return json(route, stub.previewClose(body));
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/close$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'close', body });
        return json(route, stub.executeClose(body));
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/reconcile$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'reconcile', body });
        return json(route, stub.executeReconcile(body.requestId, body.accountId));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/repair$/, route => {
        const body = route.request().postDataJSON();
        previewRepairBodies.push(body);
        return json(route, stub.previewRepair(body));
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/repair$/, route => {
        const body = route.request().postDataJSON();
        recordedWrites.push({ op: 'repair', body });
        return json(route, stub.executeRepair(body));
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
        return json(route, stub.executeHandoff(body));
      });

      const assertLayout = createLayoutAsserter(page, size);

      // 1. 进入页签并核对多账户池空态与默认策略
      await page.goto(site.origin + '/#/exdiv-arb/okx-koru');
      await page.getByTestId('okx-koru-tab').waitFor();
      assert.equal(await page.locator('.exdiv-cross').count(), 0, '切入 okx-koru 页签必须隐藏 CrossDesk');
      for (const tid of [
        'okx-account-panel',
        'okx-pool-overview',
        'okx-pool-defaults-form',
        'okx-dedicated-form',
        'okx-policy-pause-all',
        'okx-policy-isolate-faulty',
        'okx-pool-attach-native',
      ]) {
        await page.getByTestId(tid).waitFor();
      }
      assert.equal(await page.getByTestId('okx-policy-pause-all').isDisabled(), true, '默认故障策略须为 pause_all');
      assert.equal(await page.getByTestId('okx-policy-isolate-faulty').isDisabled(), false, '默认下 isolate_faulty 应可点击切换');
      await assertLayout('二期空池初始态', { checkMobileControls: true });

      // 2. 多账户凭据池管理与密钥清零：录入专户 A -> 清零与切页返回清零 -> 409 duplicate_uid -> 专户 B -> 接入 native -> 行内编辑/启停/空仓移除与复接
      const dedForm = page.getByTestId('okx-dedicated-form');
      await dedForm.getByLabel('账户标签').fill('主户-A');
      await dedForm.getByLabel('OKX 专户 API Key').fill('okx-key-acct-a-001');
      await dedForm.getByLabel('OKX 专户 API Secret').fill('okx-secret-acct-a-xyz');
      await dedForm.getByLabel('OKX 专户 Passphrase').fill('okx-pass-acct-a-001');
      await dedForm.getByRole('button', { name: '验证并加入账户池' }).click();
      await page.getByTestId('okx-pool-row-acc-a').waitFor();

      assert.equal(await dedForm.getByLabel('OKX 专户 API Key').inputValue(), '', '保存专户 A 后 apiKey 必须立即清零');
      assert.equal(await dedForm.getByLabel('OKX 专户 API Secret').inputValue(), '', '保存专户 A 后 apiSecret 必须立即清零');
      assert.equal(await dedForm.getByLabel('OKX 专户 Passphrase').inputValue(), '', '保存专户 A 后 passphrase 必须立即清零');

      // 切离 #/exdiv-arb 再返回，验证未保存密钥清零
      await dedForm.getByLabel('OKX 专户 API Secret').fill('unsaved-pool-secret-must-clear');
      await dedForm.getByLabel('OKX 专户 Passphrase').fill('unsaved-pool-pass-must-clear');
      await hash(page, '#/exdiv-arb');
      await page.locator('.exdiv-cross').waitFor();
      await hash(page, '#/exdiv-arb/okx-koru');
      await page.getByTestId('okx-dedicated-form').waitFor();
      assert.equal(await page.getByTestId('okx-dedicated-form').getByLabel('OKX 专户 API Secret').inputValue(), '', '切离返回后 apiSecret 须清零');
      assert.equal(await page.getByTestId('okx-dedicated-form').getByLabel('OKX 专户 Passphrase').inputValue(), '', '切离返回后 passphrase 须清零');

      // 录入重复 UID 触发 409 duplicate_uid，断言展示专属中文提示（而非通用 409 兜底）
      const dedFormAfterReturn = page.getByTestId('okx-dedicated-form');
      await dedFormAfterReturn.getByLabel('账户标签').fill('重复测试户');
      await dedFormAfterReturn.getByLabel('OKX 专户 API Key').fill('okx-key-dup-uid');
      await dedFormAfterReturn.getByLabel('OKX 专户 API Secret').fill('okx-secret-dup-xyz');
      await dedFormAfterReturn.getByLabel('OKX 专户 Passphrase').fill('okx-pass-dup-001');
      expected409Route = 'accounts/add';
      await dedFormAfterReturn.getByRole('button', { name: '验证并加入账户池' }).click();
      await page.getByText(/该 OKX 账户真实 UID 已存在于账户池中.*按真实 UID 严格去重/).waitFor();
      assert.equal(await page.getByText(/状态冲突（409）/).count(), 0, 'duplicate_uid 必须展示专属中文指引，不得回退通用 409 兜底');
      expected409Route = null;
      await dedFormAfterReturn.getByRole('button', { name: '取消/清零输入' }).click();

      // 录入专户 B 并一键接入平台 native 槽位
      await dedFormAfterReturn.getByLabel('账户标签').fill('子户-B');
      await dedFormAfterReturn.getByLabel('OKX 专户 API Key').fill('okx-key-acct-b-002');
      await dedFormAfterReturn.getByLabel('OKX 专户 API Secret').fill('okx-secret-acct-b-xyz');
      await dedFormAfterReturn.getByLabel('OKX 专户 Passphrase').fill('okx-pass-acct-b-002');
      await dedFormAfterReturn.getByRole('button', { name: '验证并加入账户池' }).click();
      await page.getByTestId('okx-pool-row-acc-b').waitFor();
      assert.equal(await dedFormAfterReturn.getByLabel('OKX 专户 API Secret').inputValue(), '', '保存专户 B 后 apiSecret 须清零');

      await page.getByTestId('okx-pool-attach-native').click();
      await page.getByTestId('okx-pool-row-slot-native').waitFor();
      assert.equal(await page.getByTestId('okx-pool-attach-native').isDisabled(), true, 'native 接入后按钮应置为已接入禁用态');
      await page.getByTestId('okx-account-panel').getByText('全仓账户池就绪（3/3）').waitFor();
      await assertLayout('3 账户池接入完成', { expectWideTables: ['.exdiv-okx-pool-table'], checkMobileControls: true });

      // 行内编辑子户 B 硬帽为 900 股
      await page.getByTestId('okx-pool-edit-acc-b').click();
      const editFormB = page.getByTestId('okx-pool-edit-form-acc-b');
      await editFormB.waitFor();
      await assertLayout('子户 B 行内编辑展开', { expectWideTables: ['.exdiv-okx-pool-table'], checkMobileControls: true });
      await editFormB.getByLabel('单号 EWY 硬帽覆写（股，留空沿用池默认）').fill('900');
      await editFormB.getByRole('button', { name: '保存账户配置' }).click();
      await editFormB.waitFor({ state: 'detached' });
      await page.getByTestId('okx-pool-row-acc-b').getByText('硬帽 900 股 · 余 900 股').waitFor();
      assert.ok(
        recordedWrites.some(w => w.op === 'accounts-update' && w.body?.accountId === 'acc-b' && w.body?.maxEwySharesOverride === 900),
        `${size.width}px 行内编辑须发送 maxEwySharesOverride=900`,
      );

      // 通过 okx-pool-toggle-acc-b 切换启停状态再恢复启用
      await page.getByTestId('okx-pool-toggle-acc-b').click();
      await page.getByTestId('okx-pool-row-acc-b').getByText('已停用').waitFor();
      await page.getByTestId('okx-pool-toggle-acc-b').click();
      await page.getByTestId('okx-pool-row-acc-b').getByText('健康就绪').waitFor();

      // 验证空仓闲置号（slot-native）可成功移除，随后重新一键接入保持 3 户池
      await page.locator('[data-testid="okx-pool-remove-slot-native"]:not([disabled])').waitFor();
      assert.equal(await page.getByTestId('okx-pool-remove-slot-native').isDisabled(), false, '空仓闲置号移除按钮应可用');
      await page.getByTestId('okx-pool-remove-slot-native').click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认移除' }).click();
      await page.getByTestId('okx-pool-row-slot-native').waitFor({ state: 'detached' });
      await page.getByText(/已从账户池移除/).waitFor();
      await page.locator('[data-testid="okx-pool-attach-native"]:not([disabled])').waitFor();
      assert.equal(await page.getByTestId('okx-pool-attach-native').isDisabled(), false, '移除 native 后一键接入按钮应重新可用');
      await page.getByTestId('okx-pool-attach-native').click();
      await page.getByTestId('okx-pool-row-slot-native').waitFor();

      // 3. 故障隔离策略切换（pause_all -> isolate_faulty 二次确认 -> 切回 pause_all）与单令牌轮转高亮 + 挂起急停（F-P1-2）
      await page.getByTestId('okx-policy-isolate-faulty').click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认切换为隔离故障号' }).click();
      await page.getByTestId('okx-account-panel').getByText('隔离故障号，余号继续轮转').waitFor();
      assert.equal(await page.getByTestId('okx-policy-isolate-faulty').isDisabled(), true, '切换后 isolate_faulty 应处于当前选中禁用态');
      assert.equal(await page.getByTestId('okx-policy-pause-all').isDisabled(), false, '切换后 pause_all 应可切回');
      assert.ok(
        recordedWrites.some(w => w.op === 'config' && w.body?.config?.poolFaultPolicy === 'isolate_faulty'),
        `${size.width}px 策略切换须发送 poolFaultPolicy=isolate_faulty`,
      );

      // 切回默认 pause_all（供步骤 6 验证全池故障暂停横幅）
      await page.getByTestId('okx-policy-pause-all').click();
      await page.getByTestId('okx-account-panel').getByText('任一号异常暂停全池（保守默认）').waitFor();
      assert.equal(await page.getByTestId('okx-policy-pause-all').isDisabled(), true, '切回后 pause_all 应恢复选中态');

      // 模拟运行中池级任务：断言持令牌行高亮 (.is-token-holder)、总览持令牌与轮转进度、挂起期间停止续批仍可点击并发送 okx-stop
      holdNextOpen = true;
      await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
      await page.getByTestId('okx-open-preview').waitFor();
      await page.getByTestId('okx-open-preview').getByRole('button', { name: '确认提交开仓' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认实盘开仓' }).click();

      const activeJobBox = page.getByTestId('okx-active-job');
      await activeJobBox.waitFor({ timeout: 10_000 });
      await activeJobBox.getByText('持令牌：主户-A', { exact: true }).waitFor();
      const rowAClass = await page.getByTestId('okx-pool-row-acc-a').getAttribute('class');
      assert.ok((rowAClass ?? '').includes('is-token-holder'), `${size.width}px 持令牌行必须带 .is-token-holder 高亮类`);
      await page.getByTestId('okx-pool-overview').getByText('主户-A（8800…2233）').waitFor();
      await page.getByTestId('okx-pool-overview').getByText(/进度 1\/5 · 分批开仓/).waitFor();
      await assertLayout('单令牌轮转运行中', { expectWideTables: ['.exdiv-okx-pool-table'] });

      const stopBtn = activeJobBox.getByRole('button', { name: /停止续批/ });
      assert.equal(await stopBtn.isDisabled(), false, `${size.width}px 开仓请求挂起期间「停止续批」必须保持可点击（F-P1-2）`);
      await stopBtn.click();
      await page.getByText(/已发送停止续批指令/).waitFor();
      assert.ok(
        recordedWrites.some(w => w.op === 'stop' && w.body?.jobId === 'job-pool-open-running'),
        `${size.width}px 必须发出池级 okx-stop 请求`,
      );
      releaseHeldOpen?.();
      await activeJobBox.waitFor({ state: 'detached' });

      // 4. 池级开仓分摊预演与 40× 硬帽展示 -> 确认开仓 -> 总览 IM/MM/杠杆 + 满帽跳过预演 + 审计表按账户筛选
      await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
      const openAllocTable = page.getByTestId('okx-open-alloc-table');
      await openAllocTable.waitFor();
      await openAllocTable.getByText('+935 股', { exact: true }).waitFor();
      await openAllocTable.getByText('935/950 股 · 40× 档', { exact: true }).waitFor();
      await openAllocTable.getByText('触达单号硬帽 · 满帽移出', { exact: true }).waitFor();
      await openAllocTable.getByText('+600 股', { exact: true }).waitFor();
      await openAllocTable.getByText('+300 股', { exact: true }).waitFor();
      await assertLayout('池级开仓分摊预演', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-alloc-table'],
      });

      await page.getByTestId('okx-open-preview').getByRole('button', { name: '确认提交开仓' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认实盘开仓' }).click();

      // 验证总览 IM/MM、综合有效杠杆与多账户持仓明细，以及有持仓账户移除按钮禁用与阻塞说明
      const overview = page.getByTestId('okx-pool-overview');
      await overview.getByText('1835 股 EWY / 1223.33 张 KORU').waitFor();
      await overview.getByText('IM $4587.50 / MM $917.50').waitFor();
      await overview.getByText(/2\.04× · 最低缓冲 95\.3%/).waitFor();
      await page.getByTestId('okx-pool-row-acc-a').getByText('935/950 股 · 40× 档', { exact: true }).waitFor();
      await page.getByTestId('okx-pool-row-acc-a').getByText('存在活跃持仓，禁止移除', { exact: true }).waitFor();
      assert.equal(await page.getByTestId('okx-pool-remove-acc-a').isDisabled(), true, '有持仓账户 A 移除按钮必须禁用');
      assert.equal(await page.getByTestId('okx-pool-remove-acc-b').isDisabled(), true, '有持仓账户 B 移除按钮必须禁用');

      // 校验委托审计表按账户筛选（全部 / 主户-A / 子户-B / 复用交易账户）
      const jobsSection = page.getByTestId('okx-jobs-table');
      await jobsSection.getByText('ek1aa112233445566mo000100').waitFor();
      await jobsSection.getByText('ek1bb223344556677mo000200').waitFor();
      await jobsSection.getByText('ek1cc334455667788mo000300').waitFor();
      await assertLayout('多账户开仓完成与审计明细', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-audit-table'],
        checkMobileControls: true,
      });

      // 输出桌面 1280px 与移动端 390px 多账户池完整总览截图（仅在设置 OKX_KORU_SCREENSHOT_DIR 时）
      if (screenshotDir) {
        await page.evaluate(() => {
          for (const wrap of document.querySelectorAll('.exdiv-table-wrap')) wrap.scrollLeft = 0;
        });
        const fileName = size.width >= 1000 ? 'okx-koru-desktop-1280.png' : 'okx-koru-mobile-390.png';
        await page.screenshot({ path: join(screenshotDir, fileName), fullPage: true });
      }

      await page.getByTestId('okx-audit-filter-acc-a').click();
      await jobsSection.getByText('ek1aa112233445566mo000100').waitFor();
      assert.equal(await jobsSection.getByText('ek1bb223344556677mo000200').count(), 0, '筛选主户-A 时不得显示子户-B 委托');
      assert.equal(await jobsSection.getByText('ek1cc334455667788mo000300').count(), 0, '筛选主户-A 时不得显示 native 委托');
      await page.getByTestId('okx-audit-filter-acc-b').click();
      await jobsSection.getByText('ek1bb223344556677mo000200').waitFor();
      assert.equal(await jobsSection.getByText('ek1aa112233445566mo000100').count(), 0, '筛选子户-B 时不得显示主户-A 委托');
      await page.getByTestId('okx-audit-filter-all').click();
      await jobsSection.getByText('ek1aa112233445566mo000100').waitFor();
      await jobsSection.getByText('ek1bb223344556677mo000200').waitFor();

      // 再次预演开仓：验证已满帽账户（主户-A 935/950）的满帽跳过说明与未分摊余量警示
      await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
      await page.getByTestId('okx-open-alloc-table').getByText('已达单号 40× 硬帽（935 股），满帽跳过').waitFor();
      await page.getByTestId('okx-open-preview').getByText(/仍有未分摊 EWY 余量 100 股/).waitFor();
      await page.getByTestId('okx-open-preview').getByRole('button', { name: '放弃预览' }).click();

      // 5. 收盘调仓 950 股跨档拦截（tierCrossBlocked: true）与显式确认（tierCrossRequiresConfirm: true + confirmCrossTier950: true）
      await page.getByTestId('okx-rebalance-panel').getByRole('button', { name: '预演调仓' }).click();
      const rebBlockedBox = page.getByTestId('okx-rebalance-cross-tier-blocked');
      await rebBlockedBox.waitFor();
      await rebBlockedBox.getByText(/950 股 40× 红线硬顶拦截/).waitFor();
      await rebBlockedBox.getByText(/主户-A（935 → 965 股，红线 950 股）/).waitFor();
      const rebSubmitBtnBlocked = page.getByTestId('okx-rebalance-preview').getByRole('button', { name: '确认执行调仓' });
      assert.equal(await rebSubmitBtnBlocked.isDisabled(), true, '硬顶拦截且 deltaEwyQty=0 时必须禁用提交按钮');
      await assertLayout('收盘调仓 950 股硬顶拦截', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-alloc-table'],
      });
      await page.getByTestId('okx-rebalance-preview').getByRole('button', { name: '放弃预览' }).click();

      // 关闭 950 股硬顶拦截开关并保存，切换至允许显式确认模式
      await page.getByTestId('okx-pool-block-tier950-checkbox').uncheck();
      await page.getByTestId('okx-pool-defaults-form').getByRole('button', { name: '保存池默认硬帽' }).click();
      await page.getByText(/950 股拦截关闭/).waitFor();

      await page.getByTestId('okx-rebalance-panel').getByRole('button', { name: '预演调仓' }).click();
      await page.getByTestId('okx-rebalance-cross-tier-box').waitFor();
      const crossTierCheckbox = page.getByTestId('okx-rebalance-cross-tier-confirm');
      const rebSubmitBtnConfirm = page.getByTestId('okx-rebalance-preview').getByRole('button', { name: '确认执行调仓' });
      assert.equal(await crossTierCheckbox.isChecked(), false, '跨档确认复选框初始必须未勾选');
      assert.equal(await rebSubmitBtnConfirm.isDisabled(), true, '未勾选跨档确认时调仓提交按钮必须禁用');

      await crossTierCheckbox.check();
      assert.equal(await rebSubmitBtnConfirm.isDisabled(), false, '勾选跨档确认后调仓提交按钮应启用');
      await rebSubmitBtnConfirm.click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认执行调仓' }).click();
      await page.getByTestId('okx-pool-row-acc-a').getByText('965/950 股 · 20× 档', { exact: true }).waitFor();
      assert.ok(
        recordedWrites.some(w => w.op === 'rebalance' && w.body?.confirmCrossTier950 === true),
        `${size.width}px 勾选跨档确认提交后，替身必须收到 confirmCrossTier950: true`,
      );
      await assertLayout('收盘调仓跨档显式确认完成', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-audit-table'],
      });

      // 6. 单号隔离故障恢复（仅标子户 B 为 attention）：顶部 pause_all 告警 -> 行内直达修复台锁子户 B -> reconcile/repair/409+重试 handoff -> 主户 A 不受影响
      stub.enterAccountAttention('acc-b');
      await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
      await page.getByText(/多账户池已触发故障暂停（共 1 个待人工核对账户）/).waitFor();
      const rowBClass = await page.getByTestId('okx-pool-row-acc-b').getAttribute('class');
      assert.ok((rowBClass ?? '').includes('is-attention-row'), `${size.width}px 待核账户 B 行须带 .is-attention-row 样式`);
      assert.equal(await page.getByTestId('okx-pool-remove-acc-b').isDisabled(), true, '待核账户 B 移除按钮必须禁用');
      await page.getByTestId('okx-pool-row-acc-b').getByText('账户处于待人工核对状态，禁止移除').waitFor();
      assert.equal(
        await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).isDisabled(),
        true,
        'pause_all 下存在 attention 账户时必须禁用新开仓',
      );

      // 点击子户 B 行修复入口直达修复台并锁定子户 B
      await page.getByTestId('okx-pool-repair-acc-b').click();
      const repairScopeSelect = page.getByTestId('okx-repair-scope-select');
      assert.equal(await repairScopeSelect.inputValue(), 'acc-b', '点击子户 B 行修复按钮须锁定修复台目标为 acc-b');

      const repairPanel = page.getByTestId('okx-repair-panel');
      await repairPanel.getByText('需要核查修复（1 户待核）').waitFor();

      // 带 accountId 执行原号核单
      await repairPanel.getByRole('button', { name: '原号核单（Reconcile）' }).click();
      await page.getByTestId('okx-reconcile-result').getByText('核单账户：子户-B（8800…4455）').waitFor();
      await page.getByTestId('okx-reconcile-result').getByText('建议限价补齐（hedge_fill）').waitFor();
      assert.ok(
        recordedWrites.some(w => w.op === 'reconcile' && w.body?.accountId === 'acc-b'),
        `${size.width}px reconcile 须携带 accountId=acc-b`,
      );

      // 带 accountId 预演并执行残腿补齐
      await repairPanel.getByRole('button', { name: '预演限价补齐（hedge_fill）' }).click();
      await page.getByTestId('okx-repair-preview').getByText('目标修复账户：子户-B（8800…4455）').waitFor();
      assert.equal(previewRepairBodies.at(-1)?.accountId, 'acc-b', `${size.width}px preview/repair 须携带 accountId=acc-b`);
      await page.getByTestId('okx-repair-preview').getByRole('button', { name: '确认执行残腿修复' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交修复单' }).click();
      await page.getByTestId('okx-pool-row-acc-b').getByText('440 张').waitFor();
      assert.equal(await repairScopeSelect.inputValue(), 'acc-b', '修复完成后手动锁定的修复台目标仍应保持 acc-b');

      // 先注入 409 handoff_open_orders，再换新 requestId 成功完成子户 B L233 交接
      await repairPanel.getByRole('checkbox').check();
      failNextHandoff409 = true;
      expected409Route = 'handoff';
      await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
      await page.getByText(/人工交接被拒绝（L233）/).waitFor();
      expected409Route = null;

      await repairPanel.getByRole('button', { name: '按实仓同步交接（sync_remote）' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认提交交接' }).click();
      await page.getByText('子户-B L233 双读验证通过，人工交接完成').waitFor();
      const poolHandoff409 = recordedWrites.find(w => w.op === 'handoff-409');
      const poolHandoffOk = recordedWrites.find(w => w.op === 'handoff');
      assert.equal(poolHandoff409?.body?.accountId, 'acc-b', `${size.width}px 409 handoff 须携带 accountId=acc-b`);
      assert.equal(poolHandoffOk?.body?.accountId, 'acc-b', `${size.width}px 重试 handoff 须携带 accountId=acc-b`);
      assert.notEqual(
        poolHandoff409?.body?.requestId,
        poolHandoffOk?.body?.requestId,
        `${size.width}px 409 拒绝后重试 handoff 必须更换全新 requestId`,
      );
      // 断言主户 A 持仓完全不受子户 B 故障恢复影响
      await page.getByTestId('okx-pool-row-acc-a').getByText('965/950 股 · 20× 档', { exact: true }).waitFor();
      await page.getByTestId('okx-pool-row-acc-a').getByText('623.33 张').waitFor();

      // 单号只减平仓：点击主户 A 行 okx-pool-close-acc-a -> 断言请求带 acc-a -> 仅主户 A 归零
      await page.getByTestId('okx-pool-close-acc-a').click();
      const closeScopeSelect = page.getByTestId('okx-close-scope-select');
      assert.equal(await closeScopeSelect.inputValue(), 'acc-a', '点击主户 A 行单号只减须锁定平仓范围为 acc-a');
      const closePanel = page.getByTestId('okx-close-panel');
      await closePanel.getByText('单号 EWY 多头（主户-A）').waitFor();
      await closePanel.getByRole('button', { name: '一键全平（预演）' }).click();
      await page.getByTestId('okx-close-preview').getByText(/单号 主户-A/).waitFor();
      await page.getByTestId('okx-close-alloc-table').waitFor();
      assert.equal(previewCloseBodies.at(-1)?.accountId, 'acc-a', `${size.width}px 单号只减平仓预演须携带主户 A 的 accountId`);
      await assertLayout('单号只减平仓预演', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-alloc-table'],
      });
      await page.getByTestId('okx-close-preview').getByRole('button', { name: '确认只减平仓' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认只减平仓' }).click();
      await page.getByTestId('okx-pool-row-acc-a').getByText('0/950 股 · 40× 档').waitFor();
      await page.locator('[data-testid="okx-pool-remove-acc-a"]:not([disabled])').waitFor();
      assert.equal(await page.getByTestId('okx-pool-remove-acc-a').isDisabled(), false, '主户 A 单号平清后应恢复可移除');
      // 子户 B 与 native 仍保持持仓
      await page.getByTestId('okx-pool-row-acc-b').getByText('660/950 股 · 40× 档').waitFor();
      await page.getByTestId('okx-pool-row-slot-native').getByText('300/950 股 · 40× 档').waitFor();

      // 全池一键全平：切回全池串行 -> 预演并确认全平 -> 全部账户归零
      await closeScopeSelect.selectOption('');
      await closePanel.getByText('960 股', { exact: true }).waitFor();
      await closePanel.getByRole('button', { name: '一键全平（预演）' }).click();
      await page.getByTestId('okx-close-preview').getByText(/全池串行/).waitFor();
      assert.equal(previewCloseBodies.at(-1)?.accountId, undefined, `${size.width}px 全池一键全平不得附带单号 accountId`);
      assert.equal(previewCloseBodies.at(-1)?.fullClose, true, `${size.width}px 全池一键全平须传 fullClose=true`);
      await page.getByTestId('okx-close-preview').getByRole('button', { name: '确认只减平仓' }).click();
      await page.locator('dialog.tp-dialog').getByRole('button', { name: '确认只减平仓' }).click();
      await closePanel.getByText('空仓', { exact: true }).waitFor();
      await page.getByTestId('okx-pool-overview').getByText('0 股 EWY / 0 张 KORU').waitFor();
      await assertLayout('全池一键全平完成', {
        expectWideTables: ['.exdiv-okx-pool-table', '.exdiv-okx-audit-table'],
        checkMobileControls: true,
      });

      assert.deepEqual(failedResponses, [], `${size.width}px 二期多账户池不得出现意外 HTTP 4xx/5xx`);
      assert.deepEqual(consoleErrors, [], `${size.width}px 二期多账户池不得出现 console.error`);
      const ops = recordedWrites.map(w => w.op);
      for (const expectedOp of [
        'accounts-add',
        'accounts-add-409',
        'accounts-update',
        'accounts-remove',
        'config',
        'open-held',
        'stop',
        'open',
        'rebalance',
        'reconcile',
        'repair',
        'handoff-409',
        'handoff',
        'close',
      ]) {
        assert.ok(ops.includes(expectedOp), `${size.width}px 二期多账户池缺少演练动作 ${expectedOp}`);
      }
    }
  });

  await t.test('二期 R3 专项关键路径验收：凭据轮换与 blur 不清零 / 修订领先预演与 L089 / 孤儿行与满帽错误交互 / 单号口径与 390px 范围栏（1280px/390px）', async st => {
    for (const size of [viewport, mobile]) {
      const stub = createPoolStubBackend(Date.now());
      stub.addAccount({
        kind: 'dedicated',
        label: '主户-A',
        apiKey: 'okx-key-acct-a-001',
        apiSecret: 'okx-sec-a',
        passphrase: 'okx-pass-a',
        maxEwySharesOverride: 800,
        maxKoruSharesOverride: null,
        enabled: true,
      });
      stub.addAccount({
        kind: 'dedicated',
        label: '子户-B',
        apiKey: 'okx-key-acct-b-002',
        apiSecret: 'okx-sec-b',
        passphrase: 'okx-pass-b',
        maxEwySharesOverride: null,
        maxKoruSharesOverride: null,
        enabled: true,
      });

      const page = await openPage(st, browser, site, size);
      const consoleErrors = [];
      const failedResponses = [];
      /** @type {'accounts/credentials' | 'accounts/add' | 'preview/open' | null} */
      let expected409Route = null;

      page.on('console', msg => {
        if (msg.type() === 'error') {
          if (expected409Route && /status of 409/.test(msg.text())) return;
          consoleErrors.push(msg.text());
        }
      });
      page.on('response', res => {
        if (res.status() >= 400) {
          const pathname = new URL(res.url()).pathname;
          if (expected409Route === 'accounts/credentials' && res.status() === 409 && /\/exdiv-arb\/okx-koru\/accounts\/credentials$/.test(pathname)) {
            return;
          }
          if (expected409Route === 'accounts/add' && res.status() === 409 && /\/exdiv-arb\/okx-koru\/accounts\/add$/.test(pathname)) {
            return;
          }
          if (expected409Route === 'preview/open' && res.status() === 409 && /\/exdiv-arb\/okx-koru\/preview\/open$/.test(pathname)) {
            return;
          }
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });

      const rejectedRequestIds = new Set();
      const previewCloseBodies = [];
      const rotateBodies = [];
      let stateGetCount = 0;
      let holdNextStatePoll = false;
      let waitForStatePoolRev = null;
      /** @type {(() => void) | null} */
      let onWaitForStatePoolRev = null;
      /** @type {(() => void) | null} */
      let onHeldStatePollStarted = null;
      /** @type {(() => void) | null} */
      let releaseHeldStatePoll = null;

      await installCommonShellRoutes(page, rejectedRequestIds);
      await page.route(/\/api\/exdiv-arb\/okx-koru\/state$/, async route => {
        stateGetCount += 1;
        if (holdNextStatePoll) {
          holdNextStatePoll = false;
          const staleSnapshot = stub.stateView();
          onHeldStatePollStarted?.();
          await new Promise(resolve => { releaseHeldStatePoll = resolve; });
          try {
            await json(route, staleSnapshot);
          } catch {
            // L089：旧轮询已被 commit/refresh 的 AbortController 中止时忽略 fulfill 异常
          }
          return;
        }
        const snap = stub.stateView();
        await json(route, snap);
        if (waitForStatePoolRev !== null && snap.pool.summary.poolRevision >= waitForStatePoolRev) {
          waitForStatePoolRev = null;
          onWaitForStatePoolRev?.();
          onWaitForStatePoolRev = null;
        }
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/refresh$/, route => json(route, stub.stateView()));
      await page.route(/\/api\/exdiv-arb\/okx-koru\/accounts\/add$/, route => {
        const body = route.request().postDataJSON();
        const res = stub.addAccount(body);
        if (res.duplicateLabel) {
          return json(route, { code: 'account_label_duplicate', message: `标签 ${body.label} 已存在` }, 409);
        }
        if (res.poolFull) {
          return json(route, { code: 'pool_full', message: '专户池已达 16 个上限' }, 409);
        }
        return json(route, res);
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/accounts\/credentials$/, route => {
        const body = route.request().postDataJSON();
        rotateBodies.push(body);
        const res = stub.rotateCredentials(body);
        if (res.accountChanged) {
          return json(route, { code: 'okx_account_changed', message: '新凭据 UID 与原账户不一致' }, 409);
        }
        return json(route, res);
      });
      await page.route(/\/api\/(?:trade-requests\/v1\/write\/)?exdiv-arb\/okx-koru\/accounts\/update$/, route => {
        return json(route, stub.updateAccount(route.request().postDataJSON()));
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/open$/, route => {
        const res = stub.previewOpen();
        if (res.allCapped) {
          return json(route, { code: 'pool_all_capped', message: '全池已达 EWY 硬帽上限' }, 409);
        }
        return json(route, res);
      });
      await page.route(/\/api\/exdiv-arb\/okx-koru\/preview\/close$/, route => {
        const body = route.request().postDataJSON();
        previewCloseBodies.push(body);
        return json(route, stub.previewClose(body));
      });

      const assertLayout = createLayoutAsserter(page, size);

      await page.goto(site.origin + '/#/exdiv-arb/okx-koru');
      await page.getByTestId('okx-pool-row-acc-b').waitFor();

      // 1. FE-P1-1 & 凭据轮换：模拟 window.blur 不清空录入/轮换密钥，409 okx_account_changed 提示，轮换成功清零密钥
      const dedForm = page.getByTestId('okx-dedicated-form');
      await dedForm.getByLabel('OKX 专户 API Key').fill('okx-blur-keep-key');
      await dedForm.getByLabel('OKX 专户 API Secret').fill('okx-blur-keep-secret');
      await dedForm.getByLabel('OKX 专户 Passphrase').fill('okx-blur-keep-pass');
      await page.evaluate(() => { window.dispatchEvent(new Event('blur')); });
      assert.equal(await dedForm.getByLabel('OKX 专户 API Key').inputValue(), 'okx-blur-keep-key', `${size.width}px window.blur 不得清空新增 API Key`);
      assert.equal(await dedForm.getByLabel('OKX 专户 API Secret').inputValue(), 'okx-blur-keep-secret', `${size.width}px window.blur 不得清空新增 API Secret`);
      assert.equal(await dedForm.getByLabel('OKX 专户 Passphrase').inputValue(), 'okx-blur-keep-pass', `${size.width}px window.blur 不得清空新增 Passphrase`);
      await dedForm.getByRole('button', { name: '取消/清零输入' }).click();

      await page.getByTestId('okx-pool-edit-acc-b').click();
      const rotateForm = page.getByTestId('okx-pool-rotate-form-acc-b');
      await rotateForm.waitFor();
      await rotateForm.getByLabel('新 API Key').fill('okx-key-wrong-uid');
      await rotateForm.getByLabel('新 API Secret').fill('okx-rotate-secret-001');
      await rotateForm.getByLabel('新 Passphrase').fill('okx-rotate-pass-001');
      await page.evaluate(() => { window.dispatchEvent(new Event('blur')); });
      assert.equal(await rotateForm.getByLabel('新 API Key').inputValue(), 'okx-key-wrong-uid', `${size.width}px window.blur 不得清空轮换 API Key`);
      assert.equal(await rotateForm.getByLabel('新 API Secret').inputValue(), 'okx-rotate-secret-001', `${size.width}px window.blur 不得清空轮换 API Secret`);
      assert.equal(await rotateForm.getByLabel('新 Passphrase').inputValue(), 'okx-rotate-pass-001', `${size.width}px window.blur 不得清空轮换 Passphrase`);

      // 409 okx_account_changed 拒绝提示（同时涵盖 UID 不一致与并发凭据文件变更）
      expected409Route = 'accounts/credentials';
      await rotateForm.getByRole('button', { name: '验证并轮换凭据' }).click();
      await page.getByText(/真实 UID 与原账户不一致.*凭据文件在并发校验期间发生变更/).waitFor();
      assert.equal(await page.getByText(/状态冲突（409）/).count(), 0, 'okx_account_changed 不得回退通用 409 兜底');
      expected409Route = null;

      // 正确新凭据轮换成功 -> 行内 Key 掩码更新且全部轮换密钥输入框立即清零
      await rotateForm.getByLabel('新 API Key').fill('okx-key-rotated-rotb');
      await rotateForm.getByRole('button', { name: '验证并轮换凭据' }).click();
      await page.getByTestId('okx-pool-row-acc-b').getByText(/okx-…rotb/).waitFor();
      assert.equal(await rotateForm.getByLabel('新 API Key').inputValue(), '', `${size.width}px 轮换成功后新 API Key 必须清零`);
      assert.equal(await rotateForm.getByLabel('新 API Secret').inputValue(), '', `${size.width}px 轮换成功后新 API Secret 必须清零`);
      assert.equal(await rotateForm.getByLabel('新 Passphrase').inputValue(), '', `${size.width}px 轮换成功后新 Passphrase 必须清零`);
      assert.ok(rotateBodies.some(b => b.accountId === 'acc-b' && b.apiKey === 'okx-key-rotated-rotb'), '必须向 /accounts/credentials 提交正确轮换负载');
      await page.getByTestId('okx-pool-edit-form-acc-b').getByRole('button', { name: '取消编辑' }).click();

      // 2. FE-P1-3：服务端修订号领先本地旧快照 -> 预演不被静默销毁且触发单次 refresh 拉齐；随后收到更新修订号（state.rev > preview.rev）正确作废
      const revBeforeAhead = stub.stateView().pool.summary.poolRevision;
      const bumped = stub.bumpServerRevision();
      assert.equal(bumped.poolRevision, revBeforeAhead + 1);
      const alignedRefreshPromise = new Promise(resolve => {
        waitForStatePoolRev = bumped.poolRevision;
        onWaitForStatePoolRev = resolve;
      });
      const stateGetsBeforePreview = stateGetCount;
      await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
      await page.getByTestId('okx-open-preview').waitFor();
      await alignedRefreshPromise;
      assert.ok(stateGetCount > stateGetsBeforePreview, `${size.width}px 预演修订号领先时须主动触发 refresh() 拉齐页面快照`);
      await page.waitForTimeout(300);
      assert.equal(await page.getByTestId('okx-open-preview').count(), 1, `${size.width}px 拉齐至同版本快照后合法预演不得被误杀`);
      assert.ok(stateGetCount - stateGetsBeforePreview <= 2, `${size.width}px 预演对齐 refresh 须去重，不得出现无限刷新`);

      // 服务端再推进修订号（state.rev > preview.rev）并刷新 -> 旧预演必须自动作废清空
      stub.bumpServerRevision();
      await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
      await page.getByTestId('okx-open-preview').waitFor({ state: 'detached' });

      // L089：迟到的旧轮询响应不得覆盖刚提交的新状态（停用子户-B）
      const pollStartedPromise = new Promise(resolve => { onHeldStatePollStarted = resolve; });
      holdNextStatePoll = true;
      await pollStartedPromise;
      await page.getByTestId('okx-pool-toggle-acc-b').click();
      await page.getByTestId('okx-pool-row-acc-b').getByText('已停用').waitFor();
      releaseHeldStatePoll?.();
      await page.waitForTimeout(300);
      assert.equal(await page.getByTestId('okx-pool-row-acc-b').getByText('已停用').count(), 1, `${size.width}px L089 迟到旧轮询不得覆盖刚提交的停用状态`);
      await page.getByTestId('okx-pool-toggle-acc-b').click();
      await page.getByTestId('okx-pool-row-acc-b').getByText('健康就绪').waitFor();

      // 3. FE-P2-2 / FE-P2-3 / FE-P2-4 / FE-P2-5：单号调仓 KPI、平仓全池盈亏口径、排除 attention 平仓上限、ClosePreviewBox 自定义 800 股硬帽与 390px 范围栏高度
      stub.setAccountPatchForTest('acc-a', {
        positionStatus: 'open',
        ewyQty: '850',
        ewyAvgPx: '100.00',
        koruQty: '500',
        koruAvgPx: '49.800',
        driftPct: -13.33,
        deltaEwyShares: '-100',
      });
      stub.setAccountPatchForTest('acc-b', {
        positionStatus: 'attention',
        ewyQty: '660',
        ewyAvgPx: '100.00',
        koruQty: '400',
        koruAvgPx: '49.800',
        hasUncertainOrder: true,
        attentionReason: '子户-B 对冲未齐待核',
      });
      await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
      await page.getByTestId('okx-close-panel').getByText(/存在 1 个待核（attention）账户，全池平仓将自动跳过，请逐号核单\/修复/).waitFor();
      await assertLayout('含多账户范围栏与待核提示', {
        expectWideTables: ['.exdiv-okx-pool-table'],
        checkMobileControls: true,
      });

      // 390px 显式核验所有 .exdiv-okx-scope-bar .exdiv-field 高度合理（不被 flex-basis:200px 撑到 ~200px）
      if (size.width <= 640) {
        const scopeHeights = await page.evaluate(() =>
          [...document.querySelectorAll('.exdiv-okx-scope-bar .exdiv-field')].map(el => el.getBoundingClientRect().height),
        );
        assert.ok(scopeHeights.length >= 2, '390px 移动端须存在多个 .exdiv-okx-scope-bar .exdiv-field');
        for (const h of scopeHeights) {
          assert.ok(h > 0 && h <= 120, `390px .exdiv-okx-scope-bar .exdiv-field 高度应 <= 120px，实得 ${h.toFixed(1)}px`);
        }
      }

      // FE-P2-2：调仓范围选单号 acc-a -> 下方 3 张 KPI 切换为单号实时口径（目标 $75000 / 当前 $85000 / 建议减多 -100 股）
      await page.getByTestId('okx-rebalance-scope-select').selectOption('acc-a');
      const rebKpis = page.getByTestId('okx-rebalance-kpis');
      await rebKpis.getByText(/单号指数偏离方向（主户-A/).waitFor();
      await rebKpis.getByText('建议减多 EWY').waitFor();
      await rebKpis.getByText('$75000 / $85000').waitFor();
      await rebKpis.getByText(/股数：-100 股（仅操作 主户-A EWY/).waitFor();

      // FE-P2-3 & FE-P2-5：全池平仓排除 attention 上限 850 股；输入 900 拦截；输入 30 预演余仓 820 股按自定义硬帽 800 显「缓冲带」；输入 850 自动 fullClose=true
      const closePanel = page.getByTestId('okx-close-panel');
      await closePanel.getByLabel('退出方式').selectOption('qty');
      await closePanel.getByLabel('EWY 平仓股数（≤ 850）').waitFor();
      await closePanel.getByLabel('EWY 平仓股数（≤ 850）').fill('900');
      await closePanel.getByRole('button', { name: '预演只减平仓' }).click();
      await page.getByText('EWY 平仓股数不能超过当前可平持仓（850 股）').waitFor();

      await closePanel.getByLabel('EWY 平仓股数（≤ 850）').fill('30');
      await closePanel.getByRole('button', { name: '预演只减平仓' }).click();
      const closeAllocTable = page.getByTestId('okx-close-alloc-table');
      await closeAllocTable.waitFor();
      await closeAllocTable.getByText('820 股', { exact: true }).waitFor();
      await closeAllocTable.getByText('缓冲带', { exact: true }).waitFor();
      await page.getByTestId('okx-close-preview').getByRole('button', { name: '放弃预览' }).click();

      await closePanel.getByLabel('EWY 平仓股数（≤ 850）').fill('850');
      await closePanel.getByRole('button', { name: '预演只减平仓' }).click();
      await page.getByTestId('okx-close-preview').waitFor();
      assert.equal(previewCloseBodies.at(-1)?.fullClose, true, `${size.width}px 全池平仓输入等于排除 attention 后的上限 850 股须自动切 fullClose=true`);
      await page.getByTestId('okx-close-preview').getByRole('button', { name: '放弃预览' }).click();

      // FE-P2-2：平仓面板选中单号时，盈亏与手续费标签显式标示全池口径
      await page.getByTestId('okx-close-scope-select').selectOption('acc-a');
      await closePanel.getByText(/全池已实现盈亏：/).waitFor();
      await closePanel.getByText(/全池累计手续费：/).waitFor();

      // 4. FE-P1-2 / FE-P1-4 / 错误提示交互：全池满帽 + pool_all_capped / account_label_duplicate / pool_full + 孤儿行禁用编辑与停用
      stub.setAccountPatchForTest('acc-a', {
        positionStatus: 'open',
        ewyQty: '800',
        koruQty: '533.33',
      });
      stub.setAccountPatchForTest('acc-b', {
        positionStatus: 'open',
        ewyQty: '935',
        koruQty: '623.33',
        hasUncertainOrder: false,
        attentionReason: null,
      });
      await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
      await page.getByTestId('okx-account-panel').getByText('全池已满帽（2/2 户达硬帽）').waitFor();
      await page.getByTestId('okx-pool-overview').getByText('就绪 0 · 满帽 2 · 待核 0').waitFor();
      await page.getByTestId('okx-open-panel').getByText('当前已启用账户均已达 40× 甜点硬帽').waitFor();

      // 409 pool_all_capped
      expected409Route = 'preview/open';
      await page.getByTestId('okx-open-panel').getByRole('button', { name: '预演开仓' }).click();
      await page.getByText(/所有已启用账户均已达到 EWY/).waitFor();
      assert.equal(await page.getByText(/状态冲突（409）/).count(), 0, 'pool_all_capped 不得回退通用 409');
      expected409Route = null;

      // 409 account_label_duplicate
      await dedForm.getByLabel('账户标签').fill('主户-A');
      await dedForm.getByLabel('OKX 专户 API Key').fill('okx-key-new-label-dup');
      await dedForm.getByLabel('OKX 专户 API Secret').fill('okx-sec-new-label-dup');
      await dedForm.getByLabel('OKX 专户 Passphrase').fill('okx-pass-new-label-dup');
      expected409Route = 'accounts/add';
      await dedForm.getByRole('button', { name: '验证并加入账户池' }).click();
      await page.getByText(/账户标签与池内现有账户重名/).waitFor();
      expected409Route = null;

      // 409 pool_full
      await dedForm.getByLabel('账户标签').fill('第17专户');
      await dedForm.getByLabel('OKX 专户 API Key').fill('okx-key-pool-full');
      expected409Route = 'accounts/add';
      await dedForm.getByRole('button', { name: '验证并加入账户池' }).click();
      await page.getByText(/OKX 独立专户数量已达池容量上限（最多 16 个专户）/).waitFor();
      expected409Route = null;
      await dedForm.getByRole('button', { name: '取消/清零输入' }).click();

      // FE-P1-4：孤儿残仓行（canEdit: false）禁用行内编辑与停用按钮并展示 editBlockedReason
      stub.addOrphanAccount();
      await page.getByTestId('okx-market-panel').getByRole('button', { name: '刷新盘口与指数' }).click();
      await page.getByTestId('okx-pool-row-orphan-uid-9999').waitFor();
      const orphanEditBtn = page.getByTestId('okx-pool-edit-orphan-uid-9999');
      const orphanToggleBtn = page.getByTestId('okx-pool-toggle-orphan-uid-9999');
      const orphanRepairBtn = page.getByTestId('okx-pool-repair-orphan-uid-9999');
      assert.equal(await orphanEditBtn.isDisabled(), true, `${size.width}px 孤儿残仓行编辑按钮必须禁用`);
      assert.equal(await orphanToggleBtn.isDisabled(), true, `${size.width}px 孤儿残仓行启停按钮必须禁用`);
      assert.equal(await orphanEditBtn.getAttribute('title'), '凭据失效的孤儿残仓仅支持核单/人工交接');
      assert.equal(await orphanToggleBtn.getAttribute('title'), '凭据失效的孤儿残仓仅支持核单/人工交接');
      assert.equal(await orphanRepairBtn.isDisabled(), false, `${size.width}px 孤儿残仓行修复/交接按钮必须保持可用`);

      await assertLayout('R3 专项关键路径验收终态', {
        expectWideTables: ['.exdiv-okx-pool-table'],
        checkMobileControls: true,
      });

      assert.deepEqual(failedResponses, [], `${size.width}px R3 专项验收不得出现意外 HTTP 4xx/5xx`);
      assert.deepEqual(consoleErrors, [], `${size.width}px R3 专项验收不得出现 console.error`);
    }
  });
});
