// DEX 价差「自适应套利」页签（#/varlighter/arb，docs/dexspread.md 第 78 节）并发加载与预热态浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { ARB_CONFIG_KEY, DEFAULT_ARB_CONFIG } from '../../src/varlighter/arb-adaptive.ts';
import { createVarLighterEngine, SETTINGS_KEY } from '../../src/varlighter/engine.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { DEFAULT_GLOBAL } from '../../src/varlighter/strategy.ts';
import { launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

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

test('DEX 自适应套利页与 /state 并发加载不串行阻塞，且冷候选展示预热态（1280×800 与 390×844）', async t => {
  const clock = Date.UTC(2026, 11, 10, 15, 0, 0);
  const store = openVarLighterStore(':memory:');
  const symbols = ['NVDA', 'AAPL'];
  const pairKeys = symbols.map(sym => `xyz:${sym}|entropy:${sym}`);

  store.setState(SETTINGS_KEY, {
    revision: 3,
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
            universe: symbols.map(sym => ({ name: `${dex}:${sym}`, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' })),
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
  const loopPromise = engine.loop({ stopped: () => stopped, pause });
  t.after(async () => {
    stopped = true;
    for (const release of waiters.splice(0)) release();
    await loopPromise;
    engine.close();
  });
  // 等待启动期的活跃配对（NVDA）后台预热完成，AAPL 保持冷候选状态
  await new Promise(resolve => setTimeout(resolve, 80));

  const site = await serve(t, () => ({ views: { varlighter: localDexForward(varLighterViews({ engine, error: null })) } }));
  const browser = await launchBrowser();
  try {
    await Promise.all([viewport, mobile].map(async size => {
      const page = await openPage(t, browser, site, size);
      const failedApi = [];
      page.on('response', res => {
        if (res.url().includes('/api/varlighter/') && res.status() >= 400) failedApi.push(`${res.status()} ${res.url()}`);
      });

      // 挂住 /api/varlighter/state，验证 /api/varlighter/arb 不等 /state 返回即可独立渲染
      const heldState = await nextRequest(page, '**/api/varlighter/state');
      const arbReply = page.waitForResponse(res => res.url().endsWith('/api/varlighter/arb') && res.ok());
      await page.goto(`${site.origin}/#/varlighter/arb`);
      await arbReply;

      assert.equal(await page.locator('nav[aria-label="DEX 价差页签"] a[aria-current="page"]').textContent(), '自适应套利');
      await page.getByRole('heading', { name: '自适应参数量化示波器' }).waitFor();

      // 切换到「全部候选」检查冷候选 AAPL 的预热态文案与示波器轨条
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

      // 放行 /api/varlighter/state，确认页头数据状态正常接续且全页无横向溢出
      const stateRoute = await heldState.taken;
      const stateReply = page.waitForResponse(res => res.url().endsWith('/api/varlighter/state') && res.ok());
      await stateRoute.continue();
      await stateReply;

      assert.deepEqual(failedApi, [], '不应出现失败的 /api/varlighter/* 请求');
      assert.ok(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        `视口 ${size.width}×${size.height} 不应出现横向溢出`,
      );
    }));
  } finally {
    await browser.close();
  }
});
