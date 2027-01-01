import assert from 'node:assert/strict';
import { adlPositions, createClient, OrderRejected, ReadFailure } from '../../src/crossex/client.ts';
import { crossExModule, crossExTradeRequests } from '../../src/crossex/module.ts';
import { intentSymbol, legacyKoruSymbol, ownedSymbolMap } from '../../src/crossex/pair.ts';
import { priceStepMs } from '../../src/crossex/price-window.ts';
import { openCrossEx } from '../../src/crossex/service.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { koruPositionHistory, withPositionEvidence } from '../../test/crossex-positions-fixture.ts';
import { launchBrowser, openPage, serve, viewport } from './fixture.mjs';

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

async function waitForWorkbenchWidth(page) {
  // 等工作台的容器断点切换完成后，再核对文档和内部滚动区域的宽度。
  if (await page.locator('.cx-workbench').count()) {
    await page.waitForFunction(() => {
      const root = document.querySelector('.cx-workbench');
      return !root || (root.dataset.compact === 'true') === (root.clientWidth < 960);
    });
  }
}
async function layout(page, label) {
  await waitForWorkbenchWidth(page);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, label);
  assert.equal(await page.locator('.cx-desk [style]').count(), 0);
  if (process.env.TP_CROSSEX_SCREENSHOTS) {
    await page.screenshot({ path: 'output/playwright/crossex-' + label + '.png', fullPage: true, caret: 'initial' });
  }
}

// 已核零的原号再次出现在历史中时，让真实客户端读取原始终态，避免用展示字段推断撤单。
function readOrderHistory(orders, watch) {
  const common = o => ({ user_id: '31415', symbol: intentSymbol(o), exchange_type: o.venue, side: o.side,
    text: o.text, order_id: o.id, position_side: 'NONE', business_type: 'FUTURE', attribute: 'COMMON' });
  const api = createClient({ key: 'fixture', secret: 'fixture' }, async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/history_orders')) return Response.json(orders.map(o => ({
      ...common(o), type: o.orderType ?? 'LIMIT', time_in_force: o.tif, reduce_only: String(o.reduceOnly),
      state: o.status, price: o.price, qty: o.qty, executed_qty: o.filled, executed_avg_price: o.average,
      update_time: String(o.at),
    })));
    assert.ok(path.endsWith('/history_trades'));
    return Response.json(orders.filter(o => o.filled !== '0').map(o => ({
      ...common(o), transaction_id: o.id, qty: o.filled, price: o.average, create_time: String(o.at),
    })));
  }, undefined, '31415', undefined, () => orders.map(intentSymbol));
  return api.history(watch);
}

async function tradingSite(t, leverage = { GATE: '25', BINANCE: '20', OKX: '12' }, security) {
  const books = mockBooks();
  const positions = { GATE: '0', BINANCE: '0', OKX: '0' };
  const koru = koruPositionHistory();
  const orders = [], changes = [];
  const flags = { stale: false, skipHedge: false, accountOffline: false, available: '100000', initialMargin: '0', historyReads: 0 };
  flags.reopenKoru = venue => {
    assert.ok(koru.rows[venue], '换仓前应有已成交持仓');
    const at = Date.now();
    koru.fill(venue, positions[venue], '0', at);
    koru.fill(venue, '0', positions[venue], at);
  };
  flags.gateAdl = (id, filled) => {
    // 外部 ADL 成交同时改变账户与事件历史，沿用原仓身份，两个读口共享成交时刻。
    const at = Date.now(), before = positions.GATE;
    assert.ok(koru.rows.GATE && Number(before) >= Number(filled) && Number(filled) > 0);
    positions.GATE = String(Number(before) - Number(filled));
    koru.fill('GATE', before, positions.GATE, at);
    (flags.adlEvents ??= []).push({ id, created: at, at, symbol: legacyKoruSymbol('GATE'), side: 'SELL', filled });
  };
  let service;
  const site = await serve(t, h => {
    service = openCrossEx({
      dir: h.dir, assertWriter() {}, holdLocks: async () => ({ release() {} }),
      market: { isBookCurrent: q => flags.isBookCurrent?.(q) ?? true, read: async (short, fresh) => {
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
        ...(flags.loadFees && { accountFees: flags.loadFees }),
        async adlRank(symbol) {
          if (flags.adlRankError && symbol.startsWith('BINANCE')) throw new ReadFailure(flags.adlRankError);
          if (flags.adlRankError) return null;
          return { symbol, highest: symbol.startsWith('GATE'), exchange: '1', internal: '5' };
        },
        async adlOrders() { return flags.adlEvents ?? []; },
        async adlDetail(id) { return (flags.adlEvents ?? []).find(e => e.id === id) ?? null; },
        async adlAccount(opts) {
          if (flags.beforeAdlAccount) await flags.beforeAdlAccount();
          const account = await this.account();
          if (flags.adlPositions) return { account, positions: flags.adlPositions };
          account.positionsBySymbol ??= ownedSymbolMap(account.positions);
          const rows = adlPositions(account, account.uid, Object.keys(account.positionsBySymbol), opts?.allowStaleOpen);
          return { account, positions: rows };
        },
        async account() {
          if (flags.readAccount) return flags.readAccount();
          if (flags.accountOffline) throw new Error('offline');
          const syms = trackedSymbols ? [...trackedSymbols()] : [];
          const leverageBySymbol = Object.fromEntries(syms.map(s => [s, s.includes('GATE') ? leverage.GATE : s.includes('OKX') ? leverage.OKX : leverage.BINANCE]));
          const account = { at: Date.now(), uid: '31415', available: flags.available, initialMargin: flags.initialMargin,
            maintenanceMargin: flags.maintenanceMargin ?? '0', initialMarginRate: flags.initialMarginRate ?? '0',
            maintenanceMarginRate: flags.maintenanceMarginRate ?? '0', equity: flags.equity ?? '100000',
            assetPrices: flags.assetPrices, positionVersion: flags.positionVersion, positionDetails: flags.positionDetails, positionsBySymbol: flags.positionsBySymbol,
            leverage: { ...leverage }, leverageBySymbol, positions: { ...positions }, risks: {}, openOrders: flags.openOrders ?? [], openBlocked: flags.openBlocked ?? null };
          // 显式版本和分腿异常由用例控制。正常 KORU 只从实际成交恢复仓号和时间。
          if (Object.hasOwn(flags, 'positionVersion') ||
              (Object.hasOwn(flags, 'positionIdentities') && !flags.positionIdentities)) return account;
          if (flags.positionIdentities && (account.positionsBySymbol || Object.keys(flags.positionIdentities).length)) {
            if (account.positionsBySymbol) account.positionsBySymbol = { ...account.positionsBySymbol };
            return withPositionEvidence(account, flags.positionIdentities);
          }
          if (account.positionsBySymbol || !(orders.length || flags.adlSymbols || flags.positionIdentities)) return account;
          if (flags.adlSymbols) account.positionsBySymbol = ownedSymbolMap(account.positions);
          return koru.read(account);
        },
        async history(watch) {
          flags.historyReads++;
          if (flags.rawHistory || flags.skipHedge) return readOrderHistory(orders, watch);
          return { orders, trades: orders.filter(o => o.filled !== '0').map(o => ({ ...o, qty: o.filled, price: o.average ?? o.price })) };
        },
        ...(flags.historyPage ? { historyPage: flags.historyPage } : {}),
        async setLeverage(venue, next) {
          guard();
          if (flags.beforeChange) await flags.beforeChange();
          changes.push([venue, next]);
          leverage[venue] = next;
          flags.afterChange?.();
        },
        async place(intent) {
          guard();
          if (flags.rejectHedge && intent.venue !== 'GATE') throw new OrderRejected('交易所拒绝');
          const id = String(orders.length + 1);
          if (flags.rejectionReason) {
            orders.push({ ...intent, id, filled: '0', average: null, at: Date.now(),
              status: 'REJECT', rejectionReason: flags.rejectionReason, terminal: true });
            return id;
          }
          const filled = flags.skipHedge && intent.venue !== 'GATE' ? '0' :
            intent.tif === 'IOC' && flags.iocFill ? flags.iocFill : intent.qty;
          const execPrice = intent.price || (intent.side === 'SELL' ? '10.01' : '10.02');
          const delta = Number(filled) * (intent.side === 'BUY' ? 1 : -1);
          const at = Date.now();
          if (flags.positionsBySymbol && intent.symbol && Object.hasOwn(flags.positionsBySymbol, intent.symbol)) {
            flags.positionsBySymbol[intent.symbol] = String(Number(flags.positionsBySymbol[intent.symbol]) + delta);
          } else {
            const before = positions[intent.venue];
            positions[intent.venue] = String(Number(before) + delta);
            if (intentSymbol(intent) === legacyKoruSymbol(intent.venue)) koru.fill(intent.venue, before, positions[intent.venue], at);
          }
          orders.push({ ...intent, id, filled, average: filled === '0' ? null : execPrice, at,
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
      security,
      shell: () => ({ modules: { crossExKoru: true }, monitor: null }),
      moduleHttp: registerModuleHttp([crossExModule(service, books, {
        async read(symbols) { return { at: Date.now(), pools: flags.adlPools?.(symbols) ?? [] }; },
        stop() {},
      }, {
        async read(pair, minutes, signal) {
          if (flags.priceHistory) return flags.priceHistory(pair, minutes, signal);
          const at = Date.now(), intervalMs = priceStepMs(minutes);
          const to = Math.floor(at / intervalMs) * intervalMs, from = to - minutes * 60_000;
          const leg = (symbol, side) => ({
            symbol, points: Array.from({ length: (to - from) / intervalMs }, (_, i) => {
              const time = from + (i + 1) * intervalMs, t = time / 60_000;
              const base = symbol.includes('_MAGMA_') ? 3.37 : 10;
              const price = base * (1 + 0.003 * Math.sin(t / 7) + 0.002 * Math.sin(t / 3) + 0.0009 * Math.cos(t * 4));
              return { time, close: Number((price * (1 + side * (0.0015 + 0.0007 * Math.sin(t / 4) + 0.00026 * Math.cos(t * 2)))).toFixed(5)) };
            }),
          });
          return { minutes, at, intervalMs, from, to, a: leg(pair.legA.symbol, 0), b: leg(pair.legB.symbol, 1) };
        },
      }).http]),
      tradeRequests: { crossex: crossExTradeRequests(service) },
    };
  });
  return { site, service, positions, orders, changes, flags, books };
}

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
  assert.equal(orders.length, 2, service.readonlyState().job?.message);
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

export { quote, mockBooks, layout, tradingSite, adlSite };


// 只走实际可见的工作台入口，兼容桌面的右侧工具栏和手机底栏。
export async function cxView(page, name) {
  await waitForWorkbenchWidth(page);
  const workbench = page.locator('.cx-workbench');
  if (name === '总览' && await workbench.getAttribute('data-compact') === 'false') return;
  await workbench.getByRole('navigation', { name: /所选组合|工作台快捷入口/ })
    .getByRole('button', { name, exact: true }).click();
}
export async function cxDepth(page, readOnly = false) {
  await cxView(page, readOnly ? '盘口' : '委托');
  const depth = page.locator('.cxw-depth');
  await depth.waitFor();
  if (await depth.getAttribute('open') == null) await depth.locator(':scope > summary').click();
}
export async function cxTask(page) {
  await cxView(page, '任务');
  const task = page.locator('.cxw-task-details');
  await task.waitFor();
  if (await task.getAttribute('open') == null) await task.locator(':scope > summary').click();
}
export async function cxCompare(page) {
  await waitForWorkbenchWidth(page);
  const board = page.locator('.cx-workbench');
  if (await board.locator('.cx-portfolio').isVisible()) return;
  if (await board.getAttribute('data-compact') === 'true' && !await board.locator('.cxw-list').isVisible()) {
    await board.getByRole('button', { name: '切换组合', exact: true }).click();
  }
  await board.getByRole('button', { name: '组合对比', exact: true }).click();
  await board.locator('.cx-portfolio').waitFor();
}
export async function cxPick(page) {
  await waitForWorkbenchWidth(page);
  const board = page.locator('.cx-workbench');
  if (await board.getAttribute('data-compact') === 'true') await board.getByRole('button', { name: '切换组合', exact: true }).click();
  await board.getByRole('button', { name: '新建组合', exact: true }).first().click();
}
export async function cxDismiss(page) {
  await page.locator('.cxw-drawer').getByRole('button', { name: '关闭面板', exact: true }).click();
}
export async function cxRecord(page, label) {
  await cxView(page, '总览');
  await page.getByRole('navigation', { name: '持仓与账单' }).getByRole('button', { name: label }).click();
}

export async function cxDefaultPair(page) {
  await cxPick(page);
  await page.locator('.cx-preset-row').getByRole('button', { name: /^Gate KORU 多 \+ BN KORU 空/ }).click();
  await page.locator('.cxw-title').getByText('Binance', { exact: true }).waitFor();
}

export async function desk(t, leverage) {
  // 清理钩子按注册顺序运行。先等待在途的轮询路由读完响应，再关闭替身服务和浏览器。
  let page;
  t.after(async () => {
    if (!page || page.isClosed()) return;
    await page.unrouteAll({ behavior: 'wait' });
    await page.close();
  });
  const { site, service, orders, changes, flags, books } = await tradingSite(t, leverage);
  await service.command('setup', {
    confirm: true, requestId: 'portfolio-setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
    credentials: { key: 'fixture-key', secret: 'fixture-secret' },
  }, 'fixture');
  const browser = await launchBrowser();
  t.after(async () => browser.close());
  page = await openPage(t, browser, site, viewport);
  const panel = page.getByRole('region', { name: '组合对比' });
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = name => page.locator('dialog.tp-dialog[open]').getByRole('button', { name, exact: true }).click();
  return { site, service, orders, changes, flags, books, page, panel, button, confirm, open: () => page.goto(site.origin + '/#/crossex'),
    openWorkbench: () => page.goto(site.origin + '/#/crossex') };
}

export async function expectVenues(page, long, short) {
  const legs = page.locator('.cxw-title .cxw-venues > span');
  await legs.nth(0).filter({ hasText: long }).getByText('多', { exact: true }).waitFor();
  await legs.nth(1).filter({ hasText: short }).getByText('空', { exact: true }).waitFor();
}
