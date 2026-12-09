// DEX 价差下单测速页（#/varlighter/order-bench）远价 ALO 挂撤模式与旧版 IOC 兼容浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { createVarLighterEngine } from '../../src/varlighter/engine.ts';
import { ORDER_BENCH_HISTORY_KEY, ORDER_BENCH_PENDING_KEY, ORDER_BENCH_REVIEWED_KEY, ORDER_BENCH_RUNTIME_KEY } from '../../src/varlighter/order-bench.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

class FakeBookSocket {
  readyState = 1;
  onopen = null;
  onmessage = null;
  onclose = null;
  onerror = null;
  constructor(url) {
    this.url = url;
    queueMicrotask(() => { this.onopen?.({}); });
  }
  send(raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    const now = Date.now();
    if (msg.method === 'subscribe' && msg.subscription?.type === 'bbo') {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            channel: 'bbo',
            data: {
              coin: msg.subscription.coin,
              time: now,
              bbo: [{ px: '182.00', sz: '5' }, { px: '182.10', sz: '5' }],
            },
          }),
        });
      });
    } else if (msg.method === 'subscribe' && msg.subscription?.type === 'l2Book') {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            channel: 'l2Book',
            data: {
              coin: msg.subscription.coin,
              time: now,
              levels: [[{ px: '182.00', sz: '5' }], [{ px: '182.10', sz: '5' }]],
            },
          }),
        });
      });
    } else if (msg.type === 'subscribe' && msg.channel === 'market_stats/all') {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'subscribed/market_stats',
            channel: 'market_stats:all',
            market_stats: {
              '110': {
                market_id: 110,
                symbol: 'NVDA',
                mark_price: '182.05',
                index_price: '182.05',
                best_bid_price: '182.05',
                best_ask_price: '182.15',
                current_funding_rate: '0',
              },
            },
          }),
        });
      });
    } else if (msg.type === 'subscribe' && typeof msg.channel === 'string' && msg.channel.startsWith('order_book/')) {
      queueMicrotask(() => {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'subscribed/order_book',
            channel: msg.channel,
            order_book: {
              bids: [{ price: '182.05', size: '5' }],
              asks: [{ price: '182.15', size: '5' }],
            },
          }),
        });
      });
    }
  }
  close() { this.readyState = 3; this.onclose?.({}); }
}

async function checkBenchLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    styled: document.querySelectorAll('[style]').length,
    imgs: document.querySelectorAll('img').length,
    hasForm: Boolean(document.querySelector('[aria-label="发起下单测速"]')),
  }));
  assert.equal(metrics.hasForm, true, `${label}: 缺少下单测速发起面板`);
  assert.equal(metrics.styled, 0, `${label}: 严禁在页面出现内联 style=`);
  assert.equal(metrics.imgs, 0, `${label}: 不应渲染 img 标签`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

describe('varlighter-order-bench', () => {
  test('Entropy 远价 ALO 挂撤模式：模式切换、非 Entropy 重置、确认启动、校准卡片与旧版 IOC 兼容（1280/390）', async t => {
    const store = openVarLighterStore(':memory:');
    const now = Date.now();
    const legacyIocRun = {
      id: 'legacy-ioc-1',
      venue: 'entropy',
      venueName: 'Entropy',
      symbol: 'NVDA',
      method: 'far_ioc',
      count: 2,
      intervalMs: 1_500,
      offsetBps: 300,
      note: '旧版远价 IOC 基线',
      startedAt: now - 300_000,
      finishedAt: now - 295_000,
      status: 'completed',
      stopReason: null,
      infoRttMs: 72,
      accountMode: 'default',
      privateWsSubscribed: null,
      entropyWsReady: true,
      probes: [
        {
          seq: 1,
          clientId: 2 ** 46 + 1,
          sentAt: now - 299_000,
          bid: 182.0,
          ask: 182.1,
          limit: 176.54,
          qty: 0.1,
          notionalUsd: 17.65,
          classification: 'ok',
          prepMs: 6,
          httpMs: 240,
          totalMs: 246,
          confirmSource: 'http_response',
          submitTransport: 'ws',
          status: '远价 IOC 立即拒单',
        },
      ],
      summary: {
        attempted: 1,
        okCount: 1,
        rejectedCount: 0,
        filledCount: 0,
        unknownCount: 0,
        prepMs: { n: 1, min: 6, p50: 6, p90: 6, max: 6, mean: 6 },
        httpMs: { n: 1, min: 240, p50: 240, p90: 240, max: 240, mean: 240 },
        totalMs: { n: 1, min: 246, p50: 246, p90: 246, max: 246, mean: 246 },
        coldTotalMs: 246,
        warmMedianTotalMs: null,
        warmMedianHttpMs: null,
        confirmSources: { sync: 1, ws: 0, rest: 0 },
      },
    };
    store.setState(ORDER_BENCH_HISTORY_KEY, [legacyIocRun], now);
    store.setState(ORDER_BENCH_RUNTIME_KEY, { lastClientId: 2 ** 46 + 1 }, now);
    store.setState(ORDER_BENCH_PENDING_KEY, [], now);
    store.setState(ORDER_BENCH_REVIEWED_KEY, 2 ** 46 + 1, now);

    const address = '0x' + '12'.repeat(20);
    const liveKeysState = {
      entropy: { address, privateKey: '0x' + 'aa'.repeat(32) },
      lighter: { accountIndex: 1001, apiKeyIndex: 3, privateKey: '11'.repeat(40) },
    };
    const liveKeys = {
      read: () => ({ keys: liveKeysState, problem: null }),
      view: () => ({ lighter: true, rh: false, entropy: true, xyz: false, entropy_scalp: false }),
      accounts: () => ({ entropy: { address }, lighter: { accountIndex: 1001 } }),
      set: () => {},
      remove: () => {},
    };

    const chainBaseByClientId = new Map();
    const engine = createVarLighterEngine({
      store,
      accounts: () => ({ accounts: { entropy: { address }, lighter: { accountIndex: 1001 } }, problem: null }),
      liveKeys,
      signerProblem: () => null,
      connect: url => new FakeBookSocket(String(url)),
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u.includes('orderBookDetails')) {
          return Response.json({
            code: 200,
            order_book_details: [{
              symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active',
              size_decimals: 2, price_decimals: 3, min_base_amount: '0.1', min_quote_amount: '10',
              taker_fee: '0.0000', maker_fee: '0.0000', mark_price: '182.05',
            }],
          });
        }
        if (u.includes('/info')) {
          const body = init?.body ? JSON.parse(String(init.body)) : {};
          if (body.type === 'userAbstraction') return Response.json('default');
          if (body.type === 'clearinghouseState') {
            return Response.json({ marginSummary: { accountValue: '500', totalMarginUsed: '0' }, withdrawable: '500', assetPositions: [] });
          }
          return Response.json([
            { universe: [{ name: 'io:NVDA', szDecimals: 2, maxLeverage: 10, growthMode: 'enabled' }], collateralToken: 0 },
            [{ markPx: '182.05', midPx: '182.05', oraclePx: '182.05', funding: '0', openInterest: '1000', dayNtlVlm: '10000' }],
          ]);
        }
        return Response.json({});
      },
      traders: venue => ({
        async place() {
          return { kind: 'done', filledQty: 0, avgPrice: null, note: '远价 IOC 未成交', prepMs: 5, httpMs: 180, totalMs: 185, confirmSource: 'sync', submitTransport: 'ws' };
        },
        async resolve() {
          return { kind: 'absent', reason: '无未决订单' };
        },
        ...(venue === 'entropy'
          ? {
              async placeAlo(order) {
                const sendAt = Date.now();
                const ackAt = sendAt + 260;
                chainBaseByClientId.set(order.clientId, { placeSendAt: sendAt, cancelSendAt: null });
                return {
                  kind: 'resting',
                  oid: 900_001,
                  note: '已挂入簿',
                  sendAt,
                  ackAt,
                  prepMs: 6,
                  httpMs: 260,
                  totalMs: 266,
                  submitTransport: 'ws',
                };
              },
              async cancelByCloid(order) {
                const sendAt = Date.now();
                const ackAt = sendAt + 210;
                const rec = chainBaseByClientId.get(order.clientId);
                if (rec) rec.cancelSendAt = sendAt;
                return {
                  kind: 'canceled',
                  note: '已撤单',
                  sendAt,
                  ackAt,
                  prepMs: 5,
                  httpMs: 210,
                  totalMs: 215,
                  submitTransport: 'ws',
                };
              },
              async queryOrderStatus(order) {
                const rec = chainBaseByClientId.get(order.clientId);
                assert.ok(rec && rec.cancelSendAt !== null, `queryOrderStatus 必须收到匹配 clientId=${order.clientId} 的挂撤时间戳`);
                return {
                  kind: 'order',
                  status: 'canceled',
                  working: false,
                  terminalCanceled: true,
                  filledQty: 0,
                  origQty: order.qty,
                  oid: 900_001,
                  placeChainAt: rec.placeSendAt + 170,
                  statusChainAt: rec.cancelSendAt + 140,
                  note: '查单结果：canceled',
                };
              },
            }
          : {}),
      }),
    });
    t.after(() => engine.close());

    await engine.refreshCatalog(new AbortController().signal, 'entropy');
    await engine.refreshCatalog(new AbortController().signal, 'lighter');
    engine.startStreams();
    // 等待模拟盘口 WS 推送首批买卖一档
    for (let i = 0; i < 30; i++) await new Promise(r => setTimeout(r, 10));
    const ob0 = engine.views.orderBench();
    assert.equal(ob0.keysProblem, null, `keysProblem=${ob0.keysProblem}`);
    assert.equal(ob0.legacyGap ?? null, null, `legacyGap=${JSON.stringify(ob0.legacyGap)}`);
    assert.equal(ob0.venues.find(v => v.venue === 'entropy')?.venueProblem, null);

    const forward = localDexForward(varLighterViews({ engine, error: null }), () => {});
    const site = await serve(t, () => ({ views: { varlighter: forward } }));

    // 1. 桌面端完整交互：模式切换、非 Entropy 重置、确认启动 ALO、校准卡片与旧版 IOC 历史切换
    {
      const page = await openPage(t, browser, site, viewport);
      const consoleErrors = [];
      const failedApi = [];
      page.on('console', msg => {
        if (msg.type() === 'error' && !msg.text().includes('404 (Not Found)')) consoleErrors.push(msg.text());
      });
      page.on('response', res => { if (res.url().includes('/api/varlighter/') && res.status() >= 400) failedApi.push(`${res.status()} ${res.url()}`); });
      await page.route('**/*', route => new URL(route.request().url()).origin === site.origin ? route.continue() : route.abort());

      await page.goto(`${site.origin}/#/varlighter/order-bench`);
      await page.getByRole('group', { name: '选择测速方式' }).waitFor();
      await checkBenchLayout(page, 'desktop-1280:initial');

      // 切换至「远价 ALO 挂撤」：显示驻留时间并更新预览
      await page.getByRole('button', { name: '远价 ALO 挂撤' }).click();
      await page.getByLabel('撤单前驻留（毫秒）').waitFor();
      await page.getByText(/远价 Buy ALO 挂单限价.*驻留 300 ms 后撤单/).first().waitFor();

      // 切换场所到 Lighter：自动回退远价 IOC 并隐藏模式切换与驻留输入框
      await page.getByRole('group', { name: '选择测速场所' }).getByRole('button', { name: 'Lighter', exact: true }).click();
      assert.equal(await page.getByRole('group', { name: '选择测速方式' }).count(), 0, '非 Entropy 场所不应显示 ALO 模式切换');
      assert.equal(await page.getByLabel('撤单前驻留（毫秒）').count(), 0, '非 Entropy 场所应隐藏驻留时间输入框');
      await page.getByText(/远价 Buy IOC 限价/).first().waitFor();

      // 切回 Entropy 并选「远价 ALO 挂撤」，改为 1 笔、驻留 100ms 并启动真实测速
      await page.getByRole('group', { name: '选择测速场所' }).getByRole('button', { name: 'Entropy', exact: true }).click();
      await page.getByRole('button', { name: '远价 ALO 挂撤' }).click();
      await page.getByLabel('探针次数（次）').fill('1');
      await page.getByLabel('撤单前驻留（毫秒）').fill('100');

      const errNote = await page.locator('.vl-note.err').count() ? await page.locator('.vl-note.err').first().textContent() : null;
      assert.equal(errNote, null, `启动前表单报错：${errNote}`);
      await page.getByRole('button', { name: '开始下单测速' }).click();
      await page.getByText(/Buy ALO（Post-Only）挂单.*驻留 100 ms 后按自编号撤单/).first().waitFor();
      await page.getByRole('button', { name: '确认发送探针' }).click();

      // 等待 ALO 测速完成并验证 ALO KPI、真实链上时间戳校准数值与逐笔拆解列（不走时钟偏移回退）
      const calCard = page.getByLabel('预测挂单模拟盘延时校准建议');
      await calCard.waitFor({ timeout: 8_000 });
      await calCard.getByText('链上时间戳 1 笔').first().waitFor();
      assert.equal(await calCard.getByText(/检测到时钟偏移/).count(), 0, '真实链上时间戳路径不应触发时钟偏移回退');
      const calText = await calCard.textContent();
      assert.match(calText ?? '', /simPlaceLatencyMs\s*170 ms/);
      assert.match(calText ?? '', /simCancelLatencyMs\s*140 ms/);
      assert.match(calText ?? '', /simFillNotifyMs\s*90 ms/);
      await page.getByRole('columnheader', { name: '链上挂单（发→链 / 链→回）' }).waitFor();
      await page.getByRole('columnheader', { name: '链上撤单（发→链 / 链→回）' }).waitFor();
      await page.getByText('170 ms / 90 ms').first().waitFor();
      await page.getByText('140 ms / 70 ms').first().waitFor();
      await checkBenchLayout(page, 'desktop-1280:alo-completed');

      // 点击历史中的旧版 far_ioc 记录，验证无回归恢复 IOC 明细视图
      const historyTable = page.getByRole('region', { name: '历史下单测速对比' });
      await historyTable.locator('tbody tr').filter({ hasText: '旧版远价 IOC 基线' }).first().click();
      await page.getByText('全链路确认 P50').first().waitFor();
      assert.equal(await page.getByText('预测挂单模拟盘延时参数建议').count(), 0, '旧版 IOC 记录不应渲染 ALO 校准卡片');
      await checkBenchLayout(page, 'desktop-1280:legacy-ioc');

      assert.deepEqual(consoleErrors, [], '桌面端不应出现 console.error');
      assert.deepEqual(failedApi, [], '桌面端不应出现失败的 /api/varlighter/* 请求');
    }

    // 2. 移动端 390×844 布局与 ALO 校准卡片零溢出验收
    {
      const page = await openPage(t, browser, site, mobile);
      const consoleErrors = [];
      page.on('console', msg => {
        if (msg.type() === 'error' && !msg.text().includes('404 (Not Found)')) consoleErrors.push(msg.text());
      });
      await page.route('**/*', route => new URL(route.request().url()).origin === site.origin ? route.continue() : route.abort());

      await page.goto(`${site.origin}/#/varlighter/order-bench`);
      await page.getByText('预测挂单模拟盘延时参数建议').first().waitFor();
      await page.getByRole('button', { name: '远价 ALO 挂撤' }).click();
      await page.getByLabel('撤单前驻留（毫秒）').waitFor();
      await checkBenchLayout(page, 'mobile-390:alo');
      assert.deepEqual(consoleErrors, [], '移动端不应出现 console.error');
    }
  });
});
