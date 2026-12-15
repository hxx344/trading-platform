// 跨所资金费套利监控页（#/funding-arb）真实无头 Chrome 双视口（1280×800 & 390×844）与严格 CSP 验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createFundingArbFeed } from '../../src/funding-arb/feed.ts';
import { fundingArbHttp } from '../../src/funding-arb/http.ts';
import { openFundingArbStore } from '../../src/funding-arb/store.ts';
import { FUNDING_ARB_STEP_MS, fundingArbBucketFloor } from '../../src/funding-arb/types.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close().catch(() => {});
});

async function startFundingArbSite(t, size) {
  const clock = Date.UTC(2026, 11, 15, 10, 0, 0);
  const latestBucket = fundingArbBucketFloor(clock);
  const sentTests = [];
  let feedRef;

  const site = await serve(t, async h => {
    // 预置 24 小时 15m 历史桶（96 点）+ 1 条自选 CAP（Bybit / Binance -> 更优腿 Lighter）
    const seed = openFundingArbStore({ dir: h.dir, now: () => clock, asyncHydrate: false, log: () => {} });
    for (let i = 95; i >= 1; i--) {
      const bt = latestBucket - i * FUNDING_ARB_STEP_MS;
      const wave = Math.sin(i / 6) * 0.015;
      seed.recordBuckets([
        { assetKey: 'crypto:CAP', venue: 'binance', annRate: 0.82 + wave, rate: (0.82 + wave) / 1095, intervalH: 8, spreadBps: 3.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 5 },
        { assetKey: 'crypto:CAP', venue: 'bybit', annRate: 0.14 + wave * 0.3, rate: (0.14 + wave * 0.3) / 1095, intervalH: 8, spreadBps: 4.0, spread1kBps: null, spread100kBps: null, takerFeeBps: 5.5 },
        { assetKey: 'crypto:CAP', venue: 'lighter', annRate: -0.08 + wave * 0.2, rate: (-0.08 + wave * 0.2) / 8760, intervalH: 1, spreadBps: 4.5, spread1kBps: null, spread100kBps: null, takerFeeBps: 2 },
        { assetKey: 'crypto:CAP', venue: 'variational', annRate: 0.11 + wave * 0.2, rate: (0.11 + wave * 0.2) / 8760, intervalH: 1, spreadBps: 4.0, spread1kBps: 5.0, spread100kBps: 14.0, takerFeeBps: 0 },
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
        running: () => true,
        liveQuotes: () => [
          { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.82 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.4125, ask: 0.4127, mark: 0.4126, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.14 / 1095, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 0.4119, ask: 0.4121, mark: 0.4120, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'lighter', symbol: 'CAP', base: 'CAP', quoteCurrency: 'USDC', assetClass: 'crypto', fundingRate: -0.08 / 8760, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 0.4118, ask: 0.4120, mark: 0.4119, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'kraken', symbol: 'PF_BTCUSD', base: 'BTC', quoteCurrency: 'USD', assetClass: 'crypto', fundingRate: 0.00001, fundingIntervalHours: 1, nextFundingAt: clock + 1_800_000, fundingAt: clock - 2_000, bid: 95_000, ask: 95_010, mark: 95_005, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
          { exchange: 'binance', symbol: 'BTCUSDT', base: 'BTC', quoteCurrency: 'USDT', assetClass: 'crypto', fundingRate: 0.00025, fundingIntervalHours: 8, nextFundingAt: clock + 3_600_000, fundingAt: clock - 2_000, bid: 95_005, ask: 95_008, mark: 95_006, bidAskAt: clock - 1_000, markAt: clock - 1_000 },
        ],
        async legFunding(exchange, _symbol, range) {
          const step = exchange === 'lighter' ? 3_600_000 : 8 * 3_600_000;
          const rate = exchange === 'binance' ? 0.00075 : exchange === 'lighter' ? -0.000009 : 0.00013;
          const rows = [];
          for (let ts = Math.ceil(range.from / step) * step; ts <= range.to; ts += step) rows.push({ time: ts, rate });
          return rows;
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
      alertNotify: () => true,
      alertSendTest: async text => { sentTests.push(text); },
      log: () => {},
    });
    feedRef = feed;
    t.after(() => feed.close());
    await feed.sampleOnce();

    return {
      moduleHttp: registerModuleHttp([fundingArbHttp({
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
  return { site, page, sentTests, feed: feedRef };
}

async function assertCleanLayout(page, label) {
  const stats = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: [...document.querySelectorAll('.funding-arb-page [style]')].filter(el => !el.classList.contains('svg-plot-tooltip')).length,
  }));
  assert.equal(stats.overflowX, 0, `${label} 不得出现整页横向溢出（overflowX=${stats.overflowX}）`);
  assert.equal(stats.inlineStyles, 0, `${label} 业务 DOM 不得出现内联 style=`);
}

describe('funding-arb browser acceptance', { concurrency: 2 }, () => {
  test('桌面 1280×800：总览筛选、自选 CRUD、更优腿详情走势、已结算核验、飞书告警与严格 CSP', async t => {
    const { site, page, sentTests, feed } = await startFundingArbSite(t, viewport);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();

    // 1) 12 所健康胶囊展开
    await page.getByRole('button', { name: /12 所健康/ }).click();
    await page.getByRole('heading', { name: '12 所数据源健康状态' }).waitFor();

    // 2) 自选区域呈现预置 CAP 与更优腿推荐；机会榜同向率按 0-100% 展示（绝不放大 100 倍）
    await page.getByText('发现更优腿：').waitFor();
    assert.ok(await page.locator('a[href="#/native-spread/CAPUSDT/lighter/binance"]').first().isVisible());
    const capRowText = await page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr', { hasText: 'CAP' }).first().innerText();
    assert.match(capRowText, /同向 100%/);
    assert.doesNotMatch(capRowText, /10000%/);

    // 3) Kraken BTC 组合不得出现原生跨所跳转链接
    const btcRow = page.locator('section[aria-label="全市场跨所资金费机会榜"] tbody tr', { hasText: 'BTC' }).first();
    await btcRow.waitFor();
    assert.equal(await btcRow.locator('a[href^="#/native-spread/"]').count(), 0, '含 Kraken 组合不得生成原生套利跳转');

    // 4) 机会榜筛选：搜索 CAP 与重置
    await page.getByLabel('搜索标的代码').fill('CAP');
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label="全市场跨所资金费机会榜"] tbody tr').length === 1);
    await page.getByRole('button', { name: '重置筛选' }).click();
    await page.waitForFunction(() => document.querySelectorAll('section[aria-label="全市场跨所资金费机会榜"] tbody tr').length >= 2);

    // 5) 新增自选（CAP 多 Variational / 空 Binance）并二次确认删除
    await page.getByRole('button', { name: '手动添加自选' }).click();
    await page.getByLabel('做多场所（付/收低费率）').selectOption('variational');
    await page.getByLabel('做空场所（收高费率）').selectOption('binance');
    await page.getByLabel('备注（最多 160 字）').fill('新增 Var 腿自选');
    await page.getByRole('button', { name: '保存自选' }).click();
    await page.getByText('新增 Var 腿自选').waitFor();
    assert.equal(await page.locator('.funding-arb-watch-card').count(), 2);

    // 移除新增的自选
    await page.locator('.funding-arb-watch-card', { hasText: '新增 Var 腿自选' }).getByRole('button', { name: /移除/ }).click();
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

    // 7) 进入 CAP 单币详情页：验证 3 线 SvgPlot、同向率 100%、已结算核验、12 所矩阵与方向互换
    await page.goto(`${site.origin}/#/funding-arb/crypto/CAP`);
    await page.getByRole('heading', { name: 'CAP 跨所资金费详情' }).waitFor();
    const detailText = await page.locator('.funding-arb-kpi-grid').first().innerText();
    assert.match(detailText, /同向 100%/);
    assert.doesNotMatch(detailText, /10000%/);
    await page.locator('.funding-arb-plot-box svg.svg-plot-surface').waitFor();
    await page.getByRole('heading', { name: /已结算真实资金费率按需核验/ }).waitFor();
    await page.getByRole('heading', { name: /全场所横向对比矩阵/ }).waitFor();
    assert.ok(await page.locator('section[aria-label="12 所横向对比矩阵"] tbody tr').count() >= 4);

    // 互换多空方向
    await page.getByRole('button', { name: '互换方向' }).click();
    await assertCleanLayout(page, '桌面单币详情');
  });

  test('移动端 390×844：总览与单币详情无横向溢出、无内联样式与严格 CSP', async t => {
    const { site, page } = await startFundingArbSite(t, mobile);
    await page.goto(`${site.origin}/#/funding-arb`);
    await page.getByRole('heading', { name: '跨所资金费套利监控' }).waitFor();
    await page.getByText('发现更优腿：').waitFor();
    await assertCleanLayout(page, '移动端总览');

    await page.goto(`${site.origin}/#/funding-arb/crypto/CAP`);
    await page.getByRole('heading', { name: 'CAP 跨所资金费详情' }).waitFor();
    await page.locator('.funding-arb-plot-box svg.svg-plot-surface').waitFor();
    await assertCleanLayout(page, '移动端单币详情');
  });
});
