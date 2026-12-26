import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { openSessionStore } from '../../src/sessions.ts';
import { freeze, json, launchBrowser, mobile, nextRequest, openPage, serve, viewport, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const scannerKeys = ['market-monitor:scanner-scope:v1', 'market-monitor:funding-preview:v1'];
const seedScanner = page => page.evaluate(keys => keys.forEach(key => localStorage.setItem(key, 'cached')), scannerKeys);
const scannerValues = page => page.evaluate(keys => keys.map(key => localStorage.getItem(key)), scannerKeys);

async function logout(page, all) {
  const panel = page.getByRole('region', { name: '登录会话' });
  const button = panel.getByRole('button', { name: all ? '注销全部设备' : '退出登录' });
  await button.focus();
  await button.press('Enter');
  if (all) await page.getByRole('dialog').getByRole('button', { name: '全部注销', exact: true }).press('Enter');
  return panel;
}

describe('session', { concurrency: 2 }, () => {
for (const all of [false, true]) for (const first401 of [true, false]) {
  const size = all === first401 ? mobile : viewport;
  test('#85 ' + (all ? '全部' : '单会话') + '注销未落盘，轮询 401 ' + (first401 ? '先到' : '后到') + '，键盘 ' + size.width, async t => {
    let broken = false;
    const site = await serve(t, h => {
      const requireWritable = () => { if (broken) throw new Error('fixture read-only'); };
      const sessions = openSessionStore({ file: join(h.dir, 'test-sessions'), epoch: 'fixture', log() {},
        writeTemp(path, text) { requireWritable(); writeFileSync(path, text, { mode: 0o600, flag: 'wx' }); },
        overwrite(path, text) { requireWritable(); writeFileSync(path, text); },
        removeFile(path) { requireWritable(); rmSync(path, { force: true }); },
      });
      return { sessions };
    });
    const page = await openPage(t, browser, site, size);
    await freeze(page);
    await page.goto(site.origin + '/#/settings');
    const status = page.getByRole('region', { name: '登录会话' });
    await visibleText(status, /共 1 个会话/);
    broken = true;
    await seedScanner(page);
    const path = all ? '/api/session/logout-all' : '/api/session/logout';
    const writes = [];
    page.on('request', req => { if (new URL(req.url()).pathname === path) writes.push(req.method()); });
    const hold = await nextRequest(page, '**' + path);
    await logout(page, all);
    const req = await hold.taken;
    assert.ok(await status.getByRole('button', { name: '退出登录' }).isDisabled());
    assert.ok(await status.getByRole('button', { name: '注销全部设备' }).isDisabled());
    const result = await req.fetch();
    assert.equal(result.status(), 500);
    assert.equal((await result.json()).code, 'session_not_persisted');
    const poll = async () => {
      const rejected = page.waitForResponse(res => new URL(res.url()).pathname === '/api/shell' && res.status() === 401);
      await page.clock.fastForward(2_000);
      await rejected;
      await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();
    };
    if (first401) await poll();
    await req.fulfill({ response: result });
    const warning = page.getByRole('dialog', { name: '会话提示' });
    await visibleText(warning, /当前服务中已失效.*服务重启后可能恢复/);
    assert.deepEqual(await scannerValues(page), [null, null]);
    if (!first401) await poll();
    assert.deepEqual(writes, ['POST']);
    assert.equal(new URL(page.url()).hash, '#/settings');
    assert.ok(await warning.locator('button:focus').count());
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const returned = page.waitForResponse(res => res.request().isNavigationRequest() && new URL(res.url()).pathname === '/');
    await warning.locator('button:focus').press('Enter');
    assert.equal((await returned).status(), 401, 'cleared session reaches login page');

    broken = false;
    await page.goto('about:blank');
    await site.login(page.context());
    await page.goto(site.origin + '/#/settings');
    await visibleText(status, /共 1 个会话/);
    const success = page.waitForResponse(res => new URL(res.url()).pathname === path);
    await seedScanner(page);
    await logout(page, all);
    assert.equal((await success).status(), 200);
    await page.waitForURL(site.origin + '/');
    assert.deepEqual(await scannerValues(page), [null, null]);
    assert.equal(writes.length, 2);
  });
}

test('#85 普通网络失败可重试，注销请求 401 显示会话过期', async t => {
  const site = await serve(t);
  const page = await openPage(t, browser, site);
  await page.goto(site.origin + '/#/settings');
  const target = '**/api/session/logout';
  await seedScanner(page);
  await page.route(target, route => route.abort('failed'), { times: 1 });
  const panel = await logout(page, false);
  await panel.getByRole('alert').waitFor();
  assert.deepEqual(await scannerValues(page), ['cached', 'cached']);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.ok(await panel.getByRole('button', { name: '退出登录' }).isEnabled());
  await page.route(target, route => json(route, { message: '替身会话已失效' }, 401), { times: 1 });
  await logout(page, false);
  await visibleText(panel.getByRole('alert'), /替身会话已失效/);
  assert.deepEqual(await scannerValues(page), [null, null]);
  await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();
});
});
