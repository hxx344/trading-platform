import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createClient } from '../src/crossex/client.ts';
import { accountWithKoruVeto, hasPrivateRead } from '../src/crossex/evidence.ts';
import { flat, openLedger, type Ledger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';

type Row = Record<string, unknown>;
const subject = 'balance-test';
const symbol = (venue: string) => venue + '_FUTURE_KORU_USDT';

// 仅替换 HTTP 和行情。凭据核验、挂单原始页、查单、预览代次及临发互斥均走真实路径。
async function fixture(t: TestContext, action: 'open' | 'close' = 'open', strategy: 'hedge' | 'reduce' = 'hedge',
  { clock, makerB }: { clock?: boolean; makerB?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'koru-reads-'));
  const at = Date.now();
  t.mock.timers.enable({ apis: clock ? ['Date', 'setTimeout'] : ['Date'], now: at });
  let seq = 0;
  const positions = flat(), sends: Row[] = [], orders = new Map<string, Row>();
  const hooks = {
    uid: '42', zero: false, quoteFailure: false, trades: [] as Row[],
    async beforeResponse() {},
    lookup() {},
    async open(): Promise<Row[]> { return []; },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.split('/crossex/')[1];
    const user_id = hooks.uid;
    if (path === 'accounts') return Response.json({
      user_id, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
      margin_balance: '10000', available_margin: '9000', initial_margin: '1000', maintenance_margin: '500',
      initial_margin_rate: '10', maintenance_margin_rate: '20',
    });
    if (path === 'positions/leverage') return Response.json({
      [symbol('GATE')]: '10', [symbol('BINANCE')]: '10', [symbol('OKX')]: '10',
    });
    if (path === 'positions') return Response.json(Object.entries(positions).flatMap(([venue, qty]) => qty === '0' ? [] : [{
      user_id, symbol: symbol(venue), position_side: 'NONE', margin_mode: 'CROSS', leverage: '10', position_qty: qty,
      position_id: venue === 'GATE' ? '101' : '102', create_time: String(at), update_time: String(Date.now()),
    }]));
    if (path === 'open_orders') return Response.json(await hooks.open());
    if (path === 'history_orders') return Response.json([]);
    if (path === 'history_trades') return Response.json(hooks.trades);
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sends.push(body);
      await hooks.beforeResponse();
      if (sends.length === 1 && !hooks.zero) return Response.json({ label: 'TRADE_ORDER_FOK_FAILED' }, { status: 400 });
      const order_id = String(20 + sends.length), zero = sends.length === 1;
      if (!zero) {
        const venue = body.symbol === symbol('GATE') ? 'GATE' : 'BINANCE';
        positions[venue] = String(Number(positions[venue]) + (body.side === 'BUY' ? 2 : -2));
      }
      orders.set(order_id, { ...body, user_id, order_id, update_time: String(Date.now()),
        ...(zero ? { state: 'REJECT', executed_qty: '0', executed_avg_price: '', reason: 'TRADE_ORDER_FOK_FAILED' }
          : { state: 'FILLED', executed_qty: body.qty, executed_avg_price: body.price }) });
      return Response.json({ order_id, text: body.text });
    }
    if (path.startsWith('orders/')) {
      hooks.lookup();
      return Response.json(orders.get(path.slice(7)));
    }
    throw Error(path);
  };
  const quote = (venue: 'GATE' | 'BINANCE'): Quote => ({
    venue, at: Date.now(), bid: '10', ask: '10.01', bids: [['10', '100']], asks: [['10.01', '100']],
    mark: '10', markAt: Date.now(), capacity: null, capacityAt: Date.now(), capacityError: null, error: null,
    funding: '0', nextFunding: at + 90000, ruleAt: Date.now(),
    rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
  });
  const options: ServiceOptions = {
    dir, now: Date.now, assertWriter() {}, holdLocks: async () => ({ release() {} }),
    async pause(ms) { t.mock.timers.tick(ms); },
    market: { async read() {
      if (hooks.quoteFailure) throw Error('行情中断');
      return { gate: quote('GATE'), short: quote('BINANCE') };
    } },
    clientFactory: (key, _, guard, uid, ws, tracked) => createClient(key, fetcher, guard, uid, ws, tracked),
  };
  let service = openCrossEx(options);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const state = () => service.readonlyState();
  const connect = () => service.command('setup', { confirm: true, requestId: 'connect-' + ++seq,
    bindingVersion: state().bindingVersion, credentials: { key: 'fictional-key-' + seq, secret: 'fictional-secret' } }, subject);
  function restart(change?: (draft: Ledger) => void) {
    service.close();
    if (change) {
      const book = openLedger(dir, () => {});
      try { book.update(change); } finally { book.close(); }
    }
    service = openCrossEx(options);
  }
  await connect();
  const gateExcess = (action === 'open') !== Boolean(makerB);
  Object.assign(positions, gateExcess ? { GATE: '5', BINANCE: '-3' } : { GATE: '3', BINANCE: '-5' });
  restart(s => {
    s.activePair = legacyKoruPair('BINANCE');
    s.owned = { ...positions };
    s.inBatch = true;
    s.job = {
      id: 'residual', status: 'review', done: '3', startOwned: '0', batches: 1, pending: null, nextAt: null,
      message: '核对残腿', createdAt: at, updatedAt: at, validUntil: at + 86_400_000, lastOrders: [],
      plan: { action, short: 'BINANCE', qty: '5', slice: '5', intervalSec: 15, spreadBps: '-50',
        ...(makerB && { mode: 'maker' as const, makerLeg: 'B' as const, pair: legacyKoruPair('BINANCE') }),
        slippageBps: '10', capital: '10000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0' },
    };
  });
  const preview = () => service.balancePreview({ strategy, slippageBps: '10' }, subject);
  async function send() {
    const { previewId } = await preview();
    return service.command('balance', { requestId: 'balance-' + ++seq, confirm: true, previewId }, subject);
  }
  async function refuse() {
    await assert.rejects(send(), /FOK|未成交/);
    assert.equal(sends.length, 1);
    assert.equal(sends[0].qty, '2');
    assert.equal(state().job?.pending, null);
  }
  const filled = (uid = '42') => ({ ...sends[0], user_id: uid, order_id: '21', state: 'FILLED',
    executed_qty: '2', executed_avg_price: sends[0].price, update_time: String(Date.now()) });
  function held() {
    assert.equal(sends.length, 1);
    assert.equal(state().job?.pending?.text, sends[0].text);
    assert.equal(state().job?.status, 'review');
    assert.equal(state().job?.done, '3');
    assert.deepEqual(state().owned, positions);
  }
  async function late() {
    const { symbol, text, side, price } = sends[0];
    hooks.trades = [{ user_id: '42', symbol, text, side, order_id: '21', transaction_id: '333',
      qty: '2', price, create_time: String(Date.now()) }];
    await service.state('BINANCE', subject, { history: true });
    hooks.trades = [];
  }
  async function handoff() {
    Object.assign(positions, flat());
    t.mock.timers.tick(11000);
    await service.command('control', { requestId: 'handoff-' + ++seq, confirm: true, jobId: 'residual', action: 'handoff' }, subject);
    assert.equal(state().job?.status, 'stopped');
    assert.deepEqual(state().owned, flat());
  }
  return { hooks, state, sends, restart, connect, preview, send, refuse, filled, held, late, handoff };
}

async function earlyPreview(f: Awaited<ReturnType<typeof fixture>>, timeout = false) {
  let begin!: () => void, release!: (rows: Row[]) => void;
  const entered = new Promise<void>(resolve => { begin = resolve; });
  const waiting = new Promise<Row[]>(resolve => { release = resolve; });
  f.hooks.open = async () => {
    f.hooks.open = async () => [];
    begin();
    return waiting;
  };
  const stale = assert.rejects(f.preview(), timeout ? /读取超时/ : /挂单与终态矛盾|变更|变化|失效|账户|用户|当前操作/);
  await entered;
  return async (rows: Row[]) => { release(rows); await stale; };
}

test('CX-VETO-PREVIEW-EARLY 首次拒单前启动的旧预览在返回前后都能阻止重复补空', async t => {
  for (const mode of ['在途', '拒后返回', '拒前返回', '空页', '异户']) await t.test(mode, async t => {
    const f = await fixture(t);
    const release = await earlyPreview(f);
    if (mode === '拒前返回') {
      f.hooks.beforeResponse = () => release([f.filled()]);
      await f.send();
    } else {
      await f.refuse();
      if (mode === '在途') {
        try {
          await assert.rejects(f.send(), /未发出|停止补发/);
          assert.equal(f.sends.length, 1);
        } finally { await release([f.filled()]); }
      } else await release(mode === '空页' ? [] : [f.filled(mode === '异户' ? '99' : '42')]);
    }
    if (mode === '空页' || mode === '异户') {
      await f.send();
      assert.equal(f.sends.length, 2);
      assert.equal(f.state().job?.status, 'completed');
      return;
    }
    await assert.rejects(f.send(), /待核|未决/);
    f.held();
    f.restart();
    f.held();
  });
});

test('CX-VETO-PREVIEW-EARLY 同户无客户号的候选成交在同步拒绝前后返回均保留原号待核', async t => {
  for (const makerB of [false, true]) for (const before of [false, true]) {
    await t.test((makerB ? 'B' : 'A') + (before ? ' 拒前' : ' 拒后'), async t => {
      const f = await fixture(t, 'open', 'hedge', { makerB });
      const release = await earlyPreview(f);
      const report = () => release([{ ...f.filled(), text: '' }]);
      if (before) {
        f.hooks.beforeResponse = report;
        await f.send();
      } else {
        await f.refuse();
        await report();
      }
      const error = await f.send().then(() => null, (e: Error) => e.message);
      assert.equal(f.sends.length, 1);
      assert.match(error ?? '', /待核|未决/);
      f.held();
      f.restart(s => {
        assert.equal(s.pendingId, null);
        assert.equal(s.pendingFill, '0');
        assert.equal(s.pendingConflict, true);
      });
      f.held();
      await assert.rejects(f.send(), /待核|未决/);
      assert.equal(f.sends.length, 1);
    });
  }
});

test('KORU 旧预览拒后返回异户、异合约、过早或不同客户号的委托时正常补齐', async t => {
  for (const kind of ['异户', '异合约', '过早', '其他客户号', '不同方向', '不同数量', '不同限价']) await t.test(kind, async t => {
    const f = await fixture(t);
    const release = await earlyPreview(f);
    await f.refuse();
    const row: Row = { ...f.filled(), text: '' };
    if (kind === '异户') row.user_id = '99';
    if (kind === '异合约') row.symbol = symbol('GATE');
    if (kind === '过早') row.update_time = String(Date.now() - 600_000);
    if (kind === '其他客户号') row.client_order_id = 'other';
    if (kind === '不同方向') row.side = 'BUY';
    if (kind === '不同数量') row.qty = row.executed_qty = '1';
    if (kind === '不同限价') row.price = '9.5';
    await release([row]);
    await f.send();
    assert.equal(f.sends.length, 2);
    assert.equal(f.state().job?.status, 'completed');
  });
});

test('CX-VETO-PREVIEW-EARLY 挂单腿为 B 的任务走旧式一键平衡时保留早期预览反证', async t => {
  const f = await fixture(t, 'open', 'hedge', { makerB: true });
  const release = await earlyPreview(f);
  await f.refuse();
  assert.match(String(f.sends[0].text), /^koru-bh-/);
  assert.equal(f.sends[0].side, 'BUY');
  await release([f.filled()]);
  await assert.rejects(f.send(), /待核|未决/);
  f.held();
});

test('CX-VETO-LEGACY-MANUAL 挂单腿为 B 的旧库手动补齐核零后缺少索引须停止补发', async t => {
  for (const kind of ['缺索引', '完整索引', '上一批']) await t.test(kind, async t => {
    const f = await fixture(t, 'open', 'hedge', { makerB: true });
    f.hooks.zero = true;
    await f.send();
    assert.equal(f.state().job?.lastOrders[0].filled, '0');
    assert.match(String(f.sends[0].text), /^koru-bh-/);
    f.restart(s => {
      if (kind !== '完整索引') delete s.koruRefusals;
      if (kind === '上一批') s.job!.lastOrders.unshift({
        venue: 'BINANCE', side: 'SELL', qty: '5', filled: '5', price: '10', average: '10', reduceOnly: false,
        text: 'cx-m-00000000-0000-4000-8000-000000000001', tif: 'POC', id: '23', at: Date.now(),
        status: 'FILLED', terminal: true,
      });
    });
    if (kind !== '缺索引') {
      await f.send();
      assert.equal(f.sends.length, 2);
      assert.equal(f.state().job?.pending, null);
      assert.deepEqual(f.state().owned, { GATE: '5', BINANCE: '-5', OKX: '0' });
      assert.match(f.state().job!.message, /已一键平衡并核实/);
      return;
    }
    await f.late();
    const error = await f.send().then(() => null, (e: Error) => e.message);
    assert.equal(f.sends.length, 1);
    assert.match(error ?? '', /缺失|未发出|停止补发/);
    assert.equal(f.state().job?.done, '3');
    await f.handoff();
  });
});

test('KORU 预览先于首次回号，查单核零须等待该次读取而同步拒绝不用等待', async t => {
  const f = await fixture(t);
  const release = await earlyPreview(f);
  f.hooks.zero = true;
  let entered!: () => void;
  const lookup = new Promise<void>(resolve => { entered = resolve; });
  f.hooks.lookup = entered;
  const sent = f.send();
  await lookup;
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(f.state().job?.pending?.text, f.sends[0].text);
    assert.equal(f.state().job?.lastOrders.length, 0);
  } finally { await release([f.filled()]); await sent; }
  f.held();
  assert.equal(f.state().job?.lastOrders.length, 0);
});

test('KORU 旧预览超过六秒仍未返回，核零有界退出并保留原号', async t => {
  const f = await fixture(t, 'open', 'hedge', { clock: true });
  const release = await earlyPreview(f, true);
  f.hooks.zero = true;
  let entered!: () => void;
  const lookup = new Promise<void>(resolve => { entered = resolve; });
  f.hooks.lookup = entered;
  const sent = f.send();
  await lookup;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(6001);
  await sent;
  f.held();
  assert.equal(f.state().job?.lastOrders.length, 0);
  await release([]);
  f.held();
});

test('KORU 旧账户读只等待同任务，换任务后返回的同名记录不得否决新任务', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'koru-read-task-'));
  const book = openLedger(dir, () => {});
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const at = Date.now();
  book.update(s => {
    s.binding = { uid: '42', fingerprint: 'fixture' };
    s.inBatch = true;
    s.job = {
      id: 'prior', status: 'review', done: '0', batches: 0, pending: null, nextAt: null, lastOrders: [],
      message: '', createdAt: at, updatedAt: at, validUntil: at + 86_400_000,
      plan: { action: 'open', short: 'BINANCE', qty: '5', slice: '5', intervalSec: 15, spreadBps: '-50',
        slippageBps: '10', capital: '10000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0' },
    };
  });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const api = createClient({ key: 'fictional-key', secret: 'fictional-secret' }, async () => assert.fail());
  api.account = async watch => {
    await wait;
    if (watch && 'capture' in watch) watch.capture([{ user_id: '42', text: 'koru-bh-t', state: 'FILLED' }], false);
    throw Error('结束读取');
  };
  const stale = assert.rejects(accountWithKoruVeto(book, api), /结束读取/);
  assert.equal(book.accountReads.size, 1);
  book.update(s => { s.job!.id = 'current'; });
  book.update(s => { s.koruRefusals = [{ at, intent: { text: 'koru-bh-t', venue: 'BINANCE',
    side: 'SELL', qty: '2', price: '10', reduceOnly: false, tif: 'FOK' } }]; });
  assert.equal(hasPrivateRead(book), false);
  release();
  await stale;
  assert.equal(book.accountReads.size, 0);
  assert.equal(book.state.job?.pending, null);
  assert.equal(book.state.koruRefusals?.[0].disputed, undefined);
});

test('CX-VETO-PENDING 被替换的预览或提前失败的行情仍须等账户反证返回才允许补发', async t => {
  for (const mode of ['迟到成交', '行情中断', '空页', '请求失败']) await t.test(mode, async t => {
    const f = await fixture(t);
    await f.refuse();
    let release!: () => void, begin!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const hit = mode === '迟到成交' || mode === '行情中断';
    f.hooks.open = async () => {
      f.hooks.open = async () => [];
      begin();
      await waiting;
      if (mode === '请求失败') throw Error('断线');
      return hit ? [f.filled()] : [];
    };
    f.hooks.quoteFailure = mode === '行情中断';
    const stale = assert.rejects(f.preview(), /行情中断|挂单与终态矛盾|变更|失效|读取|网络|请求/);
    await started;
    if (f.hooks.quoteFailure) await stale;
    f.hooks.quoteFailure = false;
    try {
      await assert.rejects(f.send(), /未发出|停止补发/);
      assert.equal(f.sends.length, 1);
    } finally { release(); await stale; }
    await new Promise(resolve => setImmediate(resolve));
    if (hit) {
      f.held();
      f.restart();
      f.held();
    } else {
      await f.send();
      assert.equal(f.sends.length, 2);
      assert.equal(f.state().job?.status, 'completed');
    }
  });
});

test('CX-VETO-CREDENTIAL 同户换凭据核验失败也须保留原号成交，异户和空页可正常重试', async t => {
  for (const mode of ['同户', '异户', '异户回传旧 UID', '空页']) await t.test(mode, async t => {
    const f = await fixture(t);
    await f.refuse();
    const version = f.state().bindingVersion;
    if (mode !== '空页') {
      f.hooks.uid = mode === '同户' ? '42' : '99';
      f.hooks.open = async () => [f.filled(mode === '异户回传旧 UID' ? '42' : f.hooks.uid)];
      await assert.rejects(f.connect(), mode === '同户' ? /挂单与终态矛盾/ : /账户发生变化/);
      assert.equal(f.state().bindingVersion, version);
      f.hooks.uid = '42';
      f.hooks.open = async () => [];
    }
    await f.connect();
    assert.notEqual(f.state().bindingVersion, version);
    f.restart();
    if (mode === '同户') {
      await assert.rejects(f.send(), /未决|待核/);
      f.held();
    } else {
      await f.send();
      assert.equal(f.sends.length, 2);
      assert.equal(f.state().job?.status, 'completed');
    }
  });
});

test('KORU 只减核验等待所有旧预览释放，空读后不误拦减险', async t => {
  const f = await fixture(t, 'open', 'reduce');
  await f.refuse();
  async function delayPreview() {
    let begin!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    f.hooks.open = async () => {
      f.hooks.open = async () => [];
      begin();
      await waiting;
      return [];
    };
    const stale = assert.rejects(f.preview(), /变更|失效/);
    await started;
    return async () => { release(); await stale; };
  }
  const first = await delayPreview(), second = await delayPreview();
  await first();
  try {
    await assert.rejects(f.send(), /未发出|停止补发/);
    assert.equal(f.sends.length, 1);
  } finally { await second(); }
  await f.send();
  assert.equal(f.sends.length, 2);
  assert.equal(f.sends[1].reduce_only, 'true');
  assert.deepEqual(f.state().owned, { GATE: '3', BINANCE: '-3', OKX: '0' });
});

test('KORU 旧平仓仅余核零索引时停发，新版保留完整索引时仍核对准确原号', async t => {
  for (const legacy of [true, false]) await t.test(legacy ? '仅旧平仓索引' : '完整索引', async t => {
    const f = await fixture(t, 'close', 'reduce');
    f.hooks.zero = true;
    await f.send();
    f.restart(s => {
      if (legacy) {
        const { intent, at, id } = s.koruRefusals![0];
        s.closeZeros = [{ intent, at, id }];
        s.job!.lastOrders = [];
        delete s.koruRefusals;
      }
    });
    await f.late();
    await assert.rejects(f.send(), legacy ? /缺失/ : /未决|待核/);
    assert.equal(f.sends.length, 1);
    if (legacy) await f.handoff();
    else f.held();
  });
});

test('CX-VETO-LEGACY-MANUAL 旧库手动补齐或只减核零后丢失索引须停止补发并允许全平交接', async t => {
  for (const [action, strategy] of [['open', 'hedge'], ['close', 'hedge'], ['close', 'reduce']] as const) {
    await t.test(action + strategy, async t => {
      const f = await fixture(t, action, strategy);
      f.hooks.zero = true;
      await f.send();
      assert.equal(f.state().job?.lastOrders[0].filled, '0');
      f.restart(s => {
        assert.equal(s.koruRefusals?.length, 1);
        assert.equal(s.job?.autoResume, undefined);
        assert.equal(s.job?.pendingHedge, undefined);
        delete s.koruRefusals;
      });
      await f.late();
      await assert.rejects(f.send(), /缺失|未发出|停止补发/);
      assert.equal(f.sends.length, 1);
      assert.equal(f.state().job?.done, '3');
      f.restart();
      assert.match(f.state().job!.message, /缺失/);
      await f.handoff();
    });
  }
});
