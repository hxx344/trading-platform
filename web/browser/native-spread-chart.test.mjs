import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { summarizeNativePortfolio } from '../../src/dual-leg/native-portfolio.ts';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const venues = ['binance', 'bybit'];
const hour = 3_600_000;
const symbol = 'BTCUSDT';

function snapshot(longVenue, shortVenue, stale) {
  const now = Date.now();
  const leg = (venue, side) => ({
    venue, side, venueName: venue === 'binance' ? 'Binance' : 'Bybit', venueSymbol: symbol,
    settleAsset: 'USDT', bound: true, assetClass: 'crypto', quoteTime: now, quoteStale: stale, depthKind: 'clob',
    bid: venue === 'binance' ? '99' : '101', ask: venue === 'binance' ? '100' : '102',
    mid: null, markPrice: null, bidAskDiff: '1', bidAskBps: null, bidAskPct: null,
    funding: { intervalHours: 8, rate: null, rate8h: null, annualized: null, nextAt: null },
    spec: { contractSize: '1', quantityStep: '0.001', minQuantity: '0.001' },
    warnings: [], impacts: [], topBids: [], topAsks: [], bidDepth5Usd: null, askDepth5Usd: null, bidDepth10Usd: null, askDepth10Usd: null,
  });
  return { symbol, base: 'BTC', longVenue, shortVenue, fetchedAt: now, long: leg(longVenue, 'long'), short: leg(shortVenue, 'short'),
    pair: { openSpreadPct: null, openSpreadBps: null, closeSpreadPct: null, closeSpreadBps: null,
      midSpreadPct: null, funding: { netAnnualized: null, net8h: null }, combinedBidAskBps: null } };
}

function history(stale) {
  const now = Date.now();
  const end = (Math.floor(now / hour) - (stale ? 2 : 0)) * hour;
  const legs = {};
  for (const exchange of venues) {
    const key = exchange + ':' + symbol;
    const points = Array.from({ length: 720 }, (_, i) => ({
      time: end - (719 - i) * hour, close: exchange === 'binance' ? 100 : 101 + Math.sin(i / 6),
    }));
    if (exchange === 'bybit') points.splice(-2, 1);
    legs[key] = {
      key, exchange, symbol, currency: 'USDT', status: 'ready', error: '', fetchedAt: now, from: end - 720 * hour, to: end,
      points, backfillComplete: true, identity: JSON.stringify([exchange, symbol, 'BTC', 'USDT', null, 1, null, null]),
    };
  }
  return { schemaVersion: 1, generatedAt: now, intervalMs: hour, legs };
}

for (const size of [viewport, mobile]) test('原生开平价差与小时分位 · 换向和过期 · ' + size.width, async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({
    modules: { nativeSpread: true }, monitor: { perpetual: { enabled: true, revision: 1 } },
  }) }));
  const page = await openPage(t, browser, site, size);
  let stale = false;
  const requests = [];
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], jobs: [], error: null, portfolio: summarizeNativePortfolio([], [], venues, Date.now()), transport: 'simulated',
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => {
    const q = new URL(route.request().url()).searchParams;
    return json(route, snapshot(q.get('longVenue'), q.get('shortVenue'), stale));
  });
  await page.route('**/api/monitor/perpetual/price-history', route => {
    requests.push(route.request().postDataJSON());
    return json(route, history(stale));
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  const chart = page.locator('.ns-spread-chart');
  const quantiles = page.locator('.ns-quantiles');
  const button = name => page.getByRole('button', { name, exact: true });
  const range = name => chart.getByRole('button', { name, exact: true }).click();
  const checkLayout = async (label, target) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await target.locator('[style]').count(), 0);
    if (process.env.TP_NATIVE_SCREENSHOTS) {
      await target.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.screenshot({ path: join(process.env.TP_NATIVE_SCREENSHOTS, size.width + '-spread-' + label + '.png'), caret: 'initial' });
    }
  };
  await chart.getByText('开仓 +1.0000%').waitFor();
  await chart.getByText('平仓 +3.0303%').waitFor();
  await button('自动开平仓').click();
  await quantiles.getByText(/有效 167\/168/).waitFor();
  await quantiles.getByText('当前开仓 +1.0000%').waitFor();
  assert.match(await quantiles.innerText(), /P10.*P50.*P90/);
  await checkLayout('quantiles', quantiles);
  await range('7 天');
  const plot = chart.locator('svg[role="graphics-document"]');
  await plot.press('End');
  await plot.press('ArrowLeft');
  await chart.getByText('无同步样本').waitFor();
  await plot.press('Escape');
  await range('30 天');
  await chart.getByText('有效 719/720 小时').waitFor();
  await checkLayout('hourly', chart);
  assert.deepEqual(requests, [{ pair: { base: 'BTC', longKey: 'binance:BTCUSDT', shortKey: 'bybit:BTCUSDT' }, days: 30 }]);
  await range('实时');
  await button('互换多空交易所方向').click();
  await chart.getByText('开仓 -2.9412%').waitFor();
  await chart.getByText('平仓 -0.9901%').waitFor();
  await quantiles.getByText(/P50 -/).first().waitFor();
  assert.equal(requests.at(-1).pair.longKey, 'bybit:BTCUSDT');
  await checkLayout('live', chart);
  stale = true;
  await button('互换多空交易所方向').click();
  await chart.getByText('等待两腿同步有效报价').waitFor();
  await quantiles.getByText('小时行情已过期').waitFor();
  assert.doesNotMatch(await quantiles.innerText(), /P50/);
  assert.equal(await chart.locator('svg[role="graphics-document"]').count(), 0);
});

test('P1-D3 浏览器慢 6 秒时原生双簿、足量价差、旧价提示与实时曲线同步更新', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({ modules: { nativeSpread: true } }) }));
  const page = await openPage(t, browser, site, viewport);
  const serverNow = () => Date.now() + 6000;
  let delayed = true;
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], jobs: [], error: null, portfolio: summarizeNativePortfolio([], [], venues, serverNow()), transport: 'simulated',
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/details*', route => {
    const quantity = new URL(route.request().url()).searchParams.get('quantity');
    const data = snapshot('binance', 'bybit', false);
    const now = serverNow();
    // At collection the book was 29s old. Two more seconds elapsed before the response arrived.
    data.fetchedAt = now - (delayed ? 2000 : 0);
    data.quantity = quantity;
    Object.assign(data.pair, { execOpenSpreadPct: '1', execOpenSpreadBps: 100 });
    for (const leg of [data.long, data.short]) {
      leg.quoteTime = now - (delayed ? 31_000 : 0);
      leg.topBids = [{ price: leg.bid, quantity: '4' }];
      leg.topAsks = [{ price: leg.ask, quantity: '4' }];
      if (quantity) leg.impacts.push({
        label: '目标数量', targetQuantity: quantity, buySufficient: true, sellSufficient: true,
        buyVwap: leg.ask, sellVwap: leg.bid, buyImpactBps: 0, sellImpactBps: 0,
      });
    }
    return json(route, data);
  });
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  await page.getByLabel('每腿数量（BTC）').fill('3');
  const market = page.locator('#native-details');
  const books = market.getByRole('table', { name: /普通盘订单簿/ });
  await market.getByText(/足量报价待核/).waitFor();
  await market.getByText('等待两腿同步有效报价').waitFor();
  assert.equal(await books.count(), 0);
  assert.equal(await market.getByText('盘口已过期').count(), 2);
  assert.equal(await market.getByText('报价较旧', { exact: true }).count(), 2);
  assert.match(await page.locator('#native-depth h3').innerText(), /上次数据/);
  delayed = false;
  await market.getByRole('button', { name: '刷新详情' }).click();
  await market.getByText(/按 3 BTC/).waitFor();
  await market.getByText('开仓 +1.0000%', { exact: true }).waitFor();
  assert.equal(await books.count(), 2);
  assert.doesNotMatch(await market.innerText(), /报价较旧|足量报价待核|盘口已过期/);
  assert.doesNotMatch(await page.locator('#native-depth h3').innerText(), /上次数据/);
});

test('Var 股票认证探测量、输入防抖与双向报价只显示当前量，不请求小时线', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const site = await serve(t, () => ({ shell: () => ({
    modules: { nativeSpread: true }, monitor: { perpetual: { enabled: true, revision: 1 } },
  }) }));
  const page = await openPage(t, browser, site, mobile);
  const venues = ['variational', 'okx'];
  let historical = 0;
  let publicOnly = false;
  await page.route('**/api/monitor/perpetual/price-history', route => {
    historical++;
    return json(route, {}, 400);
  });
  await page.route('**/api/native-spread/state', route => json(route, {
    venues, rules: [], jobs: [], error: null, portfolio: summarizeNativePortfolio([], [], venues, Date.now()), transport: 'simulated',
  }));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: ['AAPLUSDT'] }));
  await page.route('**/api/native-spread/details*', route => {
    const q = new URL(route.request().url()).searchParams;
    const data = snapshot(q.get('longVenue'), q.get('shortVenue'), false);
    Object.assign(data, { base: 'AAPL', symbol: 'AAPLUSDT', quantity: q.get('quantity') });
    const [leg, peer] = data.longVenue === 'variational' ? [data.long, data.short] : [data.short, data.long];
    Object.assign(leg, { venueName: 'Variational', venueSymbol: 'AAPL', settleAsset: 'USDC', assetClass: 'equity',
      depthKind: 'olp_tiers', authRequired: false, bid: '99', ask: '100',
      quoteSource: publicOnly ? 'Variational 公开 OLP ($1k 档位)'
        : data.quantity ? `Variational 认证询价 (${data.quantity} AAPL)` : 'Variational 认证探测询价 (1 AAPL)',
      warnings: publicOnly ? ['Variational 实时询价失败'] : [],
      olpTiers: [{ tier: '1k', label: '$1k 档位', bid: '99', ask: '100', mid: '99.5', spreadBps: 100 }],
      indicative: publicOnly ? null : { qty: data.quantity ?? '1', bid: '99', ask: '100', mid: '99.5', markPrice: '99.5', spreadBps: 100, receivedAt: data.fetchedAt } });
    Object.assign(peer, { venueName: 'OKX', venueSymbol: 'AAPL-USDT-SWAP', assetClass: 'equity' });
    return json(route, data);
  });
  await page.goto(site.origin + '/#/native-spread/AAPLUSDT/variational/okx');
  const chart = page.locator('.ns-spread-chart');
  const quote = page.locator('.ns-book-top').filter({ hasText: 'Variational' });
  await chart.getByText(/Var 认证探测量 1 AAPL/).waitFor();
  assert.match(await quote.innerText(), /认证探测询价 \(1 AAPL\)/);
  await chart.getByText('开仓 +1.0000%').waitFor();
  const input = page.getByLabel('每腿数量（AAPL）');
  await input.fill('2');
  assert.doesNotMatch(await chart.innerText(), /认证探测量|开仓 \+1\.0000%/);
  await chart.getByText(/Var 认证询价量 2 AAPL/).waitFor();
  assert.match(await quote.innerText(), /认证询价 \(2 AAPL\)/);
  await page.getByRole('button', { name: '互换多空交易所方向' }).click();
  await chart.getByText('开仓 -2.9412%').waitFor();
  // 会话已绑定，但本次认证询价失败，仍有新鲜公开档位。
  publicOnly = true;
  await page.getByRole('button', { name: '刷新详情' }).click();
  await page.locator('#native-legs').getByText('Variational 实时询价失败').waitFor();
  await chart.getByText('等待两腿同步有效报价').waitFor();
  assert.match(await quote.innerText(), /公开 OLP \(\$1k 档位\).*仅供参考/);
  assert.match(await quote.innerText(), /买价[\s\S]*卖价/);
  assert.doesNotMatch(await quote.innerText(), /买一|卖一|认证询价|未绑定/);
  const tiers = page.locator('#native-depth table').filter({ hasText: '$1k 档位' });
  assert.deepEqual(await tiers.getByRole('columnheader').allTextContents(), ['档位', '买价 (USDC)', '卖价 (USDC)', '中间价', '点差']);
  assert.match(await page.locator('.ns-book-top').filter({ hasText: 'OKX' }).innerText(), /买一[\s\S]*卖一/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await chart.getByRole('button', { name: '7 天' }).click();
  await chart.getByText('该组合暂无小时行情').waitFor();
  assert.equal(historical, 0);
});
