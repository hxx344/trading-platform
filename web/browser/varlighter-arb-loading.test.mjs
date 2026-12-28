// DEX 价差「自适应套利」页签（#/varlighter/arb，docs/dexspread.md 第 78 节）并发加载、预热态、乐观锁与口径失效浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../../src/varlighter/arb-adaptive.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../../src/varlighter/engine.ts';
import { createLiveKeysStore } from '../../src/varlighter/livekeys.ts';
import {
  DEFAULT_LIVE_EXEC, DEFAULT_LIVE_SETTINGS, LIVE_EXEC_BRAKES_KEY, LIVE_EXEC_KEY, LIVE_EXEC_MORE_KEY, LIVE_SETTINGS_KEY,
} from '../../src/varlighter/live.ts';
import { makeTempDir, removeTempDir } from '../../test/helpers/temp-dir.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { DEFAULT_GLOBAL } from '../../src/varlighter/strategy.ts';
import { json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

function makeSample(symbol, t) {
  return {
    symbol,
    t,
    receivedAt: t,
    decisionAt: t,
    captureKind: 'decision',
    regime: 'rth',
    ratio: 1,
    aAt: t, aMark: 180, aIndex: 180, aFunding: 0.00001,
    aBid0: 179.95, aAsk0: 180.05, aBid1k: 179.94, aAsk1k: 180.06, aBid100k: 179.9, aAsk100k: 180.1,
    aBidRx: 179.95, aAskRx: 180.05, aRxAt: t, aBidTk: null, aAskTk: null, aTkAt: null, aTkQty: null, aTkReceivedAt: null,
    bAt: t, bMark: 180, bIndex: 180, bFunding: 0.00001,
    bBid0: 179.95, bAsk0: 180.05, bBid1k: 179.94, bAsk1k: 180.06, bBid100k: 179.9, bAsk100k: 180.1,
    bBidRx: 179.95, bAskRx: 180.05, bRxAt: t, bBidTk: null, bAskTk: null, bTkAt: null, bTkQty: null, bTkReceivedAt: null,
  };
}

async function waitUntil(pred, label, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function createArbSite(t, onStore = null, withLiveKeys = false) {
  const clock = Date.UTC(2026, 11, 10, 15, 0, 0);
  const store = openVarLighterStore(':memory:');
  const keyDir = withLiveKeys ? makeTempDir('arb-browser-keys-') : null;
  const liveKeys = keyDir ? createLiveKeysStore(keyDir) : undefined;
  const symbols = ['NVDA', 'AAPL'];
  const pairKeys = symbols.map(sym => `xyz:${sym}|entropy:${sym}`);
  const growthBySym = { NVDA: 'enabled', AAPL: 'enabled' };

  store.setState(SETTINGS_KEY, {
    revision: 5,
    global: { ...DEFAULT_GLOBAL, windowHours: 24, minSamples: 10, slippageBps: 1, minNetBps: 1 },
    symbols: {},
    confirmed: pairKeys,
    combos: ['xyz|entropy'],
    pairs: [],
    auto: [],
  }, clock);
  store.setState(ARB_CONFIG_KEY, { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [pairKeys[0]], refreshSec: 300 }, clock);
  store.addSamples(pairKeys.flatMap(symbol =>
    Array.from({ length: 15 }, (_, i) => makeSample(symbol, clock - (20 - i) * 60_000)),
  ));
  onStore?.(store, clock, pairKeys);

  const engine = createVarLighterEngine({
    store,
    ...(liveKeys ? { liveKeys } : {}),
    now: () => clock,
    signerProblem: () => null,
    connect: () => ({ readyState: 1, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }),
    fetchImpl: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (body.type === 'metaAndAssetCtxs') {
        const dex = body.dex === 'xyz' ? 'xyz' : 'io';
        return Response.json([
          {
            universe: symbols.map(sym => ({
              name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1',
              growthMode: dex === 'xyz' ? growthBySym[sym] : 'enabled',
            })),
            collateralToken: 0,
          },
          symbols.map(() => ({ markPx: '180.0', oraclePx: '180.0', funding: '0.00001' })),
        ]);
      }
      return Response.json({});
    },
  });
  await engine.refreshCatalog(new AbortController().signal, 'entropy');
  await engine.refreshCatalog(new AbortController().signal, 'xyz');

  let stopped = false;
  const waiters = [];
  const pause = () => new Promise(resolve => { if (stopped) resolve(); else waiters.push(resolve); });
  const tick = () => { for (const release of waiters.splice(0)) release(); };
  // 条件等待启动期活跃配对 NVDA 预热完成（不调用 views.arb()，避免提前将冷候选 AAPL 入队预热）
  let warmCalls = 0;
  const origSamples = store.liveRecommendationSamples.bind(store);
  store.liveRecommendationSamples = (...args) => { warmCalls++; return origSamples(...args); };
  const loopPromise = engine.loop({ stopped: () => stopped, pause });
  t.after(async () => {
    stopped = true;
    tick();
    await loopPromise;
    engine.close();
    if (keyDir) removeTempDir(keyDir);
  });
  await waitUntil(() => warmCalls >= 1, 'NVDA 启动预热');

  const site = await serve(t, () => ({ views: { varlighter: localDexForward(varLighterViews({ engine, error: null })) } }));
  return { site, engine, growthBySym, pairKeys, tick };
}

test('DEX 自适应切换窗口时丢弃旧图和统计，拒绝错窗响应，重进按新窗口恢复', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const { site } = await createArbSite(t);
  const page = await openPage(t, browser, site, viewport);
  const viz = page.getByRole('region', { name: '配对自适应参数演化示波器' });
  const footer = viz.locator('.vl-arb-viz-footer');
  await page.goto(site.origin + '/#/varlighter/arb');
  await footer.waitFor();
  const short = viz.getByRole('button', { name: '6 小时', exact: true });
  const held = await nextRequest(page, '**/api/varlighter/arb/history*hours=6*');
  await short.click();
  const route = await held.taken;
  await viz.getByText(/正在因果重放 6 小时/).waitFor();
  assert.equal(await footer.count(), 0);
  assert.equal(await viz.locator('.vl-arb-viz-canvas .svg-plot-surface').count(), 0);
  const response = await route.fetch();
  assert.equal(response.status(), 200);
  assert.equal((await response.json()).hours, 6);
  await route.fulfill({ json: { ...await response.json(), hours: 24 } });
  await viz.getByText(/时间窗与当前选择不符/).waitFor();
  assert.equal(await footer.count(), 0);
  assert.equal(await viz.getByText(/暂无可绘制/).count(), 0);
  await page.reload();
  await footer.waitFor();
  assert.equal(await short.getAttribute('aria-pressed'), 'true');
});

test('DEX 总览和自适应候选各自恢复筛选、排序，不触发策略写入', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const { site } = await createArbSite(t);
  for (const size of [viewport, mobile]) {
    const page = await openPage(t, browser, site, size);
    const writes = [];
    page.on('request', request => {
      if (request.url().includes('/api/varlighter/') && request.method() !== 'GET') writes.push(request.url());
    });
    await page.goto(site.origin + '/#/varlighter');
    const overview = page.getByRole('searchbox', { name: '筛选标的' });
    const symbol = page.locator('.vl-overview th').filter({ hasText: '标的' });
    await symbol.getByRole('button').click();
    await overview.fill('NVDA');
    await page.goto(site.origin + '/#/varlighter/arb');
    const candidates = page.getByRole('region', { name: '自适应配对面板' });
    const all = candidates.getByRole('button', { name: /全部候选/ });
    await all.click();
    await candidates.getByRole('searchbox').fill('AAPL');
    await page.reload();
    assert.equal(await all.getAttribute('aria-pressed'), 'true');
    assert.equal(await candidates.getByRole('searchbox').inputValue(), 'AAPL');
    await candidates.locator('tbody tr', { hasText: 'AAPL' }).first().waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/arb-' + size.width + '.png' });
    await page.goto(site.origin + '/#/varlighter');
    assert.equal(await overview.inputValue(), 'NVDA');
    assert.equal(await symbol.getAttribute('aria-sort'), 'ascending');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/dex-' + size.width + '.png' });
    assert.deepEqual(writes, []);
  }
});

test('DEX 总览只有选中配对读取历史，切换、筛选与查看过期样本均不触发策略写入', async t => {
  const browser = await launchBrowser();
  try {
    const { site, pairKeys } = await createArbSite(t);
    const page = await openPage(t, browser, site, viewport);
    const reads = [], writes = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname === '/api/varlighter/symbol') reads.push(url.searchParams.get('symbol'));
      if (url.pathname.startsWith('/api/varlighter/') && request.method() !== 'GET') writes.push(url.pathname);
    });
    await page.goto(`${site.origin}/#/varlighter`);
    const plot = page.locator('.vl-history .svg-plot-surface');
    await plot.waitFor();
    assert.equal(reads.length, 1);
    const second = pairKeys.find(key => key !== reads[0]);
    const pick = page.locator('.vl-pair-pick[aria-pressed=false]').first();
    const held = await nextRequest(page, '**/api/varlighter/symbol?*');
    await pick.click();
    const route = await held.taken;
    assert.equal(reads.at(-1), second);
    assert.equal(await plot.count(), 0, '切配对后不展示上一次曲线');
    await route.continue();
    await plot.waitFor();
    // 冷启动时总览可能尚未采到第一条实时样本。库里的末个历史点固定在六分钟前。
    await page.locator('.vl-history-caption').getByText(/样本已过期/).waitFor();
    assert.equal(await page.locator('.vl-threshold').count(), 0);
    await page.getByRole('button', { name: '15m', exact: true }).click();
    assert.deepEqual(reads, [reads[0], second], '十五分钟共用一小时请求');
    await page.getByRole('searchbox', { name: '筛选标的' }).fill('NO_SUCH_PAIR');
    await page.getByText('没有符合筛选的配对').waitFor();
    assert.equal(await plot.count(), 0);
    await page.setViewportSize(mobile);
    await page.getByRole('searchbox', { name: '筛选标的' }).fill('NVDA');
    await plot.waitFor();
    assert.equal(reads.at(-1), pairKeys[0]);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
      && document.querySelector('.vl-inspector').getBoundingClientRect().bottom <= document.querySelector('.vl-pair-list').getBoundingClientRect().top), true);
    assert.deepEqual(writes, []);
  } finally { await browser.close(); }
});

test('DEX 自适应套利页与 /state 并发加载、优先采用 ArbView.settingsRevision 切模式，且口径变更不残留旧示波器快照（1280×800 与 390×844）', async t => {
  const browser = await launchBrowser();
  try {
    // 双视口各自独立引擎顺序执行，避免交互修改/后台预热跨视口互相污染
    for (const size of [viewport, mobile]) {
      const { site, engine, growthBySym, pairKeys, tick } = await createArbSite(t);
      const page = await openPage(t, browser, site, size);
      const failedApi = [];
      page.on('response', res => {
        if (res.url().includes('/api/varlighter/') && res.status() >= 400) failedApi.push(`${res.status()} ${res.url()}`);
      });

      // 1) 挂住 /api/varlighter/state，验证 /api/varlighter/arb 不等 /state 返回即可独立渲染
      const heldState = await nextRequest(page, '**/api/varlighter/state');
      const arbReply = page.waitForResponse(res => res.url().endsWith('/api/varlighter/arb') && res.ok());
      await page.goto(`${site.origin}/#/varlighter/arb`);
      await arbReply;

      assert.equal(await page.locator('nav[aria-label="DEX 价差页签"] a[aria-current="page"]').textContent(), '自适应套利');
      await page.getByRole('heading', { name: '自适应参数量化示波器' }).waitFor();

      // 2) 切换到「全部候选」检查冷候选 AAPL 的预热态文案与示波器轨条
      const candSection = page.getByRole('region', { name: '自适应配对面板' });
      await candSection.getByRole('button', { name: /全部候选/ }).click();
      const aaplRow = candSection.locator('tbody tr', { hasText: 'AAPL' }).first();
      await aaplRow.waitFor();
      await aaplRow.getByText('计算中', { exact: true }).waitFor();
      await aaplRow.getByText('后台预热参数中…').waitFor();
      assert.equal(await aaplRow.getByText('就绪，等待价差越线').count(), 0, '冷候选不得误显示「就绪，等待价差越线」');

      const rail = page.getByRole('tablist', { name: '切换监控配对' });
      await rail.getByRole('button', { name: /全部候选 \(2\)/ }).click();
      const aaplTab = rail.getByRole('tab', { name: /AAPL/ });
      await aaplTab.waitFor();
      await aaplTab.getByText('预热中', { exact: true }).waitFor();

      // 3) 放行 /state 并注入滞后的旧 revision=1（模拟 30s 慢轮询滞后），验证切配对模式仍使用 ArbView.settingsRevision=5 成功提交
      const stateRoute = await heldState.taken;
      const realState = engine.views.state();
      await json(stateRoute, { ...realState, settings: { ...realState.settings, revision: 1 } });

      let postedRevision = null;
      await page.route('**/api/varlighter/commands/v1/pair-mode', async route => {
        const body = route.request().postDataJSON();
        postedRevision = body?.input?.revision ?? null;
        await route.continue();
      }, { times: 1 });
      const modeReply = page.waitForResponse(res => res.url().includes('/commands/v1/pair-mode') && res.ok());
      await aaplRow.getByRole('button', { name: '启用自适应' }).click();
      await modeReply;
      assert.equal(postedRevision, 5, '切配对模式应优先采用每 5s 刷新的 ArbView.settingsRevision，而非滞后的 stateView.settings.revision');

      // 4) 桌面端额外验证 P1 #2：冷候选已有旧 history（ready: true）时，growthMode 翻转且 adaptive: null、/arb/history 挂起，示波器立即显示「参数预热中」不残留旧「自适应就绪」
      if (size.width === viewport.width) {
        // 先停用 AAPL 使其回到冷候选并预热拿到 ready: true 的 history
        const disableReply = page.waitForResponse(res => res.url().includes('/commands/v1/pair-mode') && res.ok());
        await aaplRow.getByRole('button', { name: '停用' }).click();
        await disableReply;
        tick();
        await waitUntil(() => engine.views.arb().candidates.find(c => c.key === pairKeys[1])?.adaptive?.ready === true, 'AAPL 后台预热');

        const histLoaded = page.waitForResponse(res => res.url().includes('/api/varlighter/arb/history') && res.url().includes('AAPL') && res.ok());
        await aaplTab.click();
        await histLoaded;
        const viz = page.getByRole('region', { name: '配对自适应参数演化示波器' });
        await viz.getByText('自适应就绪', { exact: true }).waitFor();

        // 挂起下一次 /arb/history 请求并翻转 AAPL growthMode，下一次 /arb 返回 adaptive: null 与 growthMode: disabled
        const heldHistory = await nextRequest(page, '**/api/varlighter/arb/history*');
        growthBySym.AAPL = 'disabled';
        await engine.refreshCatalog(new AbortController().signal, 'xyz');
        const nextArb = page.waitForResponse(res => res.url().endsWith('/api/varlighter/arb') && res.ok());
        // 触发手动刷新或等待 5s 轮询（切回再切到页面最快，直接等下一次 5s 轮询即可，超时 6s 内必到）
        await nextArb;
        await viz.getByText('参数预热中', { exact: true }).waitFor();
        assert.equal(await viz.getByText('自适应就绪', { exact: true }).count(), 0, '口径变更且 adaptive 为空时示波器不得残留旧 history.current 的自适应就绪');
        const histRoute = await heldHistory.taken;
        await histRoute.abort();
      }

      assert.deepEqual(failedApi, [], '不应出现失败的 /api/varlighter/* 请求');
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `视口 ${size.width}×${size.height} 不应出现横向溢出`,
      );
    }
  } finally {
    await browser.close();
  }
});

test('DEX 自适应套利页：4–10 bps 宽哥预设、5 秒波幅熔断倍数、惩罚拆解与禁翻仓标签真实渲染（1280×800 与 390×844）', async t => {
  const browser = await launchBrowser();
  try {
    for (const size of [viewport, mobile]) {
      const { site } = await createArbSite(t, (store, clock, pairKeys) => {
        store.setState(LIVE_SETTINGS_KEY, {
          ...DEFAULT_LIVE_SETTINGS,
          pairs: [pairKeys[0]],
          limits: { ...DEFAULT_LIVE_SETTINGS.limits, perTradeUsd: 300, maxOpen: 8, slippageBps: 50 },
        }, clock);
        store.setState(LIVE_EXEC_KEY, { ...DEFAULT_LIVE_EXEC, openLegASlippageBps: 2, confirmMs: 0, autoSizeByBalance: true }, clock);
        store.setState(LIVE_EXEC_MORE_KEY, { firstLeg: 'entropy', hedgeWaitSec: 3, hedgeRetryMs: 500, hedgeAbortBps: 10, hedgeEdgeBps: 1, revertMinNetBps: 0 }, clock);
        store.setState(LIVE_EXEC_BRAKES_KEY, { hedgeQuietMs: 0, openQuoteMaxAgeMs: 15_000, openSignalMaxLagMs: 2_000, volatilityPauseBps: 100, volatilityPauseSec: 300, missPauseCount: 3, missPauseSec: 300, momentumBlockBps: 0 }, clock);
        store.setState(ARB_CONFIG_KEY, {
          ...DEFAULT_ARB_CONFIG,
          enabled: true,
          pairs: [pairKeys[0]],
          profile: 'l2_band',
          inventoryMode: 'rolling',
          openMode: 'parallel_ioc',
          l2HedgeMode: 'wide_ioc',
          l2PreSendGuard: true,
          l2ShortVolMult: 3,
          clipUsd: 300,
          maxPairNotionalUsd: 2000,
          maxClipsPerPair: 8,
          clipCooldownSec: 1,
          clipStepBps: 0,
          minIocSlippageBps: 4,
          maxIocSlippageBps: 10,
          minEntryBps: 5.5,
          maxEntryBps: 50,
          minExitBps: DEFAULT_ARB_CONFIG.minExitBps,
          maxExitBps: DEFAULT_ARB_CONFIG.maxExitBps,
          fundingWeight: DEFAULT_ARB_CONFIG.fundingWeight,
          maxFundingTiltBps: DEFAULT_ARB_CONFIG.maxFundingTiltBps,
          refreshSec: DEFAULT_ARB_CONFIG.refreshSec,
        }, clock);
        for (let i = 1; i <= 6; i++) {
          store.saveLive({
            id: `ui-loss-${i}`, paperId: `ui-loss-${i}`, symbol: pairKeys[0], direction: 'a_rich', ratio: 1,
            state: 'closed', step: 'settle', openMode: 'parallel_ioc',
            openedAt: clock - 120_000 - i * 10_000, updatedAt: clock - 60_000 - i * 10_000, closedAt: clock - 60_000 - i * 10_000,
            a: { venue: 'xyz', symbol: 'xyz:NVDA', side: 'sell', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 180.4, feesUsd: 0.2, estimated: false },
            b: { venue: 'entropy', symbol: 'io:NVDA', side: 'buy', qty: 1, entryQuote: 180, exitQty: 1, exitQuote: 179.6, feesUsd: 0.1, estimated: false },
            plan: { qty: 1, limit: 180 }, pending: null, tries: 1, retryAt: 0, closeReason: 'stop', singleLeg: false, netUsd: -2.0, note: 'loss',
            orders: [
              { leg: 'a', role: 'openA', clientId: 100 + i, orderId: '', side: 'sell', qty: 1, limit: 180, reduceOnly: false, sentAt: clock - 120_000, confirmAt: clock - 119_000, filledQty: 1, avgPrice: 179.89, slippageBps: 6.0, latencyMs: 800 },
              { leg: 'b', role: 'openB', clientId: 200 + i, orderId: '', side: 'buy', qty: 1, limit: 180, reduceOnly: false, sentAt: clock - 120_000, confirmAt: clock - 119_000, filledQty: 1, avgPrice: 180.11, slippageBps: 6.0, latencyMs: 800 },
            ],
            strategy: { notionalUsd: 180, entrySpread: 5, entryBaseline: 0, entryRegime: 'rth', aFeeBps: 0.9, bFeeBps: 0.2, estimated: false, arb: true, l2Band: true },
          });
        }
      }, true);
      const page = await openPage(t, browser, site, size);
      const failedApi = [];
      page.on('response', res => {
        if (res.url().includes('/api/varlighter/') && res.status() >= 400) failedApi.push(`${res.status()} ${res.url()}`);
      });
      const consoleErrors = [];
      page.on('console', msg => {
        const txt = msg.text();
        if (msg.type() === 'error' && !txt.includes('status of 404 (Not Found)')) consoleErrors.push(txt);
      });

      await page.goto(`${site.origin}/#/varlighter/arb`);
      await page.getByRole('heading', { name: '自适应参数量化示波器' }).waitFor();

      const kuange = page.getByLabel('宽哥实盘 1:1 预设同步');
      await kuange.getByText(/4–10 bps/).waitFor();
      await kuange.getByText(/5 秒短窗波幅门禁/).waitFor();

      await page.locator('details.vl-arb-adv summary').click();
      const shortVolInput = page.locator('label.vl-field', { hasText: '5 秒波幅熔断倍数' }).locator('input');
      assert.equal(await shortVolInput.inputValue(), '3');

      await page.getByText(/基准 = max\(成本底线, .*\) \+ 遥测惩罚/).waitFor();
      await page.getByRole('button', { name: '明细' }).first().click();
      await page.getByText(/含超额滑点 \+6\.4/).waitFor();
      await page.getByText('惩罚期禁用（仅纯减仓）').waitFor();

      const layoutCheck = await page.evaluate(() => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        inlineStyles: document.querySelectorAll('.vl-arb-kuange [style], .vl-arb-detail [style], .vl-arb-adv [style]').length,
        hasNan: document.body.innerText.includes('NaN'),
      }));
      assert.equal(layoutCheck.overflow, false, `视口 ${size.width}×${size.height} 不应出现横向溢出`);
      assert.equal(layoutCheck.inlineStyles, 0, '严禁内联 style 属性');
      assert.equal(layoutCheck.hasNan, false, '页面文本不应包含 NaN');
      assert.deepEqual(failedApi, [], '不应出现失败的 /api/varlighter/* 请求');
      assert.deepEqual(consoleErrors, [], `不应有控制台 error：${consoleErrors.join('; ')}`);
    }
  } finally {
    await browser.close();
  }
});

test('DEX 未开启态零 404（含冷启动直达 #/varlighter/arb）与已下线 #/xyz-lab 回落总览（1280×800 与 390×844）', async t => {
  const browser = await launchBrowser();
  try {
    const site = await serve(t, () => ({ views: {} }));
    for (const size of [viewport, mobile]) {
      const page = await openPage(t, browser, site, size);
      let varlighterRequests = 0;
      await page.route('**/api/varlighter/**', async route => {
        varlighterRequests++;
        await route.abort();
      });

      await page.goto(`${site.origin}/#/varlighter`);
      const vlPage = page.locator('[data-varlighter]');
      await vlPage.getByText('DEX 价差服务未开启', { exact: true }).waitFor();
      assert.equal(varlighterRequests, 0, 'DEX 未启用时不得轮询 /api/varlighter/*');
      assert.equal(await vlPage.locator('a[href="#/xyz-lab"]').count(), 0, '不应保留已下线的 #/xyz-lab 链接');
      assert.equal(await vlPage.locator('[style]').count(), 0, '严禁内联 style 属性');
      assert.equal(await page.evaluate(() => document.body.innerText.includes('xyz-io-ladder')), false, '不应提及已停产外部原型服务');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `视口 ${size.width}×${size.height} 不应横向溢出`);

      // 冷启动直接打开 #/varlighter/arb（在 /api/shell 返回前即拦截子页签轮询）
      const coldPage = await openPage(t, browser, site, size);
      let coldVarRequests = 0;
      await coldPage.route('**/api/varlighter/**', async route => {
        coldVarRequests++;
        await route.abort();
      });
      await coldPage.goto(`${site.origin}/#/varlighter/arb`);
      await coldPage.locator('[data-varlighter]').getByText('DEX 价差服务未开启', { exact: true }).waitFor();
      assert.equal(coldVarRequests, 0, '冷启动直达 #/varlighter/arb 在 /api/shell 就绪前亦不得发 /api/varlighter/* 请求');
      await coldPage.close();

      // 访问已移除的 #/xyz-lab 自动回落总览驾驶舱，/api/xyz-lab 返回 404
      await page.goto(`${site.origin}/#/xyz-lab`);
      await page.locator('section.ov-page').waitFor();
      assert.equal(await page.locator('.breadcrumb strong').textContent(), '总览驾驶舱');
      assert.equal(await page.locator('[data-xyz-lab]').count(), 0);
      const apiStatus = await page.evaluate(async () => (await fetch('/api/xyz-lab')).status);
      assert.equal(apiStatus, 404, '已移除接口 /api/xyz-lab 应返回 404');
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
