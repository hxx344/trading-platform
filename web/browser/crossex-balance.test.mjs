import { cxTask, cxView, cxDepth, cxCompare, cxDismiss } from './crossex-fixture.mjs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { OrderRejected } from '../../src/crossex/client.ts';
import { D } from '../../src/crossex/guards.ts';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { withPositionEvidence } from '../../test/crossex-positions-fixture.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { quote, mockBooks, layout, tradingSite } from './crossex-fixture.mjs';

test('CrossEx 已有归属配对持仓继续开仓、等待价差、切异空腿持仓隔离与合并档位提示，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'add-open');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'add-open-setup');
  const initial = await service.preview({
    action: 'open', short: 'BINANCE', qty: '2000', slice: '2000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'add-open');
  await send('start', { previewId: initial.previewId }, 'add-open-initial');
  await service.tick();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 统一展示「开仓」与含已有持仓的合并档位提示
  await cxTask(page);
  await page.locator('.cx-progress h2').filter({ hasText: /开仓.*Gate \/ Binance · 双 FOK/ }).waitFor();
  assert.equal(await page.locator('.cx-progress').getByText(/建仓/).count(), 0);
  await cxView(page, '风险');
  await page.locator('.cx-risk').getByText(/含已有 2,000 股 · 两腿相加 · USDT/).waitFor();
  await page.locator('.cx-rules summary').click();
  await page.locator('.cx-risk').getByText(/按已有持仓与本次开仓合并计算/).waitFor();

  // 已有配对持仓且价差低于最低价差时，仍允许进入等待价差预览
  await cxView(page, '委托');
  await button('按股数').click();
  await page.getByLabel('每腿总股数', { exact: false }).fill('1000');
  await button('单次').click();
  await page.getByLabel('最低价差', { exact: false }).fill('50');
  await page.locator('.cx-ticket').getByText(/价差未达。启动后按间隔复查/).waitFor();
  assert.ok(await button('预览实盘开仓').isEnabled());

  // 调低最低价差后预览，跨标签页写操作触发 revision 变更后自动清空旧预览，重新预览确认并执行第二轮开仓
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  await button('预览实盘开仓').click();
  await page.locator('.cx-preview').getByText('当前持仓 2000 股，本次开仓 1000 股，完成后每腿合计 3000 股。').waitFor();
  const beforeBump = await service.state('BINANCE');
  assert.match(beforeBump.account.positionVersion, /^[a-f0-9]{64}$/);
  await send('leverage', {
    uid: '31415', venue: 'OKX', leverage: '10', expectedLeverage: '12', expectedPosition: '0', revision: beforeBump.revision,
    positionVersion: beforeBump.account.positionVersion,
  }, 'add-open-cross-tab-rev');
  await refresh();
  await page.locator('.cx-preview').waitFor({ state: 'hidden' });
  await button('预览实盘开仓').click();
  await page.locator('.cx-preview').getByText('当前持仓 2000 股，本次开仓 1000 股，完成后每腿合计 3000 股。').waitFor();
  await button('确认实盘计划').click();
  await page.getByRole('dialog').getByText(/当前持仓 2000 股，完成后每腿合计 3000 股。/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '确认发送实盘委托', exact: true }).click();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor();
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText(/已配对 1,000 \/ 1,000 股（起仓 2,000 股）/).waitFor();
  assert.deepEqual(positions, { GATE: '3000', BINANCE: '-3000', OKX: '0' });
  await cxView(page, '风险');
  await page.locator('.cx-risk').getByText(/含已有 3,000 股 · 两腿相加 · USDT/).waitFor();

  // 多组合接口仅能平掉当前组合已确认的数量，旧版仍须阻止换腿后开仓。
  await cxView(page, '委托');
  await button('OKX').click();
  await cxDepth(page);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  if (beforeBump.portfolio) {
    await cxCompare(page);
    await page.locator('.cx-portfolio tbody tr').filter({ hasText: 'Binance' }).getByText('+3,000 / -3,000').waitFor();
    await cxDismiss(page);
    assert.equal(await page.locator('.cx-progress').count(), 0);
    assert.equal(await page.getByLabel('每腿参考金额').inputValue(), '');
    await button('只减平仓').click();
    assert.equal(await page.getByLabel('每腿总股数').inputValue(), '');
    assert.ok(await button('预览实盘平仓').isDisabled());
  } else {
    await page.locator('.cx-ticket').getByText('当前持有 Binance 空腿持仓，请切回 Binance 或先平仓').waitFor();
    assert.ok(await button('预览实盘开仓').isDisabled());
  }

  await layout(page, '1280-add-open');
  await page.setViewportSize(mobile);
  await layout(page, '390-add-open');
});

test('CrossEx 常驻持仓情况、拒单后自动待补对冲恢复与双腿一键平衡（默认只减/切补齐），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions, flags, orders } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'pos-bal');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'pos-bal-setup');

  // 开仓 100 股但对冲腿首轮未成交 -> 进入待补对冲，暴露多头残腿 100 股
  flags.positionIdentities = {};
  flags.rawHistory = true;
  flags.skipHedge = true;
  flags.initialMargin = '80';
  flags.maintenanceMargin = '20';
  flags.initialMarginRate = '1250';
  flags.maintenanceMarginRate = '5000';
  flags.positionDetails = {
    GATE: { qty: '100', entryPrice: '10', markPrice: '10.02', notional: '1002', unrealizedPnl: '2', liqPrice: '7.5' },
  };
  const pv = await service.preview({
    action: 'open', short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'pos-bal');
  await send('start', { previewId: pv.previewId }, 'pos-bal-start');
  await service.tick();
  assert.deepEqual(positions, { GATE: '100', BINANCE: '0', OKX: '0' });

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.locator('dialog.tp-dialog[open]').getByRole('button', { name, exact: true }).click();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. 不展开「账户与杠杆」，页面直接展示常驻「当前持仓情况 · 跨所全仓统一账户」及残腿一键平衡面板
  assert.equal(await page.locator('.cx-setup').count(), 0);
  await cxView(page, '风险');
  const posPanel = page.locator('.cx-positions-panel');
  await posPanel.getByText('当前持仓情况 · 跨所全仓统一账户').waitFor();
  await posPanel.getByText('残腿 100 股').waitFor();
  await posPanel.getByText('+2 USDT').first().waitFor();
  await posPanel.getByText('7.5').waitFor();
  await cxTask(page);
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  // 运行中时一键平衡禁用并提示先暂停
  await cxView(page, '风险');
  assert.ok(await button('预览一键平衡').isDisabled());
  await posPanel.getByText(/请先暂停或停止当前任务后再一键平衡/).waitFor();
  await layout(page, '1280-positions-balance');

  // 2. 暂停后实际点击「继续等价差补对冲」走完整确认与恢复链路，然后再暂停
  await cxTask(page);
  await button('暂停').click();
  await confirm('确认暂停');
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  assert.ok(await button('继续等价差补对冲').isEnabled());
  assert.ok(await button('去一键平衡').isEnabled());
  await button('去一键平衡').click();
  await cxTask(page);
  await button('继续等价差补对冲').click();
  await confirm('确认继续等价差补对冲');
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  await button('暂停').click();
  await confirm('确认暂停');
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  await cxView(page, '风险');
  assert.ok(await button('预览一键平衡').isEnabled());

  // 2b. 实仓与本模块不符（hasMismatch）时，KPI 卡片必须明确告警「实仓与本模块不符」而非绿色已配对
  positions.BINANCE = '-100';
  await refresh();
  await posPanel.getByText('实仓与本模块不符').waitFor();
  assert.ok(await button('预览一键平衡').isDisabled());
  positions.BINANCE = '0';
  await refresh();
  await posPanel.getByText('残腿 100 股').waitFor();

  // 3. 切到「补齐缺失腿」预览后再切回默认「只减平掉多余腿」预览，并验证确认窗期间出现外部挂单时本地阻断不发单
  await button('补齐缺失腿（新开仓）').click();
  await page.getByLabel('平衡滑点上限').fill('37');
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/补齐缺失腿：Binance 卖 100 股/).waitFor();
  // 切换工作区时补齐策略和滑点必须与已核对的预览一致。
  await cxView(page, '委托');
  await button('风险').click();
  await button('确认一键平衡').waitFor();
  assert.equal(await button('补齐缺失腿（新开仓）').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel('平衡滑点上限').inputValue(), '37');
  await cxCompare(page);
  await cxDismiss(page);
  await posPanel.locator('.cx-preview').getByText(/滑点上限 37 bp/).waitFor();
  assert.equal(await button('补齐缺失腿（新开仓）').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.getByLabel('平衡滑点上限').inputValue(), '37');
  await button('只减平掉多余腿（推荐）').click();
  await posPanel.locator('.cx-preview').waitFor({ state: 'hidden' });
  await page.getByLabel('平衡滑点上限').fill('15');
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/只减平掉多余腿：Gate 卖 100 股（只减 · 限价 FOK）/).waitFor();

  const ordersBeforeBlocked = (await service.state('BINANCE')).orders.length;
  const prior = orders.length;
  let writes = 0;
  page.on('request', req => {
    if (req.url().endsWith('/write/crossex/balance')) writes++;
  });
  await button('确认一键平衡').click();
  await page.getByRole('dialog').getByRole('heading', { name: '确认双腿一键平衡' }).waitFor();
  flags.openOrders = [{ id: 'ext-1', text: 'external', venue: 'GATE', side: 'BUY', qty: '1', price: '10', reduceOnly: false, status: 'OPEN', terminal: false, filled: '0', average: null, at: Date.now() }];
  // 确认框中等到轮询确实读到外部挂单，排除已在途的旧快照。
  await page.waitForResponse(async r => r.url().includes('/api/crossex/state?') && r.ok() &&
    (await r.json()).account?.openOrders.some(o => o.id === 'ext-1'));
  await confirm('确认发送一键平衡委托');
  await page.getByText(/KORU 仍有挂单/).first().waitFor();
  assert.equal((await service.state('BINANCE')).orders.length, ordersBeforeBlocked, '确认期出现挂单应本地阻断不派发平衡委托');
  assert.equal(writes, 0);
  assert.equal(orders.length, prior);
  flags.openOrders = [];
  await refresh();

  // 重新预览并走完整双视口平衡至空仓
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/只减平掉多余腿：Gate 卖 100 股（只减 · 限价 FOK）/).waitFor();

  await page.setViewportSize(mobile);
  await layout(page, '390-positions-balance');

  flags.skipHedge = false;
  flags.positionDetails = undefined;
  await button('确认一键平衡').click();
  await page.getByRole('dialog').getByRole('heading', { name: '确认双腿一键平衡' }).waitFor();
  await confirm('确认发送一键平衡委托');
  const receipt = page.locator('.cx-desk > .callout.info').filter({ hasText: '双腿已一键平衡并核实持仓（只减平仓 100 股）' });
  await receipt.waitFor();
  await refresh();
  assert.deepEqual(positions, { GATE: '0', BINANCE: '0', OKX: '0' });
  assert.equal(writes, 1);
  assert.equal(orders.length, prior + 1);
  assert.equal(orders.at(-1).reduceOnly, true);
  await receipt.getByRole('button', { name: '关闭提示' }).click();
  await receipt.waitFor({ state: 'hidden' });
  await posPanel.getByText('当前没有持仓').waitFor();
  assert.equal(await posPanel.locator('.cx-pos-table, .cx-funding-strip').count(), 0);
  assert.equal(await posPanel.locator('.cx-balance').count(), 0);
  await layout(page, '390-positions-balanced');
});

test('CrossEx 分批任务单腿时显示自动恢复中，可暂停退出，放行后自动补齐续跑，1280 / 390', { timeout: 60000 }, async t => {
  const { site, service, positions, orders, flags } = await tradingSite(t);
  flags.positionIdentities = {};
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'auto');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } }, 'auto-setup');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const progress = page.locator('.cx-progress');
  const badge = name => progress.getByText(name, { exact: true }).waitFor();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await next;
  };
  const singleLeg = async id => {
    flags.rejectHedge = true;
    const view = await service.preview({ action: 'open', short: 'BINANCE', qty: '200', slice: '100', intervalSec: 1,
      spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0' }, 'auto');
    await send('start', { previewId: view.previewId }, id);
    await service.tick();
    assert.equal((await service.state('BINANCE')).job.status, 'review');
  };

  await singleLeg('auto-start');
  await page.goto(site.origin + '/#/crossex');
  await cxTask(page);
  await badge('自动恢复中');
  await progress.getByText(/当前有多头单腿 100 股，先按任务滑点上限补齐，连续 3 次补不上再只减仓平掉/).waitFor();
  for (const name of ['继续执行', '修改参数', '去一键平衡', '核对订单与持仓', '已在外部全平', '继续等价差补对冲']) {
    assert.equal(await progress.getByRole('button', { name, exact: true }).count(), 0, name);
  }
  await layout(page, '1280-auto-recovering');
  await page.setViewportSize(mobile);
  await layout(page, '390-auto-recovering');

  flags.rejectHedge = false;
  const deadline = Date.now() + 20_000;
  while ((await service.state('BINANCE')).job.status !== 'completed') {
    assert.ok(Date.now() < deadline, (await service.state('BINANCE')).job.message);
    await new Promise(resolve => setTimeout(resolve, 200));
    await service.tick();
  }
  assert.deepEqual(positions, { GATE: '200', BINANCE: '-200', OKX: '0' });
  assert.equal(orders.filter(o => o.text.startsWith('koru-bh-')).length, 1);
  await refresh();
  await badge('已完成');

  await page.setViewportSize(viewport);
  await singleLeg('auto-again');
  await refresh();
  await badge('自动恢复中');
  await button('暂停').click();
  await page.getByRole('dialog').getByText(/停止自动恢复。未决委托和单腿须人工核对/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '确认暂停', exact: true }).click();
  await badge('待核对');
  assert.ok(await button('核对订单与持仓').isEnabled());
  assert.equal((await service.state('BINANCE')).job.autoResume, undefined);
  flags.rejectHedge = false;
  const sent = orders.length;
  await new Promise(resolve => setTimeout(resolve, 2500));
  await service.tick();
  assert.equal(orders.length, sent);
  await layout(page, '1280-auto-exited');
});
test('CrossEx 冲突死循环解困：实盘升级态隐藏普通核对、409 白名单提示、核实结清与满 120 秒外部全平交接，1280 / 390', { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  let now = Date.now(), service, dirPath = '';
  let lookupMode = 'open'; // 'open' -> 409 hint check, 'filled' -> resolve-conflict success
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const liveOrderId = '2245190878260224';
  const iocText = 'koru-i-2dc03ace-0177-49ac-a1f4-51c613a7421b-a57c0551bbdc625d';
  const iocOrder = () => ({
    id: liveOrderId, text: iocText, venue: 'BINANCE', side: 'SELL', orderType: 'MARKET', tif: 'IOC',
    price: '', qty: '10', reduceOnly: false, filled: lookupMode === 'filled' ? '10' : '0',
    average: lookupMode === 'filled' ? '6.24' : null,
    status: lookupMode === 'filled' ? 'FILLED' : 'OPEN',
    terminal: lookupMode === 'filled', at: now, fee: '0.01092', feeCoin: 'USDT',
  });
  const makeService = () => openCrossEx({
    dir: dirPath, assertWriter() {}, holdLocks: async () => ({ release() {} }),
    now: () => now, pause: async ms => { now += ms; },
    market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
    clientFactory: () => ({
      async account() {
        return {
          at: now, uid: '61719534', available: '795.63', initialMargin: '107.8', maintenanceMargin: '37.41',
          initialMarginRate: '8.361', maintenanceMarginRate: '24.151', equity: '903.42',
          positionVersion: 'pv-browser-1',
          leverage: { GATE: '25', BINANCE: '20', OKX: '5' }, positions: { ...positions },
          risks: {}, openOrders: [], openBlocked: null,
        };
      },
      async history() { return { orders: [iocOrder()], trades: [] }; },
      async lookup(intent) { return intent.text === iocText ? iocOrder() : null; },
      async subscribe() { return () => {}; },
      async place() { throw new Error('unexpected place'); },
      async cancel() { throw new Error('unexpected cancel'); },
      async setLeverage() { throw new Error('unexpected leverage'); },
      async proveMissing() { throw new Error('unexpected proveMissing'); },
    }),
  });
  let currentService;
  const proxyService = new Proxy({}, {
    get(_target, prop) {
      const value = currentService[prop];
      return typeof value === 'function' ? value.bind(currentService) : value;
    },
  });
  const books = mockBooks();
  const site = await serve(t, h => {
    dirPath = h.dir;
    currentService = service = makeService();
    t.after(() => currentService.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(proxyService, books).http]),
      tradeRequests: { crossex: crossExTradeRequests(proxyService) },
    };
  });

  // Connect account & seed exact v0.318.2 stuck ledger in SQLite
  await currentService.command('setup', {
    confirm: true, requestId: 'conflict-setup', bindingVersion: (await currentService.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const seedConflict = (jobId, updatedAt, ownedPositions) => {
    currentService.close();
    const db = new DatabaseSync(join(dirPath, 'crossex-koru.sqlite'));
    try {
      const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get().payload));
      raw.owned = ownedPositions;
      raw.inBatch = true;
      raw.pendingAt = updatedAt;
      raw.job = {
        id: jobId, status: 'review', message: '账户、盘口或委托暂时无法核实。请核对实际持仓和未决委托',
        done: '0', startOwned: '175.8', batches: 1, updatedAt, validUntil: updatedAt + 86_400_000, nextAt: null,
        stopRequested: false, pending: null, pendingHedge: null,
        lastOrders: [{
          id: '2245190878260000', text: 'koru-m-2dc03ace-0177-49ac-a1f4-51c613a7421b',
          venue: 'GATE', side: 'BUY', tif: 'POC', price: '6.24', qty: '10', reduceOnly: false,
          filled: '10', average: '6.24', status: 'FILLED', terminal: true, at: updatedAt - 1000,
        }],
        plan: {
          mode: 'maker', action: 'open', short: 'BINANCE', qty: '1000', slice: '10', intervalSec: 10,
          spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
        },
        ioc: { venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC', text: iocText, price: '', qty: '10', side: 'SELL', reduceOnly: false },
      };
      raw.iocEvidence = {
        pendingId: liveOrderId, pendingFill: '10', pendingUpdate: updatedAt,
        pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
        pendingTrades: {
          'trade-1': { orderId: liveOrderId, at: updatedAt, tradeId: 'trade-1', tradePrice: '6.24', filled: '0.81', positive: true },
          'trade-2': { orderId: liveOrderId, at: updatedAt, tradeId: 'trade-2', tradePrice: '6.24', filled: '9.19', positive: true },
        },
        pendingAliases: [], orderEvidence: true, pendingReads: 0,
      };
      db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    } finally { db.close(); }
    currentService = makeService();
  };

  positions.GATE = '185.8';
  positions.BINANCE = '-185.8';
  seedConflict('e3db1e95-8382-4297-9519-21559c5d9ef5', now, { GATE: '185.8', BINANCE: '-175.8', OKX: '0' });

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.locator('dialog.tp-dialog[open]').getByRole('button', { name, exact: true }).click();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. Conflicted ioc hides normal "核对订单与持仓", renders conflict guidance + resolve button + disabled handoff button
  await cxTask(page);
  await page.locator('.cx-progress').getByText(/系统不会自动解除冲突或撤单/).waitFor();
  assert.equal(await button('核对订单与持仓').count(), 0);
  await button('核实并结清冲突委托').waitFor();
  assert.ok(await button('核实并结清冲突委托').isEnabled());
  await button('冲突已在外部全平交接').waitFor();
  assert.ok(await button('冲突已在外部全平交接').isDisabled());
  await layout(page, '1280-conflict-review');

  // 2. Non-terminal 409 refusal surfaces whitelisted hint instead of bare rejection
  await button('核实并结清冲突委托').click();
  await confirm('确认核实并结清');
  await page.getByText(/冲突委托尚未终态，请先到 CrossEx 确认成交或撤单。/).waitFor();

  // 3. Switch lookup to terminal FILLED -> resolve-conflict settles cleanly to 已暂停 and keeps success banner after revision bump
  lookupMode = 'filled';
  await button('核实并结清冲突委托').click();
  await page.getByRole('dialog').getByRole('heading', { name: '核实并结清冲突委托' }).waitFor();
  await confirm('确认核实并结清');
  await cxTask(page);
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  await page.locator('.callout-body').getByText(/已人工核实并结清冲突委托/).waitFor();
  assert.equal(await button('核实并结清冲突委托').count(), 0);
  await page.locator('.cx-progress').getByText('已配对 10 / 1,000 股（起仓 175.8 股）').waitFor();

  // 4. Unresolvable conflict with externally flattened positions after >=120s -> handoff-conflict transitions to 已停止 on 390 mobile
  positions.GATE = '0';
  positions.BINANCE = '0';
  positions.OKX = '0';
  lookupMode = 'open';
  seedConflict('conflict-handoff-job', now, { GATE: '185.8', BINANCE: '-175.8', OKX: '0' });
  await page.setViewportSize(mobile);
  await refresh();
  await cxTask(page);
  await button('冲突已在外部全平交接').waitFor();
  assert.ok(await button('冲突已在外部全平交接').isDisabled());
  now += 120_001;
  await refresh();
  assert.ok(await button('冲突已在外部全平交接').isEnabled());
  await layout(page, '390-conflict-handoff');
  await button('冲突已在外部全平交接').click();
  await page.getByRole('dialog').getByRole('heading', { name: '冲突已在外部全平交接' }).waitFor();
  await confirm('确认已全平并交接');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  await page.locator('.callout-body').getByText(/已人工确认冲突委托/).waitFor();
  await cxView(page, '风险');
  await page.locator('.cx-positions-panel').getByText('当前没有持仓').waitFor();
  assert.equal(await page.locator('.cx-pos-table, .cx-funding-strip').count(), 0);
  await layout(page, '390-conflict-stopped');
});

test('CrossEx 通用双腿 MAGMA 1:1 残腿一键平衡（默认只减预览/确认/单位动态显示），1280 / 390', { timeout: 30000 }, async t => {
  const bybit = 'BYBIT_FUTURE_MAGMA_USDT';
  const binance = 'BINANCE_FUTURE_MAGMA_USDT';
  const magmaPair = {
    id: 'magma-ui-bal',
    legA: { venue: 'BYBIT', symbol: bybit, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: binance, side: 'SHORT' },
    ratioMode: 'qty',
    ratio: '1',
  };
  const magmaRule = {
    min: '1', step: '1', minNotional: '5', tick: '0.0001', maxLimit: '10000', maxMarket: '5000',
    defaultLeverage: '5', supportCross: true, supportRpi: false,
    tiers: [{ min: '0', max: '1000000', maintenance: '0.02', deduction: '0', leverage: '10' }],
  };
  const makeQuote = (venue, symbol, bid, ask, mark) => ({
    venue, symbol, quoteCoin: 'USDT', at: Date.now(), mark, markAt: Date.now(),
    bid, ask, bids: [[bid, '500']], asks: [[ask, '500']],
    funding: '0.0001', nextFunding: Date.now() + 600000,
    rule: magmaRule, ruleAt: Date.now(), capacity: null, capacityAt: Date.now(),
    error: null, capacityError: null,
  });
  const positions = { [bybit]: '0', [binance]: '0' };
  const orders = new Map();
  let failSecond = false;
  let service;
  const books = mockBooks();
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: {
        read: async () => ({
          gate: makeQuote('BYBIT', bybit, '0.9990', '1.0010', '1.0000'),
          short: makeQuote('BINANCE', binance, '1.0020', '1.0040', '1.0030'),
        }),
        readPair: async () => ({
          gate: makeQuote('BYBIT', bybit, '0.9990', '1.0010', '1.0000'),
          short: makeQuote('BINANCE', binance, '1.0020', '1.0040', '1.0030'),
        }),
        readQuoteBySymbol: async sym => sym === bybit
          ? makeQuote('BYBIT', bybit, '0.9990', '1.0010', '1.0000')
          : makeQuote('BINANCE', binance, '1.0020', '1.0040', '1.0030'),
      },
      clientFactory: (_creds, _fetch, guard) => ({
        async account() {
          const at = Date.now();
          return withPositionEvidence({
            uid: '5150', at, equity: '50000', initialMargin: '100', maintenanceMargin: '20',
            available: '49000', leverage: { GATE: '5', BINANCE: '5', OKX: '5' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            positionsBySymbol: { ...positions },
            leverageBySymbol: { [bybit]: '5', [binance]: '5' },
            assetPrices: { USDT: '1' }, assetCoins: ['USDT'],
            openOrders: [], risks: {}, openBlocked: null,
          });
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          if (failSecond && intent.symbol === binance) {
            failSecond = false;
            throw new OrderRejected('模拟对冲拒单');
          }
          const id = 'ord-' + (orders.size + 1);
          const rec = { ...intent, id, at: Date.now(), filled: intent.qty, average: intent.price, terminal: true, status: 'FILLED' };
          orders.set(intent.text, rec);
          positions[intent.symbol] = new D(positions[intent.symbol]).plus(intent.side === 'BUY' ? intent.qty : '-' + intent.qty).toFixed();
          return id;
        },
        async lookup(intent) { return orders.get(intent.text) ?? null; },
        async proveMissing() {}, async setLeverage() {},
      }),
    });
    const mod = crossExModule(service, books);
    const catalogItems = [
      { symbol: bybit, venue: 'BYBIT', base: 'MAGMA', quote: 'USDT', step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportCross: true, supportRpi: false },
      { symbol: binance, venue: 'BINANCE', base: 'MAGMA', quote: 'USDT', step: '1', tick: '0.0001', min: '1', minNotional: '5', maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportCross: true, supportRpi: false },
    ];
    const http = {
      ...mod.http,
      routes: mod.http.routes.map(r => r.path === '/api/crossex/catalog'
        ? { ...r, handle: async () => ({ status: 200, body: { at: Date.now(), items: catalogItems, total: catalogItems.length, truncated: false, stale: false, error: null } }) }
        : r),
    };
    t.after(() => { books.stop(); service.close(); });
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'magma-ui');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE', 'magma-ui', { pair: magmaPair })).bindingVersion,
  }, 'magma-ui-setup');
  const p1 = await service.preview({
    mode: 'fok', action: 'open', short: 'BINANCE', pair: magmaPair,
    qty: '110', slice: '110', intervalSec: 60, spreadBps: '0', slippageBps: '50',
    capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 'magma-ui');
  await send('start', { previewId: p1.previewId, mode: 'fok' }, 'magma-ui-start1');
  await service.tick();
  failSecond = true;
  const p2 = await service.preview({
    mode: 'fok', action: 'open', short: 'BINANCE', pair: magmaPair,
    qty: '10', slice: '10', intervalSec: 60, spreadBps: '0', slippageBps: '50',
    capital: '10000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 'magma-ui');
  await send('start', { previewId: p2.previewId, mode: 'fok' }, 'magma-ui-start2');
  await service.tick();
  assert.deepEqual(positions, { [bybit]: '120', [binance]: '-110' });

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex/' + bybit + '/' + binance);
  await cxView(page, '风险');
  const posPanel = page.locator('.cx-positions-panel');
  const button = name => page.getByRole('button', { name, exact: true });
  await posPanel.locator('.cx-balance').getByText(/Bybit 多头多余 10 MAGMA/).waitFor();
  // 交易请求已受理仍可能只拿到 pending 文案。只替换回执，不触碰替身持仓或跳过预览确认。
  for (const message of ['一键平衡受理号与已见委托不符，保留原号', '一键平衡成交后持仓暂未能核实']) {
    await page.route('**/api/trade-requests/v1/write/crossex/balance', route =>
      route.fulfill({ json: { message } }), { times: 1 });
    await button('预览一键平衡').click();
    await button('确认一键平衡').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认发送一键平衡委托', exact: true }).click();
    const feedback = page.locator('.cx-desk > .callout').filter({ hasText: message });
    await feedback.waitFor();
    assert.equal(await feedback.getByRole('button', { name: '关闭提示' }).count(), 0, message);
    assert.equal(await feedback.evaluate(el => el.classList.contains('warning')), true);
    assert.deepEqual(positions, { [bybit]: '120', [binance]: '-110' });
    await cxView(page, '风险');
  }
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/只减平掉多余腿：Bybit 卖 10 MAGMA（只减 · 限价 FOK）/).waitFor();
  await layout(page, '1280-magma-balance');

  await page.setViewportSize(mobile);
  await layout(page, '390-magma-balance');

  await button('确认一键平衡').click();
  await page.getByRole('dialog').getByRole('heading', { name: '确认双腿一键平衡' }).waitFor();
  await page.getByRole('dialog').getByText(/Bybit 卖出 10 MAGMA（只减） · 限价 FOK/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '确认发送一键平衡委托', exact: true }).click();
  const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
  await page.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  await next;
  assert.deepEqual(positions, { [bybit]: '110', [binance]: '-110' });
  const receipt = page.locator('.cx-desk > .callout.info').filter({ hasText: '双腿已一键平衡并核实持仓（只减平仓 10）' });
  await receipt.getByRole('button', { name: '关闭提示' }).click();
  await receipt.waitFor({ state: 'hidden' });
  await posPanel.locator('.cx-balance').waitFor({ state: 'hidden' });
  await layout(page, '390-magma-balanced');
});
