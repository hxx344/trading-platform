import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOptionsClient } from '../../src/options/client.ts';
import { createOptionsEngine } from '../../src/options/engine.ts';
import { createOptionMarket } from '../../src/options/market.ts';
import { openOptionsStore } from '../../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../../src/options/strategy.ts';
import { optionsViews } from '../../src/service/options.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { FakeOptions, UID } from '../../test/options-fake.ts';
import { freeze, json, launchBrowser, openPage, serve, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const WRITE = tradeRequestWritePath('/api/options/tasks');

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
    return { views: { options: { ...optionsViews(engine), start: () => assert.fail('browser tests must intercept task writes') } } };
  });
  const page = await openPage(t, browser, site);
  await freeze(page, new Date(at).toISOString());
  await page.goto(site.origin + '/#/options');
  await visibleText(page.getByRole('table', { name: '策略腿' }), /卖出 Put/);
  const risk = page.getByLabel(/我已核对信号方向/);
  const open = page.getByRole('button', { name: '实盘开仓单腿' });
  const dialog = page.getByRole('dialog', { name: '核对开仓方案' });
  const writes = [];
  // Every task write goes to the engine directly, so the payload is checked without the views' start path.
  await page.route('**' + WRITE, async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    await json(route, await engine.startTask(body));
  });
  /** Opens the confirmation and returns the plan the page received. */
  const openPlan = async () => {
    const reply = page.waitForResponse(res => res.url().endsWith('/api/options/plans') && res.request().method() === 'POST');
    await open.click();
    const plan = await (await reply).json();
    await dialog.waitFor();
    return plan;
  };
  const parts = () => ({
    taker: dialog.locator('#planTaker'),
    confirm: dialog.getByRole('checkbox', { name: /我确认/ }),
    limit: dialog.locator('#planNetLimit'),
    note: dialog.locator('#planRisk'),
    submit: dialog.getByRole('button', { name: '确认并开仓' }),
  });
  return { page, risk, open, dialog, engine, fake, writes, openPlan, parts };
}

const near = (text, value) => Math.abs(Number(text) - value) < 1e-4;

async function assertPassive(dialog, parts, plan) {
  const { taker, limit, note } = parts;
  assert.equal(await taker.isChecked(), false);
  assert.ok(near(await limit.inputValue(), plan.minNetIncomeUsd), '被动价默认限制');
  assert.equal(await dialog.locator('.plan-leg small').filter({ hasText: /^对手价 / }).count(), 0);
  assert.ok(await dialog.locator('.plan-leg small').filter({ hasText: /^参考价 / }).count() >= 1);
  assert.equal(await dialog.getByText('预估保证金（按被动价）').count(), 0);
  assert.doesNotMatch(await note.innerText(), /已选对手价立即成交/);
}

describe('options taker', { concurrency: 2 }, () => {
test('#156 对手价勾选框默认未勾，切换改预估与默认限制、清除确认，提交带 execution', async t => {
  const { page, risk, dialog, engine, fake, writes, openPlan, parts } = await desk(t);
  await risk.check();
  const plan = await openPlan();
  assert.ok(plan.taker, '开仓方案带对手价估算');
  assert.ok(plan.taker.estimatedNetUsd < plan.estimatedNetUsd, '替身盘口有价差，对手价净收入更少');
  assert.notEqual(plan.taker.minNetIncomeUsd, plan.minNetIncomeUsd);
  const p = parts();

  // Only the taker box and the plan confirmation live in the dialog; the desk's M50 check is a separate control.
  assert.equal(await dialog.getByRole('checkbox').count(), 2);
  assert.equal(await dialog.getByRole('checkbox', { name: /对手价立即成交/ }).count(), 1);
  assert.equal(await p.confirm.count(), 1);
  assert.equal(await p.confirm.getAttribute('id'), null, '确认框不是 #planTaker');
  await assertPassive(dialog, p, plan);
  assert.ok(await p.submit.isDisabled());

  await p.confirm.check();
  assert.ok(await p.submit.isEnabled());
  await p.taker.check();
  assert.equal(await p.taker.isChecked(), true);
  assert.equal(await p.confirm.isChecked(), false, '切换执行方式须重新确认');
  assert.ok(await p.submit.isDisabled());
  assert.equal(await risk.isChecked(), true, '执行台的 M50 核对框不受影响');
  assert.ok(near(await p.limit.inputValue(), plan.taker.minNetIncomeUsd), '换成对手价默认限制');
  assert.ok(await dialog.locator('.plan-leg small').filter({ hasText: /^对手价 / }).count() >= 1);
  assert.equal(await dialog.locator('.plan-leg small').filter({ hasText: /^参考价 / }).count(), 0);
  await dialog.getByText('预估保证金（按被动价）').waitFor();
  const note = await p.note.innerText();
  assert.match(note, /已选对手价立即成交：以上价格与金额按当前卖一 \/ 买一估算，比被动挂单少 /);
  assert.match(note, /服务端按对手价核对上限/);

  // Switching back restores every passive figure and again drops the confirmation.
  await p.confirm.check();
  await p.taker.uncheck();
  assert.equal(await p.confirm.isChecked(), false);
  await assertPassive(dialog, p, plan);

  await p.taker.check();
  await p.confirm.check();
  assert.equal(await risk.isChecked(), true);
  const creates = fake.creates;
  await p.submit.click();
  await page.waitForURL('**/#/options/orders');
  assert.equal(writes.length, 1);
  const [body] = writes;
  assert.equal(body.planId, plan.planId);
  assert.equal(body.confirmLive, true);
  assert.equal(body.execution, 'taker');
  assert.ok(near(String(body.minNetIncomeUsd), plan.taker.minNetIncomeUsd));
  assert.equal(typeof body.requestId, 'string');
  const [task] = Object.values(engine.state().tasks);
  assert.equal(task.execution, 'taker');
  assert.ok(fake.creates > creates, '替身交易所收到 IOC');
  await page.locator('main .lock-badge', { hasText: '对手价' }).first().waitFor();
});

test('#156 勾选后关闭再开恢复被动默认，不勾提交不带 execution', async t => {
  const { page, risk, dialog, engine, writes, openPlan, parts } = await desk(t);
  await risk.check();
  const first = await openPlan();
  const p = parts();
  await p.taker.check();
  await p.confirm.check();
  assert.ok(near(await p.limit.inputValue(), first.taker.minNetIncomeUsd));
  await dialog.getByRole('button', { name: '关闭' }).click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(writes, []);

  const second = await openPlan();
  assert.notEqual(second.planId, first.planId, '重开生成新方案');
  await assertPassive(dialog, p, second);
  assert.equal(await p.confirm.isChecked(), false);
  await p.confirm.check();
  await p.submit.click();
  await page.waitForURL('**/#/options/orders');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].planId, second.planId);
  assert.equal('execution' in writes[0], false, '被动执行不带 execution 字段');
  assert.ok(near(String(writes[0].minNetIncomeUsd), second.minNetIncomeUsd));
  const [task] = Object.values(engine.state().tasks);
  assert.notEqual(task.execution, 'taker');
});

test('#156 方案没有对手价估算时不显示勾选框，提交不带 execution', async t => {
  const { page, risk, dialog, writes, openPlan, parts } = await desk(t);
  await page.route('**/api/options/plans', async route => {
    const response = await route.fetch();
    const { taker: _far, ...plan } = await response.json();
    await route.fulfill({ response, json: plan });
  });
  await risk.check();
  const plan = await openPlan();
  assert.equal(plan.taker, undefined);
  const p = parts();
  assert.equal(await p.taker.count(), 0);
  assert.equal(await dialog.getByRole('checkbox').count(), 1);
  assert.doesNotMatch(await p.note.innerText(), /已选对手价立即成交/);
  await p.confirm.check();
  await p.submit.click();
  await page.waitForURL('**/#/options/orders');
  assert.equal(writes.length, 1);
  assert.equal('execution' in writes[0], false);
});
});
