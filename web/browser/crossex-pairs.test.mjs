import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { hidden, launchBrowser, mobile, nextRequest, openPage, viewport } from './fixture.mjs';
import { layout, quote, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 导入 PEPE 后按每币单价显示价差，保留交易所原始盘口和空金额', async t => {
  const { site, service, flags, orders } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'pepe-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const items = ['BINANCE', 'OKX'].map(venue => {
    const base = venue === 'BINANCE' ? '1000PEPE' : 'PEPE';
    return { venue, symbol: venue + '_FUTURE_' + base + '_USDT', base, quote: 'USDT', supportCross: true };
  });
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: { stale: false, items } }));
  flags.readPair = pair => {
    const mk = ({ venue, symbol }, bid, ask, step, tick) => {
      const q = quote(venue, Date.now());
      return { ...q, symbol, bid, ask, mark: ask, bids: [[bid, '50000000']], asks: [[ask, '50000000']],
        rule: { ...q.rule, step, min: step, tick, maxLimit: '50000000', maxMarket: '50000000', supportCross: true } };
    };
    const book = leg => leg.venue === 'BINANCE' ? mk(leg, '0.0099999', '0.01', '1', '0.0000001')
      : mk(leg, '0.0000101', '0.0000101001', '1000000', '0.0000000001');
    return { gate: book(pair.legA), short: book(pair.legB) };
  };
  await page.goto(site.origin + '/#/crossex/' + items.map(x => x.symbol).join('/'));
  await page.locator('.cx-instrument').getByText('多 Binance').waitFor();
  await page.locator('.cx-instrument').getByText('空 OKX').waitFor();
  await page.getByText(/价差按每 PEPE 计算/).waitFor();
  const amount = page.getByLabel('主腿参考金额');
  assert.equal(await amount.inputValue(), '');
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '100 bp');
  await layout(page, '1280-pepe');
  await amount.fill('20');
  await page.getByText('本批开仓价差').waitFor();
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '100 bp');
  await page.setViewportSize(mobile);
  await layout(page, '390-pepe');
  await page.locator('.cx-rules summary').click();
  await page.locator('.cx-rules').getByText('5 / 0.0000000001', { exact: true }).waitFor();
  await page.setViewportSize(viewport);
  await page.goto(site.origin + '/#/crossex/' + items.map(x => x.symbol).reverse().join('/'));
  await page.locator('.cx-instrument').getByText('多 OKX').waitFor();
  await page.locator('.cx-instrument').getByText('空 Binance').waitFor();
  assert.equal(await amount.inputValue(), '');
  await page.getByText('展开详情', { exact: true }).click();
  await page.locator('.cx-rebalance-grid').getByText('1:0.001 数量', { exact: true }).waitFor();
  await page.getByRole('button', { name: '自定义' }).click();
  const ratio = page.getByLabel('腿B / 腿A 倍数');
  assert.equal(await ratio.inputValue(), '0.001');
  await page.getByRole('button', { name: '互换两条腿' }).click();
  assert.equal(await ratio.inputValue(), '1000');
  assert.equal(await ratio.isEditable(), false);
  await page.getByRole('button', { name: '互换两条腿' }).click();
  assert.equal(await ratio.inputValue(), '0.001');
  assert.deepEqual(orders, []);
});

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

test('CrossEx 拒绝 Gate 与 Hyperliquid 的双向 PUMP 旧链接，不发目录、盘口、状态或交易请求', async t => {
  const { site } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const paths = [];
  await page.route('**/api/crossex/**', route => {
    paths.push(new URL(route.request().url()).pathname);
    return route.abort();
  });
  const legs = ['GATE_FUTURE_PUMP_USDT', 'HYPERLIQUID_FUTURE_PUMP_USDC'];
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.goto(site.origin + '/#/crossex/' + legs.join('/'));
    await page.getByText('CrossEx 双腿组合不支持 Hyperliquid').waitFor();
    assert.equal(await page.locator('.cx-desk, .cx-quotes, .cx-ticket').count(), 0);
    assert.equal(await page.getByRole('link', { name: '打开默认组合' }).getAttribute('href'), '#/crossex');
    await layout(page, size.width + '-hl-unsupported');
    legs.reverse();
  }
  assert.deepEqual(paths, []);
});

test('存量 Hyperliquid 同币组合保留开平价差，打开自定义时仅清空旧腿且不可原样应用', async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'saved-hl-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const pair = {
    id: 'saved', ratioMode: 'qty', ratio: '1',
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'LONG' },
    legB: { venue: 'HYPERLIQUID', symbol: 'HYPERLIQUID_FUTURE_BTC_USDC', side: 'SHORT' },
  };
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    state.portfolio = { ...state.portfolio, pairs: [{ key: pairKey(pair), pair, revision: 1, saved: true,
      ownedA: '0', ownedB: '0', reservedUsd: '0', exposureUsd: '0', job: null, pnlUsd: null }] };
    await route.fulfill({ json: state });
  });
  const venues = [];
  await page.route('**/api/crossex/catalog?*', route => {
    venues.push(new URL(route.request().url()).searchParams.get('venue'));
    return route.fulfill({ json: { items: [], stale: false, error: null } });
  });
  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: /查看 Bybit BTC 多.*HL BTC 空/ }).click();
  await page.locator('.cx-instrument').getByText('空 Hyperliquid').waitFor();
  for (const side of ['open', 'close']) {
    const row = page.locator('.cx-spreads [data-spread=' + side + ']');
    await row.getByText('0 bp', { exact: true }).waitFor();
  }
  const refreshed = page.waitForResponse(r => r.url().includes('/api/crossex/catalog?venue=BYBIT') && r.ok());
  await page.getByRole('button', { name: '自定义' }).click();
  await refreshed;
  const panel = page.locator('.cx-picker');
  assert.equal(await panel.getByLabel('主腿 A（先发/挂单腿） 合约').inputValue(), pair.legA.symbol);
  assert.equal(await panel.getByLabel('对冲腿 B（自动配平腿） 交易所').inputValue(), '');
  assert.equal(await panel.getByLabel('对冲腿 B（自动配平腿） 合约').inputValue(), '');
  await panel.getByRole('button', { name: '应用组合' }).click();
  await panel.getByText('请先为两条腿各选一个合约').waitFor();
  assert.equal(await panel.locator('option[value^="HYPERLIQUID"]').count(), 0);
  assert.deepEqual([...new Set(venues)], ['BYBIT']);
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
