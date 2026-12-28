import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { json, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

for (const size of [viewport, mobile]) {
  test(`系统更新确认前核对服务与在途策略，失败和版本变更不复用旧预览 ${size.width}`, async t => {
    const site = await serve(t);
    const page = await openPage(t, browser, site, size);
    const current = { version: 'v1.0.0', packaged: true, commit: '0123456789ab' };
    const view = { current, latest: { version: 'v1.2.0', notes: '改善公开行情采集' }, enabled: true, available: true,
      checking: false, job: null, pending: null, checkedAt: Date.now() };
    const active = { key: 'oil', label: '原油', enabled: true, state: 'running', activeCount: 1, pendingCount: 0, attentionCount: 0 };
    const impact = { services: { executor: 'restart', market: 'restart', dex: 'keep', control: 'reload' } };
    const submitted = [];
    const target = '**/api/update?preview=v1.2.0';
    let stale = false;
    await page.route('**/api/update', route => json(route, view));
    await page.route('**/api/update/apply', route => { submitted.push(route.request().postDataJSON()); return json(route, view); });
    await page.route('**/api/risk/overview', route => json(route, {
      generatedAt: Date.now() - (stale ? 90_000 : 0), risk: { dataQuality: { partial: false } },
      strategies: [active, { ...active, key: 'dex', label: 'DEX 价差', state: 'paused', pendingCount: 2, attentionCount: 1 },
        { ...active, key: 'mev', label: 'MEV 套利' }, { ...active, key: 'fundingbook', label: '模拟模块', simulated: true }],
      strategySummary: { running: 2, pendingTotal: 2, attentionTotal: 1, totalEnabled: 3 },
    }));
    const { taken } = await nextRequest(page, target);
    await page.goto(site.origin + '/#/settings');
    if (size === mobile) await page.locator('.mobile-menu').click();
    await page.locator('.update-nav').click();
    const dialog = page.locator('.update-dialog');
    const confirm = dialog.getByRole('button', { name: '确认更新到 v1.2.0' });
    const review = () => dialog.getByRole('button', { name: '查看更新' }).click();
    const back = () => dialog.getByRole('button', { name: '返回', exact: true }).click();
    await review();
    const pending = await taken;
    assert.equal(await confirm.isDisabled(), true);
    await json(pending, { ...view, impact });
    await dialog.getByText(/可能暂停 · 原油/).waitFor();
    const panel = dialog.locator('.update-impact');
    assert.match(await panel.innerText(), /总览未决 2 项。待人工处理或残腿 1 项/);
    assert.match(await panel.innerText(), /远端 Worker 仍可能继续发单/);
    assert.doesNotMatch(await panel.innerText(), /模拟模块|可能暂停 · 原油、/);
    assert.deepEqual(await panel.locator('.update-tag').allTextContents(), ['预计重启', '预计重启', '继续运行', '仅重载页面']);
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await dialog.evaluate(el => [el, el.querySelector('.update-body'), document.documentElement]
      .some(node => node.scrollWidth > node.clientWidth + 1)), false);
    if (process.env.TP_IMPACT_SHOTS) await page.screenshot({ path: join(process.env.TP_IMPACT_SHOTS, `impact-${size.width}.png`) });
    await back();
    stale = true;
    await page.route(target, route => json(route, {}, 503), { times: 1 });
    await review();
    await dialog.getByText(/无法排除策略中断/).waitFor();
    await dialog.getByText(/总览不可用或已过期/).waitFor();
    assert.doesNotMatch(await panel.innerText(), /原油|预计继续运行/);
    stale = false;
    await page.route(target, route => json(route, { ...view, impact: { services: { ...impact.services, executor: 'keep', market: 'keep' } } }), { times: 1 });
    await dialog.getByRole('button', { name: '重新预览' }).click();
    await dialog.getByText(/后台策略预计继续运行/).waitFor();
    await back();
    await page.route(target, route => json(route, { ...view, latest: { version: 'v1.3.0' }, impact }), { times: 1 });
    await review();
    await dialog.getByText(/更新状态已变化/).waitFor();
    assert.equal(await confirm.isDisabled(), true);
    assert.deepEqual(submitted, []);
  });
}
