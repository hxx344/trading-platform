// DEX 价差「资产」页签（#/varlighter/accounts，docs/dexspread.md 第 75 节）浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { localDexForward, varLighterViews } from '../../src/dex/host.ts';
import { createVarLighterEngine } from '../../src/varlighter/engine.ts';
import { openVarLighterStore } from '../../src/varlighter/store.ts';
import { launchBrowser, openPage, serve, viewport, mobile } from './fixture.mjs';

test('DEX 资产页签只取资产与曲线，按账户切换权益与盈亏曲线并写明读不到盈亏的原因', async t => {
  const now = Date.now(), address = '0x' + 'ab'.repeat(20);
  const engine = createVarLighterEngine({
    store: openVarLighterStore(':memory:'), now: () => now, connect: () => { throw Error('未使用行情流'); },
    accounts: () => ({ accounts: { entropy: { address }, entropy_scalp: { address: '0x' + 'cd'.repeat(20) } }, problem: null }),
    fetchImpl: async (_url, init) => {
      const { type, user } = JSON.parse(init.body), truncated = user === address;
      const coin = truncated ? 'io:QUIET' : 'io:BUSY';
      const times = truncated ? [now - 60_000] : Array.from({ length: 5 }, (_, i) => now - 50_000 + i * 10_000);
      if (type === 'userFillsByTime') {
        const rows = times.map((time, tid) => ({ time, tid, coin, px: '100', sz: '1', side: 'B', fee: '1', feeToken: 'USDC', closedPnl: '6' }));
        // 主账户一页满 2000 条：历史被截断，算不出全期累计净盈亏。
        return Response.json(truncated ? Array(2000).fill(rows[0]) : rows);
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
      const read = page.waitForResponse(response => response.url().endsWith('/api/varlighter/accounts?trades=0&funding=0&live=0') && response.ok());
      await page.goto(site.origin + '/#/varlighter/accounts');
      const body = await (await read).json();
      assert.deepEqual([body.trades, body.funding, body.liveTrades], [[], [], []], '资产页签不取成交、资金费与策略明细');
      assert.equal(await page.locator('nav[aria-label="DEX 价差页签"] a[aria-current="page"]').textContent(), '资产');
      const main = page.getByRole('region', { name: 'Entropy 账户', exact: true });
      const scalp = page.getByRole('region', { name: 'Entropy 剥头皮 账户', exact: true });
      await main.waitFor();
      await main.getByText('至少 2 个账户快照后显示走势（服务每 5 分钟记录一次）').waitFor();
      await main.getByRole('group', { name: 'Entropy 曲线口径' }).getByRole('button', { name: '盈亏' }).click();
      await main.getByText('累计净盈亏（含手续费与资金费）').waitFor();
      await main.getByText('成交历史分页截断，无法计算全期累计净盈亏', { exact: true }).waitFor();
      await page.reload();
      assert.equal(await main.getByRole('button', { name: '盈亏', exact: true }).getAttribute('aria-pressed'), 'true');
      assert.equal(await scalp.getByRole('button', { name: '权益', exact: true }).getAttribute('aria-pressed'), 'true');
      await scalp.getByRole('group', { name: 'Entropy 剥头皮 曲线口径' }).getByRole('button', { name: '盈亏' }).click();
      await scalp.getByLabel('Entropy 剥头皮 累计净盈亏（含手续费与资金费）').waitFor();
      // 主账户成交被截断（XYZ 复用主账户地址时同样截断），近 30 天已实现只含剥头皮。
      await page.getByRole('region', { name: '账户资产汇总' }).getByText(/已实现仅含 Entropy 剥头皮（1 \/ [23]）；资金费 /).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }));
  } finally { await browser.close(); }
});
