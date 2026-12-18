import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { BACKGROUND_SILENCE_MS } from '../src/operations/update-view.ts';
import { freeze, hidden, json, launchBrowser, openPage, serve, visibleText } from './fixture.mjs';
import { openStrictServer } from './strict-server.mjs';

let browser, strict;
before(async () => {
  await Promise.all([
    launchBrowser().then(v => { browser = v; }),
    openStrictServer().then(v => { strict = v; }),
  ]);
});
after(async () => { await Promise.allSettled([browser?.close(), strict?.close()]); });

describe('resource', { concurrency: 2 }, () => {
test('#66 StrictMode 相同资源共用轮询；隐藏时按最新策略重新订阅、401 和卸载停止', async t => {
  const site = await serve(t);
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, undefined, { extraHTTPHeaders });
  await freeze(page);
  const calls = [];
  let status = 200;
  await page.route('**/api/probe?*', route => {
    const reader = new URL(route.request().url()).searchParams.get('reader');
    calls.push(reader);
    return json(route, { reader, seq: calls.length }, status);
  });
  await page.goto(url);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const ready = page.locator('output').first();
  await visibleText(ready, /ready/);
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
  await hidden(page, true);
  await visibleText(ready, /paused/);
  const initial = calls.length;
  await page.clock.fastForward(5_000);
  assert.equal(calls.length, initial);
  await click('background');
  await visibleText(ready, /ready/);
  await click('share');
  await visibleText(page.locator('output').nth(1), /ready/);
  const shared = calls.length;
  await page.clock.fastForward(1000);
  await visibleText(ready, new RegExp('"seq":' + (shared + 1)));
  assert.equal(calls.length, shared + 1);
  await click('share');

  for (const dependency of ['path', 'reader', 'enabled', 'retain', 'mount']) {
    const previous = calls.length;
    await click(dependency);
    if (dependency === 'enabled' || dependency === 'mount') await click(dependency);
    // StrictMode may start then abort its throwaway mount. Only the surviving subscription may continue polling.
    await page.waitForFunction(previous => /ready/.test(document.querySelector('output')?.value ?? '') &&
      Number(document.querySelector('output').value.match(/"seq":(\d+)/)?.[1]) > previous, previous);
    const settled = calls.length;
    assert.ok(settled === previous + 1 || (dependency === 'mount' && settled === previous + 2), dependency);
    await page.clock.fastForward(1000);
    await visibleText(ready, new RegExp('"seq":' + (settled + 1)));
  }
  assert.equal(calls.at(-1), '1');
  await click('background');
  await visibleText(ready, /paused/);
  const paused = calls.length;
  await click('path');
  await page.clock.fastForward(5_000);
  assert.equal(calls.length, paused);
  await hidden(page, false);
  await visibleText(ready, /ready/);
  status = 401;
  await page.clock.fastForward(1000);
  await visibleText(ready, /error null/);
  assert.equal(await page.title(), '会话失效');
  const stopped = calls.length;
  await page.clock.fastForward(5000);
  assert.equal(calls.length, stopped);
  await click('mount');
  await hidden(page, true);
  await hidden(page, false);
  await page.clock.fastForward(5000);
  assert.equal(calls.length, stopped);
});

test('#66 更新观察者后台失败超过十分钟停读，返回前台恢复', async t => {
  const site = await serve(t);
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, undefined, { extraHTTPHeaders });
  await freeze(page);
  let count = 0, failing = false;
  await page.route('**/api/update', route => {
    count++;
    return json(route, failing ? { message: '替身服务暂时不可用' } : {
      current: { version: 'v1', packaged: true }, enabled: true, available: false, checking: false, latest: null,
      pending: null, job: { phase: 'running', id: 'fixture', output: [], at: Date.now() },
    }, failing ? 503 : 200);
  });
  await page.goto(url + '?page=update');
  await page.getByRole('button', { name: /更新进行中/ }).waitFor();
  await hidden(page, true);
  failing = true;
  const failed = page.waitForResponse(res => res.url().endsWith('/api/update') && res.status() === 503);
  await page.clock.fastForward(BACKGROUND_SILENCE_MS + 2001);
  await failed;
  // Let the hook process the failure and detach its timer before advancing another silence window.
  await page.clock.runFor(32);
  const stopped = count;
  await page.clock.fastForward(BACKGROUND_SILENCE_MS);
  assert.equal(count, stopped);
  failing = false;
  const recovered = page.waitForResponse(res => res.url().endsWith('/api/update') && res.ok());
  await hidden(page, false);
  await recovered;
  await page.getByRole('button', { name: /更新进行中/ }).waitFor();
  await page.getByRole('button', { name: 'mount', exact: true }).click();
  const ended = count;
  await page.clock.fastForward(10_000);
  assert.equal(count, ended);
});

test('更新弹窗：安装脚本输出默认折叠、手动展开跨轮询保持，失败与中断自动展开', async t => {
  const site = await serve(t);
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, undefined, { extraHTTPHeaders });
  await freeze(page);
  let jobState = {
    id: 'job-1', version: 'v0.297.0', from: 'v0.296.0', startedAt: 1000, at: 1001,
    phase: 'running', step: 'install', message: '下载程序包（版本 v0.297.0）。',
    output: ['下载程序包（版本 v0.297.0）。', '配置有效：3 个账户，端口 4720，飞书已配置，监听 127.0.0.1，登录密码已设置，页面 144 个文件，模块：原油、期权'],
  };
  await page.route('**/api/update', route => json(route, {
    current: { version: 'v0.296.0', commit: 'abcdef123456', packaged: true },
    enabled: true, available: false, checking: false, latest: null, pending: null, job: jobState,
  }));
  await page.goto(url + '?page=update');
  await page.getByRole('button', { name: /系统更新/ }).click();
  const details = page.locator('details.update-output');
  await details.waitFor();
  assert.equal(await details.evaluate(el => el.open), false, '更新进行中默认折叠');

  // 手动展开后，同一任务同一阶段下 2 秒轮询更新输出不收起
  await details.locator('summary').click();
  assert.equal(await details.evaluate(el => el.open), true, '手动展开生效');
  jobState = { ...jobState, at: 1003, output: [...jobState.output, '已更新：页面、控制面'] };
  const polled = page.waitForResponse(res => res.url().endsWith('/api/update'));
  await page.clock.fastForward(2_100);
  await polled;
  await visibleText(details.locator('summary'), /最近 3 行/);
  assert.equal(await details.evaluate(el => el.open), true, '轮询后保留手动展开状态');

  // 手动收起后，若任务转为失败则自动展开
  await details.locator('summary').click();
  assert.equal(await details.evaluate(el => el.open), false);
  jobState = { ...jobState, at: 1005, phase: 'failed', message: '配置检查未通过', output: [...jobState.output, '安装失败：配置检查未通过'] };
  const failedPoll = page.waitForResponse(res => res.url().endsWith('/api/update'));
  await page.clock.fastForward(2_100);
  await failedPoll;
  await visibleText(details.locator('summary'), /最近 4 行/);
  assert.equal(await details.evaluate(el => el.open), true, '转为失败时自动展开');

  // 切换到新任务的 done 状态自动收起；转为 interrupted 自动展开
  jobState = { id: 'job-2', version: 'v0.297.0', from: 'v0.296.0', startedAt: 2000, at: 2001, phase: 'done', message: '已更新到 v0.297.0', output: ['版本：v0.297.0'] };
  await page.getByRole('button', { name: '关闭系统更新' }).click();
  const doneReply = page.waitForResponse(res => res.url().endsWith('/api/update'));
  await page.getByRole('button', { name: /系统更新/ }).click();
  await doneReply;
  await visibleText(page.locator('#update-progress-title'), /更新已完成/);
  await visibleText(details.locator('summary'), /最近 1 行/);
  assert.equal(await details.evaluate(el => el.open), false, '已完成任务默认折叠');

  jobState = { id: 'job-3', version: 'v0.297.0', from: 'v0.296.0', startedAt: 3000, at: 3001, phase: 'running', stale: true, message: '运行中', output: ['下载程序包'] };
  await page.getByRole('button', { name: '关闭系统更新' }).click();
  const interruptedReply = page.waitForResponse(res => res.url().endsWith('/api/update'));
  await page.getByRole('button', { name: /系统更新/ }).click();
  await interruptedReply;
  await visibleText(page.locator('#update-progress-title'), /上次更新已中断/);
  await visibleText(details.locator('summary'), /最近 1 行/);
  assert.equal(await details.evaluate(el => el.open), true, '中断任务自动展开');

  // 1280 与 390 宽度下弹窗无横向溢出
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.locator('dialog.update-dialog').evaluate(el => el.scrollWidth > el.clientWidth + 1);
    assert.equal(overflow, false, `宽度 ${width} 下弹窗不应横向溢出`);
  }
});
});
