import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOptionsClient } from '../../src/options/client.ts';
import { createOptionsEngine } from '../../src/options/engine.ts';
import { createOptionMarket } from '../../src/options/market.ts';
import { openOptionsStore } from '../../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../../src/options/strategy.ts';
import { optionsViews } from '../../src/service/options.ts';
import { tradeRequestWritePath, TRADE_REQUEST_STATUS_PATH } from '../../src/trade-request.ts';
import { FakeOptions, UID } from '../../test/options-fake.ts';
import { freeze, hash, json, lateReply, launchBrowser, nextRequest, openPage, serve, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

async function desk(t) {
  let at = Date.parse('2026-11-13T08:13:59Z');
  let engine, fake, market;
  const now = () => at;
  const site = await serve(t, async h => {
    fake = new FakeOptions(now);
    const client = createOptionsClient({ credentials: { apiKey: 'fixture', apiSecret: 'fixture' }, fetchImpl: fake.fetch.bind(fake) });
    market = createOptionMarket(client, { now });
    const store = openOptionsStore(join(h.dir, 'options.sqlite'));
    engine = createOptionsEngine({ client, market, store, uid: UID, now, log() {}, notify() {},
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'trend_m50', estimates: DEFAULT_ESTIMATES, orderTimeoutMs: 600 },
    });
    t.after(async () => { await engine.close(); store.close(); });
    await market.refresh();
    await engine.trendTick();
    at += 60_000;
    await market.refresh();
    const options = optionsViews(engine);
    return { views: { options: { ...options, start: () => assert.fail('browser tests must intercept task writes') } } };
  });
  const page = await openPage(t, browser, site);
  await freeze(page, new Date(at).toISOString());
  await page.goto(site.origin + '/#/options');
  const leg = page.getByRole('table', { name: '策略腿' });
  await visibleText(leg, /卖出 Put/);
  const risk = page.getByLabel(/我已核对信号方向/), open = page.getByRole('button', { name: '实盘开仓单腿' });
  const advanceDay = async flip => {
    const delta = 5_000;
    at += delta;
    if (flip) fake.dailyClose = 110_000;
    await market.refresh();
    await engine.trendTick();
    await page.clock.fastForward(delta);
  };
  return { page, risk, open, leg, engine, advanceDay };
}

describe('m50', { concurrency: 2 }, () => {
test('#97 换信号日、方向、迟到预览、409 后 503、离开再进', async t => {
  const { page, risk, open, leg, engine, advanceDay } = await desk(t);
  assert.ok(await open.isDisabled());
  await risk.check();
  const stalePreview = engine.previewView('1', 'trend_m50');
  const next = await nextRequest(page, '**/api/options/preview?*');
  await page.clock.fastForward(10_000);
  const oldRead = await next.taken;
  await advanceDay(true);
  await visibleText(leg, /卖出 Call/);
  const staleUrl = new URL(oldRead.request().url());
  assert.equal((await page.request.get(staleUrl.toString())).status(), 409, '真实 HTTP 路由拒绝上个信号，即使行情先于状态返回');
  await lateReply(oldRead, stalePreview);
  assert.ok(!await risk.isChecked());
  assert.ok(await open.isDisabled());
  await risk.check();
  // The same day with a different side also invalidates confirmation without relying on a date change.
  const current = engine.stateView();
  await page.route('**/api/options/state', route => json(route, { ...current, m50: { ...current.m50, signal: { ...current.m50.signal, side: 'Put' } } }));
  // The old Call poll can arrive before the state refresh. Serve Put only for the new signal key.
  await page.route('**/api/options/preview?*', route => {
    const signal = new URL(route.request().url()).searchParams.get('signal');
    return signal === `${current.m50.day}|Put` ? json(route, stalePreview) : route.continue();
  });
  await page.clock.fastForward(5_000);
  await visibleText(leg, /卖出 Put/);
  assert.ok(!await risk.isChecked());
  await risk.check();

  // A passing 503 retains a previously valid preview; a definitive conflict revokes it until a new success.
  const failRead = async status => {
    await page.route('**/api/options/preview?*', route => json(route, { message: '替身读取失败', code: 'no_signal' }, status), { times: 1 });
    const response = page.waitForResponse(res => res.url().includes('/api/options/preview?') && res.status() === status);
    await page.clock.fastForward(10_000);
    await response;
    await page.clock.runFor(50);
  };
  await failRead(503);
  assert.ok(await leg.isVisible());
  await failRead(409);
  await leg.waitFor({ state: 'detached' });
  assert.ok(await open.isDisabled());
  await failRead(503);
  assert.equal(await leg.count(), 0);
  assert.ok(await open.isDisabled());
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  await hash(page, '/options');
  await visibleText(leg, /卖出 Put/);
  assert.ok(!await risk.isChecked());
});

test('#97 跨日同方向也作废在途固定方案；已打开的旧方案不能提交', async t => {
  const { page, risk, open, leg, engine, advanceDay } = await desk(t);
  const writes = [];
  page.on('request', req => { if (req.url().endsWith(tradeRequestWritePath('/api/options/tasks'))) writes.push(req.method()); });
  await risk.check();
  const planRequest = await nextRequest(page, '**/api/options/plans');
  await open.click();
  const held = await planRequest.taken;
  const plan = await held.fetch();
  assert.equal(plan.status(), 200);
  await advanceDay(false);
  const oldPlan = await plan.json();
  await assert.rejects(engine.startTask({ planId: oldPlan.planId, requestId: 'm50-same-day-change', confirmLive: true }),
    error => error.code === 'strategy_changed', '同方向跨信号日时服务也拒绝旧方案');
  assert.deepEqual(Object.keys(engine.state().tasks), []);
  await page.waitForFunction(() => !document.querySelector('.confirm input:checked'));
  await visibleText(leg, /卖出 Put/);
  await held.fulfill({ response: plan });
  await page.clock.runFor(100);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await risk.check();
  await open.click();
  const confirm = page.getByRole('dialog', { name: '核对开仓方案' });
  await confirm.getByRole('checkbox', { name: /我确认/ }).check();
  await page.route('**/api/options/preview?*', route => json(route, { message: '当天信号失效' }, 409));
  await page.clock.fastForward(10_000);
  await confirm.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, []);
});

test('#97 离开执行台后迟到的受理应答保留任务和用户当前页面', async t => {
  const { page, risk, open, engine } = await desk(t);
  const held = await nextRequest(page, '**' + tradeRequestWritePath('/api/options/tasks'));
  await risk.check();
  await open.click();
  const dialog = page.getByRole('dialog', { name: '核对开仓方案' });
  await dialog.getByRole('checkbox', { name: /我确认/ }).check();
  await dialog.getByRole('button', { name: '确认并开仓' }).click();
  const route = await held.taken;
  const accepted = await engine.startTask(route.request().postDataJSON());
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  const delivered = page.waitForEvent('requestfinished', req => req === route.request());
  await json(route, accepted); await delivered;
  await page.clock.runFor(100);
  assert.equal(new URL(page.url()).hash, '#/settings');
  await hash(page, '/options/orders');
  await page.locator('main').getByText(new RegExp(accepted.taskId)).first().waitFor({ state: 'attached' });
});

test('#97 结果未知后只查原 requestId，轮询与重新进入保留已受理任务', async t => {
  const { page, risk, open, engine } = await desk(t);
  const writes = [], lookups = [];
  let accepted = false;
  const write = tradeRequestWritePath('/api/options/tasks');
  await page.route('**' + write, async route => {
    const body = route.request().postDataJSON();
    writes.push(body.requestId);
    // The simulated engine accepts the request; the client loses its response.
    await engine.startTask(body);
    await route.abort('failed');
  });
  await page.route('**' + TRADE_REQUEST_STATUS_PATH + '?*', route => {
    const q = Object.fromEntries(new URL(route.request().url()).searchParams);
    lookups.push(q.requestId);
    return json(route, { ...q, version: 1, state: accepted ? 'accepted' : 'unknown',
      ...(accepted ? { receipt: { acceptedAt: null, reference: { kind: 'task', id: Object.keys(engine.state().tasks)[0] } }, result: { state: 'unavailable' } } : {}) });
  });
  await risk.check();
  await open.click();
  const dialog = page.getByRole('dialog', { name: '核对开仓方案' });
  const submit = dialog.getByRole('button', { name: '确认并开仓' });
  assert.ok(await submit.isDisabled());
  assert.deepEqual(writes, []);
  await dialog.getByRole('checkbox', { name: /我确认/ }).check();
  await submit.click();
  await visibleText(dialog.locator('#planError'), /原请求|请求编号|结果未知/);
  await page.clock.fastForward(5_000);
  accepted = true;
  await submit.click();
  await page.waitForURL('**/#/options/orders');
  const taskId = Object.keys(engine.state().tasks)[0];
  await visibleText(page.locator('main'), /组合执行/);
  assert.ok(taskId);
  assert.equal(writes.length, 1);
  assert.ok(lookups.length >= 2 && lookups.every(id => id === writes[0]));
  await page.route('**/api/options/state', route => json(route, { message: '服务忙' }, 503), { times: 1 });
  await page.clock.fastForward(5_000);
  assert.equal(await page.locator('main').getByText(new RegExp(taskId)).count() > 0, true);
  await hash(page, '/settings');
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor();
  await hash(page, '/options/orders');
  await page.locator('main').getByText(new RegExp(taskId)).first().waitFor({ state: 'attached' });
  assert.equal(writes.length, 1);
});
});
