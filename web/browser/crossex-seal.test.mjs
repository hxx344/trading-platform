import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cxCompare, cxDismiss, tradingSite } from './crossex-fixture.mjs';
import { freeze, launchBrowser, mobile, openPage, viewport } from './fixture.mjs';

const storageKey = 'tp:pending-trade:v1:/:crossex';
const sealPath = '/api/crossex/seal';

async function desk(t, size, configured = true) {
  const { site, service, orders } = await tradingSite(t);
  if (configured) {
    await service.command('setup', {
      requestId: 'seal-setup', confirm: true, bindingVersion: (await service.state('BINANCE')).bindingVersion,
      credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    }, 'fixture');
  }
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, size);
  await freeze(page);
  const first = page.waitForResponse(r => r.url().includes('/api/crossex/state?'));
  await page.goto(site.origin + '/#/crossex');
  const state = await (await first).json();
  assert.equal(!!state.account, configured);
  const item = { operation: configured ? 'start' : 'setup', requestId: crypto.randomUUID(), sessionScope: state.sessionScope };
  const store = record => page.evaluate(([key, record]) => sessionStorage.setItem(key, JSON.stringify([record])), [storageKey, record]);
  const pending = () => page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? '[]'), storageKey);
  const status = async () => {
    const query = new URLSearchParams({ domain: 'crossex', operation: item.operation, requestId: item.requestId });
    const reply = await page.request.get(site.origin + '/api/trade-requests/v1/status?' + query);
    assert.equal(reply.status(), 200);
    const receipt = await reply.json();
    assert.equal(receipt.requestId, item.requestId);
    return receipt.state;
  };
  const writes = [];
  page.on('request', req => {
    if (req.url().endsWith(sealPath) || req.url().includes('/write/crossex/')) {
      writes.push({ path: new URL(req.url()).pathname, body: req.postDataJSON() });
    }
  });
  await store(item);
  await page.reload();
  const button = name => page.getByRole('button', { name, exact: true });
  const seal = button('封存未到达的原号');
  const confirm = button('确认核查并封存');
  await seal.waitFor();
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
  assert.equal(await status(), 'unknown');
  // 取真实会话及账户，固定页面时钟后只调整本次响应中的服务端年龄。
  let change, version = 0;
  await page.route('**/api/crossex/state?*', async route => {
    const snapshot = await (await route.fetch()).json();
    change?.(snapshot);
    snapshot.notice = '封存测试读数 ' + version;
    await route.fulfill({ json: snapshot });
  });
  const read = async (adjust, polling = false) => {
    change = adjust;
    version++;
    if (polling) await page.clock.runFor(2200);
    else await button('刷新').click();
    await page.getByText('封存测试读数 ' + version, { exact: true }).first().waitFor();
    change = undefined;
  };
  const verified = async () => {
    await page.getByText('原请求未受理，已封存原号 ' + item.requestId, { exact: true }).waitFor();
    assert.deepEqual(writes, [{ path: sealPath, body: { ...item, confirm: true } }]);
    assert.deepEqual(await pending(), []);
    assert.equal(await status(), 'rejected');
    assert.deepEqual(orders, []);
  };
  return { page, item, button, seal, confirm, writes, orders, read, store, pending, status, verified, service };
}

const lastMs = state => { state.account.at = state.now - 5999; };

async function expireOnClick(confirm) {
  // 点击内越过截止点，确认回调先于下一轮 React 重绘。
  await confirm.evaluate(el => el.addEventListener('click', () => {
    const now = performance.now.bind(performance);
    performance.now = () => now() + 1;
  }, { capture: true, once: true }));
}

test('CX-FRESH-SEAL 账户满 6000 毫秒时无论是否重绘都不封存，5999 毫秒确认仅封存原号一次', { timeout: 30000 }, async t => {
  const { page, item, seal, confirm, writes, orders, read, pending, status, verified } = await desk(t, viewport);
  for (const redraw of [false, true]) {
    await read(lastMs);
    await seal.click();
    await confirm.waitFor();
    if (redraw) {
      await page.clock.runFor(1);
      await page.locator('.cxw-connection[data-ready=false]').waitFor();
    } else {
      await expireOnClick(confirm);
    }
    await confirm.click();
    await confirm.waitFor({ state: 'hidden' });
    await page.locator('.cx-desk > .callout').filter({ hasText: /已封存原号|账户现场已过期/ }).first().waitFor();
    assert.deepEqual(writes, []);
    assert.deepEqual(await pending(), [item]);
    assert.equal(await status(), 'unknown');
    assert.deepEqual(orders, []);
  }
  await read(lastMs);
  await seal.click();
  // 已派发后才到期，仍须按原号接收真实封存结果。
  await page.route('**' + sealPath, async route => {
    const response = await route.fetch();
    await page.clock.runFor(1);
    await route.fulfill({ response });
  });
  await confirm.click();
  await verified();
});

test('CX-FRESH-SEAL 未绑定账户时仍可在手机上核查并封存首次配置原号', { timeout: 20000 }, async t => {
  const { page, seal, confirm, verified } = await desk(t, mobile, false);
  await seal.click();
  await page.clock.fastForward(6000);
  await confirm.click();
  await verified();
});

test('CX-FRESH-SEAL 确认期间同一账户取得新读数仍按原号封存一次', { timeout: 20000 }, async t => {
  const { seal, confirm, read, verified } = await desk(t, viewport);
  await read(lastMs);
  await seal.click();
  await confirm.waitFor();
  await read(state => { state.account.at = state.now; }, true);
  await confirm.click();
  await verified();
});

test('CX-FRESH-SEAL 确认期间更换账户绑定、登录会话或原号所属操作都不提交', { timeout: 30000 }, async t => {
  const { page, item, seal, confirm, writes, orders, read, store, pending, status } = await desk(t, mobile);
  for (const change of ['binding', 'uid', 'session', 'operation']) {
    await read();
    await seal.click();
    await confirm.waitFor();
    const expected = change === 'operation' ? { ...item, operation: 'balance' } : item;
    if (change === 'operation') await store(expected);
    else await read(state => {
      if (change === 'binding') state.bindingVersion += '-changed';
      else if (change === 'uid') state.account.uid = '456';
      else state.sessionScope = 'd'.repeat(64);
    }, true);
    await confirm.click();
    await confirm.waitFor({ state: 'hidden' });
    await page.locator('.cxw-top [aria-label="刷新"]:enabled').waitFor();
    assert.deepEqual(writes, [], change);
    assert.deepEqual(await pending(), [expected], change);
    assert.equal(await status(), 'unknown');
    assert.deepEqual(orders, []);
  }
});

test('CX-FRESH-SEAL 已有账户的连接与组合限额在确认瞬间到期不得提交', { timeout: 30000 }, async t => {
  for (const setup of [true, false]) await t.test(setup ? '移除连接' : '修改组合限额', async child => {
    const { page, item, button, writes, orders, read, pending, service } = await desk(child, viewport);
    const { limits } = (await service.state('BINANCE')).portfolio;
    if (setup) {
      // 等设置面板首次加载完毕，再固定临界时刻。
      await page.clock.resume();
      await button('设置').click();
      await button('移除连接').waitFor();
      await cxDismiss(page);
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
    }
    await read(lastMs);
    if (setup) {
      await button('设置').click();
      await button('移除连接').click();
    } else {
      await cxCompare(page);
      await button('组合限额').click();
      await page.getByLabel(/单组名义限额/).fill('20000.25');
      await button('保存限额').click();
    }
    const confirm = button(setup ? '确认移除' : '确认保存限额');
    await expireOnClick(confirm);
    await confirm.click();
    await confirm.waitFor({ state: 'hidden' });
    await page.locator('.cxw-top [aria-label="刷新"]:enabled').waitFor({ state: 'attached' });
    assert.deepEqual(writes, []);
    assert.deepEqual(await pending(), [item]);
    const state = await service.state('BINANCE');
    assert.ok(state.configured);
    assert.deepEqual(state.portfolio.limits, limits);
    assert.deepEqual(orders, []);
  });
});
