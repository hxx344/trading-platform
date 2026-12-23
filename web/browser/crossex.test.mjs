import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { saveCredentials } from '../../src/crossex/credentials.ts';
import { OrderRejected, ReadFailure } from '../../src/crossex/client.ts';
import { openLedger } from '../../src/crossex/ledger.ts';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { hidden, launchBrowser, mobile, nextRequest, openPage, serve, viewport } from './fixture.mjs';

function quote(venue, at) {
  const gate = venue === 'GATE', bid = gate ? '9.99' : '10.01', ask = gate ? '10' : '10.02';
  return {
    venue, at, bid, ask, mark: '10', markAt: at, funding: gate ? '0.0001' : '0.0002', nextFunding: at + 600000,
    bids: [[bid, '100000']], asks: [[ask, '100000']], ruleAt: at, capacity: null, capacityAt: at,
    error: null, capacityError: null, rule: {
      min: '0.1', step: '0.1', minNotional: '5', tick: '0.001', maxLimit: '100000', maxMarket: '40000',
      defaultLeverage: '5', tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: gate ? '25' : '20' }],
    },
  };
}

// Exercise the real authenticated SSE transport without opening any exchange connection.
function mockBooks() {
  const streams = new Map();
  const closed = new Map();
  return {
    start(short, stream, pair) {
      const done = Promise.withResolvers();
      closed.set(short, done.promise);
      streams.set(stream, { short, pair });
      stream.signal.addEventListener('abort', () => { streams.delete(stream); done.resolve(); }, { once: true });
      stream.write(': ready\n\n');
    },
    closed(short) { return closed.get(short); },
    push(short, snapshot, pair) {
      const listeners = [...streams].filter(([, meta]) => pair
        ? meta.pair?.legASymbol === pair.legASymbol && meta.pair?.legBSymbol === pair.legBSymbol
        : meta.short === short && !meta.pair);
      assert.ok(listeners.length, 'expected active ' + short + ' book subscription');
      for (const [stream] of listeners) {
        stream.write('data: ' + JSON.stringify({
          now: Date.now(), short,
          ...(pair ? { legASymbol: pair.legASymbol, legBSymbol: pair.legBSymbol } : {}),
          ...snapshot,
        }) + '\n\n');
      }
    },
    stop() { for (const stream of streams.keys()) stream.end(); },
  };
}

async function layout(page, label) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label);
  assert.equal(await page.locator('.cx-desk [style]').count(), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) {
    await page.screenshot({ path: 'output/playwright/crossex-' + label + '.png', fullPage: true, caret: 'initial' });
  }
}

async function tradingSite(t, leverage = { GATE: '25', BINANCE: '20', OKX: '12' }) {
  const books = mockBooks();
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const orders = [], changes = [];
  const flags = { stale: false, skipHedge: false, accountOffline: false, available: '100000', initialMargin: '0', historyReads: 0 };
  let service;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: { read: async (short, fresh) => {
        const at = Date.now();
        const applyFunding = q => {
          const override = flags.funding?.[q.venue];
          if (!override) return q;
          return {
            ...q,
            ...(override.mark !== undefined ? { mark: override.mark } : {}),
            ...(override.markAt !== undefined ? { markAt: override.markAt } : {}),
            ...(override.funding !== undefined ? { funding: override.funding } : {}),
            ...(override.nextFunding !== undefined ? { nextFunding: override.nextFunding } : {}),
          };
        };
        const gate = applyFunding(quote('GATE', at));
        gate.rule.supportRpi = flags.supportRpi === true;
        if (fresh && flags.previewAsk) gate.ask = gate.asks[0][0] = flags.previewAsk;
        const shortQ = applyFunding(quote(short, at - (flags.stale ? 8000 : 0)));
        if (flags.adlSymbols) {
          gate.symbol = 'GATE_FUTURE_KORU_USDT';
          shortQ.symbol = short + '_FUTURE_KORU_USDT';
        }
        if (flags.wideSpread) { shortQ.ask = '10.5'; shortQ.asks = [['10.5', '100000']]; }
        return { gate, short: shortQ };
      }, ...(flags.readPair ? {} : {}), readPair: async (pair) => {
        if (flags.readPair) return flags.readPair(pair);
        const at = Date.now();
        const mk = (leg, px) => ({
          ...quote(leg.venue, at),
          symbol: leg.symbol,
          bid: px, ask: flags.wideSpread ? '10.5' : flags.wideSpread === false ? (Number(px) + 0.01).toFixed(2) : px, mark: px,
          bids: [[px, '100000']], asks: [[flags.wideSpread ? '10.5' : flags.wideSpread === false ? (Number(px) + 0.01).toFixed(2) : px, '100000']],
          rule: {
            min: '0.1', step: '0.1', minNotional: '5', tick: '0.01', maxLimit: '100000', maxMarket: '40000',
            defaultLeverage: '5', supportRpi: leg.venue === 'GATE', supportCross: leg.venue !== 'HYPERLIQUID',
            tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: leg.venue === 'GATE' ? '25' : '20' }],
          },
        });
        return {
          gate: mk(pair.legA, pair.legA.symbol.includes('EWY') ? '130' : '6.5'),
          short: mk(pair.legB, pair.legB.symbol.includes('EWY') ? '130' : '6.5'),
        };
      } },
      clientFactory: (_credentials, _fetch, guard, _uid, _sock, trackedSymbols) => ({
        async adlRank(symbol) {
          if (flags.adlRankError && symbol.startsWith('BINANCE')) throw new ReadFailure(flags.adlRankError);
          if (flags.adlRankError) return null;
          return { symbol, highest: symbol.startsWith('GATE'), exchange: '1', internal: '5' };
        },
        async adlOrders() { return flags.adlEvents ?? []; },
        async adlDetail(id) { return (flags.adlEvents ?? []).find(e => e.id === id) ?? null; },
        async adlAccount() {
          return { account: await this.account(), positions: Object.fromEntries(['GATE', 'BINANCE'].map(v =>
            [v + '_FUTURE_KORU_USDT', { identity: v, updated: Date.now() }])) };
        },
        async account() {
          if (flags.accountOffline) throw new Error('offline');
          const syms = trackedSymbols ? [...trackedSymbols()] : [];
          const leverageBySymbol = Object.fromEntries(syms.map(s => [s, s.includes('GATE') ? leverage.GATE : s.includes('OKX') ? leverage.OKX : leverage.BINANCE]));
          return { at: Date.now(), uid: '31415', available: flags.available, initialMargin: flags.initialMargin,
            maintenanceMargin: flags.maintenanceMargin ?? '0', initialMarginRate: flags.initialMarginRate ?? '0',
            maintenanceMarginRate: flags.maintenanceMarginRate ?? '0', equity: flags.equity ?? '100000',
            positionVersion: flags.positionVersion, positionDetails: flags.positionDetails, positionsBySymbol: flags.positionsBySymbol,
            leverage: { ...leverage }, leverageBySymbol, positions: { ...positions }, risks: {}, openOrders: flags.openOrders ?? [], openBlocked: flags.openBlocked ?? null };
        },
        async history() {
          flags.historyReads++;
          return { orders, trades: orders.filter(o => o.filled !== '0').map(o => ({ ...o, qty: o.filled, price: o.average ?? o.price })) };
        },
        ...(flags.historyPage ? { historyPage: flags.historyPage } : {}),
        async setLeverage(venue, next) {
          guard();
          changes.push([venue, next]);
          leverage[venue] = next;
          flags.afterChange?.();
        },
        async place(intent) {
          guard();
          if (flags.rejectHedge && intent.venue !== 'GATE') throw new OrderRejected('交易所拒绝');
          const id = String(orders.length + 1);
          const filled = flags.skipHedge && intent.venue !== 'GATE' ? '0' :
            intent.tif === 'IOC' && flags.iocFill ? flags.iocFill : intent.qty;
          const execPrice = intent.price || (intent.side === 'SELL' ? '10.01' : '10.02');
          positions[intent.venue] = String(Number(positions[intent.venue]) + Number(filled) * (intent.side === 'BUY' ? 1 : -1));
          orders.push({ ...intent, id, filled, average: filled === '0' ? null : execPrice, at: Date.now(),
            status: filled !== intent.qty ? 'CANCELLED' : 'FILLED', terminal: true });
          return id;
        },
        async lookup(intent) { return orders.find(o => o.text === intent.text); },
        async subscribe() { return () => {}; },
        async cancel() { throw new Error('fixture orders immediately terminal'); },
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, books, {
        async read(symbols) { return { at: Date.now(), pools: flags.adlPools?.(symbols) ?? [] }; },
        stop() {},
      }).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  return { site, service, positions, orders, changes, flags, books };
}

test('CrossEx 双腿价差走势跟随 KORU 空腿，一档采样、过期断线、按需小时历史和手机布局', { timeout: 30000 }, async t => {
  const { site, books, orders } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const chart = page.getByRole('region', { name: '双腿价差走势' });
  const range = name => chart.getByRole('button', { name, exact: true });
  const subscribed = short => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=' + short) && r.ok());
  const history = [];
  let unavailable = false;
  let simulatedNow = Date.now();
  await page.route('**/api/monitor/perpetual/price-history', route => {
    const request = route.request().postDataJSON();
    history.push(request);
    if (unavailable) return route.fulfill({ status: 404, json: { message: '本服务没有配置合约价差行情监控' } });
    const hour = 3600000, now = simulatedNow, to = Math.floor(now / hour) * hour;
    const { base, longKey, shortKey } = request.pair;
    const leg = key => {
      const [exchange, symbol] = key.split(':');
      const identity = JSON.stringify([exchange, symbol, base, 'USDT', null, 1, '每股', 'USDT']);
      const points = Array.from({ length: 72 }, (_, i) => ({
        time: to - (71 - i) * hour, close: key === longKey ? 10 : 10.01 + Math.sin(i / 5) * 0.04,
      })).filter((_, i) => key === longKey || i !== 20);
      return { key, identity, exchange, symbol, currency: 'USDT', status: 'ready', fetchedAt: now,
        from: to - 72 * hour, to, points, error: '', backfillComplete: false };
    };
    return route.fulfill({ json: { schemaVersion: 1, generatedAt: now, intervalMs: hour,
      legs: { [longKey]: leg(longKey), [shortKey]: leg(shortKey) } } });
  });
  await Promise.all([subscribed('BINANCE'), page.goto(site.origin + '/#/crossex')]);
  await chart.getByText('KORU · 多 Gate / 空 Binance', { exact: true }).waitFor();
  const key = chart.locator('.cx-trend-key');
  await key.getByText('+10 bp', { exact: true }).waitFor();
  await page.getByLabel('每批上限').fill('1518');
  const start = Date.now() + 1200;
  const send = async (short, i, bp, skew = 0) => {
    const at = start + i * 1000;
    simulatedNow = at;
    const book = (bid, ask, time = at) => ({ at: time, bids: [[String(bid), '1']], asks: [[String(ask), '1']] });
    books.push(short, { now: at, gate: book(9.99, 10), hedge: book(10 + bp / 1000, 10.01 + bp / 1000, at - skew),
      rpi: book(9.999, 10) });
    if (skew > 2000) await chart.getByText(/采样暂停/).waitFor();
    else await key.getByText((bp > 0 ? '+' : '') + bp + ' bp', { exact: true }).waitFor();
  };
  for (const [i, value] of [14, 12, 16, 8, -4, -12, -8, -3, 6, 9, 15, 19, 12, 7, 10, 16].entries()) await send('BINANCE', i, value);
  assert.equal(history.length, 0);
  const capture = async label => {
    await layout(page, label);
    if (process.env.TP_CROSSEX_SCREENSHOTS) await chart.screenshot({ path: 'output/playwright/' + label + '.png', caret: 'initial' });
  };
  await capture('spread-live-1280');
  await range('USDT').click();
  await key.getByText('+0.016 USDT', { exact: true }).waitFor();
  await range('bp').click();
  await send('BINANCE', 16, 70, 2001);
  assert.equal(await key.locator('b').first().innerText(), '—');
  await send('BINANCE', 17, 40);
  const path = series => chart.locator('[data-series="' + series + '"] path').first().getAttribute('d');
  assert.ok((await path('open')).split('M').length >= 3);
  const plot = chart.locator('svg[role="graphics-document"]');
  await plot.focus();
  await plot.press('End');
  await chart.locator('.svg-plot-tooltip').getByText(/买 10 .*卖 10.04/).waitFor();
  await plot.press('Escape');
  await plot.evaluate(node => node.blur());
  await page.setViewportSize(mobile);
  await capture('spread-live-390');
  await range('3 天').click();
  await chart.getByText('有效 71 / 72 小时').waitFor();
  assert.deepEqual(history[0], { days: 3, pair: { base: 'EQUITY:KORU', longKey: 'gate:KORU_USDT', shortKey: 'binance:KORUUSDT' } });
  assert.equal((await path('difference')).split('M').length, 3);
  await capture('spread-hourly-390');
  await range('USDT').click();
  await chart.getByText(/收盘价差 .*USDT/).first().waitFor();
  assert.equal(history.length, 1);
  await range('bp').click();
  unavailable = true;
  await range('7 天').click();
  await chart.getByText(/没有配置合约价差/).waitFor();
  assert.equal(await plot.count(), 0);
  unavailable = false;
  await range('重试').click();
  await chart.getByText('有效 71 / 168 小时').waitFor();
  await range('实时').click();
  assert.ok((await path('open')).split('M').length >= 3);
  let withSpec = true;
  await page.route('**/api/crossex/state?short=OKX*', async route => {
    const body = await (await route.fetch()).json();
    const quote = body.market.short;
    quote.symbol = 'OKX_FUTURE_KORU_USDT';
    quote.mark = withSpec ? '10.2' : '10.1';
    quote.markAt = simulatedNow;
    if (withSpec) quote.bookSpec = { native: 'KORU-USDT-SWAP', at: simulatedNow, value: '1' };
    await route.fulfill({ json: body });
  });
  await Promise.all([subscribed('OKX'), page.getByRole('button', { name: 'OKX', exact: true }).click()]);
  await chart.getByText('KORU · 多 Gate / 空 OKX', { exact: true }).waitFor();
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await send('OKX', 22, 20);
  assert.equal((await path('open')).split('M').length, 2);
  await range('30 天').click();
  await chart.getByText('有效 71 / 720 小时').waitFor();
  assert.equal(history.at(-1).pair.shortKey, 'okx:KORU-USDT-SWAP');
  await range('USDT').click();
  const count = history.length;
  for (const present of [false, true]) {
    withSpec = present;
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await page.locator('.cx-quote').getByText(present ? /标记价 10\.2 / : /标记价 10\.1 /).waitFor();
    assert.equal(await range('30 天').getAttribute('aria-pressed'), 'true');
    assert.equal(await range('USDT').getAttribute('aria-pressed'), 'true');
    assert.equal(history.length, count);
  }
  assert.equal(orders.length, 0);
});

test('CrossEx 双盘口独立推送、同批深度、断源回退与切腿，实时行情不放行过期预览', { timeout: 30000 }, async t => {
  const { site, service, flags, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'books-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const subscribed = short => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=' + short) && r.ok());
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = page.locator('.cx-quotes');
  const spread = (side, rpi = false) => panel.locator('[data-spread="' + side + '"]').locator(rpi ? 'small b' : 'strong');
  const cell = (label, column) => panel.locator('.cx-depth tbody tr').filter({ hasText: label }).locator('td').nth(column);
  const book = (bid, ask) => ({ at: Date.now(), bids: [[bid, '200']], asks: [[ask, '200']] });
  const snapshot = () => ({
    gate: { ...book('9.98', '10'), asks: [['10', '75.9'], ['10.02', '75.9']] },
    rpi: book('9.995', '10'), hedge: book('10.03', '10.04'),
  });
  await Promise.all([subscribed('BINANCE'), page.goto(site.origin + '/#/crossex')]);
  await page.getByLabel('每批上限').fill('1518');
  const hold = Promise.withResolvers();
  const statePath = '**/api/crossex/state?short=BINANCE*';
  await page.route(statePath, async route => { await hold.promise; await route.continue(); });
  try {
    books.push('BINANCE', snapshot());
    await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
    assert.match(await panel.innerText(), /WS/);
    assert.match(await cell('卖一', 0).innerText(), /75\.9/);
    assert.match(await cell('卖一', 1).innerText(), /200/);
    assert.match(await cell('买入均价', 0).innerText(), /10\.01/);
    assert.match(await spread('open').innerText(), /19\.98/);
    assert.match(await spread('open', true).innerText(), /30/);
    assert.match(await spread('close', true).innerText(), /-44\.82/);
    assert.ok(await button('预览实盘开仓').isEnabled());
    const depth = panel.getByRole('group', { name: '显示档位' });
    assert.equal(await panel.locator('tr.cx-bids').count(), 3);
    assert.match(await cell('卖二', 0).innerText(), /10\.02/);
    await depth.getByText('1 档').click();
    assert.equal(await panel.locator('tr.cx-asks').count(), 1);
    assert.match(await cell('买入均价', 0).innerText(), /10\.01/);
    await depth.getByText('5 档').click();
    assert.equal(await panel.locator('tr.cx-bids').count(), 5);
    assert.equal(await cell('买五', 0).innerText(), '—');
    await depth.getByText('3 档').click();
    await layout(page, '1280-books');
    await page.setViewportSize(mobile);
    await layout(page, '390-books');
    books.push('BINANCE', { gate: book('10.01', '10.04'), rpi: book('10.015', '10.02'), hedge: book('10.05', '10.06') });
    await cell('买一', 2).filter({ hasText: '10.05' }).waitFor();
    assert.match(await cell('买入均价', 0).innerText(), /10\.04/);
    assert.match(await spread('open', true).innerText(), /29\.94/);
    books.push('BINANCE', { gate: null, rpi: null, hedge: null });
    await cell('买一', 1).filter({ hasText: '—' }).waitFor();
    assert.match(await panel.innerText(), /REST/);
    assert.match(await cell('买一', 0).innerText(), /9\.99/);
    assert.match(await spread('open', true).innerText(), /—/);
  } finally {
    hold.resolve();
    await page.unroute(statePath);
  }

  flags.stale = true;
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-ticket').getByText(/盘口缺失或过期/).first().waitFor();
  await panel.locator('.cx-trend').getByText(/采样暂停/).waitFor();
  assert.equal(await panel.locator('.cx-trend-key b').first().innerText(), '—');
  books.push('BINANCE', snapshot());
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  flags.stale = false;
  await Promise.all([subscribed('OKX'), books.closed('BINANCE'), button('OKX').click()]);
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.match(await cell('买一', 1).innerText(), /—/);
  assert.doesNotMatch(await cell('买一', 2).innerText(), /10\.03/);
  books.push('OKX', { ...snapshot(), hedge: book('10.09', '10.10') });
  await cell('买一', 2).filter({ hasText: '10.09' }).waitFor();
  assert.match(await spread('open', true).innerText(), /90/);
  const withdrawn = Date.now() + 500;
  books.push('OKX', { ...snapshot(), gate: { ...book('9.97', '10'), at: withdrawn + 1 }, withdrawn: { gate: withdrawn, rpi: 0, hedge: 0 } });
  await cell('买一', 0).filter({ hasText: '9.97' }).waitFor();
  books.push('OKX', { gate: null, rpi: null, hedge: null });
  await panel.getByText('深度无效').waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  books.push('OKX', { ...snapshot(), gate: { at: withdrawn + 2, bids: [], asks: [] } });
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  const reconnect = subscribed('OKX');
  books.stop();
  await panel.getByText(/推送重连中/).waitFor();
  assert.match(await cell('买一', 1).innerText(), /—/);
  await reconnect;
  books.push('OKX', snapshot());
  await cell('买一', 1).filter({ hasText: '9.995' }).waitFor();
  await Promise.all([books.closed('OKX'), hidden(page, true)]);
  assert.match(await cell('买一', 1).innerText(), /9\.995/);
  await Promise.all([subscribed('OKX'), hidden(page, false)]);
  assert.match(await cell('买一', 1).innerText(), /9\.995/);
  books.push('OKX', { ...snapshot(), rpi: book('9.996', '10') });
  await cell('买一', 1).filter({ hasText: '9.996' }).waitFor();

  // 预览读到更低卖价，余批最低量增加，已预览的首批与后续状态试算相差 0.1 股。
  flags.previewAsk = '9.999';
  await button('按股数').click();
  await page.getByLabel('每腿总股数').fill('1.3');
  await page.getByLabel('每批上限').fill('0.8');
  await panel.getByText('试算本批 0.8 股').waitFor();
  await button('预览实盘开仓').click();
  await panel.getByText('预览首批 0.7 股').waitFor();
  const confirm = button('确认实盘计划');
  const preview = await page.locator('.cx-preview').elementHandle();
  await Promise.all([books.closed('OKX'), hidden(page, true)]);
  const stateRead = await nextRequest(page, '**/api/crossex/state?short=OKX*');
  await Promise.all([subscribed('OKX'), hidden(page, false)]);
  const waiting = await stateRead.taken;
  assert.equal(await preview.evaluate(node => node.isConnected), true);
  assert.equal(await confirm.isDisabled(), true);
  assert.equal(await page.getByText(/连接中断或数据过期/).count(), 0);
  assert.equal(await page.getByLabel('每腿总股数').inputValue(), '1.3');
  await waiting.continue();
  await page.locator('.cx-preview .danger:enabled').waitFor();
  assert.equal(await preview.evaluate(node => node.isConnected), true);
  await button('返回修改').click();
  await panel.getByText('试算本批 0.8 股').waitFor();

  // SSE 比被延迟的 HTTP 快照先观察到过期，断开不能把时钟拨回。
  books.push('OKX', { now: Date.now() + 6500, gate: null, hedge: null, rpi: null });
  await panel.getByText(/本批试算快照已过期/).waitFor();
  books.stop();
  await panel.getByText(/推送重连中/).waitFor();
  assert.equal(await cell('买一', 0).innerText(), '—');
  assert.equal(await spread('open').innerText(), '—');
  assert.match(await panel.innerText(), /本批试算快照已过期/);
  await Promise.all([books.closed('OKX'), page.goto(site.origin + '/#/status')]);
});

test('#253 Gate / OKX 规格切换后，跳帧、重连和时间更新的旧规格 REST 均不能恢复深度或整批价差', { timeout: 30000 }, async t => {
  const { site, books } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const panel = page.locator('.cx-quotes');
  const cell = column => panel.locator('.cx-depth tbody tr').filter({ hasText: '买一' }).locator('td').nth(column);
  const spread = panel.locator('[data-spread="open"] strong');
  const subscribed = () => page.waitForResponse(r => r.url().includes('/api/crossex/books?short=OKX') && r.ok());
  const specs = { gate: '1', short: '1' }, quantities = { gate: 331, short: 441 };
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    for (const leg of ['gate', 'short']) {
      const q = body.market[leg];
      if (q.venue !== 'GATE' && q.venue !== 'OKX') continue;
      q.symbol = q.venue + '_FUTURE_KORU_USDT';
      q.bookSpec = { at: q.at, value: specs[leg] };
      q.bids[0][1] = q.asks[0][1] = String(quantities[leg]);
    }
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex');
  await Promise.all([subscribed(), page.getByRole('button', { name: 'OKX', exact: true }).click()]);
  await page.getByLabel('每批上限').fill('100');
  await panel.getByText('本批开仓价差').waitFor();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const empty = { gate: null, hedge: null, rpi: null };
  for (const [leg, side, column, other, otherColumn] of [['gate', 'gate', 0, 'short', 2], ['short', 'hedge', 2, 'gate', 0]]) {
    await cell(column).filter({ hasText: String(quantities[leg]) }).waitFor();
    await spread.filter({ hasText: 'bp' }).waitFor();
    const at = Date.now();
    books.push('OKX', { ...empty, specs: { [side]: { value: '0.1', at } }, withdrawn: { [side]: at } });
    await panel.getByText('规格待确认').first().waitFor();
    const blocked = async () => {
      assert.equal(await cell(column).innerText(), '—');
      assert.equal(await spread.innerText(), '—');
    };
    await blocked();
    const reconnect = subscribed();
    books.stop();
    await panel.getByText(/推送重连中/).waitFor();
    await blocked();
    await reconnect;
    books.push('OKX', empty);
    // An independently refreshed REST response is newer than the withdrawal,
    // but still carries the prior multiplier. Only the unaffected leg can update.
    quantities[other]++;
    await refresh();
    await cell(otherColumn).filter({ hasText: String(quantities[other]) }).waitFor();
    await blocked();
    specs[leg] = '0.1';
    quantities[leg] /= 10;
    await refresh();
    await cell(column).filter({ hasText: String(quantities[leg]) }).waitFor();
    await spread.filter({ hasText: 'bp' }).waitFor();
  }
  await layout(page, '1280-new-specs');
  await page.setViewportSize(mobile);
  await layout(page, '390-new-specs');
});

test('CrossEx 开仓挂单在途时，任务和草稿独立显示整笔双腿预计占用保证金，1280 / 390', async t => {
  const { site, service, flags } = await tradingSite(t);
  const send = (op, data) => service.command(op, { confirm: true, requestId: 'margin-' + op, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  const preview = await service.preview({ mode: 'maker', action: 'open', short: 'BINANCE', qty: '1000', slice: '200',
    intervalSec: 1, spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20',
    feeBps: '7.5', dividend: '0' }, 'fixture');
  await send('start', { previewId: preview.previewId, mode: 'maker' });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  let mode = 'pending';
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    body.job.pending = { venue: 'GATE', side: 'BUY', tif: 'POC', qty: '200', price: '9.99', text: 'pending-maker' };
    body.job.message = 'Gate 普通 Maker 批内自动追价挂单，按已成交股数对冲';
    if (mode === 'confirmed') body.job.pushChecks = [
      { at: Date.now(), reason: 'Gate 撤单复查时原单查询超时或连接异常', result: '复查未完成' },
      { at: Date.now(), reason: 'Gate 零成交委托推送晚到，比撤单回报早 1 毫秒', result: '第 1 次复查通过，原单、对冲、挂单和持仓已核实' },
      { at: Date.now() - 10000, reason: 'GATE 持仓编号格式无效', result: '未通过校验，已停止追加委托' },
    ];
    if (mode !== 'pending') body.pendingId = 'confirmed-id';
    if (mode === 'almost') body.job.done = '999.999999999999999999999999';
    if (mode === 'cancel') { body.job.status = 'paused'; delete body.job.autoResume; }
    if (mode === 'conflict') body.pendingConflict = true;
    if (mode === 'blocked') body.notice = '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对';
    if (mode === 'reverse') {
      body.job.plan.makerLeg = 'B';
      body.job.pending = { ...body.job.pending, symbol: 'GATE_FUTURE_KORU_USDT', tif: 'IOC' };
      body.job.message = '核对 GATE 委托';
    }
    if (mode === 'repair') {
      body.job.pending = { venue: 'BINANCE', side: 'SELL', qty: '1.5', price: '10.01', tif: 'FOK', text: 'koru-h-test' };
      body.job.message = '核对 BINANCE 委托';
    }
    await route.fulfill({ json: body });
  });
  await page.goto(site.origin + '/#/crossex');
  const progress = page.locator('.cx-progress'), ticket = page.locator('.cx-ticket');
  const jobMargin = progress.getByRole('group', { name: '预计占用保证金' });
  const draftMargin = ticket.getByRole('group', { name: '预计占用保证金' });
  await progress.getByText(/Gate 普通 Maker 买 200 股/).waitFor();
  await progress.locator('.callout.warning').getByText(/订单号 待核实/).waitFor();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  mode = 'confirmed';
  await refresh();
  await progress.getByText('挂单在途').waitFor();
  assert.equal(await progress.locator('.callout').count(), 0);
  assert.match(await progress.innerText(), /实际敞口待核/);
  assert.match(await progress.innerText(), /请勿重复下单/);
  assert.doesNotMatch(await progress.innerText(), /confirmed-id|pending-maker/);
  await progress.getByRole('button', { name: '委托详情' }).click();
  await progress.getByText(/原号 pending-maker，订单号 confirmed-id/).waitFor();
  await progress.getByRole('button', { name: '委托详情' }).click();
  await page.getByRole('button', { name: '盘口与委托' }).click();
  assert.equal(await page.locator('.cx-books-area').evaluate(el => el === document.activeElement), true);
  await page.getByRole('button', { name: '任务监控' }).click();
  assert.equal(await progress.evaluate(el => el === document.activeElement), true);
  await jobMargin.getByText('915 USDT').waitFor();
  assert.deepEqual(await jobMargin.locator('b').allTextContents(), ['915 USDT', '407.5', '507.5']);
  assert.equal(await progress.getByText(/本任务剩余/).count(), 0);
  await ticket.getByLabel('每腿参考金额').fill('5000');
  await draftMargin.getByText('457.5 USDT').waitFor();
  assert.deepEqual(await draftMargin.locator('b').allTextContents(), ['457.5 USDT', '203.75', '253.75']);
  assert.equal(await jobMargin.getByText('915 USDT').count(), 1);
  await progress.getByRole('button', { name: '任务记录' }).click();
  const checks = progress.getByRole('region', { name: '委托与私有推送复查记录' });
  await checks.getByText(/原单查询超时或连接异常.*复查未完成/).waitFor();
  await checks.getByText(/比撤单回报早 1 毫秒.*复查通过/).waitFor();
  await checks.getByText(/持仓编号格式无效.*已停止追加委托/).waitFor();
  await layout(page, '1280-opening-margin');
  await page.setViewportSize(mobile);
  await checks.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const box = await checks.boundingBox();
  assert.ok(box && box.y >= 0 && box.y + box.height < mobile.height - 60);
  await layout(page, '390-opening-margin');
  await progress.getByRole('button', { name: '任务记录' }).click();
  mode = 'reverse';
  await refresh();
  await progress.getByText('主腿已成交').waitFor();
  await progress.getByText('915 USD').waitFor();
  await progress.locator('.callout.warning').getByText(/GATE_FUTURE_KORU_USDT IOC 买 200 股/).waitFor();
  assert.equal(await progress.getByText('已配对').count(), 0);
  assert.match(await progress.locator('.cx-leg').nth(1).innerText(), /普通 Maker/);
  assert.match(await progress.locator('.cx-leg').first().innerText(), /IOC 对冲/);
  mode = 'repair';
  await refresh();
  await progress.locator('.cx-leg').nth(1).getByText('限价 FOK').waitFor();
  assert.doesNotMatch(await progress.locator('.cx-leg').nth(1).innerText(), /市价对冲|IOC 对冲/);
  assert.match(await progress.locator('.callout.warning').innerText(), /FOK 卖 1\.5 股，限价 10\.01/);
  mode = 'almost';
  await refresh();
  await progress.getByText('99.99%', { exact: true }).waitFor();
  const bar = progress.getByRole('progressbar', { name: '双腿成交进度' });
  assert.equal(await bar.getAttribute('aria-valuetext'), '99.99%');
  assert.equal(await bar.evaluate(el => el.value < el.max), true);
  mode = 'confirmed';
  await refresh();
  await progress.getByText('0%', { exact: true }).waitFor();
  await ticket.getByRole('button', { name: '只减平仓' }).click();
  assert.equal(await draftMargin.count(), 0);
  assert.equal(await jobMargin.getByText('915 USDT').count(), 1);
  flags.funding = { GATE: { markAt: Date.now() - 13000 } };
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await jobMargin.locator('.cx-task-stat b').filter({ hasText: '—' }).waitFor();
  assert.deepEqual(await jobMargin.locator('b').allTextContents(), ['—', '—', '—']);
  mode = 'cancel';
  await refresh();
  await progress.locator('.callout.warning').getByText('挂单撤销结果待核实').waitFor();
  await progress.getByText(/原号 pending-maker，订单号 confirmed-id/).waitFor();
  mode = 'conflict';
  await refresh();
  await progress.locator('.callout.error').getByText(/挂单回报冲突/).waitFor();
  assert.doesNotMatch(await progress.innerText(), /挂单已知成交下限/);
  mode = 'blocked';
  await refresh();
  await page.locator('.callout.error').getByText(/执行账本暂不可写/).waitFor();
});

test('CrossEx 普通 Maker 无 RPI 权限，模式切换、Binance 分时开平、暂停继续与历史，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, orders, positions } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'maker-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const preview = page.locator('.cx-preview'), progress = page.locator('.cx-progress');
  const dialog = page.getByRole('dialog'), maker = '普通 Maker 挂单 + 市价 对冲';
  await page.goto(site.origin + '/#/crossex');
  await click('按股数');
  await page.getByLabel('每腿总股数').fill('5');
  await page.getByLabel('每批上限').fill('3');
  await page.getByLabel('批次间隔').fill('1');
  await click('预览实盘开仓');
  await preview.getByText(/双腿限价 FOK/).waitFor();
  await click(maker);
  assert.equal(await preview.count(), 0);
  await page.getByText(/在 Gate KORU 多 挂普通限价单（POC），无需 RPI 权限/).waitFor();
  await page.locator('.cx-ticket').getByText(/Binance 市价对冲（末档参考/).waitFor();
  await click('预览实盘开仓');
  await preview.getByText(/普通 Maker 挂单价.*Binance 市价立即对冲（当前吃单末档 .*无保护限价）/).waitFor();
  // Switching Binance <-> OKX clears active preview and updates mode label (+ 市价 <-> + IOC)
  await click('OKX');
  assert.equal(await preview.count(), 0);
  assert.equal(await button('普通 Maker 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
  await click('Binance');
  assert.equal(await button(maker).getAttribute('aria-pressed'), 'true');
  // slice > maxMarket (40000) shows error and blocks preview
  await page.getByLabel('每腿总股数').fill('50000');
  await page.getByLabel('每批上限').fill('50000');
  await page.locator('.cx-ticket').getByText('单笔超过市价单上限，请调低每批股数').waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());
  await page.getByLabel('每腿总股数').fill('5');
  await page.getByLabel('每批上限').fill('3');
  await click('RPI 挂单 + 市价 对冲');
  assert.equal(await preview.count(), 0);
  assert.ok(await button('预览实盘开仓').isDisabled());
  await click(maker);
  for (const closing of [false, true]) {
    if (closing) {
      await click('双 FOK');
      await click('填入平仓计划');
      // 填入平仓计划沿用刚保存的分批设置。重设为相同的两批，独立检查平仓编辑。
      assert.equal(await page.getByLabel('每批上限').inputValue(), '2');
      await page.getByLabel('每批上限').fill('3');
      await page.getByLabel('批次间隔').fill('1');
      await page.getByLabel('挂单前对冲滑点上限').fill('10');
    }
    assert.equal(await button(maker).getAttribute('aria-pressed'), 'true');
    await click(closing ? '预览实盘平仓' : '预览实盘开仓');
    await preview.getByText(/普通 Maker 挂单价.*Binance 市价立即对冲（当前吃单末档 .*无保护限价）/).waitFor();
    assert.match(await preview.innerText(), /每批最多 3 股，间隔 1 秒/);
    assert.match(await preview.innerText(), /Binance 市价对冲无保护限价/);
    if (!closing) {
      await layout(page, '1280-maker');
      await page.setViewportSize(mobile);
      await layout(page, '390-maker');
    }
    await click('确认实盘计划');
    assert.match(await dialog.innerText(), /Gate 普通 Maker 挂单，Binance 按实际成交增量立即用市价单对冲（无保护限价）/);
    if (closing) assert.match(await dialog.innerText(), /只减平仓.*卖出 Gate，买入 Binance/);
    await click('确认发送实盘委托');
    await progress.getByText('执行中', { exact: true }).waitFor();
    assert.match(await progress.locator('h2').innerText(), /Gate \/ Binance · 普通 Maker \+ 市价/);
    assert.match(await progress.innerText(), /挂单前滑点 10 bp/);
    await service.tick();
    await refresh();
    await progress.getByText(/已配对 3 \/ 5 股/).waitFor();
    const margin = progress.getByRole('group', { name: '预计占用保证金' });
    if (closing) assert.equal(await margin.count(), 0);
    else await margin.getByText('4.58 USDT').waitFor();
    {
      await click('暂停');
      assert.match(await dialog.innerText(), /撤销 Gate 普通 Maker 余单.*触发市价对冲/);
      await click('确认暂停');
      const before = orders.length;
      await click('修改参数');
      const editor = page.getByRole('form', { name: '修改暂停任务' });
      assert.equal(await editor.getByLabel('每腿总量').inputValue(), '5');
      await editor.getByLabel('每批上限').fill('2');
      await editor.getByLabel('最低价差').fill('1.5');
      await editor.getByLabel('批次间隔').fill('8');
      await editor.getByLabel('挂单前对冲滑点上限').fill('8');
      assert.equal(await button('继续执行').count(), 0);
      await page.setViewportSize(closing ? mobile : viewport);
      await layout(page, closing ? '390-edit-close' : '1280-edit-open');
      if (process.env.TP_CROSSEX_SCREENSHOTS) await editor.screenshot({ path: 'output/playwright/edit-' + (closing ? 'close' : 'open') + '.png', caret: 'initial' });
      await click('保存参数');
      assert.match(await dialog.innerText(), /已完成 3，剩余 2 → 2[\s\S]*每批最多 2 股，间隔 8 秒[\s\S]*最低价差 1.5 bp/);
      await click('确认保存');
      await progress.getByText(/任务参数已保存/).first().waitFor();
      assert.equal(orders.length, before);
      assert.equal(service.readonlyState().job.status, 'paused');
      await page.setViewportSize(mobile);
      await click('继续执行');
      assert.match(await dialog.innerText(), /每腿剩余 2 股.*[\s\S]*Gate 普通 Maker 挂单，Binance/);
      assert.match(await dialog.innerText(), /最低价差 1.5 bp/);
      await click('确认继续实盘');
      await progress.getByText('执行中', { exact: true }).waitFor();
    }
    const due = service.readonlyState().job.nextAt;
    if (due > Date.now()) await new Promise(resolve => setTimeout(resolve, due - Date.now() + 5));
    await service.tick();
    await refresh();
    await progress.getByText('已完成', { exact: true }).waitFor();
    assert.deepEqual(orders.slice(-4).map(o => [o.venue, o.side, o.orderType ?? 'LIMIT', o.tif, o.price === '', o.qty, o.reduceOnly]), ['3', '2'].flatMap(qty => [
      ['GATE', closing ? 'SELL' : 'BUY', 'LIMIT', 'POC', false, qty, closing],
      ['BINANCE', closing ? 'BUY' : 'SELL', 'MARKET', 'IOC', true, qty, closing],
    ]));
  }
  assert.deepEqual(positions, { GATE: '0', BINANCE: '0', OKX: '0' });
  await page.locator('.cx-history > summary').click();
  await click('近期委托');
  const orderText = await page.locator('.cx-history').innerText();
  assert.match(orderText, /委托价 \/ 均价/);
  assert.match(orderText, /卖 · 市价/);
  assert.match(orderText, /市价 \/ 10\.01/);
  assert.doesNotMatch(orderText, /保护价 0/);
  await click('近期成交');
  const pairs = page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + 市价' });
  await pairs.nth(3).waitFor();
  assert.equal(await pairs.count(), 4);
  await layout(page, '390-maker-history');

  // Verify Binance in-flight MARKET hedge progress renders 市价单（无保护限价） and never 保护价 0,
  // legacy LIMIT/IOC pair keeps + IOC label, and pure delayed FOK repair renders + FOK 补对冲
  const legacyBatch = '99999999-1111-2222-3333-444444444444';
  const fokOnlyBatch = '88888888-1111-2222-3333-444444444444';
  const legacyOrders = [
    { id: '901', venue: 'GATE', side: 'BUY', tif: 'POC', text: 'koru-m-' + legacyBatch, qty: '2', filled: '2', price: '10', average: '10', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 5000 },
    { id: '902', venue: 'BINANCE', side: 'SELL', tif: 'IOC', text: 'koru-i-' + legacyBatch + '-0000000000000001', qty: '2', filled: '2', price: '10.02', average: '10.02', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 4900 },
    { id: '903', venue: 'GATE', side: 'BUY', tif: 'POC', text: 'koru-m-' + fokOnlyBatch, qty: '2', filled: '2', price: '10', average: '10', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 4000 },
    { id: '904', venue: 'BINANCE', side: 'SELL', tif: 'FOK', text: 'koru-h-' + fokOnlyBatch + '-0000000000000001', qty: '2', filled: '2', price: '10.02', average: '10.02', reduceOnly: false, status: 'FILLED', terminal: true, at: Date.now() - 3900 },
  ];
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...body, pendingId: '5', pendingFill: '1.5', iocId: '6', iocFill: '0', iocPositive: true,
      orders: [...body.orders, ...legacyOrders],
      job: { ...body.job, status: 'review', message: '市价对冲待核', done: '0', batches: 0,
        pending: orders[0], makerFilled: '1.5', ioc: { ...orders[1], qty: '1.5', price: '', orderType: 'MARKET', tif: 'IOC' } },
    } });
  });
  await refresh();
  await progress.getByText(/Binance 市价 卖 1\.5 股，市价单（无保护限价）/).waitFor();
  const progressText = await progress.innerText();
  assert.doesNotMatch(progressText, /保护价/);
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + 市价' }).count(), 4);
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + IOC' }).count(), 1);
  assert.equal(await page.locator('.cx-pairs tbody tr').filter({ hasText: '普通 Maker + FOK 补对冲' }).count(), 1);
  await layout(page, '390-maker-pending');
  await page.setViewportSize(viewport);
  await layout(page, '1280-maker-pending');
});

test('CrossEx 普通 Maker 部成后手工授权补对冲，待补目标与 Gate 已成量分开，历史标注实际 FOK', async t => {
  const { site, service, flags, orders, positions } = await tradingSite(t);
  const send = (op, data) => service.command(op, { confirm: true, requestId: 'maker-partial-' + op, ...data }, 'fixture');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } });
  flags.iocFill = '4';
  const preview = await service.preview({ mode: 'maker', action: 'open', short: 'BINANCE', qty: '10', slice: '10',
    intervalSec: 60, spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20',
    feeBps: '7.5', dividend: '0' }, 'fixture');
  await send('start', { previewId: preview.previewId, mode: 'maker' });
  await service.tick();
  assert.deepEqual(positions, { GATE: '10', BINANCE: '-4', OKX: '0' });
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const progress = page.locator('.cx-progress');
  await page.goto(site.origin + '/#/crossex');
  await click('继续等价差补对冲');
  await click('确认继续等价差补对冲');
  await progress.getByText('待补对冲', { exact: true }).waitFor();
  await progress.locator('.cx-leg').nth(1).getByText('FOK 补对冲').waitFor();
  assert.match(await progress.innerText(), /本轮目标 6 股.*本轮已补 0 股，当前待补 6 股/);
  assert.doesNotMatch(await progress.innerText(), /Gate 已成 6 股/);
  await service.tick();
  assert.deepEqual(orders.map(o => [o.orderType ?? 'LIMIT', o.tif, o.filled]), [
    ['LIMIT', 'POC', '10'], ['MARKET', 'IOC', '4'], ['LIMIT', 'FOK', '6'],
  ]);
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await progress.getByText('已完成', { exact: true }).waitFor();
  await page.locator('.cx-history > summary').click();
  await click('近期成交');
  await page.locator('.cx-pairs').getByText('普通 Maker + 市价 · 含 FOK 补对冲').waitFor();
  await layout(page, '390-maker-repair');
});

test('CrossEx 明确选择 RPI，预览防串、暂停恢复、OKX 等股开平与双未决提示，1280 / 390', async t => {
  const { site, service, orders, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'rpi-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const progress = page.locator('.cx-progress');
  const preview = page.locator('.cx-preview');
  const dialog = page.getByRole('dialog');
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const start = async () => {
    await click('确认实盘计划');
    assert.match(await dialog.innerText(), /Gate RPI 挂单，OKX.*限价 IOC 对冲/);
    await click('确认发送实盘委托');
    await progress.getByText('执行中', { exact: true }).waitFor();
    assert.match(await progress.locator('h2').innerText(), /Gate \/ OKX · RPI \+ IOC/);
  };
  await page.goto(site.origin + '/#/crossex');
  assert.equal(await button('双 FOK').getAttribute('aria-pressed'), 'true');
  await click('按股数');
  await page.getByLabel('每腿总股数').fill('5');
  await click('单次');
  await click('预览实盘开仓');
  await preview.getByText(/双腿限价 FOK/).waitFor();
  await click('RPI 挂单 + 市价 对冲');
  assert.equal(await preview.count(), 0);
  assert.ok(await button('预览实盘开仓').isDisabled());
  flags.supportRpi = true;
  await click('OKX');
  assert.equal(await button('RPI 挂单 + IOC 对冲').getAttribute('aria-pressed'), 'true');
  await page.locator('.cx-ticket').getByText(/OKX KORU 空 IOC 保护价/).waitFor();
  await page.route('**/api/crossex/preview', async route => {
    const body = await (await route.fetch()).json();
    assert.equal(body.plan.mode, 'rpi');
    delete body.plan.mode;
    await route.fulfill({ json: body });
  }, { times: 1 });
  await click('预览实盘开仓');
  await page.getByText(/执行模式不一致/).waitFor();
  assert.equal(await preview.count(), 0);
  await click('预览实盘开仓');
  await preview.getByText(/Gate RPI 挂单价.*OKX IOC 保护价/).waitFor();
  if (process.env.TP_CROSSEX_SCREENSHOTS) await page.evaluate(() => window.scrollTo(0, 0));
  await layout(page, '1280-rpi');
  await page.setViewportSize(mobile);
  await layout(page, '390-rpi');
  await start();
  await click('暂停');
  assert.match(await dialog.innerText(), /撤销 Gate RPI 余单/);
  await click('确认暂停');
  await click('继续执行');
  assert.match(await dialog.innerText(), /Gate RPI 挂单，OKX/);
  await click('确认继续实盘');
  await progress.getByText('执行中', { exact: true }).waitFor();
  await service.tick();
  await refresh();
  await progress.getByText(/已配对 5 \/ 5 股/).waitFor();
  assert.deepEqual(orders.map(o => [o.venue, o.side, o.tif, o.reduceOnly]), [
    ['GATE', 'BUY', 'RPI', false], ['OKX', 'SELL', 'IOC', false],
  ]);
  await click('填入平仓计划');
  await click('预览实盘平仓');
  await preview.getByText(/只减平仓.*卖出 Gate，买入 OKX/).waitFor();
  await start();
  await service.tick();
  await refresh();
  await progress.getByText('已完成', { exact: true }).waitFor();
  assert.deepEqual(orders.slice(2).map(o => [o.venue, o.side, o.tif, o.reduceOnly]), [
    ['GATE', 'SELL', 'RPI', true], ['OKX', 'BUY', 'IOC', true],
  ]);
  await page.locator('.cx-history > summary').click();
  await click('近期成交');
  const pairs = page.locator('.cx-pairs tbody tr');
  await pairs.first().waitFor();
  assert.equal(await pairs.filter({ hasText: 'RPI + IOC' }).count(), 2);
  await page.locator('.cx-history > summary').click();

  // Replay a disconnected, partially filled pair. Never offer FOK absence proof or external handoff.
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: {
      ...body, pendingId: '3', pendingFill: '1.5', iocId: '4', iocConflict: true,
      owned: { GATE: '3.5', OKX: '-5', BINANCE: '0' },
      job: { ...body.job, status: 'review', message: '撤单待核', done: '0', batches: 0,
        pending: orders[2], makerFilled: '1.5', ioc: { ...orders[3], qty: '1.5' } },
    } });
  });
  await refresh();
  await progress.getByText(/挂单已知成交下限 1.5 股，本单已入账 1.5 股/).waitFor();
  assert.equal(await page.getByText(/已受理，将在每批发送前重新核对/).count(), 0);
  assert.match(await progress.innerText(), /已入账净敞口 -1.5 股，实际敞口待核/);
  assert.match(await progress.innerText(), /对冲回报冲突/);
  for (const label of ['归档查无委托', '已在外部全平', '继续执行']) assert.equal(await button(label).count(), 0);
  await layout(page, '390-rpi-pending');
  await page.setViewportSize(viewport);
  await layout(page, '1280-rpi-pending');
  await click('核对订单与持仓');
  assert.match(await dialog.innerText(), /尝试撤销余单/);
  await click('取消');
});

test('CrossEx 真实页面与路由，替身账户分批开平、回执恢复、残腿核对和陈旧保护，1280 / 390', async t => {
  const browser = await launchBrowser();
  const { site, service, positions, orders, flags } = await tradingSite(t);
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = label => page.getByRole('dialog').getByRole('button', { name: label, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const start = async action => {
    await click('预览实盘' + action);
    await click('确认实盘计划');
    await confirm('确认发送实盘委托');
    await page.locator('.cx-progress').getByText('执行中').waitFor();
  };
  const stateUrls = [];
  let setupPosts = 0;
  page.on('request', r => {
    if (r.url().includes('/api/crossex/state?')) stateUrls.push(r.url());
    if (r.url().includes('/write/crossex/setup')) setupPosts++;
  });
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  assert.ok(stateUrls.some(u => u.includes('short=BINANCE') && u.includes('history=0')));
  assert.ok(await button('预览实盘开仓').isDisabled());
  await layout(page, '1280');
  await page.setViewportSize(mobile);
  await click('OKX');
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await layout(page, '390');
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('连接账户');
  await page.getByLabel('Gate API Key').fill('   ');
  await page.getByLabel('Gate API Secret').fill('   ');
  await click('验证并连接');
  await page.locator('.cx-setup [role="alert"]').getByText(/请填写 Gate API Key 和 Secret/).waitFor();
  assert.equal(setupPosts, 0);
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.equal(await page.getByLabel('Gate API Key').inputValue(), '   ');
  await page.getByLabel('Gate API Key').fill('bad key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await page.locator('.cx-setup [role="alert"]').getByText(/可见 ASCII/).waitFor();
  assert.equal(setupPosts, 0);
  assert.equal(await page.getByLabel('Gate API Key').inputValue(), 'bad key');
  await page.getByLabel('Gate API Key').fill('fixture-key');
  await page.locator('.cx-setup [role="alert"]').waitFor({ state: 'hidden' });
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并连接');
  await confirm('确认连接');
  await page.getByText('Gate CrossEx · UID 31415').waitFor();
  assert.equal(flags.historyReads, 0);
  // Switching short venue keeps the page & expanded account panel mounted without flashing empty.
  await page.getByLabel('目标倍数').fill('18');
  await page.getByText(/更换密钥 ·/).click();
  for (const name of ['移除连接', '修改杠杆', '验证并更换']) assert.ok(await button(name).isEnabled());
  await page.evaluate(() => { window.__cxSetup = document.querySelector('.cx-setup'); });
  const okxGate = Promise.withResolvers();
  await page.route('**/api/crossex/state?short=OKX*', async route => {
    const reply = await route.fetch();
    await okxGate.promise;
    await route.fulfill({ response: reply });
  }, { times: 1 });
  try {
    await click('OKX');
    await page.locator('.cx-header').getByText('切换中…').waitFor();
    assert.equal(await page.evaluate(() => document.querySelector('.cx-setup') === window.__cxSetup), true);
    assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
    for (const name of ['预览实盘开仓', '移除连接', '修改杠杆', '验证并更换']) assert.ok(await button(name).isDisabled());
    await page.locator('.cx-ticket').getByText('正在切换空腿盘口').waitFor();
  } finally { okxGate.resolve(); }
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.cx-setup') === window.__cxSetup), true);
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.cx-setup') === window.__cxSetup), true);
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await click('修改杠杆');
  await confirm('取消');
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '18');
  await page.getByLabel('目标倍数').fill('50');
  await page.getByText(/目标杠杆超过当前风险档位上限/).waitFor();
  assert.ok(await button('修改杠杆').isDisabled());
  // The unselected, empty short uses its own server-side tier and the verified refusal hint.
  await page.getByLabel('调整实盘杠杆').selectOption('OKX');
  await page.getByLabel('目标倍数').fill('50');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await page.getByText(/已被拒绝.*目标杠杆超过当前风险档位上限/).waitFor();
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '50');
  await page.getByLabel('调整实盘杠杆').selectOption('GATE');
  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await page.getByText(/Gate · 21×/).waitFor();
  assert.equal(await page.getByLabel('目标倍数').inputValue(), '');
  await click('账户与杠杆');
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('2000');
  await page.getByLabel('每批上限').fill('1000');
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('取消');
  assert.equal(orders.length, 0);
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  assert.equal(await button('确认实盘计划').count(), 0);
  // Hold the accepted start until a newer pause succeeds, then drop the old response.
  let starts = 0;
  const held = Promise.withResolvers();
  await page.route('**/api/trade-requests/v1/write/crossex/start', async route => {
    starts++;
    if (starts > 1) return route.continue();
    const reply = await route.fetch();
    assert.equal(reply.status(), 200);
    await held.promise;
    await route.abort();
  });
  try {
    await start('开仓');
    assert.equal(starts, 1);
    assert.ok(await button('停止任务').isEnabled());
    await service.tick();
    await click('暂停');
    await confirm('确认暂停');
    await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  } finally { held.resolve(); }
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  // Remaining margin is based on the live job, independent of the editable 2,000-share draft.
  await page.getByText(/本任务剩余 1000 股，含缓冲所需保证金 1,016\.68 USDT/).waitFor();
  const jobMargin = page.locator('.cx-progress').getByRole('group', { name: '预计占用保证金' });
  await jobMargin.getByText('1,982.38 USDT').waitFor();
  assert.equal(await page.getByText(/草稿开仓估算|实际持仓与本次开仓进度不一致/).count(), 0);
  for (const name of ['继续执行', '已在外部全平']) assert.ok(await button(name).isEnabled());
  const pausedOkxGate = Promise.withResolvers();
  await page.route('**/api/crossex/state?short=OKX*', async route => {
    const reply = await route.fetch();
    await pausedOkxGate.promise;
    await route.fulfill({ response: reply });
  }, { times: 1 });
  try {
    await click('OKX');
    await page.locator('.cx-header').getByText('切换中…').waitFor();
    for (const name of ['继续执行', '已在外部全平']) assert.ok(await button(name).isDisabled());
  } finally { pausedOkxGate.resolve(); }
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await jobMargin.locator('.cx-task-stat b').filter({ hasText: '—' }).waitFor();
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  flags.accountOffline = true;
  await refresh();
  await page.getByText(/未核实前不能继续执行/).waitFor();
  assert.equal(await page.getByText(/本任务剩余/).count(), 0);
  await jobMargin.locator('.cx-task-stat b').filter({ hasText: '—' }).waitFor();
  assert.ok(await button('继续执行').isDisabled());
  assert.ok(await button('停止任务').isEnabled());
  assert.equal(await page.getByText(/已按原号/).count(), 0);
  flags.accountOffline = false;
  await refresh();
  await click('继续执行');
  await page.getByRole('dialog').getByText(/账户 31415 · 每腿剩余 1000 股/).waitFor();
  // Same UID, status and remaining size, but a later pause superseded this confirmation.
  const statePath = '**/api/crossex/state?*';
  await page.route(statePath, async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, revision: state.revision + 1, notice: '测试版本切换' } });
  });
  await page.getByText('测试版本切换').waitFor();
  await confirm('确认继续实盘');
  await page.getByText(/账户、任务或剩余股数已变化/).waitFor();
  await page.unroute(statePath);
  await refresh();
  await page.getByText('测试版本切换').waitFor({ state: 'hidden' });
  await click('继续执行');
  await confirm('确认继续实盘');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.getByText(/已配对 2000 \/ 2000 股/).waitFor();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });
  await page.locator('.cx-history').getByText('展开后加载最近 100 条委托与成交').waitFor();
  const historyResponse = page.waitForResponse(res =>
    res.url().includes('/api/crossex/state?short=BINANCE') && !res.url().includes('history=0') && res.ok());
  const beforeExpand = flags.historyReads;
  await page.locator('.cx-history > summary').click();
  const expanded = await (await historyResponse).json();
  assert.equal(expanded.historyLoaded, true);
  assert.ok(expanded.orders.length >= 4);
  assert.ok(flags.historyReads > beforeExpand);
  await click('近期委托');
  await page.locator('.cx-history tbody tr').first().waitFor();
  assert.ok(await page.locator('.cx-history tbody tr').count() >= 4);
  await click('近期成交');
  await page.locator('.cx-history tbody tr').first().waitFor();
  assert.ok(await page.locator('.cx-history tbody tr').count() >= 4);
  await page.locator('.cx-history > summary').click();
  await page.locator('.cx-history:not([open])').waitFor();
  await click('填入平仓计划');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  await service.tick();
  await refresh();
  await page.getByText(/已配对 1000 \/ 2000 股/).waitFor();
  await click('停止任务');
  await confirm('确认停止任务');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.ok(orders.slice(4).every(o => o.reduceOnly));
  assert.equal(positions.GATE, '1000');
  await click('填入平仓计划');
  flags.stale = true;
  await refresh();
  await page.getByText(/盘口缺失或过期/).first().waitFor();
  assert.ok(await button('预览实盘平仓').isDisabled());
  flags.stale = false;
  await refresh();
  await click('单次');
  await page.getByLabel('最低价差', { exact: false }).fill('-60');
  await start('平仓');
  flags.skipHedge = true;
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  await page.getByText(/正在自动等待价差补对冲/).waitFor();
  assert.equal(positions.BINANCE, '-1000');
  await click('停止任务');
  await confirm('确认停止任务');
  await page.getByText(/空头残腿 1000 股/).waitFor();
  assert.ok(await button('预览实盘平仓').isDisabled());
  for (const name of ['核对订单与持仓', '已在外部全平']) assert.ok(await button(name).isEnabled());
  const reviewOkxGate = Promise.withResolvers();
  await page.route('**/api/crossex/state?short=OKX*', async route => {
    const reply = await route.fetch();
    await reviewOkxGate.promise;
    await route.fulfill({ response: reply });
  }, { times: 1 });
  try {
    await click('OKX');
    await page.locator('.cx-header').getByText('切换中…').waitFor();
    for (const name of ['核对订单与持仓', '已在外部全平']) assert.ok(await button(name).isDisabled());
  } finally { reviewOkxGate.resolve(); }
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await click('Binance');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('已在外部全平');
  await confirm('取消');
  await page.locator('.cx-history > summary').click();
  await click('近期成交');
  await layout(page, '390-review');
  assert.equal(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]).includes('fixture-secret')), false);
});

test('CrossEx 带仓只调 Binance 5× 到 20×，旧确认不派发，低保证金禁止下调，1280 / 390', async t => {
  const leverage = { GATE: '5', BINANCE: '5', OKX: '5' };
  const { site, service, positions, orders, changes, flags } = await tradingSite(t, leverage);
  const send = (op, data) => service.command(op, { requestId: 'seed-' + op, confirm: true, ...data }, 'fixture');
  const snapshot = () => service.state('BINANCE');
  await send('setup', { credentials: { key: 'fixture-key', secret: 'fixture-secret' }, bindingVersion: (await snapshot()).bindingVersion });
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '151.8', slice: '151.8', intervalSec: 15, slippageBps: '5',
    spreadBps: '-50', capital: '100000', gateLeverage: '5', shortLeverage: '5', feeBps: '5', dividend: '0',
  }, 'fixture');
  await send('start', { previewId });
  await service.tick();
  flags.available = '502.69';
  flags.initialMargin = '609.477';
  flags.positionVersion = 'a'.repeat(64);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('账户与杠杆').click();
  await page.getByLabel('调整实盘杠杆').selectOption('BINANCE');
  const target = page.getByLabel('目标倍数');
  const change = button('修改杠杆');
  await target.fill('1');
  await page.getByText(/可用保证金不足以降低杠杆/).waitFor();
  assert.ok(await change.isDisabled());
  assert.ok(await button('移除连接').isDisabled());
  await target.fill('20');
  await layout(page, '1280-leverage');
  await change.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText(/实仓 -151\.8 股.*5× 调至 20×/).waitFor();
  // Reconcile the same job at the same size. The dialog must still expire on a new revision.
  const { job } = await snapshot();
  await send('control', { jobId: job.id, action: 'reconcile' });
  const revision = (await snapshot()).revision;
  flags.initialMargin = '609.49';
  await page.locator('.cx-setup').getByText('609.49 USDT').waitFor();
  await button('确认修改杠杆').click();
  await page.getByText(/账户、任务、持仓或杠杆已变化/).waitFor();
  assert.deepEqual(changes, []);
  await page.setViewportSize(mobile);
  await target.fill('20');
  await layout(page, '390-leverage');
  await change.click();
  await dialog.getByText(/502\.69 USDT/).waitFor();
  const sent = page.waitForRequest(request => request.url().endsWith('/write/crossex/leverage'));
  flags.afterChange = () => {
    flags.initialMargin = '381.777';
    flags.available = '730.39';
  };
  await button('确认修改杠杆').click();
  const body = (await sent).postDataJSON();
  assert.equal(body.revision, revision);
  assert.equal(body.expectedPosition, '-151.8');
  assert.equal(body.positionVersion, flags.positionVersion);
  await page.locator('.cx-setup').getByText(/Binance · 20×/).waitFor();
  await page.locator('.cx-setup').getByText('381.78 USDT').waitFor();
  assert.deepEqual(changes, [['BINANCE', '20']]);
  assert.deepEqual(leverage, { GATE: '5', BINANCE: '20', OKX: '5' });
  assert.deepEqual(positions, { GATE: '151.8', BINANCE: '-151.8', OKX: '0' });
  assert.deepEqual((await snapshot()).owned, positions);
  assert.equal(orders.length, 2);
  // The exchange applied the change but the response was lost. A later read supersedes the pending receipt.
  flags.afterChange = () => { throw new Error('lost reply'); };
  await target.fill('5');
  await change.click();
  await button('确认修改杠杆').click();
  await button('核实未决杠杆').waitFor();
  await service.tick();
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const receipt = page.locator('.cx-receipt');
  await receipt.locator('summary').click();
  await receipt.getByText(/BINANCE 杠杆已核实为 5 倍/).waitFor();
  assert.equal(await page.locator('.callout').getByText(/杠杆已核实为/).count(), 0);
  assert.equal(await page.getByText(/结果待核对|杠杆待核实/).count(), 0);
  assert.deepEqual(changes, [['BINANCE', '20'], ['BINANCE', '5']]);
});

test('CrossEx 连接换版、原号封存、未决杠杆及查无委托的独立确认', async t => {
  const browser = await launchBrowser();
  let now = Date.now(), service, sent = 0, changed = 0, partial = false, gatePosition = '0';
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now, pause: async ms => { now += ms; },
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return { at: now, uid: '123', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, positions: { GATE: gatePosition, BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null };
        },
        async history() { return { orders: [], trades: [] }; },
        async setLeverage() { changed++; throw new Error('lost reply'); },
        async place(intent) {
          sent++;
          if (!partial) throw new Error('lost reply');
          if (intent.venue === 'GATE') gatePosition = intent.qty;
          return String(sent);
        },
        async lookup(intent, id) {
          if (!partial) return null;
          return { ...intent, id, filled: intent.venue === 'GATE' ? intent.qty : '120',
            average: intent.price, terminal: intent.venue === 'GATE', status: 'OPEN', at: now };
        },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, mobile);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  const key = 'tp:pending-trade:v1:/:crossex';
  const current = () => page.evaluate(key => sessionStorage.getItem(key), key);
  await page.goto(site.origin + '/#/crossex');
  await click('连接账户');
  await page.evaluate(() => sessionStorage.setItem('tp:pending-trade:v1:/:apyx', 'keep'));
  const fill = async () => {
    await page.getByLabel('Gate API Key').fill('fixture-key');
    await page.getByLabel('Gate API Secret').fill('fixture-secret');
  };
  await fill();
  let original;
  await page.route('**/api/trade-requests/v1/write/crossex/setup', route => {
    original = route.request().postDataJSON();
    return route.abort();
  }, { times: 1 });
  await click('验证并连接');
  await confirm('确认连接');
  const seal = '封存未到达的原号';
  await click(seal);
  await confirm('取消');
  assert.match(original.sessionScope, /^[a-f0-9]{64}$/);
  await page.route('**/api/crossex/seal', route => {
    assert.equal(route.request().postDataJSON().sessionScope, original.sessionScope);
    return route.fulfill({ json: { state: 'unknown' } });
  }, { times: 1 });
  await click(seal);
  await confirm('确认核查并封存');
  await page.getByText(/无法确认封存结果/).waitFor();
  assert.equal(JSON.parse(await current())[0].requestId, original.requestId);
  await click(seal);
  await confirm('确认核查并封存');
  await page.getByText(/已封存原号/).waitFor();
  assert.equal(await current(), null);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tp:pending-trade:v1:/:apyx')), 'keep');
  const late = await page.request.post(site.origin + '/api/trade-requests/v1/write/crossex/setup', {
    headers: { 'x-pa-executor': '1' }, data: original,
  });
  assert.equal(late.status(), 409);
  // A real server acceptance, but both the reply and all original receipt reads are lost.
  const statusPath = '**/api/trade-requests/v1/status?*';
  const setupPath = '**/api/trade-requests/v1/write/crossex/setup';
  let writes = 0;
  await page.route(statusPath, route => route.abort());
  await page.route(setupPath, async route => {
    if (++writes > 1) return route.continue();
    assert.equal((await route.fetch()).status(), 200);
    await route.abort();
  });
  await fill();
  await click('验证并连接');
  await confirm('确认连接');
  await page.getByText('Gate CrossEx · UID 123').waitFor();
  const pending = JSON.parse(await current());
  assert.equal(pending.length, 1);
  assert.equal(pending[0].sessionScope, original.sessionScope);
  await click('移除连接');
  await confirm('确认移除');
  await page.getByText(/仍在核对原请求/).waitFor();
  assert.equal(writes, 1);
  await page.unroute(statusPath);
  let oldReads = 0;
  page.on('request', r => { if (r.url().includes(pending[0].requestId)) oldReads++; });
  await site.login(page.context());
  await page.reload();
  await click('账户与杠杆');
  await page.getByText('Gate CrossEx · UID 123').waitFor();
  assert.equal(await page.getByText(pending[0].requestId, { exact: false }).count(), 0);
  await page.getByText(/更换密钥 ·/).click();
  await fill();
  await click('验证并更换');
  const rotated = page.waitForResponse(r => r.url().endsWith('/write/crossex/setup') && r.ok());
  await confirm('确认更换');
  const update = (await rotated).request().postDataJSON();
  assert.match(update.sessionScope, /^[a-f0-9]{64}$/);
  assert.notEqual(update.sessionScope, original.sessionScope);
  assert.notEqual(update.requestId, pending[0].requestId);
  await page.locator('.cx-setup details:not([open])').waitFor();
  assert.equal(writes, 2);
  assert.equal(oldReads, 0);
  assert.deepEqual(JSON.parse(await current()), pending);

  // A concurrent same-UID credential rotation must also discard stale drafts and invalidate an open confirmation.
  const rotate = async requestId => service.command('setup', {
    confirm: true, requestId, bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'new', secret: requestId },
  }, 'second-session');
  await page.getByText(/更换密钥 ·/).click();
  await page.getByLabel('Gate API Key').fill('bad key');
  await page.getByLabel('Gate API Secret').fill('fixture-secret');
  await click('验证并更换');
  await page.locator('.cx-setup [role="alert"]').getByText(/可见 ASCII/).waitFor();
  assert.equal(writes, 2);
  await rotate('rotate-1');
  await refresh();
  await page.locator('.cx-setup details:not([open])').waitFor();
  assert.equal(await page.getByLabel('Gate API Secret').inputValue(), '');
  assert.equal(await page.locator('.cx-setup [role="alert"]').count(), 0);
  await click('移除连接');
  await rotate('rotate-2');
  await page.waitForResponse(res => res.url().includes('/api/crossex/state?') && res.ok());
  await confirm('确认移除');
  await page.getByText(/账户状态已变化/).waitFor();
  assert.equal((await service.state('BINANCE')).configured, true);

  await page.getByLabel('目标倍数').fill('21');
  await click('修改杠杆');
  await confirm('确认修改杠杆');
  await button('核实未决杠杆').waitFor();
  for (const name of ['移除连接', '修改杠杆', '预览实盘开仓', '核实未决杠杆']) assert.ok(await button(name).isDisabled());
  await page.getByText(/更换密钥 ·/).click();
  assert.ok(await button('验证并更换').isEnabled());
  now += 120001;
  await refresh();
  await click('核实未决杠杆');
  await confirm('确认按现场杠杆结清');
  await button('核实未决杠杆').waitFor({ state: 'hidden' });
  assert.equal(changed, 1);
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('确认发送实盘委托');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText('自动恢复中', { exact: true }).waitFor();
  assert.equal(await button('归档查无委托').count(), 0);
  await click('暂停');
  await confirm('确认暂停');
  await button('归档查无委托').waitFor();
  assert.ok(await button('归档查无委托').isDisabled());
  now += 120001;
  await refresh();
  await click('归档查无委托');
  await confirm('确认从未创建并归档');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  assert.equal(sent, 1);
  await layout(page, '390-archive');
  partial = true;
  await click('预览实盘开仓');
  await click('确认实盘计划');
  await confirm('确认发送实盘委托');
  await page.locator('.cx-progress').getByText('执行中').waitFor();
  await service.tick();
  await refresh();
  await page.getByText(/已知成交下限 120 股.*净敞口待核/).waitFor();
  await page.getByText(/订单号 3/).waitFor();
  assert.equal(await page.getByText(/头残腿/).count(), 0);
  assert.equal(await button('已在外部全平').count(), 0);
  assert.equal(await button('归档查无委托').count(), 0);
  let conflict = false;
  await page.route('**/api/crossex/state?*', async route => {
    const state = await (await route.fetch()).json();
    await route.fulfill({ json: { ...state, pendingPositive: true, pendingFill: conflict ? '120' : '0', pendingConflict: conflict } });
  });
  await refresh();
  await page.getByText(/有成交迹象，数量待核/).waitFor();
  assert.equal(await page.getByText(/已知成交下限|本任务剩余/).count(), 0);
  conflict = true;
  await refresh();
  await page.getByText(/回报冲突，无法确认成交数量，不能结清/).waitFor();
  assert.equal(await page.getByText(/已知成交下限|本任务剩余/).count(), 0);
});

test('CrossEx 历史失败与在途态、展开保预览、确认窗过期与切腿 500/403/401 清空快照', async t => {
  const browser = await launchBrowser();
  let now = Date.now(), service, historyFail = false;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now, pause: async ms => { now += ms; },
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return { at: now, uid: '7788', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null };
        },
        async history() {
          if (historyFail) throw new Error('CrossEx 历史接口超时');
          return { orders: [], trades: [] };
        },
        async setLeverage() {},
        async place() { throw new Error('unexpected place'); },
        async lookup() { return null; },
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'init-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'init-session');
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = () => page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  let startPosts = 0;
  page.on('request', r => { if (r.url().includes('/crossex/start')) startPosts++; });
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await click('账户与杠杆');
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  // Expanding history must keep an active 30s preview intact and display in-flight loading instead of empty copy.
  await click('按股数');
  await page.getByLabel('每腿总股数', { exact: false }).fill('100');
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  await click('预览实盘开仓');
  await page.locator('.cx-preview').getByText(/实盘预览 · 剩余/).waitFor();
  assert.ok(await button('确认实盘计划').isEnabled());
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 展开后加载最近 100 条委托与成交').waitFor();
  const expandGate = Promise.withResolvers();
  await page.route(
    url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'BINANCE' && !url.searchParams.has('history'),
    async route => {
      const reply = await route.fetch();
      await expandGate.promise;
      await route.fulfill({ response: reply });
    },
    { times: 1 },
  );
  try {
    await page.locator('.cx-history > summary').click();
    await page.locator('.cx-header').getByText('读取记录…').waitFor();
    assert.equal(await page.locator('.cx-header').getByText('切换中…').count(), 0);
    assert.equal(await page.locator('.cx-preview').count(), 1);
    await page.locator('.cx-ticket').getByText('正在读取账户记录').waitFor();
    assert.ok(await button('确认实盘计划').isDisabled());
    await page.locator('.cx-history > summary').getByText('当前挂单 0 · 正在加载近期记录…').waitFor();
    await click('近期委托');
    await page.locator('.cx-history').getByText('正在加载最近 100 条委托与成交…').waitFor();
    assert.equal(await page.locator('.cx-history').getByText('暂无委托记录').count(), 0);
    await click('近期成交');
    await page.locator('.cx-history').getByText('正在加载最近 100 条委托与成交…').waitFor();
    assert.equal(await page.locator('.cx-history').getByText('暂无成交记录').count(), 0);
  } finally { expandGate.resolve(); }
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 0 · 成交 0').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 1);
  assert.ok(await button('确认实盘计划').isEnabled());

  // Preview expiring while the confirmation dialog is open must be blocked by the latest clock before any start POST.
  await click('确认实盘计划');
  await page.getByRole('dialog').getByText(/确认实盘开仓/).waitFor();
  now += 31_000;
  await page.locator('.cx-preview').getByText('已失效，请重新预览').waitFor();
  await confirm('确认发送实盘委托');
  await page.getByText(/预览已失效或行情条件变化，请重新核对/).waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 0);
  assert.equal(startPosts, 0);

  // History failure must never show zero counts in summary or empty-list placeholders in order/trade tabs.
  historyFail = true;
  await refresh();
  await page.locator('.cx-history .callout.error').getByText(/历史接口超时/).waitFor();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 — · 成交 — · 历史读取失败').waitFor();
  assert.doesNotMatch(await page.locator('.cx-history > summary').innerText(), /委托 0|成交 0/);
  await page.locator('.cx-history').getByText('历史记录读取失败，请刷新重试').waitFor();
  assert.equal(await page.locator('.cx-history').getByText('暂无成交记录').count(), 0);
  await click('近期委托');
  await page.locator('.cx-history').getByText('历史记录读取失败，请刷新重试').waitFor();
  assert.equal(await page.locator('.cx-history').getByText('暂无委托记录').count(), 0);
  const errorStatePath = '**/api/crossex/state?*';
  const injectHistoryError = async route => {
    const body = await (await route.fetch()).json();
    await route.fulfill({ json: { ...body, historyError: '历史接口超时', historyLoaded: false, orders: [], trades: [] } });
  };
  await page.route(errorStatePath, injectHistoryError);
  const collapsedReply = page.waitForResponse(res => res.url().includes('/api/crossex/state?short=BINANCE&history=0') && res.ok());
  await page.locator('.cx-history > summary').click();
  await collapsedReply;
  await page.locator('.cx-history:not([open])').waitFor();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 — · 成交 — · 历史读取失败').waitFor();
  assert.doesNotMatch(await page.locator('.cx-history > summary').innerText(), /委托 0|成交 0/);
  await page.unroute(errorStatePath, injectHistoryError);
  historyFail = false;
  await refresh();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 展开后加载最近 100 条委托与成交').waitFor();

  // Short-venue switch hitting 500, 403, or 401 must immediately clear retained UID & balance.
  const okxMatcher = url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'OKX';
  const binanceMatcher = url => url.pathname === '/api/crossex/state' && url.searchParams.get('short') === 'BINANCE';
  const okx500 = route => route.fulfill({ status: 500, json: { message: '空腿服务异常' } });
  await page.route(okxMatcher, okx500);
  await click('OKX');
  await page.getByText('无法读取 CrossEx').waitFor();
  await page.getByText('空腿服务异常').waitFor();
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  assert.equal(await page.locator('.cx-desk').count(), 0);
  const retryGate = Promise.withResolvers();
  await page.route(okxMatcher, async route => {
    const reply = await route.fetch();
    await retryGate.promise;
    await route.fulfill({ response: reply });
  }, { times: 1 });
  await page.unroute(okxMatcher, okx500);
  try {
    if (await button('重新连接').isVisible()) await click('重新连接');
    await page.getByText('正在读取 CrossEx 规则与 KORU 盘口…').waitFor();
    assert.equal(await page.getByText('UID 7788').count(), 0);
    assert.equal(await page.getByText('100,000').count(), 0);
  } finally { retryGate.resolve(); }
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  const binance403 = route => route.fulfill({ status: 403, json: { message: '拒绝访问 CrossEx' } });
  await page.route(binanceMatcher, binance403);
  await click('Binance');
  await page.getByText('无法读取 CrossEx').waitFor();
  await page.getByText('拒绝访问 CrossEx').waitFor();
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  assert.equal(await page.locator('.cx-desk').count(), 0);
  await page.unroute(binanceMatcher, binance403);
  if (await button('重新连接').isVisible()) await click('重新连接');
  await page.locator('.cx-quote').getByText('Binance · 空').waitFor();
  await page.getByText('Gate CrossEx · UID 7788').waitFor();

  const okx401 = route => route.fulfill({ status: 401, json: { message: '会话已过期' } });
  await page.route(okxMatcher, okx401);
  await click('OKX');
  await page.locator('.cx-desk').waitFor({ state: 'hidden' });
  assert.equal(await page.getByText('UID 7788').count(), 0);
  assert.equal(await page.getByText('100,000').count(), 0);
  await page.unroute(okxMatcher, okx401);
});

test('CrossEx 近期成交截断时，历史成本范围和实仓残腿分别展示', async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'history-position-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let short = '-1000';
  await page.route('**/api/crossex/state?*', async route => {
    const response = await route.fetch();
    const state = await response.json();
    state.account.positions = state.owned = { GATE: '1000', BINANCE: short, OKX: '0' };
    if (state.historyLoaded) {
      // 50 fills per leg. Only the last 44 fills per leg have their orders in the window.
      state.ordersTruncated = state.tradesTruncated = true;
      state.trades = Array.from({ length: 100 }, (_, i) => ({
        id: 'fill-' + i, orderId: 'order-' + (i < 88 ? i % 2 : i),
        venue: i % 2 ? 'GATE' : 'BINANCE', side: i % 2 ? 'BUY' : 'SELL',
        qty: '20', price: '10', fee: '0.01', feeCoin: 'USDT', at: state.now - Math.floor(i / 2) * 6000,
      }));
      state.orders = state.trades.slice(0, 2).map(fill => ({
        id: fill.orderId, venue: fill.venue, side: fill.side, text: 'cx-' + fill.orderId,
        qty: '880', filled: '880', average: '10', price: '10', reduceOnly: false,
        terminal: true, status: 'FILLED', at: fill.at,
      }));
    }
    await route.fulfill({ response, json: state });
  });
  await page.goto(site.origin + '/#/crossex');
  const positions = page.locator('.cx-positions-panel');
  const history = page.locator('.cx-history');
  await positions.getByText(/已配对 1,?000 股/).waitFor();
  await history.locator('summary').click();
  await history.getByRole('button', { name: '近期成交', exact: true }).click();
  await history.getByText(/12 组成交记录未计入配对成本，其中 2 组位于截断尾部/).waitFor();
  assert.match(await history.innerText(), /1 批 · 880 股/);
  assert.match(await history.innerText(), /手续费为 0\.12 USDT/);
  assert.doesNotMatch(await history.innerText(), /未配对|残腿/);
  assert.equal(await history.getByRole('alert').count(), 0);
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    const notice = history.locator('.callout.info');
    await notice.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await notice.getByRole('button', { name: '查看全部成交' }).click({ trial: true });
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await notice.screenshot({ path: `output/playwright/crossex-${size.width}-history-notice.png` });
    }
  }

  short = '-980';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await positions.getByText('残腿 20 股', { exact: true }).waitFor();
  assert.match(await history.innerText(), /历史记录可能不完整/);
  assert.doesNotMatch(await history.innerText(), /未配对|残腿/);
});

test('CrossEx 成交历史展示双腿配对差价损失、分币种手续费、缺费降级与截断提示，1280 / 390', async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const now = Date.now();
  const openOrder = {
    id: '201', venue: 'GATE', side: 'BUY', qty: '30', price: '10.00', reduceOnly: false, text: 'cx-open-partial',
    status: 'PARTIALLY_FILLED', terminal: false, filled: '10', average: '10.00', at: now - 1_500, fee: '0.04', feeCoin: 'USDT',
  };
  const baseOrders = [
    // Batch 1 (open): Gate buy 100 @ 10.01 (notional 1001, fee from split trades: +0.30 - 0.05 = 0.25 USDT)
    // Binance sell 100 @ 10.00 (notional 1000, fee 0.50 USDT) => spreadLoss +1 USDT, total fee 0.75 USDT, totalCost +1.75 USDT
    {
      id: '101', venue: 'GATE', side: 'BUY', qty: '100', price: '10.05', reduceOnly: false, text: 'cx-open-g',
      status: 'FILLED', terminal: true, filled: '100', average: '10.01', at: now - 50_000,
    },
    {
      id: '102', venue: 'BINANCE', side: 'SELL', qty: '100', price: '9.99', reduceOnly: false, text: 'cx-open-b',
      status: 'FILLED', terminal: true, filled: '100', average: '10.00', at: now - 49_500, fee: '0.5', feeCoin: 'USDT',
    },
    // Batch 2 (close): Gate sell 50 @ 10.10 (505, fee 0.02 GT), OKX buy 50 @ 10.00 (500, fee 0.25 USDT)
    // => spreadLoss -5 USDT (gain), non-USDT fee => totalCost unavailable
    {
      id: '103', venue: 'GATE', side: 'SELL', qty: '50', price: '10.05', reduceOnly: true, text: 'cx-close-g',
      status: 'FILLED', terminal: true, filled: '50', average: '10.10', at: now - 30_000, fee: '0.02', feeCoin: 'GT',
    },
    {
      id: '104', venue: 'OKX', side: 'BUY', qty: '50', price: '10.05', reduceOnly: true, text: 'cx-close-o',
      status: 'FILLED', terminal: true, filled: '50', average: '10.00', at: now - 29_600, fee: '0.25', feeCoin: 'USDT',
    },
    // Batch 3 (open, missing fee on Binance leg): Gate buy 10 @ 10.00 (100, fee 0.05 USDT), Binance sell 10 @ 10.00 (100, no fee)
    // => spreadLoss 0, fee 0.05 USDT（部分缺费）, cost unavailable ('missing-fee')
    {
      id: '106', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', reduceOnly: false, text: 'cx-mf-g',
      status: 'FILLED', terminal: true, filled: '10', average: '10.00', at: now - 20_000, fee: '0.05', feeCoin: 'USDT',
    },
    {
      id: '107', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.00', reduceOnly: false, text: 'cx-mf-b',
      status: 'FILLED', terminal: true, filled: '10', average: '10.00', at: now - 19_800,
    },
    // Batch 4 (open, unknown feeCoin): Gate buy 5 @ 10.00 (50, fee 0.01 no coin), OKX sell 5 @ 10.00 (50, fee 0.02 USDT)
    {
      id: '108', venue: 'GATE', side: 'BUY', qty: '5', price: '10.00', reduceOnly: false, text: 'cx-unk-g',
      status: 'FILLED', terminal: true, filled: '5', average: '10.00', at: now - 10_000, fee: '0.01',
    },
    {
      id: '109', venue: 'OKX', side: 'SELL', qty: '5', price: '10.00', reduceOnly: false, text: 'cx-unk-o',
      status: 'FILLED', terminal: true, filled: '5', average: '10.00', at: now - 9_800, fee: '0.02', feeCoin: 'USDT',
    },
    // Unmatched residual leg (no matching short leg)
    {
      id: '105', venue: 'GATE', side: 'BUY', qty: '20', price: '10.00', reduceOnly: false, text: 'cx-res-g',
      status: 'FILLED', terminal: true, filled: '20', average: '10.00', at: now - 2_000, fee: '0.1', feeCoin: 'USDT',
    },
  ];
  const baseTrades = [
    { id: 't101a', orderId: '101', venue: 'GATE', side: 'BUY', qty: '60', price: '10.00', at: now - 50_100, fee: '0.3', feeCoin: 'USDT', feeRate: '0.0005', role: 'TAKER' },
    { id: 't101b', orderId: '101', venue: 'GATE', side: 'BUY', qty: '40', price: '10.025', at: now - 50_000, fee: '-0.05', feeCoin: 'USDT', feeRate: '-0.0001', role: 'MAKER' },
    { id: 't102', orderId: '102', venue: 'BINANCE', side: 'SELL', qty: '100', price: '10.00', at: now - 49_500, fee: '0.5', feeCoin: 'USDT', feeRate: '0.0005', role: 'TAKER' },
    { id: 't103', orderId: '103', venue: 'GATE', side: 'SELL', qty: '50', price: '10.10', at: now - 30_000, fee: '0.02', feeCoin: 'GT', role: 'TAKER' },
    { id: 't104', orderId: '104', venue: 'OKX', side: 'BUY', qty: '50', price: '10.00', at: now - 29_600, fee: '0.25', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't106', orderId: '106', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', at: now - 20_000, fee: '0.05', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't107', orderId: '107', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.00', at: now - 19_800, role: 'TAKER' },
    { id: 't108', orderId: '108', venue: 'GATE', side: 'BUY', qty: '5', price: '10.00', at: now - 10_000, fee: '0.01', role: 'TAKER' },
    { id: 't109', orderId: '109', venue: 'OKX', side: 'SELL', qty: '5', price: '10.00', at: now - 9_800, fee: '0.02', feeCoin: 'USDT', role: 'TAKER' },
    { id: 't105', orderId: '105', venue: 'GATE', side: 'BUY', qty: '20', price: '10.00', at: now - 2_000, fee: '0.1', feeCoin: 'USDT', role: 'TAKER' },
    // Partial fill of active openOrder (id 201) -> excluded from pairing as non-terminal!
    { id: 't201', orderId: '201', venue: 'GATE', side: 'BUY', qty: '10', price: '10.00', at: now - 1_500, fee: '0.04', feeCoin: 'USDT', role: 'TAKER' },
  ];
  let mode = 'setup';
  let service;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now,
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return {
            at: now, uid: '8899', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: mode === 'full' ? [openOrder] : [], openBlocked: null,
          };
        },
        async history() {
          if (mode === 'usdc') {
            const id = '11111111-1111-4111-8111-111111111111';
            const filled = { qty: '0.01', filled: '0.01', terminal: true, status: 'FILLED', reduceOnly: false, orderType: 'LIMIT' };
            return { trades: [], orders: [
              { ...filled, venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'BUY', at: now - 500, price: '99999', average: '99999', id: '801', tif: 'POC', text: 'cx-m-' + id },
              { ...filled, venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'SELL', at: now - 400, price: '100001', average: '100001', id: '802', tif: 'IOC', text: 'cx-i-' + id + '-0123456789abcdef' },
            ] };
          }
          if (mode === 'unmatched-order-only') {
            return {
              orders: [baseOrders[8]], trades: [],
              ordersTruncated: false, tradesTruncated: false,
            };
          }
          if (mode === 'mixed-quotes') {
            const usdt = baseOrders.slice(0, 2).map(o => ({ ...o, fee: '0.1', feeCoin: 'USDT' }));
            const usdc = usdt.map(o => ({
              ...o, id: o.id + '-usdc', text: o.text + '-usdc', symbol: o.venue + '_FUTURE_EWY_USDC',
            }));
            return { orders: [...usdt, ...usdc], trades: [], ordersTruncated: false, tradesTruncated: false };
          }
          if (mode === 'split-no-fee') {
            const trades = [1, 2, 3].map(n => ({
              id: 'split-' + n, orderId: 'one-order', venue: 'GATE', side: 'BUY', qty: '3', price: '10', at: now - n,
            }));
            return { orders: [], trades, ordersTruncated: true, tradesTruncated: false };
          }
          if (mode === 'empty-truncated') {
            return {
              orders: [], trades: [],
              ordersTruncated: true, tradesTruncated: true,
            };
          }
          return { orders: baseOrders, trades: baseTrades, ordersTruncated: true, tradesTruncated: true };
        },
        async setLeverage() {},
        async place() { throw new Error('unused'); },
        async lookup() { return null; },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'hist-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'hist-session');
  mode = 'full';

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: '账户与杠杆', exact: true }).click();
  await page.getByText('Gate CrossEx · UID 8899').waitFor();
  await page.locator('.cx-history > summary').click();
  await page.locator('.cx-history > summary').getByText('当前挂单 1 · 委托 9 · 成交 11').waitFor();

  // Open orders tab renders fee column on PARTIALLY_FILLED open order
  const openRow201 = page.locator('.cx-history tbody tr').filter({ hasText: '201 / cx-open-partial' });
  await openRow201.waitFor();
  assert.match(await openRow201.innerText(), /0\.04 USDT/);

  // Orders tab displays truncation callout + resolved fee column (order 101 resolves 0.25 USDT from its two fills)
  await page.getByRole('button', { name: '近期委托', exact: true }).click();
  assert.match(await page.locator('.cx-history').innerText(), /近期委托最多显示 100 条，历史记录可能不完整/);
  const orderRow101 = page.locator('.cx-history tbody tr').filter({ hasText: '101 / cx-open-g' });
  await orderRow101.waitFor();
  assert.match(await orderRow101.innerText(), /0\.25 USDT/);

  // The cost note includes the active order and the isolated fill without implying any position imbalance.
  await page.getByRole('button', { name: '近期成交', exact: true }).click();
  await page.locator('.cx-history-metrics').waitFor();
  const historyText = await page.locator('.cx-history').innerText();
  assert.match(historyText, /历史记录可能不完整。近期委托和成交各最多显示 100 条/);
  assert.match(historyText, /2 组成交记录未计入配对成本/);
  assert.match(historyText, /手续费为 0\.14 USDT（部分缺费）/);
  assert.doesNotMatch(historyText, /未配对|残腿/);
  assert.match(historyText, /4 批 · 165 股/);
  assert.match(historyText, /-4 USDT/);
  assert.match(historyText, /1\.07 USDT \+ 0\.02 GT \+ 0\.01 未知币种（部分缺费）/);
  assert.match(historyText, /缺少部分手续费/);

  const pairRows = page.locator('.cx-history table.cx-pairs tbody tr');
  assert.equal(await pairRows.count(), 4);
  // Row 0: unknown feeCoin batch
  const unkText = await pairRows.nth(0).innerText();
  assert.match(unkText, /0\.02 USDT \+ 0\.01 未知币种/);
  assert.match(unkText, /存在未知币种手续费/);
  // Row 1: missing fee batch
  const mfText = await pairRows.nth(1).innerText();
  assert.match(mfText, /0\.05 USDT（部分缺费）/);
  assert.match(mfText, /缺少部分手续费/);
  // Row 2: close OKX (-5 USDT spread gain, 0.25 USDT + 0.02 GT, cost unavailable)
  const closeText = await pairRows.nth(2).innerText();
  assert.match(closeText, /平仓 · Gate \/ OKX/);
  assert.match(closeText, /-5 USDT/);
  assert.match(closeText, /0\.25 USDT \+ 0\.02 GT/);
  assert.match(closeText, /含非 USDT 手续费/);
  // Row 3: open Binance (+1 USDT spread loss, 0.75 USDT fee, +1.75 USDT total cost)
  const openText = await pairRows.nth(3).innerText();
  assert.match(openText, /开仓 · Gate \/ Binance/);
  assert.match(openText, /\+1 USDT/);
  assert.match(openText, /0\.75 USDT/);
  assert.match(openText, /\+1\.75 USDT/);

  // Verify computed CSS colors actually apply to .cx-up / .cx-down inside metrics & pair table (not overridden by defaults)
  const colors = await page.evaluate(() => {
    const metricDefault = getComputedStyle(document.querySelector('.cx-history-metrics .cx-metric strong:not(.cx-up):not(.cx-down)')).color;
    const metricUp = getComputedStyle(document.querySelector('.cx-history-metrics strong.cx-up')).color;
    const tdDefault = getComputedStyle(document.querySelector('table.cx-pairs tbody td:first-child')).color;
    const tdUp = getComputedStyle(document.querySelector('table.cx-pairs tbody td.cx-up')).color;
    const tdDown = getComputedStyle(document.querySelector('table.cx-pairs tbody td.cx-down')).color;
    return { metricDefault, metricUp, tdDefault, tdUp, tdDown };
  });
  assert.notEqual(colors.metricUp, colors.metricDefault);
  assert.notEqual(colors.tdUp, colors.tdDefault);
  assert.notEqual(colors.tdDown, colors.tdDefault);
  assert.notEqual(colors.tdUp, colors.tdDown);

  const tradeRows = page.locator('.cx-history table.cx-trades tbody tr');
  assert.equal(await tradeRows.count(), 11);
  const makerRow = tradeRows.filter({ hasText: 't101b / 101' });
  assert.match(await makerRow.innerText(), /-0\.05 USDT \(-1 bp\)/);
  assert.match(await makerRow.innerText(), /Maker/);

  await layout(page, '1280-history-fees');
  await page.setViewportSize(mobile);
  await layout(page, '390-history-fees');

  mode = 'usdc';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await pairRows.filter({ hasText: 'Bybit / OKX' }).waitFor({ timeout: 5000 });
  assert.match(await pairRows.first().innerText(), /0\.01 BTC.*-0\.02 USDC/s);
  assert.doesNotMatch(await pairRows.first().innerText(), /Gate|-0\.02 USDT/);
  assert.match(await pairRows.first().innerText(), /非 USDT 计价，不折算合计成本/);
  await layout(page, '390-history-usdc');

  // Switch to 0-trade unmatched-order-only mode: must NOT show "暂无成交记录"
  await page.setViewportSize(viewport);
  mode = 'unmatched-order-only';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 1 · 成交 0').waitFor();
  const orderOnlyText = await page.locator('.cx-history').innerText();
  assert.match(orderOnlyText, /1 组成交记录未计入配对成本/);
  assert.doesNotMatch(orderOnlyText, /未配对|历史记录可能不完整|残腿/);
  assert.match(orderOnlyText, /窗口内手续费/);
  assert.match(orderOnlyText, /0\.1 USDT/);
  assert.match(orderOnlyText, /逐笔未返回，以上按委托记录统计/);
  assert.equal(await page.locator('.cx-history table.cx-pairs').count(), 0);
  assert.doesNotMatch(orderOnlyText, /暂无成交记录/);

  // Both batches are complete. Different quote currencies preclude a combined spread and cost.
  mode = 'mixed-quotes';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 4 · 成交 0').waitFor();
  const mixedText = await page.locator('.cx-history-metrics').innerText();
  assert.match(mixedText, /2 批 · 多标的/);
  assert.match(mixedText, /计价币不同，未汇总加权价差/);
  assert.match(mixedText, /非 USDT 计价，不折算合计成本/);
  assert.doesNotMatch(mixedText, /暂无完整批次|未配对|历史记录可能不完整/);
  assert.equal(await pairRows.filter({ hasText: '+1 USDC' }).count(), 1);
  assert.equal(await pairRows.filter({ hasText: '+1 USDT' }).count(), 1);

  mode = 'split-no-fee';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 0 · 成交 3').waitFor();
  const splitText = await page.locator('.cx-history').innerText();
  assert.match(splitText, /近期委托最多显示 100 条/);
  assert.match(splitText, /1 组成交记录未计入配对成本。这些记录缺少手续费信息/);

  // Switch to empty-truncated mode (0 KORU rows after 100-row truncation): both tabs show truncation warning
  mode = 'empty-truncated';
  await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
  await page.locator('.cx-history > summary').getByText('当前挂单 0 · 委托 0 · 成交 0').waitFor();
  const emptyTradeText = await page.locator('.cx-history').innerText();
  assert.match(emptyTradeText, /历史记录可能不完整。近期委托和成交各最多显示 100 条/);
  assert.match(emptyTradeText, /暂无成交记录/);
  await page.getByRole('button', { name: '近期委托', exact: true }).click();
  const emptyOrderText = await page.locator('.cx-history').innerText();
  assert.match(emptyOrderText, /近期委托最多显示 100 条，历史记录可能不完整/);
  assert.match(emptyOrderText, /暂无委托记录/);
});

test('CrossEx 全部成交按需加载、多页翻页、筛选、子视图、继续加载与失败保旧，1280 / 390', { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const now = Date.now();
  let batchMode = 'initial';
  let historyCalls = 0;
  const repairedOrders = [
    { venue: 'GATE', id: 'first', side: 'BUY', price: '6.233', fee: '0.174524', at: now - 2000, tif: 'POC',
      text: 'koru-m-11111111-2222-4333-8444-555555555555' },
    { venue: 'BINANCE', id: 'catch-up', side: 'SELL', price: '6.228', fee: '0.21798', at: now,
      text: 'koru-bh-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' },
  ].map(o => ({ ...o, average: o.price, terminal: true, status: 'FILLED', qty: '200', filled: '200', feeCoin: 'USDT', reduceOnly: false }));
  const repairedTrades = repairedOrders.map(o => ({ venue: o.venue, side: o.side, qty: o.filled, price: o.average,
    at: o.at, id: 'fill-' + o.id, orderId: o.id, fee: o.fee, feeCoin: 'USDT' }));
  const gateTradesPage = page => {
    const start = (page - 1) * 100;
    const total = 620;
    const count = Math.min(100, Math.max(0, total - start));
    return Array.from({ length: count }, (_, i) => ({
      id: `gt-${start + i + 1}`, venue: 'GATE', side: 'BUY', qty: '1', price: '10',
      at: now - (start + i + 1) * 1000, fee: '0.01', feeCoin: 'USDT', role: 'TAKER', orderId: `go-${start + i + 1}`,
    }));
  };
  let service;
  const site = await serve(t, h => {
    const book = openLedger(h.dir, () => {});
    book.update(s => {
      s.activePair = { id: 'bybit-okx-btc', legA: { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_BTC_USDC', side: 'LONG' },
        legB: { venue: 'OKX', symbol: 'OKX_FUTURE_BTC_USDC', side: 'SHORT' }, ratioMode: 'qty', ratio: '1' };
    });
    book.close();
    const db = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    const insert = db.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (const row of repairedOrders) insert.run(row.text, 'repaired-job', JSON.stringify(row));
    db.close();
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      now: () => now,
      market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
      clientFactory: () => ({
        async account() {
          return {
            at: now, uid: '8899', available: '100000', initialMargin: '0', equity: '100000',
            leverage: { GATE: '25', BINANCE: '20', OKX: '12' },
            positions: { GATE: '0', BINANCE: '0', OKX: '0' },
            risks: {}, openOrders: [], openBlocked: null,
          };
        },
        async history() {
          if (batchMode === 'repair') return { orders: repairedOrders, trades: repairedTrades };
          return { orders: [], trades: [], ordersTruncated: true, tradesTruncated: false };
        },
        async historyPage(kind, venue, page, symbol) {
          historyCalls++;
          if (batchMode === 'refresh-err') throw new Error('CrossEx 读取超时或连接异常');
          if (batchMode === 'auth-err') {
            const { ReadFailure } = await import('../../src/crossex/client.ts');
            throw new ReadFailure('CrossEx 鉴权失败，请检查密钥、权限与 IP 白名单', true);
          }
          if (batchMode === 'repair') {
            const rows = (kind === 'orders' ? repairedOrders : repairedTrades).filter(o => o.venue === venue && page === 1);
            if (kind === 'orders' && venue === 'GATE') {
              while (rows.length < 100) {
                const id = 'cancel-' + page + '-' + rows.length;
                rows.push({ ...repairedOrders[0], id, text: id, status: 'CANCELLED', filled: '0', average: null });
              }
            }
            return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: null, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'orders' && symbol.endsWith('_BTC_USDC')) {
            const id = '11111111-1111-4111-8111-111111111111';
            const maker = venue === 'BYBIT';
            const price = maker ? '99999' : '100001';
            const order = { venue, symbol, qty: '0.01', filled: '0.01', terminal: true, status: 'FILLED', reduceOnly: false, orderType: 'LIMIT',
              side: maker ? 'BUY' : 'SELL', at: now - (maker ? 400 : 300), price, average: price, id: maker ? '801' : '802',
              tif: maker ? 'POC' : 'IOC', text: maker ? 'cx-m-' + id : 'cx-i-' + id + '-0123456789abcdef' };
            return { rows: [order], rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'trades' && venue === 'GATE') {
            const rows = gateTradesPage(page);
            return { rows, rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0, headers: { total: 620, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
          }
          if (kind === 'trades' && venue === 'BINANCE' && page === 1) {
            return {
              rows: [{ id: 'bt-1', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.05', at: now - 500, fee: '0.02', feeCoin: 'USDT', orderId: 'bo-1' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          if (kind === 'orders' && venue === 'GATE' && page === 1) {
            return {
              rows: [{ id: 'go-p', venue: 'GATE', side: 'BUY', qty: '10', price: '10', reduceOnly: false, text: 'koru-11111111-1111-1111-1111-111111111111', status: 'FILLED', terminal: true, filled: '10', average: '10', at: now - 600, fee: '0.02', feeCoin: 'USDT' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          if (kind === 'orders' && venue === 'BINANCE' && page === 1) {
            return {
              rows: [{ id: 'bo-1', venue: 'BINANCE', side: 'SELL', qty: '10', price: '10.05', reduceOnly: false, text: 'koru-22222222-2222-2222-2222-222222222222', status: 'FILLED', terminal: true, filled: '10', average: '10.05', at: now - 500, fee: '0.02', feeCoin: 'USDT' }],
              rawCount: 1, foreignVenueCount: 0, nonKoruCount: 0,
              headers: { total: 1, offset: 0, limit: 100, headerInvalid: false, hasContentRange: false },
            };
          }
          return { rows: [], rawCount: 0, foreignVenueCount: 0, nonKoruCount: 0, headers: { total: 0, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
        },
        async setLeverage() {},
        async place() { throw new Error('unused'); },
        async lookup() { return null; },
        async proveMissing() {},
      }),
    });
    t.after(() => service.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  await service.command('setup', {
    confirm: true, requestId: 'all-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'all-session');

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-history > summary').click();
  await page.getByRole('button', { name: '近期委托', exact: true }).click();
  await page.getByRole('button', { name: '近期成交', exact: true }).click();
  assert.equal(historyCalls, 0); // zero /api/crossex/history calls before clicking 全部成交

  await page.getByRole('button', { name: '查看全部成交', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 11 页').waitFor();
  assert.equal(await page.getByRole('button', { name: '全部成交', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /未配对|残腿/);
  assert.match(await page.locator('.cx-history').innerText(), /本批已达 5 页上限，可继续加载/);

  // Pagination: next, last, prev, first
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 2 / 11 页').waitFor();
  await page.getByRole('button', { name: '末页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 11 / 11 页').waitFor();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 10 / 11 页').waitFor();
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 11 页').waitFor();

  // Page size change
  await page.getByLabel('每页条数').selectOption('100');
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // Venue filter
  await page.getByRole('group', { name: '场所筛选' }).getByRole('button', { name: 'Binance', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 1 条 · 第 1 / 1 页').waitFor();
  assert.match(await page.locator('.cx-history').innerText(), /汇总指标覆盖已加载的全部场所/);
  await page.getByRole('group', { name: '场所筛选' }).getByRole('button', { name: '全部', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // Sub-views
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /双腿配对明细/ }).click();
  const allPairs = page.locator('.cx-history table.cx-pairs tbody tr');
  await allPairs.filter({ hasText: 'Bybit / OKX' }).waitFor();
  assert.equal(await allPairs.count(), 2);
  const venues = page.getByRole('group', { name: '场所筛选' });
  await venues.getByRole('button', { name: 'Bybit', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 1 条 · 第 1 / 1 页').waitFor();
  assert.match(await allPairs.first().innerText(), /Bybit \/ OKX.*0\.01 BTC.*-0\.02 USDC.*非 USDT 计价/s);
  await venues.getByRole('button', { name: '全部', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 2 条 · 第 1 / 1 页').waitFor();
  // If the new view fails, the last snapshot must retain its own selected view, rows and counts.
  const excluded = page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /未计入配对成本/ });
  await page.route('**/api/crossex/history?view=unmatched*', route => route.fulfill({
    status: 503, json: { error: '历史读取失败' },
  }), { times: 1 });
  await excluded.click();
  await page.locator('.cx-history .callout.error').getByText(/保留上次已加载快照/).waitFor();
  assert.equal(await excluded.getAttribute('aria-pressed'), 'false');
  assert.equal(await allPairs.count(), 2);
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /没有未计入配对成本的记录/);
  await excluded.click();
  await page.locator('.cx-history table.cx-unmatched tbody tr').first().waitFor();
  assert.match(await page.locator('.cx-unmatched').innerText(), /未能关联完整批次/);
  assert.equal(await page.locator('.cx-history table.cx-unmatched tbody tr').count(), 100);
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /逐笔成交明细/ }).click();
  await page.locator('.cx-pagination').getByText('共 501 条 · 第 1 / 6 页').waitFor();

  // Load more pages 6..7 -> complete
  batchMode = 'more';
  await page.getByRole('button', { name: '继续加载更早记录', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 621 条 · 第 1 / 7 页').waitFor();
  assert.match(await page.locator('.cx-history').innerText(), /全部 10 条流已完整加载.*Bybit/);
  assert.doesNotMatch(await page.locator('.cx-history').innerText(), /未配对|残腿|历史记录尚未完整加载/);

  // 1280 & 390 layout check
  await layout(page, '1280-all-trades');
  await page.setViewportSize(mobile);
  await layout(page, '390-all-trades');

  // Refresh non-auth failure retains previous snapshot + error banner
  await page.setViewportSize(viewport);
  batchMode = 'refresh-err';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await page.locator('.cx-history').getByText(/保留上次已加载快照/).waitFor();
  await page.locator('.cx-pagination').getByText('共 621 条 · 第 1 / 7 页').waitFor();

  // Refresh from the pairs tab, even when Gate's order stream stops at 500.
  await page.getByRole('group', { name: '明细视图' }).getByRole('button', { name: /双腿配对明细/ }).click();
  await allPairs.filter({ hasText: 'Bybit / OKX' }).waitFor();
  batchMode = 'repair';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await allPairs.filter({ hasText: '普通 Maker + FOK 补对冲' }).waitFor();
  assert.equal(await allPairs.count(), 1);
  assert.match(await allPairs.first().innerText(), /Gate \/ Binance.*200 股.*6\.233 \/ 6\.228.*0\.392504 USDT.*1\.3925 USDT/s);
  assert.match(await page.locator('.cx-history').innerText(), /Gate委托（5 页 \/ 500 条/);
  await page.getByRole('button', { name: '未计入配对成本（0）' }).waitFor();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, size.width + '-repaired-pairs');
    if (process.env.TP_CROSSEX_SCREENSHOTS) {
      await page.locator('.cx-history').screenshot({ path: 'output/playwright/repaired-pairs-' + size.width + '.png', caret: 'initial' });
    }
  }
  await page.setViewportSize(viewport);
  await page.getByRole('button', { name: '近期成交', exact: true }).click();
  await allPairs.filter({ hasText: '普通 Maker + FOK 补对冲' }).waitFor();
  await page.getByRole('button', { name: '全部成交', exact: true }).click();
  await page.locator('.cx-pagination').getByText('共 2 条 · 第 1 / 1 页').waitFor();

  // Auth error clears snapshot and shows error
  batchMode = 'auth-err';
  await page.getByRole('button', { name: '刷新最新', exact: true }).click();
  await page.locator('.cx-history').getByText(/CrossEx 鉴权失败/).waitFor();
  assert.equal(await page.locator('.cx-pagination').count(), 0);
});

test('CrossEx 开仓完成自动补齐本次成交和费用，无需打开账户记录，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, orders, flags } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'opening');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'opening-setup');
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty: '1000', slice: '1000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'opening');
  await send('start', { previewId }, 'opening-start');
  let calls = 0;
  flags.historyPage = async (kind, venue, page, symbol) => {
    calls++;
    const order = orders.find(o => o.venue === venue);
    const gate = venue === 'GATE';
    const rows = Array.from({ length: 125 }, (_, i) => ({
      id: String(i + 1), venue, symbol, orderId: order.id, side: order.side, qty: '8', at: order.at - i,
      price: gate ? '10' : '10.01', fee: gate ? '-0.001' : '0.003', feeCoin: 'USDT',
    }));
    if (gate) rows.unshift(...Array.from({ length: 500 }, (_, i) => ({ ...rows[0], id: 'other' + i, orderId: 'other' })));
    const slice = rows.slice((page - 1) * 100, page * 100);
    return { rows: slice, rawCount: slice.length, foreignVenueCount: 0, nonKoruCount: 0,
      headers: { total: rows.length, offset: (page - 1) * 100, limit: 100, headerInvalid: false, hasContentRange: false } };
  };
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-progress h2').waitFor();
  assert.equal(calls, 0);
  const historyRequests = [];
  page.on('request', request => {
    if (request.url().includes('/api/crossex/history?')) historyRequests.push(request.url());
  });
  await service.tick();
  const costs = page.getByRole('region', { name: '本次开仓成本' });
  const button = name => page.getByRole('button', { name, exact: true });
  await costs.getByText('逐笔已核对 2 / 2 笔委托').waitFor();
  assert.deepEqual(historyRequests, []);
  assert.equal(await page.locator('.cx-history[open]').count(), 0);
  assert.equal(calls, 9);
  for (const value of ['-10 USDT', '0.25 USDT', '-9.75 USDT', '10 bp']) assert.ok((await costs.innerText()).includes(value), await costs.innerText());
  if (process.env.TP_CROSSEX_SCREENSHOTS) await costs.screenshot({ path: 'output/playwright/crossex-1280-opening-card.png', caret: 'initial' });
  await layout(page, '1280-opening-costs');
  await button('查看 250 笔成交').click();
  assert.equal(await costs.locator('tbody tr').count(), 50);
  await button('本次开仓下一页').click();
  await costs.getByText('第 2 / 5 页').waitFor();
  assert.equal(calls, 9);
  assert.doesNotMatch(await costs.innerText(), /other/);
  await page.setViewportSize(mobile);
  await layout(page, '390-opening-details');
  await button('收起 250 笔成交').click();
  if (process.env.TP_CROSSEX_SCREENSHOTS) await costs.screenshot({ path: 'output/playwright/crossex-390-opening-card.png', caret: 'initial' });
  await layout(page, '390-opening-costs');
  await page.locator('.cx-history > summary').click();
  await button('近期成交').click();
  await button('查看本次开仓成本').click();
  assert.ok(await costs.evaluate(node => node === document.activeElement));
  assert.equal(calls, 9);
});

test('CrossEx 已有归属配对持仓继续开仓、等待价差、切异空腿拦截与合并档位提示，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'add-open');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'add-open-setup');
  const initial = await service.preview({
    action: 'open', short: 'BINANCE', qty: '2000', slice: '2000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'add-open');
  await send('start', { previewId: initial.previewId }, 'add-open-initial');
  await service.tick();
  assert.deepEqual(positions, { GATE: '2000', BINANCE: '-2000', OKX: '0' });

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 统一展示「开仓」与含已有持仓的合并档位提示
  await page.locator('.cx-progress h2').filter({ hasText: /开仓.*Gate \/ Binance · 双 FOK/ }).waitFor();
  assert.equal(await page.locator('.cx-progress').getByText(/建仓/).count(), 0);
  await page.locator('.cx-risk').getByText(/含已有 2,000 股 · 两腿相加 · USDT/).waitFor();
  await page.locator('.cx-rules summary').click();
  await page.locator('.cx-risk').getByText(/按已有持仓与本次开仓合并计算/).waitFor();

  // 已有配对持仓且价差低于最低价差时，仍允许进入等待价差预览
  await button('按股数').click();
  await page.getByLabel('每腿总股数', { exact: false }).fill('1000');
  await button('单次').click();
  await page.getByLabel('最低价差', { exact: false }).fill('50');
  await page.locator('.cx-ticket').getByText(/价差未达。启动后按间隔复查/).waitFor();
  assert.ok(await button('预览实盘开仓').isEnabled());

  // 调低最低价差后预览，跨标签页写操作触发 revision 变更后自动清空旧预览，重新预览确认并执行第二轮开仓
  await page.getByLabel('最低价差', { exact: false }).fill('-30');
  await button('预览实盘开仓').click();
  await page.locator('.cx-preview').getByText('当前持仓 2000 股，本次开仓 1000 股，完成后每腿合计 3000 股。').waitFor();
  const beforeBump = await service.state('BINANCE');
  await send('leverage', {
    uid: '31415', venue: 'OKX', leverage: '10', expectedLeverage: '12', expectedPosition: '0', revision: beforeBump.revision,
  }, 'add-open-cross-tab-rev');
  await refresh();
  await page.locator('.cx-preview').waitFor({ state: 'hidden' });
  await button('预览实盘开仓').click();
  await page.locator('.cx-preview').getByText('当前持仓 2000 股，本次开仓 1000 股，完成后每腿合计 3000 股。').waitFor();
  await button('确认实盘计划').click();
  await page.getByRole('dialog').getByText(/当前持仓 2000 股，完成后每腿合计 3000 股。/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '确认发送实盘委托', exact: true }).click();
  await page.locator('.cx-progress').getByText('执行中', { exact: true }).waitFor();
  await service.tick();
  await refresh();
  await page.locator('.cx-progress').getByText(/已配对 1000 \/ 1000 股（起仓 2000 股）/).waitFor();
  assert.deepEqual(positions, { GATE: '3000', BINANCE: '-3000', OKX: '0' });
  await page.locator('.cx-risk').getByText(/含已有 3,000 股 · 两腿相加 · USDT/).waitFor();

  // 切换至异空腿 OKX 时，清晰提示并禁用开仓预览
  await button('OKX').click();
  await page.locator('.cx-quote').getByText('OKX · 空').waitFor();
  await page.locator('.cx-ticket').getByText('当前持有 Binance 空腿持仓，请切回 Binance 或先平仓').waitFor();
  assert.ok(await button('预览实盘开仓').isDisabled());

  await layout(page, '1280-add-open');
  await page.setViewportSize(mobile);
  await layout(page, '390-add-open');
});

test('CrossEx 常驻持仓情况、拒单后自动待补对冲恢复与双腿一键平衡（默认只减/切补齐），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions, flags } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'pos-bal');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'pos-bal-setup');

  // 开仓 100 股但对冲腿首轮未成交 -> 进入待补对冲，暴露多头残腿 100 股
  flags.skipHedge = true;
  flags.initialMargin = '80';
  flags.maintenanceMargin = '20';
  flags.initialMarginRate = '1250';
  flags.maintenanceMarginRate = '5000';
  flags.positionDetails = {
    GATE: { qty: '100', entryPrice: '10', markPrice: '10.02', notional: '1002', unrealizedPnl: '2', liqPrice: '7.5' },
  };
  const pv = await service.preview({
    action: 'open', short: 'BINANCE', qty: '100', slice: '100', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'pos-bal');
  await send('start', { previewId: pv.previewId }, 'pos-bal-start');
  await service.tick();
  assert.deepEqual(positions, { GATE: '100', BINANCE: '0', OKX: '0' });

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. 不展开「账户与杠杆」，页面直接展示常驻「当前持仓情况 · 跨所全仓统一账户」及残腿一键平衡面板
  assert.equal(await page.locator('.cx-setup').count(), 0);
  const posPanel = page.locator('.cx-positions-panel');
  await posPanel.getByText('当前持仓情况 · 跨所全仓统一账户').waitFor();
  await posPanel.getByText('残腿 100 股').waitFor();
  await posPanel.getByText('+2 USDT').first().waitFor();
  await posPanel.getByText('7.5').waitFor();
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  // 运行中时一键平衡禁用并提示先暂停
  assert.ok(await button('预览一键平衡').isDisabled());
  await posPanel.getByText(/请先暂停或停止当前任务后再一键平衡/).waitFor();
  await layout(page, '1280-positions-balance');

  // 2. 暂停后实际点击「继续等价差补对冲」走完整确认与恢复链路，然后再暂停
  await button('暂停').click();
  await confirm('确认暂停');
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  assert.ok(await button('继续等价差补对冲').isEnabled());
  assert.ok(await button('去一键平衡').isEnabled());
  await button('去一键平衡').click();
  await button('继续等价差补对冲').click();
  await confirm('确认继续等价差补对冲');
  await page.locator('.cx-progress').getByText('待补对冲', { exact: true }).waitFor();
  await button('暂停').click();
  await confirm('确认暂停');
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  assert.ok(await button('预览一键平衡').isEnabled());

  // 2b. 实仓与本模块不符（hasMismatch）时，KPI 卡片必须明确告警「实仓与本模块不符」而非绿色已配对
  positions.BINANCE = '-100';
  await refresh();
  await posPanel.getByText('实仓与本模块不符').waitFor();
  assert.ok(await button('预览一键平衡').isDisabled());
  positions.BINANCE = '0';
  await refresh();
  await posPanel.getByText('残腿 100 股').waitFor();

  // 3. 切到「补齐缺失腿」预览后再切回默认「只减平掉多余腿」预览，并验证确认窗期间出现外部挂单时本地阻断不发单
  await button('补齐缺失腿（新开仓）').click();
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/补齐缺失腿：Binance 卖 100 股/).waitFor();
  await button('只减平掉多余腿（推荐）').click();
  await posPanel.locator('.cx-preview').waitFor({ state: 'hidden' });
  await page.getByLabel('平衡滑点上限').fill('15');
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/只减平掉多余腿：Gate 卖 100 股（只减 · 限价 FOK）/).waitFor();

  const ordersBeforeBlocked = (await service.state('BINANCE')).orders.length;
  await button('确认一键平衡').click();
  await page.getByRole('dialog').getByRole('heading', { name: '确认双腿一键平衡' }).waitFor();
  flags.openOrders = [{ id: 'ext-1', text: 'external', venue: 'GATE', side: 'BUY', qty: '1', price: '10', reduceOnly: false, status: 'OPEN', terminal: false, filled: '0', average: null, at: Date.now() }];
  // 等待 2 秒轮询刷新或触发一次带外部挂单的刷新后再确认 -> 应被 executeBalance 确认后 balanceBarrier 本地拦截
  await page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
  await confirm('确认发送一键平衡委托');
  await page.getByText(/KORU 仍有挂单/).first().waitFor();
  assert.equal((await service.state('BINANCE')).orders.length, ordersBeforeBlocked, '确认期出现挂单应本地阻断不派发平衡委托');
  flags.openOrders = [];
  await refresh();

  // 重新预览并走完整双视口平衡至空仓
  await button('预览一键平衡').click();
  await posPanel.locator('.cx-preview').getByText(/只减平掉多余腿：Gate 卖 100 股（只减 · 限价 FOK）/).waitFor();

  await page.setViewportSize(mobile);
  await layout(page, '390-positions-balance');

  flags.skipHedge = false;
  flags.positionDetails = undefined;
  await button('确认一键平衡').click();
  await page.getByRole('dialog').getByRole('heading', { name: '确认双腿一键平衡' }).waitFor();
  await confirm('确认发送一键平衡委托');
  await refresh();
  assert.deepEqual(positions, { GATE: '0', BINANCE: '0', OKX: '0' });
  await posPanel.getByText('空仓（0 股）').waitFor();
  assert.equal(await posPanel.locator('.cx-balance').count(), 0);
  await layout(page, '390-positions-balanced');
});

test('CrossEx 分批任务单腿时显示自动恢复中，可暂停退出，放行后自动补齐续跑，1280 / 390', { timeout: 60000 }, async t => {
  const { site, service, positions, orders, flags } = await tradingSite(t);
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'auto');
  await send('setup', { bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' } }, 'auto-setup');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const button = name => page.getByRole('button', { name, exact: true });
  const progress = page.locator('.cx-progress');
  const badge = name => progress.getByText(name, { exact: true }).waitFor();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await next;
  };
  const singleLeg = async id => {
    flags.rejectHedge = true;
    const view = await service.preview({ action: 'open', short: 'BINANCE', qty: '200', slice: '100', intervalSec: 1,
      spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0' }, 'auto');
    await send('start', { previewId: view.previewId }, id);
    await service.tick();
    assert.equal((await service.state('BINANCE')).job.status, 'review');
  };

  await singleLeg('auto-start');
  await page.goto(site.origin + '/#/crossex');
  await badge('自动恢复中');
  await progress.getByText(/当前有多头单腿 100 股，先按任务滑点上限补齐，连续 3 次补不上再只减仓平掉/).waitFor();
  for (const name of ['继续执行', '修改参数', '去一键平衡', '核对订单与持仓', '已在外部全平', '继续等价差补对冲']) {
    assert.equal(await progress.getByRole('button', { name, exact: true }).count(), 0, name);
  }
  await layout(page, '1280-auto-recovering');
  await page.setViewportSize(mobile);
  await layout(page, '390-auto-recovering');

  flags.rejectHedge = false;
  const deadline = Date.now() + 20_000;
  while ((await service.state('BINANCE')).job.status !== 'completed') {
    assert.ok(Date.now() < deadline, (await service.state('BINANCE')).job.message);
    await new Promise(resolve => setTimeout(resolve, 200));
    await service.tick();
  }
  assert.deepEqual(positions, { GATE: '200', BINANCE: '-200', OKX: '0' });
  assert.equal(orders.filter(o => o.text.startsWith('koru-bh-')).length, 1);
  await refresh();
  await badge('已完成');

  await page.setViewportSize(viewport);
  await singleLeg('auto-again');
  await refresh();
  await badge('自动恢复中');
  await button('暂停').click();
  await page.getByRole('dialog').getByText(/停止自动恢复。未决委托和单腿须人工核对/).waitFor();
  await page.getByRole('dialog').getByRole('button', { name: '确认暂停', exact: true }).click();
  await badge('待核对');
  assert.ok(await button('核对订单与持仓').isEnabled());
  assert.equal((await service.state('BINANCE')).job.autoResume, undefined);
  flags.rejectHedge = false;
  const sent = orders.length;
  await new Promise(resolve => setTimeout(resolve, 2500));
  await service.tick();
  assert.equal(orders.length, sent);
  await layout(page, '1280-auto-exited');
});
test('CrossEx 冲突死循环解困：实盘升级态隐藏普通核对、409 白名单提示、核实结清与满 120 秒外部全平交接，1280 / 390', { timeout: 30000 }, async t => {
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  let now = Date.now(), service, dirPath = '';
  let lookupMode = 'open'; // 'open' -> 409 hint check, 'filled' -> resolve-conflict success
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const liveOrderId = '2245190878260224';
  const iocText = 'koru-i-2dc03ace-0177-49ac-a1f4-51c613a7421b-a57c0551bbdc625d';
  const iocOrder = () => ({
    id: liveOrderId, text: iocText, venue: 'BINANCE', side: 'SELL', orderType: 'MARKET', tif: 'IOC',
    price: '', qty: '10', reduceOnly: false, filled: lookupMode === 'filled' ? '10' : '0',
    average: lookupMode === 'filled' ? '6.24' : null,
    status: lookupMode === 'filled' ? 'FILLED' : 'OPEN',
    terminal: lookupMode === 'filled', at: now, fee: '0.01092', feeCoin: 'USDT',
  });
  const makeService = () => openCrossEx({
    dir: dirPath, assertWriter() {}, holdLocks: async () => ({ release() {} }),
    now: () => now, pause: async ms => { now += ms; },
    market: { read: async short => ({ gate: quote('GATE', now), short: quote(short, now) }) },
    clientFactory: () => ({
      async account() {
        return {
          at: now, uid: '61719534', available: '795.63', initialMargin: '107.8', maintenanceMargin: '37.41',
          initialMarginRate: '8.361', maintenanceMarginRate: '24.151', equity: '903.42',
          positionVersion: 'pv-browser-1',
          leverage: { GATE: '25', BINANCE: '20', OKX: '5' }, positions: { ...positions },
          risks: {}, openOrders: [], openBlocked: null,
        };
      },
      async history() { return { orders: [iocOrder()], trades: [] }; },
      async lookup(intent) { return intent.text === iocText ? iocOrder() : null; },
      async subscribe() { return () => {}; },
      async place() { throw new Error('unexpected place'); },
      async cancel() { throw new Error('unexpected cancel'); },
      async setLeverage() { throw new Error('unexpected leverage'); },
      async proveMissing() { throw new Error('unexpected proveMissing'); },
    }),
  });
  let currentService;
  const proxyService = new Proxy({}, {
    get(_target, prop) {
      const value = currentService[prop];
      return typeof value === 'function' ? value.bind(currentService) : value;
    },
  });
  const books = mockBooks();
  const site = await serve(t, h => {
    dirPath = h.dir;
    currentService = service = makeService();
    t.after(() => currentService.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(proxyService, books).http]),
      tradeRequests: { crossex: crossExTradeRequests(proxyService) },
    };
  });

  // Connect account & seed exact v0.318.2 stuck ledger in SQLite
  await currentService.command('setup', {
    confirm: true, requestId: 'conflict-setup', bindingVersion: (await currentService.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const seedConflict = (jobId, updatedAt, ownedPositions) => {
    currentService.close();
    const db = new DatabaseSync(join(dirPath, 'crossex-koru.sqlite'));
    try {
      const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get().payload));
      raw.owned = ownedPositions;
      raw.inBatch = true;
      raw.pendingAt = updatedAt;
      raw.job = {
        id: jobId, status: 'review', message: '账户、盘口或委托暂时无法核实。请核对实际持仓和未决委托',
        done: '0', startOwned: '175.8', batches: 1, updatedAt, validUntil: updatedAt + 86_400_000, nextAt: null,
        stopRequested: false, pending: null, pendingHedge: null,
        lastOrders: [{
          id: '2245190878260000', text: 'koru-m-2dc03ace-0177-49ac-a1f4-51c613a7421b',
          venue: 'GATE', side: 'BUY', tif: 'POC', price: '6.24', qty: '10', reduceOnly: false,
          filled: '10', average: '6.24', status: 'FILLED', terminal: true, at: updatedAt - 1000,
        }],
        plan: {
          mode: 'maker', action: 'open', short: 'BINANCE', qty: '1000', slice: '10', intervalSec: 10,
          spreadBps: '0', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0',
        },
        ioc: { venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC', text: iocText, price: '', qty: '10', side: 'SELL', reduceOnly: false },
      };
      raw.iocEvidence = {
        pendingId: liveOrderId, pendingFill: '10', pendingUpdate: updatedAt,
        pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
        pendingTrades: {
          'trade-1': { orderId: liveOrderId, at: updatedAt, tradeId: 'trade-1', tradePrice: '6.24', filled: '0.81', positive: true },
          'trade-2': { orderId: liveOrderId, at: updatedAt, tradeId: 'trade-2', tradePrice: '6.24', filled: '9.19', positive: true },
        },
        pendingAliases: [], orderEvidence: true, pendingReads: 0,
      };
      db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
    } finally { db.close(); }
    currentService = makeService();
  };

  positions.GATE = '185.8';
  positions.BINANCE = '-185.8';
  seedConflict('e3db1e95-8382-4297-9519-21559c5d9ef5', now, { GATE: '185.8', BINANCE: '-175.8', OKX: '0' });

  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. Conflicted ioc hides normal "核对订单与持仓", renders conflict guidance + resolve button + disabled handoff button
  await page.locator('.cx-progress').getByText(/系统不会自动解除冲突或撤单/).waitFor();
  assert.equal(await button('核对订单与持仓').count(), 0);
  await button('核实并结清冲突委托').waitFor();
  assert.ok(await button('核实并结清冲突委托').isEnabled());
  await button('冲突已在外部全平交接').waitFor();
  assert.ok(await button('冲突已在外部全平交接').isDisabled());
  await layout(page, '1280-conflict-review');

  // 2. Non-terminal 409 refusal surfaces whitelisted hint instead of bare rejection
  await button('核实并结清冲突委托').click();
  await confirm('确认核实并结清');
  await page.getByText(/冲突委托尚未终态，请先到 CrossEx 确认成交或撤单。/).waitFor();

  // 3. Switch lookup to terminal FILLED -> resolve-conflict settles cleanly to 已暂停 and keeps success banner after revision bump
  lookupMode = 'filled';
  await button('核实并结清冲突委托').click();
  await page.getByRole('dialog').getByRole('heading', { name: '核实并结清冲突委托' }).waitFor();
  await confirm('确认核实并结清');
  await page.locator('.cx-progress').getByText('已暂停', { exact: true }).waitFor();
  await page.locator('.callout-body').getByText(/已人工核实并结清冲突委托/).waitFor();
  assert.equal(await button('核实并结清冲突委托').count(), 0);
  await page.locator('.cx-progress').getByText('已配对 10 / 1000 股（起仓 175.8 股）').waitFor();

  // 4. Unresolvable conflict with externally flattened positions after >=120s -> handoff-conflict transitions to 已停止 on 390 mobile
  positions.GATE = '0';
  positions.BINANCE = '0';
  positions.OKX = '0';
  lookupMode = 'open';
  seedConflict('conflict-handoff-job', now, { GATE: '185.8', BINANCE: '-175.8', OKX: '0' });
  await page.setViewportSize(mobile);
  await refresh();
  await button('冲突已在外部全平交接').waitFor();
  assert.ok(await button('冲突已在外部全平交接').isDisabled());
  now += 120_001;
  await refresh();
  assert.ok(await button('冲突已在外部全平交接').isEnabled());
  await layout(page, '390-conflict-handoff');
  await button('冲突已在外部全平交接').click();
  await page.getByRole('dialog').getByRole('heading', { name: '冲突已在外部全平交接' }).waitFor();
  await confirm('确认已全平并交接');
  await page.locator('.cx-progress').getByText('已停止', { exact: true }).waitFor();
  await page.locator('.callout-body').getByText(/已人工确认冲突委托/).waitFor();
  await page.locator('.cx-positions-panel').getByText('空仓（0 股）').waitFor();
  await layout(page, '390-conflict-stopped');
});

test('CrossEx 持仓风险温度计（安全/注意/高危/禁开仓）与资费明细（同窗/错窗/负费率/未选中腿），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, positions, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'thermo-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const nextSame = Math.floor((Date.now() + 3_600_000) / 1000) * 1000;
  positions.GATE = '615.8';
  positions.BINANCE = '-615.8';
  flags.equity = '901.61';
  flags.available = '530.78';
  flags.initialMargin = '370.84';
  flags.maintenanceMargin = '127.96';
  flags.initialMarginRate = '2.431';
  flags.maintenanceMarginRate = '7.046';
  flags.positionDetails = {
    GATE: { qty: '615.8', entryPrice: '6.454713', markPrice: '6.547', notional: '4031.64', unrealizedPnl: '56.8302' },
    BINANCE: { qty: '-615.8', entryPrice: '6.451644', markPrice: '6.548303', notional: '4032.44', unrealizedPnl: '-59.5226' },
  };
  flags.funding = {
    GATE: { mark: '6.547', funding: '0.0001', nextFunding: nextSame },
    BINANCE: { mark: '6.548303', funding: '0.0002', nextFunding: nextSame },
  };

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  const posPanel = page.locator('.cx-positions-panel');
  const thermo = posPanel.locator('.cx-risk-thermo');
  const refresh = async () => {
    const next = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await next;
  };

  // 1. 安全态（截图真实数值：MMR 14.19%、IM 41.14%，保留原生倒数口径，同窗净资费 +0.4033 USDT）
  await thermo.getByText('统一账户风险温度计').waitFor();
  await thermo.getByText('整体安全').waitFor();
  await thermo.getByText('14.19%').waitFor();
  await thermo.getByText('41.14%').waitFor();
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuenow'), '14.19');
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuetext'), '14.19%，安全');
  assert.equal(await thermo.getByRole('meter', { name: /初始保证金占用率/ }).getAttribute('aria-valuenow'), '41.14');
  await posPanel.getByText('IMR 243.1% · MMR 704.6%').waitFor();
  await thermo.getByText('+0.4033 USDT').waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('-0.4032 USDT').waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(1).getByText('+0.8065 USDT').waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(2).getByText('切至 OKX 查看').first().waitFor();
  assert.equal(await posPanel.locator('.cx-pos-table tbody tr').nth(2).getByText('切至 OKX 查看').count(), 1);
  assert.equal(await posPanel.locator('.cx-scroll-hint').isVisible(), false);
  await layout(page, '1280-positions-thermo-normal');

  await page.setViewportSize(mobile);
  assert.equal(await posPanel.locator('.cx-scroll-hint').isVisible(), true);
  await layout(page, '390-positions-thermo-normal');

  // 2. 注意态 + 错窗结算 + 负费率方向翻转（Gate 多负费率收钱，Binance 空负费率付钱）
  flags.equity = '1000';
  flags.available = '280';
  flags.initialMargin = '720';
  flags.maintenanceMargin = '600';
  flags.initialMarginRate = '1.38';
  flags.maintenanceMarginRate = '1.66';
  flags.funding = {
    GATE: { mark: '6.547', funding: '-0.0001', nextFunding: nextSame },
    BINANCE: { mark: '6.548303', funding: '-0.0002', nextFunding: nextSame + 3_600_000 },
  };
  await page.setViewportSize(viewport);
  await refresh();
  await thermo.getByText('风险注意').waitFor();
  await thermo.getByText('60.24%').waitFor();
  await thermo.getByText('72.46%').waitFor();
  await thermo.getByText(/两腿结算时间不同/).waitFor();
  assert.equal(await thermo.locator('.cx-funding-net').count(), 0);
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).locator('td.cx-up').filter({ hasText: '+0.4032 USDT' }).waitFor();
  await posPanel.locator('.cx-pos-table tbody tr').nth(1).locator('td.cx-down').filter({ hasText: '-0.8065 USDT' }).waitFor();
  await layout(page, '1280-positions-thermo-warn');

  // 3. 高危 / 超过 100% + openBlocked 告警 + 未选中持仓空腿提示
  flags.initialMargin = '900';
  flags.maintenanceMargin = '1050';
  flags.initialMarginRate = '1.11';
  flags.maintenanceMarginRate = '0.95';
  flags.openBlocked = '维持保证金率不高于 100%，禁止开仓';
  positions.BINANCE = '0';
  positions.OKX = '-10';
  await refresh();
  await thermo.getByText('风险高危').waitFor();
  await thermo.getByText('强平线').waitFor();
  await thermo.getByText('105.26%').waitFor();
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuenow'), '100');
  assert.equal(await thermo.getByRole('meter', { name: /维持保证金率/ }).getAttribute('aria-valuetext'), '105.26%，强平线（已超过 100%）');
  await thermo.getByText('已超过 100%').waitFor();
  await thermo.getByText(/禁开仓保护：维持保证金率不高于 100%，禁止开仓（此处指 Gate 原生倒数口径）/).waitFor();
  await thermo.getByText(/OKX 资费未加载，切至该空腿查看/).waitFor();
  await layout(page, '1280-positions-thermo-danger');
  await page.setViewportSize(mobile);
  await layout(page, '390-positions-thermo-danger');

  // 4. 结算中降级态（双腿均已选中，Gate 到达结算点不渲染净预估且提示仅出现一次）
  positions.BINANCE = '-615.8';
  positions.OKX = '0';
  flags.funding = {
    GATE: { mark: '6.547', funding: '0.0001', nextFunding: Date.now() - 1000 },
    BINANCE: { mark: '6.548303', funding: '0.0002', nextFunding: nextSame },
  };
  await page.setViewportSize(viewport);
  await refresh();
  await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('结算中').waitFor();
  assert.equal(await posPanel.locator('.cx-pos-table tbody tr').nth(0).getByText('结算中').count(), 1);
  assert.equal(await thermo.locator('.cx-funding-net').count(), 0);
});

test('CrossEx 通用双腿预设栏、自定义目录（含仅逐仓提示）与自动调仓卡片，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'multi-pair-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.route('**/api/crossex/catalog*', async route => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        updatedAt: Date.now(),
        stale: false,
        error: null,
        totalCrossPerps: 2,
        totalMatches: 2,
        items: [
          { symbol: 'GATE_FUTURE_EWY_USDT', venue: 'GATE', base: 'EWY', quote: 'USDT', step: '0.1', tick: '0.01', min: '0.1', minNotional: '5', maxLimit: '50000', maxMarket: '10000', defaultLeverage: '25', supportRpi: true, supportCross: true },
          { symbol: 'HYPERLIQUID_FUTURE_EWY_USDC', venue: 'HYPERLIQUID', base: 'EWY', quote: 'USDC', step: '0.001', tick: '0.01', min: '0.001', minNotional: '10', maxLimit: null, maxMarket: null, defaultLeverage: '20', supportRpi: false, supportCross: false },
        ],
      }),
    });
  });
  await page.goto(site.origin + '/#/crossex');

  await page.getByLabel('双腿组合切换').waitFor();
  await page.getByRole('button', { name: '切换组合' }).click();
  assert.equal(await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).count(), 1);
  assert.equal(await page.getByRole('button', { name: 'BN KORU 空 + Deribit EWY 多 (1:3)' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: /HL EWY/ }).count(), 0);
  // 空仓静默态默认收敛为单行紧凑状态条，点击「展开详情」再懒加载自动调仓卡片
  await page.locator('.cx-positions-panel[data-positions-compact="true"]').waitFor();
  await page.getByRole('button', { name: '展开详情' }).click();
  await page.locator('.cx-rebalance').waitFor();
  await page.getByRole('button', { name: '一键立即对齐' }).waitFor();
  await page.getByText('调仓规则设置（收盘窗口 / 偏离阈值 / 超档保护）').waitFor();

  // 切换到 BN KORU 空 + Gate EWY 多 (1:3)，验证真实档数(20/100)、右列 Gate 含 RPI、折算股数均价、实时杠杆与 Maker 文案
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200'], ['120', '2000']], asks: [['130', '200'], ['140', '2000']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  const quotePanel = page.locator('.cx-quotes');
  const headCols = quotePanel.locator('.cx-depth thead th');
  await headCols.nth(1).getByText('WS · 20 档').waitFor();
  await headCols.nth(2).getByText('WS · 100 档').waitFor();
  await headCols.nth(3).getByText('Gate 含 RPI').waitFor();
  await headCols.nth(3).getByText('WS · 100 档').waitFor();
  // 右列按折算后股数算均价（未按主腿股数吃进 140 第二档）
  const buyRow = quotePanel.locator('.cx-depth tbody tr').filter({ hasText: '买入均价' }).locator('td');
  await buyRow.nth(1).getByText('130').waitFor();
  await buyRow.nth(2).getByText('129.98').waitFor();
  await page.locator('.cx-ticket').getByText('20× / 25×').waitFor();
  // 切换 Maker + IOC，明确显示 BN KORU 空挂单、Gate EWY 多 IOC 对冲
  await page.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  await page.locator('.cx-ticket').getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate EWY 多 限价 IOC 对冲/).waitFor();
  await page.locator('.cx-korea').getByText('KORU / EWY · 组合风险').waitFor();
  await page.locator('.cx-korea-conditions summary').click();
  await page.getByLabel('KORU 最大贴水 bp').fill('120');
  await page.getByLabel('未对冲时限 秒').fill('4');
  await layout(page, '1280-multi-pair-ewy');
  await page.setViewportSize(mobile);
  await layout(page, '390-multi-pair-ewy');
  await page.setViewportSize(viewport);
  await page.locator('.cx-korea-conditions summary').click();

  // 打开自定义选择器并选择仅逐仓 Hyperliquid 合约，验证清晰提示
  await page.getByRole('button', { name: /自定义/ }).click();
  await page.getByLabel('对冲腿 B（自动配平腿） 交易所').selectOption('HYPERLIQUID');
  const legBSelect = page.getByLabel('对冲腿 B（自动配平腿） 合约');
  await legBSelect.locator('option[value="HYPERLIQUID_FUTURE_EWY_USDC"]').waitFor({ state: 'attached' });
  await legBSelect.selectOption('HYPERLIQUID_FUTURE_EWY_USDC');
  assert.match(await legBSelect.locator('option:checked').innerText(), /缺少单笔上限，仅供查看行情/);
  await page.getByText('仅逐仓，不与全仓互抵保证金').waitFor();
  await layout(page, '1280-multi-pair-custom');

  await page.setViewportSize(mobile);
  await layout(page, '390-multi-pair-custom');
});

test('CrossEx 新增四所双向选择、精确深度、资金费与撤盘恢复，只读组合无交易入口，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, flags, orders, changes, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'market-only-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  const items = [
    ['DERIBIT', 'BTC', 'USDC', 'BTC_USDC-PERPETUAL'],
    ['LIGHTER', 'BTC', 'USDC', 'BTC:1'],
    ['ASTER', '牛来', 'USDT', '牛来USDT'],
    ['KRAKEN', 'BTC', 'USD', 'PF_XBTUSD'],
    ['GATE', 'BTC', 'USDT', 'BTC_USDT'],
  ].map(([venue, base, quote, native]) => ({
    venue, symbol: venue + '_FUTURE_' + base + '_' + quote, base, quote, native,
    maxLimit: '100', maxMarket: '100', supportCross: true,
  }));
  await page.route('**/api/crossex/catalog*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const result = items.filter(it => it.venue === params.get('venue') && it.base.includes(params.get('q') ?? ''));
    await route.fulfill({ json: { updatedAt: Date.now(), stale: false, error: null, items: result } });
  });
  const spec = (item, at) => ({ native: item.native, value: '1', at });
  const data = (item, at) => ({
    ...quote(item.venue, at),
    symbol: item.symbol,
    bookSpec: spec(item, at), mark: item.venue === 'ASTER' ? '0.00000003' : '123', markAt: flags.stale ? at - 15000 : at,
    bookTimeSource: item.venue === 'LIGHTER' ? 'request' : undefined,
    nextFunding: item.venue === 'DERIBIT' ? null : at + 600_000,
    rule: null, error: (flags.stale ? '标记价不可用、' : '') + '仅供查看行情，未开放交易',
  });
  flags.readPair = pair => {
    const at = Date.now() - 2000;
    const get = leg => data(items.find(it => it.symbol === leg.symbol), at);
    return { gate: get(pair.legA), short: get(pair.legB) };
  };
  const panel = page.locator('.cx-quotes');
  const row = (label, col) => panel.locator('.cx-depth tbody tr').filter({ hasText: label }).locator('td').nth(col);
  async function select(title, item) {
    await page.getByLabel(title + ' 交易所').selectOption(item.venue);
    await page.getByLabel(title + ' 搜索合约').fill(item.base);
    const legs = page.getByLabel(title + ' 合约');
    await legs.selectOption(item.symbol);
    if (item.venue !== 'GATE') assert.match(await legs.locator('option:checked').innerText(), /仅供查看行情/);
  }
  const btn = name => page.getByRole('button', { name, exact: true });
  await page.goto(site.origin + '/#/crossex');
  await page.locator('.cx-ticket').waitFor();
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes('/api/crossex/')) posts.push(request.url());
  });
  for (const [i, j] of [[0, 1], [1, 0], [2, 3], [3, 2], [0, 4]]) {
    const a = items[i], b = items[j];
    await btn('自定义').click();
    if (i % 2) await btn('互换两条腿').click();
    else {
      await select('主腿 A（先发/挂单腿）', a);
      await select('对冲腿 B（自动配平腿）', b);
    }
    if (i === 2) await layout(page, '390-market-picker');
    const nextBooks = page.waitForResponse(r => {
      const u = new URL(r.url());
      return u.pathname === '/api/crossex/books' && u.searchParams.get('legA') === a.symbol && u.searchParams.get('legB') === b.symbol && r.ok();
    });
    await Promise.all([nextBooks, btn('应用组合').click()]);
    await page.getByText(/当前组合仅供查看行情，未开放下单/).waitFor();
    await panel.getByText('REST 回退').first().waitFor();
    assert.equal(await page.locator('.cx-ticket, .cx-risk, .cx-dividend, .cx-summary').count(), 0);
    if (i === 0 && j === 1) {
      await panel.getByText('连续结算').waitFor();
      await panel.getByText(/8 小时 资金费率 0\.02%/).waitFor();
      await panel.getByText(/请求 \d\d:/).waitFor();
      await btn('展开详情').click();
      await page.getByText(/未查询只读腿仓位/).waitFor();
      await page.locator('.cx-rebalance').getByText(/当前组合只读/).waitFor();
      assert.equal(await btn('一键立即对齐').count(), 0);
      assert.equal(await page.locator('.cx-pos-table').getByText(/DERIBIT_FUTURE|LIGHTER_FUTURE/).count(), 0);
      await btn('收起详情').click();
      await btn('账户与杠杆').click();
      await page.locator('.cx-setup').waitFor();
      assert.equal(await btn('修改杠杆').count(), 0);
      await btn('账户与杠杆').click();
    }
    if (i === 2) {
      await panel.getByText(/两腿计价币不同/).waitFor();
      await panel.getByText(/标记价 0\.00000003/).waitFor();
      assert.doesNotMatch(await panel.innerText(), /开仓价差|即开即平净额/);
    }
    const pair = { legASymbol: a.symbol, legBSymbol: b.symbol };
    const at = Date.now() + 300;
    const mk = it => ({
      at, native: it.native,
      bids: [['10', '0.00000001'], ['9', '2'], ['8', '3'], ['7', '4'], ['6', '5']],
      asks: [['11', '1'], ['12', '2'], ['13', '3'], ['14', '4'], ['15', '5']],
    });
    const snapshot = { gate: mk(a), hedge: mk(b), rpi: j === 4 ? mk(b) : null, specs: { gate: spec(a, at), hedge: spec(b, at) } };
    books.push('BINANCE', snapshot, pair);
    await row('买一', 0).getByText('0.00000001 ' + a.base).waitFor();
    await row('卖五', 1).getByText('5 ' + b.base).waitFor();
    if (j === 4) {
      await btn('展开详情').click();
      await page.locator('.cx-pos-table').getByText('实仓 / 本模块（标的数量）').waitFor();
      await page.locator('.cx-pos-table tr').filter({ hasText: b.symbol }).getByText('0 / 0 BTC').waitFor();
      await btn('收起详情').click();
      await row('卖五', 2).getByText('5 BTC').waitFor();
      books.push('BINANCE', { ...snapshot, rpi: null, withdrawn: { gate: 0, hedge: 0, rpi: at } }, pair);
      await row('卖五', 2).filter({ hasText: '—' }).waitFor();
      await row('卖五', 1).getByText('5 BTC').waitFor();
      flags.accountOffline = true;
      await btn('刷新').click();
      await page.locator('.cx-positions-panel').getByText('GATE_FUTURE_BTC_USDT 本模块 0 BTC').waitFor();
      flags.accountOffline = false;
      await btn('刷新').click();
      await btn('展开详情').waitFor();
    }
    if (i === 0 || i === 2) await layout(page, i === 0 ? '1280-market-usdc' : '390-market-mixed');
    books.push('BINANCE', { ...snapshot, gate: null, withdrawn: { gate: at, hedge: 0, rpi: 0 } }, pair);
    await row('买一', 0).filter({ hasText: '—' }).waitFor();
    books.push('BINANCE', { ...snapshot, gate: { ...mk(a), at: at + 1 } }, pair);
    await row('买一', 0).getByText('0.00000001 ' + a.base).waitFor();
    if (i === 1) {
      flags.stale = true;
      await btn('刷新').click();
      await panel.getByText(/标记价 — · 已过期/).first().waitFor();
      assert.match(await panel.innerText(), /状态快照 · 标记价不可用/);
      assert.doesNotMatch(await panel.innerText(), /0\.02%/);
      flags.stale = false;
      await page.setViewportSize(mobile);
    }
  }
  assert.deepEqual(posts, []);
  assert.deepEqual(orders, []);
  assert.deepEqual(changes, []);
  await btn('切换组合').click();
  await btn('Gate KORU 多 + BN KORU 空 (1:1)').click();
  await panel.getByText('Binance · 空').waitFor();
  await btn('预览实盘开仓').waitFor();
});

test('CrossEx 委托面板双边选 Maker 与 RPI 智能默认（含 Gate KORU 切 BN Maker），1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'maker-leg-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.getByLabel('双腿组合切换').waitFor();

  // 1. 传统 KORU 组合：默认 Gate Maker + 市价，切到 BN KORU 空做 Maker 后角标变为 + IOC 且确认文案反映反向挂单
  const ticket = page.locator('.cx-ticket');
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ 市价 对冲/ }).click();
  await ticket.getByText('普通 Maker + 市价').waitFor();
  const makerLegGroup = ticket.getByRole('group', { name: '挂单腿' });
  await makerLegGroup.getByRole('button', { name: 'BN KORU 空' }).click();
  await ticket.getByText('普通 Maker + IOC').waitFor();
  await ticket.getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate KORU 多 限价 IOC 对冲/).waitFor();
  await layout(page, '1280-legacy-maker-leg-b');

  // 2. 预设 BN KORU 空 + Gate EWY 多 (1:3)：点击 RPI + IOC 自动选用支持 RPI 的 Gate EWY 多，禁用 BN KORU 空
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await page.getByRole('button', { name: '切换组合' }).click();
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200']], asks: [['130', '200']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  await ticket.getByRole('button', { name: /RPI 挂单 \+ IOC 对冲/ }).click();
  const btnLegA = makerLegGroup.getByRole('button', { name: 'BN KORU 空' });
  const btnLegB = makerLegGroup.getByRole('button', { name: 'Gate EWY 多' });
  await btnLegB.waitFor();
  assert.equal(await btnLegB.getAttribute('aria-pressed'), 'true');
  assert.equal(await btnLegA.isDisabled(), true);
  await ticket.getByText(/在 Gate EWY 多 挂 RPI 单.*立即在 BN KORU 空 限价 IOC 对冲/).waitFor();

  // 切回 Maker + IOC 后两腿均可点，切回 BN KORU 空立即同步文案
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  assert.equal(await btnLegA.isDisabled(), false);
  await btnLegA.click();
  assert.equal(await btnLegA.getAttribute('aria-pressed'), 'true');
  await ticket.getByText(/在 BN KORU 空 挂普通限价单（POC）.*立即在 Gate EWY 多 限价 IOC 对冲/).waitFor();
  await btnLegB.click();
  assert.equal(await btnLegB.getAttribute('aria-pressed'), 'true');
  await ticket.getByText(/在 Gate EWY 多 挂普通限价单（POC）.*立即在 BN KORU 空 限价 IOC 对冲/).waitFor();
  // 真实点击预览，核实请求载荷携带 makerLeg: 'B' 且确认卡片反映反向挂单
  await ticket.getByRole('button', { name: '按股数' }).click();
  await ticket.getByLabel('主腿总股数').fill('10');
  await ticket.getByRole('button', { name: '单次' }).click();
  const previewReqPromise = page.waitForRequest(r => r.url().includes('/api/crossex/preview') && r.method() === 'POST');
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const previewReq = await previewReqPromise;
  const previewBody = JSON.parse(previewReq.postData() ?? '{}');
  assert.equal(previewBody.plan?.makerLeg, 'B');
  await page.locator('.cx-preview').getByText(/Gate EWY 多.*挂单价.*BN KORU 空 IOC 保护价/).waitFor();
  await layout(page, '1280-ewy-maker-leg-b');

  await page.setViewportSize(mobile);
  await layout(page, '390-ewy-maker-leg-b');
});

test('CrossEx 按金额分批折算、总量/单批提示分离、预览锁定与金额股数切换，1280 / 390', { timeout: 30000 }, async t => {
  const { site, service, books, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'amount-slice-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');
  await page.getByLabel('双腿组合切换').waitFor();

  const ticket = page.locator('.cx-ticket');
  const sliceLabel = ticket.locator('label', { hasText: '每批上限' });
  const sliceInput = ticket.getByLabel('每批上限');
  // 1. 传统 KORU 金额分时模式：单位为 USDT、默认 5000，拆分总量与每批提示，过小金额拦截
  assert.equal(await sliceInput.inputValue(), '5000');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USDT');
  await ticket.getByText(/当前总计每腿 50000 股 KORU。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/当前每批上限折算每腿 500 股 KORU。/).waitFor();
  const risk = page.locator('.cx-risk');
  await risk.getByText('草稿总量 · 两腿相加 · USDT', { exact: true }).waitFor();
  assert.match(await risk.locator('.cx-line b').innerText(), / USDT$/);
  await sliceInput.fill('0.5');
  await ticket.getByText(/每批上限金额过小/).waitFor();
  assert.equal(await ticket.getByRole('button', { name: '预览实盘开仓' }).isDisabled(), true);

  // 传统 KORU 切 BN Maker（!isLegacyExecution）：金额口径切换为主腿 USD 并展示挂单腿股数
  await sliceInput.fill('5000');
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ 市价 对冲/ }).click();
  await ticket.getByRole('group', { name: '挂单腿' }).getByRole('button', { name: 'BN KORU 空' }).click();
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByText(/当前总计主腿 50000 股 KORU（挂单腿总计 50000 股 KORU，按 1:1 等股）。实际金额随成交价变化。/).waitFor();
  await ticket.getByRole('group', { name: '预计占用保证金' }).getByText('45,750 USD').waitFor();
  await risk.getByText('草稿总量 · 两腿相加 · USD', { exact: true }).waitFor();
  assert.match(await risk.locator('.cx-line b').innerText(), / USD$/);
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  await ticket.locator('.cx-preview').getByText(/挂单 IM .* USD。/).waitFor();
  await ticket.locator('.cx-preview').getByText(/含缓冲所需保证金 .* USD。/).waitFor();
  await ticket.getByRole('button', { name: '返回修改' }).click();
  await ticket.getByText(/当前每批上限折算主腿 500 股 KORU，单批挂单腿 500 股 KORU。/).waitFor();

  // 2. 切到 BN KORU 空 + Gate EWY 多 (1:3) + Maker + IOC（挂单腿 Gate EWY 多）
  const ewyBooksSub = page.waitForResponse(r => r.url().includes('/api/crossex/books?') && r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await page.getByRole('button', { name: '切换组合' }).click();
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  await ewyBooksSub;
  const now = Date.now();
  books.push('BINANCE', {
    gate: { at: now, bids: [['6.5', '1000']], asks: [['6.51', '1000']] },
    hedge: { at: now, bids: [['129.9', '200']], asks: [['130', '200']] },
    rpi: { at: now, bids: [['129.95', '200']], asks: [['129.98', '200']] },
    withdrawn: { gate: 0, rpi: 0, hedge: 0 },
  }, { legASymbol: 'BINANCE_FUTURE_KORU_USDT', legBSymbol: 'GATE_FUTURE_EWY_USDT' });
  await ticket.getByRole('button', { name: /普通 Maker 挂单 \+ IOC 对冲/ }).click();
  await ticket.getByRole('group', { name: '挂单腿' }).getByRole('button', { name: 'Gate EWY 多' }).click();

  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByLabel('主腿参考金额').fill('2000');
  await sliceInput.fill('100');
  await ticket.getByText(/当前总计主腿 307\.6 股 KORU（挂单腿总计约 46\.1 股 EWY，按 1:3 名义）。实际金额随成交价变化。/).waitFor();
  const margin = ticket.getByRole('group', { name: '预计占用保证金' });
  assert.deepEqual(await margin.locator('b').allTextContents(), ['345.68 USD', '101.47', '244.21']);
  await ticket.getByText(/当前每批上限折算主腿 15\.3 股 KORU，单批挂单腿 2\.2 股 EWY。/).waitFor();

  // 15.3 × 6.5 × 3 对应 298.35 USD，2.2 × 130 仅 286 USD，偏离超过 2%。
  await ticket.getByText(/本批后名义偏离超过 2%/).waitFor();
  const previewAction = ticket.getByRole('button', { name: '预览实盘开仓' });
  assert.equal(await previewAction.isDisabled(), true);
  // 上限改为 104 USD 后 16 股与 2.4 股恰好对齐，继续核对请求与预览锁定。
  await sliceInput.fill('104');
  await ticket.getByText(/当前每批上限折算主腿 16 股 KORU，单批挂单腿 2\.4 股 EWY。/).waitFor();
  const previewReqPromise = page.waitForRequest(r => r.url().includes('/api/crossex/preview') && r.method() === 'POST');
  await ticket.getByRole('button', { name: '预览实盘开仓' }).click();
  const previewReq = await previewReqPromise;
  const previewBody = JSON.parse(previewReq.postData() ?? '{}');
  assert.equal(previewBody.plan?.qty, '307.6');
  assert.equal(previewBody.plan?.slice, '16');
  assert.equal(previewBody.plan?.makerLeg, 'B');
  await ticket.getByText(/预览锁定总计主腿 307\.6 股 KORU（挂单腿按 1:3 名义逐批配算）。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/预览锁定每批上限主腿 16 股 KORU，首批挂单腿 2\.4 股 EWY。/).waitFor();

  // 预览打开期间后台标记价剧烈变动（2 秒例行轮询带回新标记价），页面锁定总量/单批提示保持不变（零漂移）
  flags.readPair = async pair => {
    const at = Date.now();
    const mk = (leg, px) => ({
      ...quote(leg.venue, at),
      symbol: leg.symbol,
      bid: px, ask: px, mark: px,
      bids: [[px, '100000']], asks: [[px, '100000']],
      rule: {
        min: '0.1', step: '0.1', minNotional: '5', tick: '0.01', maxLimit: '100000', maxMarket: '40000',
        defaultLeverage: '5', supportRpi: leg.venue === 'GATE', supportCross: true,
        tiers: [{ min: '0', max: '1000000', maintenance: '0.01', deduction: '0', leverage: leg.venue === 'GATE' ? '25' : '20' }],
      },
    });
    return {
      gate: mk(pair.legA, '25'),
      short: mk(pair.legB, '60'),
    };
  };
  const mutatedStateResp = await page.waitForResponse(async r => {
    if (!r.url().includes('/api/crossex/state?') || !r.ok()) return false;
    const body = await r.json().catch(() => null);
    return body?.market?.gate?.mark === '25' && body?.market?.short?.mark === '60';
  });
  assert.ok(mutatedStateResp.ok());
  await page.locator('.cx-quotes').getByText('25').first().waitFor();
  // 锁定 307.6 股，以新标记价估计整笔持仓保证金，不按原金额重新折股。
  await margin.getByText('1,330.37 USD').waitFor();
  assert.equal(await page.locator('.cx-preview').count(), 1);
  await ticket.getByText(/预览锁定总计主腿 307\.6 股 KORU（挂单腿按 1:3 名义逐批配算）。实际金额随成交价变化。/).waitFor();
  await ticket.getByText(/预览锁定每批上限主腿 16 股 KORU，首批挂单腿 2\.4 股 EWY。/).waitFor();
  flags.readPair = undefined;
  await page.waitForResponse(async r => {
    if (!r.url().includes('/api/crossex/state?') || !r.ok()) return false;
    const body = await r.json().catch(() => null);
    return body?.market?.gate?.mark === '6.5' && body?.market?.short?.mark === '130';
  });
  await layout(page, '1280-amount-slice-preview');

  // 3. 返回修改并验证金额 ↔ 股数切换同步（含超总量封顶不截断每批上限）
  await ticket.getByRole('button', { name: '返回修改' }).click();
  assert.equal(await sliceInput.inputValue(), '104');
  await sliceInput.fill('100');
  await ticket.getByRole('button', { name: '按股数' }).click();
  assert.equal(await ticket.getByLabel('主腿总股数').inputValue(), '307.6');
  assert.equal(await sliceInput.inputValue(), '15.3');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), '股');
  await ticket.getByRole('button', { name: '按金额折算' }).click();
  assert.equal(await ticket.getByLabel('主腿参考金额').inputValue(), '2000');
  assert.equal(await sliceInput.inputValue(), '100');
  assert.equal(await sliceLabel.locator('.cx-control span').innerText(), 'USD');
  await ticket.getByLabel('主腿参考金额').fill('100');
  await sliceInput.fill('5000');
  await ticket.getByText(/已按总量封顶，等效单次/).waitFor();
  await ticket.getByRole('button', { name: '按股数' }).click();
  assert.equal(await ticket.getByLabel('主腿总股数').inputValue(), '15.3');
  assert.equal(await sliceInput.inputValue(), '769.2');
  await ticket.getByRole('button', { name: '按金额折算' }).click();

  // 4. 持仓面板「填入平仓计划」同步金额模式折算的每批上限，不被小额开仓封顶污染
  const legacySub = page.waitForResponse(r => r.url().includes('/api/crossex/books?short=BINANCE') && !r.url().includes('GATE_FUTURE_EWY_USDT') && r.ok());
  await page.getByRole('button', { name: '切换组合' }).click();
  await page.getByRole('button', { name: 'Gate KORU 多 + BN KORU 空 (1:1)' }).click();
  await legacySub;
  await ticket.getByRole('button', { name: '双 FOK' }).click();
  await ticket.getByLabel('每腿参考金额').fill('100');
  await sliceInput.fill('500');
  await ticket.getByText(/当前每批上限折算每腿 10 股 KORU（已按总量封顶，等效单次）。/).waitFor();
  const stateGlob = '**/api/crossex/state?*';
  await page.route(stateGlob, async route => {
    const resp = await route.fetch();
    const json = await resp.json();
    json.job = null;
    json.owned = { GATE: '200', BINANCE: '-200', OKX: '0' };
    if (json.account) json.account.positions = { GATE: '200', BINANCE: '-200', OKX: '0' };
    await route.fulfill({ response: resp, json });
  });
  try {
    const posStateResp = page.waitForResponse(r => r.url().includes('/api/crossex/state?') && r.ok());
    await page.locator('.cx-header').getByRole('button', { name: '刷新' }).click();
    await posStateResp;
    const fillCloseBtn = page.locator('.cx-positions-panel').getByRole('button', { name: '填入平仓计划' });
    await fillCloseBtn.waitFor();
    await fillCloseBtn.click();
    assert.equal(await ticket.getByLabel('每腿总股数').inputValue(), '200');
    assert.equal(await sliceInput.inputValue(), '50');
    assert.equal(await sliceLabel.locator('.cx-control span').innerText(), '股');
  } finally {
    await page.unroute(stateGlob);
  }

  await page.setViewportSize(mobile);
  await layout(page, '390-amount-slice');
});

test('#85 P2-5：CrossEx 空仓收起/展开持仓详情保留未保存调仓草稿并在摘要条提示', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true,
    requestId: 'rebalance-draft-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');

  const compactPanel = page.locator('[data-positions-compact="true"]');
  await compactPanel.waitFor();
  await compactPanel.getByRole('button', { name: '展开详情' }).click();

  const fullPanel = page.locator('[data-positions-compact="false"]');
  await fullPanel.waitFor();
  await fullPanel.locator('summary', { hasText: '调仓规则设置' }).click();
  const driftInput = fullPanel.getByLabel('最小偏离 (%)');
  await driftInput.fill('4.25');
  await fullPanel.getByText('有未保存修改').waitFor();

  await fullPanel.getByRole('button', { name: '收起详情' }).click();
  await compactPanel.waitFor();
  await compactPanel.getByText('有未保存草稿').waitFor();

  await compactPanel.getByRole('button', { name: '展开详情' }).click();
  await fullPanel.waitFor();
  assert.equal(await fullPanel.getByLabel('最小偏离 (%)').inputValue(), '4.25', '空仓收起后再展开必须保留未保存调仓草稿');
  await layout(page, '1280-rebalance-draft-preserve');
});

test('#103 P2-1：CrossEx 自动调仓规则折叠态下开启弹窗期间漂移，在折叠区外可见提示并弹窗告警', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true,
    requestId: 'rebalance-drift-setup',
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/crossex');

  const compactPanel = page.locator('[data-positions-compact="true"]');
  await compactPanel.waitFor();
  await compactPanel.getByRole('button', { name: '展开详情' }).click();

  const fullPanel = page.locator('[data-positions-compact="false"]');
  await fullPanel.waitFor();
  const advanced = fullPanel.locator('details.cx-advanced');
  assert.equal(await advanced.getAttribute('open'), null, '前置条件：调仓规则设置默认折叠');

  // 点击顶部总开关弹出确认框（不展开 <details>）
  const toggleCheckbox = fullPanel.locator('.cx-rebalance-actions input[type="checkbox"]');
  await toggleCheckbox.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByText('确认开启自动调仓').first().waitFor();

  // 确认弹窗停留期间服务端规则发生变更，等待前端轮询同步到最新服务端配置形成 L091 漂移
  const curState = await service.state('BINANCE');
  const curCfg = curState.rebalance.config;
  await service.command('rebalance-config', {
    confirm: true,
    requestId: 'rebalance-drift-mutate',
    config: { ...curCfg, enabled: false, minDriftPct: 7.5 },
  }, 'fixture');
  await page.waitForResponse(r => r.url().includes('/api/crossex/state') && r.ok());
  await page.waitForResponse(r => r.url().includes('/api/crossex/state') && r.ok());

  // 确认弹窗中点击「确认开启自动调仓」-> 必须拦下提交，弹出告警框并在折叠区外可见错误提示
  await dialog.getByRole('button', { name: '确认开启自动调仓' }).click();
  await dialog.getByText('调仓状态已变更').waitFor();
  await dialog.getByText(/确认期间/).waitFor();
  await dialog.getByRole('button', { name: '知道了' }).click();

  // 关闭告警框后：<details> 仍保持折叠，而折叠区外的 role="alert" 漂移错误必须肉眼可见
  assert.equal(await advanced.getAttribute('open'), null, '关闭告警框后调仓规则折叠区保持折叠');
  const visibleAlert = fullPanel.locator('.cx-rebalance > p.err[role="alert"]');
  await visibleAlert.waitFor({ state: 'visible' });
  assert.match(await visibleAlert.innerText(), /确认期间/);
  assert.equal((await service.state('BINANCE')).rebalance.config.enabled, false, '漂移拦截后绝不可覆盖开启自动调仓');
  await layout(page, '1280-rebalance-drift-visible');
});

test('CrossEx 从价差打开只选合约，切换方向抛弃旧金额，目录失败后可重试', async t => {
  const { site, service, flags } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'entry-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  const writes = [], pairs = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/crossex/') && request.method() !== 'GET') writes.push(url.pathname);
    if (url.pathname === '/api/crossex/state') pairs.push(url.searchParams.get('pair'));
  });
  let missing = true;
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, error: null, items: (missing ? ['BINANCE'] : ['BINANCE', 'BYBIT']).map(venue =>
      ({ venue, symbol: venue + '_FUTURE_ETH_USDT', base: 'ETH', quote: 'USDT' })),
  } }));
  await page.goto(site.origin + '/#/crossex/BINANCE_FUTURE_ETH_USDT/BYBIT_FUTURE_ETH_USDT');
  await page.getByText(/无法在 CrossEx 在售目录中唯一确认/).waitFor();
  assert.deepEqual(pairs, []);
  missing = false;
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.locator('.cx-instrument').getByText('多 Binance').waitFor();
  await page.locator('.cx-instrument').getByText('空 Bybit').waitFor();
  assert.deepEqual(JSON.parse(pairs[0]).legA, { venue: 'BINANCE', symbol: 'BINANCE_FUTURE_ETH_USDT', side: 'LONG' });
  assert.deepEqual(JSON.parse(pairs[0]).legB, { venue: 'BYBIT', symbol: 'BYBIT_FUTURE_ETH_USDT', side: 'SHORT' });
  const amount = page.getByLabel('主腿参考金额');
  assert.equal(await amount.inputValue(), '');
  assert.equal(await page.getByRole('button', { name: '预览实盘开仓' }).isDisabled(), true);
  await page.getByText('一档参考开仓价差').waitFor();
  assert.equal(await page.locator('[data-spread=open] strong').innerText(), '0 bp');
  assert.equal(await page.locator('.cx-rules').getAttribute('open'), null);
  assert.equal(await page.locator('.cx-preset-row').count(), 0);
  assert.equal(await page.locator('.cx-dividend').count(), 0);
  await layout(page, '1280-entry');
  await amount.fill('1000');
  await page.getByText('本批开仓价差').waitFor();
  await page.setViewportSize(mobile);
  await layout(page, '390-entry');
  assert.doesNotMatch(await page.locator('.cx-ticket').innerText(), /股 ETH/);
  await page.getByRole('button', { name: '去委托' }).click();
  assert.equal(await page.locator('.cx-ticket').evaluate(el => el === document.activeElement && el.getBoundingClientRect().top < innerHeight / 2), true);
  flags.positionsBySymbol = { BINANCE_FUTURE_ETH_USDT: '2' };
  await page.goto(site.origin + '/#/crossex/BYBIT_FUTURE_ETH_USDT/BINANCE_FUTURE_ETH_USDT');
  await page.locator('.cx-instrument').getByText('多 Bybit').waitFor();
  await page.locator('.cx-pos-table').getByText(/2 \/ 0 ETH/).waitFor();
  await page.getByText('KORU 三腿配对与残腿').waitFor();
  await page.locator('.cx-funding-strip').getByText(/KORU 三腿当前空仓/).waitFor();
  await page.locator('.cx-pos-table').getByText('Gate KORU').waitFor();
  assert.equal(await amount.inputValue(), '');
  assert.deepEqual(writes, []);
});

test('CrossEx 导入 KORU 后双向切换空腿，Maker 保护价与滑点提示跟随当前场所', async t => {
  const { site } = await tradingSite(t);
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['GATE', 'OKX', 'BINANCE'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_KORU_USDT', base: 'KORU', quote: 'USDT' })),
  } }));
  const ticket = page.locator('.cx-ticket');
  for (const venue of ['OKX', 'BINANCE']) {
    await page.goto(site.origin + '/#/crossex/GATE_FUTURE_KORU_USDT/' + venue + '_FUTURE_KORU_USDT');
    await ticket.getByRole('button', { name: /普通 Maker 挂单/ }).click();
    for (const target of venue === 'OKX' ? ['OKX', 'Binance'] : ['Binance', 'OKX']) {
      await ticket.getByRole('button', { name: target, exact: true }).click();
      const market = target === 'Binance';
      await ticket.getByText(market ? /在 BN KORU 空 市价对冲（无保护限价）/ : /在 OKX KORU 空 限价 IOC 对冲/).waitFor();
      assert.equal(await ticket.getByLabel('挂单前对冲滑点上限').count(), market ? 1 : 0);
    }
  }
});

test('CrossEx 导入 Hyperliquid 只读主盘，现盘分市场冲突或无规格时隐藏报价', async t => {
  const { site, flags } = await tradingSite(t);
  let native = 'xyz:BTC';
  flags.readPair = pair => {
    const at = Date.now();
    return {
      gate: { ...quote('HYPERLIQUID', at), rule: null, symbol: pair.legA.symbol, bookSpec: native ? { native, at, value: '1' } : undefined },
      short: { ...quote('BYBIT', at), symbol: pair.legB.symbol },
    };
  };
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site);
  await page.route('**/api/crossex/catalog?*', route => route.fulfill({ json: {
    stale: false, items: ['HYPERLIQUID', 'BYBIT'].map(venue =>
      ({ venue, symbol: venue + '_FUTURE_BTC_USDC', base: 'BTC', quote: 'USDC', tag: '', maxLimit: null, maxMarket: null })),
  } }));
  const writes = [];
  page.on('request', req => {
    if (req.url().includes('/api/crossex/') && req.method() !== 'GET') writes.push(req.url());
  });
  await page.goto(site.origin + '/#/crossex/HYPERLIQUID_FUTURE_BTC_USDC/BYBIT_FUTURE_BTC_USDC');
  await page.getByText(/当前组合仅供查看行情/).waitFor();
  const warning = page.getByText(/暂时无法确认 Hyperliquid 主盘/);
  await warning.waitFor();
  assert.equal(await page.locator('.cx-quotes, .cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  for (const next of ['BTC', null]) {
    native = next;
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    if (next) await page.locator('.cx-depth').getByText('买五').waitFor();
    else await warning.waitFor();
    assert.equal(await page.locator('.cx-ticket, .cx-risk, .cx-dividend').count(), 0);
  }
  assert.deepEqual(writes, []);
});

test('KORU/EWY 隔离其他组合的持仓、比例预填保留止盈、切换修复失败清除旧确认', { timeout: 30000 }, async t => {
  const { site, service } = await tradingSite(t);
  await service.command('setup', {
    confirm: true, requestId: 'ewy-preview-test', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  let kind = 'other', revision = 0, changedBinding = false, writes = 0;
  await page.route('**/api/crossex/rebalance', route => {
    writes++;
    return route.fulfill({ status: 409, json: { message: '不得发送旧确认' } });
  });
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    if (body.activePair?.legB?.symbol === 'GATE_FUTURE_EWY_USDT') {
      revision = body.revision;
      if (changedBinding) body.bindingVersion = 'new-binding';
      const a = kind === 'reverse' ? '100' : '-100';
      const b = kind === 'both' ? '15' : '0';
      body.ownedPair = kind === 'other' ? { ...body.activePair, ratio: '1' } : body.activePair;
      body.account.positions = body.owned = { GATE: '0', BINANCE: a, OKX: '0' };
      body.account.positionsBySymbol = body.ownedBySymbol = { BINANCE_FUTURE_KORU_USDT: a, GATE_FUTURE_EWY_USDT: b };
    }
    await route.fulfill({ json: body });
  });
  await page.route('**/api/crossex/rebalance-preview', async route => {
    const { pair, repair } = route.request().postDataJSON();
    if (repair === 'reduce') return route.fulfill({ status: 409, json: { message: '缺口低于起订量' } });
    await route.fulfill({ json: { previewId: 'mock-preview', revision, expiresAt: Date.now() + 30000,
      metrics: { pair, repair, ready: true, needsRebalance: true, orderQty: '15', targetSymbol: pair.legB.symbol,
        orderSide: 'BUY', action: 'add', reduceOnly: false, limitPrice: '130', estimatedNotionalUsd: '1950', driftPct: '100' } } });
  });
  await page.goto(site.origin + '/#/crossex');
  await page.getByRole('button', { name: '切换组合' }).click();
  await page.getByRole('button', { name: 'BN KORU 空 + Gate EWY 多 (1:3)' }).click();
  const repair = page.getByRole('button', { name: '补齐缺腿' });
  for (const k of ['other','reverse']) {
    kind = k;
    await page.getByRole('button', { name: '刷新', exact: true }).first().click();
    await page.getByText(/持仓属于其他组合或方向不符/).waitFor();
    assert.equal(await repair.count(), 0);
  }
  kind = 'single';
  await repair.click();
  await page.locator('.cx-rebalance .cx-preview').getByText(/开仓/).waitFor();
  await page.getByRole('button', { name: '只减风险' }).click();
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  kind = 'both';
  await page.getByRole('button', { name: '平仓 25%' }).click();
  await page.locator('.cx-korea-conditions summary').click();
  const profit = page.getByLabel('组合净浮盈止盈 USD');
  await profit.fill('120');
  await page.getByLabel('单批首腿风险上限 USD').fill('5000');
  for (const name of ['平仓 50%', '全部退出', '平仓 25%']) {
    await page.getByRole('button', { name }).click();
    assert.equal(await profit.inputValue(), '120');
    assert.equal(await page.getByLabel('单批首腿风险上限 USD').inputValue(), '5000');
  }
  await layout(page, '1280-ewy-positions');
  await page.setViewportSize(mobile);
  await layout(page, '390-ewy-positions');
  const details = page.locator('.cx-korea details');
  await details.locator('summary').click();
  const original = await details.elementHandle();
  await hidden(page, true);
  const resume = await nextRequest(page, '**/api/crossex/state?*');
  await hidden(page, false);
  const pending = await resume.taken;
  assert.ok(await original.evaluate(node => node.isConnected && node.open));
  assert.ok(await repair.isDisabled());
  assert.equal(await profit.inputValue(), '120');
  await pending.fallback();
  await page.locator('.cx-korea details[open]').waitFor();
  await repair.click();
  await page.getByRole('button', { name: '确认立即调仓' }).click();
  const oldConfirm = page.getByRole('dialog').getByRole('button', { name: '确认发送调仓委托' });
  await oldConfirm.waitFor();
  await hidden(page, true);
  const originalRevision = revision;
  changedBinding = true;
  await hidden(page, false);
  await page.locator('.cx-rebalance .cx-preview').waitFor({ state: 'detached' });
  assert.equal(revision, originalRevision);
  await oldConfirm.click();
  await page.getByText(/调仓预览已失效，请重新预览/).waitFor();
  assert.equal(writes, 0);
});

async function adlSite(t, qty = '1000') {
  const { site, service, orders, flags, positions } = await tradingSite(t);
  flags.adlSymbols = true;
  const send = (op, data, id) => service.command(op, { requestId: id, confirm: true, ...data }, 'adl');
  await send('setup', {
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    bindingVersion: (await service.state('BINANCE')).bindingVersion,
  }, 'adl-setup');
  const { previewId } = await service.preview({
    action: 'open', short: 'BINANCE', qty, slice: '1000', intervalSec: 60,
    spreadBps: '-30', slippageBps: '10', capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
  }, 'adl');
  await send('start', { previewId }, 'adl-start');
  await service.tick();
  flags.positionVersion = 'test-identity';
  await service.pollAdl();
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site, viewport);
  page.setDefaultTimeout(6500);
  await page.goto(site.origin + '/#/crossex');
  const panel = page.locator('.cx-adl');
  const button = name => page.getByRole('button', { name, exact: true });
  return { page, service, flags, orders, positions, panel, button };
}

test('CrossEx ADL 重启复核、停用和恢复提示，1280 / 390', { timeout: 30000 }, async t => {
  const { page, panel, button } = await adlSite(t);
  let restoring = true, enabled = false;
  await page.route('**/api/crossex/state?*', async route => {
    const body = await (await route.fetch()).json();
    Object.assign(body.adl, { restoring, enabled, canArm: false, restartNote: restoring
      ? '重启后正在核对历史和双腿持仓，尚未授权' : enabled
        ? '重启复核通过，已恢复自动只减' : '重启后未恢复自动只减，请核对账户、委托、ADL 历史和双腿持仓' });
    await route.fulfill({ json: body });
  });
  await panel.getByText(/重启后正在核对/).waitFor();
  await layout(page, 'adl-restoring-1280');
  await page.setViewportSize(mobile);
  await layout(page, 'adl-restoring-390');
  await button('停用 ADL 自动只减').click();
  const stop = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/crossex/rebalance-config'));
  await button('确认停用').click();
  const config = (await stop).postDataJSON().config;
  assert.equal(config.adl, false);
  assert.equal(config.restoreIdle, undefined);
  restoring = false;
  await panel.getByText(/重启后未恢复/).waitFor();
  await button('开启 ADL 自动只减').waitFor();
  enabled = true;
  await panel.getByText(/重启复核通过/).waitFor();
  await button('停用 ADL 自动只减').waitFor();
  await layout(page, 'adl-restored-390');
});

test('CrossEx ADL 暂停与停止开仓后可重新确认保护，有挂单时禁用，1280 / 390', { timeout: 30000 }, async t => {
  const { page, service, flags, orders, panel, button } = await adlSite(t, '2000');
  const enable = button('开启 ADL 自动只减');
  let writes = 0;
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().endsWith('/crossex/rebalance-config')) writes++;
  });
  for (const [operation, status, size] of [['暂停', 'paused', viewport], ['停止任务', 'stopped', mobile]]) {
    await page.setViewportSize(size);
    await button(operation).click();
    await button('确认' + operation).click();
    await page.locator('.cx-progress').getByText(status === 'paused' ? '已暂停' : '已停止', { exact: true }).waitFor();
    await enable.waitFor();
    if (status === 'paused') {
      const before = await service.state('BINANCE');
      await enable.click();
      await button('确认开启实盘保护').waitFor();
      flags.openOrders = orders.slice(0, 1);
      await panel.getByText(/请先核清委托和两腿持仓/).waitFor();
      await button('确认开启实盘保护').click();
      await page.getByText(/持仓或任务已变化，请重新确认/).first().waitFor();
      const blocked = await service.state('BINANCE');
      assert.equal(blocked.revision, before.revision);
      assert.equal(blocked.account.positionVersion, before.account.positionVersion);
      assert.equal(blocked.adl.enabled, false);
      assert.equal(writes, 0);
      assert.ok(await enable.isDisabled());
      flags.openOrders = [];
    }
    await service.pollAdl();
    await enable.click();
    await page.locator('#tp-dialog-message').getByText(/开启保护不会自动恢复开仓/).waitFor();
    await button('确认开启实盘保护').click();
    await button('停用 ADL 自动只减').waitFor();
    await service.tick();
    const state = await service.state('BINANCE');
    assert.equal(state.adl.enabled, true);
    assert.equal(state.job.status, status);
    assert.equal(state.job.autoResume, undefined);
    assert.equal(orders.length, 2);
    assert.equal(writes, status === 'paused' ? 1 : 2);
    await layout(page, 'adl-' + status + '-' + size.width);
  }
});

test('CrossEx ADL 逐腿排名、实盘授权、停用和异常提醒，1280 / 390', { timeout: 60000 }, async t => {
  const { page, service, flags, orders, positions, panel, button } = await adlSite(t);
  await panel.getByText('上游 1/5（1最高·最高档） · CrossEx 5/5').waitFor();
  assert.equal(await panel.getByText('极高危', { exact: true }).count(), 1);
  assert.equal(await panel.getByText('上游 1/4（4最高·偏低） · CrossEx 5/5').count(), 1);
  assert.equal(await panel.getByText('低风险 · 内部靠前', { exact: true }).count(), 1);
  await layout(page, 'adl-1280');
  await panel.getByText('已配平 · 0 USD').waitFor();
  assert.equal(await panel.getByText(/按当前盘口首批可减约 .*本腿全量约 [12] 批/).count(), 2);
  flags.adlRankError = '排名响应的合约与请求不符';
  const failed = panel.getByText('排名查询失败：排名响应的合约与请求不符', { exact: true });
  for (let i = 0; i < 20 && !await failed.count(); i++) {
    await service.pollAdl();
    await page.waitForTimeout(1000);
  }
  await failed.waitFor();
  await panel.getByText('排名暂无数据', { exact: true }).waitFor();
  await layout(page, 'adl-rank-error-1280');
  await page.setViewportSize(mobile);
  await layout(page, 'adl-rank-error-390');
  await page.setViewportSize(viewport);
  await panel.getByText(/三档自适应保护限价只减（LIMIT\/IOC）/).waitFor();
  assert.equal(await panel.locator('[style]').count(), 0);
  await button('开启 ADL 自动只减').click();
  await page.locator('#tp-dialog-message').getByText(/保护限价只减单（LIMIT\/IOC）/).waitFor();
  await page.locator('#tp-dialog-message').getByText(/10,000 \/ 20,000 \/ 30,000 USD/).waitFor();
  await page.locator('#tp-dialog-message').getByText(/100 批/).waitFor();
  await page.locator('#tp-dialog-message').getByText(/空闲保护重启超过 30 秒也会复核/).waitFor();
  await page.locator('#tp-dialog-message').getByText(/重启间隔 ≤30 秒、续接 ≤2 次/).waitFor();
  const request = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/crossex/rebalance-config'));
  await button('确认开启实盘保护').click();
  assert.equal((await request).postDataJSON().config.restoreIdle, true);
  await button('停用 ADL 自动只减').waitFor();
  assert.equal((await service.state('BINANCE')).adl.enabled, true);
  service.preemptInFlight();
  await button('开启 ADL 自动只减').waitFor();
  assert.equal(await page.getByText('已开启当前持仓的 ADL 自动只减', { exact: false }).count(), 0);
  await service.pollAdl();
  await button('开启 ADL 自动只减').click();
  await button('确认开启实盘保护').click();
  await button('停用 ADL 自动只减').waitFor();
  await page.setViewportSize(mobile);
  await button('停用 ADL 自动只减').click();
  await button('确认停用').click();
  await button('开启 ADL 自动只减').waitFor();
  // 验证自动恢复中状态徽标与进度（点差临时超限），1280 / 390 无横向溢出、零内联样式
  await page.setViewportSize(viewport);
  await button('开启 ADL 自动只减').click();
  await button('确认开启实盘保护').click();
  await button('停用 ADL 自动只减').waitFor();
  flags.wideSpread = true;
  positions.GATE = '980';
  flags.adlEvents = [{ id: '92210', created: Date.now(), at: Date.now(), symbol: 'GATE_FUTURE_KORU_USDT', side: 'SELL', filled: '20' }];
  await service.pollAdl();
  await service.tick();
  await panel.getByText(/自动恢复中 · 等待盘口恢复/).waitFor();
  await panel.getByText(/多余 20 · 约 200 USD/).waitFor();
  await panel.getByText(/订单 WS 离线，REST 监测中/).waitFor();
  await panel.getByText(/恢复 \d+ \/ 150 次/).waitFor();
  await layout(page, 'adl-recovering-1280');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await panel.screenshot({ path: 'output/playwright/adl-monitor-1280.png', caret: 'initial' });
  await page.setViewportSize(mobile);
  await layout(page, 'adl-recovering-390');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await panel.screenshot({ path: 'output/playwright/adl-monitor-390.png', caret: 'initial' });
  assert.equal(orders.length, 2);
  // 恢复正常盘口后完成自动续减并核清两腿持仓，再验证硬停态（未授权冲突 / 人工接管徽标）
  flags.wideSpread = false;
  await service.tick();
  for (let i = 0; i < 10 && (await service.state('BINANCE')).adl.incident?.status === 'checking'; i++) {
    await page.waitForTimeout(300);
    await service.tick();
  }
  assert.equal((await service.state('BINANCE')).adl.incident?.status, 'done');
  assert.equal(orders.length, 3);
  await panel.getByText(/已核实对侧/).waitFor();
  await panel.getByText(/保护限价 IOC · 1档 · 限价/).waitFor();
  await panel.getByText(/自首笔 ADL 起.*首单 [\d.]+ (ms|s).*核实完成 [\d.]+ (ms|s).*成交滑点/).waitFor();
  await page.setViewportSize(viewport);
  await button('停用 ADL 自动只减').click();
  await button('确认停用').click();
  await button('开启 ADL 自动只减').waitFor();
  const auto = page.locator('.cx-rebalance-actions input[type="checkbox"]');
  await auto.click();
  await button('确认开启自动调仓').click();
  await page.locator('.cx-rebalance-actions input:checked').waitFor();
  assert.equal((await service.state('BINANCE')).rebalance.config.enabled, true);
  positions.GATE = '975';
  flags.adlEvents = [...flags.adlEvents, { id: '92211', created: Date.now(), at: Date.now(), symbol: 'GATE_FUTURE_KORU_USDT', side: 'SELL', filled: '5' }];
  await service.pollAdl();
  await panel.getByText(/已硬停需人工/).waitFor();
  await panel.getByText(/减仓 5（保护限价 IOC）/).waitFor();
  assert.equal(await auto.isChecked(), false);
  assert.equal(await page.getByText(/已开启自动调仓/).count(), 0);
  assert.equal(orders.length, 3);
  await layout(page, 'adl-390');
  if (process.env.TP_CROSSEX_SCREENSHOTS) await panel.screenshot({ path: 'output/playwright/adl-panel-390.png' });
});

test('CrossEx 持仓区按腿显示 ADL 池子容量，核对中、完成与读取失败，1280 / 390', { timeout: 30000 }, async t => {
  const { page, flags, orders } = await adlSite(t);
  const section = page.getByRole('region', { name: 'ADL 池子容量' });
  assert.equal(await section.count(), 0);
  const at = Date.now();
  const gate = {
    symbol: 'GATE_FUTURE_KORU_USDT', supported: true, contractNotional: 3_550_000, grouping: 'scanning',
    balance: { amount: 1_433_047, currency: 'USDT', at, stale: false, past: { at: at - 7 * 86_400_000, amount: 1_413_152 } },
    contracts: [{ contract: 'KORU_USDT', notional: 3_550_000, change24h: 2.1, liquidated24h: { long: 15_124, short: 4_089 }, depth1pct: null }],
  };
  const binance = { symbol: 'BINANCE_FUTURE_KORU_USDT', supported: true, contractNotional: 51_112_255, sharedBy: 281,
    balance: { amount: 315_631_776, currency: 'USDT', at, stale: false }, rating: { level: 'LOW', at } };
  flags.adlPools = symbols => symbols.map(s => s.startsWith('GATE') ? gate : binance);
  await page.reload();
  await section.getByText('143.3万 USDT').waitFor();
  await section.getByText(/正在核对同池合约/).waitFor();
  await section.getByText('281 个').waitFor();
  assert.equal(await section.getByText('容量 / 同池持仓').count(), 0);
  gate.grouping = 'ready';
  gate.group = { count: 54, notional: 119_000_000, unchecked: 0, checkedAt: at };
  gate.contracts.unshift({ contract: 'SOXL_USDT', notional: 88_180_000, change24h: -0.8, liquidated24h: null, depth1pct: { bid: 12_579_384, ask: 13_664_118, capped: true } });
  await page.reload();
  await section.getByText('同池持仓（54 个合约）').waitFor();
  await section.getByText('1.20%', { exact: true }).waitFor();
  await section.getByRole('cell', { name: 'SOXL' }).waitFor();
  for (const size of [viewport, mobile]) {
    await page.setViewportSize(size);
    await layout(page, 'adl-pools-' + size.width);
  }
  await page.route('**/api/crossex/adl-pools?*', route => route.abort());
  await page.reload();
  await section.getByText('读取失败，将自动重试').waitFor();
  await page.locator('.cx-adl').waitFor();
  assert.equal(orders.length, 2);
});
test('CrossEx 单腿后一键平衡未实现盈亏精准校准、原值对照与降级提示，1280 / 390', { timeout: 30000 }, async t => {
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const flags = { positionDetails: {}, openOrders: [] };
  const creds = { key: 'fixture-key', secret: 'fixture-secret' };
  const mockMarket = {
    read: async short => {
      const at = Date.now();
      return {
        gate: { ...quote('GATE', at), mark: '6.276' },
        short: { ...quote(short, at), mark: '6.276693' },
      };
    },
  };
  const mockClientFactory = () => ({
    async account() {
      return {
        at: Date.now(), uid: '31415', equity: '40826.18', available: '37559.5',
        initialMargin: '3266.68', maintenanceMargin: '1124.9', initialMarginRate: '12.498', maintenanceMarginRate: '36.293',
        leverage: { GATE: '25', BINANCE: '20', OKX: '5' },
        positions: { ...positions },
        positionDetails: flags.positionDetails,
        risks: {}, openOrders: flags.openOrders ?? [], openBlocked: null,
      };
    },
    async history() { return { orders: [], trades: [] }; },
    async place() { throw new Error('unused'); },
    async lookup() { return null; },
    async proveMissing() {},
    async setLeverage() {},
  });

  // 1) 在临时目录执行一次真实 setup 以获取与 credentials 匹配的合法 binding
  const seedDir = mkdtempSync(join(tmpdir(), 'crossex-browser-pnl-'));
  let payload;
  try {
    const setupSvc = openCrossEx({
      dir: seedDir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: mockMarket, clientFactory: mockClientFactory,
    });
    try {
      await setupSvc.command('setup', {
        requestId: 'seed-setup-pnl-cal',
        confirm: true,
        credentials: creds,
        bindingVersion: (await setupSvc.state('BINANCE')).bindingVersion,
      }, 'pnl-cal-setup');
    } finally { setupSvc.close(); }
    const db = new DatabaseSync(join(seedDir, 'crossex-koru.sqlite'));
    try {
      payload = JSON.parse(String(db.prepare('SELECT payload FROM ledger WHERE id=1').get().payload));
    } finally { db.close(); }
  } finally { rmSync(seedDir, { recursive: true, force: true }); }

  // 2) 构造 5684.9 股存量仓位发生单腿买 200 @ 6.286 + 只减卖 200 @ 6.274 + 配对新开 200 的账本与 executions
  const now = Date.now();
  const seedOrders = [
    { id: 'o1', venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.286', price: '6.286', reduceOnly: false, tif: 'POC', status: 'FILLED', terminal: true, at: now - 60_000, text: 'koru-m-ed6f2e0f-8b31-4aa7-b9d8-98e4e9acf4a1' },
    { id: 'o2', venue: 'GATE', side: 'SELL', qty: '200', filled: '200', average: '6.274', price: '6.27', reduceOnly: true, tif: 'FOK', status: 'FILLED', terminal: true, at: now - 50_000, text: 'koru-br-670fe153-2196-4dc6-a484-6dec3dad553b' },
    { id: 'o3', venue: 'GATE', side: 'BUY', qty: '200', filled: '200', average: '6.273', price: '6.273', reduceOnly: false, tif: 'POC', status: 'FILLED', terminal: true, at: now - 30_000, text: 'koru-m-ec2267fa-74a6-4c99-b10b-65742a409443' },
    { id: 'o4', venue: 'BINANCE', side: 'SELL', qty: '200', filled: '200', average: '6.272', price: '', reduceOnly: false, orderType: 'MARKET', tif: 'IOC', status: 'FILLED', terminal: true, at: now - 30_000, text: 'koru-i-ec2267fa-74a6-4c99-b10b-65742a409443-bec35ab76f49e4af' },
  ];
  payload.owned = { GATE: '5684.9', BINANCE: '-5684.9', OKX: '0' };
  payload.ownedBySymbol = { GATE_FUTURE_KORU_USDT: '5684.9', BINANCE_FUTURE_KORU_USDT: '-5684.9', OKX_FUTURE_KORU_USDT: '0' };
  payload.job = {
    id: 'job-pnl-cal', status: 'paused', message: '已暂停', done: '4684.9', startOwned: '1000', batches: 24,
    nextAt: now, createdAt: now - 300_000, validUntil: now + 86_400_000, updatedAt: now - 10_000, pending: null, lastOrders: [...seedOrders].reverse(),
    plan: { action: 'open', short: 'BINANCE', qty: '9000', slice: '200', intervalSec: 5, spreadBps: '0', slippageBps: '10', capital: '40000', gateLeverage: '25', shortLeverage: '20', feeBps: '2', dividend: '0', mode: 'maker' },
  };

  // 3) 启动真实页面服务并写入冷启账本与凭据
  const site2 = await serve(t, h => {
    saveCredentials(h.dir, creds);
    const db2 = new DatabaseSync(join(h.dir, 'crossex-koru.sqlite'));
    db2.exec(`
      CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (requestId TEXT PRIMARY KEY, operation TEXT, subject TEXT, hash TEXT, at INTEGER, receipt TEXT, rejection TEXT);
      CREATE TABLE IF NOT EXISTS executions (text TEXT PRIMARY KEY, jobId TEXT, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_executions_jobId ON executions(jobId);
    `);
    db2.prepare('INSERT INTO ledger VALUES(1,5,?)').run(JSON.stringify(payload));
    const ins2 = db2.prepare('INSERT INTO executions VALUES(?,?,?)');
    for (const ord of seedOrders) ins2.run(ord.text, 'job-pnl-cal', JSON.stringify(ord));
    db2.close();
    const bookCheck = openLedger(h.dir, () => {});
    assert.equal(bookCheck.recentExecutions(10).rows.length, 4);
    bookCheck.close();
    const svc2 = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: mockMarket, clientFactory: mockClientFactory,
    });
    t.after(() => svc2.close());
    return {
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(svc2, mockBooks()).http]),
      tradeRequests: { crossex: crossExTradeRequests(svc2) },
    };
  });

  positions.GATE = '5684.9';
  positions.BINANCE = '-5684.9';
  positions.OKX = '0';
  flags.positionDetails = {
    GATE: { qty: '5684.9', entryPrice: '6.66007822', markPrice: '6.276', notional: '35678.43', unrealizedPnl: '-2183.4463' },
    BINANCE: { qty: '-5684.9', entryPrice: '6.671653', markPrice: '6.276693', notional: '35682.37', unrealizedPnl: '2245.3077' },
  };

  const browser = await launchBrowser();
  t.after(async () => browser.close());
  const page = await openPage(t, browser, site2, viewport);
  page.setDefaultTimeout(6500);
  await page.goto(site2.origin + '/#/crossex');

  const posPanel = page.locator('.cx-positions-panel');
  // 校验顶部总浮盈卡片已展示精准负浮盈约 -15.777x USDT，并注明已剔除 1 笔单腿平衡偏移及交易所原值 +61.8614 USDT
  await posPanel.getByText('-15.77', { exact: false }).waitFor();
  await posPanel.getByText('已剔除 1 笔单腿平衡偏移（交易所原值 +61.8614 USDT）', { exact: false }).waitFor();
  // 校验 Gate 行展示校准后均价/浮盈与次级交易所原值
  const gateRow = posPanel.locator('table.cx-pos-table tbody tr').first();
  await gateRow.getByText('6.673735').waitFor();
  await gateRow.getByText('交易所 6.660078').waitFor();
  await gateRow.getByText('-2,261.08', { exact: false }).waitFor();
  await gateRow.getByText('交易所 -2,183.4463').waitFor();
  await layout(page, 'pnl-cal-1280');

  // 切 390 窄屏核验无横向溢出、无内联样式
  await page.setViewportSize(mobile);
  await layout(page, 'pnl-cal-390');

  // 制造实仓不符，验证 fail-closed 降级退回交易所原值 +61.8614 USDT 并展示警告原因
  positions.GATE = '5584.9';
  await posPanel.getByText('+61.8614 USDT').waitFor();
  await posPanel.getByText('实仓与本模块记录不一致，已按交易所原值展示', { exact: false }).first().waitFor();
});
