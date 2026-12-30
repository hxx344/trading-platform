import { cxCompare, cxDismiss, cxRecord, cxView } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { legacyKoruPair, pairKey } from '../../src/crossex/pair.ts';
import { entryBasisView } from '../src/crossex/desk-insights.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 组合实收和分期明细按需读取，切区保留委托，模拟费率不写入，窄屏可查', { timeout: 60000 }, async t => {
  const { site, service, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'desk-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const calls = [], writes = [];
  const pair = legacyKoruPair('BINANCE'), key = pairKey(pair);
  let rotated = false, pending = false, hold = false, ledgerCleared = false;
  const captured = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  page.on('request', r => { if (r.method() === 'POST' && r.url().includes('crossex')) writes.push(r.url()); });
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.activePair = s.ownedPair = pair;
    s.feeSamples = { bindingVersion: s.bindingVersion, entries: [
      { symbol: pair.legA.symbol, role: 'taker', coin: 'USDT', bps: '2.5', at: s.now - 60000 },
      { symbol: pair.legB.symbol, role: 'rpi', coin: 'USDT', bps: '-0.4', at: s.now - 30000 },
    ] };
    if (rotated) s.bindingVersion += 'v2';
    s.portfolio = { ...s.portfolio, activeKey: key, pairs: [{ pair, key, revision: 2, saved: true,
      ownedA: '10', ownedB: '-10', pending, job: null, residual: false, adl: false, rebalance: false,
      pnlUsd: '5', realizedByCoin: { USDT: '20' }, feesByCoin: { USDT: '1' },
      holding: { at: s.account.at, fundingUsd: '0.1',
        ...(!rotated && { cycle: { from: s.now - 70000, grossUsd: '5.3', feesUsd: '-0.02' } }) },
      spreadBps: null, at: null, reservedUsd: '0', exposureUsd: '200' }] };
    s.owned = s.account.positions = { GATE: '10', BINANCE: '-10', OKX: '0' };
    Object.assign(s.market.gate, { intervalHours: 8, fundingAt: s.now });
    Object.assign(s.market.short, { intervalHours: 4, fundingAt: s.now });
    s.ownedBySymbol = s.account.positionsBySymbol = { [pair.legA.symbol]: '10', [pair.legB.symbol]: '-10' };
    s.account.positionDetails = {
      GATE: { qty: '10', fundingFee: '-0.2', initialMargin: '4' },
      BINANCE: { qty: '-10', fundingFee: '0.3', initialMargin: rotated ? undefined : '5' },
    };
    await route.fulfill({ json: s });
  });
  await page.route('**/api/crossex/funding-history?*', async route => {
    const q = Object.fromEntries(new URL(route.request().url()).searchParams);
    calls.push(q);
    const to = Number(q.before || Date.now()), from = to - Number(q.days) * 86400000 + 1;
    const billPending = pending && !ledgerCleared;
    const json = { key: q.pairKey, bindingVersion: q.bindingVersion, from, to,
      total: billPending ? {} : { USDT: '0.76' }, complete: calls.length > 1, positionsIncomplete: calls.length === 1,
      conflicts: calls.length === 1 ? 2 : undefined, ownershipPending: billPending,
      unassigned: billPending ? 3 : 1, unmapped: 0, periods: [
        { at: to - 60000, recordedAt: to - 50000, settlement: true, verified: !billPending,
          a: { USDT: '-0.24' }, b: { USDT: '1' }, net: { USDT: '0.76' } },
        { at: to - 3600000, recordedAt: to - 3500000, settlement: true, verified: false,
          a: {}, b: { USDT: '-0.07' }, net: { USDT: '-0.07' } },
      ] };
    if (hold) {
      captured.resolve();
      await release.promise;
    }
    await route.fulfill({ json });
  });
  const card = page.getByRole('region', { name: '当前组合收益' });
  const marginRate = card.locator('.cx-earning-values > div').filter({ hasText: '下期杠杆年化' });
  await page.goto(site.origin + '/#/crossex');
  await button('收益明细').click();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await card.getByText('+32.85%', { exact: true }).waitFor();
    await marginRate.getByText('+365%', { exact: true }).waitFor();
    await marginRate.getByText('按两腿占用保证金').waitFor();
    await card.getByText('在仓初始保证金 9 USD').scrollIntoViewIfNeeded();
    await layout(page, size.width + '-margin-annual');
  }
  await page.setViewportSize(viewport);
  await button('返回价格与价差').click();
  const stateRead = withHistory => page.waitForResponse(r => r.url().includes('/api/crossex/state?') &&
    r.url().includes('history=0') !== withHistory && r.ok());
  await Promise.all([stateRead(true), cxRecord(page, '历史委托')]);
  await page.locator('.cx-history').waitFor();
  await Promise.all([stateRead(false), cxRecord(page, '双腿持仓')]);
  await button('收益明细').click();
  assert.equal(await page.locator('.cx-history').isVisible(), false);
  await card.getByText('+24', { exact: true }).waitFor();
  await card.getByText('+5.42', { exact: true }).waitFor();
  await cxCompare(page);
  const list = page.getByRole('table', { name: '组合持仓与任务' });
  await list.getByText('+5.42', { exact: true }).waitFor();
  await list.getByText('+0.1', { exact: true }).waitFor();
  await list.getByText('实收手续费 -0.02').waitFor();
  await cxDismiss(page);
  await card.getByText('+0.1', { exact: true }).waitFor();
  await card.getByText('+32.85%', { exact: true }).waitFor();
  await marginRate.getByText('+365%', { exact: true }).waitFor();
  assert.equal(calls.length, 0);
  await button('历史已实现资金费').click();
  const table = card.getByRole('table');
  await table.getByText('+0.76 USDT').waitFor();
  assert.equal(calls[0].days, '30');
  assert.equal(calls[0].pairKey, key);
  assert.ok(await page.locator('.cx-ticket').isVisible(), '桌面端收益与委托同时可见');
  await table.getByText('未归属').waitFor();
  const warning = card.getByText(/历史持仓未能完整核实/);
  await warning.waitFor();
  assert.match(await warning.innerText(), /仅展示已读部分/);
  assert.match(await warning.innerText(), /合约或场所冲突，已排除 2 笔关联流水/);
  await card.getByText(/本组已实现资金费 · 已核小计/).waitFor();
  await table.scrollIntoViewIfNeeded();
  await layout(page, '1280-funding-partial');
  await button('刷新账单').click();
  await warning.waitFor({ state: 'hidden' });
  assert.equal(calls.length, 2);
  await table.getByText('+0.76 USDT').waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  await layout(page, '1280-earnings');
  await page.setViewportSize(mobile);
  await card.getByRole('button', { name: '7 天' }).click();
  await table.getByText('-0.24 USDT').waitFor();
  assert.equal(calls.at(-1).days, '7');
  await button('更早').click();
  await table.getByText('+0.76 USDT').waitFor();
  assert.match(calls.at(-1).before, /^\d{13}$/);
  await page.evaluate(() => window.scrollTo(0, 0));
  await layout(page, '390-earnings');
  assert.equal(await table.evaluate(node => node.scrollWidth <= node.parentElement.clientWidth), true);
  await cxView(page, '委托');
  await page.locator('.cx-pair-funding').getByText('+32.85%', { exact: true }).waitFor();
  await page.locator('.cx-pair-funding').getByText('+365%', { exact: true }).waitFor();
  await page.locator('.cx-pair-funding').getByText('+0.1 USD', { exact: true }).waitFor();
  await button('按股数').click();
  const qty = page.getByLabel('每腿总股数');
  await qty.fill('50');
  await page.getByLabel('每批上限').fill('15');
  const costs = page.getByRole('region', { name: '首批成本比较' });
  await costs.getByText(/Taker 实收 2.5 bp · USDT/).first().waitFor();
  await costs.getByText(/Taker 假设 7.5 bp/).first().waitFor();
  await costs.locator('summary').click();
  await costs.getByLabel('Maker (bp)').fill('-1');
  await costs.getByLabel('Maker (bp)').press('Enter');
  await page.getByRole('region', { name: '下单前后对照' }).waitFor();
  await cxView(page, '风险');
  assert.equal(await costs.isVisible(), false);
  await cxView(page, '委托');
  assert.equal(await qty.inputValue(), '50');
  assert.equal(await costs.getByLabel('Maker (bp)').inputValue(), '-1');
  await layout(page, '390-insights');
  await cxView(page, '总览');
  await table.getByText('+0.76 USDT').waitFor();
  await card.getByRole('button', { name: '较新' }).click();
  await table.getByText('+0.76 USDT').waitFor();
  assert.equal(calls.at(-1).before, undefined);
  const records = page.getByRole('region', { name: '持仓与记录' });
  await cxRecord(page, '资金费账单');
  await records.getByRole('table').getByText('+0.76 USDT').waitFor();
  const beforePending = calls.length;
  pending = true;
  for (const panel of [card, records]) await panel.getByText(/本次仅列已入账流水/).waitFor();
  pending = false;
  await card.getByText('+5.42', { exact: true }).waitFor();
  for (const panel of [card, records]) {
    assert.equal(await panel.locator('.cx-funding-total b').innerText(), '—', '待核解除不能让旧小计重新出现');
    assert.equal(await panel.getByRole('table').getByText('未归属').count(), 2);
  }
  assert.equal(calls.length, beforePending);
  await records.getByRole('button', { name: '刷新账单' }).click();
  for (const panel of [card, records]) await panel.locator('.cx-funding-total b').getByText('+0.76 USDT').waitFor();
  assert.equal(calls.length, beforePending + 1);
  // 服务已生成正常响应，但送达前同一任务经历待核和解除。旧应答不得复活归属。
  hold = true;
  await card.getByRole('button', { name: '刷新账单' }).click();
  await captured.promise;
  pending = true;
  for (const panel of [card, records]) await panel.getByText(/本次仅列已入账流水/).waitFor();
  pending = false;
  await card.getByText('+5.42', { exact: true }).waitFor();
  hold = false;
  release.resolve();
  for (const panel of [card, records]) {
    await panel.getByRole('button', { name: '刷新账单', disabled: false }).waitFor();
    assert.equal(await panel.locator('.cx-funding-total b').innerText(), '—', '跨待核迟到的响应不能复活旧小计');
    assert.equal(await panel.getByRole('table').getByText('未归属').count(), 2);
  }
  await card.getByRole('button', { name: '刷新账单' }).click();
  for (const panel of [card, records]) await panel.locator('.cx-funding-total b').getByText('+0.76 USDT').waitFor();
  assert.equal(calls.length, beforePending + 3);
  await cxRecord(page, '双腿持仓');
  pending = true;
  await card.getByText(/本次仅列已入账流水/).waitFor();
  await button('历史已实现资金费').click();
  await button('历史已实现资金费').click();
  await table.getByText('+0.76 USDT').waitFor();
  assert.equal(await table.getByText('未归属').count(), 2);
  assert.equal(await card.locator('.cx-funding-total b').innerText(), '—');
  await table.scrollIntoViewIfNeeded();
  await layout(page, '390-funding-pending');
  await cxRecord(page, '资金费账单');
  await records.getByText(/本次仅列已入账流水/).waitFor();
  await records.getByText('+0.76 USDT').waitFor();
  assert.equal(await records.locator('.cx-funding-total b').innerText(), '—');
  await cxRecord(page, '双腿持仓');
  // 首次打开新窗口时，账单已核清但页面的配对快照仍在待核。
  ledgerCleared = true;
  await card.getByRole('button', { name: '90 天' }).click();
  await table.getByText('+0.76 USDT').waitFor();
  assert.equal(calls.at(-1).days, '90');
  await cxRecord(page, '资金费账单');
  await records.getByRole('table').getByText('+0.76 USDT').waitFor();
  pending = false;
  await card.getByText('+5.42', { exact: true }).waitFor();
  for (const panel of [card, records]) {
    assert.equal(await panel.locator('.cx-funding-total b').innerText(), '—', '首次待核期间发出的请求不补认归属');
    assert.equal(await panel.getByRole('table').getByText('未归属').count(), 2);
  }
  await records.getByRole('button', { name: '刷新账单' }).click();
  for (const panel of [card, records]) await panel.locator('.cx-funding-total b').getByText('+0.76 USDT').waitFor();
  await cxRecord(page, '双腿持仓');
  rotated = true;
  await table.waitFor({ state: 'hidden' });
  await cxCompare(page);
  await list.getByText(/综合净收益.*待核/).waitFor();
  await cxDismiss(page);
  await button('收益明细').click();
  await card.getByText(/本轮综合净收益.*待核/).waitFor();
  await marginRate.getByText('—', { exact: true }).waitFor();
  await marginRate.getByText('保证金待核').waitFor();
  await card.getByText('+32.85%', { exact: true }).waitFor();
  assert.equal(await card.getByText('+0.76 USDT').count(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 真实开仓加仓后工作台与收益卡展示加权开仓均价与实际价差，降级态隐藏表格均价且 1280 / 390 无溢出', { timeout: 60000 }, async t => {
  const { site, service, orders } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { confirm: true, requestId: id, ...data }, 'entry-browser');
  await send('setup', {
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'entry-setup');

  // Batch 1: open 10 @ slippageBps 0 (Gate 10, Binance 10.01)
  const p1 = await service.preview({
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60,
    spreadBps: '-50', slippageBps: '0', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
  }, 'entry-browser');
  await send('start', { previewId: p1.previewId }, 'entry-open-1');
  await service.tick();
  const original = (await service.state('BINANCE')).account.positionVersion;
  assert.match(original, /^[a-f0-9]{64}$/);

  // Batch 2: add 10 @ slippageBps 20 (Gate 10.02, Binance 9.989)
  const p2 = await service.preview({
    action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60,
    spreadBps: '-50', slippageBps: '20', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
  }, 'entry-browser');
  await send('start', { previewId: p2.previewId }, 'entry-open-2');
  await service.tick();

  assert.equal(orders.length, 4);
  const pair = legacyKoruPair('BINANCE'), key = pairKey(pair);
  const live = await service.state('BINANCE');
  assert.equal(live.account.positionVersion, original, '加仓保留两腿原仓号和创建时间');
  const liveRow = live.portfolio?.pairs.find(p => p.key === key);
  assert.ok(liveRow?.entryBasis?.spreadBps, 'real multi-batch open should populate entryBasis');
  const expected = entryBasisView(liveRow, true);
  assert.equal(expected.available, true);
  assert.ok(expected.avgPairText && expected.spreadCompact);

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  let degraded = false;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (degraded && s.portfolio?.pairs) {
      s.portfolio.pairs = s.portfolio.pairs.map(r => r.key === key
        ? { ...r, entryBasis: null, entryBasisUnavailableReason: 'repair-adjusted' } : r);
    }
    await route.fulfill({ json: s });
  });

  await page.goto(site.origin + '/#/crossex');
  await button('收益明细').click();
  const card = page.getByRole('region', { name: '当前组合收益' });
  const basis = card.locator('.cx-entry-basis');
  await basis.getByText(expected.spreadText, { exact: true }).waitFor();
  await basis.getByText(expected.avgPriceA, { exact: true }).waitFor();
  await basis.getByText(expected.avgPriceB, { exact: true }).waitFor();

  await cxCompare(page);
  const row = page.locator(`.cx-portfolio-table tbody tr[data-pair="${key}"]`);
  await row.getByText('均价 ' + expected.avgPairText, { exact: true }).waitFor();
  await row.getByText('实成 ' + expected.spreadCompact, { exact: true }).waitFor();
  await layout(page, '1280-entry-basis');

  await page.setViewportSize(mobile);
  await layout(page, '390-entry-basis');
  assert.ok(await row.evaluate(el => el.clientHeight < 340), 'mobile portfolio row height must stay < 340px');

  // Degraded state: PairEarnings shows precise short reason, table hides compact avg/spread lines
  await cxDismiss(page);
  degraded = true;
  await basis.getByText('含单腿修复或调仓调整', { exact: true }).waitFor();
  await cxCompare(page);
  assert.equal(await row.locator('.cx-entry-avg').count(), 0);
  assert.equal(await row.getByText(/^实成 /).count(), 0);
  await layout(page, '390-entry-degraded');
});
