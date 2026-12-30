import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey } from '../../src/crossex/pair.ts';
import { launchBrowser, mobile, openPage, viewport } from './fixture.mjs';
import { cxView, layout, quote, tradingSite } from './crossex-fixture.mjs';

test('CX-REBALANCE-RECEIPT 一键调仓仅完整核仓后允许关闭，零成与部分成交保留警示', { timeout: 30000 }, async t => {
  const { site, service, flags, orders } = await tradingSite(t);
  const send = (op, data, requestId) => service.command(op, { requestId, confirm: true, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } }, 'receipt-setup');
  const a = 'GATE_FUTURE_ETH_USDT', b = 'BINANCE_FUTURE_ETH_USDT';
  const pair = { id: 'spread', legA: { venue: 'GATE', symbol: a, side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: b, side: 'SHORT' }, ratioMode: 'notional', ratio: '1' };
  flags.positionsBySymbol = { [a]: '0', [b]: '0' };
  flags.wideSpread = false;
  const { previewId } = await service.preview({
    mode: 'fok', action: 'open', pair, short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    spreadBps: '-100', slippageBps: '50', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId, mode: 'fok' }, 'receipt-start');
  await service.tick();
  assert.equal(service.readonlyState().job.status, 'completed');
  assert.equal(orders.length, 2);
  // 调高主腿标记价，按名义配比产生真实调仓预览，三次都走命令账和终态核仓。
  flags.positionVersion = 'held';
  flags.readPair = async () => ({
    gate: { ...quote('GATE', Date.now()), symbol: a, mark: '12' },
    short: { ...quote('BINANCE', Date.now()), symbol: b },
  });
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  for (const [i, fill] of ['0', '5', undefined].entries()) {
    if (i === 1) await page.setViewportSize(mobile);
    flags.iocFill = fill;
    await cxView(page, '风险');
    await button('一键立即对齐').click();
    await button('确认立即调仓').click();
    const response = page.waitForResponse(r => r.url().endsWith('/write/crossex/rebalance') && r.ok());
    await button('确认发送调仓委托').click();
    const res = await response;
    const { message, verifiedRebalance } = await res.json();
    assert.match(message, /^已核清调仓委托/);
    assert.equal(orders.length, 3 + i);
    const order = orders.at(-1);
    assert.equal(order.symbol, b);
    assert.equal(order.filled, fill ?? order.qty);
    const banner = page.locator('.cx-desk > .callout').filter({ hasText: message });
    await banner.waitFor();
    if (order.filled !== '0') {
      await page.locator('.cx-rebalance').getByText('BINANCE_FUTURE_ETH_USDT 卖出 ' + order.filled + ' ETH').waitFor();
    }
    const close = banner.getByRole('button', { name: '关闭提示' });
    await layout(page, (i ? '390' : '1280') + '-rebalance-receipt-' + i);
    if (fill !== undefined) {
      assert.equal(verifiedRebalance, undefined);
      assert.equal(await close.count(), 0);
      assert.match(await banner.getAttribute('class'), /warning/);
    } else {
      assert.deepEqual(verifiedRebalance, {
        requestId: res.request().postDataJSON().requestId, pairKey: pairKey(pair), orderIds: [order.id],
      });
      await close.click();
      await banner.waitFor({ state: 'hidden' });
    }
  }
  assert.equal(flags.positionsBySymbol[b], '-120');
  assert.equal(service.readonlyState().ownedBySymbol[b], '-120');
});
