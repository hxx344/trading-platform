import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mobile } from './fixture.mjs';
import { openRanking } from './monitor-loading-fixture.mjs';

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
