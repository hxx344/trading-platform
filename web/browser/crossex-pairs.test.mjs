import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hidden, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { quote, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 从价差打开只选合约，切换方向抛弃旧金额，目录失败后可重试', async t => {
  const { site, service, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'entry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const writes = [], pairs = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/crossex/') && request.method() !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/api/crossex/state') pairs.push(url.searchParams.get('pair'));
  });
  let missing = true;
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, error: null, items: (missing ? ['BINANCE'] : ['BINANCE', 'BYBIT']).map(venue =>
      ({ venue, symbol: venue + '_FUTURE_ETH_USDT', base: 'ETH', quote: 'USDT' })),
  } }));
  await page.goto(site.origin + '/#/crossex/BINANCE_FUTURE_ETH_USDT/BYBIT_FUTURE_ETH_USDT');
  await page.getByText(/无法在 CrossEx 在售目录中唯一确认/).waitFor();
  assert.deepEqual(pairs, []);
  missing = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.locator('.cx-instrument').getByText('多 Binance').waitFor();
  await page.locator('.cx-instrument').getByText('空 Bybit').waitFor();
  assert.deepEqual(JSON.parse(pairs[0]).legA, { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'LONG' });
  assert.deepEqual(JSON.parse(pairs[0]).legB, { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' });
  const amount = page.getByLabel('主腿参考金额');
  assert.equal(await amount.inputValue(), '');
  assert.equal(await page.getByRole('button', { name: '预览实盘开仓' }).isDisabled(), true);
  await page.getByText('一档参考开仓价差').waitFor();
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '0 bp');
  assert.equal(await page.locator('.cx-rules').getAttribute('open'), null);
  assert.equal(await page.locator('.cx-preset-row').count(), 0);
  assert.equal(await page.locator('.cx-dividend').count(), 0);
  await layout(page, '1280-entry');
  await amount.fill('1000');
  await page.getByText('本批开仓价差').waitFor();
  await page.setViewportSize(mobile);
  await layout(page, '390-entry');
  assert.doesNotMatch(await page.locator('.cx-ticket').innerText(), /股 ETH/);
  await page.getByRole('button', { name: '去委托' }).click();
  assert.equal(await page.locator('.cx-ticket').evaluate(el => el === document.activeElement && el.getBoundingClientRect().top < innerHeight / 2), true);
  flags.positionsBySymbol = { BINANCE_FUTURE_ETH_USDT: '2' };
  await page.goto(site.origin + '/#/crossex/BYBIT_FUTURE_ETH_USDT/BINANCE_FUTURE_ETH_USDT');
  await page.locator('.cx-instrument').getByText('多 Bybit').waitFor();
  await page.locator('.cx-pos-table').getByText(/2 \/ 0 ETH/).waitFor();
  await page.getByText('KORU 三腿配对与残腿').waitFor();
  await page.locator('.cx-funding-strip').getByText(/KORU 三腿当前空仓/).waitFor();
  await page.locator('.cx-pos-table').getByText('Gate KORU').waitFor();
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(writes, []);
});

test('CrossEx 导入 KORU 后双向切换空腿，Maker 保护价与滑点提示跟随当前场所', async t => {
  const { site } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['GATE', 'OKX', 'BINANCE'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_KORU_USDT', base: 'KORU', quote: 'USDT' })),
  } }));
  const ticket = page.locator('.cx-ticket');
  for (const venue of ['OKX', 'BINANCE']) {
    await page.goto(site.origin + '/#/crossex/GATE_FUTURE_KORU_USDT/' + venue + '_FUTURE_KORU_USDT');
    await ticket.getByRole('button', { name: /普通 Maker 挂单/ }).click();
    for (const target of venue === 'OKX' ? ['OKX', 'Binance'] : ['Binance', 'OKX']) {
      await ticket.getByRole('button', { name: target, exact: true }).click();
      const market = target === 'Binance';
      await ticket.getByText(market ? /在 BN KORU 空 市价对冲（无保护限价）/ : /在 OKX KORU 空 限价 IOC 对冲/).waitFor();
      assert.equal(await ticket.getByLabel('挂单前对冲滑点上限').count(), market ? 1 : 0);
    }
  }
});

test('CrossEx 导入 Hyperliquid 只读主盘，现盘分市场冲突或无规格时隐藏报价', async t => {
  const { site, flags } = await tradingSite(t);
  let native = 'xyz:BTC';
  flags.readPair = pair => {
    const at = Date.now();
    return {
      gate: { ...quote('HYPERLIQUID', at), rule: null, symbol: pair.legA.symbol, bookSpec: native ? { native, at, value: '1' } : undefined },
      short: { ...quote('BYBIT', at), symbol: pair.legB.symbol },
    };
  };
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['HYPERLIQUID', 'BYBIT'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_BTC_USDC', base: 'BTC', quote: 'USDC', tag: '', maxLimit: null, maxMarket: null })),
  } }));
  const writes = [];
  page.on('request', req => {
    if (req.url().includes('/api/crossex/') && req.method() !== 'GET') writes.push(req.url());
  });
  await page.goto(site.origin + '/#/crossex/HYPERLIQUID_FUTURE_BTC_USDC/BYBIT_FUTURE_BTC_USDC');
  await page.getByText(/当前组合仅供查看行情/).waitFor();
  const warning = page.getByText(/暂时无法确认 Hyperliquid 主盘/);
  await warning.waitFor();
  assert.equal(await page.locator('.cx-quotes, .cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  for (const next of ['BTC', null]) {
    native = next;
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    if (next) await page.locator('.cx-depth').getByText('买五').waitFor();
    else await warning.waitFor();
    assert.equal(await page.locator('.cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  }
  assert.deepEqual(writes, []);
});

test('KORU/EWY 隔离其他组合的持仓、比例预填保留止盈、切换修复失败清除旧确认', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'ewy-preview-test', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let kind = 'other', revision = 0, changedBinding = false, writes = 0;
  await page.route('**/api/crossex/rebalance', route => {
    writes++;
    return route.fulfill({ status: 409, json: { message: '不得发送旧确认' } });
  });
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    if (body.activePair?.legB?.symbol === 'GATE_FUTURE_EWY_USDT') {
      revision = body.revision;
      if (changedBinding) body.bindingVersion = 'new-binding';
      const a = kind === 'reverse' ? '100' : '-100';
      const b = kind === 'both' ? '15' : '0';
      body.ownedPair = kind === 'other' ? { ...body.activePair, ratio: '1' } : body.activePair;
      body.account.positions = body.owned = { GATE: '0', BINANCE: a, OKX: '0' };
      body.account.positionsBySymbol = body.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: a, GATE_FUTURE_EWY_USDT: b };
    }
    await route.fulfill({ json: body });
  });
  await page.route('**/api/crossex/rebalance-preview', async route => {
    const { pair, repair } = route.request().postDataJSON();
    if (repair === 'reduce') return route.fulfill({ status: 409, json: { message: '缺口低于起订量' } });
    await route.fulfill({ json: { previewId: 'mock-preview', revision, expiresAt: Date.now() + 30000,
      metrics: { pair, repair, ready: true, needsRebalance: true, orderQty: '15', targetSymbol: pair.legB.symbol,
        orderSide: 'BUY', action: 'add', reduceOnly: false, limitPrice: '130', estimatedNotionalUsd: '1950', driftPct: '100' } } });
  });
  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: '切换组合' }).click();
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  const repair = page.getByRole('button', { name: '补齐缺腿' });
  for (const k of ['other','reverse']) {
    kind = k;
    await page.getByRole('button', { name: '刷新', exact: true }).first().click();
    await page.getByText(/持仓属于其他组合或方向不符/).waitFor();
    assert.equal(await repair.count(), 0);
  }
  kind = 'single';
  await repair.click();
  await page.locator('.cx-rebalance .cx-preview').getByText(/开仓/).waitFor();
  await page.getByRole('button', { name: '只减风险' }).click();
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  kind = 'both';
  await page.getByRole('button', { name: '平仓 25%' }).click();
  await page.locator('.cx-korea-conditions summary').click();
  const profit = page.getByLabel('组合净浮盈止盈 USD');
  await profit.fill('120');
  await page.getByLabel('单批首腿风险上限 USD').fill('5000');
  for (const name of ['平仓 50%', '全部退出', '平仓 25%']) {
    await page.getByRole('button', { name }).click();
    assert.equal(await profit.inputValue(), '120');
    assert.equal(await page.getByLabel('单批首腿风险上限 USD').inputValue(), '5000');
  }
  await layout(page, '1280-ewy-positions');
  await page.setViewportSize(mobile);
  await layout(page, '390-ewy-positions');
  const details = page.locator('.cx-korea details');
  await details.locator('summary').click();
  const original = await details.elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, '**/api/crossex/state?*');
  await hidden(page, false);
  const pending = await resume.taken;
  assert.ok(await original.evaluate(node => node.isConnected && node.open));
  assert.ok(await repair.isDisabled());
  assert.equal(await profit.inputValue(), '120');
  await pending.fallback();
  await page.locator('.cx-korea details[open]').waitFor();
  await repair.click();
  await page.getByRole('button', { name: '确认立即调仓' }).click();
  const oldConfirm = page.getByRole('dialog').getByRole('button', { name: '确认发送调仓委托' });
  await oldConfirm.waitFor();
  await hidden(page, true);
  const originalRevision = revision;
  changedBinding = true;
  await hidden(page, false);
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  assert.equal(revision, originalRevision);
  await oldConfirm.click();
  await page.getByText(/调仓预览已失效，请重新预览/).waitFor();
  assert.equal(writes, 0);
});
