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
import { EXPIRY, FakeOptions, FRIDAY, UID, symbolOf } from '../../test/options-fake.ts';
const NEXT_EXPIRY = EXPIRY + 7 * 86_400_000;
import { freeze, json, launchBrowser, mobile, openPage, serve, viewport, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const WRITE = tradeRequestWritePath('/api/options/tasks');
const PUT_98 = symbolOf(98_000, 'P', '15NOV26');
const PUT_96 = symbolOf(96_000, 'P', '15NOV26');
const CALL_102_FAR = symbolOf(102_000, 'C', '22NOV26');

async function until(check, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待任务超时');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

async function setupDeskSite(t) {
  let at = FRIDAY;
  const now = () => at;
  let engine, fake, market;
  const site = await serve(t, async h => {
    fake = new FakeOptions(now);
    fake.permissions.ContractTrade = ['Order', 'Position'];
    const client = createOptionsClient({ credentials: { apiKey: 'fixture', apiSecret: 'fixture' }, fetchImpl: fake.fetch.bind(fake) });
    market = createOptionMarket(client, { now });
    const store = openOptionsStore(join(h.dir, 'options.sqlite'));
    engine = createOptionsEngine({
      client, market, store, uid: UID, now, log() {}, notify() {},
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20, sampleMs: 40,
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: 'iron_condor', estimates: DEFAULT_ESTIMATES, orderTimeoutMs: 600 },
    });
    t.after(async () => { await engine.close(); store.close(); });
    await market.refresh();
    return {
      views: {
        options: {
          ...optionsViews(engine),
          start: () => assert.fail('browser tests must intercept task writes'),
        },
      },
    };
  });
  return { site, at, getEngine: () => engine, getFake: () => fake };
}

describe('options manual_custom UI', { concurrency: 2 }, () => {
  test('跨期组合在同到期日切换 Put 到 Call，链请求迟到、失败或重试都不会提交旧合约', async t => {
    const { site, at } = await setupDeskSite(t);
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    await page.goto(site.origin + '/#/options');
    await page.locator('#optionsStrategy').selectOption('manual_custom');
    await visibleText(page.locator('.chain-table'), /98,000/);
    const held = Promise.withResolvers();
    const expiryPattern = `**/api/options/market?expiry=${NEXT_EXPIRY}`;
    await page.route(expiryPattern, async route => {
      await held.promise;
      await json(route, { message: '远月暂不可用' }, 502);
    });
    const farPut = symbolOf(102_000, 'P', '22NOV26');
    const plans = [], previews = [];
    page.on('request', req => {
      if (req.url().endsWith('/api/options/plans')) plans.push(req.postDataJSON());
      if (req.url().endsWith('/api/options/custom-preview')) previews.push(req.postDataJSON());
    });
    await page.locator('#customStrategyJson').fill(JSON.stringify({ legs: [
      { symbol: PUT_98, side: 'Buy', qty: '0.1' }, { symbol: farPut, side: 'Buy', qty: '0.1' },
    ] }));
    await page.locator('#customJsonImportBtn').click();
    await page.locator('.custom-cross-note').waitFor();
    const risk = page.locator('.execution .confirm input[type="checkbox"]');
    const open = page.getByRole('button', { name: '实盘开仓自定义组合' });
    await risk.check();
    assert.equal(await open.isEnabled(), true);
    const before = previews.length;
    await page.getByLabel('第 2 条腿类型').selectOption('Call');
    assert.equal(await risk.isChecked(), false);
    await risk.check();
    assert.equal(await open.isDisabled(), true);
    held.resolve();
    await visibleText(page.locator('.strategy-panel'), /期权链加载失败：远月暂不可用/);
    assert.equal(await open.isDisabled(), true);
    assert.equal(previews.length, before);
    assert.deepEqual(plans, []);
    await page.unroute(expiryPattern);
    await page.getByRole('button', { name: '立即刷新' }).click();
    await page.locator('.custom-cross-note').waitFor();
    assert.equal(await risk.isChecked(), false);
    await risk.check();
    await open.click();
    await until(() => plans.length === 1);
    assert.equal(plans[0].legs[1].symbol, CALL_102_FAR);
    assert.ok(previews.length > before && previews.slice(before).every(p => p.legs[1].symbol === CALL_102_FAR));
  });

  test('桌面 1280px：JSON 导入校验、跨期/单期预览切换、同步永续实盘开仓及多组并发与按组平仓', async t => {
    const { site, at, getEngine } = await setupDeskSite(t);
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());

    const writes = [];
    await page.route('**' + WRITE, async route => {
      const body = route.request().postDataJSON();
      writes.push(body);
      await json(route, await getEngine().startTask(body));
    });

    await page.goto(site.origin + '/#/options');
    await page.locator('#optionsStrategy').waitFor();
    await page.locator('#optionsStrategy').selectOption('manual_custom');
    await page.locator('#customStrategyJson').waitFor();
    await visibleText(page.locator('.chain-table'), /98,000/);

    // 1) JSON invalid boundary shows clear Chinese error without adding legs
    await page.locator('#customStrategyJson').fill(JSON.stringify({
      legs: [{ symbol: PUT_98, side: 'Sell', qty: '1' }],
      hedge: { side: 'Sell', qty: '-0.5' },
    }));
    await page.locator('#customJsonImportBtn').click();
    await visibleText(page.locator('.custom-import-box small[role="status"]'), /不能填负数/);
    assert.equal(await page.locator('.custom-leg-card').count(), 0);

    // 2) Valid single-expiry 2-leg JSON + fixed Sell 0.73 BTCUSDT perp imports cleanly & renders PayoffChart SVG
    const previewRes = page.waitForResponse(res => res.url().endsWith('/api/options/custom-preview') && res.request().method() === 'POST');
    await page.locator('#customStrategyJson').fill(JSON.stringify({
      legs: [
        { symbol: PUT_98, side: 'Sell', qty: '1' },
        { symbol: PUT_96, side: 'Sell', qty: '1' },
      ],
      hedge: { side: 'Sell', qty: '0.73' },
    }));
    await page.locator('#customJsonImportBtn').click();
    assert.equal((await previewRes).status(), 200);
    assert.equal(await page.locator('.custom-leg-card').count(), 2);
    assert.equal(await page.locator('#customHedgeSide').inputValue(), 'Sell');
    assert.equal(await page.locator('#customHedgeQty').inputValue(), '0.73');
    await page.locator('.payoff-svg').waitFor();
    await visibleText(page.locator('.custom-preview-greeks'), /同步 BTC 永续：卖出开空 0\.73 BTCUSDT/);
    await visibleText(page.locator('.strategy-panel'), /含裸卖腿/);

    // 3) Failing async expiry fetch surfaces clear sync error & disables open; refreshing recovers cleanly to cross-expiry note
    await page.locator('#customAddLegBtn').click();
    assert.equal(await page.locator('.custom-leg-card').count(), 3);
    const expiryPattern = `**/api/options/market?expiry=${NEXT_EXPIRY}`;
    // 在验证错误态和开仓拦截之前，轮询与重试不能抢先用正常快照消除故障。
    await page.route(expiryPattern, route => route.fulfill({ status: 502, json: { message: '期权链临时不可用' } }));
    await page.getByLabel('第 3 条腿到期日').selectOption(String(NEXT_EXPIRY));
    await visibleText(page.locator('.strategy-panel'), /期权链加载失败：期权链临时不可用/);
    assert.equal(await page.getByRole('button', { name: '实盘开仓自定义组合' }).isDisabled(), true);

    await page.unroute(expiryPattern);
    const crossPreviewRes = page.waitForResponse(res => res.url().endsWith('/api/options/custom-preview') && res.request().method() === 'POST' && res.request().postDataJSON()?.legs?.some(leg => leg.symbol.includes('22NOV26')));
    await page.getByRole('button', { name: '立即刷新' }).click();
    await crossPreviewRes;
    await page.locator('.custom-cross-note').waitFor();
    assert.equal(await page.locator('.payoff-svg').count(), 0);

    const restoredPreviewRes = page.waitForResponse(res => res.url().endsWith('/api/options/custom-preview') && res.request().method() === 'POST');
    await page.locator('button[aria-label^="删除第 3 条腿 "]').click();
    await restoredPreviewRes;
    await page.locator('.payoff-svg').waitFor();

    // 4) Open Group 1 with taker execution + fixed perp hedge via PlanDialog
    await page.locator('.execution .confirm input[type="checkbox"]').check();
    const openBtn = page.getByRole('button', { name: '实盘开仓自定义组合' });
    const planReq = page.waitForRequest(req => req.url().endsWith('/api/options/plans') && req.method() === 'POST');
    await openBtn.click();
    const planBodySent = (await planReq).postDataJSON();
    assert.deepEqual(planBodySent, {
      operation: 'open',
      mode: 'manual_custom',
      legs: [
        { symbol: PUT_98, side: 'Sell', qty: '1' },
        { symbol: PUT_96, side: 'Sell', qty: '1' },
      ],
      hedge: { side: 'Sell', qty: '0.73' },
    });

    const dialog = page.getByRole('dialog', { name: '核对开仓方案' });
    await dialog.waitFor();
    await visibleText(dialog.locator('#planRisk'), /含未对冲卖出腿/);
    await visibleText(dialog, /卖出开空 0\.73 BTC/);
    await visibleText(dialog, /固定目标 0\.73 BTC，按期权实际成交比例缩放/);
    await dialog.locator('#planTaker').check();
    await dialog.getByRole('checkbox', { name: /我确认/ }).check();
    await dialog.getByRole('button', { name: '确认并开仓' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await until(() => writes.length === 1);
    assert.equal(writes[0].execution, 'taker');
    await until(() => {
      const task = Object.values(getEngine().state().tasks)[0];
      return task?.status === 'completed';
    });
    const group1Id = Object.keys(getEngine().state().tasks)[0];
    assert.equal(getEngine().state().tasks[group1Id].hedge?.fixedTargetQty, '0.73');
    assert.equal(getEngine().state().tasks[group1Id].hedge?.filledQty, '0.73');

    // Verify orders tab displays manual_custom task with fixed perp details
    await page.waitForFunction(() => location.hash === '#/options/orders');
    await page.clock.runFor(6_000);
    await page.locator('.execution-history > summary').click();
    await visibleText(page.locator('.execution-card').first(), /自定义组合/);
    await visibleText(page.locator('.execution-card').first(), /固定目标 0\.73 BTC/);

    // 5) Back to #/options desk: select 22NOV26 expiry in chain and add a concurrent leg via chain quick button
    await page.goto(site.origin + '/#/options');
    await page.locator('#optionsStrategy').selectOption('manual_custom');
    const farMarketRes = page.waitForResponse(res => res.url().includes(`/api/options/market?expiry=${NEXT_EXPIRY}`));
    await page.locator('#optionsChainExpiry').selectOption(String(NEXT_EXPIRY));
    await farMarketRes;
    const quickBtn = page.locator(`button[title="添加买入 ${CALL_102_FAR}"]`);
    await quickBtn.waitFor();
    await quickBtn.click();
    assert.equal(await page.locator('.custom-leg-card').count(), 1);
    await page.getByLabel('第 1 条腿数量').fill('0.5');

    await page.locator('.execution .confirm input[type="checkbox"]').check();
    await page.getByRole('button', { name: '实盘开仓自定义组合' }).click();
    await dialog.waitFor();
    await visibleText(dialog.locator('.plan-environment'), /新增并发持仓（当前已有 1 组）/);
    await dialog.getByRole('checkbox', { name: /我确认/ }).check();
    await dialog.getByRole('button', { name: '确认并开仓' }).click();
    await dialog.waitFor({ state: 'hidden' });

    await until(() => Object.keys(getEngine().state().tasks).length === 2);
    const group2Id = Object.keys(getEngine().state().tasks).find(id => id !== group1Id);
    await until(() => getEngine().state().tasks[group2Id]?.status === 'completed');

    // 6) Positions tab shows 2 groups / 3 legs and supports per-group targeted close
    await page.goto(site.origin + '/#/options/positions');
    const trackedPanel = page.locator('.tracked-panel');
    await visibleText(trackedPanel, /2 组 · 3 腿/);
    const cards = trackedPanel.locator('.tracked-group-card');
    assert.equal(await cards.count(), 2);

    const closeReq1 = page.waitForRequest(req => req.url().endsWith('/api/options/plans') && req.method() === 'POST');
    await cards.filter({ hasText: `#${group1Id}` }).getByRole('button', { name: '平仓此组' }).click();
    assert.deepEqual((await closeReq1).postDataJSON(), { operation: 'close', groupId: group1Id });
    const closeDialog = page.getByRole('dialog', { name: '核对平仓方案' });
    await closeDialog.waitFor();
    await visibleText(closeDialog.locator('.plan-environment'), new RegExp(`平仓组合 #${group1Id}`));
    await closeDialog.getByRole('button', { name: '关闭' }).click();

    // 7) Desk close group selector routes selected groupId
    await page.goto(site.origin + '/#/options');
    await page.locator('#optionsCloseGroup').waitFor();
    await page.locator('#optionsCloseGroup').selectOption(group2Id);
    const closeReq2 = page.waitForRequest(req => req.url().endsWith('/api/options/plans') && req.method() === 'POST');
    await page.getByRole('button', { name: `实盘平仓组合 #${group2Id}` }).click();
    assert.deepEqual((await closeReq2).postDataJSON(), { operation: 'close', groupId: group2Id });
    await closeDialog.waitFor();
    await closeDialog.getByRole('button', { name: '关闭' }).click();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `1280px 桌面端不应横向溢出（overflow=${overflow}）`);
  });

  test('移动 390px：自定义组合编辑、JSON 导入与永续对冲无横向溢出', async t => {
    const { site, at } = await setupDeskSite(t);
    const page = await openPage(t, browser, site, mobile);
    await freeze(page, new Date(at).toISOString());

    await page.goto(site.origin + '/#/options');
    await page.locator('#optionsStrategy').selectOption('manual_custom');
    const previewRes = page.waitForResponse(res => res.url().endsWith('/api/options/custom-preview') && res.request().method() === 'POST');
    await page.locator('#customStrategyJson').fill(JSON.stringify({
      legs: [
        { symbol: PUT_98, side: 'Sell', qty: '1' },
        { symbol: PUT_96, side: 'Sell', qty: '1' },
      ],
      hedge: { side: 'Sell', qty: '0.73' },
    }));
    await page.locator('#customJsonImportBtn').click();
    assert.equal((await previewRes).status(), 200);
    await page.locator('.payoff-svg').waitFor();

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `390px 移动端不应横向溢出（overflow=${overflow}）`);
  });
});
