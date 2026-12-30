// 跨所资金费套利监控页（#/funding-arb）真实无头 Chrome 双视口（1280×800 & 390×844）与严格 CSP 验收。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createFundingArbFeed } from '../../src/funding-arb/feed.ts';
import { fundingArbHttp, fundingArbViews } from '../../src/funding-arb/http.ts';
import { legIdentity } from '../../src/funding-arb/tracking.ts';
import { openFundingArbStore } from '../../src/funding-arb/store.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor } from '../../src/funding-arb/types.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close().catch(() => {});
});

function marketProgress() {
  const day = 86_400_000;
  const archive = new Map();
  function add(exchange, symbol, state, remaining, covered30d = false, boundary = null, deepDays = null) {
    archive.set(`${exchange}:${symbol}`, {
      exchange, state, remaining: remaining * day, covered30d, boundary,
      deepRemaining: boundary ? 0 : deepDays == null ? null : deepDays * day,
      gap: state === 'error', records: covered30d ? 400 : (32 - remaining) * 3,
    });
  }
  add('binance', 'CAPUSDT', 'idle', 0, true, 'listing');
  add('binance', 'PENDUSDT', 'active', 24);
  add('binance', 'BTCUSDT', 'pending', 32);
  add('binance', 'SHORTUSDT', 'idle', 0, false, 'listing');
  add('bybit', 'CAPUSDT', 'waiting', 0, true);
  add('bybit', 'PENDUSDT', 'error', 0); // 近期查完，刷新失败，缺结算记录，同时进入三个集合。
  add('bybit', 'SHORTUSDT', 'waiting', 32);
  archive.get('bybit:PENDUSDT').short = 'missing';
  archive.get('bybit:SHORTUSDT').recheck = true;
  archive.get('binance:SHORTUSDT').short = 'new';
  add('kraken', 'PF_XBTUSD', 'idle', 0, true, 'listing');
  add('lighter', 'CAP', 'waiting', 24);
  // 其余合约只在目录内，覆盖超过旧缓存上限的场所和不支持的计价币。
  for (let i = 0; i < 512; i++) {
    if (i < 384) add('gate', `G${i}_USDT`, 'idle', 0, true, i < 128 ? 'limit' : 'listing');
    else add('gate', `G${i}_USDT`, i === 384 ? 'active' : 'waiting', 0, true, null, 48);
  }
  for (let i = 0; i < 64; i++) add('okx', `O${i}-USDT-SWAP`, 'idle', 0, true, 'listing');
  add('okx', 'ABC-USD-SWAP', 'unsupported', 32);
  for (let i = 0; i < 16; i++) add('bitget', `B${i}USDT`, i ? 'waiting' : 'unavailable', 32);
  return { legs: new Map(), archive, diagnostics: true, venues: new Map([
    ['binance', { speed: 24 * day / 120_000, cooldownUntil: 0, stalled: false }],
    ['gate', { speed: null, deepSpeed: 48 * day / 60_000, cooldownUntil: 0, stalled: false }],
  ]) };
}

async function startFundingArbSite(t, size, fundingProgress = marketProgress, { alertOutboxAvailable = true } = {}) {
  const clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  const latestBucket = fundingArbBucketFloor(clock);
  const sentTests = [];
  const disconnected = new Set();
  const diagnostics = mockIssues(clock);
  let feedRef;

  const site = await serve(t, async h => {
    // 预置 24 小时 15m 历史桶（96 点）+ 1 条自选 CAP（Bybit / Binance -> 更优腿 Lighter）
    const seed = openFundingArbStore({ dir: h.dir, now: () => clock, asyncHydrate: false, log: () => {} });
    for (let i = 95; i >= 1; i--) {
      const bt = latestBucket - i * FUNDING_ARB_STEP_MS;
      const wave = Math.sin(i / 6) * 0.015;
      seed.recordBuckets([
        { assetKey: 'crypto:CAP', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'binance', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), bid: 0.4122 + wave / 100, ask: 0.4124 + wave / 100, bidAskAt: bt, annRate: 0.82 + wave, rate: (0.82 + wave) / 1095, intervalH: 8, spreadBps: 3.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
        { assetKey: 'crypto:CAP', venue: 'bybit', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'bybit', contractSymbol: 'CAPUSDT', quoteCurrency: 'USDT', scaled: false }), bid: 0.4119 + wave / 100, ask: 0.4121 + wave / 100, bidAskAt: bt, annRate: 0.14 + wave * 0.3, rate: (0.14 + wave * 0.3) / 1095, intervalH: 8, spreadBps: 4.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 5.5 },
        { assetKey: 'crypto:CAP', venue: 'lighter', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'lighter', contractSymbol: 'CAP', quoteCurrency: 'USDC', scaled: false }), bid: 0.4119 + wave / 100, ask: 0.4121 + wave / 100, bidAskAt: bt, annRate: -0.08 + wave * 0.2, rate: (-0.08 + wave * 0.2) / 8760, intervalH: 1, spreadBps: 4.5, spread1kBps: null, spread100kBps: null, takerFeeBps: 2 },
        { assetKey: 'crypto:BTC', venue: 'kraken', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'kraken', contractSymbol: 'PF_XBTUSD', quoteCurrency: 'USD', scaled: false }), bid: 95000, ask: 95010, bidAskAt: bt, annRate: 0.0876, rate: 0.00001, intervalH: 1, spreadBps: 1, spread1kBps: null, spread100kBps: null, takerFeeBps: null },
        { assetKey: 'crypto:BTC', venue: 'binance', identity: legIdentity({ assetKey: 'crypto:BTC', venue: 'binance', contractSymbol: 'BTCUSDT', quoteCurrency: 'USDT', scaled: false }), bid: 95005, ask: 95008, bidAskAt: bt, annRate: 0.27375, rate: 0.00025, intervalH: 8, spreadBps: 0.3, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
        { assetKey: 'crypto:CAP', venue: 'variational', identity: legIdentity({ assetKey: 'crypto:CAP', venue: 'variational', contractSymbol: 'CAP', quoteCurrency: 'USDC', scaled: false }), bid: 0.4119 + wave / 100, ask: 0.4121 + wave / 100, bidAskAt: bt, annRate: 0.11 + wave * 0.2, rate: (0.11 + wave * 0.2) / 8760, intervalH: 1, spreadBps: 4.0, spread1kBps: 5.0, spread100kBps: 14.0, takerFeeBps: 0 },
      ], bt);
    }
    seed.saveWatchlist({
      assetKey: 'crypto:CAP',
      longVenue: 'bybit',
      shortVenue: 'binance',
      note: '浏览器验收主仓',
      alertEnabled: true,
      minGapAnnPct: 20,
      openSpreadTargetBps: 10,
      closeSpreadTargetBps: -5,
    }, clock - 3_600_000);
    seed.close();

    const feed = createFundingArbFeed({
      dir: h.dir,
      now: () => clock,
      asyncHydrate: false,
      perpetual: () => ({
        fundingIssues: diagnostics.fundingIssues,
        retryFunding: diagnostics.retryFunding,
        running: () => true,
        venueOnline: exchange => !disconnected.has(exchange),
        liveQuotes: () => [
          { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.82 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.4125, ask: 0.4127, mark: 0.4126, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.14 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.4119, ask: 0.4121, mark: 0.4120, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.00055, takerFeeAt: clock - 2_000, takerFeeSource: 'bybit-standard' },
          { exchange: 'lighter', symbol: 'CAP', base: 'CAP', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: -0.08 / 8760, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 0.4118, ask: 0.4120, mark: 0.4119, bidAskAt: clock - 1_000, markAt: clock - 1_000, takerFeeRate: 0.0002, takerFeeAt: clock - 2_000, takerFeeSource: 'lighter-standard' },
          { exchange: 'kraken', symbol: 'PF_XBTUSD', base: 'BTC', quoteCurrency: 'USD', assetClass: 'crypto', fundingRate: 0.00001, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 95_000, ask: 95_010, mark: 95_005, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.00025, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 95_005, ask: 95_008, mark: 95_006, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'bybit', symbol: 'PENDUSDT', base: 'PEND', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.00001, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 1.0, ask: 1.0004, mark: 1.0002, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'binance', symbol: 'PENDUSDT', base: 'PEND', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 1.0, ask: 1.0004, mark: 1.0002, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'bybit', symbol: 'SHORTUSDT', base: 'SHORT', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.00001, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 2.0, ask: 2.0008, mark: 2.0004, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'binance', symbol: 'SHORTUSDT', base: 'SHORT', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0003, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 2.0, ask: 2.0008, mark: 2.0004, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        ].filter(q => !disconnected.has(q.exchange)),
        fundingProgress,
        async fundingHistory({ pairs }) {
          // 已结算净年化为 70%（Lighter / Binance）、40%（Bybit / Binance），与本地及实时费差明显不同；
          // PEND 处于后台回补中，SHORT 为新上线且已完成回补但不足 24h。
          const legs = {};
          const coverage = { from: clock - 8 * 86_400_000, to: clock };
          for (const key of new Set(pairs.flatMap(pair => [pair.longKey, pair.shortKey]))) {
            const [exchange, symbol] = key.split(':');
            if (symbol === 'PENDUSDT') {
              legs[key] = { key, exchange, symbol, identity: key, status: 'pending', fetchedAt: null, coverage: null, records: [], error: '', backfillComplete: false };
              continue;
            }
            if (symbol === 'SHORTUSDT') {
              const shortCov = { from: clock - 8 * 3_600_000, to: clock };
              legs[key] = {
                key, exchange, symbol, identity: key, status: 'ready', fetchedAt: clock, coverage: shortCov,
                records: [{ time: shortCov.from, rate: 0.0001 }, { time: clock, rate: 0.0001 }],
                error: '', backfillComplete: true,
              };
              continue;
            }
            const hours = ['lighter', 'kraken'].includes(exchange) ? 1 : 8;
            const ann = exchange === 'binance' ? 0.60 : exchange === 'lighter' ? -0.10 : 0.20;
            const records = [];
            for (let time = coverage.from; time <= clock; time += hours * 3_600_000) {
              records.push({ time, rate: ann * hours / 8760 });
            }
            legs[key] = { key, exchange, symbol, identity: key, status: 'ready', fetchedAt: clock, coverage, records, error: '' };
          }
          return { schemaVersion: 1, generatedAt: clock, legs };
        },
      }),
      varDirectory: () => ({
        fetchedAt: clock - 2_000,
        rows: [{
          listing: {
            ticker: 'CAP',
            symbol: 'CAP',
            name: 'Cap Protocol',
            category: 'crypto',
            contractType: 'perpetual',
            markPrice: '0.4120',
            volume24hUsd: 18_500_000,
            longOiUsd: 2_400_000,
            shortOiUsd: 2_100_000,
            totalOiUsd: 4_500_000,
            fundingAnnualized: 0.11,
            fundingIntervalS: 3600,
            spreadBaseBps: 4.0,
            spread1kBps: 5.0,
            spread100kBps: 14.0,
            quoteUpdatedAt: clock - 2_000,
          },
          marketStatus: 'open',
          livePrice: { state: 'live', markPrice: 0.4120, indexPrice: 0.4121, at: clock - 2_000, receivedAt: clock - 1_500, driftBps: 2.0 },
          quotes: {
            updatedAt: clock - 2_000,
            base: { bid: '0.4119', ask: '0.4121', spreadBps: 4.0 },
            size1k: { bid: '0.41185', ask: '0.41205', spreadBps: 5.0 },
            size100k: { bid: '0.4116', ask: '0.4122', spreadBps: 14.0 },
          },
        }],
      }),
      enableExternalFallback: false,
      alertRobotName: '测试告警机器人',
      alertOutboxAvailable,
      alertNotify: () => alertOutboxAvailable,
      alertSendTest: async text => { sentTests.push(text); },
      log: () => {},
    });
    feedRef = feed;
    t.after(() => feed.close());
    await feed.sampleOnce();

    return {
      moduleHttp: registerModuleHttp([fundingArbHttp({
        fundingIssues: query => feed.fundingIssues(query),
        retryFunding: body => feed.retryFunding(body),
        state: (q, opts) => feed.stateView(q, opts),
        detail: (k, opts) => feed.detailView(k, opts),
        refresh: s => feed.refreshNow(s),
        saveWatchlist: i => feed.saveWatchlist(i),
        deleteWatchlist: id => feed.deleteWatchlist(id),
        alertsView: () => feed.alertsView(),
        saveAlerts: b => feed.saveAlerts(b),
        testAlert: () => feed.testAlert(),
      })]),
      shell: () => ({ modules: { fundingArb: true, nativeSpread: true }, monitor: {} }),
    };
  });

  const page = await openPage(t, browser, site, size);
  await page.clock.setFixedTime(new Date(clock));
  return { site, page, sentTests, feed: feedRef, diagnostics, disconnected };
}

async function captureFundingArb(page, name) {
  if (!process.env.TP_FUNDING_ARB_SHOTS) return;
  await page.screenshot({
    path: join(process.env.TP_FUNDING_ARB_SHOTS, `${name}-${page.viewportSize().width}.png`),
    fullPage: true,
    caret: 'initial', // Playwright 默认隐藏插入符会在输入框留下空 style 属性。
    animations: 'disabled',
  });
}

async function assertCleanLayout(page, label) {
  const stats = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: [...document.querySelectorAll('.funding-arb-page [style]')].filter(el => !el.classList.contains('svg-plot-tooltip')).length,
  }));
  assert.equal(stats.overflowX, 0, `${label} 不得出现整页横向溢出（overflowX=${stats.overflowX}）`);
  assert.equal(stats.inlineStyles, 0, `${label} 业务 DOM 不得出现内联 style=`);
}

// 明细只在点击后加载。用不同的近期失败、旧档缺口、空窗和查询边界检验各入口是否传对范围。
const issuesUrl = /\/api\/funding-arb\/backfill\?/;
function mockIssues(at) {
  const hour = 3_600_000;
  const requests = [], retries = [];
  const token = 'a1a0db25-b10d-4efc-933c-9e6dc0d3ccba';
  const template = {
    venue: 'bybit', symbol: 'PENDUSDT', base: 'PEND', listedAt: null, from: at - 768 * hour, to: at, limited: false,
    failures: [], gaps: [], gapTotal: 0, gapPage: 1, gapPages: 1, active: false,
  };
  function fundingIssues(query) {
    requests.push(query);
    const gapPage = query.gapPage ?? 1;
    const gaps = gapPage === 1 ? Array.from({ length: 5 }, (_, i) => ({
      from: at - (42 + i * 48) * hour, to: at - (26 + i * 48) * hour, interval: 8 * hour, count: 3,
      reason: i ? '多次复查仍未补齐，可能受接口可查范围限制' : '修复读取失败，等待重试',
      checks: i + 1, nextAt: at + hour,
    })) : [{ from: at - 900 * hour, to: at - 800 * hour, interval: null, count: null,
      reason: '旧档待接回，暂缓修复', checks: null, nextAt: null }];
    const missing = { ...template, short: 'missing', gapTotal: 6, gapPage, gapPages: 2, gaps,
      failures: [{ stage: '缺口修复', reason: '交易所限流 · HTTP 429', count: 3, nextAt: at + hour,
        token: retries.length ? null : token, queued: !!retries.length }] };
    const listed = { ...template, venue: 'binance', symbol: 'SHORTUSDT', base: 'SHORT', listedAt: at - 8 * hour,
      from: at - 8 * hour, short: 'new' };
    const number = query.page;
    const items = query.filter === 'recheck' ? [{ ...template, symbol: 'SHORTUSDT', base: 'SHORT', recheck: '最近窗口尚无新结算' }]
      : query.filter === 'limited' ? Array.from({ length: 10 }, (_, i) => {
        const base = 'G' + ((number - 1) * 10 + i);
        return { ...template, venue: 'gate', symbol: base + '_USDT', base, limited: true, probeAt: at + 24 * hour };
      }) : query.filter === 'short' && query.venue === 'all' ? [listed, missing]
      : query.filter === 'new' || query.venue === 'binance' ? [listed] : [missing];
    const total = query.filter === 'limited' ? 128 : items.length;
    return { at, total, page: number, pages: Math.ceil(total / 10), items,
      breakdown: { scanned: 582, scannedWithout30d: 2, shortReasons: { new: 1, missing: 1, limit: 0, stale: 0, unknown: 0 } } };
  }
  function retryFunding(input) {
    retries.push(input);
    return { queued: true, nextAt: at + hour };
  }
  return { requests, retries, token, fundingIssues, retryFunding };
}

describe('funding-arb browser acceptance', { concurrency: 2 }, () => {
  test('断网恢复首包前保留灰行，旧报价不能选腿或恢复测算', async t => {
    const { site, page } = await startFundingArbSite(t, viewport);
    await page.goto(`${site.origin}/#/funding-arb/crypto/CAP`);
    const table = page.getByRole('region', { name: '12 所横向对比矩阵' });
    const lighter = table.getByRole('row').filter({ hasText: 'Lighter' });
    const kpi = page.locator('.funding-arb-kpi-grid');
    await kpi.waitFor();
    await page.context().setOffline(true);
    await lighter.getByText('网络离线').waitFor();
    const held = await nextRequest(page, '**/api/funding-arb/detail*');
    await page.context().setOffline(false);
    const firstRead = await held.taken;
    try {
      await lighter.getByText('正在核对行情').waitFor({ timeout: 4000 });
      assert.equal(await table.locator('tr[aria-disabled=true]').count(), 4);
      assert.equal(await table.locator('button:enabled').count(), 0);
      assert.ok(await page.getByRole('button', { name: '互换方向' }).isDisabled());
      assert.equal(await kpi.count(), 0);
    } finally {
      await firstRead.continue();
    }
    await kpi.waitFor();
    assert.equal(await table.locator('tr[aria-disabled=true]').count(), 0);
  });

  for (const size of [viewport, mobile]) test(`矩阵断线保留灰行，禁用选腿与测算，恢复后不重复 ${size.width}`, async t => {
    const { site, page, feed, disconnected } = await startFundingArbSite(t, size);
    await page.goto(`${site.origin}/#/funding-arb/crypto/CAP`);
    const table = page.getByRole('region', { name: '12 所横向对比矩阵' });
    const lighter = table.getByRole('row').filter({ hasText: 'Lighter' });
    const buy = page.getByLabel('详情做多场所');
    const sell = page.getByLabel('详情做空场所');
    await lighter.waitFor();
    await buy.selectOption('lighter');
    await page.locator('.funding-arb-kpi-grid').waitFor();
    const original = await table.locator('tbody tr strong:first-child').allTextContents();
    const position = await lighter.evaluate(row => row.rowIndex);
    const refresh = async () => {
      await feed.sampleOnce();
      await page.getByRole('button', { name: '刷新详情' }).click();
    };
    disconnected.add('lighter');
    disconnected.add('bybit');
    await refresh();
    await lighter.getByText('行情连接中断').waitFor();
    assert.equal(await lighter.evaluate(row => row.rowIndex), position);
    assert.equal(await table.locator('tbody tr').count(), 4);
    assert.equal(await table.locator('tr[aria-disabled=true]').count(), 2);
    assert.equal(await lighter.locator('button:disabled').count(), 2);
    assert.doesNotMatch(await lighter.innerText(), /%|0\.4118/);
    assert.equal(await buy.inputValue(), 'lighter');
    for (const select of [buy, sell]) assert.equal(await select.locator('option[value=lighter]:disabled').count(), 1);
    assert.ok(await page.getByRole('button', { name: '互换方向' }).isDisabled());
    assert.equal(await page.locator('.funding-arb-kpi-grid').count(), 0);
    await page.getByText(/所选场所行情暂不可用/).waitFor();
    await assertCleanLayout(page, '暂停场所');
    await table.scrollIntoViewIfNeeded();
    await captureFundingArb(page, 'paused');
    await page.reload();
    await lighter.getByText('行情连接中断').waitFor();
    assert.equal(await table.locator('tbody tr').count(), 4);
    disconnected.clear();
    await refresh();
    await lighter.locator('button:enabled').first().waitFor();
    assert.equal(await table.locator('tr[aria-disabled=true]').count(), 0);
    assert.deepEqual(await table.locator('tbody tr strong:first-child').allTextContents(), original);
    assert.equal(await lighter.count(), 1);
    await assertCleanLayout(page, '行情恢复');
  });
  for (const size of [viewport, mobile]) test(`#234 行情队列不可用时保留机器人名称并禁用测试卡片 ${size.width}`, async t => {
    const { site, page, sentTests } = await startFundingArbSite(t, size, marketProgress, { alertOutboxAvailable: false });
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('button', { name: '飞书告警设置' }).click();
    const panel = page.getByRole('region', { name: '飞书监控与告警设置' });
    await panel.getByText(/已配置「测试告警机器人」，告警队列不可用/).waitFor();
    assert.ok(await panel.getByRole('button', { name: '发送测试卡片' }).isDisabled());
    assert.doesNotMatch(await panel.innerText(), /未配置行情监控飞书机器人/);
    assert.equal(sentTests.length, 0);
    await assertCleanLayout(page, '告警队列不可用');
    if (process.env.TP_ALERT_PANEL_SHOTS) {
      await panel.screenshot({ path: join(process.env.TP_ALERT_PANEL_SHOTS, `funding-arb-${size.width}.png`) });
    }
  });

  for (const size of [viewport, mobile]) test(`Kraken 跨计价复盘 ${size.width}：已结算费率差可核对与换向`, async t => {
    const { site, page } = await startFundingArbSite(t, size);
    await page.goto(`${site.origin}/#/funding-arb/crypto/BTC`);
    const replay = page.locator('.funding-arb-replay');
    const chart = replay.locator('svg[aria-label="累计已结算资金费率差 (%)"]');
    await chart.waitFor();
    // 从昨日 10:15 到今日 10:00（含），Binance 结算 3 次，Kraken 结算 24 次。
    await replay.getByText('末次采样 +0.109589%').waitFor();
    assert.match(await replay.innerText(), /跨计价币仅显示费率差/);
    assert.doesNotMatch(await replay.innerText(), /模拟净额|\(U\)/);
    await chart.press('End');
    await replay.getByText(/累计费率差 \+0\.109589%/).waitFor();
    await chart.press('Escape');
    await assertCleanLayout(page, '跨计价复盘');
    if (process.env.TP_FUNDING_ARB_SHOTS) {
      await replay.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, `kraken-replay-${size.width}.png`), caret: 'initial' });
    }
    await page.getByRole('button', { name: '互换方向' }).click();
    await replay.getByText('末次采样 -0.109589%').waitFor();
  });

  for (const size of [viewport, mobile]) test(`回补明细 ${size.width}：按需、竞态、分类、两层分页与单份重试`, async t => {
    const { site, page, diagnostics: { requests, retries, token } } = await startFundingArbSite(t, size);
    await page.goto(`${site.origin}/#/funding-arb`);
    const panel = page.getByRole('region', { name: '全市场回补进度' });
    const issues = panel.locator('.funding-arb-issues');
    const open = name => panel.getByRole('button', { name, exact: true }).click();
    await panel.waitFor();
    assert.deepEqual(requests, []);
    await open('全市场 失败重试 1');
    await issues.getByText(/交易所限流 · HTTP 429/).waitFor();
    assert.deepEqual(requests.at(-1), { venue: 'all', filter: 'failed', page: 1 });
    assert.match(await issues.innerText(), /PEND · Bybit[\s\S]*PENDUSDT[\s\S]*连续失败 3 次[\s\S]*最早重试 2026-12-15 11:00:00/);
    await assertCleanLayout(page, '失败明细');
    if (process.env.TP_FUNDING_ARB_SHOTS) {
      await issues.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, `issues-${size.width}.png`), caret: 'initial' });
    }
    const retryName = '重试 Bybit PENDUSDT 缺口修复';
    const conflict = await nextRequest(page, '**/api/funding-arb/backfill/retry');
    await open(retryName);
    const rejected = await conflict.taken;
    await json(rejected, { code: 'conflict' }, 409);
    await issues.getByText(/合约或任务状态已变化/).waitFor();
    const network = await nextRequest(page, '**/api/funding-arb/backfill/retry');
    await open(retryName);
    const lost = await network.taken;
    const { requestId } = lost.request().postDataJSON();
    assert.notEqual(requestId, rejected.request().postDataJSON().requestId);
    assert.equal(lost.request().headers()['x-pa-executor'], '1');
    assert.ok(requestId && await panel.getByRole('button', { name: retryName }).isDisabled());
    await lost.abort('failed');
    await issues.getByText(/排队结果未知/).waitFor();
    await open(retryName);
    await issues.getByText('已排队', { exact: true }).waitFor();
    assert.deepEqual(retries, [{ venue: 'bybit', symbol: 'PENDUSDT', token, requestId }]);
    await open('Bybit 失败重试 1');
    await issues.getByText('已排队', { exact: true }).waitFor();
    assert.deepEqual(requests.at(-1), { venue: 'bybit', filter: 'failed', page: 1 });
    await open('Bybit 缺口 1');
    await issues.getByText(/预计缺失 2026-12-13 16:00:00 至 2026-12-14 08:00:00 · 3 笔 · 每 8 小时/).waitFor();
    assert.match(await issues.innerText(), /待修复 6 段[\s\S]*已复查 2 次/);
    await open('下一页');
    await issues.getByText('旧档待接回，暂缓修复').waitFor();
    assert.deepEqual(requests.at(-1), { venue: 'bybit', filter: 'gaps', page: 1, symbol: 'PENDUSDT', gapPage: 2 });
    assert.doesNotMatch(await issues.innerText(), /预计缺失|\d+ 笔/);
    await open('返回合约列表');
    await issues.getByText('待修复 6 段').waitFor();
    await open('全市场 30 天不足 2');
    await issues.getByText(/近期已查 582 份，其中 2 份/).waitFor();
    await open('上市未满 30 天 1');
    await issues.getByText('SHORTUSDT').waitFor();
    assert.deepEqual(requests.at(-1), { venue: 'all', filter: 'new', page: 1 });
    assert.equal(await issues.locator('article').count(), 1);
    await assertCleanLayout(page, '历史不足');
    const held = await nextRequest(page, issuesUrl);
    await open('结算记录缺失 1');
    const old = await held.taken;
    await open('Bybit 空窗复查 1');
    await issues.getByText('最近窗口尚无新结算').waitFor();
    await lateReply(old, { at: 0, total: 0, page: 1, pages: 1, items: [] });
    assert.equal(await issues.getByRole('button', { name: /重试/ }).count(), 0);
    assert.match(await issues.innerText(), /最近窗口尚无新结算/);
    await open('Gate 接口受限 128');
    await issues.getByText('G0_USDT').waitFor();
    await open('下一页');
    await issues.getByText('G10_USDT').waitFor();
    assert.deepEqual(requests.at(-1), { venue: 'gate', filter: 'limited', page: 2 });
    await open('关闭明细');
    assert.equal(await issues.count(), 0);
  });

  test('桌面 1280×800：总览筛选、自选 CRUD、更优腿详情走势、已结算核验、飞书告警与严格 CSP', async t => {
    const { site, page, sentTests, feed } = await startFundingArbSite(t, viewport);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();
    const presetBar = page.getByRole('group', { name: '精选与全市场切换' });
    assert.equal(await presetBar.getByRole('button', { name: '精选：高FDV低波强流动', exact: true }).getAttribute('aria-pressed'), 'true');
    await presetBar.getByRole('button', { name: '全市场', exact: true }).click();
    const tabs = page.getByRole('navigation', { name: '资金费套利工作区' });
    const market = tabs.getByRole('button', { name: '机会榜' });
    const watch = tabs.getByRole('button', { name: /^自选/ });
    const best = page.locator('.funding-arb-market tbody tr', { hasText: 'CAP' }).first();
    await best.waitFor();
    assert.match(await best.innerText(), /Bybit[\s\S]*Binance/);
    const amounts = best.locator('.funding-arb-returns');
    assert.match(await amounts.innerText(), /资金费 \+3\.29 U[\s\S]*成本 3\.27 U/);
    assert.match(await amounts.innerText(), /维持当前\s+0\.00 U[\s\S]*回归零\s+\+1\.46 U[\s\S]*历史均值\s+\+0\.72 U/);
    assert.equal(new Set(await amounts.locator('strong').allTextContents()).size, 3);
    if (process.env.TP_FUNDING_ARB_SHOTS) await best.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, 'row-1280.png'), caret: 'initial' });
    assert.equal(await page.getByLabel('机会榜排序').inputValue(), 'netDesc');
    const progress = page.getByRole('region', { name: '全市场回补进度' });
    assert.equal(await progress.locator('#funding-arb-backfill-detail tr').count(), 12);
    const binance = progress.getByRole('row', { name: /Binance/ });
    assert.match(await binance.innerText(), /50%[\s\S]*2\/4[\s\S]*剩 2[\s\S]*约 5 分钟[\s\S]*25%[\s\S]*1\/4/);
    assert.match(await binance.innerText(), /在补 1[\s\S]*30 天不足 1/);
    const bybit = await progress.getByRole('row', { name: /Bybit/ }).innerText();
    assert.match(bybit, /失败重试 1[\s\S]*缺口 1/);
    assert.match(bybit, /30 天不足 1[\s\S]*空窗复查 1/);
    assert.match(await progress.getByRole('row', { name: /^Lighter/ }).innerText(), /测速中/);
    assert.match(await progress.getByRole('row', { name: /Kraken/ }).innerText(), /增量更新[\s\S]*1\/1/);
    assert.match(await progress.getByRole('row', { name: /Variational/ }).innerText(), /不支持历史[\s\S]*当前和预测费率/);
    assert.match(await progress.getByRole('row', { name: /Gate/ }).innerText(),
      /追溯中[\s\S]*512\/512[\s\S]*75%[\s\S]*384\/512[\s\S]*剩 128[\s\S]*约 2\.1 小时[\s\S]*接口受限 128/);
    assert.match(await progress.getByRole('row', { name: /OKX/ }).innerText(), /增量更新[\s\S]*64\/64[\s\S]*不支持 1/);
    assert.match(await progress.getByRole('row', { name: /Bitget/ }).innerText(), /不可用 1/);
    const summary = progress.locator('.funding-arb-backfill-summary');
    assert.match(await summary.innerText(), /回补中 · 1 个待重试[\s\S]*581\/601[\s\S]*剩 20[\s\S]*仅 2 份 · 约 5 分钟[\s\S]*579\/601[\s\S]*451\/601[\s\S]*剩 150[\s\S]*仅 128 份 · 约 2\.1 小时/);
    assert.equal(await progress.getByRole('progressbar', { name: '全市场 近 32 天回补进度' }).getAttribute('max'), '601');
    if (process.env.TP_FUNDING_ARB_SHOTS) {
      await progress.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, 'backfill-1280.png'), caret: 'initial' });
    }
    await captureFundingArb(page, 'overview');
    await progress.getByRole('button', { name: '收起明细' }).click();
    assert.equal(await binance.isVisible(), false);
    assert.ok(await summary.isVisible());
    await progress.getByRole('button', { name: '查看各所' }).click();
    await page.getByLabel('单腿金额 (U)').fill('2500');
    await page.getByLabel('持有 (小时)').fill('168');
    await page.getByRole('button', { name: '重新测算' }).click();
    await page.getByRole('columnheader', { name: /预计净额 · 168h/ }).waitFor();
    assert.match(await amounts.innerText(), /资金费 \+19\.18 U[\s\S]*回归零\s+\+3\.64 U/);
    await tabs.getByRole('button', { name: '机会复盘' }).click();
    await page.getByLabel('复盘持有时长').selectOption('24');
    await page.getByLabel('复盘成交口径').selectOption('depth10000');
    await page.getByRole('heading', { name: '机会复盘' }).waitFor();
    await page.reload();
    assert.equal(await page.getByLabel('复盘持有时长').inputValue(), '24');
    assert.equal(await page.getByLabel('复盘成交口径').inputValue(), 'depth10000');
    await watch.click();

    // 1) 12 所健康胶囊展开
    await page.getByRole('button', { name: /12 所健康/ }).click();
    await page.getByRole('heading', { name: '12 所数据源健康状态' }).waitFor();

    // 2) 自选区域呈现预置 CAP 与更优腿推荐；机会榜同向率按 0-100% 展示（绝不放大 100 倍）
    await page.getByText('发现更优腿：').waitFor();
    const watchCard = page.locator('.funding-arb-watch-card', { hasText: '浏览器验收主仓' });
    assert.match(await watchCard.innerText(), /\+40\.0% · 已结算[\s\S]*按已结算均值/);
    assert.match(await watchCard.locator('.funding-arb-better-banner').innerText(), /按已结算均值[\s\S]*\+30\.0%/);
    await market.click();
    async function showAnnual() {
      await page.getByRole('button', { name: '全部组合' }).click();
      await page.getByLabel('机会榜排序').selectOption('gapDesc');
      await page.waitForFunction(() => document.querySelectorAll('.funding-arb-market tbody tr').length > 4);
    }
    await showAnnual();
    const capRow = page.locator('.funding-arb-market tbody tr', { hasText: 'CAP' }).filter({hasText:'Lighter'}).filter({hasText:'Binance'}).first();
    await capRow.waitFor();
    assert.ok(await capRow.locator('a[href="#/native-spread/CAPUSDT/lighter/binance"]').first().isVisible());
    const capRowText = await capRow.innerText();
    assert.match(capRowText, /同向 100%/);
    assert.doesNotMatch(capRowText, /10000%/);
    assert.match(capRowText, /\+70\.0%\s*已结算[\s\S]*按已结算均值/);
    const historicalPayback = await capRow.getByText(/^回本 /).innerText();
    assert.match(historicalPayback, /[\d.]+ 天/);

    // 3) Kraken BTC 可核对结算且不得生成原生跳转；PEND 显示“回补中”；SHORT 显示“历史不足”
    const btcRow = page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr', { hasText: 'BTC' }).first();
    await btcRow.waitFor();
    assert.equal(await btcRow.locator('a[href^="#/native-spread/"]').count(), 0, '含 Kraken 组合不得生成原生套利跳转');
    assert.match(await btcRow.innerText(), /\+40\.0%\s*已结算[\s\S]*按已结算均值/);

    const pendRow = page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr', { hasText: 'PEND' }).first();
    await pendRow.waitFor();
    assert.ok(await pendRow.locator('.funding-arb-badge.info', { hasText: '回补中' }).isVisible());

    const shortRow = page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr', { hasText: 'SHORT' }).first();
    await shortRow.waitFor();
    assert.match(await shortRow.innerText(), /历史不足/);
    assert.equal(await shortRow.locator('.funding-arb-badge.info', { hasText: '回补中' }).count(), 0);

    // 4) 机会榜筛选：搜索 CAP 与重置
    await page.getByRole('button', { name: '每币最优' }).click();
    await page.getByLabel('搜索标的代码').fill('CAP');
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label="全市场跨所资金费机会榜"] tbody tr').length === 1);
    assert.match(await binance.innerText(), /25%[\s\S]*1\/4/);
    await page.getByRole('button', { name: '重置筛选' }).click();
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label="全市场跨所资金费机会榜"] tbody tr').length >= 2);

    // 5) 新增自选（CAP 多 Variational / 空 Binance）并二次确认删除
    await watch.click();
    await page.getByRole('button', { name: '手动添加自选' }).click();
    await page.getByLabel('做多场所（付/收低费率）').selectOption('variational');
    await page.getByLabel('做空场所（收高费率）').selectOption('binance');
    await page.getByLabel('备注（最多 160 字）').fill('新增 Var 腿自选');
    await page.getByRole('button', { name: '保存自选' }).click();
    await page.getByText('新增 Var 腿自选').waitFor();
    assert.equal(await page.locator('.funding-arb-watch-card').count(), 2);

    // 移除新增的自选
    const varCard = page.locator('.funding-arb-watch-card', { hasText: '新增 Var 腿自选' });
    assert.match(await varCard.innerText(), /改用本地采样[\s\S]*按本地采样均值/);
    await varCard.getByRole('button', { name: /移除/ }).click();
    await page.getByRole('button', { name: '确认移除' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.funding-arb-watch-card').length === 1);

    // 6) 飞书告警折叠面板：展开、启用保存、409 冲突后「载入最新配置」同步新版 revision 再保存、发送测试卡片
    await page.getByRole('button', { name: '飞书告警设置' }).click();
    await page.getByRole('heading', { name: /飞书监控与告警/ }).waitFor();
    await page.getByLabel('启用跨所资金费套利飞书告警总开关').check();
    await page.getByRole('button', { name: '保存告警配置' }).click();
    await page.getByText('告警配置已保存（修订号 #1）').waitFor();

    // 模拟另一标签页将修订号推进到 #2（最低净年化改为 66%），同时当前表单处于脏草稿状态（45%）
    await page.getByLabel('最低净年化 (%)').fill('45');
    feed.saveAlerts({
      expectedRevision: 1,
      config: { ...feed.alertsView().config, oppMinGapAnnPct: 66 },
    });
    await page.getByRole('button', { name: '保存告警配置' }).click();
    await page.getByText(/告警配置已被其他页面修改/).waitFor();
    await page.getByRole('button', { name: '载入最新配置' }).click();
    await page.waitForFunction(() => {
      const el = document.querySelector('#fa-opp-min-gap');
      return el && el.value === '66';
    });
    await page.getByText('修订 #2').waitFor();
    await page.getByLabel('最低净年化 (%)').fill('55');
    await page.getByRole('button', { name: '保存告警配置' }).click();
    await page.getByText('告警配置已保存（修订号 #3）').waitFor();

    await page.getByRole('button', { name: '发送测试卡片' }).click();
    await page.getByText(/测试卡片已发送至/).waitFor();
    assert.equal(sentTests.length, 1);

    await assertCleanLayout(page, '桌面总览');

    // 7) 7 天结算齐全，只有不到 24 小时的本地样本：7d 稳定度由已结算历史直接给出高稳定，且切换回本依据不改变历史均值。
    await market.click();
    await showAnnual();
    await page.getByRole('group', { name: '历史均值与稳定度统计窗口' }).getByRole('button', { name: '7d' }).click();
    await capRow.getByText('高稳定').waitFor();
    await capRow.getByText(/已结算 8h · 21 期/).waitFor();
    assert.match(await capRow.innerText(), /跨计价币缺少汇率/);
    const sameCurrency = page.locator('.funding-arb-market tbody tr', { hasText: 'CAP' }).filter({ hasText: 'Bybit' }).filter({ hasText: 'Binance' }).first();
    assert.match(await sameCurrency.locator('.funding-arb-returns').innerText(), /历史均值\s+—\s+—[\s\S]*跨度不足/);
    await capRow.getByText('按已结算均值').waitFor();
    await page.getByRole('button', { name: '实时费差回本' }).click();
    await capRow.getByText('按实时费差').waitFor();
    await watch.click();
    await watchCard.getByText('按实时费差', { exact: true }).waitFor();
    await market.click();
    assert.match(await capRow.innerText(), /\+70\.0%\s*已结算/);
    const livePayback = await capRow.getByText(/^回本 /).innerText();
    assert.notEqual(livePayback, historicalPayback);

    // 8) 通过榜单进入详情，沿用窗口、方向和实时回本。切回历史后与榜单和结算核验一致。
    await capRow.getByRole('link', { name: '详情' }).click();
    await page.getByRole('heading', { name: 'CAP 跨所资金费详情' }).waitFor();
    await page.getByRole('button', { name: '7d', pressed: true }).waitFor();
    await page.getByRole('button', { name: '实时费差回本', pressed: true }).waitFor();
    const kpis = page.locator('.funding-arb-kpi-grid');
    const comparison = page.getByRole('table', { name: '平仓基差情景对照' });
    assert.deepEqual(await comparison.locator('.funding-arb-total td').allTextContents().then(x => x.slice(1)), ['—','—']);
    const detailText = await kpis.innerText();
    assert.ok(detailText.includes(livePayback));
    assert.match(detailText, /历史均值（7d）· 已结算\s*\+70\.0%[\s\S]*已结算 8h\s*高稳定[\s\S]*按实时费差/);
    await page.getByRole('button', { name: '历史均值回本' }).click();
    await page.getByRole('button', { name: '历史均值回本', pressed: true }).waitFor();
    await kpis.getByText(/按已结算均值/).waitFor();
    assert.ok((await kpis.innerText()).includes(historicalPayback));
    assert.match(detailText, /同向 100%/);
    assert.doesNotMatch(detailText, /10000%/);
    await page.locator('.funding-arb-plot-box svg.svg-plot-surface').waitFor();
    await page.getByRole('heading', { name: /交易所已结算资金费率核验/ }).waitFor();
    await page.getByText(/7d：.*年化 \+70\.0%/).waitFor();
    await page.getByRole('heading', { name: /全场所横向对比矩阵/ }).waitFor();
    assert.ok(await page.locator('section[aria-label="12 所横向对比矩阵"] tbody tr').count() >= 4);
    await captureFundingArb(page, 'detail');

    // 切换窗口后，按钮、均值、稳定度与曲线标注应同步变化。
    await page.getByRole('button', { name: '24h' }).click();
    await page.getByRole('button', { name: '24h', pressed: true }).waitFor();
    await page.getByRole('heading', { name: /双腿年化与净费差历史走势（24h/ }).waitFor();
    assert.match(await kpis.innerText(), /历史均值（24h）· 已结算[\s\S]*高稳定/);

    await page.getByRole('button', { name: '互换方向' }).click();
    await kpis.getByText('-70.0%', { exact: true }).waitFor();
    await assertCleanLayout(page, '桌面单币详情');
  });

  test('部分目录已收齐的合约即使全部查完，也不宣称全市场完成', async t => {
    const { site, page } = await startFundingArbSite(t, mobile, () => {
      const progress = marketProgress();
      return {
        ...progress, catalogs: new Map([['binance', true], ['bybit', false]]),
        archive: new Map([['binance:CAPUSDT', progress.archive.get('binance:CAPUSDT')]]),
      };
    });
    await page.goto(`${site.origin}/#/funding-arb`);
    const panel = page.getByRole('region', { name: '全市场回补进度' });
    const notice = panel.getByText(/已收到 1\/2 所，等待 Bybit 的合约目录/);
    await notice.waitFor();
    const summary = panel.locator('.funding-arb-backfill-summary');
    assert.match(await summary.innerText(), /已收到的合约[\s\S]*支持历史 1 份[\s\S]*已查 1 份[\s\S]*已归档 1 份/);
    assert.doesNotMatch(await summary.innerText(), /%|剩 \d|约 \d|增量更新/);
    assert.equal(await summary.getByRole('progressbar').count(), 0);
    assert.match(await panel.getByRole('row', { name: /^Binance/ }).innerText(), /增量更新[\s\S]*100%/);
    assert.match(await panel.getByRole('row', { name: /^Bybit/ }).innerText(), /等待合约目录/);
    await panel.getByRole('button', { name: '收起明细' }).click();
    assert.ok(await notice.isVisible() && await summary.isVisible());
    assert.equal(await panel.evaluate(el => el.scrollWidth - el.clientWidth), 0);
  });

  test('旧快照保留回补记录并撤下估时', async t => {
    const { site, page } = await startFundingArbSite(t, viewport);
    await page.clock.setFixedTime(new Date(Date.UTC(2026, 11, 15, 10, 2)));
    await page.goto(`${site.origin}/#/funding-arb`);
    const panel = page.getByRole('region', { name: '全市场回补进度' });
    await panel.getByText('旧快照 · 暂停估时').waitFor();
    const text = await panel.getByRole('row', { name: /Binance/ }).innerText();
    assert.match(text, /2\/4[\s\S]*暂停估时/);
    assert.doesNotMatch(await panel.innerText(), /约 \d/);
    assert.equal(await panel.getByRole('button', { name: /失败重试/ }).count(), 0);
  });

  test('移动端 390×844：总览与单币详情无横向溢出、无内联样式与严格 CSP', async t => {
    const { site, page } = await startFundingArbSite(t, mobile);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();
    await assertCleanLayout(page, '移动端精选态总览');
    await page.getByRole('group', { name: '精选与全市场切换' }).getByRole('button', { name: '全市场', exact: true }).click();
    await page.locator('.funding-arb-market tbody tr').first().waitFor();
    await assertCleanLayout(page, '移动端总览');
    const panel = page.getByRole('region', { name: '全市场回补进度' });
    assert.ok(await panel.getByRole('progressbar', { name: 'Binance 近 32 天回补进度' }).isVisible());
    assert.ok(await panel.getByRole('progressbar', { name: 'Gate 全部历史归档进度' }).isVisible());
    assert.ok(await panel.getByRole('row', { name: /^Binance/ }).getByText('约 5 分钟', { exact: true }).isVisible());
    assert.equal(await panel.evaluate(el => el.scrollWidth - el.clientWidth), 0);
    if (process.env.TP_FUNDING_ARB_SHOTS) {
      await panel.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, 'backfill-390.png') });
    }
    const overlap = await panel.locator('tbody tr').evaluateAll(rows => rows.filter(row => {
      const tasks = row.querySelector('.funding-arb-backfill-tasks');
      if (!tasks?.children.length) return false;
      return [...row.querySelectorAll('.funding-arb-backfill-stage small')].some(stage =>
        stage.getBoundingClientRect().bottom > tasks.getBoundingClientRect().top + 1);
    }).map(row => row.innerText));
    assert.deepEqual(overlap, [], '剩余数量与估时不能与下方任务状态重叠');
    await panel.getByRole('button', { name: '收起明细' }).click();
    assert.equal(await panel.locator('#funding-arb-backfill-detail').isVisible(), false);
    await panel.getByRole('button', { name: '查看各所' }).click();
    const collisions = await page.locator('.funding-arb-market tbody td').evaluateAll(nodes =>
      nodes.filter(n => n.scrollHeight > n.clientHeight + 1 || n.scrollWidth > n.clientWidth + 1)
        .map(n => [n.innerText, n.clientHeight, n.scrollHeight, n.clientWidth, n.scrollWidth]));
    assert.deepEqual(collisions, [], '移动端机会卡内容必须适配每个网格');
    await captureFundingArb(page, 'overview');
    await page.getByRole('button', { name: /^筛选与排序/ }).click();
    await page.getByLabel('机会榜排序').waitFor();
    await page.getByRole('button', { name: /^自选 \d/ }).click();
    await page.getByText('发现更优腿：').waitFor();

    await page.getByRole('link', { name: '详情与走势' }).click();
    await page.getByRole('heading', { name: 'CAP 跨所资金费详情' }).waitFor();
    assert.match(await page.locator('.funding-arb-kpi-grid').innerText(), /历史均值（24h）· 已结算\s*\+40\.0%/);
    await page.locator('.funding-arb-plot-box svg.svg-plot-surface').waitFor();
    await page.getByRole('heading', { name: /小时净收益测算/ }).waitFor();
    const comparison = page.getByRole('table', { name: '平仓基差情景对照' });
    await page.getByText(/基差（bp）=.*两腿平均中价 × 10,000。价差收益 .*÷ 10,000/).waitFor();
    const spreads = comparison.getByRole('row', { name: /^价差收益/ }).locator('td');
    assert.deepEqual(await spreads.allTextContents(), ['0.00 U', '+1.46 U', '+0.72 U']);
    assert.equal(await comparison.evaluate(n => n.scrollWidth - n.clientWidth), 0);
    await page.locator('.funding-arb-replay svg.svg-plot-surface').nth(1).waitFor();
    assert.equal(await page.locator('.funding-arb-page svg.svg-plot-surface').count(), 3);
    await assertCleanLayout(page, '移动端单币详情');
    await captureFundingArb(page, 'detail');
    if (process.env.TP_FUNDING_ARB_SHOTS) await comparison.screenshot({ path: join(process.env.TP_FUNDING_ARB_SHOTS, 'projection-390.png') });
    await page.getByRole('button', { name: '互换方向' }).click();
    await spreads.nth(1).filter({ hasText: '-1.46 U' }).waitFor();
    assert.deepEqual(await spreads.allTextContents(), ['0.00 U', '-1.46 U', '-0.72 U']);
    await page.getByRole('button', { name: 'Maker' }).click();
    await page.getByText('Maker 零摩擦参考').waitFor();
    assert.deepEqual(await comparison.getByRole('row', { name: /^往返成本/ }).locator('td').allTextContents(), ['0.00 U','0.00 U','0.00 U']);
  });

  test('审计 P1-23/24/25 回归：告警面板真脏态同步与慢读防回滚；筛选保壳体与 Backfill RequestIds；详情切币零串腿/串提示', async t => {
    const { site, page, feed, diagnostics: { retries, token } } = await startFundingArbSite(t, viewport);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();

    // ---- 1) P1-23：未编辑表单在远端修订变更后自动跟随同步，不陷入假脏态 ----
    await page.getByRole('button', { name: '飞书告警设置' }).click();
    await page.getByRole('heading', { name: /飞书监控与告警/ }).waitFor();
    const minGapInput = page.locator('#fa-opp-min-gap');
    const saveAlertBtn = page.getByRole('button', { name: '保存告警配置' });
    const refreshHistBtn = page.getByRole('button', { name: '刷新记录' });
    assert.equal(await saveAlertBtn.isDisabled(), true, '未编辑时保存按钮禁用');

    feed.saveAlerts({
      expectedRevision: 0,
      config: { ...feed.alertsView().config, oppMinGapAnnPct: 77 },
    });
    await refreshHistBtn.click();
    await page.waitForFunction(() => document.querySelector('#fa-opp-min-gap')?.value === '77');
    await page.getByText('修订 #1').waitFor();
    assert.equal(await saveAlertBtn.isDisabled(), true, '远端更新后未编辑表单应保持非脏态');

    // ---- 2) P1-24：编辑草稿时点「刷新记录」不清空草稿；慢读回包不得回滚刚保存的新修订；保存期禁用控件 ----
    await minGapInput.fill('44');
    assert.equal(await saveAlertBtn.isDisabled(), false);
    await refreshHistBtn.click();
    await page.waitForTimeout(100);
    assert.equal(await minGapInput.inputValue(), '44', '刷新记录不得清空未保存草稿');

    // 拦截一次慢 GET，先发起「刷新记录」，再点击保存；等保存完成后再放行旧 GET，验证不回滚新版
    const staleAlertsSnapshot = feed.alertsView();
    let releaseSlowGet;
    const slowGetGate = new Promise(resolve => { releaseSlowGet = resolve; });
    let markSlowGetSeen;
    const slowGetSeen = new Promise(resolve => { markSlowGetSeen = resolve; });
    let markSlowGetDone;
    const slowGetDone = new Promise(resolve => { markSlowGetDone = resolve; });
    let slowGetError = null;
    let slowGetIntercepted = false;
    const slowGetHandler = async route => {
      if (slowGetIntercepted) {
        await route.continue();
        return;
      }
      slowGetIntercepted = true;
      markSlowGetSeen();
      await slowGetGate;
      try {
        await json(route, staleAlertsSnapshot);
      } catch (err) {
        slowGetError = err;
      } finally {
        markSlowGetDone();
      }
    };
    await page.route('**/api/funding-arb/alerts', slowGetHandler);
    await refreshHistBtn.click();
    await slowGetSeen;

    let savePosts = 0;
    // React can disable the form before Playwright dispatches the request to the route.
    const saveSeen = Promise.withResolvers();
    const saveGate = Promise.withResolvers();
    await page.route('**/api/funding-arb/alerts/config', async route => {
      savePosts += 1;
      saveSeen.resolve(route.request());
      await saveGate.promise;
      await route.continue();
    });
    const timeout = setTimeout(() => saveSeen.reject(new Error('未收到保存告警配置请求')), 6000);
    try {
      const [, request] = await Promise.all([saveAlertBtn.click(), saveSeen.promise]);
      assert.equal(request.method(), 'POST');
      await page.waitForFunction(() => document.querySelector('#fa-opp-min-gap')?.disabled === true);
      assert.equal(savePosts, 1, '保存期间仅发出 1 笔配置写入');
    } finally {
      clearTimeout(timeout);
      saveGate.resolve();
    }
    await page.getByText('告警配置已保存（修订号 #2）').waitFor();
    await page.unroute('**/api/funding-arb/alerts/config');
    assert.equal(savePosts, 1, '收到保存回执之前不得重复写入');
    assert.equal(await minGapInput.inputValue(), '44');

    // 放行更早发起的旧 GET（rev #1, 77%），等待响应到达浏览器后验证不得回滚刚保存的 rev #2 (44%)
    releaseSlowGet();
    await slowGetDone;
    await page.unroute('**/api/funding-arb/alerts', slowGetHandler);
    assert.equal(slowGetError, null, `慢 GET 放行失败: ${slowGetError}`);
    await page.waitForTimeout(100);
    assert.equal(await minGapInput.inputValue(), '44', '迟到旧刷新不得覆盖新保存的草稿');
    await page.getByText('修订 #2').waitFor();
    await page.getByRole('button', { name: '收起', exact: true }).click();

    // ---- 3) P1-25（列表）：筛选防抖保留页面壳体、输入焦点与 BackfillPanel 内存 RequestIds（L204） ----
    const panel = page.getByRole('region', { name: '全市场回补进度' });
    const issues = panel.locator('.funding-arb-issues');
    await panel.getByRole('button', { name: '全市场 失败重试 1', exact: true }).click();
    await issues.getByText(/交易所限流 · HTTP 429/).waitFor();
    const retryName = '重试 Bybit PENDUSDT 缺口修复';
    const abortedRetry = await nextRequest(page, '**/api/funding-arb/backfill/retry');
    await panel.getByRole('button', { name: retryName, exact: true }).click();
    const lostRetry = await abortedRetry.taken;
    const savedRequestId = lostRetry.request().postDataJSON().requestId;
    await lostRetry.abort('failed');
    await issues.getByText(/排队结果未知/).waitFor();

    const searchBox = page.getByLabel('搜索标的代码');
    await page.getByRole('group', { name: '精选与全市场切换' }).getByRole('button', { name: '全市场', exact: true }).click();
    await page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr').first().waitFor();
    await searchBox.focus();
    await page.evaluate(() => { window.__faSearchEl = document.activeElement; });
    await searchBox.type('CAP', { delay: 30 });
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label="全市场跨所资金费机会榜"] tbody tr').length === 1);
    const sameFocusedInput = await page.evaluate(() => document.activeElement === window.__faSearchEl);
    assert.equal(sameFocusedInput, true, '筛选键入期间搜索框不得卸载失焦');
    assert.equal(await issues.getByText(/排队结果未知/).isVisible(), true, '筛选期间 BackfillPanel 明细与未知提示不得被销毁');

    // 继续点击重试：由于 BackfillPanel 未卸载，内存 RequestIds 完好，复用同一原号
    await panel.getByRole('button', { name: retryName, exact: true }).click();
    await issues.getByText('已排队', { exact: true }).waitFor();
    assert.deepEqual(retries, [{ venue: 'bybit', symbol: 'PENDUSDT', token, requestId: savedRequestId }]);

    // ---- 4) P1-25（详情）：key={assetKey} 切币首帧不带旧腿参数且清除旧 wlNotice ----
    await page.goto(`${site.origin}/#/funding-arb/crypto/CAP`);
    await page.getByRole('heading', { name: 'CAP 跨所资金费详情' }).waitFor();
    await page.getByRole('button', { name: /加入自选监控|已在自选/ }).click();
    await page.getByLabel('做多场所（付/收低费率）').selectOption('variational');
    await page.getByRole('button', { name: '保存自选' }).click();
    await page.getByText(/已保存自选：crypto:CAP/).waitFor();

    const btcRequests = [];
    await page.route('**/api/funding-arb/detail*', async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('assetKey') === 'crypto:BTC') {
        btcRequests.push({
          longVenue: url.searchParams.get('longVenue'),
          shortVenue: url.searchParams.get('shortVenue'),
        });
      }
      await route.continue();
    });
    await page.evaluate(() => { window.location.hash = '#/funding-arb/crypto/BTC'; });
    await page.getByRole('heading', { name: 'BTC 跨所资金费详情' }).waitFor();
    await page.unroute('**/api/funding-arb/detail*');
    assert.ok(btcRequests.length >= 1);
    assert.deepEqual(btcRequests[0], { longVenue: null, shortVenue: null }, '切币首帧不得携带旧标的腿参数');
    assert.equal(await page.getByText(/已保存自选：crypto:CAP/).count(), 0, '切币后旧标的 wlNotice 须立即清除');
  });

  test('精选默认筛选：保留高FDV低波强流动 ETH（含 Lighter OI按量核验徽章），隐藏低FDV MICRO 与 Kraken，一键切全市场可见且双视口无溢出', async t => {
    const clock = Date.UTC(2026, 11, 20, 10, 0, 0);
    const site = await serve(t, async h => {
      const feed = createFundingArbFeed({
        dir: h.dir,
        now: () => clock,
        asyncHydrate: false,
        enableExternalFallback: false,
        perpetual: () => ({
          running: () => true,
          venueOnline: () => true,
          liveQuotes: () => [
            { exchange: 'binance', symbol: 'ETHUSDT', base: 'ETH', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0004, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 3400, ask: 3401, mark: 3400.5, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
            { exchange: 'lighter', symbol: 'ETH', base: 'ETH', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: 0.00001, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 3399.5, ask: 3400.5, mark: 3400, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
            { exchange: 'kraken', symbol: 'PF_ETHUSD', base: 'ETH', quoteCurrency: 'USD', assetClass: 'crypto', fundingRate: -0.0002, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 3399, ask: 3401, mark: 3400, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
            { exchange: 'binance', symbol: 'MICROUSDT', base: 'MICRO', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0012, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.1, ask: 0.1002, mark: 0.1001, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
            { exchange: 'bybit', symbol: 'MICROUSDT', base: 'MICRO', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.0001, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.1, ask: 0.1002, mark: 0.1001, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          ],
          peekFundamentals: base => ({
            ETH: { marketCapRank: 2, fdvUsd: 400e9, marketCapUsd: 400e9, updatedAt: clock },
            MICRO: { marketCapRank: 750, fdvUsd: 30e6, marketCapUsd: 25e6, updatedAt: clock },
          })[base.toUpperCase()] ?? null,
          fundamentalsStatus: () => ({ ready: true, count: 2, error: null }),
          fundamentalsExpiresAt: () => clock + 3_600_000,
          fundamentalsRevision: () => 1,
          peekAllMetrics: () => ({
            schemaVersion: 1,
            generatedAt: clock,
            legs: {
              'binance:ETHUSDT': { key: 'binance:ETHUSDT', exchange: 'binance', symbol: 'ETHUSDT', identity: 'binance:ETHUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 80e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 50e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
              'lighter:ETH': { key: 'lighter:ETH', exchange: 'lighter', symbol: 'ETH', identity: 'lighter:ETH', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 12e6, currency: 'USDC', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 8e6, currency: 'USDC', source: 'fixture', observedAt: clock, error: '' } },
              'kraken:PF_ETHUSD': { key: 'kraken:PF_ETHUSD', exchange: 'kraken', symbol: 'PF_ETHUSD', identity: 'kraken:PF_ETHUSD', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 20e6, currency: 'USD', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 15e6, currency: 'USD', source: 'fixture', observedAt: clock, error: '' } },
              'binance:MICROUSDT': { key: 'binance:MICROUSDT', exchange: 'binance', symbol: 'MICROUSDT', identity: 'binance:MICROUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 20e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 10e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
              'bybit:MICROUSDT': { key: 'bybit:MICROUSDT', exchange: 'bybit', symbol: 'MICROUSDT', identity: 'bybit:MICROUSDT', status: 'ready', fetchedAt: clock, error: '', volume24h: { value: 20e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' }, openInterest: { value: 10e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' } },
            },
          }),
          metricsRevision: () => 1,
          async marketMetrics({ pairs }) {
            const legs = {};
            for (const key of new Set(pairs.flatMap(p => [p.longKey, p.shortKey]))) {
              const [exchange, symbol] = key.split(':');
              legs[key] = {
                key, exchange, symbol, identity: key, status: 'ready', fetchedAt: clock, error: '',
                volume24h: { value: exchange === 'lighter' ? 12e6 : 50e6, currency: exchange === 'lighter' ? 'USDC' : 'USDT', source: 'fixture', observedAt: clock, error: '' },
                openInterest: exchange === 'lighter'
                  ? { value: 8e6, currency: 'USDC', source: 'fixture', observedAt: clock, error: '' }
                  : { value: 30e6, currency: 'USDT', source: 'fixture', observedAt: clock, error: '' },
              };
            }
            return { schemaVersion: 1, generatedAt: clock, legs };
          },
          async fundingHistory({ pairs }) {
            const legs = {};
            const coverage = { from: clock - 31 * 86_400_000, to: clock };
            for (const key of new Set(pairs.flatMap(p => [p.longKey, p.shortKey]))) {
              const [exchange, symbol] = key.split(':');
              const hours = exchange === 'lighter' || exchange === 'kraken' ? 1 : 8;
              const ann = exchange === 'binance' ? (symbol.startsWith('MICRO') ? 0.80 : 0.30) : exchange === 'kraken' ? -0.15 : 0.05;
              const records = [];
              for (let time = coverage.from; time <= clock; time += hours * 3_600_000) {
                records.push({ time, rate: ann * hours / 8760 });
              }
              legs[key] = { key, exchange, symbol, identity: key, status: 'ready', fetchedAt: clock, coverage, records, error: '', backfillComplete: true };
            }
            return { schemaVersion: 1, generatedAt: clock, legs };
          },
        }),
        log: () => {},
      });
      t.after(() => feed.close());
      await feed.sampleOnce();
      return {
        moduleHttp: registerModuleHttp([fundingArbHttp(fundingArbViews(feed))]),
        shell: () => ({ modules: { fundingArb: true, nativeSpread: true }, monitor: {} }),
      };
    });

    const page = await openPage(t, browser, site, viewport);
    await page.clock.setFixedTime(new Date(clock));
    await page.goto(`${site.origin}/#/funding-arb`);
    const table = page.locator('.funding-arb-market tbody');
    await table.locator('tr', { hasText: 'ETH' }).first().waitFor();
    assert.equal(await table.locator('tr', { hasText: 'MICRO' }).count(), 0, '精选默认须过滤低 FDV MICRO');
    assert.equal(await table.locator('tr', { hasText: 'Kraken' }).count(), 0, '精选默认须排除 Kraken');
    const ethRowText = await table.locator('tr', { hasText: 'ETH' }).first().innerText();
    assert.match(ethRowText, /#2[\s\S]*Lighter[\s\S]*Binance/);
    assert.doesNotMatch(ethRowText, /OI 未披露/);
    await assertCleanLayout(page, '精选桌面 1280×800');

    await page.setViewportSize(mobile);
    await assertCleanLayout(page, '精选移动 390×844');
    await page.setViewportSize(viewport);

    await page.getByRole('group', { name: '精选与全市场切换' }).getByRole('button', { name: '全市场', exact: true }).click();
    await table.locator('tr', { hasText: 'MICRO' }).first().waitFor();
  });
});
