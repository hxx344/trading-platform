import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { DEFAULT_REBALANCE_CONFIG, pairKey } from '../../src/crossex/pair.ts';
import { magma, magmaFeed } from '../../test/crossex-aster-fixture.ts';
import { filterCatalogRows } from '../../src/crossex/catalog.ts';
import { cxDepth, cxDismiss, cxPick, cxTask, cxView, quote, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 持仓风险温度计（安全/注意/高危/禁开仓）与资费明细（同窗/错窗/负费率/未选中腿），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'thermo-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const nextSame = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
  positions.GATE = '615.8';
  positions.BINANCE = '-615.8';
  flags.equity = '901.61';
  flags.available = '530.78';
  flags.initialMargin = '370.84';
  flags.maintenanceMargin = '127.96';
  flags.initialMarginRate = '2.431';
  flags.maintenanceMarginRate = '7.046';
  flags.positionDetails = {
    GATE: { qty: '615.8', entryPrice: '6.454713', markPrice: '6.547', notional: '4031.64', unrealizedPnl: '56.8302' },
    BINANCE: { qty: '-615.8', entryPrice: '6.451644', markPrice: '6.548303', notional: '4032.44', unrealizedPnl: '-59.5226' },
  };
  flags.funding = {
    GATE: { mark: '6.547', funding: '0.0001', nextFunding: nextSame },
    BINANCE: { mark: '6.548303', funding: '0.0002', nextFunding: nextSame },
  };

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await cxView(page, '风险');
  const posPanel = page.locator('.cx-positions-panel');
  const thermo = posPanel.locator('.cx-risk-thermo');
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. 安全态（截图真实数值：MMR 14.19%、IM 41.14%，保留原生倒数口径，同窗净资费 +0.4033 USDT）
  await thermo.getByText('统一账户风险温度计').waitFor();
  await thermo.getByText('整体安全').waitFor();
  await thermo.getByText('14.19%').waitFor();
  await thermo.getByText('41.14%').waitFor();
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuenow'), '14.19');
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuetext'), '14.19%，安全');
  assert.equal(await thermo.getByRole('meter', { name: /初始保证金占用率/ }).getAttribute('aria-valuenow'), '41.14');
  await posPanel.getByText('IMR 243.1% · MMR 704.6%').waitFor();
  await thermo.getByText('+0.4033 USDT').waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('-0.4032 USDT').waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(1).getByText('+0.8065 USDT').waitFor();
  const rows = posPanel.locator('.cx-pos-table tbody tr');
  assert.deepEqual(await rows.locator('td:first-child b').allTextContents(), ['Gate KORU', 'Binance KORU']);
  assert.equal(await rows.getByText('切至 OKX 查看').count(), 0);
  assert.equal(await posPanel.locator('.cx-scroll-hint').isVisible(), false);
  await layout(page, '1280-positions-thermo-normal');

  await page.setViewportSize(mobile);
  assert.equal(await posPanel.locator('.cx-scroll-hint').isVisible(), true);
  await layout(page, '390-positions-thermo-normal');

  // 2. 注意态 + 错窗结算 + 负费率方向翻转（Gate 多负费率收钱，Binance 空负费率付钱）
  flags.equity = '1000';
  flags.available = '280';
  flags.initialMargin = '720';
  flags.maintenanceMargin = '600';
  flags.initialMarginRate = '1.38';
  flags.maintenanceMarginRate = '1.66';
  flags.funding = {
    GATE: { mark: '6.547', funding: '-0.0001', nextFunding: nextSame },
    BINANCE: { mark: '6.548303', funding: '-0.0002', nextFunding: nextSame + 3_600_000 },
  };
  await page.setViewportSize(viewport);
  await refresh();
  await thermo.getByText('风险注意').waitFor();
  await thermo.getByText('60.24%').waitFor();
  await thermo.getByText('72.46%').waitFor();
  await thermo.getByText(/两腿结算时间不同/).waitFor();
  assert.equal(await thermo.locator('.cx-funding-net').count(), 0);
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).locator('td.cx-up').filter({ hasText: '+0.4032 USDT' }).waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(1).locator('td.cx-down').filter({ hasText: '-0.8065 USDT' }).waitFor();
  await layout(page, '1280-positions-thermo-warn');

  // 3. 高危 / 超过 100% + openBlocked 告警 + 未选中持仓空腿提示
  flags.initialMargin = '900';
  flags.maintenanceMargin = '1050';
  flags.initialMarginRate = '1.11';
  flags.maintenanceMarginRate = '0.95';
  flags.openBlocked = '维持保证金率不高于 100%，禁止开仓';
  positions.BINANCE = '0';
  positions.OKX = '-10';
  await refresh();
  await thermo.getByText('风险高危').waitFor();
  await thermo.getByText('强平线').waitFor();
  await thermo.getByText('105.26%').waitFor();
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuenow'), '100');
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuetext'), '105.26%，强平线（已超过 100%）');
  await thermo.getByText('已超过 100%').waitFor();
  await thermo.getByText(/禁开仓保护：维持保证金率不高于 100%，禁止开仓（此处指 Gate 原生倒数口径）/).waitFor();
  await thermo.getByText(/OKX 资费未加载，切至该空腿查看/).waitFor();
  assert.deepEqual(await rows.locator('td:first-child b').allTextContents(), ['Gate KORU', 'OKX KORU']);
  assert.equal(await rows.nth(1).getByText('切至 OKX 查看').count(), 1);
  assert.doesNotMatch(await rows.nth(1).innerText(), /0\.02%|0\.8065 USDT/);
  await layout(page, '1280-positions-thermo-danger');
  await page.setViewportSize(mobile);
  await layout(page, '390-positions-thermo-danger');

  // 4. 结算中降级态（双腿均已选中，Gate 到达结算点不渲染净预估且提示仅出现一次）
  positions.BINANCE = '-615.8';
  positions.OKX = '0';
  flags.funding = {
    GATE: { mark: '6.547', funding: '0.0001', nextFunding: Date.now() - 1000 },
    BINANCE: { mark: '6.548303', funding: '0.0002', nextFunding: nextSame },
  };
  await page.setViewportSize(viewport);
  await refresh();
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('结算中').waitFor();
  assert.equal(await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('结算中').count(), 1);
  assert.equal(await thermo.locator('.cx-funding-net').count(), 0);

  // 5. 账户没有明细，过期的 Binance 行情既不能补明细，也不能算入顶部名义合计。
  positions.GATE = '2';
  positions.BINANCE = '-2';
  flags.positionDetails = undefined;
  flags.funding = { GATE: { mark: '10' }, BINANCE: { mark: '25', markAt: Date.now() - 13_000 } };
  await refresh();
  await rows.nth(1).getByText('行情过期').waitFor();
  assert.deepEqual((await rows.nth(1).locator('td').allTextContents()).slice(4, 6), ['—', '—']);
  await rows.nth(0).getByText('20 USDT', { exact: true }).waitFor();
  await posPanel.locator('.cx-positions-metrics').getByText(/名义 20 USDT（部分腿缺名义）/).waitFor();
});

test('CrossEx 通用双腿预设栏、自定义目录（含仅逐仓提示）与自动调仓卡片，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'multi-pair-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.route('**/api/crossex/catalog*', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        updatedAt: Date.now(),
        stale: false,
        error: null,
        totalCrossPerps: 2,
        totalMatches: 2,
        items: [
          { symbol: 'GATE_FUTURE_EWY_USDT', venue: 'GATE', base: 'EWY', quote: 'USDT', step: '0.1', tick: '0.01', min: '0.1', minNotional: '5', maxLimit: '50000', maxMarket: '10000', defaultLeverage: '25', supportRpi: true, supportCross: true },
          { symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', tag: 'xyz', venue: 'HYPERLIQUID', base: 'EWY', quote: 'USDC', step: '0.001', tick: '0.01', min: '0.001', minNotional: '10', maxLimit: null, maxMarket: null, defaultLeverage: '20', supportRpi: false, supportCross: false },
        ],
      }),
    });
  });
  await page.goto(site.origin + '/#/crossex');

  await cxPick(page);
  assert.equal(await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'BN KORU 空 + Deribit EWY 多 (1:3)' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: /HL EWY/ }).count(), 0);
  await cxDismiss(page);
  await cxView(page, '风险');
  // 空仓静默态默认收敛为单行紧凑状态条，点击「展开详情」再懒加载自动调仓卡片
  await page.locator('.cx-positions-panel[data-positions-compact="true"]').waitFor();
  await page.getByRole('button', { name: '展开详情' }).click();
  await page.locator('.cx-positions-panel').getByText('当前没有持仓').waitFor();
  assert.equal(await page.locator('.cx-pos-table, .cx-scroll-hint, .cx-funding-strip').count(), 0);
  assert.equal(await page.locator('.cx-risk-thermo').getByRole('meter').count(), 2);
  assert.doesNotMatch(await page.locator('.cx-positions-metrics').innerText(), /KORU|三腿/);
  await page.locator('.cx-rebalance').waitFor();
  await page.getByRole('button', { name: '一键立即对齐' }).waitFor();
  await page.getByText('调仓规则设置').waitFor();

  // 切换到 BN KORU 空 + Gate EWY 多 (1:3)，验证真实档数(20/100)、右列 Gate 含 RPI、折算股数均价、实时杠杆与 Maker 文案
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await cxPick(page);
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200'], ['120', '2000']], asks: [['130', '200'], ['140', '2000']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  await cxDepth(page);
  const quotePanel = page.locator('.cx-quotes');
  const headCols = quotePanel.locator('.cx-depth thead th');
  await headCols.nth(1).getByText('WS · 20 档').waitFor();
  await headCols.nth(2).getByText('WS · 100 档').waitFor();
  await headCols.nth(3).getByText('Gate 含 RPI').waitFor();
  await headCols.nth(3).getByText('WS · 100 档').waitFor();
  // 右列按折算后股数算均价（未按主腿股数吃进 140 第二档）
  const buyRow = quotePanel.locator('.cx-depth tbody tr').filter({ hasText: '买入均价' }).locator('td');
  await buyRow.nth(1).getByText('130').waitFor();
  await buyRow.nth(2).getByText('129.98').waitFor();
  await page.locator('.cx-ticket').getByText('20× / 25×').waitFor();
  // 切换 Maker + IOC，明确显示 BN KORU 空挂单、Gate EWY 多 IOC 对冲
  await page.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  await page.locator('.cx-ticket').getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate EWY 多 限价 IOC 对冲/).waitFor();
  await cxView(page, '风险');
  await page.locator('.cx-korea').getByText('KORU / EWY · 组合风险').waitFor();
  await cxView(page, '委托');
  await page.locator('.cx-korea-conditions summary').click();
  await page.getByLabel('KORU 最大贴水 bp').fill('120');
  await page.getByLabel('未对冲时限 秒').fill('4');
  await layout(page, '1280-multi-pair-ewy');
  await page.setViewportSize(mobile);
  await layout(page, '390-multi-pair-ewy');
  await page.setViewportSize(viewport);
  await page.locator('.cx-korea-conditions summary').click();

  // 打开自定义选择器并选择仅逐仓 Hyperliquid 合约，验证清晰提示
  await cxPick(page);
  await page.getByLabel('对冲腿 B（自动配平腿） 交易所').selectOption('HYPERLIQUID');
  const legBSelect = page.getByLabel('对冲腿 B（自动配平腿） 合约');
  await legBSelect.locator('option[value="HYPERLIQUID_FUTURE_EWY_USDC"]').waitFor({ state: 'attached' });
  await legBSelect.selectOption('HYPERLIQUID_FUTURE_EWY_USDC');
  assert.match(await legBSelect.locator('option:checked').innerText(), /分市场仅供查看行情/);
  await page.getByText('仅逐仓，不与全仓互抵保证金').waitFor();
  await layout(page, '1280-multi-pair-custom');

  await page.setViewportSize(mobile);
  await layout(page, '390-multi-pair-custom');
});

test('CrossEx Aster 连续拒单后任务卡和委托详情显示拒因，重查不自动下单，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, flags, orders } = await tradingSite(t, { GATE: '2', BINANCE: '2', OKX: '2' });
  const { feed, contract, other } = magmaFeed();
  const subject = 'aster-reject';
  await service.command('setup', { confirm: true, requestId: 'aster-reject-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } }, subject);
  flags.positionsBySymbol = { [magma.legA.symbol]: '0', [magma.legB.symbol]: '0' };
  flags.readPair = pair => feed.readPair(pair, true);
  flags.rejectionReason = '-5022 · Due to the order could not be executed as maker, the Post Only order will be rejected. The order will not be recorded in the order history';
  const { previewId } = await service.preview({ pair: magma, mode: 'maker', makerLeg: 'B', action: 'open', short: 'BINANCE',
    qty: '100', slice: '5', intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '1000',
    gateLeverage: '2', shortLeverage: '2', feeBps: '5', dividend: '0' }, subject);
  await service.command('start', { confirm: true, requestId: 'aster-reject-start', previewId, mode: 'maker', makerLeg: 'B' }, subject);
  for (let i = 0; i < 10 && orders.length < 3; i++) {
    const job = service.readonlyState().job;
    // Recovery has its own short delay, separate from the next batch time.
    const next = job.nextAt ?? job.autoResume?.nextAt ?? job.updatedAt + 150;
    if (next > Date.now()) await new Promise(resolve => setTimeout(resolve, next - Date.now() + 5));
    await service.tick();
  }
  const job = service.readonlyState().job;
  assert.equal(orders.length, 3, job.message);
  assert.equal(job.status, 'paused');
  assert.equal(job.autoResume, undefined);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const items = [other, contract].flatMap(row => filterCatalogRows([row]));
  await page.route('**/api/crossex/catalog*', route => route.fulfill({ json: { items, stale: false, updatedAt: Date.now() } }));
  await page.goto(site.origin + '/#/crossex/' + magma.legA.symbol + '/' + magma.legB.symbol);
  await cxTask(page);
  const progress = page.locator('.cx-progress');
  await progress.getByText(/连续 3 笔 REJECT.*暂停自动重试/).first().waitFor();
  assert.match(await progress.locator('.cx-last-rejection').innerText(), /Aster REJECT.*-5022.*Post Only/);
  await progress.getByRole('button', { name: '委托详情' }).click();
  assert.deepEqual(await progress.locator('.cx-rejection-note').allTextContents(), Array(3).fill(flags.rejectionReason));
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    assert.ok(await progress.evaluate(el => el.scrollWidth <= el.clientWidth));
    await layout(page, size.width + '-aster-reject');
  }
  await service.tick();
  assert.equal(orders.length, 3);
});

test('Aster 规则变动或停牌后拒绝旧预览与继续，暂停、停机始终可用', async t => {
  const { service, flags, orders } = await tradingSite(t, { GATE: '2', BINANCE: '2', OKX: '2' });
  const { feed, contract } = magmaFeed();
  const subject = 'aster-confirm';
  const send = (operation, requestId, body) => service.command(operation, { confirm: true, requestId, ...body }, subject);
  const current = () => service.state('BINANCE', subject, { pair: magma });
  await send('setup', 'aster-confirm-setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  flags.positionsBySymbol = { [magma.legA.symbol]: '0', [magma.legB.symbol]: '0' };
  flags.readPair = pair => feed.readPair(pair, true);
  flags.isBookCurrent = q => feed.isBookCurrent(q);
  const preview = () => service.preview({ pair: magma, mode: 'maker', action: 'open', short: 'BINANCE',
    qty: '100', slice: '100', intervalSec: 1, spreadBps: '-20', slippageBps: '20', capital: '1000',
    gateLeverage: '2', shortLeverage: '2', feeBps: '5', dividend: '0' }, subject);
  const start = (id, p) => send('start', id, { previewId: p.previewId, mode: 'maker', makerLeg: 'A' });
  const first = await preview();
  const max = contract.max_limit_size;
  contract.max_limit_size = null;
  await assert.rejects(start('aster-invalid-start', first), /Aster 交易规格/);
  assert.ok(!(await current()).job);
  contract.max_limit_size = max;
  const earlier = await preview();
  contract.max_limit_size = '8';
  await feed.readRuleBySymbol(magma.legB.symbol, true);
  contract.max_limit_size = max;
  await assert.rejects(start('aster-revoked-start', earlier), /Aster 交易规格/);
  assert.ok(!(await current()).job);
  const { jobId } = await start('aster-good-start', await preview());
  contract.max_limit_size = null;
  await send('control', 'aster-pause', { action: 'pause', jobId });
  const paused = await current();
  const resume = { jobId, action: 'resume', mode: 'maker', makerLeg: 'A', uid: paused.account.uid,
    revision: paused.revision, remaining: '100' };
  await assert.rejects(send('control', 'aster-invalid-resume', resume), /Aster 交易规格/);
  assert.equal((await current()).job.status, 'paused');
  contract.max_limit_size = max;
  await send('control', 'aster-good-resume', resume);
  assert.equal((await current()).job.status, 'running');
  contract.max_limit_size = null;
  await send('control', 'aster-stop', { action: 'stop', jobId });
  assert.equal((await current()).job.status, 'stopped');
  assert.deepEqual(orders, []);
});

for (const isAster of [false, true]) test('CrossEx ' + (isAster ? 'Bybit 多与 Aster 空' : 'Lighter 多与 Bybit 空') +
  '，限价预览、挂单方切换及逐腿确认，1280 / 390', { timeout: 35000 }, async t => {
  const leverage = isAster ? '2' : '5';
  const { site, service, flags, orders, books } = await tradingSite(t, { GATE: leverage, BINANCE: leverage, OKX: leverage });
  await service.command('setup', {
    confirm: true, requestId: isAster ? 'aster-magma-setup' : 'lighter-trump-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const { feed, contract, other } = magmaFeed();
  const items = isAster ? [other, contract].flatMap(row => filterCatalogRows([row])) : ['LIGHTER', 'BYBIT'].map(venue => ({
    venue, symbol: venue + '_FUTURE_TRUMP_USDC', base: 'TRUMP', quote: 'USDC', defaultLeverage: '5',
    supportCross: true, supportRpi: venue === 'BYBIT', maxLimit: venue === 'BYBIT' ? '13000' : null,
    maxMarket: venue === 'BYBIT' ? '2600' : null,
  }));
  flags.assetPrices = { USDC: '1' };
  flags.positionsBySymbol = Object.fromEntries(items.map(item => [item.symbol, '0']));
  await page.route('**/api/crossex/catalog*', async route => {
    const venue = new URL(route.request().url()).searchParams.get('venue');
    await route.fulfill({ json: { updatedAt: Date.now(), stale: false, error: null, items: items.filter(it => it.venue === venue) } });
  });
  flags.readPair = pair => {
    if (isAster && pair.legB.venue === 'ASTER') return feed.readPair(pair, true);
    const at = Date.now() - 100;
    const get = leg => {
      const q = { ...quote(leg.venue === 'LIGHTER' ? 'GATE' : leg.venue, at), symbol: leg.symbol, venue: leg.venue };
      q.rule.supportRpi = leg.venue === 'BYBIT';
      if (leg.venue === 'LIGHTER') q.bookSpec = { at, native: 'TRUMP:15', step: '0.1', tick: '0.001', value: '1',
        lighter: { minQuote: '10', maxQuote: '100000', maxBase: '100000', maxPrice: '10000', reduceOnly: false } };
      return q;
    };
    return { gate: get(pair.legA), short: get(pair.legB) };
  };
  const btn = name => page.getByRole('button', { name, exact: true });
  await page.goto(site.origin + '/#/crossex');
  await cxPick(page);
  for (const [i, title] of ['主腿 A（先发/挂单腿）', '对冲腿 B（自动配平腿）'].entries()) {
    await page.getByLabel(title + ' 交易所').selectOption(items[i].venue);
    await page.getByLabel(title + ' 搜索合约').fill(items[i].base);
    const select = page.getByLabel(title + ' 合约');
    await select.selectOption(items[i].symbol);
    assert.doesNotMatch(await select.locator('option:checked').innerText(), /仅供查看行情/);
  }
  await btn('应用组合').click();
  const ticket = page.locator('.cx-ticket');
  await ticket.getByText(isAster ? /Aster 永续支持普通挂单/ : /Lighter 永续支持普通挂单/).waitFor();
  assert.equal(await page.getByText(/当前组合仅供查看行情/).count(), 0);
  const limitLeg = isAster ? 'Aster MAGMA 空' : 'Lighter TRUMP 多';
  const bybitLeg = isAster ? 'Bybit MAGMA 多' : 'Bybit TRUMP 空';
  assert.equal(await btn('双 FOK').isDisabled(), true);
  assert.equal(await btn('普通 Maker 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
  await btn('RPI 挂单 + IOC 对冲').click();
  assert.equal(await btn(limitLeg).isDisabled(), true);
  assert.equal(await btn(bybitLeg).getAttribute('aria-pressed'), 'true');
  await btn('普通 Maker 挂单 + IOC 对冲').click();
  await btn(limitLeg).click();
  if (isAster) await btn(bybitLeg).click();
  await btn('按数量').click();
  await btn('单次').click();
  await ticket.getByLabel('主腿总数量').fill('100');
  await layout(page, isAster ? '1280-bybit-aster' : '1280-lighter-bybit');
  await btn('预览实盘开仓').click();
  await ticket.locator('.cx-preview').getByText(/IOC 试算限价/).waitFor();
  await page.setViewportSize(mobile);
  await layout(page, isAster ? '390-bybit-aster' : '390-lighter-bybit');
  await btn('确认实盘计划').click();
  const confirm = await page.locator('dialog.tp-dialog[open]').innerText();
  assert.match(confirm, isAster ? /Aster/ : /Lighter/);
  assert.match(confirm, /Bybit/);
  if (isAster) {
    const push = async native => {
      const at = Date.now();
      const { short } = await feed.readPair(magma, true);
      books.push('BINANCE', { now: at, gate: null, rpi: null, withdrawn: { gate: 0, hedge: 0, rpi: 0 },
        hedge: { at, native, bids: short.bids, asks: short.asks },
        specs: { hedge: { ...short.bookSpec, at, native } },
      }, { legASymbol: items[0].symbol, legBSymbol: items[1].symbol });
    };
    await push('OTHERUSDT');
    await page.getByText(/Aster 交易规格待确认/).waitFor({ timeout: 5000 });
    await page.locator('dialog.tp-dialog[open]').waitFor({ state: 'hidden', timeout: 3000 });
    assert.equal(await ticket.count(), 0);
    await push('MAGMAUSDT');
    await btn('预览实盘开仓').waitFor({ timeout: 5000 });
    assert.equal(await ticket.locator('.cx-preview').count(), 0);
    await btn('预览实盘开仓').click();
    await btn('确认实盘计划').click();
  }
  assert.equal(orders.length, 0);
  await btn('确认发送实盘委托').click();
  await cxTask(page);
  await page.locator('.cx-progress').waitFor();
  const progress = page.locator('.cx-progress');
  await service.tick();
  await btn('刷新').click();
  assert.equal(orders.length, 2, service.readonlyState().job?.message);
  await progress.getByText('已完成', { exact: true }).waitFor();
  assert.deepEqual(orders.map(o => [o.symbol, o.side, o.tif, o.qty]), [
    [items[0].symbol, 'BUY', 'POC', '100'], [items[1].symbol, 'SELL', 'IOC', '100'],
  ]);
  if (isAster) {
    const state = await service.state('BINANCE', 'fixture', { pair: magma });
    const authorize = { confirm: true, revision: state.revision, bindingVersion: state.bindingVersion,
      activePair: magma, config: { ...DEFAULT_REBALANCE_CONFIG, enabled: true } };
    const max = contract.max_limit_size;
    contract.max_limit_size = null;
    await assert.rejects(service.command('rebalance-config', { ...authorize, requestId: 'aster-deny-auto' }, 'fixture'),
      /Aster 交易规格/);
    await btn('刷新').click();
    await page.getByText(/Aster 交易规格待确认/).waitFor({ timeout: 5000 });
    assert.equal(await ticket.count(), 0);
    contract.max_limit_size = max;
    await service.command('rebalance-config', { ...authorize, requestId: 'aster-arm-auto' }, 'fixture');
    contract.max_limit_size = null;
    await btn('刷新').click();
    await cxView(page, '风险');
    if (await btn('展开详情').isVisible()) await btn('展开详情').click();
    await btn('关闭自动调仓').click({ timeout: 5000 });
    await btn('关闭自动调仓').waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).rebalance.config.enabled, false);
    contract.max_limit_size = max;
    flags.positionVersion = 'magma-positions';
    flags.adlPositions = Object.fromEntries(items.map(({ symbol }) => [symbol, { identity: symbol, updated: Date.now() }]));
    flags.isBookCurrent = q => feed.isBookCurrent(q);
    await service.pollAdl();
    const arm = async (requestId, adl) => {
      const current = await service.state('BINANCE', 'fixture', { pair: magma });
      return service.command('rebalance-config', { confirm: true, requestId, revision: current.revision,
        bindingVersion: current.bindingVersion, config: { adl, pair: pairKey(current.ownedPair),
          ...(adl && { positionVersion: current.account.positionVersion }) } }, 'fixture');
    };
    // 账户查询尚未返回时撤销旧限额。即使恢复原值，也不能继续使用旧确认。
    let revoked = false;
    flags.beforeAdlAccount = async () => {
      contract.max_limit_size = '8';
      await feed.readRuleBySymbol(items[1].symbol, true);
      contract.max_limit_size = max;
      await feed.readRuleBySymbol(items[1].symbol, true);
      revoked = true;
    };
    await assert.rejects(arm('aster-deny-adl', true), /Aster 交易规格/);
    assert.equal(revoked, true);
    flags.beforeAdlAccount = null;
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).adl.enabled, false);
    contract.support_cross = 'false';
    await btn('刷新').click();
    await page.locator('.cx-adl').getByText(/开启 ADL 自动只减需要两腿均支持全仓/).waitFor({ timeout: 5000 });
    assert.equal(await btn('开启 ADL 自动只减').isDisabled(), true);
    await cxView(page, '委托');
    assert.equal(await ticket.isVisible(), true);
    await assert.rejects(arm('aster-no-cross-adl', true), /全仓/);
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).adl.enabled, false);
    contract.support_cross = 'true';
    other.support_cross = 'false';
    await assert.rejects(arm('aster-peer-isolated', true), /全仓/);
    other.support_cross = 'true';
    flags.beforeAdlAccount = async () => {
      flags.isBookCurrent = q => q.symbol !== items[0].symbol && feed.isBookCurrent(q);
    };
    await assert.rejects(arm('aster-peer-revoked', true), /合约规则或风险档位缺失或过期/);
    flags.beforeAdlAccount = null;
    flags.isBookCurrent = q => feed.isBookCurrent(q);
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).adl.enabled, false);
    await arm('aster-activate-adl', true);
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).adl.enabled, true);
    contract.max_limit_size = null;
    await arm('aster-disarm-adl', false);
    assert.equal((await service.state('BINANCE', 'fixture', { pair: magma })).adl.enabled, false);
    assert.equal(orders.length, 2);
  }
});

test('CrossEx 新增四所双向选择、精确深度、资金费与撤盘恢复，只读组合无交易入口，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, flags, orders, changes, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'market-only-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const items = [
    ['DERIBIT', 'BTC', 'USDC', 'BTC_USDC-PERPETUAL'],
    ['LIGHTER', 'BTC', 'USDC', 'BTC:1'],
    ['ASTER', '牛来', 'USDT', '牛来USDT'],
    ['KRAKEN', 'BTC', 'USD', 'PF_XBTUSD'],
    ['GATE', 'BTC', 'USDT', 'BTC_USDT'],
  ].map(([venue, base, quote, native]) => ({
    venue, symbol: venue + '_FUTURE_' + base + '_' + quote, base, quote, native,
    maxLimit: '100', maxMarket: '100', supportCross: true,
  }));
  await page.route('**/api/crossex/catalog*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const result = items.filter(it => it.venue === params.get('venue') && it.base.includes(params.get('q') ?? ''));
    await route.fulfill({ json: { updatedAt: Date.now(), stale: false, error: null, items: result } });
  });
  const spec = (item, at) => ({ native: item.native, value: '1', at });
  const data = (item, at) => ({
    ...quote(item.venue, at),
    symbol: item.symbol,
    bookSpec: spec(item, at), mark: item.venue === 'ASTER' ? '0.00000003' : '123', markAt: flags.stale ? at - 15000 : at,
    bookTimeSource: item.venue === 'LIGHTER' ? 'request' : undefined,
    nextFunding: item.venue === 'DERIBIT' ? null : at + 600_000,
    rule: null, error: (flags.stale ? '标记价不可用、' : '') + '仅供查看行情，未开放交易',
  });
  flags.readPair = pair => {
    const at = Date.now() - 2000;
    const get = leg => data(items.find(it => it.symbol === leg.symbol), at);
    return { gate: get(pair.legA), short: get(pair.legB) };
  };
  const panel = page.locator('.cx-quotes');
  const row = (label, col) => panel.locator('.cx-depth tbody tr').filter({ hasText: label }).locator('td').nth(col);
  async function select(title, item) {
    await page.getByLabel(title + ' 交易所').selectOption(item.venue);
    await page.getByLabel(title + ' 搜索合约').fill(item.base);
    const legs = page.getByLabel(title + ' 合约');
    await legs.selectOption(item.symbol);
    if (item.venue === 'LIGHTER' || item.venue === 'ASTER') assert.match(await legs.locator('option:checked').innerText(), /限价交易/);
    else if (item.venue !== 'GATE') assert.match(await legs.locator('option:checked').innerText(), /仅供查看行情/);
  }
  const btn = name => page.getByRole('button', { name, exact: true });
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-ticket').waitFor();
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/crossex/')) posts.push(request.url());
  });
  for (const [i, j] of [[0, 1], [1, 0], [2, 3], [3, 2], [0, 4]]) {
    const a = items[i], b = items[j];
    await cxPick(page);
    if (i % 2) await btn('互换两条腿').click();
    else {
      await select('主腿 A（先发/挂单腿）', a);
      await select('对冲腿 B（自动配平腿）', b);
    }
    if (i === 2) await layout(page, '390-market-picker');
    const nextBooks = page.waitForResponse(r => {
      const u = new URL(r.url());
      return u.pathname === '/api/crossex/books' && u.searchParams.get('legA') === a.symbol && u.searchParams.get('legB') === b.symbol && r.ok();
    });
    await Promise.all([nextBooks, btn('应用组合').click()]);
    await page.getByText(/当前组合仅供查看行情，未开放下单/).waitFor();
    await cxDepth(page, true);
    await panel.getByText('REST 回退').first().waitFor();
    assert.equal(await page.locator('.cx-ticket, .cx-risk, .cx-dividend, .cx-preview').count(), 0);
    assert.equal(await btn('委托').count(), 0);
    assert.equal(await btn('盘口').getAttribute('aria-pressed'), 'true');
    if (i === 0 && j === 1) {
      await panel.getByText('连续结算').waitFor();
      await panel.getByText(/8 小时 资金费率 0\.02%/).waitFor();
      await panel.getByText(/请求 \d\d:/).waitFor();
      await cxView(page, '风险');
      await btn('展开详情').click();
      await page.getByText(/未查询只读腿仓位/).waitFor();
      await page.locator('.cx-rebalance').getByText(/当前组合只读/).waitFor();
      assert.equal(await btn('一键立即对齐').count(), 0);
      await page.locator('.cx-positions-panel').getByText('已跟踪合约暂无持仓').waitFor();
      assert.equal(await page.locator('.cx-pos-table, .cx-funding-strip').count(), 0);
      assert.doesNotMatch(await page.locator('.cx-positions-panel').innerText(), /KORU|三腿/);
      await btn('收起详情').click();
      await btn('账户与杠杆').click();
      await page.locator('.cx-setup').waitFor();
      assert.equal(await btn('修改杠杆').count(), 0);
      await cxDismiss(page);
      await cxView(page, '盘口');
    }
    if (i === 2) {
      await panel.getByText(/两腿计价币不同/).waitFor();
      await panel.getByText(/标记价 0\.00000003/).waitFor();
      assert.doesNotMatch(await panel.innerText(), /开仓价差|即开即平净额/);
    }
    const pair = { legASymbol: a.symbol, legBSymbol: b.symbol };
    const at = Date.now() + 300;
    const mk = it => ({
      at, native: it.native,
      bids: [['10', '0.00000001'], ['9', '2'], ['8', '3'], ['7', '4'], ['6', '5']],
      asks: [['11', '1'], ['12', '2'], ['13', '3'], ['14', '4'], ['15', '5']],
    });
    const snapshot = { gate: mk(a), hedge: mk(b), rpi: j === 4 ? mk(b) : null, specs: { gate: spec(a, at), hedge: spec(b, at) } };
    books.push('BINANCE', snapshot, pair);
    await row('买一', 0).getByText('0.00000001 ' + a.base).waitFor();
    await row('卖五', 1).getByText('5 ' + b.base).waitFor();
    if (j === 4) {
      await cxView(page, '风险');
      await btn('展开详情').click();
      await page.locator('.cx-positions-panel').getByText('已跟踪合约暂无持仓').waitFor();
      assert.equal(await page.locator('.cx-pos-table, .cx-scroll-hint').count(), 0);
      await btn('收起详情').click();
      await cxView(page, '盘口');
      await row('卖五', 2).getByText('5 BTC').waitFor();
      books.push('BINANCE', { ...snapshot, rpi: null, withdrawn: { gate: 0, hedge: 0, rpi: at } }, pair);
      await row('卖五', 2).filter({ hasText: '—' }).waitFor();
      await row('卖五', 1).getByText('5 BTC').waitFor();
      await cxView(page, '风险');
      flags.accountOffline = true;
      await btn('刷新').click();
      await page.locator('.cx-positions-panel').getByText('等待账户快照').waitFor();
      assert.doesNotMatch(await page.locator('.cx-positions-panel').innerText(), /本模块 0|暂无持仓|空仓|KORU/);
      flags.accountOffline = false;
      await btn('刷新').click();
      await btn('展开详情').waitFor();
      await cxView(page, '盘口');
    }
    if (i === 0 || i === 2) await layout(page, i === 0 ? '1280-market-usdc' : '390-market-mixed');
    books.push('BINANCE', { ...snapshot, gate: null, withdrawn: { gate: at, hedge: 0, rpi: 0 } }, pair);
    await row('买一', 0).filter({ hasText: '—' }).waitFor();
    books.push('BINANCE', { ...snapshot, gate: { ...mk(a), at: at + 1 } }, pair);
    await row('买一', 0).getByText('0.00000001 ' + a.base).waitFor();
    if (i === 1) {
      flags.stale = true;
      await btn('刷新').click();
      await panel.getByText(/标记价 — · 已过期/).first().waitFor();
      assert.match(await panel.innerText(), /状态快照 · 标记价不可用/);
      assert.doesNotMatch(await panel.innerText(), /0\.02%/);
      flags.stale = false;
      await page.setViewportSize(mobile);
    }
  }
  assert.deepEqual(posts, []);
  assert.deepEqual(orders, []);
  assert.deepEqual(changes, []);
  await cxPick(page);
  await btn('Gate KORU 多 + BN KORU 空 (1:1)').click();
  await cxDepth(page);
  await panel.getByText('Binance · 空').waitFor();
  await btn('预览实盘开仓').waitFor();
});

test('CrossEx 委托面板双边选 Maker 与 RPI 智能默认（含 Gate KORU 切 BN Maker），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'maker-leg-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await cxView(page, '委托');

  // 1. 传统 KORU 组合：默认 Gate Maker + 市价，切到 BN KORU 空做 Maker 后角标变为 + IOC 且确认文案反映反向挂单
  const ticket = page.locator('.cx-ticket');
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ 市价 对冲/ }).click();
  await ticket.getByText('普通 Maker + 市价').waitFor();
  const makerLegGroup = ticket.getByRole('group', { name: '挂单腿' });
  await makerLegGroup.getByRole('button', { name: 'BN KORU 空' }).click();
  await ticket.getByText('普通 Maker + IOC').waitFor();
  await ticket.getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate KORU 多 限价 IOC 对冲/).waitFor();
  await layout(page, '1280-legacy-maker-leg-b');

  // 2. 预设 BN KORU 空 + Gate EWY 多 (1:3)：点击 RPI + IOC 自动选用支持 RPI 的 Gate EWY 多，禁用 BN KORU 空
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await cxPick(page);
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200']], asks: [['130', '200']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  await ticket.getByRole('button', { name: /RPI 挂单 \+ IOC 对冲/ }).click();
  const btnLegA = makerLegGroup.getByRole('button', { name: 'BN KORU 空' });
  const btnLegB = makerLegGroup.getByRole('button', { name: 'Gate EWY 多' });
  await btnLegB.waitFor();
  assert.equal(await btnLegB.getAttribute('aria-pressed'), 'true');
  assert.equal(await btnLegA.isDisabled(), true);
  await ticket.getByText(/在 Gate EWY 多 挂 RPI 单.*立即在 BN KORU 空 限价 IOC 对冲/).waitFor();

  // 切回 Maker + IOC 后两腿均可点，切回 BN KORU 空立即同步文案
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  assert.equal(await btnLegA.isDisabled(), false);
  await btnLegA.click();
  assert.equal(await btnLegA.getAttribute('aria-pressed'), 'true');
  await ticket.getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate EWY 多 限价 IOC 对冲/).waitFor();
  await btnLegB.click();
  assert.equal(await btnLegB.getAttribute('aria-pressed'), 'true');
  await ticket.getByText(/在 Gate EWY 多 挂普通限价单（POC）.*立即在 BN KORU 空 限价 IOC 对冲/).waitFor();
  // 真实点击预览，核实请求载荷携带 makerLeg: 'B' 且确认卡片反映反向挂单
  await ticket.getByRole('button', { name: '按股数' }).click();
  await ticket.getByLabel('主腿总股数').fill('10');
  await ticket.getByRole('button', { name: '单次' }).click();
  const previewReqPromise = page.waitForRequest(r => r.url().includes('/api/crossex/preview') && r.method() === 'POST');
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const previewReq = await previewReqPromise;
  const previewBody = JSON.parse(previewReq.postData() ?? '{}');
  assert.equal(previewBody.plan?.makerLeg, 'B');
  await page.locator('.cx-preview').getByText(/Gate EWY 多.*挂单价.*BN KORU 空 IOC 保护价/).waitFor();
  await layout(page, '1280-ewy-maker-leg-b');

  await page.setViewportSize(mobile);
  await layout(page, '390-ewy-maker-leg-b');
});
