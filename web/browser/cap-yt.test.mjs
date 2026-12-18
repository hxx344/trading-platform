// Cap Pendle YT-stcUSD 监控页真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { CAP_YT_CAMPAIGN, CAP_YT_CONTRACTS, CAP_YT_MORPHO_CORE_MARKET } from '../../src/cap-yt/contracts.ts';
import { createCapYtFeed } from '../../src/cap-yt/feed.ts';
import { capYtHttp } from '../../src/cap-yt/http.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const W1_ID = '11111111-1111-4111-8111-111111111111';
const W2_ID = '22222222-2222-4222-8222-222222222222';
const W1_ADDR = '0x1111111111111111111111111111111111111a2b';
const W2_ADDR = '0x2222222222222222222222222222222222223c4d';

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => { await browser?.close().catch(() => {}); });

async function startCapYtPage(t, size, { empty = false, initialClock = Date.UTC(2026, 10, 21, 8, 0, 0) } = {}) {
  let clock = initialClock;
  let sourceMode = 'live';
  let block = 22_000_100;
  const sentTests = [];
  const site = await serve(t, async h => {
    const feed = createCapYtFeed({
      dir: h.dir,
      now: () => clock,
      alertRobotName: '测试飞书机器人',
      alertNotify: () => true,
      alertSendTest: async text => { sentTests.push(text); },
      clients: {
        async fetchOnchainYt(addresses) {
          const balances = new Map();
          for (const a of addresses) {
            balances.set(a, a === W1_ADDR ? 1_000_000 : a === W2_ADDR ? 150_000 : 0);
          }
          return {
            endpointLabel: 'mock-rpc',
            totalSupply: 18_420_000,
            balances,
            blockNumber: ++block,
            blockTimestamp: clock,
            morphoCore: {
              marketId: CAP_YT_MORPHO_CORE_MARKET.marketId,
              label: CAP_YT_MORPHO_CORE_MARKET.label,
              isCore: true,
              listed: true,
              source: 'onchain',
              collateralSymbol: 'PT-stcUSD',
              loanSymbol: 'USDC',
              lltv: 0.86,
              supplyAssets: 10,
              borrowAssets: 0,
              liquidityAssets: 10,
              supplyUsd: 10,
              borrowUsd: 0,
              liquidityUsd: 10,
              utilization: 0,
              supplyApy: null,
              borrowApy: null,
              oracle: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
            },
          };
        },
        async fetchCapCampaign() {
          return {
            asOf: new Date(clock - 600_000).toISOString(),
            startMs: CAP_YT_CAMPAIGN.startMs,
            maturityMs: CAP_YT_CAMPAIGN.maturityMs,
            capTotal: 15_000_000,
            ytTotal: 15_970_000,
            holders: 482,
            cumulativeCapAllocated: 1_965_000,
          };
        },
        async fetchCapAccount(addr) {
          if (addr === W1_ADDR) {
            return {
              asOf: new Date(clock - 600_000).toISOString(),
              ytBalance: 1_000_000,
              ytTotal: 15_970_000,
              allocatedShare: 1_000_000 / 15_970_000,
              cumulativeCapAllocated: 148_250,
            };
          }
          return {
            asOf: new Date(clock - 600_000).toISOString(),
            ytBalance: 0,
            ytTotal: 15_970_000,
            allocatedShare: 0,
            cumulativeCapAllocated: 0,
          };
        },
        async fetchCapTimeseries(range) {
          const count = range === '7d' ? 14 : 20;
          return Array.from({ length: count }, (_, i) => ({
            at: clock - (count - 1 - i) * 86_400_000,
            ytTotal: 10_000_000 + i * 320_000,
            holders: 240 + i * 12,
            cumulativeCapAllocated: 400_000 + i * 80_000,
            ytPriceUsd: null,
            capPriceUsd: null,
            myEffectiveYt: null,
            myAccruedCap: null,
          }));
        },
        async fetchPendleMarket() {
          return {
            ytPriceUsd: 0.0445,
            ptPriceUsd: 0.9555,
            syPriceUsd: 1.001,
            impliedApy: 0.1252,
            underlyingApy: 0.0725,
            liquidityUsd: 4_820_000,
            volume24hUsd: 695_000,
            totalTvlUsd: 18_200_000,
          };
        },
        async fetchCapPriceAndFunding() {
          const price = sourceMode === 'rateOnly' ? null : 0.0392;
          return {
            capPriceUsd: price,
            capPriceSource: 'Gate',
            capPriceAt: price === null ? null : clock,
            funding: [
              { venue: 'Binance', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03922, fundingRatePeriod: 0.000359, intervalHours: 4, fundingAnnualizedPct: 78.62, openInterestUsd: 18_500_000, source: 'platform', updatedAt: clock },
              { venue: 'Bybit', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03921, fundingRatePeriod: 0.00005, intervalHours: 4, fundingAnnualizedPct: 10.95, openInterestUsd: 5_620_000, source: 'platform', updatedAt: clock },
              { venue: 'Gate', symbol: 'CAP_USDT', markPriceUsd: price, fundingRatePeriod: -0.000065, intervalHours: 4, fundingAnnualizedPct: -14.235, openInterestUsd: 1_940_000, source: 'public', updatedAt: clock },
              { venue: 'Lighter', symbol: 'CAP-PERP', markPriceUsd: price === null ? null : 0.03915, fundingRatePeriod: -0.000022, intervalHours: 8, fundingAnnualizedPct: -2.409, openInterestUsd: 880_000, source: 'public', updatedAt: clock },
              { venue: 'Aster', symbol: 'CAPUSDT', markPriceUsd: price === null ? null : 0.03925, fundingRatePeriod: 0.000361, intervalHours: 4, fundingAnnualizedPct: 79.06, openInterestUsd: null, source: 'platform', updatedAt: clock },
            ],
            errors: [],
          };
        },
        async fetchPtTransfers() { throw new Error('测试扫描中断'); },
        async fetchMorphoMarkets() {
          return {
            ok: true,
            graphqlOk: true,
            markets: [{
              marketId: CAP_YT_MORPHO_CORE_MARKET.marketId,
              label: CAP_YT_MORPHO_CORE_MARKET.label,
              isCore: true,
              listed: true,
              source: 'onchain_graphql',
              collateralSymbol: 'PT-stcUSD',
              loanSymbol: 'USDC',
              lltv: 0.86,
              supplyAssets: 10,
              borrowAssets: 0,
              liquidityAssets: 10,
              supplyUsd: 10,
              borrowUsd: 0,
              liquidityUsd: 10,
              utilization: 0,
              supplyApy: 0,
              borrowApy: 0,
              oracle: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
            }],
            detail: 'mock',
            error: null,
          };
        },
      },
      readEvmWallets: async () => empty
        ? { imported: true, wallets: [] }
        : {
            imported: true,
            wallets: [
              { id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false },
              { id: W2_ID, name: '新增仓位', label: '3c4d', address: W2_ADDR, unreadable: false },
            ],
          },
      readAssetPositions: async () => ({
        schemaVersion: 1,
        generatedAt: new Date(clock).toISOString(),
        exchanges: [{
          id: 'binance',
          name: 'Binance',
          accounts: [{
            id: 'binance-1',
            name: 'Binance 主户',
            configured: true,
            revision: '1',
            scopes: [{
              id: 'um',
              label: '合约',
              status: sourceMode === 'stale' ? 'stale' : 'live',
              refreshing: false,
              fetchedAt: new Date(clock).toISOString(),
              error: null,
              positions: [{
                id: 'pos-cap-1',
                symbol: 'CAPUSDT',
                instrumentId: 'CAPUSDT',
                side: 'short',
                quantity: '380000',
                quantityUnit: 'CAP',
                contractSize: '1',
                entryPrice: '0.0428',
                markPrice: '0.0392',
                notional: '14896',
                unrealizedPnl: '1368',
                leverage: '2',
                liquidationPrice: null,
                priceCurrency: 'USDT',
                notionalCurrency: 'USDT',
                pnlCurrency: 'USDT',
                marginMode: 'cross',
                sourceUpdatedAt: new Date(clock).toISOString(),
              }],
            }],
          }],
        }],
      }),
    });
    await feed.refreshNow();
    t.after(() => feed.close());
    return {
      moduleHttp: registerModuleHttp([capYtHttp({
        view: opts => feed.view(opts),
        history: (range, sig) => feed.history(range, sig),
        refresh: sig => feed.refreshNow(sig),
        saveCostBasis: (walletId, costUsd) => feed.saveCostBasis(walletId, costUsd),
        saveManualHedge: input => feed.saveManualHedge(input),
        deleteManualHedge: id => feed.deleteManualHedge(id),
        alertsView: () => feed.alertsView(),
        saveAlerts: body => feed.saveAlerts(body),
        testAlert: () => feed.testAlert(),
      })]),
    };
  });

  const page = await openPage(t, browser, site, size);
  const consoleErrors = [];
  const failedUrls = [];
  page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
  page.on('response', res => { if (res.status() >= 400) failedUrls.push(`${res.status()} ${new URL(res.url()).pathname}`); });
  await page.goto(site.origin + '/#/cap-yt');
  await page.getByRole('heading', { name: 'Cap Pendle YT-stcUSD' }).waitFor();
  return {
    page, consoleErrors, failedUrls, sentTests,
    async refreshWith(mode) {
      sourceMode = mode;
      clock += 30_000;
      await page.getByRole('button', { name: '立即刷新' }).click();
    },
  };
}

describe('cap-yt browser', { concurrency: 2 }, () => {
  test('桌面 1280×800：核心面板、图表切换、成本编辑、手动对冲增删改与零地址泄露', async t => {
    const { page, consoleErrors, failedUrls, sentTests, refreshWith } = await startCapYtPage(t, viewport);

    // 校验核心文本、Morpho 借贷池面板与零 42 位用户地址泄露（合约折叠区未展开）
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(bodyText.includes('我的 YT-stcUSD 仓位'));
    assert.ok(bodyText.includes('已累计 $CAP 奖励'));
    assert.ok(bodyText.includes('主力钱包 (…1a2b)'));
    assert.ok(bodyText.includes('链上待下小时计入'));
    assert.ok(bodyText.includes('PT-stcUSD / USDC'));
    assert.ok(bodyText.includes('待放量 / 冒烟'));
    assert.equal(bodyText.includes(W1_ADDR), false, '页面文本绝不含用户完整 EVM 地址');
    assert.equal(bodyText.includes(W2_ADDR), false, '页面文本绝不含用户完整 EVM 地址');

    // 校验 YT 到期进度条（桌面用例时钟早于起息日：活动未开始，进度 0%，给出剩余倒计时）
    const maturityRegion = page.getByRole('region', { name: 'YT 到期进度' });
    await maturityRegion.getByText('活动未开始').waitFor();
    await maturityRegion.getByText(/距到期还剩 116 天 1[56] 小时/).waitFor();
    await maturityRegion.getByText('起息 2026-11-26 09:00 UTC').waitFor();
    await maturityRegion.getByText('到期 2027-03-18 00:00 UTC').waitFor();
    const desktopProgress = Number(await maturityRegion.locator('progress').getAttribute('value'));
    assert.equal(desktopProgress, 0);

    // 校验多所 CAP 资金费率表的单边未平仓量与覆盖合计行
    const fundingRegion = page.getByRole('region', { name: '多所 CAP 永续资金费率' });
    await fundingRegion.getByText(/未平仓量按单边 USD/).waitFor();
    await fundingRegion.locator('tbody').getByText('$18.50M').waitFor();
    await fundingRegion.locator('tbody').getByText('$5.62M').waitFor();
    await fundingRegion.locator('tbody').getByText('$1.94M').waitFor();
    await fundingRegion.locator('tbody').getByText('$880.0k').waitFor();
    const fundingFooter = fundingRegion.locator('tfoot');
    await fundingFooter.getByText('合计').waitFor();
    await fundingFooter.getByText('4/5 所').waitFor();
    await fundingFooter.getByText('$26.94M').waitFor();

    // 无水平溢出、无非 tooltip 内联 style
    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.capyt-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `桌面端水平溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, '不允许在业务组件写内联 style');

    // 立即刷新 -> 触发 10 秒冷却提示
    await page.getByRole('button', { name: '立即刷新' }).click();
    await page.getByText(/冷却中/).waitFor();

    // 图表页签与周期切换
    await page.getByRole('tab', { name: '全网累计已发 $CAP' }).click();
    await page.getByRole('button', { name: '30天' }).click();
    await page.locator('.capyt-chart-box svg').waitFor();

    // 钱包成本编辑并持久化（W1 录入 $42,500 + W2 150k YT 回退现值 $6,675 = 混合基准 $49,175）
    const costInput = page.locator('.capyt-inline-edit input').first();
    await costInput.fill('42500');
    await page.locator('.capyt-inline-edit button', { hasText: '保存' }).first().click();
    await page.getByText('已录入 + 现值折算 $49,175.00').waitFor();

    // 建议对冲：默认进入「临到期渐进 (γ=1)」并展示日期对冲节奏表，支持曲线档位、预算、绝对锚、折叠压力表及切回「暴涨容错」
    const planPanel = page.getByRole('region', { name: '建议对冲与暴涨容错' });
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();
    await planPanel.getByText('个人累计进度 s（已累计 / 预期总计）').waitFor();
    const scheduleTable = planPanel.getByRole('table', { name: '日期对冲节奏表' });
    await scheduleTable.locator('tr.capyt-row-highlight', { hasText: '现在' }).waitFor();
    await scheduleTable.locator('tr', { hasText: '2027-03-18' }).waitFor();
    await planPanel.getByRole('button', { name: '偏早锁利 (γ=0.5)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=0\.5/ }).waitFor();
    await planPanel.getByRole('button', { name: '满空已累计 (γ=0)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=0/ }).waitFor();
    await planPanel.getByRole('button', { name: '均衡 (γ=1)' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();

    // 展开折叠币价压力表
    await planPanel.locator('.capyt-sub-details summary').click();
    await planPanel.getByRole('table', { name: '币价压力表' }).locator('tr.capyt-row-highlight').waitFor();

    // 预算受限与绝对价格上限在日期节奏表中的呈现
    await planPanel.getByLabel(/空单保证金预算/).fill('100');
    await planPanel.getByText('（受保证金预算限制）').waitFor();
    await scheduleTable.locator('.capyt-tag.warn', { hasText: '受限' }).first().waitFor();
    await planPanel.getByRole('button', { name: '绝对价格上限' }).click();
    const anchorInput = planPanel.getByLabel(/锚定价 USD/);
    await anchorInput.waitFor();
    assert.ok(Number(await anchorInput.inputValue()) > 0, '首次切到绝对上限应以现价填入锚定价');
    await planPanel.getByText(/价格上限 [$][0-9]/).first().waitFor();
    await anchorInput.fill('0.000001');
    await planPanel.getByText(/现价已到或超过价格上限/).waitFor();
    await scheduleTable.locator('.capyt-tag.err', { hasText: '超上限' }).first().waitFor();
    await anchorInput.fill('');
    await planPanel.getByText(/绝对上限须填写/).waitFor();
    await planPanel.getByRole('button', { name: '相对现价' }).click();
    await planPanel.getByLabel(/空单保证金预算/).fill('');

    // 切换至「暴涨容错」模式核验原有时间 × 价格表与压力表回归
    await planPanel.getByRole('button', { name: '暴涨容错' }).click();
    await planPanel.getByRole('heading', { name: /90 天容错 10×/ }).waitFor();
    await planPanel.getByRole('table', { name: '币价压力表' }).locator('tr.capyt-row-highlight').waitFor();
    const planGrid = planPanel.getByRole('table', { name: '时间与价格双维度对冲表' });
    await planGrid.locator('tr.capyt-row-highlight', { hasText: '现在' }).waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('8');
    await planPanel.getByRole('heading', { name: /90 天容错 8×/ }).waitFor();
    await planPanel.getByLabel(/空单保证金预算/).fill('100');
    await planPanel.getByText('（受保证金预算限制）').waitFor();
    await planGrid.locator('td.num', { hasText: '%' }).first().waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('1');
    await planPanel.getByText(/容错倍数须在/).waitFor();
    await planPanel.getByLabel(/容错倍数/).fill('10');
    await planPanel.getByLabel(/空单保证金预算/).fill('');
    await planPanel.getByRole('button', { name: '临到期渐进' }).click();
    await planPanel.getByRole('heading', { name: /临到期渐进 γ=1/ }).waitFor();

    // 手动 CAP 对冲新增 -> 编辑 -> 删除
    const hedgeForm = page.locator('.capyt-hedge-form');
    await hedgeForm.getByLabel('交易所').fill('Variational');
    await hedgeForm.getByLabel('做空 CAP 数量').fill('120000');
    await hedgeForm.getByLabel('开仓均价 USD（选填）').fill('0.0415');
    await hedgeForm.getByLabel('备注（选填）').fill('浏览器验收补仓');
    await hedgeForm.getByRole('button', { name: '登记手动对冲' }).click();
    await page.getByText('Variational').first().waitFor();
    await page.getByText('浏览器验收补仓').waitFor();

    await page.getByRole('button', { name: '编辑' }).first().click();
    await hedgeForm.getByLabel('备注（选填）').fill('浏览器验收已更新');
    await hedgeForm.getByRole('button', { name: '更新手动对冲' }).click();
    await page.getByText('浏览器验收已更新').waitFor();

    await page.getByRole('button', { name: '删除' }).first().click();
    await page.waitForFunction(() => !document.body.innerText.includes('浏览器验收已更新'));

    // 展开飞书监控与告警折叠面板：启用、修改阈值保存、发送测试通知
    await page.locator('.capyt-alerts-summary').click();
    const alertsPanel = page.locator('.capyt-alerts-panel');
    await alertsPanel.getByLabel(/启用飞书告警/).check();
    await alertsPanel.getByLabel(/Implied APY 上限/).fill('17.5');
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/已保存并启用飞书告警/).waitFor();
    await alertsPanel.getByText(/已开启 · 6 项/).waitFor();

    await alertsPanel.getByRole('button', { name: '发送测试通知' }).click();
    await alertsPanel.getByText(/已发送测试卡片到「测试飞书机器人」/).waitFor();
    assert.equal(sentTests.length, 1);

    // 成本已成功保存，但旧响应晚于本轮价格失败到达。放行后不得恢复旧方案。
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    await page.route('**/api/cap-yt/cost-basis', async route => {
      const response = await route.fetch();
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await costInput.fill('42501');
    await page.locator('.capyt-inline-edit button', { hasText: '保存' }).first().click();
    try {
      await held.promise;
      await refreshWith('rateOnly');
      await planPanel.getByText('等待有效的 CAP 价格').waitFor();
    } finally {
      release.resolve();
    }
    await page.locator('.capyt-inline-edit button', { hasText: '保存中' }).waitFor({ state: 'hidden' });
    await planPanel.getByText('等待有效的 CAP 价格').waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    await page.getByRole('region', { name: '多所 CAP 永续资金费率' }).getByText('-0.0065%').waitFor();
    await refreshWith('stale');
    await planPanel.getByText(/等待自动持仓更新/).waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    await refreshWith('live');
    await planPanel.getByText('当前空单 → 调整').waitFor();
    await page.locator('.capyt-alerts-summary').click();
    await alertsPanel.getByRole('button', { name: '发送测试通知' }).waitFor({ state: 'hidden' });
    await page.locator('.capyt-alerts-summary').click();
    await alertsPanel.getByText('近 5 分钟净买暂不可用').waitFor();
    await alertsPanel.getByText(/PT 买入扫描.*测试扫描中断/).waitFor();

    // 展开态下再次确认无水平溢出与零内联 style，并抽检 390×844 窄屏下带日期节奏表的布局不溢出
    const expandedLayout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.capyt-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(expandedLayout.overflow <= 1, `展开告警面板后桌面端水平溢出 ${expandedLayout.overflow}px`);
    assert.equal(expandedLayout.inlineStyles, 0, '告警面板不允许内联 style');

    await page.setViewportSize(mobile);
    const narrowPopulated = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      inlineStyles: [...document.querySelectorAll('.capyt-page [style]')].filter(el => !el.closest('.svg-plot')).length,
    }));
    assert.ok(narrowPopulated.overflow <= 1, `带日期节奏表的 390px 窄屏水平溢出 ${narrowPopulated.overflow}px`);
    assert.equal(narrowPopulated.inlineStyles, 0, '带日期节奏表的 390px 窄屏不允许内联 style');

    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `非外壳可选接口零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  test('移动端 390×844 与空地址引导态：无水平溢出且正常引导至资产页', async t => {
    const { page, consoleErrors, failedUrls } = await startCapYtPage(t, mobile, {
      empty: true,
      initialClock: Date.UTC(2026, 11, 17, 12, 30, 0),
    });
    await page.getByText('资产模块尚未添加 EVM 钱包地址').waitFor();
    const mobileMaturity = page.getByRole('region', { name: 'YT 到期进度' });
    await mobileMaturity.getByText('距到期还剩 90 天 11 小时').waitFor();
    await mobileMaturity.getByText('已过 18.9% · 剩 81.1%').waitFor();
    const mobileProgress = Number(await mobileMaturity.locator('progress').getAttribute('value'));
    assert.ok(mobileProgress > 18.8 && mobileProgress < 19.1, `移动端 YT 进度值异常: ${mobileProgress}`);
    const mobileFundingFooter = page.getByRole('region', { name: '多所 CAP 永续资金费率' }).locator('tfoot');
    await mobileFundingFooter.getByText('4/5 所').waitFor();
    await mobileFundingFooter.getByText('$26.94M').waitFor();
    const planPanel = page.getByRole('region', { name: '建议对冲与暴涨容错' });
    await planPanel.getByText('等待导入资产并配置 EVM 钱包').waitFor();
    assert.doesNotMatch(await planPanel.innerText(), /当前空单 → 调整|加空|减空|建议空单/);
    await page.getByRole('region', { name: 'CAP 空单对冲明细' }).getByText('资产自动', { exact: true }).waitFor();
    await page.locator('.capyt-alerts-summary').click();
    await page.locator('.capyt-alerts-panel').getByRole('button', { name: '发送测试通知' }).waitFor();
    const mobileLayout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.capyt-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(mobileLayout.overflow <= 1, `移动端水平溢出 ${mobileLayout.overflow}px`);
    assert.equal(mobileLayout.inlineStyles, 0, '移动端不允许在业务组件写内联 style');
    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `非外壳可选接口零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });
});
