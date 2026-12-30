// Top 100 链上折价与「砸盘 vs 超发」归因监控页真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { createOnchainDiscountFeed } from '../../src/onchain-discount/feed.ts';
import { onchainDiscountHttp } from '../../src/onchain-discount/http.ts';
import { buildCuratedTargets } from '../../src/onchain-discount/registry.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function buildSeededModule() {
  const now = Date.now();
  const curated = buildCuratedTargets(now);
  const wtao = curated.find(t => t.id === 'curated:1:wtao');
  const wbtc = curated.find(t => t.id === 'curated:1:wbtc');
  const wsteth = curated.find(t => t.id === 'curated:1:wsteth');
  const usdc = curated.find(t => t.id === 'curated:1:usdc');

  // 使用同一内存库预先写入历史点（含折价骤升 + 供给跳变 + Mint 二跳砸盘记录），让页面开屏即渲染双联曲线与证据表
  const feed = createOnchainDiscountFeed({
    dir: ':memory:',
    clock: () => now,
    alertRobotName: '行情告警机器人',
    alertOutboxAvailable: true,
    alertSendTest: async () => undefined,
    clients: {
      fetchTopMarkets: async () => ({ coins: [], updatedAt: now, fresh: true }),
      fetchSpotReferences: async () => new Map([
        ['TAO', {
          anchorSymbol: 'TAO', priceUsd: 160, quorum: 'multi_venue', venueCount: 2, dispersionPct: 0.25, updatedAt: now,
          venues: [
            { venue: 'binance', symbol: 'TAOUSDT', priceUsd: 160, volume24hUsd: 40_000_000, outlier: false },
            { venue: 'okx', symbol: 'TAO-USDT', priceUsd: 160.4, volume24hUsd: 20_000_000, outlier: false },
          ],
        }],
        ['ETH', {
          anchorSymbol: 'ETH', priceUsd: 3000, quorum: 'multi_venue', venueCount: 2, dispersionPct: 0.05, updatedAt: now,
          venues: [
            { venue: 'binance', symbol: 'ETHUSDT', priceUsd: 3000, volume24hUsd: 800_000_000, outlier: false },
            { venue: 'okx', symbol: 'ETH-USDT', priceUsd: 3001, volume24hUsd: 500_000_000, outlier: false },
          ],
        }],
        ['BTC', {
          anchorSymbol: 'BTC', priceUsd: 90_000, quorum: 'multi_venue', venueCount: 2, dispersionPct: 0.05, updatedAt: now,
          venues: [
            { venue: 'binance', symbol: 'BTCUSDT', priceUsd: 90_000, volume24hUsd: 1_000_000_000, outlier: false },
            { venue: 'okx', symbol: 'BTC-USDT', priceUsd: 90_010, volume24hUsd: 800_000_000, outlier: false },
          ],
        }],
      ]),
      fetchDexSnapshots: async () => new Map([
        [wtao.id, {
          onchainPriceUsd: 96, totalLiquidityUsd: 1_500_000, poolCount: 2,
          primaryPool: {
            dexId: 'uniswap', pairAddress: '0xpair1', quoteSymbol: 'WETH',
            priceUsd: 96, liquidityUsd: 1_200_000, volumeM5Usd: 250_000, volumeH1Usd: 2_200_000, volumeH24Usd: 4_000_000,
            buysM5: 5, sellsM5: 40, buysH1: 30, sellsH1: 170, priceChangeM5Pct: -15, priceChangeH1Pct: -40,
          },
          volumeM5Usd: 250_000, volumeH1Usd: 2_200_000, volumeH24Usd: 4_000_000,
          buysM5: 5, sellsM5: 40, buysH1: 30, sellsH1: 170,
          sellPressureM5: 0.8889, sellPressureH1: 0.85, volumeSpikeRatio: 13.2, volumeToLiquidity1h: 1.467,
          priceChangeM5Pct: -15, priceChangeH1Pct: -40, fetchedAt: now,
        }],
        [wbtc.id, {
          onchainPriceUsd: 88_000, totalLiquidityUsd: 25_000_000, poolCount: 2,
          primaryPool: null,
          volumeM5Usd: 150_000, volumeH1Usd: 2_000_000, volumeH24Usd: 40_000_000,
          buysM5: 8, sellsM5: 18, buysH1: 90, sellsH1: 160,
          sellPressureM5: 0.692, sellPressureH1: 0.64, volumeSpikeRatio: 1.2, volumeToLiquidity1h: 0.08,
          priceChangeM5Pct: -0.8, priceChangeH1Pct: -2.2, fetchedAt: now,
        }],
        [wsteth.id, {
          onchainPriceUsd: 3592, totalLiquidityUsd: 45_000_000, poolCount: 3,
          primaryPool: null,
          volumeM5Usd: 200_000, volumeH1Usd: 3_000_000, volumeH24Usd: 60_000_000,
          buysM5: 12, sellsM5: 11, buysH1: 120, sellsH1: 115,
          sellPressureM5: 0.478, sellPressureH1: 0.489, volumeSpikeRatio: 1.2, volumeToLiquidity1h: 0.067,
          priceChangeM5Pct: -0.05, priceChangeH1Pct: -0.1, fetchedAt: now,
        }],
        [usdc.id, {
          onchainPriceUsd: 0.9998, totalLiquidityUsd: 300_000_000, poolCount: 4,
          primaryPool: null,
          volumeM5Usd: 1_000_000, volumeH1Usd: 12_000_000, volumeH24Usd: 280_000_000,
          buysM5: 50, sellsM5: 50, buysH1: 500, sellsH1: 500,
          sellPressureM5: 0.5, sellPressureH1: 0.5, volumeSpikeRatio: 1.0, volumeToLiquidity1h: 0.04,
          priceChangeM5Pct: 0, priceChangeH1Pct: 0, fetchedAt: now,
        }],
      ]),
      fetchSupplySnapshots: async () => new Map([
        [wtao.id, {
          totalSupplyRaw: '215000000000000', totalSupplyFormatted: 215_000,
          blockNumber: 21_500_000, blockTimestampMs: now - 10_000, fresh: true,
          onchainExchangeRate: null, paused: false, rpcLabel: 'eth.sim', error: null,
        }],
        [wbtc.id, {
          totalSupplyRaw: '15000000000000', totalSupplyFormatted: 150_000,
          blockNumber: 21_500_000, blockTimestampMs: now - 10_000, fresh: true,
          onchainExchangeRate: null, paused: false, rpcLabel: 'eth.sim', error: null,
        }],
        [wsteth.id, {
          totalSupplyRaw: '3000000000000000000000000', totalSupplyFormatted: 3_000_000,
          blockNumber: 21_500_000, blockTimestampMs: now - 10_000, fresh: true,
          onchainExchangeRate: 1.2, paused: null, rpcLabel: 'eth.sim', error: null,
        }],
        [usdc.id, {
          totalSupplyRaw: '40000000000000000', totalSupplyFormatted: 40_000_000_000,
          blockNumber: 21_500_000, blockTimestampMs: now - 10_000, fresh: true,
          onchainExchangeRate: null, paused: false, rpcLabel: 'eth.sim', error: null,
        }],
      ]),
      scanEvmMintForensics: async ({ target }) => {
        if (target.id === wbtc.id) {
          return {
            summary: {
              status: 'truncated', scannedFromBlock: 21_499_900, scannedToBlock: 21_500_000,
              mintEventCount1h: 0, mintAmount1h: 0, mintUsd1h: 0, burnAmount1h: 0, netMintAmount1h: 0,
              mintPctOfSupply1h: 0, mintToLiquidityRatio: 0, maxRecipientSoldRatio: null,
              topRecipients: [], scannedAt: now, error: null,
            },
            events: [],
          };
        }
        if (target.id !== wtao.id) {
          return {
            summary: {
              status: 'ok', scannedFromBlock: 21_499_701, scannedToBlock: 21_500_000,
              mintEventCount1h: 0, mintAmount1h: 0, mintUsd1h: 0, burnAmount1h: 0, netMintAmount1h: 0,
              mintPctOfSupply1h: 0, mintToLiquidityRatio: 0, maxRecipientSoldRatio: null,
              topRecipients: [], scannedAt: now, error: null,
            },
            events: [],
          };
        }
        return {
          summary: {
            status: 'ok', scannedFromBlock: 21_499_701, scannedToBlock: 21_500_000,
            mintEventCount1h: 2, mintAmount1h: 15_000, mintUsd1h: 2_400_000, burnAmount1h: 0, netMintAmount1h: 15_000,
            mintPctOfSupply1h: 7.5, mintToLiquidityRatio: 1.6, maxRecipientSoldRatio: 0.92,
            topRecipients: [{ address: '0x000000000000000000000000000000000000bace', amountFormatted: 15_000, amountUsd: 2_400_000, transferredOutRatio: 0.92 }],
            scannedAt: now, error: null,
          },
          events: [{
            targetId: wtao.id,
            chainId: 1,
            txHash: '0x1111111111111111111111111111111111111111111111111111111111111111',
            logIndex: 1,
            blockNumber: 21_499_990,
            blockTimestampMs: now - 120_000,
            recipient: '0x000000000000000000000000000000000000bace',
            amountRaw: '150000000000000',
            amountFormatted: 15_000,
            amountUsd: 2_400_000,
            transferredOutRatio: 0.92,
            observedAt: now,
          }],
        };
      },
      getSourceHealth: () => [
        { key: 'coingecko', label: 'CoinGecko Top100', ok: true, at: now, cooldownUntil: null, error: null },
        { key: 'cex_spot', label: '多所 CEX 现货', ok: true, at: now, cooldownUntil: null, error: null },
        { key: 'dexscreener', label: 'DexScreener 链上价', ok: true, at: now, cooldownUntil: null, error: null },
        { key: 'evm_rpc', label: 'EVM RPC 供给/日志', ok: true, at: now, cooldownUntil: null, error: null },
        { key: 'solana_rpc', label: 'Solana RPC 供给/LST', ok: true, at: now, cooldownUntil: null, error: null },
      ],
      close: async () => undefined,
    },
  });

  // 制造两次刷新（略错开时间戳）以形成至少 2 个曲线点，避免仅 1 点无法画图
  const baseViews = {
    state: () => feed.stateView(),
    detail: (id, range) => {
      const d = feed.detailView(id, range);
      if (d.series.length === 1) {
        const only = d.series[0];
        return {
          ...d,
          series: [
            { ...only, ts: only.ts - 3_600_000, discountPct: 0.3, totalSupplyFormatted: only.totalSupplyFormatted ? only.totalSupplyFormatted * 0.93 : null, verdict: 'normal' },
            only,
          ],
        };
      }
      return d;
    },
    refresh: (targetId, signal) => feed.refreshNow(targetId, signal),
    setSampling: enabled => feed.setSamplingEnabled(enabled),
    saveTarget: input => feed.saveTarget(input),
    deleteTarget: id => feed.deleteTarget(id),
    alertsView: () => feed.alertsView(),
    saveAlerts: body => feed.saveAlerts(body),
    testAlert: () => feed.testAlert(),
  };

  return { feed, moduleHttp: registerModuleHttp([onchainDiscountHttp(baseViews)]), wtaoId: wtao.id, usdcSymbol: usdc.tokenSymbol };
}

describe('onchain-discount page browser acceptance', () => {
  test('1280×800 桌面验收：wTAO 增发+砸盘归因、双联曲线、自定义标的增删、飞书告警保存与零 CSP/溢出', async t => {
    const { feed, moduleHttp } = buildSeededModule();
    t.after(() => feed.close());
    await feed.refreshNow(null);

    const site = await serve(t, () => ({ moduleHttp }));
    const page = await openPage(t, browser, site, viewport);

    await page.goto(`${site.origin}/#/onchain-discount`);
    await page.getByRole('heading', { name: '链上折价与超发监控' }).waitFor();
    await page.locator('.od-table tbody tr').first().waitFor();

    // 1. wTAO 命中「增发+砸盘」且折价 40.00%
    const wtaoRow = page.locator('.od-table tbody tr', { hasText: 'wTAO' }).first();
    await wtaoRow.waitFor();
    assert.match(await wtaoRow.textContent(), /增发\+砸盘/);
    assert.match(await wtaoRow.textContent(), /折价 40\.00%/);

    // 2. 默认隐藏稳定币（USDC 不在主表），勾选「含稳定币」后出现
    assert.equal(await page.locator('.od-table tbody tr', { hasText: 'USDC' }).count(), 0);
    await page.getByLabel('含稳定币').check();
    await page.locator('.od-table tbody tr', { hasText: 'USDC' }).first().waitFor();

    // 3. 点击 wTAO 展开详情，渲染双联 SVG 曲线与 Mint 二跳转出表
    await wtaoRow.locator('button.od-token-btn').click();
    const detailSection = page.getByRole('region', { name: '单标的取证详情' });
    await detailSection.waitFor();
    assert.equal(await detailSection.locator('svg.svg-plot-surface').count(), 2);
    assert.match(await detailSection.textContent(), /92%/);

    // 4. 添加自定义标的（同步校验弹窗表单标签 float 与控件高度）并可展开删除
    await page.getByRole('button', { name: '添加自定义标的' }).click();
    const modal = page.getByRole('region', { name: '添加自定义监控标的' });
    await modal.waitFor();
    const modalLayout = await page.evaluate(() => {
      const m = document.querySelector('[aria-label="添加自定义监控标的"]');
      const span = m?.querySelector('.od-filter-field > span');
      const input = m?.querySelector('.od-filter-field input:not([type="checkbox"])');
      const select = m?.querySelector('.od-filter-field select');
      return {
        spanFloat: span ? getComputedStyle(span).float : null,
        inputHeight: input ? Math.round(input.getBoundingClientRect().height) : null,
        selectHeight: select ? Math.round(select.getBoundingClientRect().height) : null,
      };
    });
    assert.equal(modalLayout.spanFloat, 'none', '弹窗表单标签 span 不得受全局 float:right 影响');
    assert.equal(modalLayout.inputHeight, modalLayout.selectHeight, '弹窗输入框与下拉框高度应对齐');
    await modal.getByLabel('锚定现货币种（如 TAO）').fill('NEAR');
    await modal.getByLabel('链上代币代码（如 wTAO）').fill('wNEAR');
    await modal.getByLabel('合约 / Mint 地址').fill('0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4');
    await modal.getByRole('button', { name: '加入监控' }).click();
    const nearRow = page.locator('.od-table tbody tr', { hasText: 'wNEAR' }).first();
    await nearRow.waitFor();
    await nearRow.locator('button.od-token-btn').click();
    await detailSection.getByRole('button', { name: '删除' }).click();
    await page.waitForFunction(() => ![...document.querySelectorAll('.od-table tbody tr')].some(tr => tr.textContent?.includes('wNEAR')));

    // 5. 飞书告警表单保存成功（同步校验表单标签 float 与输入框高度）
    await page.getByRole('button', { name: '飞书告警' }).click();
    const alertPanel = page.getByRole('region', { name: '链上折价飞书告警设置' });
    await alertPanel.waitFor();
    const alertFormLayout = await page.evaluate(() => {
      const p = document.querySelector('[aria-label="链上折价飞书告警设置"]');
      const span = p?.querySelector('.od-filter-field > span');
      const input = p?.querySelector('.od-filter-field input:not([type="checkbox"])');
      return {
        spanFloat: span ? getComputedStyle(span).float : null,
        inputHeight: input ? Math.round(input.getBoundingClientRect().height) : null,
      };
    });
    assert.equal(alertFormLayout.spanFloat, 'none', '告警表单标签 span 不得受全局 float:right 影响');
    assert.equal(alertFormLayout.inputHeight, 32, '告警表单数字输入框应为 32px (--control-height)');
    await alertPanel.getByLabel('启用链上折价与超发飞书告警').check();
    await alertPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertPanel.getByText('告警配置已保存').waitFor();

    // 6. 检查零内联 style=、页面主体无横向溢出、筛选栏标签与控件高度对齐、截断警告着重色可见
    const layout = await page.evaluate(() => {
      const label = document.querySelector('.od-filter-bar .od-filter-field');
      const span = document.querySelector('.od-filter-bar .od-filter-field > span');
      const searchInput = document.querySelector('.od-filter-bar .od-filter-field input:not([type="checkbox"])');
      const selectEl = document.querySelector('.od-filter-bar .od-filter-field select');
      const warnEl = document.querySelector('.od-table .od-warn');
      const bodyColor = getComputedStyle(document.body).color;
      const tableText = document.querySelector('.od-table')?.textContent ?? '';
      return {
        inlineStyles: document.querySelectorAll('.od-page [style]').length,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        labelDisplay: label ? getComputedStyle(label).display : null,
        labelDir: label ? getComputedStyle(label).flexDirection : null,
        spanFloat: span ? getComputedStyle(span).float : null,
        inputHeight: searchInput ? Math.round(searchInput.getBoundingClientRect().height) : null,
        selectHeight: selectEl ? Math.round(selectEl.getBoundingClientRect().height) : null,
        warnText: warnEl?.textContent?.trim() ?? null,
        warnColorDiffersFromBody: warnEl ? getComputedStyle(warnEl).color !== bodyColor : false,
        hasTotalSupplyMeta: tableText.includes('总供给'),
        hasUntriggeredLabel: tableText.includes('未触发'),
      };
    });
    assert.equal(layout.inlineStyles, 0, '严禁内联 style 属性');
    assert.ok(layout.overflowX <= 1, `桌面端横向溢出: ${layout.overflowX}`);
    assert.equal(layout.labelDisplay, 'flex', '筛选栏字段应为 flex 纵排');
    assert.equal(layout.labelDir, 'column', '筛选栏字段应垂直堆叠');
    assert.equal(layout.spanFloat, 'none', '筛选栏标签 span 严禁被全局 float:right 污染');
    assert.equal(layout.inputHeight, 32, '筛选搜索框高度应为 32px，不得被 aster.css 40px 覆盖');
    assert.equal(layout.inputHeight, layout.selectHeight, '筛选搜索框与下拉框高度应对齐');
    assert.equal(layout.warnText, '扫描截断', 'truncated 且 mintUsd1h=0 时不得被 $0 掩盖截断警告');
    assert.equal(layout.warnColorDiffersFromBody, true, '.od-warn 应有独立告警着重色');
    assert.equal(layout.hasTotalSupplyMeta, true, '主表供给列应展示当前链上总供给');
    assert.equal(layout.hasUntriggeredLabel, true, '未触发按需 Mint 扫描的正常标的应显示「未触发」而非裸破折号');
  });

  test('390×844 移动端验收：零横向溢出、筛选栏媒体查询生效、表格框内独立滚动与零内联样式', async t => {
    const { feed, moduleHttp } = buildSeededModule();
    t.after(() => feed.close());
    await feed.refreshNow(null);

    const site = await serve(t, () => ({ moduleHttp }));
    const page = await openPage(t, browser, site, mobile);

    await page.goto(`${site.origin}/#/onchain-discount`);
    await page.getByRole('heading', { name: '链上折价与超发监控' }).waitFor();
    await page.locator('.od-table tbody tr', { hasText: 'wTAO' }).first().waitFor();

    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.od-filter-bar');
      const search = document.querySelector('.od-filter-bar .od-filter-field.od-search');
      const field = document.querySelector('.od-filter-bar .od-filter-field:not(.od-search)');
      const barInnerW = bar ? bar.clientWidth - parseFloat(getComputedStyle(bar).paddingLeft) - parseFloat(getComputedStyle(bar).paddingRight) : 0;
      const searchW = search ? search.getBoundingClientRect().width : 0;
      return {
        inlineStyles: document.querySelectorAll('.od-page [style]').length,
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        searchFlexBasis: search ? getComputedStyle(search).flexBasis : null,
        fieldFlexBasis: field ? getComputedStyle(field).flexBasis : null,
        searchFillsRow: barInnerW > 0 && Math.abs(searchW - barInnerW) <= 4,
      };
    });
    assert.equal(layout.inlineStyles, 0, '移动端严禁内联 style 属性');
    assert.ok(layout.overflowX <= 1, `移动端横向溢出: ${layout.overflowX}`);
    assert.equal(layout.searchFlexBasis, '100%', '移动端搜索框应命中 @media(max-width:640px) flex-basis: 100%');
    assert.equal(layout.fieldFlexBasis, '46%', '移动端筛选项应命中 @media(max-width:640px) flex-basis: 46%');
    assert.equal(layout.searchFillsRow, true, '移动端搜索框应占满整行宽度');
  });
});

test('P1-6: 飞书告警保存通过 commit 作废延迟旧 GET 竞态、保留保存期新草稿并支持测试卡片即时刷新历史、筛选持久化与哈希深链', async t => {
  const { feed, moduleHttp } = buildSeededModule();
  t.after(() => feed.close());
  await feed.refreshNow(null);

  const site = await serve(t, () => ({ moduleHttp }));
  const page = await openPage(t, browser, site, viewport);

  // 1. 哈希深链 #/onchain-discount/curated:1:wtao 直接展开 wTAO 归因详情面板
  await page.goto(`${site.origin}/#/onchain-discount/curated:1:wtao`);
  const detailSection = page.getByRole('region', { name: '单标的取证详情' });
  await detailSection.waitFor();
  assert.match(await detailSection.innerText(), /wTAO/);

  // 2. 筛选记忆持久化（tp.filters.onchainDiscount.v1）：输入搜索词刷新后仍保留
  const searchInput = page.getByLabel('搜索标的 / 协议 / 地址');
  await searchInput.fill('wTAO');
  await page.reload();
  await page.getByRole('heading', { name: '链上折价与超发监控' }).waitFor();
  assert.equal(await page.getByLabel('搜索标的 / 协议 / 地址').inputValue(), 'wTAO');

  // 3. L089 竞态复现：模拟保存告警时有一条更早发出的慢 GET /api/onchain-discount/alerts（含旧 enabled=false）迟到
  let getAlertsCount = 0;
  let releaseSlowGet;
  const slowGetReady = new Promise(resolve => { releaseSlowGet = resolve; });
  let resolveSlowGate;
  const slowGetGate = new Promise(resolve => { resolveSlowGate = resolve; });

  await page.route('**/api/onchain-discount/alerts', async route => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    getAlertsCount++;
    const res = await route.fetch();
    const body = await res.json();
    if (getAlertsCount === 2) {
      // 第 2 次 GET 刻意延迟，且返回旧态 enabled: false
      releaseSlowGet();
      await slowGetGate;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ...body, config: { ...body.config, enabled: false } }),
      });
      return;
    }
    await route.fulfill({ response: res });
  });

  await page.getByRole('button', { name: '飞书告警' }).click();
  const alertPanel = page.getByRole('region', { name: '链上折价飞书告警设置' });
  await alertPanel.waitFor();

  // 勾选启用并保存，确认保存成功后 enabled=true；紧接着测试卡片点击后自动刷新历史出现 TEST
  const enableBox = alertPanel.getByLabel('启用链上折价与超发飞书告警');
  await enableBox.check();
  await alertPanel.getByRole('button', { name: '保存告警设置' }).click();
  await alertPanel.getByText('告警配置已保存').waitFor();
  assert.equal(await enableBox.isChecked(), true);

  // 点击「发送测试卡片」触发第 2 次 GET（模拟迟到的旧响应），再再次保存确认 commit 优先于旧 GET
  await alertPanel.getByRole('button', { name: '发送测试卡片' }).click();
  await slowGetReady;
  // 在迟到旧 GET 尚未返回前再提交一次保存，commit 必须作废旧 GET
  await alertPanel.getByRole('button', { name: '保存告警设置' }).click();
  await alertPanel.getByText('告警配置已保存').waitFor();
  resolveSlowGate();
  await page.waitForTimeout(250);
  assert.equal(await enableBox.isChecked(), true, '迟到的旧 GET(enabled: false) 绝不能将已保存配置覆回关闭态');

  // 解除拦截后再次点击测试卡片，确认近期推送记录自动刷新并显示 TEST 记录
  await page.unroute('**/api/onchain-discount/alerts');
  await alertPanel.getByRole('button', { name: '发送测试卡片' }).click();
  await alertPanel.getByText(/已通过「行情告警机器人」发送测试卡片/).waitFor();
  await alertPanel.locator('table tbody tr', { hasText: 'TEST' }).first().waitFor();
});
