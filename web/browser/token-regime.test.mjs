// 币种阶段与见顶见底研判页真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { BUILTIN_CEX_SEEDS } from '../../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../../src/token-regime/store.ts';
import { hidden, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

const ONDO_ADDR = '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3';
const MM_ADDR = '0x111111111111111111111111111111111111abcd';
const BN_HOT = BUILTIN_CEX_SEEDS[0].address;
const BN_HOT2 = BUILTIN_CEX_SEEDS[1].address;

let browser;
before(async () => {
  browser = await launchBrowser();
});
after(async () => {
  await browser?.close().catch(() => {});
});

async function startTokenRegimePage(t, size, { alertOutboxAvailable = true } = {}) {
  const clock = Date.UTC(2026, 11, 11, 10, 0, 0);
  const sentTests = [];
  const samples = { radar: 0, history: 0 };

  const site = await serve(t, async h => {
    const store = createTokenRegimeStore({ dir: h.dir, log: () => {} });
    store.saveWatchedToken({
      id: 'ondo',
      symbol: 'ONDO',
      displayName: 'Ondo Finance',
      llamaSlug: 'ondo-finance',
      totalSupply: 10_000_000_000,
      notes: '浏览器验收样本',
      chains: [{ chainId: 1, tokenAddress: ONDO_ADDR, decimals: 18, blockscoutBaseUrl: null }],
    }, clock - 86_400_000);

    store.saveAddressTag({
      chainId: 1,
      address: MM_ADDR,
      tokenId: 'ondo',
      tagType: 'market_maker',
      label: '做市商 A',
      exchangeName: null,
    }, clock - 3_600_000);

    store.saveUnlockEvent({
      tokenId: 'ondo',
      unlockAt: clock + 3 * 86_400_000,
      amountTokens: 15_000_000,
      pctCirculating: 1.85,
      category: 'vc_investor',
      recipientAddress: MM_ADDR,
      note: '早期私募解锁',
    }, clock - 3_600_000);

    store.saveUnlockEvent({
      tokenId: 'ondo',
      unlockAt: clock + 5 * 86_400_000,
      amountTokens: 40_000_000,
      pctCirculating: 4.5,
      category: 'ecosystem',
      recipientAddress: null,
      note: '生态多签留存',
    }, clock - 3_600_000);

    const hour = 3_600_000;
    const baseTs = Math.floor(clock / hour) * hour;
    const bars = [];
    for (let i = 36; i >= 0; i--) {
      const ts = baseTs - i * hour;
      const progress = (36 - i) / 36;
      const price = i > 4 ? 1.1 + progress * 0.72 : 1.8 - (4 - i) * 0.015;
      const oiBn = i > 4 ? 120_000_000 + progress * 20_000_000 : 138_000_000 * (1 - (5 - i) * 0.045);
      const oiOkx = oiBn * 0.55;
      const fr = i > 4 ? 0.00065 : -0.00005;
      for (const [ex, oi] of [['binance', oiBn], ['okx', oiOkx]]) {
        bars.push({
          tokenId: 'ondo',
          exchange: ex,
          interval: '1h',
          bucketTs: ts,
          closePrice: Number(price.toFixed(4)),
          oiCoin: Math.round(oi),
          oiUsd: Math.round(oi * price),
          fundingRate8h: fr,
          volumeUsd: 8_000_000,
        });
      }
    }

    const feed = createTokenRegimeFeed({
      dir: h.dir,
      store,
      now: () => clock,
      refreshCooldownMs: 0,
      alertRobotName: '测试飞书机器人',
      alertOutboxAvailable,
      alertNotify: () => alertOutboxAvailable,
      alertSendTest: async text => { sentTests.push(text); },
      clients: {
        async fetchBulkPerpMarkets() {
          samples.radar++;
          return {
            rows: [
              { exchange: 'binance', symbol: 'ONDOUSDT', base: 'ONDO', price: 1.74, change24hPct: -1.4, fundingRate8h: -0.00005, fundingAnnualizedPct: -5.5, oiCoin: 108_000_000, oiUsd: 187_920_000, volume24hUsd: 240_000_000, updatedAt: clock },
              { exchange: 'okx', symbol: 'ONDO-USDT-SWAP', base: 'ONDO', price: 1.742, change24hPct: -1.3, fundingRate8h: -0.00004, fundingAnnualizedPct: -4.4, oiCoin: 59_000_000, oiUsd: 102_778_000, volume24hUsd: 110_000_000, updatedAt: clock },
              { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: 0.84, change24hPct: 12.5, fundingRate8h: -0.00072, fundingAnnualizedPct: -78.8, oiCoin: 42_000_000, oiUsd: 35_280_000, volume24hUsd: 88_000_000, updatedAt: clock },
              { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: 0.842, change24hPct: 12.8, fundingRate8h: -0.00012, fundingAnnualizedPct: -13.1, oiCoin: 11_000_000, oiUsd: 9_262_000, volume24hUsd: 19_000_000, updatedAt: clock },
            ],
            venueStatus: {
              okx: { ok: true, at: clock, cooldownUntil: null, error: null },
              bybit: { ok: true, at: clock, cooldownUntil: null, error: null },
              gate: { ok: true, at: clock, cooldownUntil: null, error: null },
              binance: { ok: true, at: clock, cooldownUntil: null, error: null },
            },
          };
        },
        async fetchBinanceOpenInterestBatch() {
          return new Map([['ONDO', 108_000_000]]);
        },
        async fetchTokenPerpHistory(tokenId) {
          samples.history++;
          if (tokenId !== 'ondo') return [];
          return [
            { exchange: 'binance', ok: true, bars: bars.filter(b => b.exchange === 'binance'), latestOiCoin: 108_000_000, latestFunding8h: -0.00005, error: null },
            { exchange: 'okx', ok: true, bars: bars.filter(b => b.exchange === 'okx'), latestOiCoin: 59_000_000, latestFunding8h: -0.00004, error: null },
            { exchange: 'bybit', ok: false, bars: [], latestOiCoin: null, latestFunding8h: null, error: '未收录' },
          ];
        },
        async scanErc20Transfers() {
          return {
            ok: true,
            events: [
              { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'aa'.repeat(32)}`, logIndex: 1, blockNumber: 22_000_100, timestamp: clock - 1_800_000, fromAddress: MM_ADDR, toAddress: BN_HOT, amountTokens: 280_000 },
              { chainId: 1, tokenAddress: ONDO_ADDR, txHash: `0x${'bb'.repeat(32)}`, logIndex: 2, blockNumber: 22_000_105, timestamp: clock - 900_000, fromAddress: BN_HOT, toAddress: BN_HOT2, amountTokens: 600_000 },
            ],
            lastBlock: 22_000_110,
            firstBlock: 21_992_910,
            firstBlockAt: clock - 86_400_000,
            lastBlockAt: clock,
            lastBlockHash: `0x${'cc'.repeat(32)}`,
            reorgDetected: false,
            truncated: false,
            endpointLabel: 'mock-rpc',
            error: null,
          };
        },
        async fetchHolders() {
          return {
            ok: true,
            sourceMode: 'blockscout_v2',
            totalSupply: 10_000_000_000,
            holders: [
              { address: MM_ADDR, balanceTokens: 480_000_000, sharePct: 4.8 },
              { address: BN_HOT, balanceTokens: 310_000_000, sharePct: 3.1 },
              { address: '0x3333333333333333333333333333333333334444', balanceTokens: 215_000_000, sharePct: 2.15 },
            ],
            error: null,
            blockscoutCooldownUntil: null,
          };
        },
        async fetchDexScreenerBatch() {
          const byAddress = new Map();
          byAddress.set(`1:${ONDO_ADDR}`, {
            pools: [{
              dexId: 'uniswap',
              pairAddress: '0x9999999999999999999999999999999999991111',
              chainId: 1,
              tokenAddress: ONDO_ADDR,
              quoteSymbol: 'WETH',
              priceUsd: 1.74,
              liquidityUsd: 6_200_000,
              volumeM5: 185_000,
              volumeH1: 2_450_000,
              volumeH6: 11_800_000,
              volumeH24: 38_400_000,
              buysM5: 18,
              sellsM5: 36,
              buysH1: 112,
              sellsH1: 198,
              buysH24: 1820,
              sellsH24: 2650,
              fdvUsd: 17_400_000_000,
            }],
          });
          return { byAddress, error: null };
        },
        async fetchLlamaValuation() {
          return { ok: true, tvlUsd: 620_000_000, fdvUsd: 17_400_000_000, mcapUsd: 2_500_000_000, source: 'DefiLlama', error: null };
        },
        async searchCandidates(query) {
          const sym = query.trim().toUpperCase();
          return {
            query,
            contracts: [{
              chainId: 8453,
              chainName: 'Base',
              tokenAddress: '0x5555555555555555555555555555555555556666',
              symbol: sym,
              name: `${sym} Token`,
              liquidityUsd: 3_400_000,
              priceUsd: 0.84,
              dexId: 'aerodrome',
              pairAddress: '0x7777777777777777777777777777777777778888',
              fdvUsd: 840_000_000,
            }],
            protocols: [{ slug: sym.toLowerCase(), name: `${sym} Protocol`, symbol: sym, tvlUsd: 45_000_000, category: 'DeFi' }],
            errors: [],
          };
        },
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });

    await feed.refreshNow();
    t.after(() => feed.close());

    return {
      moduleHttp: registerModuleHttp([tokenRegimeHttp({
        state: opts => feed.stateView(opts),
        detail: (id, r, iv, opts) => feed.detailView(id, r, iv, opts),
        search: (q, sig) => feed.searchCandidates(q, sig),
        refresh: (tid, sig) => feed.refreshNow(tid, sig),
        saveWatchedToken: inp => feed.saveWatchedToken(inp),
        deleteWatchedToken: id => feed.deleteWatchedToken(id),
        saveAddressTag: inp => feed.saveAddressTag(inp),
        deleteAddressTag: (cid, addr, tid) => feed.deleteAddressTag(cid, addr, tid),
        saveUnlockEvent: inp => feed.saveUnlockEvent(inp),
        deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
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
  await page.goto(site.origin + '/#/token-regime');
  await page.getByRole('heading', { name: '币种阶段与见顶见底研判' }).waitFor();
  await page.getByRole('heading', { name: '区域三 · ONDO 四维研判与叠图复盘' }).waitFor();
  return { page, consoleErrors, failedUrls, sentTests, samples };
}

describe('token-regime browser', { concurrency: 2 }, () => {
  for (const size of [viewport, mobile]) test(`雷达记住标签、口径、排序和币种 ${size.width}`, async t => {
    const { page } = await startTokenRegimePage(t, size);
    const search = page.getByLabel('搜索雷达币种');
    const toolbar = page.locator('.token-regime-toolbar').filter({ has: search });
    const tag = toolbar.getByRole('button', { name: '跨所费差' });
    await tag.click();
    await toolbar.getByLabel('口径').selectOption('all');
    await toolbar.getByLabel('排序').selectOption('oiUsd');
    await search.fill('ONDO');
    await page.reload();
    assert.equal(await search.inputValue(), 'ONDO');
    assert.equal(await tag.getAttribute('aria-pressed'), 'true');
    assert.equal(await toolbar.getByLabel('口径').inputValue(), 'all');
    assert.equal(await toolbar.getByLabel('排序').inputValue(), 'oiUsd');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: join(process.env.TP_FILTER_SHOTS, `radar-${size.width}.png`), caret: 'initial' });
  });

  for (const size of [viewport, mobile]) test(`#278 行情队列不可用时保留机器人名称并禁用测试卡片 ${size.width}`, async t => {
    const { page, sentTests } = await startTokenRegimePage(t, size, { alertOutboxAvailable: false });
    await page.locator('.token-regime-alerts-summary').click();
    const panel = page.locator('.token-regime-alerts-panel');
    await panel.getByText(/已配置「测试飞书机器人」，告警队列不可用/).waitFor();
    const button = panel.getByRole('button', { name: '发送测试卡片' });
    await button.waitFor();
    assert.ok(await button.isDisabled());
    assert.doesNotMatch(await panel.innerText(), /未配置飞书监控机器人|推送到 测试飞书机器人/);
    assert.equal(sentTests.length, 0);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    if (process.env.TP_ALERT_PANEL_SHOTS) {
      await panel.screenshot({ path: join(process.env.TP_ALERT_PANEL_SHOTS, `token-regime-${size.width}.png`) });
    }
  });

  test('总览与详情分别标记 503、断网时的缓存快照，重读成功才恢复开关与覆盖结论', async t => {
    const { page } = await startTokenRegimePage(t, viewport);
    const button = name => page.getByRole('button', { name, exact: true });
    const lostState = page.getByRole('alert').filter({ hasText: /总览失联.*上次总览快照 \d\d-\d\d \d\d:\d\d/ });
    const lostDetail = page.getByRole('alert').filter({ hasText: /详情失联.*上次详情快照 \d\d-\d\d \d\d:\d\d/ });
    const complete = page.getByText(/1h、24h 均完整/);
    await complete.waitFor();
    await hidden(page, true);
    const stateResume = await nextRequest(page, '**/api/token-regime/state');
    const detailResume = await nextRequest(page, '**/api/token-regime/detail?*');
    await hidden(page, false);
    const [stateRead, detailRead] = await Promise.all([stateResume.taken, detailResume.taken]);
    assert.ok(await button('立即刷新').isDisabled());
    assert.equal(await page.getByText(/正在核对总览|正在核对详情/).count(), 0);
    await Promise.all([stateRead.fallback(), detailRead.fallback()]);
    await complete.waitFor();
    await page.route('**/api/token-regime/state', route => json(route, { message: '总览请求失败' }, 503), { times: 1 });
    await page.route('**/api/token-regime/detail?*', route => json(route, { message: '详情请求失败' }, 503), { times: 1 });
    await hidden(page, true);
    await hidden(page, false);
    await lostState.waitFor();
    await lostDetail.waitFor();
    assert.ok(await button('后台采样状态未知').isDisabled());
    assert.ok(await button('ONDO 采样状态未知').isDisabled());
    assert.ok(await button('立即刷新').isDisabled());
    assert.equal(await page.getByText('数据源正常').count(), 0);
    assert.equal(await complete.count(), 0);
    await page.getByText(/当前资金流窗口覆盖待核实/).waitFor();
    await button('重读总览').click();
    await button('暂停后台采样').waitFor();
    assert.ok(await lostDetail.isVisible());
    await button('重读详情').click();
    await complete.waitFor();

    await page.context().setOffline(true);
    await lostState.filter({ hasText: '网络离线' }).waitFor();
    await lostDetail.filter({ hasText: '网络离线' }).waitFor();
    assert.equal(await complete.count(), 0);
    await page.context().setOffline(false);
    await button('暂停后台采样').waitFor();
    await complete.waitFor();
  });

  test('采样开关：全局暂停与刷新页面保留单币偏好，恢复后先采雷达再启单币', async t => {
    const { page, samples } = await startTokenRegimePage(t, viewport);
    const button = name => page.getByRole('button', { name, exact: true });
    const before = { ...samples };
    const candidate = await nextRequest(page, '**/api/token-regime/search?*');
    await page.locator('tr', { hasText: 'STRN' }).first().getByRole('button', { name: '+ 加入观察池' }).click();
    await button('检索中…').waitFor();
    await button('暂停 ONDO 采样').click();
    await button('恢复 ONDO 采样').waitFor();
    await page.getByText(/若有采样正在进行，本轮会中断/).waitFor();
    await (await candidate.taken).continue();
    await page.getByRole('button', { name: /Base · STRN/ }).waitFor();
    await button('暂停后台采样').click();
    await button('恢复后台采样').waitFor();
    await page.reload();
    await button('恢复后台采样').waitFor();
    assert.ok(await button('立即刷新').isDisabled());
    assert.ok(await button('恢复 ONDO 采样').isDisabled());
    await page.getByRole('heading', { name: /区域三 · ONDO/ }).waitFor();
    assert.deepEqual(samples, before);

    await button('恢复后台采样').click();
    await button('立即刷新').click();
    await page.getByText('已刷新全市场雷达与已启用的观察币').waitFor();
    assert.deepEqual(samples, { radar: before.radar + 1, history: before.history });
    await button('恢复 ONDO 采样').click();
    await button('暂停 ONDO 采样').waitFor();
    await button('立即刷新').click();
    await page.getByText('已刷新全市场雷达与已启用的观察币').waitFor();
    assert.equal(samples.radar, before.radar + 2);
    assert.ok(samples.history > before.history);
  });

  test('桌面 1280×800：初筛雷达一键入池、三联同步叠图、打标签、真假解锁区分、飞书告警与零 CSP/溢出', async t => {
    const { page, consoleErrors, failedUrls, sentTests } = await startTokenRegimePage(t, viewport);

    // 校验四大区块与核心内容（高位派发预警、做市商充所、CEX 内部归集已剔除、真外部抛压 vs 假内部解锁）
    const bodyText = await page.evaluate(() => document.body.innerText);
    assert.ok(bodyText.includes('区域一 · 全市场初筛雷达'));
    assert.ok(bodyText.includes('区域二 · 深度观察池总览'));
    assert.ok(bodyText.includes('区域三 · ONDO 四维研判与叠图复盘'));
    assert.ok(bodyText.includes('高位派发预警'));
    assert.ok(bodyText.includes('做市商充所'));
    assert.ok(bodyText.includes('CEX 内部归集(已剔除)'));
    assert.ok(bodyText.includes('1h、24h 均完整'));
    assert.ok(bodyText.includes('最近 150 笔'));
    assert.match(bodyText, /持仓快照 \d\d-\d\d \d\d:\d\d/);
    assert.match(bodyText, /估值采样于 \d\d-\d\d \d\d:\d\d/);
    const oiTable = page.locator('table', { hasText: '最新 1h OI 桶起点' });
    assert.match(await oiTable.locator('tr', { hasText: 'binance' }).locator('td').nth(2).innerText(), /\d\d-\d\d \d\d:\d\d/);
    assert.ok(bodyText.includes('真外部抛压'));
    assert.ok(bodyText.includes('假内部解锁'));

    // 校验三联同步 SvgPlot 渲染并测试指针悬停三层联动
    const svgs = page.locator('.token-regime-chart-box svg');
    assert.equal(await svgs.count(), 3, '三联同步叠图应包含 3 个 SVG');
    await svgs.first().scrollIntoViewIfNeeded();
    await svgs.first().hover();
    await page.locator('.token-regime-tip').first().waitFor();
    assert.equal(await page.locator('.token-regime-tip').count(), 3, '共享 HoverStore 应联动显示三层图表提示');

    // 零横向溢出、零非 tooltip 内联 style
    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.token-regime-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `桌面端横向溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, '业务组件不允许内联 style');

    // 初筛雷达一键加入观察池（STRN）：弹出表单并加载 DexScreener 候选，点击候选人工核验后提交
    const strnRow = page.locator('tr', { hasText: 'STRN' }).first();
    await strnRow.getByRole('button', { name: '+ 加入观察池' }).click();
    await page.getByRole('button', { name: /Base · STRN/ }).click();
    await page.getByRole('button', { name: '确认加入观察池' }).click();
    await page.getByText('已将 STRN 加入深度观察池').waitFor();

    // 切回 ONDO 详情，给持仓榜地址手动打标签
    await page.locator('button.token-regime-link-btn', { hasText: 'ONDO' }).click();
    await page.getByRole('heading', { name: /区域三 · ONDO/ }).waitFor();
    await page.getByRole('button', { name: '打标签' }).nth(2).click();
    await page.locator('.token-regime-mini-form').first().getByLabel('备注名称').fill('观察大户 C');
    await page.getByRole('button', { name: '保存地址标签' }).click();
    await page.getByText('地址标签已保存并即时重算').waitFor();

    // 展开飞书告警面板 -> 启用、保存、发测试卡片
    await page.locator('.token-regime-alerts-summary').click();
    const alertsPanel = page.locator('.token-regime-alerts-panel');
    await alertsPanel.getByLabel(/启用飞书告警/).check();
    await alertsPanel.getByRole('button', { name: '保存告警设置' }).click();
    await alertsPanel.getByText(/已保存并启用币种阶段飞书告警/).waitFor();
    await alertsPanel.getByRole('button', { name: '发送测试卡片' }).click();
    await alertsPanel.getByText(/已发送测试卡片到「测试飞书机器人」/).waitFor();
    assert.equal(sentTests.length, 1);

    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `非外壳可选接口零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `零非预期控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });

  test('移动端 390×844：四大区块与告警面板零横向溢出、零内联样式、零报错', async t => {
    const { page, consoleErrors, failedUrls } = await startTokenRegimePage(t, mobile);
    await page.locator('.token-regime-alerts-summary').click();
    await page.locator('.token-regime-alerts-panel').getByRole('button', { name: '发送测试卡片' }).waitFor();

    const layout = await page.evaluate(() => {
      const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const inlineStyles = [...document.querySelectorAll('.token-regime-page [style]')].filter(el => !el.closest('.svg-plot')).length;
      return { overflow, inlineStyles };
    });
    assert.ok(layout.overflow <= 1, `移动端横向溢出 ${layout.overflow}px`);
    assert.equal(layout.inlineStyles, 0, '移动端不允许内联 style');
    assert.deepEqual(failedUrls.filter(u => !/^404 \/api\/(update|host|read-token)$/.test(u)), [], `移动端零 4xx/5xx（failedUrls=${JSON.stringify(failedUrls)}）`);
    assert.deepEqual(consoleErrors.filter(m => !m.includes('status of 404')), [], `移动端零控制台错误（consoleErrors=${JSON.stringify(consoleErrors)}）`);
  });
});
