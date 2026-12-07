import assert from 'node:assert/strict';
import test from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { createVarLighterEngine } from '../../src/varlighter/engine.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { launchBrowser, openPage, serve, viewport, mobile } from './fixture.mjs';

test('DEX 账户页在其他场所超过 200 条时仍展示所选场所的成交与资金费', async t => {
  const now = Date.now(), address = '0x' + 'ab'.repeat(20);
  const engine = createVarLighterEngine({
    store: openVarLighterStore(':memory:'), now: () => now, connect: () => { throw Error('未使用行情流'); },
    accounts: () => ({ accounts: { entropy: { address }, entropy_scalp: { address: '0x' + 'cd'.repeat(20) } }, problem: null }),
    fetchImpl: async (_url, init) => {
      const { type, user } = JSON.parse(init.body), quiet = user === address;
      const coin = quiet ? 'io:QUIET' : 'io:BUSY';
      const times = quiet ? [now - 60_000] : Array.from({ length: 201 }, (_, i) => now - 1_000 + i);
      if (type === 'userFillsByTime') {
        const rows = times.map((time, tid) => ({ time, tid, coin, px: '100', sz: '1', side: 'B', fee: '1', feeToken: 'USDC', closedPnl: '6' }));
        return Response.json(quiet ? Array(2000).fill(rows[0]) : rows);
      }
      assert.equal(type, 'userFunding');
      return Response.json(times.map(time => ({ time, hash: String(time), delta: { type: 'funding', coin, usdc: '-2' } })));
    },
  });
  t.after(() => engine.close());
  await engine.refreshAccountHistory(() => new AbortController().signal);
  const site = await serve(t, () => ({ views: { varlighter: localDexForward(varLighterViews({ engine, error: null })) } }));
  const browser = await launchBrowser();
  try {
    await Promise.all([viewport, mobile].map(async size => {
      const page = await openPage(t, browser, site, size);
      await page.route('**/*', route => new URL(route.request().url()).origin === site.origin ? route.continue() : route.abort());
      await page.goto(site.origin + '/#/varlighter/accounts');
      const records = page.getByRole('region', { name: '交易与资金费记录' });
      const filters = page.getByRole('group', { name: '筛选场所' });
      await records.getByRole('button', { name: '成交记录（200）' }).waitFor();
      assert.equal(await records.getByText('io:QUIET', { exact: true }).count(), 0);
      const read = page.waitForResponse(response => response.url().endsWith('/api/varlighter/accounts?venue=entropy') && response.ok());
      await filters.getByRole('button', { name: 'Entropy', exact: true }).click();
      await read;
      await records.getByRole('button', { name: '成交记录（1）' }).waitFor();
      await records.getByText('io:QUIET', { exact: true }).waitFor();
      await records.getByText(/成交历史已截断，仅显示已读记录/).waitFor();
      await records.getByRole('button', { name: '资金费记录（1）' }).click();
      await records.getByRole('columnheader', { name: '资金费净额' }).waitFor();
      await records.getByText('io:QUIET', { exact: true }).waitFor();
      assert.equal(await records.getByText(/资金费历史已截断/).count(), 0);
      await page.getByRole('button', { name: '交易所盈亏', exact: true }).click();
      await page.getByText('成交历史分页截断，无法计算全期累计净盈亏', { exact: true }).waitFor();
      await filters.getByRole('button', { name: '全部场所' }).click();
      await records.getByRole('button', { name: '资金费记录（200）' }).waitFor();
      assert.equal(await records.locator('tbody tr').count(), 200);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }));
  } finally { await browser.close(); }
});
