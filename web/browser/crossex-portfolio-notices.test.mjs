import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pairKey, PAIR_PRESETS } from '../../src/crossex/pair.ts';
import { priceStepMs } from '../../src/crossex/price-window.ts';
import { hidden, mobile, viewport } from './fixture.mjs';
import { desk, cxTask, cxView, cxRecord, layout } from './crossex-fixture.mjs';

const [binance] = PAIR_PRESETS;

async function noticeHost(page) {
  await page.route('**/api/host', route => route.fulfill({ json: {
    generatedAt: Date.now(), cpu: { usagePercent: 12, cores: 4, loadAverage: [0.2, 0.2, 0.2] },
    memory: { totalBytes: 8e9, availableBytes: 5e9, usedBytes: 3e9, usedPercent: 37.5, swap: null },
    disks: [{ id: 'data', label: '数据盘', totalBytes: 100e9, availableBytes: 70e9, usedBytes: 30e9, usedPercent: 30 }],
    uptimeSeconds: 3600, process: { rssBytes: 1e8, heapUsedBytes: 5e7, uptimeSeconds: 3600, loopDelayMs: null },
    connections: [],
  } }));
}

async function noticeShot(page, label) {
  const name = 'notice-' + label + '-' + page.viewportSize().width;
  await layout(page, name);
  if (process.env.TP_CROSSEX_NOTICE_DIR) {
    await page.screenshot({ path: process.env.TP_CROSSEX_NOTICE_DIR + '/' + name + '.png', caret: 'initial' });
  }
}

test('CrossEx 同户冲突显示未分仓读数，PEPE 暂停时只读切到 MAGMA，1280 / 390', { timeout: 30000 }, async t => {
  const { page, open, button, orders } = await desk(t);
  await noticeHost(page);
  const pepe = {
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1000',
  };
  const magma = {
    legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_MAGMA_USDT', side: 'LONG' },
    legB: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_MAGMA_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1',
  };
  const error = 'CrossEx 组合委托身份或成交证据冲突，请按原号核实';
  const writes = [];
  page.on('request', req => { if (req.method() === 'POST' && req.url().includes('/api/trade-requests/')) writes.push(req.url()); });
  let phase = 'evidence';
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now, at = now - 30000;
    const job = { id: 'paused-pepe', status: 'paused', pending: null, done: '793000', startOwned: '8667000',
      batches: 17, createdAt: at - 3600000, updatedAt: at, validUntil: at + 3600000, lastOrders: [],
      message: '同一进度自动恢复 40 次仍未通过，已停止自动恢复，请人工核对后继续',
      pushChecks: [{ at, reason: '同一进度自动恢复 40 次仍未通过', result: '已停止自动恢复，转人工核对' },
        { at: at - 3000, reason: '自动恢复时，账户查询超时', result: '继续自动复查' }],
      plan: { pair: pepe, short: 'OKX', action: 'open', qty: '12000000', slice: '50000', mode: 'maker', makerLeg: 'B',
        hedgeOrderType: 'market', intervalSec: 2, capital: '50000', gateLeverage: '25', shortLeverage: '18', spreadBps: '1',
        slippageBps: '10', feeBps: '7.5', dividend: '0' } };
    const row = { pair: pepe, key: pairKey(pepe), revision: 7, ownedA: '9460000', ownedB: '-9460000000',
      saved: true, reservedUsd: '0', exposureUsd: null, pnlUsd: null, at: now, spreadBps: null, pending: false,
      residual: false, adl: false, rebalance: false, job, notice: '本组账本两腿配比一致，实仓归属待核。' };
    const other = { ...row, pair: magma, key: pairKey(magma), job: null, notice: '原号待核',
      ownedA: '137', ownedB: '-138', pending: true, residual: true };
    s.portfolio.pairs = [row, other];
    if (pairKey(s.activePair) === row.key) {
      for (const [quote, price] of [[s.market.gate, '0.0033803'], [s.market.short, '0.0000033795']]) {
        Object.assign(quote, { mark: price, ask: price, bid: price, asks: [[price, '50000000']], bids: [[price, '50000000']] });
      }
      Object.assign(s, { revision: row.revision, notice: row.notice, ownedPair: pepe, job, account: null,
        accountError: error, leverageBlocked: error, historyLoaded: true,
        ownedBySymbol: { [pepe.legA.symbol]: row.ownedA, [pepe.legB.symbol]: row.ownedB },
        portfolioConflict: { pairKey: row.key, at: phase === 'expired' ? now - 6000 : now, equity: '5100.34',
          qtyA: '9459000', qtyB: row.ownedB, ...(phase === 'ambiguous' ? { reason: phase } : { reason: 'evidence', peerKey: other.key }) } });
    }
    await route.fulfill({ json: s });
  });
  await open();
  const task = page.locator('.cx-progress'), board = page.locator('.cx-workbench');
  const banner = page.locator('.cx-desk > .callout.error');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    if (size === mobile) {
      await button('切换组合').click();
      await board.locator('.cxw-summary').filter({ hasText: '1000PEPE' }).click();
    }
    await banner.getByText(/Bybit MAGMA.*Binance MAGMA/).waitFor();
    assert.match(await banner.innerText(), /全户快照.*5,100.34 USD/);
    assert.match(await board.locator('.cxw-top').innerText(), /归属待核/);
    if (size === viewport) assert.match(await board.locator('.cxw-top').innerText(), /可用保证金\s*—/);
    await cxView(page, '总览');
    await board.getByRole('table', { name: '双腿持仓' }).getByText('全户 +9,459,000 1000PEPE').waitFor();
    await board.getByText('实仓归属待核，暂不能估算本组收益').first().waitFor();
    if (size === viewport) {
      await button('收益明细').click();
      await board.locator('.cxw-income').getByText('实仓归属待核，暂不能估算本组收益').waitFor();
      await noticeShot(page, 'peer-income');
    }
    await cxTask(page);
    await task.getByText(/上次自动复查.*账户查询超时/).waitFor();
    assert.equal(await task.getByText('全户实仓', { exact: true }).count(), 2);
    assert.match(await task.locator('.cx-legs').innerText(), /\+9,460,000 1000PEPE[\s\S]*\+9,459,000 1000PEPE[\s\S]*-9,460,000,000 PEPE/);
    assert.doesNotMatch(await task.innerText(), /本模块 = 实仓|与本模块不一致/);
    assert.ok(await task.getByRole('button', { name: '继续执行' }).isDisabled());
    await page.evaluate(() => window.scrollTo(0, 0));
    await noticeShot(page, 'peer-conflict');
    await task.locator('.cx-legs').scrollIntoViewIfNeeded();
    await noticeShot(page, 'peer-positions');
    if (size === viewport) {
      phase = 'ambiguous';
      await button('刷新').click();
      await banner.getByText(/多笔委托的归属无法区分/).waitFor();
      assert.equal(await button('查看待核组合').count(), 0);
      phase = 'expired';
      await button('刷新').click();
      await banner.getByText(error).waitFor();
      assert.equal(await task.getByText('全户实仓').count(), 0);
      assert.doesNotMatch(await board.locator('.cxw-top').innerText(), /5,100/);
      phase = 'evidence';
      await button('刷新').click();
    }
    await button('查看待核组合').click();
    await board.locator('.cxw-pair').getByText('MAGMA/USDT').waitFor();
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
    assert.equal(await button('查看待核组合').count(), 0);
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(orders, []);
});

test('CrossEx 工作台通知区分 PEPE 挂单、旧杠杆回执、部分成交和同账户其他组，1280 / 390', { timeout: 45000 }, async t => {
  const { page, open, button, orders, flags } = await desk(t);
  await noticeHost(page);
  const pepe = {
    legA: { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_1000PEPE_USDT', side: 'LONG' },
    legB: { venue: 'OKX', symbol: 'OKX_FUTURE_PEPE_USDT', side: 'SHORT' },
    ratioMode: 'qty', ratio: '1000',
  };
  const notice = '两腿杠杆已核实，BINANCE_FUTURE_1000PEPE_USDT 25×，OKX_FUTURE_PEPE_USDT 18×';
  flags.priceHistory = (pair, minutes) => {
    const at = Date.now(), intervalMs = priceStepMs(minutes);
    const to = Math.floor(at / intervalMs) * intervalMs, from = to - minutes * 60000;
    const leg = (symbol, price) => ({ symbol, points: Array.from({ length: (to - from) / intervalMs }, (_, i) => ({
      time: from + (i + 1) * intervalMs,
      close: price * (1 + Math.sin(i / 5) / 1000 + (symbol === pepe.legB.symbol ? Math.sin(i / 3) / 10000 : 0)),
    })) });
    return { at, intervalMs, minutes, from, to, a: leg(pair.legA.symbol, 0.0038512), b: leg(pair.legB.symbol, 0.000003852) };
  };
  let phase = 'routine', binding = 'fixture-one', revision = 5, nextLeg;
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    const now = s.now;
    const a = { venue: 'BINANCE', symbol: pepe.legA.symbol, side: 'BUY', qty: '50000', price: '0.0038512' };
    const b = { venue: 'OKX', symbol: pepe.legB.symbol, side: 'SELL', qty: '50000000', price: '0.000003852' };
    const pending = { text: nextLeg ? 'cx-m-11111111-1111-4111-8111-111111111111' : 'cx-m-fixture-pepe',
      ...(nextLeg === 'A' ? a : b), tif: 'POC', orderType: 'LIMIT', reduceOnly: false };
    const job = { id: 'pepe-1', status: 'running', message: '盘口变化，已核清撤单，等待重挂',
      plan: { pair: pepe, short: 'OKX', action: 'open', qty: '340000000', slice: '50000', mode: 'maker', makerLeg: nextLeg ?? 'B',
        intervalSec: 30, capital: '50000', gateLeverage: '25', shortLeverage: '18', spreadBps: '1', slippageBps: '10',
        feeBps: '7.5', dividend: '0' },
      done: '2102000', batches: 43, updatedAt: now, createdAt: now - 1800000, validUntil: now + 60000,
      lastOrders: [], pending, nextAt: null };
    if (nextLeg) {
      const batch = '22222222-2222-4222-8222-222222222222', other = nextLeg === 'A' ? b : a;
      const first = nextLeg === 'A' ? 'BN 1000PEPE 多' : 'OKX PEPE 空', second = nextLeg === 'A' ? 'OKX PEPE 空' : 'BN 1000PEPE 多';
      const maker = { ...pending, text: 'cx-m-' + batch, id: '191', average: pending.price, filled: pending.qty,
        terminal: true, status: 'FILLED', at: now - 32000 };
      const hedge = { ...other, text: 'cx-i-' + batch + '-0123456789abcdef', id: '192', average: other.price, filled: other.qty,
        tif: 'IOC', reduceOnly: false, terminal: true, status: 'FILLED', at: now - 31000 };
      job.nextAt = now - 100;
      if (phase === 'complete') {
        job.message = '本批已完成（' + first + ' ' + maker.filled + ' / ' + second + ' ' + hedge.filled + '），等待下一批';
        job.lastOrders = [hedge, maker];
      } else {
        const status = phase === 'cancel' ? 'CANCELLED' : 'REJECT';
        job.message = first + ' 未成交（' + status + '），等待下一批';
        job.lastOrders = [{ ...maker, status, makerZero: phase === 'cancel' ? 'cancel' : 'touch', filled: '0', average: null }];
        if (phase === 'cancel') {
          job.lastOrders[0].makerCancel = 'priceGuard';
          job.makerStats = { since: now - 600000, settled: 887, withFill: 6, zeroCancelled: 881, samePrice: 418,
            zeroReasons: { chase: 500, priceGuard: 300, asset: 81 } };
        }
      }
    }
    const row = { pair: pepe, key: pairKey(pepe), revision: ++revision, ownedA: '2102000', ownedB: '-2102000000',
      saved: true, reservedUsd: '100', exposureUsd: '16200', pnlUsd: '12', at: now, spreadBps: '2.08',
      pending: true, residual: phase === 'residual', adl: false, rebalance: false, job, notice };
    const other = { ...row, pair: binance, key: pairKey(binance), job: null, notice: '调仓委托待核',
      ownedA: '0', ownedB: '0', spreadBps: null };
    s.bindingVersion = binding;
    s.portfolio.pairs = [row, other];
    if (pairKey(s.activePair) === row.key) {
      s.revision = row.revision;
      s.notice = phase === 'mixed' ? notice + '，另一腿待核' : notice;
      s.ownedPair = pepe;
      s.job = job;
      s.pendingId = phase === 'unknown' ? null : '2249543521423616';
      s.pendingPositive = phase === 'partial';
      s.pendingFill = phase === 'partial' ? '2000' : '0';
      s.pendingConflict = phase === 'conflict';
      s.ownedBySymbol = s.account.positionsBySymbol = { [pepe.legA.symbol]: row.ownedA, [pepe.legB.symbol]: row.ownedB };
      s.account.leverageBySymbol = { [a.symbol]: '25', [b.symbol]: '18' };
      s.account.openOrders = [{ ...pending, id: s.pendingId, filled: s.pendingFill, average: s.pendingPositive ? pending.price : null,
        status: s.pendingPositive ? 'PARTIALLY_FILLED' : 'OPEN', terminal: false, at: now }];
      if (nextLeg) {
        s.trades = [{ venue: pending.venue, text: 'koru-f-previous', id: '777', orderId: s.pendingId, qty: '3',
          price: '10', side: 'BUY', at: now - 120000 }];
        s.orders = [...job.lastOrders];
      }
      for (const [quote, leg, price] of [[s.market.gate, pepe.legA, '0.0038512'], [s.market.short, pepe.legB, '0.000003852']]) {
        Object.assign(quote, { symbol: leg.symbol, venue: leg.venue, mark: price, ask: price, bid: price,
          bids: [[price, '50000000']], asks: [[price, '50000000']] });
      }
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const blue = page.locator('.cx-desk > .callout.info').filter({ hasText: notice });
  const warning = board.locator('.cxw-attention');
  const select = async name => {
    if (page.viewportSize().width === mobile.width) await button('切换组合').click();
    await board.locator('.cxw-summary').filter({ hasText: name }).click();
  };
  const refresh = async () => {
    await Promise.all([page.waitForResponse(r => r.url().includes('/api/crossex/state?')), button('刷新').click()]);
    await board.locator('.cxw-connection[data-ready=true]').waitFor();
  };
  await open();
  await select('1000PEPE');
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await blue.waitFor();
    await board.locator('.cxw-title').getByText('1000PEPE / PEPE').waitFor();
    if (size === viewport) {
      await board.locator('.cxw-summary').getByText('挂单在途').waitFor();
      assert.match(await board.locator('.cxw-tabs').innerText(), /需关注\s*1/);
      assert.doesNotMatch(await board.locator('.cxw-title').innerText(), /已配平/);
    }
    await cxTask(page);
    await board.locator('.cx-leg-order').getByText('挂单在途').waitFor();
    assert.equal(await warning.count(), 0);
    await button('委托详情').click();
    await board.locator('.cx-job-detail').getByText(/cx-m-fixture-pepe.*2249543521423616/).waitFor();
    await button('委托详情').click();
    await cxView(page, '总览');
    await board.locator('.cxh-legend').getByText(/OKX 空/).waitFor();
    await page.evaluate(() => window.scrollTo(0, 0));
    await noticeShot(page, 'maker');
    await blue.getByRole('button', { name: '关闭提示' }).press('Enter');
    await blue.waitFor({ state: 'hidden' });
    await refresh();
    assert.equal(await blue.count(), 0);
    await page.locator('.cx-receipt summary').click();
    await page.locator('.cx-receipt p').getByText(notice).waitFor();
    await noticeShot(page, 'record');
    await page.locator('.cx-receipt summary').click();
    nextLeg = size === viewport ? 'A' : 'B';
    for (phase of ['complete', 'cancel', 'reject']) {
      await refresh();
      await cxTask(page);
      const progress = board.locator('.cx-progress');
      await button('任务记录').click();
      await progress.locator('.cx-job-detail').getByText(phase === 'complete' ? /本批已完成/ :
        phase === 'cancel' ? /未成交（CANCELLED）/ : /未成交（REJECT）/).waitFor();
      const stats = progress.getByRole('region', { name: '挂单成交与撤单原因' });
      if (phase === 'cancel') {
        await stats.getByText(/6 笔有成交.*0.68%/).waitFor();
        await stats.getByText(/881 笔.*相邻两笔同价的零成交撤单累计 418 对/).waitFor();
        await stats.getByText('挂价保护收紧 · 300 笔').waitFor();
        await stats.scrollIntoViewIfNeeded();
        await noticeShot(page, 'maker-stats');
      } else assert.equal(await stats.count(), 0);
      await button('任务记录').click();
      if (phase === 'reject') {
        await warning.waitFor();
        await progress.locator('.callout').getByText(/cx-m-11111111/).waitFor();
        assert.equal(await progress.locator('.callout').getByRole('button', { name: '关闭提示' }).count(), 0);
      } else {
        assert.equal(await warning.count(), 0);
        await progress.locator('.cx-leg-order').getByText('挂单在途').waitFor();
        assert.doesNotMatch(await progress.innerText(), /等待下一批/);
        await button('委托详情').click();
        await progress.locator('.cx-job-detail').getByText(/cx-m-11111111.*2249543521423616/).waitFor();
        if (phase === 'cancel') await progress.locator('.cx-job-detail').getByText('挂价保护收紧', { exact: true }).waitFor();
        await button('委托详情').click();
        await page.evaluate(() => window.scrollTo(0, 0));
        await noticeShot(page, 'next-' + phase);
      }
      await cxView(page, '总览');
    }
    nextLeg = undefined;
    phase = 'routine';
    await select('KORU');
    await warning.getByText(/调仓委托待核/).waitFor();
    assert.equal(await page.locator('.cx-receipt').count(), 0);
    await select('1000PEPE');
    await warning.waitFor({ state: 'hidden' });
    assert.equal(await blue.count(), 0);
    binding += '-changed';
    await refresh();
    await blue.getByRole('button', { name: '关闭提示' }).click();
    await blue.waitFor({ state: 'hidden' });
    for (phase of ['partial', 'unknown', 'residual', 'conflict']) {
      await refresh();
      await warning.waitFor();
      assert.doesNotMatch(await warning.innerText(), /杠杆已核实/);
      if (phase === 'residual') assert.match(await warning.innerText(), /残腿/);
      await cxTask(page);
      const detail = board.locator('.cx-progress .callout').filter({ hasText: 'cx-m-fixture-pepe' });
      await detail.waitFor();
      assert.equal(await detail.getByRole('button', { name: '关闭提示' }).count(), 0);
      if (phase === 'partial') assert.match(await detail.innerText(), /已知成交下限 2000/);
      if (phase === 'conflict') {
        assert.match(await detail.innerText(), /回报冲突/);
        await noticeShot(page, 'conflict');
      }
      await cxView(page, '总览');
    }
    phase = 'mixed';
    await refresh();
    const risk = page.locator('.cx-desk > .callout.warning').filter({ hasText: '另一腿待核' });
    await risk.waitFor();
    assert.equal(await risk.getByRole('button').count(), 0);
    phase = 'routine';
    binding += '-new';
    await refresh();
    await blue.waitFor();
  }
  assert.deepEqual(orders, []);
});

test('CrossEx 工作台通知遇连续账本竞争时只补读一次，超时和其他错误仍提示，1280 / 390', { timeout: 35000 }, async t => {
  const { page, open, button, orders } = await desk(t);
  await noticeHost(page);
  const changing = '任务或账户正在变化，等待最新现场';
  let error = '';
  const hits = [];
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    if (error) {
      s.account = null;
      s.accountError = s.leverageBlocked = s.historyError = error;
      s.historyLoaded = false;
      if (error === changing) hits.push(Date.now());
    }
    await route.fulfill({ json: s });
  });
  const board = page.locator('.cx-workbench');
  const connection = board.locator('.cxw-connection');
  const refresh = () => board.locator('.cxw-top').getByRole('button', { name: '刷新' }).click();
  const alert = page.locator('.cx-desk > .callout.error');
  await open();
  await connection.getByText('已连接').waitFor();
  await cxRecord(page, '历史委托');
  await board.getByText(/账户近期委托 0/).waitFor();
  await button('设置').click();
  const drawer = page.locator('.cxw-drawer');
  const close = drawer.getByRole('button', { name: '关闭面板' });
  await close.focus();
  const top = await page.evaluate(() => scrollY);
  error = changing;
  await connection.getByText('更新中').waitFor();
  assert.equal(await close.evaluate(b => b === document.activeElement), true);
  assert.equal(await page.evaluate(() => scrollY), top);
  await close.click();
  await board.getByText('正在更新账户与记录…').waitFor();
  assert.equal(await alert.count(), 0);
  assert.doesNotMatch(await board.innerText(), /任务或账户正在变化|历史读取失败|历史记录读取失败/);
  await button('本组合约').click();
  await board.getByText('正在更新账户与记录…').waitFor();
  assert.equal(await button('预览实盘开仓').isDisabled(), true);
  await noticeShot(page, 'updating');
  await page.setViewportSize(mobile);
  await cxView(page, '总览');
  await noticeShot(page, 'updating');
  await alert.filter({ hasText: changing }).waitFor({ timeout: 9000 });
  assert.equal(await page.getByText(changing).count(), 1);
  assert.ok(hits.length >= 2 && hits.length <= 5, '连续竞争只提前下一轮，不能反复快速重读');
  const gaps = hits.slice(1).map((at, i) => at - hits[i]);
  assert.ok(gaps[0] < 1700 && gaps.slice(1).every(ms => ms > 1200), '连续重读间隔（ms）' + gaps.join(', '));
  await noticeShot(page, 'expired');
  error = '';
  await refresh();
  await connection.getByText('已连接').waitFor();
  await alert.waitFor({ state: 'hidden' });
  error = changing + '，其他错误';
  await refresh();
  await alert.getByText(error).waitFor();
  assert.equal(await alert.getByRole('button').count(), 0);
  await page.setViewportSize(viewport);
  await noticeShot(page, 'error');
  assert.deepEqual(orders, []);
});

test('CrossEx 核仓一致只留在任务操作记录，刷新不占顶栏，残腿仍告警，1280 / 390', { timeout: 25000 }, async t => {
  const { page, open, button } = await desk(t);
  await noticeHost(page);
  const matched = '实仓与账本一致';
  const residual = matched + '（存在残腿）';
  let notice = matched;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, notice } });
  });
  const banner = page.locator('.cx-desk > .callout').filter({ hasText: matched });
  const record = page.locator('.cxw-task .cx-receipt');
  const drawer = page.locator('.cxw-drawer[data-sheet=settings]');
  await open();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await page.locator('.cxw-connection[data-ready=true]').waitFor();
    await cxView(page, '总览');
    assert.equal(await banner.count(), 0);
    await noticeShot(page, 'reconciled');
    await cxView(page, '任务');
    assert.equal(await record.getAttribute('open'), null);
    await record.getByText('操作记录').click();
    await record.getByText(matched, { exact: true }).waitFor();
    await record.getByText('操作记录').click();
    await button('设置').click();
    await drawer.waitFor();
    // 让轮询送达残腿告警，避免与即将被收起的面板争抢刷新按钮。
    notice = residual;
    await drawer.waitFor({ state: 'hidden' });
    await page.getByRole('alert').getByText(residual, { exact: true }).waitFor();
    assert.equal(await banner.getByRole('button', { name: '关闭提示' }).count(), 0);
    assert.equal(await record.count(), 0);
    await noticeShot(page, 'residual');
    await button('设置').click();
    notice = matched;
    await drawer.getByRole('button', { name: '刷新', exact: true }).click();
    await record.waitFor();
    assert.equal(await banner.count(), 0);
    await drawer.getByRole('button', { name: '关闭面板' }).click();
  }
});

test('CrossEx 工作台通知关闭后轮询不重现，再次向替身提交同文回执可见', { timeout: 25000 }, async t => {
  const { page, open, button, confirm, flags, changes } = await desk(t, { GATE: '3', BINANCE: '4', OKX: '12' });
  await noticeHost(page);
  flags.adlSymbols = true;
  const notice = '两腿杠杆已核实，GATE_FUTURE_KORU_USDT 25×，BINANCE_FUTURE_KORU_USDT 20×';
  await page.route('**/api/crossex/state?*', async route => {
    const s = await (await route.fetch()).json();
    s.notice ??= notice;
    await route.fulfill({ json: s });
  });
  const blue = page.locator('.cx-desk > .callout.info').filter({ hasText: notice });
  await open();
  await blue.getByRole('button', { name: '关闭提示' }).click();
  await blue.waitFor({ state: 'hidden' });
  await page.waitForResponse(r => r.url().includes('/api/crossex/state?'));
  assert.equal(await blue.count(), 0);
  await button('两腿调至上限').click();
  await confirm('确认调整两腿杠杆');
  await blue.waitFor();
  assert.deepEqual(changes, [['GATE', '25'], ['BINANCE', '20']]);
  await noticeShot(page, 'resubmitted');
  await blue.getByRole('button', { name: '关闭提示' }).click();
  await button('刷新').click();
  await page.locator('.cxw-connection[data-ready=true]').waitFor();
  assert.equal(await blue.count(), 0);
});
