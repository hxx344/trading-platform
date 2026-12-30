import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mobile, viewport } from './fixture.mjs';
import { openRanking } from './monitor-loading-fixture.mjs';

test('资金费行情连续反超时卡片、排行和首行预览同批换位，固定期间仍更新和撤销', async t => {
  const { page, preview, table, row, seriesReads } = await openRanking(t, { shortlist: true });
  await page.clock.install();
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(url) { if (url.endsWith('/perpetual/stream')) window.quoteStream = this; }
      close() {}
    };
  });
  const [quote] = await Promise.all([page.waitForResponse('**/api/monitor/perpetual/quote'), page.reload()]);
  const snapshot = await quote.json();
  await page.getByRole('button', { name: '资金费套利', exact: true }).click();
  const order = page.getByRole('group', { name: '卡片与排行顺序' });
  const cards = page.locator('.perp-pick > strong:first-child');
  const checkLead = async base => {
    await preview.locator('h2').filter({ hasText: base }).waitFor();
    assert.match(await cards.first().textContent(), new RegExp('^' + base));
    assert.match(await row.locator('.perp-base-cell').innerText(), new RegExp(base));
    assert.equal(await table.locator('tbody tr').first().getAttribute('data-preview'), 'true');
  };
  async function publish(rates, remove = '') {
    snapshot.sequence++;
    await page.evaluate(({ snapshot, rates, remove }) => {
      const generatedAt = Date.now();
      const quotes = snapshot.quotes.filter(q => q.base !== remove).map(q => ({
        ...q, receivedAt: generatedAt, bidAskAt: generatedAt, bidAt: generatedAt, askAt: generatedAt, fundingAt: generatedAt,
        fundingRate: q.exchange === 'bybit' ? rates[q.base] ?? q.fundingRate : q.fundingRate,
      }));
      window.quoteStream.onmessage({ data: JSON.stringify({ ...snapshot, generatedAt, quotes }) });
    }, { snapshot, rates, remove });
    await page.clock.fastForward(250);
  }
  await checkLead('BNB');
  const original = await cards.allTextContents();
  const value = preview.locator('.scanner-preview-value strong');
  await publish({ DOGE: .009, BNB: .0029 });
  await value.getByText('+0.2800%', { exact: true }).waitFor();
  await checkLead('BNB');
  assert.deepEqual(await cards.allTextContents(), original);
  await page.clock.fastForward(7800);
  await publish({ DOGE: .009, ETH: .007, BNB: .0016 });
  await value.getByText('+0.1500%', { exact: true }).waitFor();
  await checkLead('BNB');
  assert.deepEqual(await cards.allTextContents(), original);
  await page.clock.fastForward(7800);
  await checkLead('DOGE');
  await order.getByRole('button', { name: '固定顺序' }).click();
  await publish({ ETH: .008, DOGE: .007 });
  for (const rate of [.006, .005, .004]) {
    await page.clock.fastForward(6000);
    await publish({ ETH: .008, DOGE: rate });
  }
  await value.getByText('+0.3900%', { exact: true }).waitFor();
  await checkLead('DOGE');
  assert.equal(seriesReads(), 0);
  await preview.getByRole('button', { name: '收藏当前组合' }).click();
  await preview.getByRole('button', { name: '移除当前组合自选' }).waitFor();
  await checkLead('DOGE');
  for (const size of [{ width: 1280, height: 800 }, mobile]) {
    await page.setViewportSize(size);
    await order.scrollIntoViewIfNeeded();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (process.env.TP_RANKING_SCREENSHOTS) await page.screenshot({ path: 'output/playwright/order-' + size.width + '.png' });
  }
  await order.getByRole('button', { name: '立即重排' }).click();
  await checkLead('ETH');
  assert.equal(await order.getByRole('button', { name: '固定顺序' }).getAttribute('aria-pressed'), 'true');
  await publish({ XRP: .01, DOGE: .004 }, 'ETH');
  await table.locator('tbody tr').filter({ hasText: 'ETH' }).waitFor({ state: 'detached' });
  assert.equal(await cards.filter({ hasText: 'ETH' }).count(), 0);
  await order.getByRole('button', { name: '每 15 秒重排' }).click();
  await checkLead('XRP');
  await publish({ BNB: .012, XRP: .006, DOGE: .004 });
  await value.getByText('+0.5900%', { exact: true }).waitFor();
  await checkLead('XRP');
  await row.getByRole('button', { name: /暂停列表并查看 XRP/ }).click();
  await preview.getByText('列表已暂停').waitFor();
  assert.match(await preview.locator('h2').innerText(), /XRP/);
  assert.equal(await order.count(), 0);
});

test('价差图记住手选稳定度窗口，显式链接只覆盖当次', async t => {
  const { page, row } = await openRanking(t);
  const open = row.getByRole('button', { name: /创建价差图表/ });
  const days = n => page.getByRole('button', { name: `查看 ${n} 天资金费稳定度` });
  await open.click();
  await days(3).click();
  const url = new URL(page.url());
  assert.equal(url.searchParams.get('chartDays'), '3');
  url.searchParams.set('chartDays', '30');
  await page.goto(url.href);
  assert.equal(await days(30).getAttribute('aria-pressed'), 'true');
  await page.getByRole('button', { name: '返回机会' }).click();
  await page.reload();
  await open.click();
  assert.equal(await days(3).getAttribute('aria-pressed'), 'true');
});

test('合约排行和稳定度图共同排除缺一笔结算的窗口，完整日仍可核对', async t => {
  const { page, row } = await openRanking(t, { settlementGap: true });
  const cell = row.locator('[data-history-hours="24"]');
  await cell.getByText('历史不足', { exact: true }).waitFor();
  assert.equal(await cell.locator('strong').innerText(), '—');
  assert.match(await cell.getAttribute('title'), /结算缺口/);
  await row.getByRole('button', { name: /创建价差图表/ }).click();
  const window = page.getByRole('button', { name: '查看 3 天资金费稳定度' });
  await window.getByText('有效 2 / 3 天', { exact: true }).waitFor();
  assert.match(await window.innerText(), /历史不足/);
  assert.match(await window.locator('.perp-chart-window-total').innerText(), /累计\s*—/);
  await page.locator('.perp-chart-data-status').filter({ hasText: /结算缺口/ }).waitFor();
});

test('合约同名重上时隐藏旧结算累计和 K 线，只复用未换代腿的 IndexedDB 日块', async t => {
  const day = 86_400_000, first = Date.now() - 90 * day, second = first + 45 * day;
  const { page, row } = await openRanking(t, { listedAt: first });
  await row.getByRole('button', { name: /创建价差图表/ }).click();
  const threeDays = page.getByRole('button', { name: '查看 3 天资金费稳定度' });
  await threeDays.click();
  const total = threeDays.locator('.perp-chart-window-total b');
  const prices = page.getByRole('img', { name: '双腿小时成交价格图' }).locator('path');
  const carry = page.getByRole('img', { name: '累计净资金费阶梯图' }).locator('path');
  await Promise.all([prices.first(), prices.last(), total.filter({ hasText: /%/ })].map(item => item.waitFor({ timeout: 10_000 })));

  // Reload clears React and memory. Hold the price read so both visible lines must come from IndexedDB.
  await page.addInitScript(() => {
    window.EventSource = class {
      constructor(url) { if (url.endsWith('/perpetual/stream')) window.quoteStream = this; }
      close() {}
    };
  });
  const pricePath = '**/api/monitor/perpetual/price-history';
  await page.route(pricePath, () => {});
  const [quote, restored] = await Promise.all([
    page.waitForResponse('**/api/monitor/perpetual/quote'), page.waitForRequest(pricePath), page.reload(),
  ]);
  const { quotes, ...snapshot } = await quote.json();
  const { pair, knownBlocks } = restored.postDataJSON();
  const identity = key => quotes.find(q => q.exchange + ':' + q.symbol === key).historyIdentity;
  const longId = identity(pair.longKey), shortId = identity(pair.shortKey);
  assert.equal(pair.longListedAt, first);
  assert.ok(knownBlocks[longId] && knownBlocks[shortId]);
  await total.filter({ hasText: /%/ }).waitFor();
  assert.match(await carry.getAttribute('d'), /H/);
  for (const line of [prices.first(), prices.last()]) assert.match(await line.getAttribute('d'), /L/);

  // Both listing dates predate all displayed rows. Only the catalog generation changes.
  const fundingPath = '**/api/monitor/perpetual/funding-history';
  await page.route(fundingPath, () => {});
  const [price, funding] = await Promise.all([
    page.waitForRequest(pricePath), page.waitForRequest(fundingPath),
    page.evaluate(frame => {
      window.quoteStream.onmessage({ data: JSON.stringify(frame) });
      window.dispatchEvent(new Event('focus'));
    }, { ...snapshot, type: 'patch', generatedAt: Date.now(), baseSequence: snapshot.sequence, sequence: snapshot.sequence + 1,
      patches: [[pair.longKey, { listedAt: second }]], removed: [] }),
  ]);
  const next = { ...pair, longListedAt: second };
  assert.deepEqual(price.postDataJSON().pair, next);
  assert.deepEqual(funding.postDataJSON().pairs, [next]);
  assert.deepEqual(price.postDataJSON().knownBlocks, { [shortId]: knownBlocks[shortId] });
  await total.filter({ hasText: /^—$/ }).waitFor();
  assert.equal(await carry.getAttribute('d'), '');
  assert.equal((await prices.first().getAttribute('d')).trim(), '');
  assert.match(await prices.last().getAttribute('d'), /L/);
});

test('合约排行展开计算说明仍区分估算和结算，不暂停行情或读取组合走势，1280 / 390', async t => {
  const { page, preview, seriesReads } = await openRanking(t);
  const method = page.locator('.perp-method');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    const note = page.locator('.scanner-data-note').filter({ hasText: '排序、报价与更新时间' });
    await note.getByText('排序、报价与更新时间').click();
    assert.match(await note.innerText(), /已结算净资金费，不代表账户盈亏[\s\S]*只用有效数据/);
    await method.getByText('计算口径与数据时间').click();
    await method.getByText(/两腿较早的报价时间/).waitFor();
    for (const item of await method.locator('details > summary').all()) await item.click();
    await method.getByText(/下次结算时间缺失或过期/).waitFor();
    await method.getByText(/按历史周期发现缺口/).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    for (const item of await method.locator('details > summary').all()) await item.click();
    await method.getByText('计算口径与数据时间').click();
    await note.getByText('排序、报价与更新时间').click();
    assert.match(await preview.innerText(), /本页首行/);
    assert.equal(seriesReads(), 0);
  }
});

test('合约排行首行预览不暂停，选中组合才读取分钟走势，收起后仍可点行查看 K 线', async t => {
  const { page, preview, table, row, seriesReads } = await openRanking(t);
  assert.match(await preview.innerText(), /本页首行/);
  assert.match(await preview.innerText(), /双腿往返手续费/);
  assert.equal(seriesReads(), 0);
  const bounds = await table.boundingBox();
  assert.ok((await preview.boundingBox()).x >= bounds.x + bounds.width);
  await row.getByRole('button', { name: /暂停列表并查看/ }).click();
  await preview.getByText('列表已暂停').waitFor();
  const trend = preview.getByRole('img', { name: /分钟采样毛价差/ });
  await trend.waitFor();
  assert.ok(seriesReads() > 0);
  assert.equal(await table.locator('.perp-detail-row').count(), 0, '快速查看不挤走后续排行');
  assert.equal((await trend.locator('path').getAttribute('d')).match(/M/g).length, 2, '缺失分钟断线');
  await page.setViewportSize(mobile);
  assert.ok((await preview.boundingBox()).y < (await table.boundingBox()).y);
  assert.ok((await trend.boundingBox()).y < (await page.locator('.scanner-toolbar').boundingBox()).y);
  assert.ok(await preview.locator('.scanner-preview-legs > div').evaluateAll(legs => legs.length === 2 && legs.every(leg => {
    const [venue, label, price] = [...leg.children].map(child => child.getBoundingClientRect());
    return venue.right <= label.left && label.right <= price.left;
  })), '手机端多空腿的场所、买卖方向和报价对齐');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await preview.getByRole('button', { name: '恢复列表' }).click();
  await preview.getByText('本页首行').waitFor();
  await row.locator('[data-column="spread"] strong').click();
  await page.waitForURL(url => url.searchParams.get('perpView') === 'chart' && url.searchParams.get('chartBase') === 'ETH');
});
