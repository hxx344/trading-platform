import { cxTask, cxView } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { saveCredentials } from '../../src/crossex/credentials.ts';
import { openLedger } from '../../src/crossex/ledger.ts';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { quote, mockBooks, layout, adlSite } from './crossex-fixture.mjs';

test('CrossEx ADL 重启复核、停用和恢复提示，1280 / 390', { timeout: 30000 }, async t => {
  const { page, panel, button } = await adlSite(t);
  let restoring = true, enabled = false;
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    Object.assign(body.adl, { restoring, enabled, canArm: false, restartNote: restoring
      ? '重启后正在核对历史和双腿持仓，尚未授权' : enabled
        ? '重启复核通过，已恢复自动只减' : '重启后未恢复自动只减，请核对账户、委托、ADL 历史和双腿持仓' });
    await route.fulfill({ json: body });
  });
  await cxView(page, '风险');
  await panel.getByText(/重启后正在核对/).waitFor();
  await layout(page, 'adl-restoring-1280');
  await page.setViewportSize(mobile);
  await layout(page, 'adl-restoring-390');
  await button('停用 ADL 自动只减').click();
  const stop = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/crossex/rebalance-config'));
  await button('确认停用').click();
  const config = (await stop).postDataJSON().config;
  assert.equal(config.adl, false);
  assert.equal(config.restoreIdle, undefined);
  restoring = false;
  await panel.getByText(/重启后未恢复/).waitFor();
  await button('开启 ADL 自动只减').waitFor();
  enabled = true;
  await panel.getByText(/重启复核通过/).waitFor();
  await button('停用 ADL 自动只减').waitFor();
  await layout(page, 'adl-restored-390');
});

test('CrossEx ADL 暂停与停止开仓后可重新确认保护，有挂单时禁用，1280 / 390', { timeout: 30000 }, async t => {
  const { page, service, flags, orders, panel, button } = await adlSite(t, '2000', {});
  const enable = button('开启 ADL 自动只减');
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/crossex/rebalance-config')) writes++;
  });
  for (const [operation, status, size] of [['暂停', 'paused', viewport], ['停止任务', 'stopped', mobile]]) {
    await page.setViewportSize(size);
    await cxTask(page);
    await button(operation).click();
    await button('确认' + operation).click();
    await page.locator('.cx-progress').getByText(status === 'paused' ? '已暂停' : '已停止', { exact: true }).waitFor();
    await cxView(page, '风险');
    await enable.waitFor();
    if (status === 'paused') {
      const before = await service.state('BINANCE');
      await enable.click();
      await button('确认开启实盘保护').waitFor();
      flags.openOrders = orders.slice(0, 1);
      await panel.getByText(/请先核清委托和两腿持仓/).waitFor();
      await button('确认开启实盘保护').click();
      await page.getByText(/持仓或任务已变化，请重新确认/).first().waitFor();
      const blocked = await service.state('BINANCE');
      assert.equal(blocked.revision, before.revision);
      assert.equal(blocked.account.positionVersion, before.account.positionVersion);
      assert.equal(blocked.adl.enabled, false);
      assert.equal(writes, 0);
      assert.ok(await enable.isDisabled());
      flags.openOrders = [];
    }
    await service.pollAdl();
    await enable.click();
    await page.locator('#tp-dialog-message').getByText(/开启保护不会自动恢复开仓/).waitFor();
    await page.locator('#tp-dialog-message').getByText(/授权仅对本组生效.*当前任务创建时间.*任一组未授权.*转人工/).waitFor();
    await button('确认开启实盘保护').click();
    await button('停用 ADL 自动只减').waitFor();
    await service.tick();
    const state = await service.state('BINANCE');
    assert.equal(state.adl.enabled, true);
    assert.equal(state.job.status, status);
    assert.equal(state.job.autoResume, undefined);
    assert.equal(orders.length, 2);
    assert.equal(writes, status === 'paused' ? 1 : 2);
    await layout(page, 'adl-' + status + '-' + size.width);
  }
});

test('CrossEx 持仓区按腿显示 ADL 池子容量，核对中、完成与读取失败，1280 / 390', { timeout: 30000 }, async t => {
  const { page, flags, orders } = await adlSite(t);
  const section = page.getByRole('region', { name: 'ADL 池子容量' });
  await cxView(page, '风险');
  assert.equal(await section.count(), 0);
  const at = Date.now();
  const gate = {
    symbol: 'GATE_FUTURE_KORU_USDT', supported: true, contractNotional: 3_550_000, grouping: 'scanning',
    balance: { amount: 1_433_047, currency: 'USDT', at, stale: false, past: { at: at - 7 * 86_400_000, amount: 1_413_152 } },
    contracts: [{ contract: 'KORU_USDT', notional: 3_550_000, change24h: 2.1, liquidated24h: { long: 15_124, short: 4_089 }, depth1pct: null }],
  };
  const binance = { symbol: 'BINANCE_FUTURE_KORU_USDT', supported: true, contractNotional: 51_112_255, sharedBy: 281,
    balance: { amount: 315_631_776, currency: 'USDT', at, stale: false }, rating: { level: 'LOW', at } };
  flags.adlPools = symbols => symbols.map(s => s.startsWith('GATE') ? gate : binance);
  await page.reload();
  await cxView(page, '风险');
  await section.getByText('143.3万 USDT').waitFor();
  await section.getByText(/正在核对同池合约/).waitFor();
  await section.getByText('281 个').waitFor();
  assert.equal(await section.getByText('容量 / 同池持仓').count(), 0);
  gate.grouping = 'ready';
  gate.group = { count: 54, notional: 119_000_000, unchecked: 0, checkedAt: at };
  gate.contracts.unshift({ contract: 'SOXL_USDT', notional: 88_180_000, change24h: -0.8, liquidated24h: null, depth1pct: { bid: 12_579_384, ask: 13_664_118, capped: true } });
  await page.reload();
  await cxView(page, '风险');
  await section.getByText('同池持仓（54 个合约）').waitFor();
  await section.getByText('1.20%', { exact: true }).waitFor();
  await section.getByRole('cell', { name: 'SOXL' }).waitFor();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, 'adl-pools-' + size.width);
  }
  await page.route('**/api/crossex/adl-pools?*', route => route.abort());
  await page.reload();
  await cxView(page, '风险');
  await section.getByText('读取失败，将自动重试').waitFor();
  await page.locator('.cx-adl').waitFor();
  assert.equal(orders.length, 2);
});
test('CrossEx 单腿后一键平衡未实现盈亏精准校准、原值对照与降级提示，1280 / 390', { timeout: 30000 }, async t => {
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const flags = { positionDetails: {}, openOrders: [] };
  const creds = { key: 'fixture-key', secret: 'fixture-secret' };
  const mockMarket = {
    read: async short => {
      const at = Date.now();
      return {
        gate: { ...quote('GATE', at), mark: '6.276' },
        short: { ...quote(short, at), mark: '6.276693' },
      };
    },
  };
  const mockClientFactory = () => ({
    async account() {
      return {
        at: Date.now(), uid: '31415', equity: '40826.18', available: '37559.5',
        initialMargin: '3266.68', maintenanceMargin: '1124.9', initialMarginRate: '12.498', maintenanceMarginRate: '36.293',
        leverage: { GATE: '25', BINANCE: '20', OKX: '5' },
        positions: { ...positions },
        positionDetails: flags.positionDetails,
        risks: {}, openOrders: flags.openOrders ?? [], openBlocked: null,
      };
    },
    async history() { return { orders: [], trades: [] }; },
    async place() { throw new Error('unused'); },
    async lookup() { return null; },
    async proveMissing() {},
    async setLeverage() {},
  });

  // 1) 在临时目录执行一次真实 setup 以获取与 credentials 匹配的合法 binding
  const seedDir = mkdtempSync(join(tmpdir(), 'crossex-browser-pnl-'));
  let payload;
  try {
    const setupSvc = openCrossEx({
      dir: seedDir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: mockMarket, clientFactory: mockClientFactory,
    });
    try {
      await setupSvc.command('setup', {
        requestId: 'seed-setup-pnl-cal',
        confirm: true,
        credentials: creds,
        bindingVersion: (await setupSvc.state('BINANCE')).bindingVersion,
      }, 'pnl-cal-setup');
    } finally { setupSvc.close(); }
    const db = new DatabaseSync(join(seedDir, 'crossex-koru.sqlite'));
    try {
      payload = JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get().payload));
    } finally { db.close(); }
  } finally { rmSync(seedDir, { recursive: true, force: true }); }

  // 2) 构造 5684.9 股存量仓位发生单腿买 200 @ 6.286 + 只减卖 200 @ 6.274 + 配对新开 200 的账本与 executions
  const now = Date.now();
  const seedOrders = [
    { id: 'o1', venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.286', price: '6.286', reduceOnly: false, tif: 'POC', status: 'FILLED', terminal: true, at: now - 60_000, text: 'koru-m-ed6f2e0f-8b31-4aa7-b9d8-98e4e9acf4a1' },
    { id: 'o2', venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.274', price: '6.27', reduceOnly: true, tif: 'FOK', status: 'FILLED', terminal: true, at: now - 50_000, text: 'koru-br-670fe153-2196-4dc6-a484-6dec3dad553b' },
    { id: 'o3', venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.273', price: '6.273', reduceOnly: false, tif: 'POC', status: 'FILLED', terminal: true, at: now - 30_000, text: 'koru-m-ec2267fa-74a6-4c99-b10b-65742a409443' },
    { id: 'o4', venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '6.272', price: '', reduceOnly: false, orderType: 'MARKET', tif: 'IOC', status: 'FILLED', terminal: true, at: now - 30_000, text: 'koru-i-ec2267fa-74a6-4c99-b10b-65742a409443-bec35ab76f49e4af' },
  ];
  payload.owned = { GATE: '5684.9', BINANCE: '-5684.9', OKX: '0' };
  payload.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '5684.9', BINANCE_FUTURE_KORU_USDT: '-5684.9', OKX_FUTURE_KORU_USDT: '0' };
  payload.job = {
    id: 'job-pnl-cal', status: 'paused', message: '已暂停', done: '4684.9', startOwned: '1000', batches: 24,
    nextAt: now, createdAt: now - 300_000, validUntil: now + 86_400_000, updatedAt: now - 10_000, pending: null, lastOrders: [...seedOrders].reverse(),
    plan: { action: 'open', short: 'BINANCE', qty: '9000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10', capital: '40000', gateLeverage: '25', shortLeverage: '20', feeBps: '2', dividend: '0', mode: 'maker' },
  };

  // 3) 启动真实页面服务并写入冷启账本与凭据
  const site2 = await serve(t, h => {
    saveCredentials(h.dir, creds);
    const db2 = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    db2.exec(`
      CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (requestId TEXT PRIMARY KEY, operation TEXT, subject TEXT, hash TEXT, at INTEGER, receipt TEXT, rejection TEXT);
      CREATE TABLE IF NOT EXISTS executions (text TEXT PRIMARY KEY, jobId TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_executions_jobId ON executions(jobId);
    `);
    db2.prepare('INSERT INTO ledger VALUES(1,5,?)').run(JSON.stringify(payload));
    const ins2 = db2.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (const ord of seedOrders) ins2.run(ord.text, 'job-pnl-cal', JSON.stringify(ord));
    db2.close();
    const bookCheck = openLedger(h.dir, () => {});
    assert.equal(bookCheck.recentExecutions(10).rows.length, 4);
    bookCheck.close();
    const svc2 = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: mockMarket, clientFactory: mockClientFactory,
    });
    t.after(() => svc2.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(svc2, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(svc2) },
    };
  });

  positions.GATE = '5684.9';
  positions.BINANCE = '-5684.9';
  positions.OKX = '0';
  flags.positionDetails = {
    GATE: { qty: '5684.9', entryPrice: '6.66007822', markPrice: '6.276', notional: '35678.43', unrealizedPnl: '-2183.4463' },
    BINANCE: { qty: '-5684.9', entryPrice: '6.671653', markPrice: '6.276693', notional: '35682.37', unrealizedPnl: '2245.3077' },
  };

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site2, viewport);
  page.setDefaultTimeout(6500);
  await page.goto(site2.origin + '/#/crossex');

  await cxView(page, '风险');
  const posPanel = page.locator('.cx-positions-panel');
  // 校验顶部总浮盈卡片已展示精准负浮盈约 -15.777x USDT，并注明已剔除 1 笔单腿平衡偏移及交易所原值 +61.8614 USDT
  await posPanel.getByText('-15.77', { exact: false }).waitFor();
  await posPanel.getByText('已剔除 1 笔单腿平衡偏移（交易所原值 +61.8614 USDT）', { exact: false }).waitFor();
  // 校验 Gate 行展示校准后均价/浮盈与次级交易所原值
  const gateRow = posPanel.locator('table.cx-pos-table tbody tr').first();
  await gateRow.getByText('6.673735').waitFor();
  await gateRow.getByText('交易所 6.660078').waitFor();
  await gateRow.getByText('-2,261.08', { exact: false }).waitFor();
  await gateRow.getByText('交易所 -2,183.4463').waitFor();
  await layout(page, 'pnl-cal-1280');

  // 切 390 窄屏核验无横向溢出、无内联样式
  await page.setViewportSize(mobile);
  await layout(page, 'pnl-cal-390');

  // 制造实仓不符，验证 fail-closed 降级退回交易所原值 +61.8614 USDT 并展示警告原因
  positions.GATE = '5584.9';
  await posPanel.getByText('+61.8614 USDT').waitFor();
  await posPanel.getByText('实仓与本模块记录不一致，已按交易所原值展示', { exact: false }).first().waitFor();
});
