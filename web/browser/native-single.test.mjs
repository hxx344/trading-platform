import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindAccounts, settle } from '../../test/harness.ts';
import { SIM_ACCOUNTS } from '../../src/simulation.ts';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

test('原生未配平单腿只回填，桌面补齐和手机只减均先预览再确认，保留人工标记', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  let h;
  const symbol = 'BTCUSDT';
  const site = await serve(t, async harness => {
    h = harness;
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.05', '80000');
    await h.ex.refreshNativePortfolio();
    return {};
  }, { nativeSpread: true });
  const page = await openPage(t, browser, site, viewport);
  await page.clock.setFixedTime(new Date(h.clock.now));
  await page.route('**/api/native-spread/symbols', route => json(route, { symbols: [symbol] }));
  await page.route('**/api/native-spread/funding*', route => json(route, { pairs: [] }));
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  await page.goto(site.origin + '/#/native-spread');
  for (const [size, name, gap, desc, n] of [[viewport, '补齐', '0.05', /Bybit .*卖出开空 0.02 BTC/, 0], [mobile, '减仓', '0.03', /Binance .*卖出平多 0.02 BTC（只减仓）/, 1]]) {
    await page.setViewportSize(size);
    await button('带入' + name).click();
    const panel = page.getByRole('region', { name: '单腿' + name });
    const qty = panel.getByLabel('单腿数量');
    assert.equal(await qty.inputValue(), gap);
    assert.equal(h.ex.nativeState().jobs.length, n);
    await qty.fill('0.06');
    await button('预览单腿' + name).click();
    await panel.getByText('数量超过未配平缺口').waitFor();
    await qty.fill('0.02');
    await button('预览单腿' + name).click();
    await panel.getByText(/IOC 保护限价/).waitFor();
    assert.match(await panel.innerText(), desc);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await panel.locator('[style]').count(), 0);
    if (process.env.TP_NATIVE_SCREENSHOTS) {
      await panel.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.screenshot({ path: join(process.env.TP_NATIVE_SCREENSHOTS, size.width + '-single.png'), caret: 'initial' });
    }
    await button('确认单腿' + name).click();
    assert.match(await dialog.innerText(), desc);
    assert.equal(h.ex.nativeState().jobs.length, n);
    await button('确定发送').click();
    await panel.getByText(/已受理/).waitFor();
    const job = h.ex.nativeState().jobs[0];
    assert.equal(job.legs.length, 1);
    assert.equal((await settle(h, job.id)).status, 'completed');
    h.advance(500);
    await h.ex.refreshNativePortfolio();
    await page.reload();
  }
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'short'), '0.02');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), '0.03');
  await button('标记为手动').click();
  await button('取消标记').waitFor();
  assert.equal(await button('带入补齐').isDisabled(), true);
  assert.equal(await button('带入减仓').isDisabled(), true);
});
