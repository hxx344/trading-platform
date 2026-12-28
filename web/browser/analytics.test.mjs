// 策略级绩效归因与执行质量页面（#/analytics）双视口（1280×800 / 390×844）浏览器验收。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { syncLighterAddress } from '../../src/service/analytics/external-arb/lighter-sync.ts';
import { ExternalArbStore, addressHash } from '../../src/service/analytics/external-arb/store.ts';
import { EXTERNAL_ARB_DB_FILE } from '../../src/service/analytics/external-arb/types.ts';
import { openAnalytics } from '../../src/service/analytics/wiring.ts';
import { openStore } from '../../src/store.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-18T10:00:00+08:00');
const SYNTH_WATCH_A = '0x1111111111111111111111111111111111111111';
const SYNTH_WATCH_B = '0x2222222222222222222222222222222222222222';

function seedExternalArbDb(dir) {
  const ext = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  const wHash = addressHash(SYNTH_WATCH_A);
  ext.addWatchWallet({
    address: SYNTH_WATCH_A,
    label: '合成外部套利钱包',
    scopes: ['evm', 'hyperliquid', 'lighter'],
    nowMs: NOW_MS - 10 * DAY_MS,
  });
  ext.upsertVenueFills([
    {
      fillKey: 'bn:fill:old-strc', strategy: 'apyx-onchain-arb', venue: 'binance', accountRef: 'asset:binance',
      walletHash: null, symbol: 'STRCUSDT', side: 'sell', qty: '2', price: '95', realizedPnlUsd: 17,
      feeUsd: 1, feeAsset: 'USDT', orderId: '88009', txHash: null, tsMs: NOW_MS - 300 * DAY_MS,
      sourceKind: 'fill', credentialRev: 'rev-web',
    },
    {
      fillKey: 'hl:fill:anth-1',
      strategy: 'ant-arb',
      venue: 'hyperliquid',
      accountRef: '0x1111…1111',
      walletHash: wHash,
      symbol: 'io:ANTH',
      side: 'sell',
      qty: '10',
      price: '1550',
      realizedPnlUsd: -420,
      feeUsd: 3.2,
      feeAsset: 'USDC',
      orderId: '5001',
      txHash: '0xanth1',
      tsMs: NOW_MS - 3 * DAY_MS,
      sourceKind: 'fill',
      credentialRev: null,
    },
    {
      fillKey: 'bn:fill:ant-1',
      strategy: 'ant-arb',
      venue: 'binance',
      accountRef: 'asset:binance',
      walletHash: null,
      symbol: 'ANTUSDT',
      side: 'sell',
      qty: '10',
      price: '1610',
      realizedPnlUsd: 680,
      feeUsd: 4.1,
      feeAsset: 'USDT',
      orderId: '88001',
      txHash: null,
      tsMs: NOW_MS - 3 * DAY_MS,
      sourceKind: 'fill',
      credentialRev: 'rev-web',
    },
    {
      fillKey: 'hl:twap:strc-1',
      strategy: 'apyx-onchain-arb',
      venue: 'hyperliquid',
      accountRef: '0x1111…1111',
      walletHash: wHash,
      symbol: 'xyz:STRC',
      side: 'buy',
      qty: '50',
      price: '90',
      realizedPnlUsd: -150,
      feeUsd: 2.5,
      feeAsset: 'USDC',
      orderId: '6003',
      txHash: '0xstrc1',
      tsMs: NOW_MS - 4 * DAY_MS,
      sourceKind: 'twap_slice',
      credentialRev: null,
    },
  ]);
  ext.upsertVenueFunding([
    {
      fundingKey: 'hl:fund:strc-1',
      strategy: 'apyx-onchain-arb',
      venue: 'hyperliquid',
      accountRef: '0x1111…1111',
      walletHash: wHash,
      symbol: 'xyz:STRC',
      amountUsd: 22.5,
      asset: 'USDC',
      tsMs: NOW_MS - 4 * DAY_MS,
      credentialRev: null,
    },
  ]);
  ext.upsertOnchainTxs([
    {
      walletHash: wHash,
      txHash: '0xweb_pendle_buy',
      walletRef: '0x1111…1111',
      blockNumber: 1001,
      tsMs: NOW_MS - 6 * DAY_MS,
      protocol: 'pendle_v4',
      action: 'pendle_trade',
      methodId: null,
      toAddress: null,
      usdcDelta: -850,
      apxDelta: 1000,
      apyDelta: 0,
      otherTokenFlowsJson: '{}',
      ethGasEth: 0.004,
      ethPriceUsd: 3000,
      gasUsd: 12,
      ccipFlagged: false,
      automatedSource: null,
      txStatus: 1,
    },
    {
      walletHash: wHash,
      txHash: '0xweb_cow_sell',
      walletRef: '0x1111…1111',
      blockNumber: 1002,
      tsMs: NOW_MS - 4 * DAY_MS,
      protocol: 'aggregator_swap',
      action: 'cow_swap',
      methodId: null,
      toAddress: null,
      usdcDelta: 1000,
      apxDelta: -1000,
      apyDelta: 0,
      otherTokenFlowsJson: '{}',
      ethGasEth: 0,
      ethPriceUsd: 3000,
      gasUsd: 0,
      ccipFlagged: false,
      automatedSource: null,
      txStatus: 1,
    },
    {
      walletHash: wHash,
      txHash: '0xweb_ccip_out',
      walletRef: '0x1111…1111',
      blockNumber: 1003,
      tsMs: NOW_MS - 2 * DAY_MS,
      protocol: 'ccip_bridge',
      action: 'ccip_bridge_out',
      methodId: null,
      toAddress: null,
      usdcDelta: 0,
      apxDelta: -0.000123,
      apyDelta: 0,
      otherTokenFlowsJson: '{}',
      ethGasEth: 0.002,
      ethPriceUsd: 3000,
      gasUsd: 6,
      ccipFlagged: true,
      automatedSource: null,
      txStatus: 1,
    },
    {
      walletHash: wHash, txHash: '0xweb_morpho', walletRef: '0x1111…1111', blockNumber: 1004,
      tsMs: NOW_MS - 300 * DAY_MS, protocol: 'morpho_blue', action: 'borrow', methodId: null, toAddress: null,
      usdcDelta: 80000, apxDelta: 0, apyDelta: 0, otherTokenFlowsJson: '{}', ethGasEth: 0,
      ethPriceUsd: 3000, gasUsd: 0, ccipFlagged: false, automatedSource: null, txStatus: 1,
    },
  ]);
  ext.upsertCursor({
    streamKey: `hl:fills:${wHash}`,
    strategy: 'shared',
    venue: 'hyperliquid',
    accountRef: '0x1111…1111',
    walletHash: wHash,
    cursorMs: NOW_MS - 3 * DAY_MS,
    cursorBlock: 0,
    lastAttemptAt: NOW_MS - 60_000,
    lastSuccessAt: NOW_MS - 60_000,
    cooldownUntil: 0,
    status: 'ok',
    truncated: false,
    recordCount: 2,
    errorSummary: null,
    credentialRev: null,
  });
  ext.close();
}

async function buildAnalyticsFixture(verified = false) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-analytics-web-'));
  seedExternalArbDb(dir);
  const store = openStore(join(dir, 'executor-live.sqlite'));
  const oilJob = {
    id: 'web-oil-1', action: 'open',
    status: 'completed',
    createdAt: NOW_MS - 2 * DAY_MS,
    legs: [
      { index: 0, venue: 'binance', symbol: 'CLUSDT', accountKey: 'binance:mainnet:demo-a', side: 'long', reduceOnly: false,
        instrument: { contractSize: '1', settleAsset: 'USDT' }, orderSide: 'buy', quantity: '10', quote: { bid: '69.95', ask: '70.00' } },
      { index: 1, venue: 'bybit', symbol: 'BZUSDT', accountKey: 'bybit:mainnet:demo-b', side: 'short', reduceOnly: false,
        instrument: { contractSize: '1', settleAsset: 'USDT' }, orderSide: 'sell', quantity: '10', quote: { bid: '74.00', ask: '74.05' } },
    ],
  };
  store.db.prepare('INSERT INTO jobs(id, status, final, version, created_at, updated_at, json) VALUES (?, ?, 1, 1, ?, ?, ?)')
    .run('web-oil-1', 'completed', oilJob.createdAt, oilJob.createdAt, JSON.stringify(oilJob));
  store.db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)')
    .run('web-op-0', 'web-oil-1', 0, 'binance', 'pa1-weboil1-0', 'filled', JSON.stringify({
      id: 'web-op-0', jobId: 'web-oil-1', leg: 0, state: 'filled',
      venue: 'binance', clientOrderId: 'pa1-weboil1-0', lastCheckedAt: oilJob.createdAt,
      request: { quantity: '10', symbol: 'CLUSDT', clientOrderId: 'pa1-weboil1-0', side: 'buy', positionSide: 'long', reduceOnly: false }, filledQuantity: '10', averagePrice: '70.01',
    }));
  store.db.prepare('INSERT INTO operations(id, job_id, leg, venue, client_order_id, state, settled, version, json) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)')
    .run('web-op-1', 'web-oil-1', 1, 'bybit', 'pa1-weboil1-1', 'filled', JSON.stringify({
      id: 'web-op-1', jobId: 'web-oil-1', leg: 1, state: 'filled',
      venue: 'bybit', clientOrderId: 'pa1-weboil1-1', lastCheckedAt: oilJob.createdAt,
      request: { quantity: '10', symbol: 'BZUSDT', clientOrderId: 'pa1-weboil1-1', side: 'sell', positionSide: 'short', reduceOnly: false }, filledQuantity: '10', averagePrice: '74.00',
    }));

  const equityValues = [
    120_000, 121_400, 123_200, 121_800, 119_100, 120_600, 122_900, 124_500,
    125_200, 124_100, 126_800, 128_400, 127_900, 130_200, 131_600,
  ];
  const trend = equityValues.map((adjusted, idx) => {
    const time = NOW_MS - (equityValues.length - 1 - idx) * DAY_MS;
    const date = new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
    return { id: idx + 1, date, time, total: adjusted, withdrawn: 0, held: adjusted, adjusted };
  });

  const mockExternalArbFetcher = async url => {
    const u = String(url);
    if (u.includes('/apiRestrictions')) return Response.json({
      enableReading: true, enableSpotAndMarginTrading: false, enableFutures: false, enableWithdrawals: false,
      enableInternalTransfer: false, enableVanillaOptions: false, enableMargin: false, permitsUniversalTransfer: false,
    });
    if (u.includes('binance.com')) return Response.json([]);
    if (u.includes('getblocknobytime')) return Response.json({ status: '1', result: '980' });
    if (u.includes('hyperliquid')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.rh.lighter.xyz')) {
      if (u.includes('/account?')) return Response.json({
        code: 200, total: 1, accounts: [{ index: 77, l1_address: SYNTH_WATCH_A,
          positions: [{ symbol: 'ANT', market_id: 4108, sign: -1, position: '1', realized_pnl: '9999' }] }],
      });
      if (u.includes('/trades?')) return Response.json({ code: 200, trades: [{
        trade_id: 444, market_id: 4108, bid_account_id: 77, ask_account_id: 66, is_maker_ask: false,
        price: '151', size: '0.0123', timestamp: NOW_MS - DAY_MS, bid_account_pnl: '32',
      }] });
      return Response.json({ code: 200, position_fundings: [
        { funding_id: 555, market_id: 4108, timestamp: (NOW_MS - DAY_MS) / 1000, change: '-2' },
      ] });
    }
    if (u.includes('lighter')) {
      return new Response(JSON.stringify({ code: 21100, message: 'account not found' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ status: '0', message: 'No transactions found', result: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const ext = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    await syncLighterAddress({
      store: ext, address: SYNTH_WATCH_A, venues: ['rh-lighter'], now: () => NOW_MS,
      fetcher: mockExternalArbFetcher, spacingMs: 0, lookbackStartMs: NOW_MS - 30 * DAY_MS,
    });
  } finally { ext.close(); }

  const analytics = openAnalytics({
    dataDir: dir,
    now: () => NOW_MS,
    externalArbFetcher: mockExternalArbFetcher,
    externalArbSpacingMs: 0,
    storeDb: store.db,
    asset: {
      readExternalArbSources: async () => ({
        evmWallets: [], hyperliquidAddresses: [], lighterAddresses: [],
        binance: { revision: 'rev-web', credential: { apiKey: 'synthetic', apiSecret: 'synthetic' } },
      }),
      history: async () => ({
        imported: true,
        dataKind: 'personal',
        today: '2026-12-18',
        trend,
      }),
    },
    oilEnabled: true,
    oilPnl: {
      analytics: (range, since, at) => {
        return { keys: ['binance:mainnet:demo-a','bybit:mainnet:demo-b'], body: {
          range, totals: range === '7d' ? { realized: '640.00', funding: '95.50', fee: '-72.00' }
            : { realized: '2480.00', funding: '310.20', fee: '-245.50' }, start: since, accounts: oilJob.legs.map(l => ({
            venue: l.venue, ledger: { start: since, coveredUntil: at, syncedAt: at },
            symbols: [{ symbol: l.symbol, realized: '10', fee: '-1', funding: '2.5' }],
            positions: { receivedAt: l.index === 0 ? at : at - 180_000, rows: [{ symbol: l.symbol, side: l.side, quantity: '10' }] },
          })),
        } };
      },
      read: ({ range }) => ({
        currency: 'USDT',
        range,
        status: 'ready',
        totals: range === '7d'
          ? { realized: '640.00', funding: '95.50', fee: '-72.00' }
          : { realized: '2480.00', funding: '310.20', fee: '-245.50' },
      }),
    },
    hynixEnabled: true,
    apyx: {
      views: {
        exec: {
          stateView: () => ({
            status: 'running',
            activePositions: [],
            recentHedges: [
              { status: 'filled', sentAt: NOW_MS - 2 * DAY_MS, ackAt: NOW_MS - 2 * DAY_MS + 115 },
              { status: 'filled', sentAt: NOW_MS - DAY_MS, ackAt: NOW_MS - DAY_MS + 185 },
            ],
          }),
          historyView: () => ({
            items: [
              { id: 'apx-1', mode: 'live', status: 'closed', apxQtyRaw: '100', apxSoldRaw: '100', hedgedStrcQty: '2', unwoundStrcQty: '2', entryUsdcRaw: '20000000000', openedAt: NOW_MS - 6 * DAY_MS, closedAt: NOW_MS - 3 * DAY_MS, hedgeFeeUsd: 18.5, realizedPnlUsd: 420.0 },
              { id: 'apx-obs', mode: 'observe', status: 'closed', openedAt: NOW_MS - 6 * DAY_MS, closedAt: NOW_MS - 3 * DAY_MS, hedgeFeeUsd: 16.0, realizedPnlUsd: 455.0 },
            ],
            next: null,
          }),
        },
        flashLoop: {
          stateView: () => ({
            status: 'running',
            activePositions: [],
            recentTxs: [
              { status: 'confirmed', createdAt: NOW_MS - 2 * DAY_MS },
              { status: 'confirmed', createdAt: NOW_MS - DAY_MS },
            ],
          }),
          historyView: () => ({
            items: [
              { id: 'fl-1', mode: 'live', status: 'closed', equityUsdc: 10000, borrowSharesRaw: '0',
                collateralApyRaw: '200', closedCollateralApyRaw: '200', hedgeQty: '1', unwoundHedgeQty: '1', createdAt: NOW_MS - 4 * DAY_MS, closedAt: NOW_MS - DAY_MS, hedgeFeeUsdc: 12.0, realizedPnlUsdc: 295.0 },
            ],
            next: null,
          }),
        },
      },
    },
    options: {
      running: () => true,
      views: {
        state: () => ({
          tasks: [
            { id: 't1', status: 'completed', acceptedAt: NOW_MS - 3 * DAY_MS },
            { id: 't2', status: 'completed', acceptedAt: NOW_MS - DAY_MS },
          ],
        }),
        performance: () => ({
          groups: [
            { id: 'opt-1', status: 'closed', openedAt: NOW_MS - 10 * DAY_MS, closedAt: NOW_MS - 4 * DAY_MS, openFee: 14, closeFee: 12, deliveryFee: 0, closureKind: 'early', netPnl: 880 },
          ],
        }),
      },
    },
    fundingbook: {
      views: {
        state: () => ({
          running: true,
          rounds: Array.from({ length: 24 }, (_, idx) => ({ id: idx + 1, at: NOW_MS - idx * 3_600_000 })),
          book: { startedAt: NOW_MS - 20 * DAY_MS, initialCapital: 25_000, realized: 45, funding: 380, fees: 28 },
        }),
      },
    },
    mev: {
      views: {
        state: () => ({
          mode: 'live',
          setup: { stage: 'ready', remote: false, error: null },
          tokens: [{ symbol: 'WETH', priceUsd: 3_200 }],
          builders: [{ avgLatencyMs: 64 }],
          transactions: [
            // profitUsd=120.8 已扣 bribeEth=0.006*3200=19.2 -> gross=140, fees=(0.004+0.006)*3200=32, net=120.8-12.8=108
            { createdAt: NOW_MS - 2 * DAY_MS, settledAt: NOW_MS - 2 * DAY_MS, status: 'success', profitUsd: 120.8, feeEth: 0.004, bribeEth: 0.006 },
          ],
          opportunities: [
            { at: NOW_MS - 2 * DAY_MS, netUsd: 165, outcome: 'observed' },
          ],
        }),
      },
    },
  });
  // 在打开浏览器之前运行模块首轮，模拟停服中断后续等待。
  const loop = analytics.module.run({
    stopped: () => false, notReady: () => null,
    pause: (_ms, signal) => new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })),
  });
  await analytics.externalArb.waitForIdle();
  const pending = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  try {
    if (verified) {
      const walletHash = addressHash(SYNTH_WATCH_A);
      const rows = pending.queryOnchainTxsUpTo(NOW_MS);
      const base = rows.find(r => r.protocol === 'morpho_blue');
      const cursor = { walletHash, accountRef: base.walletRef, strategy: 'apyx-onchain-arb', venue: 'ethereum',
        walletFirstMs: base.tsMs, cursorBlock: 2000, cursorMs: NOW_MS, lastAttemptAt: NOW_MS, lastSuccessAt: NOW_MS,
        cooldownUntil: 0, status: 'ok', truncated: false, recordCount: 0, errorSummary: null };
      const event = (kind, n, amount, days) => ({ ...base, txHash: '0xcycle' + n, blockNumber: 1100 + n,
        tsMs: NOW_MS - days * DAY_MS, usdcDelta: kind === 'borrow' ? amount : -amount,
        debtEvents: [{ kind, shares: '1000000', assets: String(amount * 1e6), logIndex: n }] });
      pending.saveWalletPage({ ...cursor, streamKey: 'eth:wallet:' + walletHash }, 0, rows);
      pending.saveWalletPage({ ...cursor, streamKey: 'eth:debt:' + walletHash }, 0, [
        event('borrow', 1, 10000, 40), event('repay', 2, 10003, 2), event('borrow', 3, 500, 1),
      ]);
    }
    const funding = pending.listCursors().find(s => s.streamKey.startsWith('rh-lighter:positionFunding:'));
    assert.ok(funding);
    pending.upsertCursor({ ...funding, status: 'partial', truncated: true, errorSummary: '本轮页数已用完，下轮继续回补' });
  } finally { pending.close(); }
  return {
    analytics,
    async close() {
      analytics.module.beginStop();
      await loop;
      await analytics.drainClose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function openAnalyticsSite(t, size) {
  const fixture = await buildAnalyticsFixture(size === mobile);
  const site = await serve(t, () => ({
    views: homeViews('nonempty', NOW_MS),
    moduleHttp: registerModuleHttp([fixture.analytics.module.http]),
  }));
  t.after(() => fixture.close());
  const page = await openPage(t, browser, site, size);
  const cspViolations = [];
  page.on('console', msg => {
    if (msg.type() === 'error' && /content security policy|csp/i.test(msg.text())) {
      cspViolations.push(msg.text());
    }
  });
  await page.goto(`${site.origin}/#/analytics`);
  await page.locator('[data-analytics-page]').waitFor();
  return { page, site, cspViolations };
}

async function captureRhPanel(page, name) {
  if (!process.env.TP_RH_SHOT_DIR) return;
  await page.locator('[data-external-arb-panel]').evaluate(node => {
    node.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -60);
  });
  // 保留光标，避免 Playwright 截图时给表单控件注入 caret-color 并留下空 style 属性。
  await page.screenshot({ path: join(process.env.TP_RH_SHOT_DIR, name), caret: 'initial' });
}

async function checkWarnings(page, includes, excludes) {
  const messages = page.locator('[data-ext-warnings] li');
  const body = (await messages.allInnerTexts()).join(' ');
  assert.match(body, includes);
  assert.doesNotMatch(body, excludes);
  assert.equal(await page.locator('[data-ext-sync-pill]').innerText(), `有 ${await messages.count()} 项口径提示`);
}

describe('analytics page', { concurrency: 2 }, () => {
  for (const size of [viewport, mobile]) test(`绩效区间、归因与执行表独立恢复 ${size.width}`, async t => {
    const { page, cspViolations } = await openAnalyticsSite(t, size);
    const attr = page.locator('[data-analytics-attribution]');
    const exec = page.locator('[data-analytics-execution]');
    const window = page.locator('[data-ext-lookback]');
    await page.locator('[data-analytics-range="7d"]').click();
    await page.waitForFunction(() => document.querySelector('[data-ext-lookback]')?.value === '7');
    await window.selectOption('365');
    await attr.locator('.an-toggle-btn').click();
    await attr.locator('.an-sort-btn').first().click();
    await attr.locator('.an-sort-btn').first().click();
    await exec.locator('.an-sort-btn').first().click();
    const [first] = await Promise.all([page.waitForRequest('**/api/analytics/overview?*'), page.reload()]);
    assert.equal(new URL(first.url()).searchParams.get('range'), '7d');
    assert.equal(await window.inputValue(), '365');
    await attr.locator('.an-toggle-btn.active').waitFor();
    assert.equal(await attr.locator('th[aria-sort]').first().getAttribute('aria-sort'), 'ascending');
    assert.equal(await exec.locator('th[aria-sort]').first().getAttribute('aria-sort'), 'descending');
    assert.deepEqual(cspViolations, []);
  });

  test('桌面 1280×800：展示 KPI、净值与回撤双 SVG 曲线、策略归因/执行表、切换窗口及 CSV/JSON 导出下载（0 溢出 / 0 内联 style）', async t => {
    const { page, cspViolations } = await openAnalyticsSite(t, viewport);

    const ranks = page.locator('[data-efficiency-table] tbody tr');
    assert.equal(await ranks.count(), 2);
    assert.match(await ranks.first().innerText(), /98.33/);
    assert.match(await ranks.last().innerText(), /70.00/);
    await page.getByRole('button', { name: '名义成交额' }).click();
    assert.match(await page.locator('[data-analytics-efficiency] .an-book-empty').innerText(), /没有同时核清成交额和已平毛额/);
    await page.getByRole('button', { name: '已平本金' }).click();
    const contracts = page.locator('[data-shared-holdings] tbody tr');
    assert.equal(await contracts.count(), 2);
    assert.match(await contracts.filter({ hasText: 'CLUSDT' }).innerText(), /相符/);
    assert.match(await contracts.filter({ hasText: 'BZUSDT' }).innerText(), /待核/);
    await page.locator('[data-leg-details] summary').click();
    assert.match(await page.locator('[data-leg-details]').innerText(), /70.01/);
    await page.locator('[data-oil-statements] summary').click();
    assert.match(await page.locator('[data-oil-statements]').innerText(), /11\.5/);
    assert.doesNotMatch(await page.locator('[data-analytics-holdings]').innerText(), /mainnet:demo/);
    const positions = page.waitForEvent('download');
    await page.locator('[data-export-link="positions-csv"]').click();
    const file = await positions;
    assert.equal(file.suggestedFilename(), 'analytics-positions-30d.csv');
    const dlDir = mkdtempSync(join(tmpdir(), 'tp-analytics-dl-'));
    t.after(() => rmSync(dlDir, { recursive: true, force: true }));
    const saved = join(dlDir, file.suggestedFilename());
    await file.saveAs(saved);
    const csv = readFileSync(saved, 'utf8');
    assert.match(csv, /oil-shared.*CLUSDT/);
    assert.match(csv, /oil-account.*CLUSDT.*11\.5/);
    assert.match(csv, /70\.01/);
    assert.doesNotMatch(csv, /mainnet:demo|demo-[ab]/);

    // 验证 KPI、SVG 曲线与表格渲染
    assert.match(await page.locator('[data-kpi-cum-return]').innerText(), /\+\$11,600\.00/);
    assert.match(await page.locator('[data-kpi-max-dd]').innerText(), /-3\.33%/);
    assert.equal(await page.locator('[data-chart="equity"] svg').count(), 1);
    assert.equal(await page.locator('[data-chart="drawdown"] svg').count(), 1);
    assert.equal(await page.locator('[data-attr-row="oil"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="apyx-exec"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="fundingbook"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="ant-arb"]').count(), 1);
    assert.equal(await page.locator('[data-attr-row="apyx-onchain-arb"]').count(), 1);
    assert.equal(await page.locator('[data-exec-row="apyx-exec"]').count(), 1);

    // 验证外部与链上套利深度拆解面板：CCIP 隔离徽章、STRC TWAP 切片、页签切换与只读观察地址增删
    await page.locator('[data-external-arb-panel]').waitFor();
    assert.match(await page.locator('[data-ext-auto-sync]').innerText(), /后台每 10 分钟自动同步 · 部分来源等待重试 · 下次/);
    await page.locator('[data-ext-proto-row="ccip_bridge"]').waitFor();
    assert.equal(await page.locator('[data-ext-ccip-badge]').count(), 1);
    assert.match(await page.locator('[data-ext-proto-row="ccip_bridge"]').innerText(), /-0\.000123/);
    await checkWarnings(page, /CCIP.*-0\.000123.*Morpho.*未核验实时负债/, /Lighter RH/);
    await captureRhPanel(page, 'apyx-desktop.png');
    assert.equal(await page.locator('[data-ext-venue-row="hyperliquid:xyz:STRC"]').count(), 1);

    // 点击策略归因表中 ANT 行聚焦按钮切到 ANT 跨场所页签
    await page.locator('[data-attr-focus="ant-arb"]').click();
    await page.locator('[data-ext-panel="ant-arb"]').waitFor();
    await checkWarnings(page, /Lighter RH ANT 资金费.*下轮继续回补/, /CCIP|Morpho|L093/);
    await captureRhPanel(page, 'desktop.png');
    assert.equal(await page.locator('[data-ext-venue-row="hyperliquid:io:ANTH"]').count(), 1);
    assert.equal(await page.locator('[data-ext-venue-row="binance:ANTUSDT"]').count(), 1);
    const rh = page.locator('[data-ext-venue-row="rh-lighter:ANT"]');
    assert.match(await rh.innerText(), /0\.0123/);
    assert.match(await rh.innerText(), /\+\$30\.00/);
    assert.match(await page.locator('[data-ext-panel="ant-arb"] .an-ext-summary-grid').innerText(), /Lighter RH/);
    assert.match(await page.locator('[data-attr-row="ant-arb"]').innerText(), /\+\$282\.70/);

    // 切到观察地址与同步页签：新增合成观察地址并删除
    await page.locator('[data-ext-tab="wallets"]').click();
    await page.locator('[data-ext-wallet-form]').waitFor();
    await checkWarnings(page, /Lighter RH.*CCIP.*Morpho/, /L093/);
    assert.match(await page.locator('[data-ext-stream-table]').innerText(), /覆盖范围.*[\s\S]*Lighter RH · ANT 资金费/);
    assert.match(await page.locator('[data-ext-stream-table]').innerText(), /Ethereum 流水或 LP 回执未核全/);
    await page.locator('[data-ext-addr-input]').fill(SYNTH_WATCH_B);
    await page.locator('[data-ext-label-input]').fill('浏览器新增观察地址');
    const addDone = page.waitForResponse(r => r.url().includes('/api/analytics/external-arb/wallets') && r.request().method() === 'POST' && r.status() === 201);
    await page.locator('[data-ext-add-btn]').click();
    await addDone;
    await page.locator('[data-ext-wallet-table]').getByText('0x2222…2222').waitFor();
    assert.match(await page.locator('[data-ext-feedback]').innerText(), /下轮自动同步/);

    const newRow = page.locator('[data-ext-wallet-row]', { hasText: '0x2222…2222' });
    const delDone = page.waitForResponse(r => r.url().includes('/api/analytics/external-arb/wallets/delete') && r.status() === 200);
    await newRow.locator('[data-ext-wallet-delete]').click();
    await delDone;
    await page.locator('[data-ext-wallet-row]', { hasText: '0x2222…2222' }).waitFor({ state: 'detached' });

    // 切回 Apyx 链上+对冲页签，测试点击「立即同步」反馈与 429 冷却错误提示
    await page.locator('[data-ext-tab="apyx-onchain-arb"]').click();
    await page.locator('[data-ext-panel="apyx-onchain-arb"]').waitFor();

    const windowSelect = page.locator('[data-ext-lookback]');
    const oldHedge = page.locator('[data-ext-venue-row="binance:STRCUSDT"]');
    assert.equal(await windowSelect.inputValue(), '30');
    assert.equal(await oldHedge.count(), 0);
    const summary = page.locator('[data-ext-panel="apyx-onchain-arb"] .an-ext-summary-grid');
    assert.match(await summary.innerText(), /1 笔待核/);
    await windowSelect.selectOption('365');
    await oldHedge.waitFor();
    assert.match(await oldHedge.innerText(), /待核|未完整核验/);
    assert.doesNotMatch(await oldHedge.innerText(), /\+\$16\.00/);
    assert.match(await summary.innerText(), /1 笔待核/);
    assert.doesNotMatch(await summary.innerText(), /期内借入 \$80,000/);
    assert.match(await page.locator('[data-ext-sync-btn]').innerText(), /钱包全历史.*交易所 365 天/);
    assert.equal(await page.locator('[data-analytics-range="30d"]').getAttribute('aria-pressed'), 'true');
    await captureRhPanel(page, 'apyx-365.png');
    const [wideDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="external-arb-json"]').click(),
    ]);
    assert.equal(wideDownload.suggestedFilename(), 'analytics-external-arb-365d.json');
    const wideDir = mkdtempSync(join(tmpdir(), 'tp-arb-window-'));
    t.after(() => rmSync(wideDir, { recursive: true, force: true }));
    const target = join(wideDir, 'wide.json');
    await wideDownload.saveAs(target);
    const wide = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(wide.range, '365d');
    assert.ok(wide.rows.some(r => r.category === 'hedge_venue' && r.symbol_or_label.includes('STRCUSDT') && r.net_pnl_usd === null));
    assert.ok(wide.rows.some(r => r.venue_or_protocol === 'morpho_blue' && r.usdc_or_buy === 80000));
    const syncResp = page.waitForResponse(r => r.url().includes('/api/analytics/external-arb/sync') && r.request().method() === 'POST');
    await page.locator('[data-ext-sync-btn]').click();
    assert.equal((await syncResp).status(), 202);
    assert.equal((await syncResp).request().postDataJSON().lookbackDays, 365);
    await page.locator('[data-ext-feedback]').filter({ hasText: '本轮同步已结束' }).waitFor();
    await page.locator('[data-ext-tab="ant-arb"]').click();
    assert.doesNotMatch((await page.locator('[data-ext-warnings]').allInnerTexts()).join(''), /下轮继续回补|CCIP|Morpho/);

    // 紧接着再次点击触发 15s 冷却（429），验证错误反馈横幅正常呈现
    const cooldownResp = page.waitForResponse(r => r.url().includes('/api/analytics/external-arb/sync') && r.request().method() === 'POST');
    await page.locator('[data-ext-sync-btn]').click();
    assert.equal((await cooldownResp).status(), 429);
    assert.match(await page.locator('[data-ext-feedback]').innerText(), /冷却/);

    // 悬停 SVG 曲线验证联动读数且仍保持 0 内联 style=
    const equitySvg = page.locator('[data-chart="equity"] svg');
    const box = await equitySvg.boundingBox();
    assert.ok(box && box.width > 100 && box.height > 100);
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);

    const desktopCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
    }));
    assert.equal(desktopCheck.overflowX, 0, '1280 视口下整页不应横向溢出');
    assert.equal(desktopCheck.inlineStyles, 0, '整页（含图表悬停态）不应存在内联 style=');
    assert.deepEqual(cspViolations, [], '不应触发任何 CSP 错误');

    // 如环境变量指定截图路径，在默认 30d 完整态截 1280 视口图供目视检查
    if (process.env.TP_ANALYTICS_SHOT) {
      await page.screenshot({ path: process.env.TP_ANALYTICS_SHOT });
    }

    // 切换时间窗口至 7d，验证重新请求并刷新指标
    const req7d = page.waitForResponse(r => r.url().includes('/api/analytics/overview?range=7d') && r.status() === 200);
    await page.locator('[data-analytics-range="7d"]').click();
    await req7d;
    assert.equal(await page.locator('[data-analytics-range="7d"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await windowSelect.inputValue(), '7');

    // 验证 CSV 与 JSON 导出下载（严禁调用 download.path()，统一使用 download.saveAs 兼容远端 Playwright）


    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="attribution-csv"]').click(),
    ]);
    assert.equal(csvDownload.suggestedFilename(), 'analytics-attribution-7d.csv');
    const csvTarget = join(dlDir, 'attribution-7d.csv');
    await csvDownload.saveAs(csvTarget);
    const csvBody = readFileSync(csvTarget, 'utf8');
    assert.ok(csvBody.startsWith('module,label,enabled,'));
    assert.ok(csvBody.includes('apyx-exec'));

    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="daily-json"]').click(),
    ]);
    assert.equal(jsonDownload.suggestedFilename(), 'analytics-daily-7d.json');
    const jsonTarget = join(dlDir, 'daily-7d.json');
    await jsonDownload.saveAs(jsonTarget);
    const parsedJson = JSON.parse(readFileSync(jsonTarget, 'utf8'));
    assert.equal(parsedJson.kind, 'daily');
    assert.equal(parsedJson.range, '7d');
    assert.ok(Array.isArray(parsedJson.rows) && parsedJson.rows.length >= 7);

    // 验证外部套利 CSV 导出下载（不含任何完整 EVM 地址）
    const [extCsvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('[data-export-link="external-arb-csv"]').click(),
    ]);
    assert.equal(extCsvDownload.suggestedFilename(), 'analytics-external-arb-7d.csv');
    const extCsvTarget = join(dlDir, 'external-arb-7d.csv');
    await extCsvDownload.saveAs(extCsvTarget);
    const extCsvBody = readFileSync(extCsvTarget, 'utf8');
    assert.ok(extCsvBody.includes('ant-arb') || extCsvBody.includes('apyx-onchain-arb'));
    assert.ok(extCsvBody.includes('rh-lighter,Lighter RH ANT'));
    assert.ok(!extCsvBody.includes('STRCUSDT'));
    assert.ok(!extCsvBody.includes(SYNTH_WATCH_A), '外部套利导出不得包含完整 EVM 地址');
  });

  test('移动端 390×844：零横向溢出、宽表容器内滚动且零内联 style', async t => {
    const { page, cspViolations } = await openAnalyticsSite(t, mobile);
    await page.locator('[data-external-arb-panel]').waitFor();
    await page.locator('[data-ext-auto-sync]').filter({ hasText: '后台每 10 分钟自动同步' }).waitFor();
    await checkWarnings(page, /CCIP.*Morpho/, /Lighter RH/);
    const cycles = page.locator('[data-ext-debt-cycles]');
    await cycles.locator('summary').click();
    assert.match(await cycles.innerText(), /尚未结清/);
    assert.match(await cycles.innerText(), /10,000\.00\s+10,003\.00\s+3\.00/);
    assert.ok(!((await cycles.innerText()).includes(SYNTH_WATCH_A)));
    await captureRhPanel(page, 'apyx-mobile.png');
    await page.locator('[data-leg-details] summary').click();
    assert.equal(await page.locator('[data-efficiency-table] tbody tr').count(), 2);
    assert.ok(await page.locator('[data-shared-holdings]').evaluate(el => {
      const area = el.closest('.table-wrap');
      area.scrollLeft = 80;
      return area.scrollWidth > area.clientWidth && area.scrollLeft > 0;
    }));
    const mobileCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
      attrWrapScrollable: document.querySelector('[data-analytics-attribution] .table-wrap').scrollWidth > 360,
      extProtoWrapScrollable: document.querySelector('[data-external-arb-panel] .table-wrap').scrollWidth > 360,
    }));
    assert.equal(mobileCheck.overflowX, 0, '390 视口下整页不应横向溢出');
    assert.equal(mobileCheck.inlineStyles, 0, '390 视口下不应存在内联 style=');
    assert.equal(mobileCheck.attrWrapScrollable, true, '归因宽表应在独立 .table-wrap 容器内横向滚动');
    assert.equal(mobileCheck.extProtoWrapScrollable, true, '外部套利宽表应在独立 .table-wrap 容器内横向滚动');
    await page.locator('[data-ext-tab="ant-arb"]').click();
    await page.locator('[data-ext-venue-row="rh-lighter:ANT"]').waitFor();
    await checkWarnings(page, /Lighter RH ANT 资金费/, /CCIP|Morpho/);
    await captureRhPanel(page, 'mobile.png');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

    // 切到「观察地址与同步」页签，验证 390px 视口表单与流表同样 0 横向溢出、0 内联 style
    await page.locator('[data-ext-tab="wallets"]').click();
    await page.locator('[data-ext-wallet-form]').waitFor();
    await checkWarnings(page, /Lighter RH.*CCIP.*Morpho/, /L093/);
    const mobileWalletsCheck = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
    }));
    assert.equal(mobileWalletsCheck.overflowX, 0, '390 视口下观察地址与同步页签不应横向溢出');
    assert.equal(mobileWalletsCheck.inlineStyles, 0, '390 视口下观察地址与同步页签不应存在内联 style=');
    // 首次刷新时有来源先成功，但全局任务仍在运行。下一次轮询结束后才应刷新总览。
    let polls = 0;
    const overviewPolls = [];
    await page.route(/\/api\/analytics\/external-arb\?range=/, async route => {
      const response = await route.fetch();
      const report = await response.json();
      polls++;
      if (polls === 1) {
        report.syncState.inProgress = true;
        report.syncState.lastSuccessAt = NOW_MS + 100;
      }
      await route.fulfill({ response, json: report });
    });
    page.on('request', request => {
      if (request.url().includes('/api/analytics/overview?')) overviewPolls.push(polls);
    });
    const refreshed = page.waitForResponse(r => polls >= 2 && r.url().includes('/api/analytics/overview?') && r.ok());
    await page.locator('[data-ext-sync-btn]').click();
    await page.locator('[data-ext-sync-pill]').filter({ hasText: '同步中' }).waitFor();
    await page.locator('[data-ext-feedback]').filter({ hasText: '已触发外部套利后台同步' }).waitFor();
    await page.locator('[data-ext-feedback]').filter({ hasText: '本轮同步已结束' }).waitFor();
    await refreshed;
    assert.deepEqual(overviewPolls, [2]);
    assert.deepEqual(cspViolations, []);
  });
});
