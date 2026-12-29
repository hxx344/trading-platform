import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createNativeSpreadDetails } from '../../src/native-spread/details.ts';
import { bindAccounts, SESSION } from '../../test/harness.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

test('原生规则在桌面和手机暂停、预览改参、确认保存和继续，待核不放行', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    const plan = await h.ex.nativePreview({
      symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0', slippageBps: 10,
      firstLegMaker: true, makerLeadSide: 'long',
      automation: { timed: { totalQuantity: '0.009', maxQuantity: '0.004', spreadPercent: '1', maxLegUsdt: '1500', intervalSec: 10 } },
    }, SESSION);
    h.ex.startNative({ previewId: plan.id, requestId: randomUUID(), confirmLive: true }, SESSION);
    await h.ex.refreshNativePortfolio();
    const offline = async () => { throw new Error('模拟场所无额外公开行情'); };
    return { views: { nativeSpread: { funding: async () => ({ pairs: [] }), details: createNativeSpreadDetails({
      connectors: [h.binance, h.bybit], accounts: () => h.ex.accounts(), now: () => h.clock.now,
      fetchImpl: offline, variationalFetch: offline, variationalSession: { tradingCredentials: () => null },
    }) } } };
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  const rules = page.locator('#native-rules');
  const button = name => rules.getByRole('button', { name, exact: true });
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const current = () => h.ex.nativeState().rules[0];
  await page.goto(site.origin + '/#/native-spread/BTCUSDT/binance/bybit');
  await button('暂停全部开仓（1）').click();
  await confirm('确认暂停');
  await rules.getByText('开仓已暂停', { exact: true }).waitFor();
  assert.equal(current().paused, 'open');
  await button('暂停规则').click();
  await confirm('确认暂停');
  await button('编辑参数').click();
  const form = rules.getByRole('form', { name: '编辑规则参数' });
  await form.getByLabel('每批数量上限').fill('0.002');
  await form.getByLabel('最短间隔').fill('30');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await form.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await rules.locator('[style]').count(), 0);
    if (process.env.TP_NATIVE_SCREENSHOTS) await page.screenshot({
      path: join(process.env.TP_NATIVE_SCREENSHOTS, size.width + '-rule-edit.png'), caret: 'initial',
    });
  }
  await button('预览修改').click();
  await page.getByRole('dialog').getByText(/0.004 → 0.002/).waitFor();
  assert.equal(current().ticket.automation.timed.maxQuantity, '0.004');
  await confirm('确认保存');
  await button('继续规则').waitFor();
  assert.equal(current().paused, 'all');
  assert.equal(current().ticket.automation.timed.maxQuantity, '0.002');
  await button('继续规则').click();
  await confirm('确认继续');
  await button('暂停全部开仓（1）').waitFor();
  assert.equal(current().paused, undefined);
  assert.equal(current().ticket.automation.timed.intervalSec, 30);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  h.advance(1_000);
  h.binance.setBook('BTCUSDT', { bid: '99999', ask: '100000' });
  h.bybit.setBook('BTCUSDT', { bid: '101000', ask: '101001' });
  await h.ex.tickNative();
  assert.equal(current().phase, 'working');
  await page.reload();
  await button('暂停规则').click();
  await confirm('确认暂停');
  const jobs = page.locator('#native-jobs');
  await jobs.getByText('首腿已停发，继续核单与对冲').waitFor();
  assert.match(await jobs.innerText(), /Post-Only 只挂单/);
  assert.equal(await button('继续规则').count(), 0);
  await h.ex.tickJobs();
  await h.ex.tickNative();
  assert.equal(h.binance.arrived.place, 0);
  await page.reload();
  await jobs.getByText(/已结束的任务（最近 1 个）/).click();
  await jobs.getByText('本批未成交', { exact: true }).waitFor();
  assert.doesNotMatch(await jobs.innerText(), /等待下一次机会|首腿已停发，继续核单与对冲|恢复中/);
  await button('继续规则').click();
  await confirm('确认继续');
  await jobs.getByText('等待下一次机会', { exact: true }).waitFor();
  h.store.db.exec("UPDATE native_spread_rules SET json=json_remove(json,'$.maintenance')");
  await page.reload();
  await rules.getByText('需人工核对', { exact: true }).waitFor();
  assert.equal(await button('继续规则').count(), 0);
  assert.equal(await button('暂停规则').count(), 0);
});
