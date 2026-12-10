// DEX 价差「自适应套利」页签（#/varlighter/arb，docs/dexspread.md 第 78 节）并发加载、预热态、乐观锁与口径失效浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../../src/varlighter/arb-adaptive.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../../src/varlighter/engine.ts';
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

async function createArbSite(t) {
  const clock = Date.UTC(2026, 11, 10, 15, 0, 0);
  const store = openVarLighterStore(':memory:');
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

  const engine = createVarLighterEngine({
    store,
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
  });
  await waitUntil(() => warmCalls >= 1, 'NVDA 启动预热');

  const site = await serve(t, () => ({ views: { varlighter: localDexForward(varLighterViews({ engine, error: null })) } }));
  return { site, engine, growthBySym, pairKeys, tick };
}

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
