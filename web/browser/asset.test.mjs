import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { ASSET_DB_FILE } from '../../src/asset/db.ts';
import { importLedger, prepareLedger, readLedgerRows, writeLedger } from '../../src/asset/import.ts';
import { createAssetStore } from '../../src/asset/store.ts';
import { CREDENTIAL_KEY_FILE } from '../../src/asset/credentials.ts';
import { ZerionError } from '../../src/asset/sources/zerion.ts';
import { READ_CACHE } from '../../src/read-view.ts';
import { OWNER, writeWorkbenchLedger } from '../../test/asset-fixture.ts';
import { freeze, hidden, json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport, visibleText } from './fixture.mjs';
import { openStrictServer } from './strict-server.mjs';

let browser, strict;
before(async () => {
  await Promise.all([
    launchBrowser().then(v => { browser = v; }),
    openStrictServer().then(v => { strict = v; }),
  ]);
});
after(async () => { await Promise.allSettled([browser?.close(), strict?.close()]); });

async function ledgerPage(t, breakChunk = false) {
  let personal = false, generation;
  const calls = { sync: 0, ledger: 0, apply: 0 };
  const site = await serve(t, async h => {
    const from = join(h.dir, 'workbench.sqlite'), dataDir = join(h.dir, 'asset');
    writeWorkbenchLedger(from);
    importLedger({ from, owner: OWNER, dataDir });
    const store = createAssetStore(join(dataDir, ASSET_DB_FILE));
    t.after(() => store.close());
    const view = await store.ledger();
    generation = view.generation;
    const ledger = () => ({ ...view, ledger: { ...view.ledger, dataKind: personal ? 'personal' : 'example' } });
    return { views: { asset: {
      state: store.state, history: async () => ({ ...await store.history(), dataKind: personal ? 'personal' : 'example' }),
      period: store.period, dailyChanges: store.dailyChanges, withdrawals: store.withdrawals,
      ledger: () => { calls.ledger++; return ledger(); }, sync: () => { calls.sync++; return ledger(); },
      importSource(body, expectedGeneration) {
        assert.ok(!Object.hasOwn(body, 'generation'));
        assert.equal(expectedGeneration, generation);
        const fingerprint = body.source?.file ?? 'fixture';
        if (!body.apply) return { preview: true, fingerprint, summary: {
          source: body.source?.file ?? '合成账本', rows: 6, periods: 1, baselineDate: '2026-11-01', baselineTotal: 500, resultingRows: 6, retained: [],
        } };
        assert.equal(body.fingerprint, fingerprint);
        calls.apply++; personal = true;
        return { ...ledger(), preview: false, alreadyImported: false, import: { backupName: 'fixture' } };
      },
    } } };
  });
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, undefined, { extraHTTPHeaders });
  await freeze(page);
  await page.goto(url + '?page=asset');
  const open = page.getByRole('button', { name: '导入原表数据' });
  const panel = page.getByRole('region', { name: '导入原表数据' });
  if (breakChunk) await page.route(/\/AssetImport\.tsx(?:\?.*)?$/, route => route.abort(), { times: 1 });
  await open.click();
  if (!breakChunk) await panel.waitFor();
  return { page, calls, panel, open, generation, personal: value => { personal = value; } };
}

// Two real imports share the same owner, file, millisecond, data kind, P1 and row-6.
async function reimportPage(t, clock = false) {
  let store, replace;
  const site = await serve(t, h => {
    const from = join(h.dir, 'workbench.sqlite'), dataDir = join(h.dir, 'asset');
    const now = () => Date.parse('2026-11-13T08:14:59Z');
    writeWorkbenchLedger(from, { now: now() });
    replace = (second = true) => {
      const rows = readLedgerRows(from, OWNER), setting = rows.settings.find(s => s.key === 'source-ledger');
      const source = JSON.parse(setting.value), p1 = source.periods.find(p => p.id === 'P1');
      const value = second ? 8_765 : 1_234;
      source.startedAt = source.baselineDate = p1.date = second ? '2026-10-01' : '2026-09-01';
      p1.rows = [{ ...p1.rows[2], project: second ? '乙账本钱包' : '甲账本钱包', value }];
      p1.total = p1.rowSum = value;
      p1.cny = value * p1.fx;
      setting.value = JSON.stringify(source);
      const asset = rows.assets.find(row => row.id === 'row-6');
      asset.data = JSON.stringify({ ...JSON.parse(asset.data), quantity: value, price: 1, value });
      writeLedger(dataDir, prepareLedger(rows, { file: 'workbench.sqlite', owner: OWNER, now }));
    };
    replace(false);
    store = createAssetStore(join(dataDir, ASSET_DB_FILE), { now });
    t.after(() => store.close());
    return { views: { asset: { ...store, sync: store.ledger } } };
  });
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, undefined, { extraHTTPHeaders });
  if (clock) await freeze(page);
  await page.goto(url + '?page=asset');
  await page.getByRole('group', { name: '走势区间' }).waitFor();
  await page.getByRole('button', { name: '刷新资产' }).waitFor();
  const select = name => page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: '查看明细' });
  return { page, store, replace, select, detail: page.locator('.period-detail') };
}

async function evmPage(t, size) {
  let store;
  const clock = { at: Date.now() };
  let ethValue = 4_500;
  let nextError = null;
  const site = await serve(t, async h => {
    const from = join(h.dir, 'workbench.sqlite'), dataDir = join(h.dir, 'asset');
    writeWorkbenchLedger(from);
    importLedger({ from, owner: OWNER, dataDir, now: () => clock.at });
    // Windows cannot fsync a directory when the first credential key is created; the durable create path is covered elsewhere.
    if (process.platform === 'win32') writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    store = createAssetStore(join(dataDir, ASSET_DB_FILE), { now: () => clock.at, evm: { sleep: async ms => { clock.at += ms; } }, sources: {
      async verifyZerionKey(apiKey) { if (apiKey.includes('fail')) throw new ZerionError('unauthorized'); },
      async readZerionPositions(_key, _address, _signal, mode) {
        if (nextError) { const err = nextError; nextError = null; throw err; }
        if (mode === 'portfolio') return { total: 12_180, updatedAt: new Date(clock.at).toISOString(), summaryOnly: true, details: [
          { coin: 'USD', account: 'Ethereum · 链上净值', quantity: 12_180, price: 1, value: 12_180 },
        ] };
        return { total: 6_160 + ethValue, updatedAt: new Date(clock.at).toISOString(), details: [
          { coin: 'USDC', account: 'Base · 钱包 · 余额', quantity: 4_660, price: 1, value: 4_660 },
          { coin: 'ETH', account: 'Ethereum · 钱包 · 余额', quantity: 1.5, price: ethValue / 1.5, value: ethValue },
          { coin: 'USDT', account: 'Arbitrum · Aave V3 · 存款', quantity: 2_000, price: 1, value: 2_000 },
          { coin: 'USDC', account: 'Arbitrum · Aave V3 · 借款', quantity: -500, price: 1, value: -500 },
          { coin: 'NOPRICE', account: 'BNB Chain · 钱包 · 余额', quantity: 42, price: 0, value: 0 },
        ] };
      },
    } });
    t.after(() => store.close());
    return { views: { asset: { ...store, sync: () => store.ledger() } } };
  });
  const { url, extraHTTPHeaders } = strict.bind(t, site.origin);
  const page = await openPage(t, browser, site, size, { extraHTTPHeaders });
  await page.goto(url + '?page=asset');
  await page.getByRole('button', { name: /交易所连接/ }).first().click();
  const panel = page.locator('.evm-wallets-panel');
  await panel.getByRole('heading', { name: 'EVM 钱包' }).waitFor();
  return { page, panel, store: () => store, clock, setEthValue: value => { ethValue = value; }, setNextError: err => { nextError = err; } };
}

describe('asset', { concurrency: 2 }, () => {
test('总览按实际持有绘制构成，区间联动只改变走势和区间变化，手机可直达明细', async t => {
  const { page, panel } = await ledgerPage(t);
  await panel.getByRole('button', { name: '取消' }).click();
  // The project total is 23,750. The source has 500 embedded and 300 newly recorded withdrawals,
  // plus account details that describe the same balances already included by their project rows.
  const composition = page.getByRole('region', { name: '持仓构成' });
  await composition.getByRole('img', { name: /Bybit 57\.3%/ }).waitFor();
  await visibleText(composition.locator('table'), /950\.00/);
  await visibleText(page.getByRole('region', { name: '资产汇总' }), /23,750\.00/);
  const trend = page.getByRole('group', { name: '走势区间' });
  const change = page.locator('.range-change .kpi-value');
  const annualized = page.getByRole('region', { name: '资产变化指标' });
  await trend.getByRole('button', { name: '90天', pressed: true }).waitFor();
  const original = await change.innerText(), full = await annualized.innerText();
  const line = page.getByLabel(/资产变化折线图/), bars = page.getByLabel(/每日变化柱形图/);
  const amounts = page.locator('.trend-amounts strong'), daily = page.locator('.daily-caption');
  const meta = page.locator('.asset-trend .trend-meta');
  const selectedDay = async () => (await meta.locator('span').first().innerText()).slice(5, 10);
  const dailyRange = async () => (await daily.locator('.daily-range').innerText()).match(/\d{2}\/\d{2}(?!\/)/g);
  const barCursor = () => bars.locator('line').evaluateAll(lines => lines.some(line => line.x1.baseVal.value === line.x2.baseVal.value));
  await line.press('Home');
  assert.deepEqual(await amounts.allTextContents(), ['19,300.00', '18,800.00', '500.00']);
  await visibleText(daily, /每日变化 —.*起始快照/);
  await line.press('ArrowRight');
  await visibleText(daily, /每日变化 —.*较 15 天前 \+1,650\.00/);

  // Only the last nine snapshots are consecutive. Their eight changes should fill the lower plot.
  const columns = bars.locator('.daily-columns rect');
  assert.equal(await columns.count(), 8);
  const plot = await bars.boundingBox(), first = await columns.first().boundingBox();
  const x = first.x + first.width / 2 - plot.x;
  assert.ok(x > 0 && x < plot.width / 8, '首个可比日应在柱图最左侧的日格内');
  await bars.click({ position: { x, y: first.y + first.height / 2 - plot.y } });
  await line.hover();
  assert.deepEqual(await amounts.allTextContents(), ['22,930.00', '22,430.00', '500.00']);
  assert.equal(await daily.locator('b').innerText(), '+165.00');
  assert.equal(await barCursor(), true);
  const firstDay = await selectedDay();

  // The fifth snapshot from the end includes the new $300 withdrawal as well as $165 of asset growth.
  await bars.press('End');
  const lastDay = await selectedDay();
  assert.deepEqual(await dailyRange(), [firstDay, lastDay]);
  for (let step = 0; step < 4; step++) await bars.press('ArrowLeft');
  assert.deepEqual(await amounts.allTextContents(), ['23,725.00', '22,925.00', '800.00']);
  assert.equal(await daily.locator('b').innerText(), '+465.00');
  assert.ok((await daily.innerText()).includes(await selectedDay()));
  await bars.press('Escape');
  assert.deepEqual(await amounts.allTextContents(), ['24,385.00', '23,585.00', '800.00']);

  await line.click({ position: { x: 4, y: 20 } });
  await bars.hover();
  await visibleText(daily, /起始快照/);
  assert.equal(await barCursor(), false, '上图固定在柱图区间之前时，不能高亮首根柱');
  await trend.getByRole('button', { name: '7天' }).click();
  await trend.getByRole('button', { name: '7天', pressed: true }).waitFor();
  assert.notEqual(await change.innerText(), original);
  assert.equal(await annualized.innerText(), full);
  assert.equal(await daily.locator('b').innerText(), '+165.00');
  assert.match(await meta.innerText(), / – /);
  await bars.press('Home');
  assert.deepEqual(await amounts.allTextContents(), ['23,260.00', '22,760.00', '500.00']);
  assert.equal(await daily.locator('b').innerText(), '+165.00');
  assert.deepEqual(await dailyRange(), [await selectedDay(), lastDay]);
  await page.setViewportSize(mobile);
  const ranges = await trend.boundingBox(), map = await composition.boundingBox();
  assert.ok(map.y > ranges.y + ranges.height);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const manual = page.getByRole('group', { name: '筛选资产' }).getByRole('button', { name: '手动维护' });
  await manual.click();
  await composition.getByRole('button', { name: '全部明细' }).click();
  assert.ok(await page.getByRole('region', { name: '资产明细' }).evaluate(element => document.activeElement === element));
  assert.equal(await manual.getAttribute('aria-pressed'), 'false');
  await page.reload();
  await trend.getByRole('button', { name: '7天', pressed: true }).waitFor();
  assert.equal(await manual.getAttribute('aria-pressed'), 'true');
});

test('每日变化保留中间缺日，选中无快照日时不借用邻日金额，方向键定位左右快照', async t => {
  const { page, panel } = await ledgerPage(t);
  await panel.getByRole('button', { name: '取消' }).click();
  await page.route('**/api/asset/history', async route => {
    const history = await (await route.fetch({ headers: { [READ_CACHE]: '' } })).json();
    history.trend.splice(-5, 1);
    await json(route, history);
  });
  await page.clock.fastForward(65_000);
  await visibleText(page.locator('.daily-legend'), /2 天无法计算/);
  const bars = page.getByLabel(/每日变化柱形图/), daily = page.locator('.daily-caption');
  const amounts = page.locator('.trend-amounts strong');
  // Of the eight calendar slots, the fourth is absent and the fifth spans two days.
  const first = await bars.locator('.daily-columns rect').first().boundingBox();
  const last = await bars.locator('.daily-columns rect').last().boundingBox();
  const absent = first.x + first.width / 2 + (last.x - first.x) * 3 / 7;
  const box = await bars.boundingBox();
  for (const key of ['ArrowLeft', 'ArrowRight']) {
    await bars.click({ position: { x: absent - box.x, y: 24 } });
    await visibleText(daily, /无快照/);
    assert.deepEqual(await amounts.allTextContents(), ['—', '—', '—']);
    await bars.press(key);
    assert.equal(await amounts.first().innerText(), key === 'ArrowLeft' ? '23,260.00' : '23,890.00');
  }
  await visibleText(daily, /每日变化 —.*较 2 天前 \+630\.00/);
});

test('资产自动同步未结束时恢复焦点，下一轮仍按最初的分钟周期触发', async t => {
  const { page, panel } = await ledgerPage(t);
  await panel.getByRole('button', { name: '取消' }).click();
  const held = await nextRequest(page, '**/api/asset/sync');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const first = await held.taken;
  await page.clock.fastForward(50_000);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.fastForward(5_000);
  await first.fulfill({ json: {} });
  await page.getByRole('button', { name: '刷新资产' }).waitFor();
  const next = page.waitForResponse(r => r.url().endsWith('/api/asset/sync'));
  await page.clock.fastForward(6_000);
  await next;
});

test('刷新末笔金额时，两图保留键盘选中的可比日', async t => {
  const { page, panel } = await ledgerPage(t);
  await panel.getByRole('button', { name: '取消' }).click();
  const bars = page.getByLabel(/每日变化柱形图/);
  await bars.press('Home');
  await bars.press('ArrowRight');
  const total = page.locator('.trend-amounts strong').first();
  assert.equal(await total.innerText(), '23,095.00');
  await page.route('**/api/asset/history', async route => {
    const history = await (await route.fetch({ headers: { [READ_CACHE]: '' } })).json();
    const last = history.trend.at(-1);
    last.held += 1000;
    last.adjusted += 1000;
    await json(route, history);
  });
  await page.clock.fastForward(65_000);
  await visibleText(page.locator('.range-change .kpi-sub'), /\+6,085\.00/);
  assert.equal(await total.innerText(), '23,095.00');
  await bars.press('ArrowRight');
  assert.equal(await total.innerText(), '23,260.00');
  await bars.press('End');
  assert.equal(await total.innerText(), '25,385.00');
});

test('导入个人账本后，即使导入时间不变、历史失败，也不混显旧示例变化率与曲线', async t => {
  const { page, panel } = await ledgerPage(t);
  const trend = page.getByRole('group', { name: '走势区间' });
  await trend.waitFor();
  assert.match(await page.locator('.range-change .kpi-value').innerText(), /%/);
  await panel.getByLabel(/原表导入文件/).setInputFiles({ name: 'ledger.json', mimeType: 'application/json', buffer: Buffer.from('{"fixture":true}') });
  await visibleText(panel, /合成账本/);
  const path = '**/api/asset/history';
  await page.route(path, route => json(route, { error: '历史暂不可用' }, 503));
  await panel.getByRole('button', { name: '导入并保留已有修改' }).click();
  await page.getByText('原表已导入，旧数据已自动备份').waitFor();
  await visibleText(page.locator('.page-footer'), /源自《资产统计.xlsx》/);
  await page.getByText(/历史记录读取失败/).first().waitFor();
  assert.equal(await trend.count(), 0);
  assert.equal(await page.locator('.range-change').count(), 0);
  assert.equal(await page.getByRole('region', { name: '资产变化指标' }).count(), 0);
  await page.unroute(path);
  await page.clock.fastForward(65_000);
  await trend.waitFor();
  assert.match(await page.locator('.range-change .kpi-value').innerText(), /%/);
});

test('另一窗口导入后个人历史先到，示例账本不显示个人历史，待账本更新后恢复', async t => {
  const { page, personal } = await ledgerPage(t);
  const trend = page.getByRole('group', { name: '走势区间' });
  await trend.waitFor();
  const oldRate = await page.locator('.range-change .kpi-value').innerText();
  const held = await nextRequest(page, '**/api/asset/ledger');
  await page.route('**/api/asset/history', async route => {
    const history = await (await route.fetch({ headers: { [READ_CACHE]: '' } })).json();
    const last = history.trend.at(-1);
    last.held += 4_000;
    last.adjusted += 4_000;
    await json(route, history);
  });
  personal(true);
  const updated = page.waitForResponse(response => response.url().endsWith('/api/asset/history'));
  await page.clock.fastForward(60_100);
  const ledger = await held.taken;
  const history = await (await updated).json();
  const newLedger = await (await ledger.fetch({ headers: { [READ_CACHE]: '' } })).json();
  assert.equal(history.importedAt, newLedger.importedAt);
  assert.equal(history.dataKind, 'personal');
  await page.getByText(/账本已变更，等待匹配的历史记录/).first().waitFor();
  await visibleText(page.locator('.page-footer'), /示例账本/);
  assert.equal(await trend.count(), 0);
  assert.equal(await page.locator('.range-change').count(), 0);
  await json(ledger, newLedger);
  await visibleText(page.locator('.page-footer'), /源自《资产统计.xlsx》/);
  await trend.waitFor();
  assert.notEqual(await page.locator('.range-change .kpi-value').innerText(), oldRate);
});

test('账本来源切换后，即使期次编号相同也关闭原来的快照明细', async t => {
  const { page, personal } = await ledgerPage(t);
  await page.getByRole('button', { name: /历史记录/ }).first().click();
  const select = page.getByRole('button', { name: '查看明细', exact: true }).first();
  await select.click();
  const detail = page.locator('.period-detail');
  await detail.locator('table').first().waitFor();
  assert.equal(await select.getAttribute('aria-pressed'), 'true');
  personal(true);
  await hidden(page, true);
  await hidden(page, false);
  await visibleText(page.locator('.page-footer'), /源自《资产统计.xlsx》/);
  await select.waitFor();
  assert.equal(await detail.count(), 0);
  assert.equal(await select.getAttribute('aria-pressed'), 'false');
});

const periodPath = /\/api\/asset\/period\?/;
for (const status of [200, 409]) {
  test(`#210 同毫秒重导入，P1 明细先到（${status}）时拒绝混显并重新读取账本`, async t => {
    const { page, store, replace, select, detail } = await reimportPage(t);
    const a = await store.state();
    await page.getByRole('button', { name: /历史记录/ }).first().click();
    const held = await nextRequest(page, periodPath);
    await select('原表 P1').click();
    const request = await held.taken, url = new URL(request.request().url());
    assert.equal(url.searchParams.get('id'), 'P1');
    assert.equal(url.searchParams.get('generation'), a.generation);
    await visibleText(detail, /2026-09-01[\s\S]*1,234\.00/);
    replace();
    const b = await store.state();
    assert.equal(b.importedAt, a.importedAt);
    assert.equal(b.dataKind, a.dataKind);
    assert.notEqual(b.generation, a.generation);
    // Force the wrong generation's successful response to exercise the client independently of the HTTP guard.
    if (status === 200) url.searchParams.set('generation', b.generation);
    const response = await request.fetch({ url: url.href, headers: { [READ_CACHE]: '' } });
    assert.equal(response.status(), status);
    const body = await response.json();
    if (status === 200) {
      assert.equal(body.generation, b.generation);
      assert.equal(body.rows[0].project, '乙账本钱包');
    }
    const release = Promise.withResolvers();
    await page.route(/\/api\/asset\/(state|ledger|history)$/, async route => { await release.promise; await route.continue(); });
    try {
      await json(request, body, status);
      await visibleText(page.locator('.asset-desk'), /账本已变更|乙账本钱包|这份记录没有保存资产明细/);
      assert.equal(await detail.count(), 0);
      await page.getByText(/账本已变更/).first().waitFor();
    } finally { release.resolve(); }
    await visibleText(page.getByRole('row').filter({ hasText: '原表 P1' }), /2026-10-01[\s\S]*8,765\.00/);
    await select('原表 P1').click();
    await visibleText(detail, /乙账本钱包/);
    assert.match(await detail.innerText(), /2026-10-01[\s\S]*8,765\.00/);
  });
}

test('#210 新账本先到，旧 P1 迟到、快速切换和关闭都不能恢复旧明细', async t => {
  const { page, replace, select, detail } = await reimportPage(t);
  await page.getByRole('button', { name: /历史记录/ }).first().click();
  const holdP1 = async () => {
    const held = await nextRequest(page, periodPath);
    await select('原表 P1').click();
    const request = await held.taken;
    const response = await request.fetch({ headers: { [READ_CACHE]: '' } });
    assert.equal(response.status(), 200);
    const snapshot = await response.json();
    return async () => {
      await lateReply(request, snapshot);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
  };
  const replyA = await holdP1();
  replace();
  await page.getByRole('button', { name: '刷新资产' }).click();
  await visibleText(page.getByRole('row').filter({ hasText: '原表 P1' }), /2026-10-01/);
  assert.equal(await detail.count(), 0);
  await replyA();
  assert.equal(await select('原表 P1').getAttribute('aria-pressed'), 'false');
  const replyB = await holdP1();
  await select('原表 P2').click();
  await detail.locator('table').waitFor();
  await replyB();
  assert.match(await detail.innerText(), /原表 P2[\s\S]*冷钱包/);
  const replyClosed = await holdP1();
  await detail.getByRole('button', { name: '关闭' }).click();
  await replyClosed();
  assert.equal(await detail.count(), 0);
});

test('#210 已知空明细、找不到记录和未导入分别提示', async t => {
  const { page, select, detail } = await reimportPage(t);
  await page.getByRole('button', { name: /历史记录/ }).first().click();
  const state = detail.locator('.period-state');
  await select('导入前示例记录').click();
  await visibleText(state, /这份记录没有保存资产明细/);
  await page.route(periodPath, route => json(route, { code: 'not_found', message: '未找到记录' }, 404), { times: 1 });
  await select('原表 P2').click();
  await visibleText(state, /未找到记录/);
  await page.route(periodPath, route => json(route, { imported: false, importedAt: null, generation: null, id: 'P1', rows: [] }), { times: 1 });
  await select('原表 P1').click();
  await visibleText(state, /尚未导入资产账本/);
});

test('新状态先到且新账本仍在读取，迟到的旧保存成功不能取消新读取或提示已保存', async t => {
  const { page, store, replace } = await reimportPage(t);
  const form = page.getByRole('region', { name: '编辑 出金' });
  await page.getByRole('button', { name: '编辑 出金 出金' }).click();
  await form.getByLabel('数量').fill('999');
  const held = await nextRequest(page, '**/api/asset/assets/edit');
  await form.getByRole('button', { name: '保存修改' }).click();
  const save = await held.taken;
  const old = await save.fetch();
  assert.equal(old.status(), 200);
  replace();
  const next = await store.ledger();
  const release = Promise.withResolvers();
  let extraStateReads = 0;
  await page.route('**/api/asset/ledger', async route => {
    await release.promise;
    await lateReply(route, next);
  });
  try {
    await hidden(page, true);
    await hidden(page, false);
    await form.waitFor({ state: 'detached' });
    page.on('request', req => { if (req.url().endsWith('/api/asset/state')) extraStateReads++; });
    await json(save, await old.json());
    await page.getByRole('button', { name: '刷新资产', disabled: false }).waitFor();
    assert.equal(await page.locator('.saved-notice').count(), 0);
  } finally { release.resolve(); }
  await visibleText(page.locator('.page-footer'), /起始持仓 2026-10-01/);
  assert.equal(extraStateReads, 0, '迟到应答不触发新一轮页面读取');
  await page.getByRole('button', { name: '编辑 出金 出金' }).click();
  assert.equal(await form.getByLabel('数量').inputValue(), '8765');
});

test('旧同步失败迟于新账本返回，不把旧错误显示在新账本上', async t => {
  const { page, replace } = await reimportPage(t, true);
  const held = await nextRequest(page, '**/api/asset/sync');
  await page.getByRole('button', { name: '刷新资产' }).click();
  const sync = await held.taken;
  replace();
  await page.clock.fastForward(61_000);
  await visibleText(page.locator('.page-footer'), /起始持仓 2026-10-01/);
  await json(sync, { message: '甲账本同步错误' }, 503);
  await page.getByRole('button', { name: '刷新资产', disabled: false }).waitFor();
  assert.equal(await page.getByText(/甲账本同步错误/).count(), 0);
});

test('旧标签页的 row-6 草稿保存返回 409，重读或主动刷新切代都关闭编辑', async t => {
  const { page, store, replace } = await reimportPage(t);
  const edit = page.getByRole('button', { name: '编辑 出金 出金' });
  const form = page.getByRole('region', { name: '编辑 出金' });
  const quantity = form.getByLabel('数量');
  const a = await store.state();
  await edit.click();
  await quantity.fill('999');
  replace();
  const saved = page.waitForResponse(res => res.url().endsWith('/api/asset/assets/edit'));
  await form.getByRole('button', { name: '保存修改' }).click();
  const response = await saved;
  assert.equal(response.status(), 409);
  assert.equal((await response.json()).code, 'reimported');
  assert.deepEqual(response.request().postDataJSON(), { generation: a.generation, id: 'row-6', quantity: 999, price: 1 });
  await visibleText(page.getByRole('alert'), /资产账本刚被重新导入/);
  await visibleText(page.locator('.page-footer'), /起始持仓 2026-10-01/);
  await form.waitFor({ state: 'detached' });
  assert.equal((await store.ledger()).ledger.assets.find(row => row.id === 'row-6').value, 8_765);
  await edit.click();
  assert.equal(await quantity.inputValue(), '8765');
  await quantity.fill('888');
  replace(false);
  await page.getByRole('button', { name: '刷新资产' }).click();
  await visibleText(page.locator('.page-footer'), /起始持仓 2026-09-01/);
  await form.waitFor({ state: 'detached' });
  await edit.click();
  assert.equal(await quantity.inputValue(), '1234');
});

test('#62 连选文件时忽略迟到的文件读取及服务端预览，只导入最后一份', async t => {
  const { page, panel, calls, generation } = await ledgerPage(t);
  const input = panel.getByLabel(/原表导入文件/), apply = panel.getByRole('button', { name: /导入并保留已有修改|正在处理/ });
  const file = name => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ file: name })) });
  const bodies = [];
  page.on('request', req => { if (req.url().endsWith('/api/asset/import')) bodies.push(req.postDataJSON()); });
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      if (this.name === 'first.json') await new Promise(resolve => { window.releaseFileRead = resolve; });
      return read.call(this);
    };
  });
  await input.setInputFiles(file('first.json'));
  const held = await nextRequest(page, '**/api/asset/import');
  await input.setInputFiles(file('second.json'));
  const second = await held.taken;
  assert.equal(second.request().postDataJSON().source.file, 'second.json');
  await page.evaluate(() => window.releaseFileRead());
  await input.setInputFiles(file('last.json'));
  assert.ok(await apply.isDisabled());
  await second.continue();
  await visibleText(panel.locator('.import-summary strong'), /^last\.json$/);
  await apply.click();
  await page.getByText('原表已导入，旧数据已自动备份').waitFor();
  assert.deepEqual(bodies, [
    { generation, source: { file: 'second.json' }, apply: false },
    { generation, source: { file: 'last.json' }, apply: false },
    { generation, source: { file: 'last.json' }, apply: true, fingerprint: 'last.json' },
  ]);
  assert.equal(calls.apply, 1);
});

test('#62 读文件期间另一表单开始保存，提示重选并可恢复预览', async t => {
  const { page, panel } = await ledgerPage(t);
  const input = panel.getByLabel(/原表导入文件/);
  const file = { name: 'slower.json', mimeType: 'application/json', buffer: Buffer.from('{"file":"slower.json"}') };
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = read;
      await new Promise(resolve => { window.releaseFileRead = resolve; });
      return read.call(this);
    };
  });
  await page.getByRole('button', { name: '人民币汇率详情与备用设置' }).click();
  await input.setInputFiles(file);
  const held = await nextRequest(page, '**/api/asset/fx');
  await page.getByRole('button', { name: '临时使用此汇率' }).click();
  const rate = await held.taken;
  await page.evaluate(() => window.releaseFileRead());
  await visibleText(panel.getByRole('alert'), /保存完成后重新选择文件/);
  await json(rate, {});
  await input.setInputFiles(file);
  await visibleText(panel.locator('.import-summary strong'), /^slower\.json$/);
});

test('#62 导入分块丢失也能取消并恢复自动同步', async t => {
  const { page, calls } = await ledgerPage(t, true);
  const notice = page.getByRole('alert').filter({ hasText: '原表导入面板加载失败' });
  await notice.waitFor();
  const before = calls.sync;
  await page.clock.fastForward(60_000);
  assert.equal(calls.sync, before);
  await notice.getByRole('button', { name: '取消' }).click();
  const resumed = page.waitForResponse(res => res.url().endsWith('/api/asset/sync'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await resumed;
  assert.equal(calls.sync, before + 1);
});

test('#62 StrictMode 资产面板在取消、切页签、连接入口、示例消失及重挂后恢复一次同步', async t => {
  const { page, calls, panel, open, personal } = await ledgerPage(t);
  for (const leave of ['cancel', 'tab', 'connection', 'personal', 'unmount']) {
    const before = calls.sync;
    await page.clock.fastForward(60_000);
    await page.clock.runFor(100);
    assert.equal(calls.sync, before, leave + ' while open');
    if (leave === 'cancel') await panel.getByRole('button', { name: '取消' }).click();
    if (leave === 'tab') await page.getByRole('button', { name: /历史记录/ }).first().click();
    if (leave === 'connection') await page.locator('.sync-panel button.connection-row').first().click();
    if (leave === 'personal') {
      personal(true);
      await page.clock.fastForward(60_000);
    }
    if (leave === 'unmount') await page.getByRole('button', { name: 'mount' }).click();
    await panel.waitFor({ state: 'detached' });
    if (leave === 'unmount') {
      await page.clock.fastForward(60_000);
      assert.equal(calls.sync, before);
      const resumed = page.waitForResponse(res => res.url().endsWith('/api/asset/sync') && res.ok());
      await page.getByRole('button', { name: 'mount' }).click();
      await resumed;
    } else {
      const next = page.waitForResponse(res => res.url().endsWith('/api/asset/sync'));
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await next;
    }
    await page.getByRole('button', { name: '刷新资产' }).waitFor();
    assert.equal(calls.sync, before + 1, leave + ' releases sync exactly once');
    await page.getByRole('button', { name: '资产总览', exact: true }).click();
    if (leave === 'personal') { personal(false); await page.clock.fastForward(60_000); }
    if (leave !== 'unmount') { await open.click(); await panel.waitFor(); }
  }
  assert.equal(calls.apply, 0);
  const read = await nextRequest(page, '**/api/asset/sync');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const pending = await read.taken;
  const failed = page.waitForEvent('requestfailed', req => req === pending.request());
  await page.getByRole('button', { name: 'mount' }).click();
  await failed;
  await pending.abort();
});

test('#62 坏预览和超时不重读账本，可重选同一文件；应用撤销旧读取且只导入一次', async t => {
  const { page, calls, panel } = await ledgerPage(t);
  const input = panel.getByLabel(/原表导入文件/);
  const file = { name: 'ledger.json', mimeType: 'application/json', buffer: Buffer.from('{"fixture":true}') };
  const path = '**/api/asset/import';
  const reads = calls.ledger;
  await page.route(path, route => route.fulfill({ status: 200, contentType: 'application/json', body: '{' }), { times: 1 });
  await input.setInputFiles(file);
  await visibleText(panel.getByRole('alert'), /未收到预览结果/);
  assert.equal(await input.inputValue(), '');
  assert.equal(calls.ledger, reads);
  await page.route(path, route => json(route, { preview: true, summary: {}, fingerprint: 'fixture' }), { times: 1 });
  const invalid = page.waitForResponse(res => res.url().endsWith('/api/asset/import'));
  await input.setInputFiles(file);
  await invalid;
  await visibleText(panel.getByRole('alert'), /未收到预览结果/);
  assert.ok(await panel.getByRole('button', { name: '导入并保留已有修改' }).isDisabled());
  assert.equal(calls.ledger, reads);
  const held = await nextRequest(page, path);
  await input.setInputFiles(file);
  const request = await held.taken;
  await hidden(page, true);
  await page.clock.fastForward(60_010);
  await visibleText(panel.getByRole('alert'), /预览超时/);
  assert.equal(calls.ledger, reads);
  await request.abort();
  const oldRead = await nextRequest(page, '**/api/asset/ledger');
  await hidden(page, false);
  const stale = await oldRead.taken;
  const snapshot = await stale.fetch({ headers: { [READ_CACHE]: '' } });
  await input.setInputFiles(file);
  await visibleText(panel, /合成账本/);
  const applied = page.waitForResponse(res => res.url().endsWith('/api/asset/import') && res.request().postDataJSON().apply);
  await panel.getByRole('button', { name: '导入并保留已有修改' }).click();
  assert.equal((await applied).status(), 200);
  await page.getByText('原表已导入，旧数据已自动备份').waitFor();
  await lateReply(stale, await snapshot.json());
  await visibleText(page.locator('.page-footer'), /源自《资产统计.xlsx》/);
  assert.equal(calls.apply, 1);
  assert.equal(await panel.count(), 0);
});

for (const [label, size] of [['桌面', viewport], ['窄屏', mobile]]) {
  test(`EVM 钱包 Key 与地址全流程，${label} ${size.width} 无横向溢出且不回显秘密材料`, async t => {
    const { page, panel, store, clock, setEthValue, setNextError } = await evmPage(t, size);
    const address = '0x0000000000000000000000000000000000001234';
    const noOverflow = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `viewport ${size.width}`);

    assert.ok(await panel.getByRole('button', { name: '立即更新' }).isDisabled());
    await panel.getByRole('button', { name: '保存 Zerion Key' }).click();
    await panel.locator('input[type=password]').fill('fail-demo-key');
    await panel.getByRole('button', { name: '验证并保存' }).click();
    await visibleText(panel.getByRole('alert'), /Zerion API Key 无效/);
    await panel.locator('input[type=password]').fill('demo-valid-key');
    await panel.getByRole('button', { name: '验证并保存' }).click();
    await panel.getByRole('button', { name: '更换 Zerion Key' }).waitFor();
    assert.equal(await panel.locator('input[type=password]').count(), 0);
    assert.ok(await panel.getByRole('button', { name: '立即更新' }).isDisabled());

    await panel.getByRole('button', { name: '添加地址' }).click();
    await panel.getByRole('textbox', { name: '地址名称', exact: true }).fill('主钱包');
    await panel.getByRole('textbox', { name: /钱包地址/ }).fill(address);
    await panel.getByRole('button', { name: '读取并添加' }).click();
    await visibleText(panel, /\$ 10,660\.00 USD/);
    await visibleText(panel, /地址尾号 1234/);
    await noOverflow();

    // Anti-spam cooldown right after adding; then single-wallet refresh and refresh-all both update the balance.
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await visibleText(panel.getByRole('alert'), /该地址刚刚更新过/);
    clock.at += 11_000;
    setEthValue(5_000);
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await visibleText(panel, /\$ 11,160\.00 USD/);
    clock.at += 11_000;
    setEthValue(6_000);
    await panel.getByRole('button', { name: '立即更新', exact: true }).click();
    await visibleText(panel, /\$ 12,160\.00 USD/);
    // When Zerion fails during manual refresh (HTTP 200 with wallet error), show the error and do not flash green success.
    clock.at += 11_000;
    setNextError(new ZerionError('network'));
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await visibleText(panel, /请求未完成或超时/);
    assert.equal(await page.locator('.saved-notice').count(), 0);
    await noOverflow();
    assert.ok(!(await page.locator('body').innerHTML()).includes('demo-valid-key'));
    assert.ok(!(await page.locator('body').innerHTML()).includes(address));

    await page.getByRole('button', { name: '资产总览', exact: true }).click();
    await page.getByRole('button', { name: '查看 EVM 钱包 资产' }).click();
    const detail = await page.locator('.asset-desk').innerText();
    assert.match(detail, /-500\.00/);
    assert.match(detail, /NOPRICE/);
    assert.match(detail, /未估值/);

    await page.getByRole('button', { name: /交易所连接/ }).first().click();
    await panel.getByRole('button', { name: '改名' }).click();
    await panel.getByRole('textbox', { name: '地址名称', exact: true }).fill('冷钱包 A');
    await panel.getByRole('button', { name: '保存名称' }).click();
    await panel.getByRole('heading', { name: '冷钱包 A', exact: true }).waitFor();
    const renamed = await store().ledger();
    assert.equal(renamed.evmWallets.wallets[0].name, '冷钱包 A');
    assert.ok(renamed.ledger.assets.find(asset => asset.mode === 'evm-wallet').details.every(line => line.account.startsWith('冷钱包 A / ')));

    clock.at += 11_000;
    setNextError(new ZerionError('rate-limited'));
    await panel.getByRole('button', { name: '立即更新' }).click();
    await visibleText(panel, /已同步 · 按链汇总/);
    await visibleText(panel, /\$ 12,180\.00 USD/);
    await noOverflow();
    clock.at += 11_000;
    setNextError(new ZerionError('quota-exhausted', 3_600_000));
    await panel.getByRole('button', { name: '更新', exact: true }).click();
    await visibleText(panel, /所有地址暂停读取至/);
    await visibleText(panel, /当日请求额度已用完/);
    assert.doesNotMatch(await panel.innerText(), /下一轮同步/);
    assert.ok(await panel.getByRole('button', { name: '立即更新' }).isDisabled());
    assert.ok(await panel.getByRole('button', { name: '更新', exact: true }).isDisabled());
    assert.ok(await panel.getByRole('button', { name: '添加地址' }).isDisabled());
    await noOverflow();
    await panel.getByRole('button', { name: '更换 Zerion Key' }).click();
    await panel.getByRole('button', { name: '删除 Key 并保留估值' }).click();
    await visibleText(panel, /已断开 · 保留旧值/);
    assert.ok(await panel.getByRole('button', { name: '添加地址' }).isDisabled());
    assert.ok(await panel.getByRole('button', { name: '立即更新', exact: true }).isDisabled());
    assert.ok(await panel.getByRole('button', { name: '更新', exact: true }).isDisabled());
    assert.equal((await store().ledger()).ledger.assets.find(asset => asset.mode === 'evm-wallet').value, 12_180);

    await panel.getByRole('button', { name: '删除地址' }).click();
    await panel.getByRole('button', { name: '确认删除' }).click();
    await panel.getByRole('heading', { name: '冷钱包 A', exact: true }).waitFor({ state: 'detached' });
    const removed = await store().ledger();
    assert.equal(removed.evmWallets.wallets.length, 0);
    assert.ok(!removed.ledger.assets.some(asset => asset.mode === 'evm-wallet'));
    await noOverflow();

    // A 429 during the very first add must refresh the shared cooldown, even with no saved wallet.
    await panel.getByRole('button', { name: '保存 Zerion Key' }).click();
    await panel.locator('input[type=password]').fill('demo-valid-key');
    await panel.getByRole('button', { name: '验证并保存' }).click();
    await panel.getByRole('button', { name: '添加地址' }).click();
    await panel.getByRole('textbox', { name: '地址名称', exact: true }).fill('待添加');
    await panel.getByRole('textbox', { name: /钱包地址/ }).fill(address);
    setNextError(new ZerionError('month-exhausted', 2 * 86_400_000));
    await panel.getByRole('button', { name: '读取并添加' }).click();
    await visibleText(panel.getByRole('alert'), /本月请求额度已用完.*地址未添加/);
    await visibleText(panel, /所有地址暂停读取至/);
    assert.ok(await panel.getByRole('button', { name: '读取并添加' }).isDisabled());
    assert.ok(await panel.getByRole('button', { name: '添加地址' }).isDisabled());
    assert.equal((await store().ledger()).evmWallets.wallets.length, 0);
    await noOverflow();
  });
}
});
