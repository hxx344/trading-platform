import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOptionsClient } from '../../src/options/client.ts';
import { createOptionsEngine } from '../../src/options/engine.ts';
import { createOptionMarket } from '../../src/options/market.ts';
import { openOptionsStore } from '../../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../../src/options/strategy.ts';
import { optionsViews } from '../../src/service/options.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath } from '../../src/trade-request.ts';
import { FakeOptions, FRIDAY, UID } from '../../test/options-fake.ts';
import { freeze, json, launchBrowser, openPage, serve, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const WRITE = tradeRequestWritePath('/api/options/tasks');

test('期权原号复核 hedge：组合页核对缺项和结清，1280/390 只查原号', async t => reviewOriginal(t, 'hedge'));
test('期权原号复核 rfq：慢登录直达询价页等待确认，1280/390 只查原号', async t => reviewOriginal(t, 'rfq'));

async function reviewOriginal(t, kind) {
  const now = () => FRIDAY;
  const fake = new FakeOptions(now);
  let engine, id;
  const site = await serve(t, async h => {
    fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    const client = createOptionsClient({ credentials: { apiKey: 'fixture', apiSecret: 'fixture' }, fetchImpl: fake.fetch.bind(fake) });
    const market = createOptionMarket(client, { now });
    const store = openOptionsStore(join(h.dir, 'options.sqlite'));
    const make = () => createOptionsEngine({ client, market, store, uid: UID, now, sleep: async () => {}, pollMs: 10, sampleMs: 10,
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: kind === 'hedge' ? 'trend_m50' : 'iron_condor', estimates: DEFAULT_ESTIMATES, orderTimeoutMs: 600 },
    });
    engine = make();
    t.after(async () => { await engine.close(); store.close(); });
    await market.refresh();
    if (kind === 'hedge') {
      fake.perpMode = 'lost';
      await engine.trendTick();
      const plan = await engine.createPlan({ operation: 'open', hedgeRatioPct: 50 });
      id = (await engine.startTask({ planId: plan.planId, confirmLive: true, requestId: 'browser_hedge' })).taskId;
      for (let i = 0; i < 200 && engine.state().tasks[id].status !== 'recovery_needed'; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(engine.state().tasks[id].status, 'recovery_needed');
      const saved = structuredClone(engine.state());
      saved.tasks[id].hedge.reconciliation.readGuard = 'reading';
      store.save(saved);
      await engine.close();
      engine = make();
      await engine.reconcileOnce();
    } else {
      id = (await engine.createRfq({ confirmLive: true, requestId: 'browser_rfq' })).rfqId;
      fake.executeOutcome = 'pending';
      await engine.executeQuote({ rfqId: id, quoteId: fake.addQuote({ quoteId: 'a' }), confirmLive: true });
    }
    return { views: { options: optionsViews(engine) } };
  });
  const before = fake.calls.length;
  const page = await openPage(t, browser, site);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/shell', async route => { await gate; return route.continue(); }, { times: 1 });
  await page.goto(site.origin + (kind === 'hedge' ? '/#/options/orders' : '/#/options/rfq'));
  const review = page.getByRole('button', { name: kind === 'hedge' ? '复核永续原单' : '复核询价成交' });
  try {
    await page.getByText('正在核实交易登录…').waitFor();
    assert.equal(await review.count(), 0);
  } finally { release(); }
  const requests = [];
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await review.waitFor();
    const rect = await review.boundingBox();
    assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
    await page.screenshot({ animations: 'disabled' });
    if (width === 390) {
      if (kind === 'hedge') fake.perpVisible = true;
      else fake.settleRfq('a');
    }
    const response = page.waitForResponse(res => res.url().endsWith('/api/options/review'));
    await review.click();
    const result = await response;
    const body = result.request().postDataJSON();
    requests.push(body.requestId);
    assert.equal(body.id, id);
    assert.equal(body.kind, kind);
    assert.equal(result.status(), 200);
    const answer = await result.json();
    assert.equal(answer.settled, width === 390);
    if (width === 1280) {
      assert.match(answer.message, /原关联号|尚未核齐/);
      await page.getByText(answer.message, { exact: true }).first().waitFor();
    }
  }
  assert.notEqual(requests[0], requests[1]);
  assert.ok(!fake.calls.slice(before).some(call => call.method === 'POST'));
  assert.equal(Object.keys(engine.state().tasks).length, 1);
  await page.reload();
  if (kind === 'hedge') {
    await page.getByText(/最近结束的组合 · 1 笔/).click();
    await visibleText(page.locator('.execution-hedge'), /已成交/);
  } else await page.getByText(/上一笔询价已成交/).first().waitFor();
  assert.equal(await review.count(), 0);
}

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
    allowance: dialog.locator('#planAllowance'),
    usdUnit: dialog.getByRole('group', { name: '让步单位' }).getByRole('button', { name: 'USD', exact: true }),
    pctUnit: dialog.getByRole('group', { name: '让步单位' }).getByRole('button', { name: '%', exact: true }),
    presets: dialog.getByRole('group', { name: '常用让步比例' }),
    floor: dialog.locator('#planFloor'),
    note: dialog.locator('#planRisk'),
    submit: dialog.getByRole('button', { name: '确认并开仓' }),
  });
  return { page, risk, open, dialog, engine, fake, writes, openPlan, parts };
}

const near = (text, value) => Math.abs(Number(text) - value) < 1e-4;
const floorTextFor = (netUsd) => {
  const floored = Math.floor(netUsd * 10_000 + 1e-6) / 10_000;
  const abs = Math.abs(floored).toLocaleString('en-US', { maximumFractionDigits: 4 });
  return floored > 0 ? `最低净收入 +${abs} USD` : floored < 0 ? `最多净支出 ${abs} USD` : '不低于 0 USD（不接受净支出）';
};

async function assertPassive(dialog, parts, plan) {
  const { taker, allowance, usdUnit, floor, note } = parts;
  assert.equal(await taker.isChecked(), false);
  assert.equal(await allowance.inputValue(), '0', '被动价默认不让步');
  assert.equal(await usdUnit.getAttribute('aria-pressed'), 'true');
  assert.match(await floor.innerText(), new RegExp(floorTextFor(plan.minNetIncomeUsd).replace(/[+.$()]/g, '\\$&')));
  assert.equal(await dialog.locator('.plan-leg small').filter({ hasText: /^对手价 / }).count(), 0);
  assert.ok(await dialog.locator('.plan-leg small').filter({ hasText: /^参考价 / }).count() >= 1);
  assert.equal(await dialog.getByText('预估保证金（按被动价）').count(), 0);
  assert.equal(await dialog.getByText('预估保证金（对手价）').count(), 0);
  assert.equal(await dialog.locator('#planTakerRefusal').count(), 0);
  assert.doesNotMatch(await note.innerText(), /已选对手价立即成交/);
}

describe('options taker', { concurrency: 2 }, () => {
test('#156 对手价勾选框默认未勾，切换改预估与底线、复位让步并清除确认，提交带 execution', async t => {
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

  await p.allowance.fill('25');
  await p.confirm.check();
  assert.ok(await p.submit.isEnabled());
  await p.taker.check();
  assert.equal(await p.taker.isChecked(), true);
  assert.equal(await p.confirm.isChecked(), false, '切换执行方式须重新确认');
  assert.equal(await p.allowance.inputValue(), '0', '切换执行方式复位让步避免叠加滑点');
  assert.equal(await p.usdUnit.getAttribute('aria-pressed'), 'true');
  assert.ok(await p.submit.isDisabled());
  assert.equal(await risk.isChecked(), true, '执行台的 M50 核对框不受影响');
  assert.match(await p.floor.innerText(), new RegExp(floorTextFor(plan.taker.minNetIncomeUsd).replace(/[+.$()]/g, '\\$&')), '换成对手价默认底线');
  assert.ok(await dialog.locator('.plan-leg small').filter({ hasText: /^对手价 / }).count() >= 1);
  assert.equal(await dialog.locator('.plan-leg small').filter({ hasText: /^参考价 / }).count(), 0);
  assert.equal(await dialog.getByText('预估保证金（按被动价）').count(), 0, '新方案不再展示按被动价退让文案');
  await dialog.getByText('预估保证金（对手价）').waitFor();
  await dialog.getByText('最大亏损（对手价）').waitFor();
  const amountsText = await dialog.locator('.plan-amounts').innerText();
  const fmtMoney = (v) => `$${Math.round(v * 100) / 100 === Math.trunc(v) ? Math.trunc(v).toLocaleString('en-US') : Number(v.toFixed(2)).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
  assert.ok(amountsText.includes(fmtMoney(plan.taker.estimatedMarginUsd)), `应展示对手价保证金 ${plan.taker.estimatedMarginUsd}：${amountsText}`);
  assert.ok(amountsText.includes(fmtMoney(plan.taker.maxLossUsd)), `应展示对手价最大亏损 ${plan.taker.maxLossUsd}：${amountsText}`);
  const note = await p.note.innerText();
  assert.match(note, /已选对手价立即成交：以上价格、金额、保证金与最大亏损均按当前卖一 \/ 买一估算/);
  assert.match(note, /最终提交时服务端仍按实时对手价核对上限/);
  assert.match(note, /比被动挂单少收 /);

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
  assert.match(await p.floor.innerText(), new RegExp(floorTextFor(first.taker.minNetIncomeUsd).replace(/[+.$()]/g, '\\$&')));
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

test('允许让步：开仓 USD / % 切换复位、快捷档位、负数拦截与重置确认', async t => {
  const { page, risk, dialog, writes, openPlan, parts } = await desk(t);
  await risk.check();
  const plan = await openPlan();
  const p = parts();

  // Check confirmation FIRST, then verify editing #planAllowance clears confirmation.
  await p.confirm.check();
  assert.ok(await p.submit.isEnabled());
  await p.allowance.fill('20');
  assert.equal(await p.confirm.isChecked(), false, '修改让步金额须清空确认勾选');
  assert.ok(await p.submit.isDisabled());
  assert.match(await p.floor.innerText(), new RegExp(floorTextFor(plan.minNetIncomeUsd - 20).replace(/[+.$()]/g, '\\$&')));
  await p.confirm.check();
  assert.ok(await p.submit.isEnabled());

  // Switching USD -> % resets allowance to 0 and clears confirmation so $20 never turns into 20%.
  await p.pctUnit.click();
  assert.equal(await p.pctUnit.getAttribute('aria-pressed'), 'true');
  assert.equal(await p.allowance.inputValue(), '0');
  assert.equal(await p.confirm.isChecked(), false);
  // Check confirmation, then verify clicking a % preset button also clears confirmation.
  await p.confirm.check();
  await p.presets.getByRole('button', { name: '5%', exact: true }).click();
  assert.equal(await p.allowance.inputValue(), '5');
  assert.equal(await p.confirm.isChecked(), false, '点击快捷档位须清空确认勾选');
  const expectedPctFloor = plan.minNetIncomeUsd - Math.abs(plan.minNetIncomeUsd) * 0.05;
  assert.match(await p.floor.innerText(), new RegExp(floorTextFor(expectedPctFloor).replace(/[+.$()]/g, '\\$&')));

  // >100% input blocks submission even if confirmation checkbox is ticked.
  await p.allowance.fill('101');
  await visibleText(p.floor, /不能超过 100%/);
  await p.confirm.check();
  assert.ok(await p.submit.isDisabled(), '超过 100% 须禁用提交');

  // Negative input blocks submission even if confirmation checkbox is ticked.
  await p.allowance.fill('-5');
  await visibleText(p.floor, /允许让步不能为负数/);
  assert.equal(await p.confirm.isChecked(), false);
  await p.confirm.check();
  assert.ok(await p.submit.isDisabled(), '非法让步须禁用提交');

  // Switch back to USD, enter valid allowance, and verify exact wire value.
  await p.usdUnit.click();
  assert.equal(await p.allowance.inputValue(), '0');
  assert.equal(await p.confirm.isChecked(), false);
  await p.allowance.fill('15');
  await p.confirm.check();
  await p.submit.click();
  await page.waitForURL('**/#/options/orders');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].minNetIncomeUsd, Math.floor((plan.minNetIncomeUsd - 15) * 10_000 + 1e-6) / 10_000);
});

test('允许让步：平仓净收入组合支持正数让步与跨零翻号，pending 待核态锁定输入与单位切换，且 1280 / 390 无溢出无 CSP 违例', async t => {
  const { page, risk, engine, writes, openPlan, parts } = await desk(t);
  const cspViolations = [];
  page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });
  await page.evaluate(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => { window.__cspViolations.push(event.violatedDirective); });
  });

  // First open one real tracked position on the fake engine so the real close button (prepare('close')) is enabled.
  await risk.check();
  await openPlan();
  const openParts = parts();
  await openParts.confirm.check();
  await openParts.submit.click();
  await page.waitForURL('**/#/options/orders');
  for (let i = 0; i < 60; i += 1) {
    const st = engine.state();
    if (!Object.values(st.tasks).some(item => ['accepted', 'running', 'stopping', 'recovering', 'recovery_needed'].includes(item.status))
      && Object.keys(st.trackedGroups ?? {}).length > 0) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  writes.length = 0;

  // Return a credit-close plan matching the real close scenario (+23.32 USD net income after $1.68 fee), then a zero-net plan.
  const planNow = Date.parse('2026-11-13T08:14:59Z');
  let closePlanIndex = 0;
  const closePlanId = 'b'.repeat(32);
  await page.route('**/api/options/plans', async route => {
    const body = route.request().postDataJSON();
    if (body?.operation !== 'close') return route.continue();
    closePlanIndex += 1;
    if (closePlanIndex === 1) {
      await json(route, {
        planId: closePlanId, operation: 'close', mode: 'ai_custom', closeGroupId: 'c5a21acc030b4d14',
        createdAt: planNow, expiresAt: planNow + 30_000,
        legs: [
          { symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08', expiry: Date.UTC(2026, 11, 25, 8), strike: 42_000, optionType: 'Put', referencePrice: 290 },
          { symbol: 'BTC-25DEC26-46000-P-USDT', side: 'Sell', qty: '0.04', expiry: Date.UTC(2026, 11, 25, 8), strike: 46_000, optionType: 'Put', referencePrice: 1205 },
        ],
        estimatedGrossUsd: 25, estimatedFeeUsd: 1.68, estimatedNetUsd: 23.32, estimatedMarginUsd: 0,
        unboundedLoss: false, minNetIncomeUsd: null, maxNetCostUsd: -23.32,
      });
      return;
    }
    await json(route, {
      planId: 'c'.repeat(32), operation: 'close', mode: 'ai_custom', closeGroupId: 'c5a21acc030b4d14',
      createdAt: planNow, expiresAt: planNow + 30_000,
      legs: [{ symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08', expiry: Date.UTC(2026, 11, 25, 8), strike: 42_000, optionType: 'Put', referencePrice: 290 }],
      estimatedGrossUsd: 1.68, estimatedFeeUsd: 1.68, estimatedNetUsd: 0, estimatedMarginUsd: 0,
      unboundedLoss: false, minNetIncomeUsd: null, maxNetCostUsd: 0,
    });
  });

  // First close submission loses response -> pending state; retry resolves accepted on same requestId.
  let accepted = false;
  await page.unroute('**' + WRITE);
  await page.route('**' + WRITE, async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    await route.abort('failed');
  });
  await page.route('**' + TRADE_REQUEST_STATUS_PATH + '?*', route => {
    const q = Object.fromEntries(new URL(route.request().url()).searchParams);
    return json(route, {
      ...q, version: 1, state: accepted ? 'accepted' : 'unknown',
      ...(accepted ? { receipt: { acceptedAt: null, reference: { kind: 'task', id: 'close-task-0001' } }, result: { state: 'unavailable' } } : {}),
    });
  });

  await page.goto(page.url().replace(/#.*$/, '#/options'));
  const closeButton = page.locator('button.close-button').first();
  await closeButton.waitFor();
  await closeButton.click();
  const closeDialog = page.getByRole('dialog', { name: '核对平仓方案' });
  await closeDialog.waitFor();
  const allowance = closeDialog.locator('#planAllowance');
  const floor = closeDialog.locator('#planFloor');
  const usdUnit = closeDialog.getByRole('group', { name: '让步单位' }).getByRole('button', { name: 'USD', exact: true });
  const pctUnit = closeDialog.getByRole('group', { name: '让步单位' }).getByRole('button', { name: '%', exact: true });
  const confirm = closeDialog.getByRole('checkbox', { name: /我确认/ });
  const submit = closeDialog.getByRole('button', { name: '确认并平仓' });

  // No negative default, no confusing "净支出为负数表示" copy.
  assert.equal(await allowance.inputValue(), '0');
  await visibleText(floor, /最低净收入 \+23\.32 USD/);
  assert.doesNotMatch(await closeDialog.innerText(), /净支出为负数表示/);

  // 5 USD allowance -> min net income +18.32 USD; 30 USD allowance -> crosses to max net cost 6.68 USD.
  await allowance.fill('5');
  await visibleText(floor, /最低净收入 \+18\.32 USD/);
  await allowance.fill('30');
  await visibleText(floor, /最多净支出 6\.68 USD/);

  // Switch to % and pick 10% -> allowance 2.332 USD -> min net income +20.988 USD (maxNetCostUsd = -20.988).
  await pctUnit.click();
  await closeDialog.getByRole('group', { name: '常用让步比例' }).getByRole('button', { name: '10%', exact: true }).click();
  await visibleText(floor, /最低净收入 \+20\.988 USD/);
  await visibleText(floor, /23\.32 USD × 10% = 让步 2\.332 USD/);

  // Check 1280px and 390px viewports have zero horizontal overflow, and 390px #planAllowance keeps 16px font-size.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await closeDialog.evaluate(el => {
      const input = el.querySelector('#planAllowance');
      return {
        dialogOverflow: el.scrollWidth - el.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        inputFontSize: input ? getComputedStyle(input).fontSize : '',
      };
    });
    assert.ok(metrics.dialogOverflow <= 1, `${width}px 下弹窗不应横向溢出：${metrics.dialogOverflow}`);
    assert.ok(metrics.pageOverflow <= 1, `${width}px 下页面不应横向溢出：${metrics.pageOverflow}`);
    if (width === 390) assert.equal(metrics.inputFontSize, '16px', '390px 移动端输入框字号须为 16px 防自动缩放');
  }
  await page.setViewportSize({ width: 1280, height: 844 });

  // Submit -> network abort -> enters pending state -> input, unit buttons and presets must be locked.
  await confirm.check();
  await submit.click();
  await visibleText(closeDialog.locator('#planError'), /原请求|请求编号|结果未知/);
  assert.equal(await allowance.getAttribute('readonly'), '', 'pending 态锁定让步输入框');
  assert.equal(await usdUnit.isDisabled(), true, 'pending 态锁定 USD 单位切换');
  assert.equal(await pctUnit.isDisabled(), true, 'pending 态锁定 % 单位切换');
  assert.equal(await closeDialog.getByRole('group', { name: '常用让步比例' }).getByRole('button', { name: '5%', exact: true }).isDisabled(), true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].maxNetCostUsd, -20.988);
  assert.equal('minNetIncomeUsd' in writes[0], false);

  // Retry succeeds via trade-request status recovery without changing requestId or payload.
  accepted = true;
  await submit.click();
  await page.waitForURL('**/#/options/orders');
  assert.equal(writes.length, 1, '待核态重试只查状态，不重发不同参数');

  // Reopen desk and test zero-net plan disables % unit cleanly.
  await page.goto(page.url().replace(/#.*$/, '#/options'));
  await closeButton.waitFor();
  await closeButton.click();
  await closeDialog.waitFor();
  assert.equal(await pctUnit.isDisabled(), true, '预估净额为 0 时禁用 % 单位');
  await visibleText(closeDialog, /预估净额为 0，仅支持按 USD 填写允许让步/);
  await visibleText(floor, /不低于 0 USD（不接受净支出）/);

  const runtimeViolations = await page.evaluate(() => window.__cspViolations ?? []);
  assert.deepEqual([...cspViolations, ...runtimeViolations], [], '零 CSP 违例');
});

test('平仓对手价立即成交与跟价超时展示：弹窗勾选切换底线与平仓文案、pending 锁定、执行页展示超时已撤单与平仓 IOC', async t => {
  const { page, risk, engine, fake, writes, openPlan, parts } = await desk(t);
  const cspViolations = [];
  page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });
  await page.evaluate(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => { window.__cspViolations.push(event.violatedDirective); });
  });

  // Open a real tracked position first so the close button is enabled.
  await risk.check();
  await openPlan();
  const openParts = parts();
  await openParts.confirm.check();
  await openParts.submit.click();
  await page.waitForURL('**/#/options/orders');
  for (let i = 0; i < 60; i += 1) {
    const st = engine.state();
    if (!Object.values(st.tasks).some(item => ['accepted', 'running', 'stopping', 'recovering', 'recovery_needed'].includes(item.status))
      && Object.keys(st.trackedGroups ?? {}).length > 0) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  writes.length = 0;

  // 1) Serve a credit-close plan carrying a far-side taker estimate (including one thin leg) to verify dialog behavior.
  const planNow = Date.parse('2026-11-13T08:15:59Z');
  const closePlan = {
    planId: 'd'.repeat(32), operation: 'close', mode: 'ai_custom', closeGroupId: 'c5a21acc030b4d14',
    createdAt: planNow, expiresAt: planNow + 30_000,
    legs: [
      { symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08', expiry: Date.UTC(2026, 11, 25, 8), strike: 42_000, optionType: 'Put', referencePrice: 285 },
      { symbol: 'BTC-25DEC26-46000-P-USDT', side: 'Sell', qty: '0.04', expiry: Date.UTC(2026, 11, 25, 8), strike: 46_000, optionType: 'Put', referencePrice: 1145 },
    ],
    estimatedGrossUsd: 23, estimatedFeeUsd: 1.68, estimatedNetUsd: 21.32, estimatedMarginUsd: 0,
    unboundedLoss: false, minNetIncomeUsd: null, maxNetCostUsd: -21.32,
    taker: {
      prices: { 'BTC-25DEC26-42000-P-USDT': 290, 'BTC-25DEC26-46000-P-USDT': 1140 },
      estimatedGrossUsd: 22.4, estimatedFeeUsd: 1.68, estimatedNetUsd: 20.72,
      minNetIncomeUsd: null, maxNetCostUsd: -20.72, thin: ['BTC-25DEC26-42000-P-USDT'],
    },
  };
  await page.route('**/api/options/plans', async route => {
    if (route.request().postDataJSON()?.operation !== 'close') return route.continue();
    await json(route, closePlan);
  });

  let accepted = false;
  await page.unroute('**' + WRITE);
  await page.route('**' + WRITE, async route => {
    writes.push(route.request().postDataJSON());
    await route.abort('failed');
  });
  await page.route('**' + TRADE_REQUEST_STATUS_PATH + '?*', route => {
    const q = Object.fromEntries(new URL(route.request().url()).searchParams);
    return json(route, {
      ...q, version: 1, state: accepted ? 'accepted' : 'unknown',
      ...(accepted ? { receipt: { acceptedAt: null, reference: { kind: 'task', id: 'close-taker-0001' } }, result: { state: 'unavailable' } } : {}),
    });
  });

  await page.goto(page.url().replace(/#.*$/, '#/options'));
  const closeButton = page.locator('button.close-button').first();
  await closeButton.waitFor();
  await closeButton.click();
  const closeDialog = page.getByRole('dialog', { name: '核对平仓方案' });
  await closeDialog.waitFor();

  const takerBox = closeDialog.locator('#planTaker');
  const allowance = closeDialog.locator('#planAllowance');
  const floor = closeDialog.locator('#planFloor');
  const note = closeDialog.locator('#planRisk');
  const confirm = closeDialog.getByRole('checkbox', { name: /我确认/ });
  const submit = closeDialog.getByRole('button', { name: '确认并平仓' });

  assert.equal(await takerBox.count(), 1, '平仓弹窗应展示对手价立即成交复选框');
  assert.equal(await takerBox.isChecked(), false, '默认不勾选对手价');
  assert.equal(await closeDialog.getByText('预估保证金').count(), 0, '平仓弹窗不展示预估保证金行');
  await visibleText(floor, /最低净收入 \+21\.32 USD/);

  // Enter allowance & tick confirm, then enable taker -> resets allowance to 0, clears confirm, switches to taker figures & close caveat.
  await allowance.fill('3');
  await confirm.check();
  await takerBox.check();
  assert.equal(await allowance.inputValue(), '0', '勾选平仓对手价复位让步为 0');
  assert.equal(await confirm.isChecked(), false, '勾选平仓对手价清空确认勾选');
  await visibleText(floor, /最低净收入 \+20\.72 USD/);
  assert.equal(await closeDialog.locator('.plan-leg small').filter({ hasText: /^对手价 / }).count(), 2);
  const noteText = await note.innerText();
  assert.match(noteText, /比被动挂单少收 \$0\.6/);
  assert.match(noteText, /reduceOnly/);
  assert.match(noteText, /第一档数量不足平仓数量：BTC-25DEC26-42000-P-USDT/);
  assert.doesNotMatch(noteText, /保证金与最大亏损仍是被动价口径/);

  // 1280px & 390px viewport hygiene on close taker dialog.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await closeDialog.evaluate(el => {
      const input = el.querySelector('#planAllowance');
      return {
        dialogOverflow: el.scrollWidth - el.clientWidth,
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        inputFontSize: input ? getComputedStyle(input).fontSize : '',
      };
    });
    assert.ok(metrics.dialogOverflow <= 1, `${width}px 平仓对手价弹窗不应横向溢出：${metrics.dialogOverflow}`);
    assert.ok(metrics.pageOverflow <= 1, `${width}px 页面不应横向溢出：${metrics.pageOverflow}`);
    if (width === 390) assert.equal(metrics.inputFontSize, '16px');
  }
  await page.setViewportSize({ width: 1280, height: 844 });

  // Submit with 1 USD allowance -> pending locks #planTaker & #planAllowance, payload has execution='taker' & maxNetCostUsd=-19.72.
  await allowance.fill('1');
  await confirm.check();
  await submit.click();
  await visibleText(closeDialog.locator('#planError'), /原请求|请求编号|结果未知/);
  assert.equal(await takerBox.isDisabled(), true, 'pending 态锁定平仓对手价勾选框');
  assert.equal(await allowance.getAttribute('readonly'), '', 'pending 态锁定让步输入框');
  assert.equal(writes.length, 1);
  assert.deepEqual(
    { execution: writes[0].execution, maxNetCostUsd: writes[0].maxNetCostUsd, hasMin: 'minNetIncomeUsd' in writes[0] },
    { execution: 'taker', maxNetCostUsd: -19.72, hasMin: false },
  );

  // 2) Verify orders tab renders both a passive timeout-cancelled close task and a completed taker close task clearly.
  await page.route('**/api/options/state', async route => {
    const response = await route.fetch();
    const state = await response.json();
    state.tasks = [
      {
        id: 'close-timeout-01', type: 'close', status: 'failed', planId: 'p1', requestId: 'r1',
        acceptedAt: planNow - 281_000, startedAt: planNow - 281_000, finishedAt: planNow,
        stopRequested: false, stopRequestedAt: null, mode: 'ai_custom',
        legs: {
          'BTC-25DEC26-42000-P-USDT': { symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08', expiry: Date.UTC(2026, 11, 25, 8), strike: 42_000, optionType: 'Put', referencePrice: 285, chainPrice: 285 },
          'BTC-25DEC26-46000-P-USDT': { symbol: 'BTC-25DEC26-46000-P-USDT', side: 'Sell', qty: '0.04', expiry: Date.UTC(2026, 11, 25, 8), strike: 46_000, optionType: 'Put', referencePrice: 1145, chainPrice: 1145 },
        },
        links: ['tpo-close-timeout-0', 'tpo-close-timeout-1'],
        minNetIncomeUsd: null, maxNetCostUsd: -20.2497, netBlocked: false, riskBlocked: false,
        openingGroup: 'c5a21acc030b4d14', strategyStatus: null, closedAt: null, closeReason: null,
        error: 'BTC-25DEC26-42000-P-USDT 挂买一跟价超时（280 秒）未成交，已撤单；买入腿未全部成交，卖出腿未下单（避免留下无保护的卖出）',
        amounts: { gross: 0, fee: 0, net: 0, currency: null },
      },
      {
        id: 'close-taker-done', type: 'close', status: 'completed', planId: 'p2', requestId: 'r2',
        acceptedAt: planNow + 1_000, startedAt: planNow + 1_000, finishedAt: planNow + 2_000,
        stopRequested: false, stopRequestedAt: null, mode: 'ai_custom', execution: 'taker',
        legs: {
          'BTC-25DEC26-42000-P-USDT': { symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08', expiry: Date.UTC(2026, 11, 25, 8), strike: 42_000, optionType: 'Put', referencePrice: 285, chainPrice: 285 },
        },
        links: ['tpo-close-taker-0'],
        minNetIncomeUsd: null, maxNetCostUsd: 24, netBlocked: false, riskBlocked: false,
        openingGroup: 'c5a21acc030b4d14', strategyStatus: null, closedAt: null, closeReason: null,
        error: null, amounts: { gross: -23.2, fee: 1.12, net: -24.32, currency: 'USDT' },
      },
    ];
    state.orders = [
      {
        link: 'tpo-close-timeout-0', taskId: 'close-timeout-01', symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08',
        reduceOnly: true, status: 'timeout_cancelled', terminal: true, filledQty: '0', orderId: 'o-timeout',
        createdAt: planNow - 281_000, updatedAt: planNow - 1_000, price: '285',
        message: 'BTC-25DEC26-42000-P-USDT 挂买一跟价超时（280 秒）未成交，已撤单',
      },
      {
        link: 'tpo-close-taker-0', taskId: 'close-taker-done', symbol: 'BTC-25DEC26-42000-P-USDT', side: 'Buy', qty: '0.08',
        reduceOnly: true, status: 'filled', terminal: true, filledQty: '0.08', orderId: 'o-taker',
        createdAt: planNow + 1_000, updatedAt: planNow + 2_000, price: '290', kind: 'ioc',
      },
    ];
    await route.fulfill({ response, json: state });
  });

  accepted = true;
  await submit.click();
  await page.waitForURL('**/#/options/orders');
  const history = page.locator('details.execution-history');
  const historySummary = history.locator('> summary');
  await visibleText(historySummary, /最近结束的组合 · 2 笔/);
  await historySummary.click();
  const timeoutCard = history.locator('.execution-card').first();
  const takerCard = history.locator('.execution-card').nth(1);
  await visibleText(timeoutCard, /BTC-25DEC26-42000-P-USDT 挂买一跟价超时（280 秒）未成交，已撤单/);
  await timeoutCard.locator('.execution-leg details > summary').first().click();
  const timeoutPhase = timeoutCard.locator('.order-phase', { hasText: '超时已撤单' });
  await visibleText(timeoutPhase, /超时已撤单/);
  assert.equal(await timeoutPhase.getAttribute('data-tone'), 'warning');
  await visibleText(takerCard.locator('.lock-badge', { hasText: '对手价' }), /对手价/);
  await takerCard.locator('.execution-leg details > summary').click();
  await visibleText(takerCard.locator('.order-operation'), /平仓\s*IOC/);

  const runtimeViolations = await page.evaluate(() => window.__cspViolations ?? []);
  assert.deepEqual([...cspViolations, ...runtimeViolations], [], '零 CSP 违例');
  void fake;
});

test('#160 对手价风险预估弹窗：超限内联标红、无界亏损标识、永续独立口径说明及 1280/390 无溢出无 CSP 违例', async t => {
  const { page, risk, dialog, openPlan, parts } = await desk(t);
  const cspViolations = [];
  page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });
  await page.evaluate(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', event => { window.__cspViolations.push(event.violatedDirective); });
  });

  // Inject two opening plan fixtures: (1) M50 with perp hedge + taker riskRefusal, (2) short_strangle unboundedLoss.
  let planCall = 0;
  await page.route('**/api/options/plans', async route => {
    const response = await route.fetch();
    const basePlan = await response.json();
    planCall += 1;
    if (planCall === 1) {
      await route.fulfill({
        response,
        json: {
          ...basePlan,
          planId: '1'.repeat(32),
          estimatedMarginUsd: 1_950,
          maxLossUsd: 97_000,
          unboundedLoss: false,
          hedge: {
            ratioPct: 50, symbol: 'BTCUSDT', side: 'Sell', targetQty: '0.5', heldQty: '0', orderQty: '0.5',
            referencePrice: '99900', notionalUsd: 49_950, note: null,
          },
          taker: {
            ...basePlan.taker,
            estimatedMarginUsd: 2_120.5,
            maxLossUsd: 97_020,
            unboundedLoss: false,
            riskRefusal: '执行价使卖腿保证金 2120.50 超过预算 2000',
          },
        },
      });
      return;
    }
    await route.fulfill({
      response,
      json: {
        ...basePlan,
        planId: '2'.repeat(32),
        mode: 'short_strangle',
        estimatedGrossUsd: -180,
        estimatedFeeUsd: 10,
        estimatedNetUsd: -190,
        minNetIncomeUsd: -190,
        estimatedMarginUsd: 3_400,
        maxLossUsd: null,
        unboundedLoss: true,
        taker: {
          ...basePlan.taker,
          estimatedGrossUsd: -210,
          estimatedFeeUsd: 10,
          estimatedNetUsd: -220,
          minNetIncomeUsd: -220,
          estimatedMarginUsd: 3_620,
          maxLossUsd: null,
          unboundedLoss: true,
          riskRefusal: null,
        },
      },
    });
  });

  await risk.check();
  await openPlan();
  const p = parts();
  // Passive view: passive margin/loss shown, no refusal banner, M50 perp disclaimer present.
  await visibleText(dialog.locator('.plan-amounts'), /\$1,950/);
  await visibleText(dialog.locator('.plan-amounts'), /\$97,000/);
  assert.equal(await dialog.locator('#planTakerRefusal').count(), 0);
  await visibleText(p.note, /以上期权保证金与最大亏损估算不含同时下的 BTC 永续/);

  // Enable taker -> switches to taker figures & displays inline red riskRefusal alert.
  await p.taker.check();
  await visibleText(dialog.locator('.plan-amounts'), /预估保证金（对手价）/);
  await visibleText(dialog.locator('.plan-amounts'), /\$2,120\.5/);
  await visibleText(dialog.locator('.plan-amounts'), /\$97,020/);
  const refusalBox = dialog.locator('#planTakerRefusal');
  await refusalBox.waitFor();
  assert.equal(await refusalBox.getAttribute('role'), 'alert');
  await visibleText(refusalBox, /执行价使卖腿保证金 2120\.50 超过预算 2000/);

  // 1280px & 390px viewport checks with refusal alert visible.
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await dialog.evaluate(el => ({
      dialogOverflow: el.scrollWidth - el.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.ok(metrics.dialogOverflow <= 1, `${width}px 对手价超限弹窗不应横向溢出：${metrics.dialogOverflow}`);
    assert.ok(metrics.pageOverflow <= 1, `${width}px 页面不应横向溢出：${metrics.pageOverflow}`);
  }
  await page.setViewportSize({ width: 1280, height: 844 });

  // Uncheck taker -> refusal alert clears immediately and passive figures return.
  await p.taker.uncheck();
  assert.equal(await dialog.locator('#planTakerRefusal').count(), 0);
  await visibleText(dialog.locator('.plan-amounts'), /\$1,950/);

  // Close and open second plan (short_strangle unbounded): taker resets to unchecked, unbounded shows 无上限 cleanly.
  await p.taker.check();
  await refusalBox.waitFor();
  await dialog.getByRole('button', { name: '关闭' }).click();
  await dialog.waitFor({ state: 'hidden' });

  await openPlan();
  assert.equal(await p.taker.isChecked(), false, '新计划默认回到被动价且不残留上一计划的拒因');
  assert.equal(await dialog.locator('#planTakerRefusal').count(), 0);
  await visibleText(dialog.locator('.plan-amounts'), /无上限/);
  await visibleText(dialog.locator('.plan-amounts'), /\$3,400/);
  await p.taker.check();
  await visibleText(dialog.locator('.plan-amounts'), /\$3,620/);
  await visibleText(dialog.locator('.plan-amounts'), /无上限/);
  await visibleText(p.note, /比被动挂单多支出 \$30/);
  assert.equal(await dialog.locator('#planTakerRefusal').count(), 0);

  const runtimeViolations = await page.evaluate(() => window.__cspViolations ?? []);
  assert.deepEqual([...cspViolations, ...runtimeViolations], [], '零 CSP 违例');
});
});
