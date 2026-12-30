import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ContractError } from '../src/contracts.ts';
import { collectEvidence, evidenceRows, OrderEvidence, OrderRejected, POST_ONLY_REJECTION, ReadFailure, TerminalOpenOrdersError } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { digest, flat } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, type Operation, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, Order, Plan, Trade, Venue } from '../src/crossex/types.ts';
import { koruPositionHistory, mockCrossExClock } from './crossex-positions-fixture.ts';

const plan: Plan = {
  mode: 'rpi', action: 'open', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 3,
  spreadBps: '1', slippageBps: '5', capital: '100000', gateLeverage: '10', shortLeverage: '10', feeBps: '5', dividend: '0',
};
async function fixture(t: TestContext, extra: Partial<ServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-rpi-'));
  const a: Account = {
    uid: '42', at: 0, available: '100000', equity: '100000', initialMargin: '0', positions: flat(), openOrders: [], risks: {},
    leverage: { GATE: '10', BINANCE: '10', OKX: '10' }, openBlocked: null,
  };
  const orders: Order[] = [], canceled: string[] = [];
  const positions = koruPositionHistory();
  const flags = {
    now: Date.now(), locked: false, writer: true, connected: false, failWs: false, refuse: false, postLost: false,
    ioc: '', iocUnknown: false, ackOnly: false, noDetail: false, bid: '10.01', gateBid: '9.99', stale: false,
    notify: (_data: unknown, _trade: boolean) => {}, lost: () => {},
    placing: (_o: Order) => {}, onCancel: () => {}, onAccount: (): void | Promise<void> => {}, onSleep: async () => {},
    beforeAck: null as ((o: Order) => Promise<void>) | null,
    beforeCancelAck: null as (() => Promise<void>) | null, cancelConflict: false, balanceCapacity: null as boolean | null,
    page: null as { orders: Order[]; trades: Trade[] } | null,
    report: (o: Order) => o,
    lockHeld: false, beforeLookup: async () => {}, misses: 0, supportRpi: true,
    beforeMaker: () => {}, shortCapacity: null as string | null,
    onSubscribe: () => {},
    onRead: async () => {}, onHistory: async () => {}, onShort: async (q: Quote) => q,
    onOpenOrders: null as ((active: Order[]) => Order[]) | null,
    onPause: null as ((ms: number) => void | Promise<void>) | null,
  };
  mockCrossExClock(t, () => flags.now);
  const quote = (venue: Venue): Quote => {
    const bid = venue === 'GATE' ? flags.gateBid : flags.bid, ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at: flags.now - (flags.stale ? 8000 : 0), bid, ask, bids: [[bid, '10000']], asks: [[ask, '10000']],
      mark: '10', markAt: flags.now, capacity: venue === 'GATE' ? null : flags.shortCapacity, capacityAt: flags.now, capacityError: null,
      funding: '0', nextFunding: flags.now + 90000, ruleAt: flags.now, error: null,
      rule: { supportRpi: flags.supportRpi, min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  };
  const maker = () => orders.filter(o => o.venue === 'GATE').at(-1)!;
  function fill(o: Order, qty: string, terminal = qty === o.qty) {
    const delta = new D(qty).minus(o.filled);
    const ov = o.venue as 'GATE' | 'BINANCE' | 'OKX';
    const before = a.positions[ov];
    a.positions[ov] = new D(before).plus(o.side === 'BUY' ? delta : delta.neg()).toFixed();
    positions.fill(ov, before, a.positions[ov], flags.now);
    const execPrice = o.price || (o.side === 'SELL' ? flags.bid : '10.02');
    Object.assign(o, { terminal, filled: qty, average: qty === '0' ? null : execPrice, at: flags.now,
      status: terminal ? qty === o.qty ? 'FILLED' : 'CANCELLED' : 'PARTIALLY_FILLED' });
  }
  const opts: ServiceOptions = {
    dir, now: () => flags.now,
    assertWriter() { if (!flags.writer) throw new Error('lost lease'); },
    async pause(ms) { flags.now += ms; if (flags.onPause) await flags.onPause(ms); if (ms === 500) await flags.onSleep(); },
    holdLocks: async () => {
      if (flags.lockHeld) throw new Error('previous owner draining');
      assert.equal(flags.locked, false);
      flags.locked = true;
      return { release() { flags.locked = false; } };
    },
    market: {
      async read(short, fresh) {
        if (fresh) await flags.onRead();
        return { gate: quote('GATE'), short: quote(short) };
      },
      async readQuote(venue, options) {
        assert.equal(options?.fresh, true);
        assert.equal(options.funding, false);
        assert.equal(options.capacity, flags.balanceCapacity ?? !maker().reduceOnly);
        return flags.onShort(quote(venue));
      },
    },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account() {
        await flags.onAccount();
        const active = (flags.page?.orders ?? orders).filter(o => !o.terminal);
        const list = flags.onOpenOrders ? flags.onOpenOrders([...active, ...a.openOrders]) : [...active, ...a.openOrders];
        if (list.some(o => o.terminal)) throw new TerminalOpenOrdersError(a.uid, structuredClone(list));
        const account = structuredClone({ ...a, at: flags.now, openOrders: list });
        return account.positionVersion ? account : positions.read(account);
      },
      async history() { await flags.onHistory(); return structuredClone(flags.page ?? { orders, trades: [] }); },
      async subscribe(uid, notify, lost) {
        if (flags.failWs) throw new Error('offline');
        assert.equal(uid, a.uid);
        flags.onSubscribe();
        Object.assign(flags, { notify, lost, connected: true });
        return () => { flags.connected = false; };
      },
      async place(intent) {
        guard!();
        assert.ok(flags.locked && (intent.tif === 'FOK' || flags.connected));
        if (intent.venue === 'GATE') flags.beforeMaker();
        if (flags.refuse) throw new OrderRejected('CrossEx 专户未获 RPI 做市权限');
        const o: Order = { ...intent, id: String(orders.length + 1), at: flags.now, status: 'NEW', terminal: false, filled: '0', average: null };
        orders.push(o);
        if (intent.tif === 'IOC') fill(o, flags.ioc || o.qty, true);
        flags.placing(o);
        if (flags.beforeAck) await flags.beforeAck(o);
        if (flags.postLost) throw new Error('offline');
        return o.id;
      },
      async lookup(intent, id) {
        await flags.beforeLookup();
        if (flags.misses > 0) { flags.misses--; return null; }
        if (flags.noDetail || (flags.iocUnknown && intent.tif === 'IOC')) return null;
        return flags.report(structuredClone(orders.find(o => id ? o.id === id : intent.text === o.text)!));
      },
      async cancel(intent, id, watch) {
        guard!();
        assert.ok(flags.locked);
        const o = maker();
        assert.equal(id, o.id);
        assert.deepEqual([intent.text, intent.tif], [o.text, o.tif]);
        canceled.push(id);
        flags.onCancel();
        if (flags.beforeCancelAck) await flags.beforeCancelAck();
        if (flags.cancelConflict) {
          if (watch) collectEvidence(watch, evidenceRows({ user_id: '42', order_id: id, text: 'foreign' }, false), 'exact');
          throw new OrderEvidence();
        }
        if (!flags.ackOnly) fill(o, o.filled, true);
      },
      async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
    }),
    ...extra,
  };
  let service = openCrossEx(opts), jobId = '';
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const command = (op: Operation, params: object) => service.command(op, { requestId: randomUUID(), confirm: true, ...params }, 'session');
  const state = () => service.state('BINANCE');
  await command('setup', { bindingVersion: (await state()).bindingVersion, credentials: { key: 'fictional-key', secret: 'fictional-secret' } });
  return {
    a, flags, orders, canceled, state, maker, fill, command, dir, positions,
    restart() { service.close(); flags.writer = true; service = openCrossEx(opts); },
    get service() { return service; },
    control: (action: string, fields = {}) => command('control', { jobId, action, ...fields }),
    async start(changes: Partial<Plan> = {}) {
      const view = await service.preview({ ...plan, ...changes }, 'session');
      jobId = (await command('start', { previewId: view.previewId, mode: view.plan.mode })).jobId!;
    },
    async tick(ms = 0) { flags.now += ms; await service.tick(); return state(); },
  };
}

test('关闭自动续跑时用户手动继续也重新计算连续拒单，保持不授权', async t => {
  const f = await fixture(t, { autoResume: false });
  f.flags.placing = o => Object.assign(o, { terminal: true, status: 'REJECT' });
  await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
  for (let n = 0; n < 3; n++) {
    if (n) await f.control('resume', { uid: '42', remaining: '20', revision: (await f.state()).revision, mode: 'maker' });
    const s = await f.tick();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.equal(s.job!.unknownRejects?.count, 1);
    assert.equal(s.job!.autoResume, undefined);
  }
});

for (const late of [false, true]) test('普通 Maker 连续未知拒单暂停，后台和重启不再发单，明确继续后重新计数' + (late ? '（迟到）' : ''), async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.placing = o => {
    Object.assign(o, { terminal: true, status: 'REJECT', rejectionReason: 'Order rejected' });
    if (late && f.orders.length === 3) f.flags.postLost = true;
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
  for (let i = 0; i < 12; i++) {
    await f.tick(3000);
    f.flags.postLost = false;
  }
  assert.equal(f.orders.length, 3, (await f.state()).job!.message);
  const settled = (await f.state()).job!;
  assert.equal(settled.status, 'paused', settled.message);
  assert.equal(settled.autoResume, undefined);
  assert.match(settled.message, /连续 3 笔 REJECT/);
  f.restart();
  const state = await f.tick(10000);
  assert.equal(f.orders.length, 3);
  assert.equal(state.job!.status, 'paused');
  assert.equal(state.job!.autoResume, undefined);
  assert.match(state.job!.message, /连续 3 笔 REJECT/);
  await f.control('resume', { uid: '42', remaining: '20', revision: state.revision, mode: 'maker' });
  const next = await f.tick();
  assert.equal(f.orders.length, 4);
  assert.equal(next.job!.unknownRejects?.count, 1);
});

for (const mismatch of [false, true]) test('普通 Maker 迟到第三笔在用户退出自动恢复后只核仓' + (mismatch ? '（仓位异常）' : ''), async t => {
  const f = await fixture(t);
  f.flags.placing = o => {
    Object.assign(o, { terminal: true, status: 'REJECT' });
    if (f.orders.length === 3) f.flags.postLost = f.flags.noDetail = true;
  };
  await f.start({ mode: 'maker', qty: '20', slice: '10', intervalSec: 1 });
  for (let i = 0; i < 12 && f.orders.length < 3; i++) await f.tick(3000);
  const pending = (await f.state()).job!;
  assert.equal(pending.status, 'review', pending.message);
  assert.equal(pending.pending?.text, f.orders[2]!.text);
  assert.equal(pending.unknownRejects?.count, 2);
  await f.control('pause');
  f.flags.noDetail = f.flags.postLost = false;
  const waiting = (await f.tick(3000)).job!;
  assert.equal(waiting.status, 'review', waiting.message);
  assert.equal(waiting.unknownRejects?.count, 3);
  assert.ok(!waiting.pending && !waiting.autoResume);
  if (mismatch) f.a.positions.GATE = '1';
  const checked = (await f.tick()).job!;
  assert.equal(checked.status, mismatch ? 'review' : 'paused', checked.message);
  assert.match(checked.message, /连续 3 笔 REJECT/);
  if (mismatch) {
    assert.match(checked.message, /持仓仍待核对/);
    assert.match(checked.pushChecks?.[0]?.reason ?? '', /连续拒单后核对/);
  }
  assert.equal(checked.autoResume, undefined);
  await f.tick(30000);
  assert.equal(f.orders.length, 3);
});

for (const paired of ['0', '5']) test('普通 Maker 静盘按本批对冲进度回到积极价，已配对 ' + paired, async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker' });
  const start = f.flags.now;
  const places: [number, string, string][] = [];
  f.flags.placing = o => {
    if (o.venue !== 'GATE') return;
    places.push([f.flags.now - start, o.price, o.qty]);
    if (places.length === 1) {
      if (paired !== '0') f.fill(o, paired);
    } else f.fill(o, o.qty);
  };
  const result = await f.tick();
  assert.equal(result.job?.status, 'completed', result.job?.message);
  // 无常驻 WS 的替身每秒复核。短间隔至少排队 1.2 秒，已配对一半则延长至 2.2 秒。
  assert.deepEqual(places, [[0, '9.991', '10'], [paired === '0' ? 2000 : 3000, '9.999', paired === '0' ? '10' : '5']]);
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(result.job?.done, '10');
  assert.deepEqual(result.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
});

for (const action of ['open', 'close'] as const) test('暂停修改参数仅改变剩余计划、重启不续单 ' + action, async t => {
  const f = await fixture(t);
  f.flags.placing = o => { if (o.tif === 'POC') f.fill(o, o.qty); };
  await f.start({ mode: 'maker', qty: '12', slice: '12' });
  await f.tick();
  await f.start({ mode: 'maker', action, qty: '10', slice: '4' });
  const first = await f.tick();
  assert.equal(first.job!.done, '4');
  const fields = { mode: 'maker', uid: '42', remaining: '6', bindingVersion: first.bindingVersion,
    qty: '8', slice: '2', intervalSec: 9, spreadBps: '1.5', slippageBps: '4' };
  await assert.rejects(f.control('edit-plan', { ...fields, revision: first.revision }), /暂停/);
  await f.control('pause');
  const paused = await f.state(), count = f.orders.length;
  const update = { ...fields, revision: paused.revision };
  for (const patch of [{ qty: '4' }, { qty: '3' }, { slice: '0' }, { slice: '1.05' }, { intervalSec: 0 },
    { slippageBps: '-1' }, { mode: 'rpi' }, { makerLeg: 'B' }, { uid: 'other' }, { bindingVersion: 'old' },
    { revision: first.revision }, { remaining: '5' }, { short: 'OKX' }, { gateLeverage: '5' }, { qty: '13.05' }]) {
    await assert.rejects(f.control('edit-plan', { ...update, ...patch }));
  }
  if (action === 'close') await assert.rejects(f.control('edit-plan', { ...update, qty: '13' }), /可平/);
  f.flags.stale = true;
  await assert.rejects(f.control('edit-plan', update), /过期/);
  f.flags.stale = false;
  assert.deepEqual((await f.state()).job, paused.job);
  const req = { ...update, requestId: randomUUID() };
  const saved = await f.control('edit-plan', req);
  assert.deepEqual(await f.control('edit-plan', req), saved);
  await assert.rejects(f.control('edit-plan', { ...req, slice: '3' }), /编号/);
  await assert.rejects(f.control('resume', { uid: '42', revision: paused.revision, remaining: '6', mode: 'maker' }));
  f.restart();
  const next = await f.tick(10000);
  assert.equal(f.orders.length, count);
  assert.deepEqual(next.job, { ...paused.job, plan: { ...paused.job!.plan, qty: '8', slice: '2', intervalSec: 9,
    spreadBps: '1.5', slippageBps: '4' }, message: saved.message, updatedAt: next.job!.updatedAt });
  assert.equal(next.job!.status, 'paused');
  await f.control('resume', { uid: '42', revision: next.revision, remaining: '4', mode: 'maker' });
  assert.equal((await f.tick()).job!.done, '6');
  assert.equal((await f.tick(8999)).job!.done, '6');
  const end = await f.tick(1);
  assert.equal(end.job!.status, 'completed', end.job!.message);
  assert.equal(end.owned.GATE, action === 'open' ? '20' : '4');
  assert.deepEqual(f.orders.slice(-2).map(o => [o.qty, o.orderType, o.reduceOnly]), [['2', undefined, action === 'close'], ['2', 'MARKET', action === 'close']]);
});

test('普通 Maker 无需 RPI 权限，预览、启动与继续显式确认模式，POC 拒绝不改发 FOK 或 RPI', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  await assert.rejects(f.service.preview(plan, 'session'), /RPI/);
  const view = await f.service.preview({ ...plan, mode: 'maker' }, 'session');
  for (const mode of [undefined, 'fok', 'rpi', 'POC']) {
    await assert.rejects(f.command('start', { previewId: view.previewId, mode }), /模式/);
  }
  await f.start({ mode: 'maker' });
  await f.control('pause');
  const fields = { uid: '42', remaining: '10', revision: (await f.state()).revision };
  for (const mode of [undefined, 'fok', 'rpi']) await assert.rejects(f.control('resume', { ...fields, mode }), /模式/);
  await f.control('resume', { ...fields, mode: 'maker' });
  f.flags.placing = o => Object.assign(o, { terminal: true, status: 'REJECT' });
  const state = await f.tick();
  assert.equal(state.job!.status, 'paused');
  assert.match(state.job!.message, /普通 Maker.*未切换/);
  assert.deepEqual(f.orders.map(o => o.tif), ['POC']);
});

test('普通 Maker 分时开仓、已有配对继续开仓、分时只减平仓，按每次核实增量发 Binance 市价对冲', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.placing = o => { if (o.tif === 'POC') f.fill(o, '2'); };
  f.flags.onSleep = async () => f.fill(f.maker(), f.maker().qty);
  await f.start({ mode: 'maker', slice: '5' });
  const first = await f.tick();
  assert.equal(first.job!.done, '5');
  assert.match(f.maker().text, /^koru-m-/);
  assert.deepEqual(f.orders.map(o => [o.venue, o.orderType ?? 'LIMIT', o.tif, o.price === '', o.side, o.qty, o.reduceOnly]), [
    ['GATE', 'LIMIT', 'POC', false, 'BUY', '5', false],
    ['BINANCE', 'MARKET', 'IOC', true, 'SELL', '2', false],
    ['BINANCE', 'MARKET', 'IOC', true, 'SELL', '3', false],
  ]);
  assert.ok(f.orders.slice(1).every(o => o.text.startsWith('koru-i-' + f.maker().text.slice(7) + '-')));
  assert.equal((await f.tick(2999)).job!.done, '5');
  assert.equal((await f.tick(1)).job!.status, 'completed');
  await f.start({ mode: 'maker', qty: '5', slice: '5' });
  const added = await f.tick();
  assert.equal(added.job!.startOwned, '10');
  assert.deepEqual(added.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });
  await f.start({ action: 'close', mode: 'maker', qty: '15', slice: '8' });
  assert.equal((await f.tick()).job!.done, '8');
  const end = await f.tick(3000);
  assert.deepEqual(f.orders.slice(-6).map(o => [o.orderType ?? 'LIMIT', o.tif, o.price === '', o.side, o.qty, o.reduceOnly]), [
    ['LIMIT', 'POC', false, 'SELL', '8', true], ['MARKET', 'IOC', true, 'BUY', '2', true], ['MARKET', 'IOC', true, 'BUY', '6', true],
    ['LIMIT', 'POC', false, 'SELL', '7', true], ['MARKET', 'IOC', true, 'BUY', '2', true], ['MARKET', 'IOC', true, 'BUY', '5', true],
  ]);
  assert.deepEqual(end.owned, flat());
  assert.equal(end.job!.status, 'completed');
});

for (const wait of ['idle', 'tracking', 'tracking-private']) {
  test('普通 Maker 成交推送唤醒 ' + wait + '，不等慢刷新，Binance 询价与原单核对并行且成交核实前不对冲', async t => {
    const f = await fixture(t), x = f.flags;
    x.supportRpi = false;
    await f.start({ mode: 'maker', intervalSec: 3600 });
    let releaseSlow!: () => void, releaseDetail!: () => void, releaseAccount!: () => void;
    const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
    const detail = new Promise<void>(resolve => { releaseDetail = resolve; });
    const account = new Promise<void>(resolve => { releaseAccount = resolve; });
    const calls: string[] = [];
    const push = async () => {
      const o = f.maker();
      f.fill(o, '10');
      x.beforeLookup = async () => { calls.push('detail'); await detail; };
      const event = { user_id: '42', order_id: o.id, transaction_id: '7', qty: o.qty, price: o.price, create_time: String(x.now) };
      x.notify(event, true);
      x.notify(event, true);
      await slow;
    };
    if (wait === 'idle') x.onSleep = push;
    else x.onRead = async () => { if (f.orders.length) await push(); };
    if (wait === 'tracking-private') x.onAccount = () => { if (f.orders.length) return account; };
    x.onShort = async q => { calls.push(q.venue); return q; };
    const tick = f.tick();
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(calls, ['BINANCE', 'detail']);
      assert.equal(f.orders.length, 1);
      releaseDetail();
      await new Promise(resolve => setImmediate(resolve));
      if (wait === 'tracking-private') {
        assert.equal(f.orders.length, 1);
        releaseAccount();
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['POC', '10'], ['IOC', '10']]);
      assert.deepEqual(calls, ['BINANCE', 'detail', 'detail']);
    } finally { releaseSlow(); releaseDetail(); releaseAccount(); await tick; }
    assert.equal((await tick).job!.status, 'completed');
  });
}

for (const kind of ['account-first', 'trade-only', 'superseded', 'external']) {
  test('慢行情期间核实本单新成交，保留在途账户拦截 ' + kind, async t => {
    const f = await fixture(t), x = f.flags;
    await f.start({ mode: 'maker' });
    const start = x.now;
    let releaseAccount!: () => void, releaseMarket!: () => void;
    const account = new Promise<void>(resolve => { releaseAccount = resolve; });
    const market = new Promise<void>(resolve => { releaseMarket = resolve; });
    const turn = () => new Promise<void>(resolve => setImmediate(resolve));
    const lookups: string[] = [], quotes: string[] = [];
    let tracking = false, held = false;
    const cumulative = () => {
      const o = f.maker();
      x.notify({ user_id: '42', order_id: o.id, executed_qty: o.filled, update_time: String(o.at) }, false);
    };
    x.placing = o => { if (kind === 'trade-only' && o.venue === 'GATE') f.fill(o, '6'); };
    x.onAccount = async () => {
      if (held || x.now - start < 1000) return;
      held = true;
      if (kind === 'external' || kind === 'superseded') await account;
      if (kind === 'external') {
        f.a.positions.OKX = '1';
        x.onAccount = () => { f.a.positions.OKX = '0'; };
      }
    };
    x.onRead = async () => {
      if (!f.orders.length) return;
      if (!tracking) {
        tracking = true;
        const o = f.maker();
        f.fill(o, kind === 'trade-only' ? '10' : '2');
        if (kind === 'trade-only') {
          const event = { user_id: '42', order_id: o.id, transaction_id: '8', qty: '4', price: o.price, create_time: String(o.at) };
          x.notify(event, true);
          x.notify(event, true);
        } else if (kind !== 'account-first') cumulative();
      }
      await market;
    };
    x.report = o => { if (tracking && o.venue === 'GATE') lookups.push(o.filled); return o; };
    x.onShort = async q => { if (tracking) quotes.push(q.venue); return q; };
    const tick = f.tick();
    try {
      await turn();
      if (kind === 'account-first') {
        assert.deepEqual(lookups, ['2']);
        assert.equal(f.orders[1]?.qty, '2');
        cumulative();
      }
      if (kind === 'superseded' || kind === 'external') {
        assert.deepEqual(lookups, ['2']);
        assert.equal(f.orders.length, 1);
        if (kind === 'superseded') { f.fill(f.maker(), '4'); cumulative(); }
        releaseAccount();
      }
      await turn();
      assert.equal(quotes[0], 'BINANCE');
      const iocs = f.orders.filter(o => o.tif === 'IOC').map(o => o.qty);
      if (kind === 'external') {
        assert.deepEqual(iocs, []);
        assert.deepEqual(f.canceled, ['1']);
        assert.equal((await f.state()).job!.status, 'review');
      } else {
        assert.deepEqual(f.canceled, []);
        if (kind === 'superseded') assert.deepEqual(lookups, ['2', '4']);
        assert.deepEqual(iocs, kind === 'trade-only' ? ['6', '4'] : [kind === 'account-first' ? '2' : '4']);
        if (kind === 'trade-only') assert.equal((await f.state()).job!.status, 'completed');
      }
    } finally {
      releaseAccount();
      if ((await f.state()).job!.status === 'running') await f.control('stop');
      releaseMarket();
      await tick;
    }
  });
}

for (const kind of ['no-push', 'stale-trade', 'same-ms', 'unexplained']) {
  test('跟踪账户先看到末笔 4 股且无活单，立即重核原号，不以仓位入账 ' + kind, async t => {
    const f = await fixture(t), x = f.flags;
    await f.start({ mode: 'maker' });
    let release!: () => void, tracking = false;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const reports: string[] = [];
    x.placing = o => { if (o.venue === 'GATE') f.fill(o, '6'); };
    x.onRead = async () => {
      if (!f.orders.length || tracking) return;
      tracking = true;
      const o = f.maker(), old = { ...o };
      if (kind === 'unexplained') {
        f.a.positions.GATE = '10';
        x.page = { orders: [], trades: [] };
      } else f.fill(o, '10');
      if (kind === 'stale-trade' || kind === 'same-ms') {
        x.notify({ user_id: '42', order_id: o.id, transaction_id: '7', qty: '4', price: o.price, create_time: String(o.at) }, true);
      }
      x.report = report => {
        if (report.venue !== 'GATE') return report;
        const stale = kind === 'same-ms' || kind === 'stale-trade';
        const out = !reports.length && stale ? { ...old, at: kind === 'same-ms' ? o.at : old.at } : report;
        reports.push(out.filled);
        return out;
      };
      await slow;
    };
    const tick = f.tick();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      const qty = f.orders.filter(o => o.tif === 'IOC').map(o => o.qty);
      if (kind === 'unexplained') {
        assert.deepEqual(qty, ['6']);
        // Initial lookup + immediate refresh, then at most five drain reads and
        // a final post-cancel check. No unexplained position can credit shares.
        assert.ok(reports.length >= 2 && reports.length <= 8 && reports.every(qty => qty === '6'));
        assert.equal((await f.state()).job!.status, 'review');
        assert.equal((await f.state()).owned.GATE, '6');
      } else {
        assert.deepEqual(qty, ['6', '4']);
        assert.deepEqual(reports, kind === 'no-push' ? ['10'] : ['6', '10']);
        assert.equal((await f.state()).job!.status, 'completed');
        assert.deepEqual(f.canceled, []);
      }
    } finally { release(); await tick; }
  });
}

test('首个 IOC 发出前实仓先显示全成，原单复核累计量后只对冲一次', async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'maker' });
  x.placing = o => {
    if (o.venue !== 'GATE') return;
    f.fill(o, '6');
    x.onAccount = () => { f.fill(o, '10'); x.onAccount = () => {}; };
  };
  const state = await f.tick();
  assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['POC', '10'], ['IOC', '10']]);
  assert.equal(state.job!.status, 'completed');
});

test('预取在途超过剩余时限时立即重新询价，迟到的首个请求不能再对冲', async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'maker' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void, reads = 0;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  x.onShort = async q => { if (++reads === 1) await delayed; return q; };
  x.placing = o => {
    if (o.venue !== 'GATE') return;
    f.fill(o, '10');
    x.notify({ user_id: '42', text: o.text, order_id: o.id, executed_qty: '10', update_time: String(o.at) }, false);
    x.now += 1980; // 20 ms left in the prefetch budget.
  };
  const tick = f.tick();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    x.now += 20;
    t.mock.timers.tick(20);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    assert.deepEqual(f.orders.map(o => o.tif), ['POC', 'IOC']);
  } finally { release(); await tick; }
  assert.equal((await tick).job!.status, 'completed');
  assert.equal(f.orders.length, 2);
});

for (const kind of ['failed', 'old', 'advanced', 'risk']) {
  test('Binance 预取报价仅用于本次已核实增量，失效重读，账户异常禁发 ' + kind, async t => {
    const f = await fixture(t);
    await f.start({ mode: 'maker' });
    let reads = 0;
    f.flags.onShort = async q => {
      if (++reads > 1) return q;
      if (kind === 'failed') throw new Error('quote failed');
      if (kind === 'old') q.at--;
      return q;
    };
    f.flags.placing = o => {
      if (o.tif === 'IOC') return;
      f.fill(o, '10');
      f.flags.notify({ user_id: '42', text: o.text, order_id: o.id,
        executed_qty: kind === 'advanced' ? '2' : '10', update_time: String(o.at) }, false);
      if (kind === 'risk') f.a.openBlocked = '风险变化';
    };
    const s = await f.tick();
    assert.equal(reads, kind === 'risk' ? 1 : 2);
    assert.equal(s.job!.status, kind === 'risk' ? 'review' : 'completed');
    assert.equal(f.orders.length, kind === 'risk' ? 1 : 2);
  });
}

test('RPI 要求模式二次确认，预览与继续都防旧版确认，私有流未就绪时不下单', async t => {
  const f = await fixture(t);
  const view = await f.service.preview(plan, 'session');
  await assert.rejects(f.command('start', { previewId: view.previewId }), /模式/);
  await f.start();
  await f.control('pause');
  const fields = { uid: '42', remaining: '10', revision: (await f.state()).revision };
  await assert.rejects(f.control('resume', fields), /模式/);
  await f.control('resume', { ...fields, mode: 'rpi' });
  f.flags.failWs = true;
  assert.equal((await f.tick()).job!.status, 'paused');
  assert.equal(f.orders.length, 0);
});

test('同一 RPI 多次增量对冲，乱序和重复逐笔不重记，丢 POST 用原号，OKX 分时只减反向', async t => {
  const f = await fixture(t), x = f.flags;
  x.postLost = true;
  await f.start({ slice: '5', short: 'OKX' });
  x.placing = o => { if (o.tif === 'RPI') f.fill(o, '2'); };
  x.onSleep = async () => {
    const o = f.maker();
    f.fill(o, o.qty);
    const event = { user_id: '42', order_id: o.id, text: o.text, qty: '3', price: o.price, create_time: String(x.now), transaction_id: '99' };
    x.notify(event, true);
    x.notify(event, true);
    x.notify({ ...event, user_id: '43', qty: '10' }, true);
    x.notify({ order_id: o.id, text: o.text, executed_qty: '1', update_time: String(x.now - 500) }, false);
  };
  const first = await f.tick();
  assert.equal(first.job!.done, '5');
  assert.equal(first.job!.batches, 1);
  assert.equal(first.job!.status, 'running');
  assert.equal(f.orders.length, 3);
  assert.deepEqual(f.orders.map(o => [o.venue, o.tif, o.qty]), [['GATE', 'RPI', '5'], ['OKX', 'IOC', '2'], ['OKX', 'IOC', '3']]);
  assert.equal((await f.tick(3000)).job!.status, 'completed');
  await f.start({ action: 'close', short: 'OKX' });
  const end = await f.tick();
  assert.deepEqual(end.owned, flat());
  assert.equal(end.job!.status, 'completed');
  assert.deepEqual(f.orders.slice(-3).map(o => [o.side, o.reduceOnly]), [['SELL', true], ['BUY', true], ['BUY', true]]);
  assert.equal(x.connected, false);
});

test('读持仓时又成交先合并原单，未到起订量只累计，达到后按真实增量套保', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.placing = o => {
    if (o.tif === 'RPI') {
      f.fill(o, '0.1');
      f.flags.onAccount = () => {
        f.flags.onAccount = () => {};
        f.fill(o, '0.2');
      };
    }
  };
  let count = 0;
  f.flags.onSleep = async () => f.fill(f.maker(), ++count === 1 ? '0.7' : '10');
  const state = await f.tick();
  assert.equal(state.job!.status, 'completed');
  assert.deepEqual(f.orders.map(o => o.qty), ['10', '0.7', '9.3']);
});

test('显式拒绝不会降级，未达到最小量超时撤余单且保留残腿', async t => {
  const f = await fixture(t);
  f.flags.refuse = true;
  await f.start();
  assert.match((await f.tick()).job!.message, /做市权限/);
  assert.equal(f.orders.length, 0);
  f.flags.refuse = false;
  await f.control('stop');
  await f.start();
  f.flags.placing = o => f.fill(o, '0.1');
  const start = f.flags.now, end = await f.tick();
  assert.equal(end.job!.status, 'review');
  assert.equal(end.owned.GATE, '0.1');
  assert.equal(f.orders.length, 1);
  assert.equal(f.canceled.length, 1);
  assert.ok(f.flags.now - start <= 2500);
});

for (const action of ['pause', 'stop', 'disconnect', 'shutdown', 'reprice', 'timeout']) {
  for (const mode of ['maker', 'rpi'] as const) test(mode + ' 撤后核实末笔，不重复对冲或提前重挂 ' + action, async t => {
    const f = await fixture(t);
    if (action === 'timeout') f.flags.gateBid = '9.998'; // 已在最高被动价，进度落后无需改挂。
    f.flags.supportRpi = mode === 'rpi';
    await f.start({ mode });
    let once = true, cancelAt = 0, secondPlaced = false;
    f.flags.onSleep = async () => {
      if (!once) return;
      once = false;
      if (action === 'disconnect') f.flags.lost();
      else if (action === 'shutdown') f.service.beginStop();
      else if (action === 'reprice') f.flags.bid = '9.98';
      else if (action !== 'timeout') await f.control(action);
    };
    f.flags.onCancel = () => {
      cancelAt ||= f.flags.now;
      f.fill(f.maker(), '2');
    };
    if (action === 'reprice' || action === 'timeout') {
      f.flags.placing = o => {
        if (o.venue === 'GATE' && f.orders.length >= 2) {
          secondPlaced = true;
          // 第一张撤单终态与对应对冲必须先结清，再以新原号续挂余量。
          assert.equal(f.orders[0].terminal, true);
          assert.equal(f.orders[1].orderType, 'MARKET');
          assert.equal(f.orders[1].filled, '2');
          assert.equal(o.qty, '8');
          assert.notEqual(o.text, f.orders[0].text);
          if (action === 'reprice') assert.ok(Number(o.price) < Number(f.orders[0].price));
          f.fill(o, '8');
        }
      };
    }
    const at = f.flags.now, state = await f.tick();
    assert.deepEqual(f.canceled, ['1']);
    assert.equal(state.job!.pending, null);
    if (action === 'shutdown') {
      assert.equal(state.owned.GATE, '2');
      assert.equal(state.job!.status, 'review');
      assert.equal(f.orders.length, 1);
    } else if (action === 'reprice' || action === 'timeout') {
      assert.equal(secondPlaced, true);
      assert.equal(state.job!.done, '10');
      assert.equal(state.owned.GATE, '10');
      assert.equal(state.owned.BINANCE, '-10');
      assert.equal(f.orders.length, 4);
      assert.equal(f.orders[1].orderType, 'MARKET');
      assert.equal(f.orders[1].price, '');
      assert.equal(f.orders[3].orderType, 'MARKET');
      assert.equal(state.job!.status, 'completed');
      if (action === 'timeout') assert.equal(cancelAt - at, 45000);
    } else {
      assert.equal(state.owned.GATE, '2');
      assert.equal(state.job!.done, '2');
      assert.equal(state.owned.BINANCE, '-2');
      assert.equal(f.orders.length, 2);
      assert.equal(f.orders[1].orderType, 'MARKET');
      assert.equal(f.orders[1].price, '');
      assert.equal(state.job!.status, action === 'stop' ? 'stopped' : 'paused');
    }
  });
}

for (const qty of ['0', '1.2']) {
  for (const mode of ['maker', 'rpi'] as const) test(mode + ' IOC 未足额只记真实成交，撤余单并保留残腿 ' + qty, async t => {
    const f = await fixture(t);
    await f.start({ mode });
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '2'); };
    f.flags.ioc = qty;
    const state = await f.tick();
    assert.equal(state.owned.BINANCE, qty === '0' ? '0' : '-1.2');
    assert.equal(state.job!.done, qty);
    assert.equal(state.job!.status, 'review');
    assert.deepEqual(f.canceled, ['1']);
    assert.equal(f.orders.length, 2);
    await assert.rejects(f.control('reconcile'), /残腿/);
  });
}

for (const mode of ['maker', 'rpi'] as const) test(mode + ' 撤单仅受理且 IOC 未知，双原号独立跨重启恢复，不追加任何订单', async t => {
  const f = await fixture(t);
  await f.start({ mode });
  f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '2'); };
  f.flags.ackOnly = f.flags.iocUnknown = true;
  const state = await f.tick();
  assert.ok(state.job!.pending && state.job!.ioc);
  assert.equal(state.pendingId, '1');
  assert.equal(state.iocId, '2');
  assert.equal(state.pendingFill, '2');
  assert.equal(state.iocFill, '2');
  assert.equal(state.absentAfter, null);
  assert.equal(state.job!.done, '0');
  assert.deepEqual(state.job!.koruPlanBasis?.firstIoc, { text: f.orders[1].text, sentAt: f.orders[1].at });
  await assert.rejects(f.control('handoff'), /在途/);
  await assert.rejects(f.control('archive-missing', { pendingText: state.job!.pending!.text }), /不能归档/);
  f.restart();
  f.flags.ackOnly = f.flags.iocUnknown = false;
  const resolved = await f.tick();
  assert.equal(resolved.job!.status, 'paused');
  assert.equal(resolved.job!.done, '2');
  assert.equal(resolved.job!.batches, 1);
  assert.equal(f.orders.length, 2);
  assert.deepEqual(resolved.owned, { GATE: '2', BINANCE: '-2', OKX: '0' });
});

test('单批双原号先核清 IOC 仍须等首腿终态，缺发送依据、错原号或同量新仓不得结清', async t => {
  for (const scene of ['原仓', '缺发送依据', '错原号', '同量新仓']) await t.test(scene, async t => {
    const f = await fixture(t);
    await f.start();
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '2'); };
    f.flags.ackOnly = f.flags.iocUnknown = true;
    const initial = await f.tick();
    assert.ok(initial.job!.pending && initial.job!.ioc);
    if (scene === '缺发送依据' || scene === '错原号') {
      f.service.close();
      const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
      try {
        const saved = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
        const basis = saved.job.koruPlanBasis;
        if (scene === '缺发送依据') delete basis.firstIoc;
        else basis.firstIoc.text += '0';
        db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(saved));
      } finally { db.close(); }
    }
    f.restart();
    f.flags.iocUnknown = false;
    const partial = await f.tick();
    assert.equal(partial.job!.status, 'review');
    assert.equal(partial.job!.pending?.text, f.orders[0].text);
    assert.equal(partial.job!.ioc, null);
    assert.equal(partial.job!.done, '2');
    assert.equal(partial.job!.koruPlanBasis?.short, undefined);
    if (scene === '同量新仓') {
      f.positions.fill('BINANCE', '-2', '0', ++f.flags.now);
      f.positions.fill('BINANCE', '0', '-2', ++f.flags.now);
    }
    f.restart();
    f.flags.ackOnly = false;
    const result = await f.tick();
    assert.equal(result.job!.status, scene === '原仓' ? 'paused' : 'review', result.job!.message);
    assert.equal(result.job!.done, '2');
    assert.equal(result.job!.autoResume, undefined);
    assert.equal(f.orders.length, 2);
    assert.deepEqual(result.owned, { GATE: '2', BINANCE: '-2', OKX: '0' });
  });
});

test('失租旧写者不能撤，重启后新写者只查撤', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.onSleep = async () => { f.flags.writer = false; f.flags.lost(); };
  await f.tick();
  assert.equal(f.canceled.length, 0);
  f.restart();
  assert.equal((await f.tick()).job!.status, 'paused');
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(f.orders.length, 1);
});

test('委托身份不符不撤，不允许按空仓走 FOK 查无归档', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.report = o => ({ ...o, text: 'other' });
  const state = await f.tick();
  assert.equal(state.job!.status, 'review');
  assert.equal(state.absentAfter, null);
  assert.equal(f.canceled.length, 0);
  await assert.rejects(f.control('archive-missing', { pendingText: state.job!.pending!.text }), /不能归档/);
  f.restart();
  const after = await f.tick();
  assert.equal(after.job!.status, 'review');
  assert.match(after.job!.pushChecks?.[0].reason ?? '', /重启后核对/);
  assert.match(after.job!.pushChecks![0].result, /未恢复计划/);
  assert.equal(f.canceled.length, 0);
  assert.equal(f.orders.length, 1);
});

test('外部挂单阻断 IOC，撤单始终只针对已核实的本任务 Gate 单', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.placing = o => {
    f.fill(o, '2');
    f.a.openOrders = [{ ...o, id: '133', text: 'external' }];
  };
  const state = await f.tick();
  assert.equal(state.job!.status, 'review');
  assert.equal(f.orders.length, 1);
  assert.deepEqual(f.canceled, ['1']);
});

test('详情缺失时靠同 UID 精确挂单撤余，不用撤单回执或空仓结清', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.noDetail = true;
  const state = await f.tick();
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(state.job!.status, 'review');
  assert.ok(state.job!.pending);
  f.flags.noDetail = false;
  await f.control('reconcile');
  assert.equal((await f.state()).job!.status, 'paused');
  assert.equal(f.orders.length, 1);
});

async function interrupted(t: TestContext, mode: 'maker' | 'rpi' = 'rpi') {
  const f = await fixture(t);
  await f.start({ mode });
  f.flags.onSleep = async () => { f.flags.writer = false; f.flags.lost(); };
  await f.tick();
  assert.equal(f.canceled.length, 0);
  return f;
}

test('崩溃遗留读取或逐笔冲突只禁结清，重启精确查撤，身份冲突不撤', async t => {
  for (const kind of ['read', 'amount', 'identity']) {
    const f = await interrupted(t);
    f.service.close();
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      const saved = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
      assert.equal(saved.pendingId, '1');
      if (kind === 'read') saved.pendingReads = 1;
      else {
        saved.pendingConflict = true;
        saved.pendingIdentityConflict = kind === 'identity';
      }
      db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(saved));
    } finally { db.close(); }
    f.restart();
    const state = await f.tick();
    assert.equal(state.pendingConflict, true);
    assert.equal(state.job!.status, 'review');
    assert.equal(state.job!.pending?.text, f.maker().text);
    assert.deepEqual(f.canceled, kind === 'identity' ? [] : ['1']);
    assert.equal(f.orders.length, 1);
  }
});

test('普通 Maker 重启时计划模式与 POC 不一致，禁止查无、撤单与结清', async t => {
  for (const mode of ['rpi', 'fok', 'unknown']) {
    const f = await interrupted(t, 'maker');
    f.service.close();
    const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
    try {
      const saved = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
      saved.job.plan.mode = mode;
      db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(saved));
    } finally { db.close(); }
    f.restart();
    const state = await f.tick();
    assert.equal(state.job!.status, 'review');
    assert.equal(state.absentAfter, null);
    assert.equal(state.job!.pending!.tif, 'POC');
    assert.deepEqual(f.canceled, []);
    assert.equal(f.orders.length, 1);
  }
});

for (const mode of ['maker', 'rpi'] as const) test(mode + ' 证据落盘失败遗留的 .hold 跨重启阻断撤单与结清', async t => {
  const f = await interrupted(t, mode);
  const o = f.maker();
  writeFileSync(join(f.dir, 'crossex-koru-' + digest(o.text) + '.hold'), '');
  f.restart();
  assert.equal((await f.tick()).pendingConflict, true);
  assert.deepEqual(f.canceled, []);
  f.fill(o, '0', true);
  f.restart();
  const state = await f.tick();
  assert.equal(state.job!.status, 'review');
  assert.equal(state.job!.pending?.text, o.text);
  assert.equal(f.orders.length, 1);
});

for (const mode of ['maker', 'rpi'] as const) test(mode + ' 新租约先于旧 UID 锁释放，重取锁后才可核对撤单', async t => {
  const f = await interrupted(t, mode);
  f.flags.lockHeld = true;
  f.restart();
  assert.equal((await f.tick()).job!.status, 'review');
  assert.deepEqual(f.canceled, []);
  f.flags.lockHeld = false;
  await f.tick(5000);
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(f.orders.length, 1);
  assert.equal(f.maker().terminal, true);
});

test('第三次才确认活单仍要撤单并查终态', async t => {
  const f = await interrupted(t);
  f.flags.misses = 2;
  f.flags.onAccount = () => { f.flags.onAccount = () => {}; throw new Error('open orders unavailable'); };
  f.restart();
  const state = await f.tick();
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(state.job!.pending, null);
  assert.equal(state.job!.status, 'paused');
});

test('停止后撤单受理但仍有成交，核实即对冲一次，重启结清不恢复原计划', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.ackOnly = true;
  f.flags.onSleep = async () => { await f.control('stop'); };
  f.flags.onCancel = () => f.fill(f.maker(), '2');
  const pending = await f.tick();
  assert.equal(pending.job!.status, 'review');
  assert.ok(pending.job!.pending);
  assert.equal(pending.job!.done, '2');
  assert.equal(pending.job!.koruPlanBasis?.shortCheck?.sentAt, f.orders[1].at);
  assert.equal(pending.job!.koruPlanBasis?.short, undefined);
  assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['RPI', '10'], ['IOC', '2']]);
  f.flags.ackOnly = false;
  f.restart();
  const stopped = await f.tick();
  assert.equal(stopped.job!.status, 'stopped');
  await assert.rejects(f.control('resume', { uid: '42', remaining: '8', revision: stopped.revision, mode: 'rpi' }), /不能执行/);
  assert.equal(f.orders.length, 2);
});

test('撤单仅受理期间的新逐笔按原单核实后立即对冲，不等待撤单重试', async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'maker' });
  x.ackOnly = true;
  const order: string[] = [];
  x.onSleep = async () => { await f.control('stop'); };
  x.onCancel = () => {
    order.push('cancel');
    if (f.canceled.length > 1) { x.ackOnly = false; return; }
    const o = f.maker();
    f.fill(o, '2');
    x.notify({ user_id: '42', order_id: o.id, transaction_id: '7', qty: '2', price: o.price, create_time: String(o.at) }, true);
  };
  x.placing = o => { if (o.tif === 'IOC') order.push('IOC ' + o.qty); };
  const s = await f.tick();
  assert.deepEqual(order, ['cancel', 'IOC 2', 'cancel']);
  assert.equal(s.job!.status, 'stopped');
  assert.equal(s.job!.done, '2');
});

for (const stage of ['initial', 'retry', 'retry-push', 'last-lookup', 'last-miss']) {
  test('撤单未核清也要及时对冲原号已核实的增量，拒绝重复追单 ' + stage, async t => {
    const f = await fixture(t), x = f.flags;
    await f.start({ mode: 'maker' });
    x.ackOnly = true;
    let release!: () => void, reads = 0, inflight = 0, peak = 0;
    const slowAck = new Promise<void>(resolve => { release = resolve; });
    x.onSleep = async () => { await f.control('stop'); };
    const fill = () => {
      const o = f.maker();
      f.fill(o, '2');
      const trade = { user_id: '42', order_id: o.id, transaction_id: '9', qty: '2', price: o.price, create_time: String(o.at) };
      x.notify(trade, true);
      x.notify(trade, true);
    };
    x.beforeCancelAck = async () => {
      peak = Math.max(peak, ++inflight);
      if (f.canceled.length === 1 && stage === 'initial') { fill(); await slowAck; }
      if (f.canceled.length === 2 && stage === 'retry') await slowAck;
      if (f.canceled.length === 2 && stage === 'retry-push') { fill(); await slowAck; }
      inflight--;
    };
    x.beforeLookup = async () => {
      if (!f.canceled.length) return;
      reads++;
      if ((stage === 'retry' && reads === 2) || (stage === 'last-lookup' && reads === 5)) fill();
      if (stage === 'last-miss' && reads === 5) { fill(); x.misses = 1; }
    };
    const tick = f.tick();
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['POC', '10'], ['IOC', '2']]);
      if (!stage.startsWith('last-')) assert.equal(inflight, 1);
    } finally { release(); await tick; }
    const s = await tick;
    assert.equal(peak, 1);
    assert.equal(inflight, 0);
    assert.equal(f.canceled.length, 3);
    assert.equal(s.job!.status, 'review');
    assert.equal(s.job!.pending?.text, f.maker().text);
    assert.equal(s.job!.done, '2');
    assert.equal(f.orders.length, 2);
  });
}

test('同毫秒旧终态到达时有新逐笔，保留原号核实末笔 4 股', async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'maker' });
  x.placing = o => { if (o.tif === 'POC') f.fill(o, '6'); };
  x.onSleep = async () => {
    const o = f.maker();
    f.fill(o, '6', true);
    x.report = snapshot => {
      x.report = current => current;
      f.fill(o, '10', true);
      x.notify({ user_id: '42', order_id: o.id, transaction_id: '123', qty: '4', price: o.price, create_time: String(o.at) }, true);
      return snapshot;
    };
  };
  const end = await f.tick();
  assert.equal(end.job!.status, 'completed');
  assert.equal(end.job!.batches, 1);
  assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['POC', '10'], ['IOC', '6'], ['IOC', '4']]);
});

test('上一笔 IOC 期间新增的成交立即核实，慢撤单不阻塞第二笔对冲', async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'rpi' });
  let release!: () => void;
  const slowAck = new Promise<void>(resolve => { release = resolve; });
  x.onSleep = async () => { await f.control('stop'); };
  x.beforeCancelAck = async () => { f.fill(f.maker(), '2'); await slowAck; };
  x.placing = placed => {
    if (placed.tif !== 'IOC' || f.orders.length !== 2) return;
    const o = f.maker();
    f.fill(o, '5');
    x.notify({ user_id: '42', order_id: o.id, executed_qty: '5', update_time: String(o.at) }, false);
  };
  const tick = f.tick();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['RPI', '10'], ['IOC', '2'], ['IOC', '3']]);
    assert.equal(f.service.readonlyState().job!.done, '5');
  } finally { release(); await tick; }
  assert.equal((await tick).job!.status, 'stopped');
  assert.deepEqual(f.canceled, ['1']);
});

for (const during of ['ack', 'push']) test('末轮查到旧活单时仍核实在途撤单与新成交 ' + during, async t => {
  const f = await fixture(t), x = f.flags;
  await f.start({ mode: 'maker' });
  x.ackOnly = true;
  let release!: () => void, reads = 0;
  const slowAck = new Promise<void>(resolve => { release = resolve; });
  x.onSleep = async () => { await f.control('stop'); };
  function push(qty: string) {
    const o = f.maker();
    f.fill(o, qty);
    x.notify({ user_id: '42', order_id: o.id, executed_qty: qty, update_time: String(o.at) }, false);
  }
  x.beforeCancelAck = async () => {
    if (f.canceled.length === 3) { push('0.1'); await slowAck; }
  };
  x.report = snapshot => {
    if (snapshot.venue !== 'GATE' || !f.canceled.length) return snapshot;
    reads++;
    if (reads === 4) push('0.2');
    if (reads === 5) {
      if (during === 'push') push('3');
      else { f.fill(f.maker(), '3', true); release(); } // DELETE completes while this stale GET returns.
    }
    return snapshot;
  };
  const tick = f.tick();
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.ok(reads >= 6 && reads <= 8, '核实新量或撤单回执，不无限查单。实际 ' + reads);
    assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['POC', '10'], ['IOC', '3']]);
  } finally { f.fill(f.maker(), '3', true); release(); await tick; }
  const end = await tick;
  assert.equal(end.job!.status, 'stopped');
  assert.equal(end.job!.pending, null);
  assert.deepEqual(end.owned, { GATE: '3', BINANCE: '-3', OKX: '0' });
  assert.equal(f.canceled.length, 3);
  assert.equal(f.orders.length, 2);
});

for (const phase of ['live', 'recovery', 'late']) test('撤单回包同号异原号禁止重撤和结清，跨重启保留 ' + phase, async t => {
  const f = phase === 'recovery' ? await interrupted(t, 'maker') : await fixture(t);
  const x = f.flags;
  if (phase === 'recovery') f.restart();
  else {
    await f.start({ mode: 'maker' });
    x.onSleep = async () => { await f.control('stop'); };
  }
  x.cancelConflict = true;
  let release!: () => void;
  const slowAck = new Promise<void>(resolve => { release = resolve; });
  if (phase === 'late') x.beforeCancelAck = async () => {
    f.fill(f.maker(), '2', true);
    await slowAck;
  };
  const tick = f.tick();
  try {
    if (phase === 'late') {
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.deepEqual(f.orders.map(o => o.tif), ['POC', 'IOC']);
      assert.equal(f.service.readonlyState().job!.pending?.text, f.maker().text);
    }
  } finally { release(); await tick; }
  const s = await tick;
  assert.equal(s.pendingConflict, true);
  assert.equal(s.job!.status, 'review');
  assert.equal(s.job!.pending?.text, f.maker().text);
  x.cancelConflict = false;
  f.fill(f.maker(), f.maker().filled, true);
  f.restart();
  const recovered = await f.tick();
  assert.equal(recovered.pendingConflict, true);
  assert.equal(recovered.job!.pending?.text, f.maker().text);
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(f.orders.length, phase === 'late' ? 2 : 1);
});

test('撤单超时没有身份冲突，核实原单后仍可串行撤余', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.onSleep = async () => { await f.control('stop'); };
  f.flags.beforeCancelAck = async () => { if (f.canceled.length === 1) throw new Error('timeout'); };
  const end = await f.tick();
  assert.equal(end.pendingConflict, false);
  assert.equal(end.job!.status, 'stopped');
  assert.deepEqual(f.canceled, ['1', '1']);
});

test('第三次撤单才有成交，末笔只对冲一次，IOC 未足不追单', async t => {
  for (const qty of ['2', '1']) {
    const f = await fixture(t);
    await f.start();
    f.flags.ackOnly = true;
    f.flags.ioc = qty;
    f.flags.onSleep = async () => { await f.control('stop'); };
    f.flags.onCancel = () => {
      if (f.canceled.length !== 3) return;
      f.fill(f.maker(), '2');
      f.flags.ackOnly = false;
    };
    const state = await f.tick();
    assert.deepEqual(f.canceled, ['1', '1', '1']);
    assert.deepEqual(f.orders.map(o => [o.tif, o.qty]), [['RPI', '10'], ['IOC', '2']]);
    assert.equal(state.job!.done, qty);
    assert.equal(state.job!.status, qty === '2' ? 'stopped' : 'review');
  }
});

test('累计成交同时出现 Gate 反向或超出本张最大量的快照，立即拦截 IOC', async t => {
  for (const abnormal of ['-3', '11']) {
    const f = await fixture(t);
    await f.start();
    f.flags.placing = o => {
      if (o.tif !== 'RPI') return;
      f.fill(o, '2');
      f.flags.onAccount = () => {
        f.fill(o, '4');
        f.a.positions.GATE = abnormal;
        f.flags.onAccount = () => { f.a.positions.GATE = '4'; };
      };
    };
    const state = await f.tick();
    assert.equal(f.orders.length, 1);
    assert.equal(state.job!.status, 'review');
    assert.deepEqual(f.canceled, ['1']);
  }
});

test('同号异 text 的推送无论在 ACK 前后都不得按该号撤单或结清', async t => {
  for (const early of [true, false]) {
    const f = await fixture(t);
    await f.start();
    const notify = (o: Order) => f.flags.notify({ user_id: '42', symbol: 'GATE_FUTURE_KORU_USDT',
      order_id: o.id, text: 'foreign', transaction_id: '88', qty: '2', price: o.price,
      create_time: String(f.flags.now) }, true);
    if (early) f.flags.placing = notify;
    else f.flags.beforeLookup = async () => notify(f.maker());
    const state = await f.tick();
    assert.deepEqual(f.canceled, []);
    assert.equal(state.pendingConflict, true);
    assert.ok(state.job!.pending);
    assert.equal(state.job!.status, 'review');
    assert.equal(f.orders.length, 1);
  }
});

for (const kind of ['同号异 text', '仅号正成交']) {
  test('ACK 前已结束的页面读取保留' + kind, async t => {
    const f = await fixture(t);
    await f.start();
    let before: string | null | undefined;
    f.flags.beforeAck = async o => {
      if (o.tif !== 'RPI') return;
      f.flags.page = kind === '同号异 text'
        ? { orders: [{ ...o, text: 'foreign' }], trades: [] }
        : { orders: [], trades: [{ id: '88', orderId: o.id, venue: o.venue, side: o.side, qty: '2', price: o.price, at: o.at }] };
      try { before = (await f.state()).pendingId; }
      finally { f.flags.page = null; }
      if (kind === '同号异 text') f.fill(o, '2');
      else f.fill(o, '0', true);
    };
    const state = await f.tick();
    assert.equal(before, null);
    assert.equal(state.job!.status, 'review');
    assert.equal(state.job!.pending?.text, f.maker().text);
    assert.equal(state.job!.done, '0');
    assert.deepEqual(f.canceled, []);
    assert.equal(f.orders.length, 1);
    if (kind === '同号异 text') assert.equal(state.pendingConflict, true);
    else assert.equal(state.pendingFill, '2');
  });
}

test('人工核对在途时关停，保留写租约和锁直到原号撤核', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.ackOnly = true;
  f.flags.onSleep = async () => { await f.control('pause'); };
  assert.equal((await f.tick()).job!.status, 'review');
  f.canceled.length = 0;
  f.flags.ackOnly = false;
  let started!: () => void, unblock!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const proceed = new Promise<void>(resolve => { unblock = resolve; });
  f.flags.beforeLookup = async () => { started(); await proceed; };
  const command = assert.rejects(f.control('reconcile'), /服务正在停止/);
  await entered;
  let drained = false;
  const running = f.service.run({ stopped: () => false, notReady: () => null, pause: async () => {} }).then(() => { drained = true; });
  f.service.beginStop();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  unblock();
  await Promise.all([command, running]);
  assert.deepEqual(f.canceled, ['1']);
  assert.equal(f.maker().terminal, true);
});

test('先出现非本任务 OKX 持仓，即使下一读恢复也不能继续开空', async t => {
  const f = await fixture(t);
  await f.start();
  f.flags.placing = o => {
    if (o.tif !== 'RPI') return;
    f.fill(o, '2');
    f.flags.onAccount = () => {
      f.a.positions.OKX = '-3';
      f.flags.onAccount = () => { f.a.positions.OKX = '0'; };
    };
  };
  assert.equal((await f.tick()).job!.status, 'review');
  assert.equal(f.orders.length, 1);
  assert.deepEqual(f.canceled, ['1']);
});

for (const leg of ['RPI', 'IOC', 'foreign']) {
  test('仅有交易所号的早到推送与迟到 ACK 按意图隔离 ' + leg, async t => {
    const f = await fixture(t);
    await f.start();
    f.flags.placing = o => {
      if (leg === 'IOC' && o.tif === 'RPI') return f.fill(o, '10');
      f.flags.notify({ user_id: '42', symbol: o.venue + '_FUTURE_KORU_USDT',
        order_id: leg === 'foreign' ? '9999' : o.id, transaction_id: '88', qty: '2', price: o.price || '10.01',
        create_time: String(f.flags.now) }, true);
      f.fill(o, '0', true);
    };
    const state = await f.tick();
    assert.equal(state.job!.done, '0');
    if (leg === 'foreign') {
      assert.equal(state.job!.status, 'paused');
      assert.equal(state.job!.pending, null);
    } else {
      assert.equal(state.job!.status, 'review');
      assert.equal(leg === 'IOC' ? state.iocFill : state.pendingFill, '2');
      assert.equal((leg === 'IOC' ? state.job!.ioc : state.job!.pending)?.tif, leg);
    }
  });
}

test('已有归属配对持仓发起 RPI 继续开仓：1s 跟踪、增量对冲、跨重启恢复及合并跨档自动撤单', async t => {
  const f = await fixture(t, { autoResume: false });
  // 1. 首次空仓 RPI 开仓 10 股完成
  await f.start({ qty: '10', slice: '10' });
  f.flags.placing = o => { if (o.tif === 'RPI') f.fill(o, '10'); };
  const first = await f.tick();
  assert.equal(first.job!.status, 'completed');
  assert.equal(first.job!.startOwned, undefined);
  assert.deepEqual(first.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });

  // 2. 在已有 10 股基础上继续 RPI 开仓 10 股（每批 5 股），先经过 1s trackMaker 再分两次成交对冲
  await f.start({ qty: '10', slice: '5' });
  assert.equal((await f.state()).job!.startOwned, '10');
  let sleeps = 0;
  f.flags.placing = () => {};
  f.flags.onSleep = async () => {
    sleeps++;
    if (sleeps === 2) f.fill(f.maker(), '2');
    else if (sleeps === 3) f.fill(f.maker(), '5');
  };
  const batch1 = await f.tick();
  assert.ok(sleeps >= 3);
  assert.equal(batch1.job!.status, 'running');
  assert.equal(batch1.job!.done, '5');
  assert.equal(batch1.job!.startOwned, '10');
  assert.deepEqual(batch1.owned, { GATE: '15', BINANCE: '-15', OKX: '0' });

  // 3. 第二批撤单仅受理且 IOC 未知，跨重启恢复后准确落账至 done=7、owned=17
  f.flags.onSleep = async () => {};
  f.flags.placing = o => { if (o.tif === 'RPI') f.fill(o, '2'); };
  f.flags.ackOnly = f.flags.iocUnknown = true;
  const pending = await f.tick(3000);
  assert.equal(pending.job!.status, 'review');
  assert.equal(pending.job!.startOwned, '10');
  f.restart();
  f.flags.ackOnly = f.flags.iocUnknown = false;
  const recovered = await f.tick();
  assert.equal(recovered.job!.status, 'paused');
  assert.equal(recovered.job!.done, '7');
  assert.equal(recovered.job!.startOwned, '10');
  assert.deepEqual(recovered.owned, { GATE: '17', BINANCE: '-17', OKX: '0' });

  // 4. 恢复剩余 3 股，挂单期间合并仓位（20 股 = 200 USDT）触发 Gate 风险档位收紧，1s trackMaker 自动撤单
  await f.control('resume', { uid: '42', remaining: '3', revision: recovered.revision, mode: 'rpi' });
  const beforeOrders = f.orders.length;
  f.flags.placing = () => {};
  let trackSleeps = 0;
  f.flags.onSleep = async () => {
    trackSleeps++;
    if (trackSleeps === 1) {
      f.a.risks.GATE = [
        { min: '0', max: '150', leverage: '10', maintenance: '0.01', deduction: '0' },
        { min: '150', max: '999999', leverage: '5', maintenance: '0.02', deduction: '1.5' },
      ];
    }
  };
  const withdrawn = await f.tick(3000);
  assert.equal(withdrawn.job!.status, 'paused', withdrawn.job!.message);
  assert.match(withdrawn.job!.message, /风险档位|杠杆/);
  assert.equal(withdrawn.job!.done, '7');
  assert.equal(f.orders.length, beforeOrders + 1);
  assert.equal(f.maker().terminal, true);
  assert.equal(f.maker().filled, '0');
  assert.deepEqual(withdrawn.owned, { GATE: '17', BINANCE: '-17', OKX: '0' });
});

for (const mode of ['maker', 'rpi'] as const) test(mode + ' 残腿一键平衡的 FOK 失联委托走 FOK 核对，不撤错原单', async t => {
  const f = await fixture(t);
  // Gate maker fills 4 shares, Binance IOC fills 0 (cancelled) => review with residual 4 shares + pendingHedge
  f.flags.ioc = '0';
  f.flags.placing = o => {
    if (o.tif === (mode === 'maker' ? 'POC' : 'RPI')) f.fill(o, '4', true);
  };
  await f.start({ mode, qty: '4', slice: '4', spreadBps: '-50' });
  const review = await f.tick();
  assert.equal(review.job!.status, 'review');
  assert.deepEqual(review.owned, { GATE: '4', BINANCE: '0', OKX: '0' });
  assert.ok(review.job!.pendingHedge);
  assert.equal(review.job!.pendingHedge!.gateFilled, '4');

  // This order reduces Gate, regardless of the opening maker it repairs.
  f.flags.balanceCapacity = false;
  const bp = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10' }, 'session');
  assert.equal(bp.venue, 'GATE');
  assert.equal(bp.side, 'SELL');
  assert.equal(bp.qty, '4');
  assert.equal(bp.reduceOnly, true);

  let cancelCalled = 0;
  f.flags.onCancel = () => { cancelCalled++; };
  f.flags.placing = o => {
    if (o.text.startsWith('koru-br-')) f.fill(o, '4', true);
  };
  f.flags.postLost = true;
  f.flags.noDetail = true;
  const receipt = await f.command('balance', { previewId: bp.previewId });
  assert.match(receipt.message, /未确认|待核对/);
  const stuck = await f.state();
  assert.equal(stuck.job!.status, 'review');
  assert.equal(stuck.job!.pending?.tif, 'FOK');
  assert.ok(stuck.job!.pending?.text.startsWith('koru-br-'));

  // The balance FOK must not be treated as a live Gate maker.
  await f.tick(30_000);
  assert.equal(cancelCalled, 0);
  assert.equal(f.canceled.length, 0);

  // Restore lookup -> FOK reconcile settles the balance order cleanly to paused (flat)
  f.flags.postLost = false;
  f.flags.noDetail = false;
  await f.control('reconcile');
  const clean = await f.state();
  assert.equal(clean.job!.pending, null);
  assert.equal(clean.job!.pendingHedge, null);
  assert.deepEqual(clean.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  assert.equal(clean.job!.status, 'paused');
});

for (const mode of ['maker', 'rpi'] as const) {
  for (const action of ['open', 'close'] as const) test(mode + ' 一键平衡补齐空腿不重复计批 ' + action, async t => {
    const f = await fixture(t), x = f.flags;
    const size = { mode, qty: '4', slice: '4', spreadBps: '-50' };
    x.placing = o => { if (o.venue === 'GATE' || o.tif === 'FOK') f.fill(o, '4', true); };
    if (action === 'close') {
      await f.start(size);
      assert.equal((await f.tick()).job!.status, 'completed');
    }
    x.ioc = '0';
    await f.start({ ...size, action });
    const review = await f.tick();
    assert.equal(review.job!.status, 'review');
    assert.equal(review.job!.batches, 1);
    x.balanceCapacity = action === 'open';
    const bp = await f.service.balancePreview({ strategy: action === 'open' ? 'hedge' : 'reduce', slippageBps: '10' }, 'session');
    assert.equal(bp.venue, 'BINANCE');
    assert.equal(bp.reduceOnly, action === 'close');
    await f.command('balance', { previewId: bp.previewId });
    const result = await f.state();
    assert.equal(result.job!.done, '4');
    assert.equal(result.job!.batches, 1);
    assert.equal(result.job!.pendingHedge, null);
    assert.deepEqual(result.owned, action === 'open' ? { GATE: '4', BINANCE: '-4', OKX: '0' } : flat());
  });
}

for (const mode of ['maker', 'rpi'] as const) test(mode + ' 残腿补对冲须显式确认原模式，补齐后暂停且不重复累加批次', async t => {
  const f = await fixture(t, { autoResume: false });
  f.flags.ioc = '0';
  f.flags.placing = o => {
    if (o.tif === (mode === 'maker' ? 'POC' : 'RPI')) f.fill(o, '4', true);
  };
  await f.start({ mode, qty: '10', slice: '4', spreadBps: '-50' });
  const review = await f.tick();
  assert.equal(review.job!.status, 'review');
  assert.equal(review.job!.batches, 1);
  assert.deepEqual(review.owned, { GATE: '4', BINANCE: '0', OKX: '0' });

  await f.tick(60_000);
  assert.equal(f.orders.length, 2, '未确认前不自动改发 FOK');
  await assert.rejects(f.control('resume-hedge', {
    uid: '42', residualQty: '4', revision: review.revision, mode: mode === 'maker' ? 'rpi' : 'maker',
  }), /重新确认执行模式/);
  await assert.rejects(
    f.control('resume-hedge', { uid: '42', residualQty: '4', revision: review.revision }),
    /重新确认执行模式/,
  );
  await assert.rejects(
    f.control('resume-hedge', { uid: '42', residualQty: '4', revision: review.revision, mode: 'fok' }),
    /重新确认执行模式/,
  );

  // Explicit repair uses the same batch and never reopens the maker.
  f.flags.placing = o => {
    if (o.text.startsWith('koru-h-')) f.fill(o, '4', true);
  };
  await f.control('resume-hedge', { uid: '42', residualQty: '4', revision: review.revision, mode });
  const hedged = await f.tick();
  assert.equal(hedged.job!.status, 'paused');
  const repair = f.orders.at(-1)!;
  assert.equal(repair.tif, 'FOK');
  assert.ok(repair.text.startsWith('koru-h-' + f.maker().text.slice(7) + '-'));
  assert.equal(hedged.job!.done, '4');
  assert.equal(hedged.job!.batches, 1);
  assert.equal(hedged.job!.pendingHedge, null);
  assert.deepEqual(hedged.owned, { GATE: '4', BINANCE: '-4', OKX: '0' });
  const ordersAfterHedge = f.orders.length;
  await f.tick(60_000);
  assert.equal(f.orders.length, ordersAfterHedge, '挂单模式补齐残腿暂停后不应自动开启下一笔 RPI 挂单');
});

test('OKX 撤后逆向行情仍按保护限价拒单保留残腿，Binance 仅因深度或保证金不足停机并支持动态 maxMarket 分片市价对冲', async t => {
  // 1. OKX contrast: adverse bid move still blocks IOC hedge and leaves residual in review
  const okx = await fixture(t);
  okx.flags.supportRpi = true;
  await okx.start({ mode: 'rpi', short: 'OKX' });
  let once = true;
  okx.flags.onSleep = async () => {
    if (!once) return;
    once = false;
    okx.flags.bid = '9.98';
  };
  okx.flags.onCancel = () => okx.fill(okx.maker(), '2');
  const okxState = await okx.tick();
  assert.equal(okxState.job!.status, 'review');
  assert.equal(okx.orders.length, 1);
  assert.deepEqual(okxState.owned, { GATE: '2', BINANCE: '0', OKX: '0' });

  // 2. Binance dynamic maxMarket shrink: splits a single 10-share fill into two MARKET orders (6 + 4)
  const split = await fixture(t);
  split.flags.supportRpi = false;
  split.flags.placing = o => { if (o.venue === 'GATE') split.fill(o, '10', true); };
  split.flags.onShort = async q => ({ ...q, rule: { ...q.rule!, maxMarket: '6' } });
  await split.start({ mode: 'maker', qty: '10', slice: '10' });
  const splitDone = await split.tick();
  assert.equal(splitDone.job!.status, 'completed');
  assert.equal(splitDone.job!.done, '10');
  assert.deepEqual(splitDone.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  const hedges = split.orders.filter(o => o.venue === 'BINANCE');
  assert.deepEqual(hedges.map(o => [o.orderType, o.tif, o.price, o.qty]), [
    ['MARKET', 'IOC', '', '6'],
    ['MARKET', 'IOC', '', '4'],
  ]);
  assert.notEqual(hedges[0].text, hedges[1].text);

  // 2b. Binance dynamic maxMarket severe shrink hits maxSlices = 8 cap and stops to review with 2-share pendingHedge
  const capped = await fixture(t);
  capped.flags.supportRpi = false;
  capped.flags.placing = o => { if (o.venue === 'GATE') capped.fill(o, '10', true); };
  capped.flags.onShort = async q => ({ ...q, rule: { ...q.rule!, maxMarket: '1' } });
  await capped.start({ mode: 'maker', qty: '10', slice: '10' });
  const capReview = await capped.tick();
  assert.equal(capReview.job!.status, 'review');
  const capHedges = capped.orders.filter(o => o.venue === 'BINANCE');
  assert.equal(capHedges.length, 8);
  assert.equal(new Set(capHedges.map(o => o.text)).size, 8);
  assert.ok(capHedges.every(o => o.orderType === 'MARKET' && o.tif === 'IOC' && o.price === '' && o.qty === '1'));
  assert.deepEqual(capReview.owned, { GATE: '10', BINANCE: '-8', OKX: '0' });
  assert.equal(capReview.job!.pendingHedge?.gateFilled, '2');

  // 3. Binance post-fill depth exhaustion stops to review with pendingHedge (never sends blind MARKET into empty book)
  const thin = await fixture(t);
  thin.flags.supportRpi = false;
  thin.flags.placing = o => { if (o.venue === 'GATE') thin.fill(o, '4', true); };
  thin.flags.onShort = async q => ({ ...q, bids: [['9.98', '1']] });
  await thin.start({ mode: 'maker', qty: '4', slice: '4' });
  const thinReview = await thin.tick();
  assert.equal(thinReview.job!.status, 'review');
  assert.equal(thin.orders.length, 1);
  assert.ok(thinReview.job!.pendingHedge);
  assert.equal(thinReview.job!.pendingHedge!.gateFilled, '4');
});

test('跨版本兼容恢复：升级前遗留的 Binance LIMIT/IOC 未决对冲单重启后仍可按原单核实结清', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '2', true); };
  f.flags.iocUnknown = true;
  await f.start({ mode: 'maker', qty: '2', slice: '2' });
  const stuck = await f.tick();
  assert.ok(stuck.job!.ioc);
  // Rewrite persisted ledger + order fixture to simulate a pre-upgrade LIMIT/IOC order on BINANCE
  f.service.close();
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  const legacyPrice = '10.01';
  try {
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
    delete raw.job.ioc.orderType;
    raw.job.ioc.price = legacyPrice;
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { db.close(); }
  const bnOrder = f.orders.find(o => o.venue === 'BINANCE')!;
  delete bnOrder.orderType;
  bnOrder.price = legacyPrice;
  bnOrder.average = legacyPrice;
  f.flags.iocUnknown = false;
  f.restart();
  const recovered = await f.tick();
  assert.equal(recovered.job!.status, 'completed');
  assert.equal(recovered.job!.done, '2');
  assert.equal(recovered.job!.ioc, null);
  assert.deepEqual(recovered.owned, { GATE: '2', BINANCE: '-2', OKX: '0' });
});

test('实盘升级解困：v0.318.2 遗留 MARKET 冲突（pendingIdentityConflict=true）自动巡检与普通核对不解除，经 resolve-conflict 两次实仓复核后结清', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '10', true); };
  f.flags.iocUnknown = true;
  await f.start({ mode: 'maker', qty: '1000', slice: '10' });
  const initial = await f.tick();
  assert.ok(initial.job?.ioc);
  const jobId = initial.job!.id;
  const iocText = initial.job!.ioc!.text;

  // Rewrite SQLite ledger to exact live v0.318.2 stuck payload (e3db1e95-... shape)
  f.service.close();
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  const liveOrderId = '2245190878260224';
  const tradeAt = f.flags.now;
  try {
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.owned = { GATE: '185.8', BINANCE: '-175.8', OKX: '0' };
    raw.inBatch = true;
    raw.job.status = 'review';
    raw.job.done = '0';
    raw.job.startOwned = '175.8';
    raw.job.batches = 1;
    raw.job.pending = null;
    raw.job.ioc = {
      venue: 'BINANCE', orderType: 'MARKET', tif: 'IOC', text: iocText,
      price: '', qty: '10', side: 'SELL', reduceOnly: false,
    };
    raw.iocEvidence = {
      pendingId: liveOrderId,
      pendingFill: '10',
      pendingUpdate: tradeAt,
      pendingPositive: true,
      pendingConflict: true,
      pendingIdentityConflict: true,
      pendingTrades: {
        'trade-2245190878261248': { orderId: liveOrderId, at: tradeAt, tradeId: '2245190878261248', tradePrice: '6.24', filled: '0.81', positive: true },
        'trade-2245190878262016': { orderId: liveOrderId, at: tradeAt, tradeId: '2245190878262016', tradePrice: '6.24', filled: '9.19', positive: true },
      },
      pendingAliases: [],
      orderEvidence: true,
      pendingReads: 0,
    };
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { db.close(); }

  // Match real exchange state: Gate 185.8, Binance -185.8, OKX 0, and clean normalized MARKET order
  f.a.positions = { GATE: '185.8', BINANCE: '-185.8', OKX: '0' };
  f.a.positionVersion = 'pv-live-1';
  const bn = f.orders.find(o => o.venue === 'BINANCE')!;
  Object.assign(bn, {
    id: liveOrderId, text: iocText, orderType: 'MARKET', tif: 'IOC', price: '',
    qty: '10', filled: '10', average: '6.24', status: 'FILLED', terminal: true, at: tradeAt,
    fee: '0.01092', feeCoin: 'USDT',
  });
  f.flags.iocUnknown = false;

  f.restart();
  // 1. Background tick must never silently clear pendingConflict
  const afterTick = await f.tick();
  assert.equal(afterTick.job!.status, 'review');
  assert.equal(afterTick.iocConflict, true);
  assert.ok(afterTick.job!.ioc);
  assert.ok(afterTick.conflictHandoffAfter && afterTick.conflictHandoffAfter > afterTick.now);

  // 2. Normal reconcile must still refuse conflicted order
  await assert.rejects(f.control('reconcile'), /不符/);

  // 3. Explicit resolve-conflict settles cleanly after 3s double-read + atomic executions write
  const reqId = randomUUID();
  const payload = {
    requestId: reqId, confirm: true, jobId, action: 'resolve-conflict',
    slot: 'ioc', pendingText: iocText, uid: '42', revision: afterTick.revision,
    expectedGate: '185.8', expectedBinance: '-185.8', expectedOkx: '0', positionVersion: 'pv-live-1',
  };
  const receipt = await f.service.command('control', payload, 'session');
  assert.match(receipt.message, /已人工核实并结清冲突委托/);

  const settled = await f.state();
  assert.equal(settled.job!.status, 'paused');
  assert.equal(settled.job!.ioc, null);
  assert.equal(Boolean(settled.iocConflict), false);
  assert.equal(settled.job!.done, '10');
  assert.equal(settled.job!.startOwned, '175.8');
  assert.deepEqual(settled.owned, { GATE: '185.8', BINANCE: '-185.8', OKX: '0' });
  assert.equal(settled.job!.lastOrders[0].id, liveOrderId);
  assert.equal(settled.job!.lastOrders[0].price, '');
  assert.equal(settled.job!.lastOrders[0].average, '6.24');

  // Verify ledger.inBatch=false and executions table atomically received the settled order
  const checkDb = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const ledgerRow = JSON.parse(String(checkDb.prepare('SELECT payload FROM ledger').get()!.payload));
    assert.equal(ledgerRow.inBatch, false);
    const row = checkDb.prepare('SELECT text, jobId, payload FROM executions WHERE text=?').get(iocText) as { text: string; jobId: string; payload: string } | undefined;
    assert.ok(row);
    assert.equal(row.jobId, jobId);
    const execOrder = JSON.parse(row.payload) as Order;
    assert.equal(execOrder.id, liveOrderId);
    assert.equal(execOrder.filled, '10');
    assert.equal(execOrder.price, '');
  } finally { checkDb.close(); }

  // 4. Flat cmd.hash replay returns cached receipt; tampering expectedBinance rejects with request_reused (409)
  const replayed = await f.service.command('control', payload, 'session');
  assert.deepEqual(replayed, receipt);
  await assert.rejects(
    f.service.command('control', { ...payload, expectedBinance: '-175.8' }, 'session'),
    (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'request_reused',
  );
});

test('resolve-conflict 失败路径全覆盖、部分成交转待补残腿与双槽先 pending 后 ioc 结清', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.ioc = '4';
  f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '10', true); };
  f.flags.iocUnknown = true;
  await f.start({ mode: 'maker', qty: '10', slice: '10' });
  const initial = await f.tick();
  const iocText = initial.job!.ioc!.text;
  const bn = f.orders.find(o => o.venue === 'BINANCE')!;

  // Mark iocEvidence conflicted in SQLite (simulating conflict on partial fill 4/10)
  f.service.close();
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.iocEvidence = {
      pendingId: bn.id, pendingFill: '4', pendingUpdate: bn.at,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { db.close(); }
  f.a.positionVersion = 'pv-2';
  f.flags.iocUnknown = false;
  f.restart();

  let cur = await f.state();
  assert.equal(cur.iocConflict, true);
  assert.deepEqual(f.a.positions, { GATE: '10', BINANCE: '-4', OKX: '0' });
  const baseArgs = () => ({
    slot: 'ioc', pendingText: iocText, uid: '42', revision: cur.revision,
    expectedGate: '10', expectedBinance: '-4', expectedOkx: '0', positionVersion: 'pv-2',
  });

  // Failure paths:
  // 1. Wrong text
  await assert.rejects(f.control('resolve-conflict', { ...baseArgs(), pendingText: 'wrong-text' }), /原号不符/);
  // 2. lookup returns null
  f.flags.iocUnknown = true;
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /未查到该冲突委托/);
  f.flags.iocUnknown = false;
  // 3. lookup returns non-terminal
  f.flags.report = o => ({ ...o, terminal: false, status: 'OPEN' });
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /尚未终态/);
  // 4. lookup throws OrderEvidence -> mapped to 409 precondition_failed
  f.flags.report = () => { throw new OrderEvidence(); };
  await assert.rejects(
    f.control('resolve-conflict', baseArgs()),
    (e: unknown) => e instanceof ContractError && e.status === 409 && /已有委托或成交证据/.test(e.message),
  );
  // 5. filled < pendingFill
  f.flags.report = o => ({ ...o, filled: '3' });
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /不符/);
  // 新增累计量 3 的均价反证已落盘，即使重新查到正常回报也不能复用旧确认。
  f.flags.report = o => o;
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /账户或任务状态已变化/);
  const previousRevision = cur.revision;
  cur = await f.state();
  assert.ok(cur.revision > previousRevision);
  assert.equal(cur.iocConflict, true);
  assert.equal(cur.job!.ioc?.text, iocText);
  // 6. pendingPositive && filled === '0'
  f.flags.report = o => ({ ...o, filled: '0', average: null, status: 'CANCELLED' });
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /不符/);
  f.flags.report = o => o;

  // 7. Real positions mismatch projected (e.g. phantom extra fill on Binance)
  f.a.positions.BINANCE = '-10';
  await assert.rejects(f.control('resolve-conflict', { ...baseArgs(), expectedBinance: '-10' }), /预期持仓不符/);
  f.a.positions.BINANCE = '-4';

  // 8. Non-empty openOrders blocks
  f.a.openOrders = [{ ...bn, id: 'ext-1', text: 'external', terminal: false, status: 'OPEN' }];
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /挂单/);
  f.a.openOrders = [];

  // 9. positionVersion changed blocks
  await assert.rejects(f.control('resolve-conflict', { ...baseArgs(), positionVersion: 'pv-stale' }), /持仓身份已变化/);

  // 10. Position drifts mid-3s wait
  let reads = 0;
  f.flags.onAccount = () => {
    reads++;
    if (reads === 2) f.a.positions.BINANCE = '-5';
  };
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /实仓与确认持仓不符/);
  f.flags.onAccount = () => {};
  f.a.positions.BINANCE = '-4';

  // 11. 2nd read interval < 3000ms blocks
  reads = 0;
  f.flags.onAccount = () => {
    reads++;
    if (reads === 2) f.flags.now -= 1000;
  };
  await assert.rejects(f.control('resolve-conflict', baseArgs()), /间隔不足/);
  f.flags.onAccount = () => {};
  f.flags.now += 1000;

  // 12. Valid partial-fill resolve settles ioc into review + pendingHedge (gateFilled: '6')
  const latestState = await f.state();
  await f.control('resolve-conflict', { ...baseArgs(), revision: latestState.revision });
  const partial = await f.state();
  assert.equal(partial.job!.ioc, null);
  assert.equal(Boolean(partial.iocConflict), false);
  assert.equal(partial.job!.status, 'review');
  assert.equal(partial.job!.done, '4');
  assert.deepEqual(partial.owned, { GATE: '10', BINANCE: '-4', OKX: '0' });
  assert.equal(partial.job!.pendingHedge?.gateFilled, '6');
  assert.equal(partial.job!.pendingHedge?.hedgedQty, '0');

  // Dual-slot sequential resolution: both pending and ioc conflicted -> pending MUST settle before ioc
  const f2 = await fixture(t);
  f2.flags.supportRpi = false;
  f2.flags.placing = o => { if (o.venue === 'GATE') f2.fill(o, '4', false); };
  f2.flags.ackOnly = f2.flags.iocUnknown = true;
  await f2.start({ mode: 'maker', qty: '10', slice: '10' });
  const bothStuck = await f2.tick();
  assert.ok(bothStuck.job!.pending && bothStuck.job!.ioc);
  const gateOrd = f2.orders.find(o => o.venue === 'GATE')!;
  const bnOrd = f2.orders.find(o => o.venue === 'BINANCE')!;
  // Finalize Gate maker at 10 (total 10, delta +6 from makerFilled=4) and Binance IOC at 4
  f2.fill(gateOrd, '10', true);
  f2.service.close();
  const db2 = new DatabaseSync(join(f2.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(db2.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.pendingId = gateOrd.id;
    raw.pendingFill = '4';
    raw.pendingPositive = true;
    raw.pendingConflict = true;
    raw.pendingIdentityConflict = true;
    raw.iocEvidence = {
      pendingId: bnOrd.id, pendingFill: '4', pendingUpdate: bnOrd.at,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    db2.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { db2.close(); }
  f2.flags.ackOnly = f2.flags.iocUnknown = false;
  f2.restart();

  const sBoth = await f2.state();
  assert.equal(sBoth.pendingConflict, true);
  assert.equal(sBoth.iocConflict, true);
  // Trying ioc first must fail
  await assert.rejects(f2.control('resolve-conflict', {
    slot: 'ioc', pendingText: bnOrd.text, uid: '42', revision: sBoth.revision,
    positionVersion: sBoth.account!.positionVersion,
    expectedGate: '10', expectedBinance: '-4', expectedOkx: '0',
  }), /先核清 Gate 挂单/);

  // Resolving pending first succeeds (Binance -4 lies within [0, -4])
  await f2.control('resolve-conflict', {
    slot: 'pending', pendingText: gateOrd.text, uid: '42', revision: sBoth.revision,
    positionVersion: sBoth.account!.positionVersion,
    expectedGate: '10', expectedBinance: '-4', expectedOkx: '0',
  });
  const afterGate = await f2.state();
  assert.equal(afterGate.job!.pending, null);
  assert.ok(afterGate.job!.ioc);
  assert.equal(afterGate.job!.status, 'review');
  assert.deepEqual(afterGate.owned, { GATE: '10', BINANCE: '0', OKX: '0' });

  // Now resolving ioc succeeds with strict 3-venue equality and leaves 6-share residual
  await f2.control('resolve-conflict', {
    slot: 'ioc', pendingText: bnOrd.text, uid: '42', revision: afterGate.revision,
    positionVersion: afterGate.account!.positionVersion,
    expectedGate: '10', expectedBinance: '-4', expectedOkx: '0',
  });
  const afterBoth = await f2.state();
  assert.equal(afterBoth.job!.ioc, null);
  assert.equal(afterBoth.job!.status, 'review');
  assert.deepEqual(afterBoth.owned, { GATE: '10', BINANCE: '-4', OKX: '0' });
  assert.equal(afterBoth.job!.done, '4');
  assert.equal(afterBoth.job!.pendingHedge?.gateFilled, '6');
});

test('handoff-conflict 须全部未决冲突、满 120 秒且两次 3 秒空仓无挂单，永久停止并不伪造委托成交记录', async t => {
  const f = await fixture(t);
  f.flags.supportRpi = false;
  f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, '10', true); };
  f.flags.iocUnknown = true;
  await f.start({ mode: 'maker', qty: '10', slice: '10' });
  const initial = await f.tick();
  const iocText = initial.job!.ioc!.text;
  const bn = f.orders.find(o => o.venue === 'BINANCE')!;

  f.service.close();
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(db.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.iocEvidence = {
      pendingId: bn.id, pendingFill: '10', pendingUpdate: f.flags.now,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    db.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { db.close(); }
  f.restart();

  const before = await f.state();
  const beforeLastOrdersLen = before.job!.lastOrders.length;
  assert.ok(before.conflictHandoffAfter);

  // 1. Before 120s cooldown -> rejected
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision: before.revision, iocText }), /120 秒/);

  // 2. After 120s but still non-flat -> rejected
  f.flags.now = before.conflictHandoffAfter! + 1000;
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision: before.revision, iocText }), /全部平仓/);

  // 3. Flattened externally, but openOrders non-empty -> rejected
  f.a.positions = flat();
  f.a.openOrders = [{ ...bn, id: 'ext-2', text: 'ext', terminal: false, status: 'OPEN' }];
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision: before.revision, iocText }), /挂单/);
  f.a.openOrders = [];

  // 外部全平已否决首仓身份，未决原号与成交进度不动，旧版本不得继续交接。
  const observed = f.service.readonlyState();
  assert.ok(before.job!.koruPlanBasis!.firstShort?.identity);
  assert.deepEqual(observed.job!.koruPlanBasis, {
    ...before.job!.koruPlanBasis, firstShort: { text: iocText, identity: null },
  });
  assert.deepEqual(observed.job!.ioc, before.job!.ioc);
  assert.equal(observed.job!.done, before.job!.done);
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision: before.revision, iocText }), /状态已变化/);

  // 4. Wrong iocText or unexpected pendingText -> rejected
  const { revision } = await f.state();
  assert.equal(revision, observed.revision);
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision, iocText: 'wrong' }), /原号不符/);
  await assert.rejects(f.control('handoff-conflict', { uid: '42', revision, iocText, pendingText: 'extra' }), /原号不符/);

  // 5. After 120s + flat + 0 openOrders -> succeeds after 3s double-read, permanently stops, writes NO fake order
  const res = await f.control('handoff-conflict', { uid: '42', revision, iocText });
  assert.match(res.message, /外部全平并交接/);
  const done = await f.state();
  assert.equal(done.job!.status, 'stopped');
  assert.equal(done.job!.stopRequested, true);
  assert.equal(done.job!.pending, null);
  assert.equal(done.job!.ioc, null);
  assert.equal(Boolean(done.iocConflict), false);
  assert.deepEqual(done.owned, flat());
  assert.equal(done.job!.lastOrders.length, beforeLastOrdersLen);
  assert.deepEqual(f.service.busy(), []);
  const checkHandoffDb = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const ledgerRow = JSON.parse(String(checkHandoffDb.prepare('SELECT payload FROM ledger').get()!.payload));
    assert.equal(ledgerRow.inBatch, false);
  } finally { checkHandoffDb.close(); }

  // Mixed dual-slot (pending non-conflicted + ioc conflicted): conflictHandoffAfter must be null & handoff-conflict rejected
  const fMix = await fixture(t);
  fMix.flags.supportRpi = false;
  fMix.flags.placing = o => { if (o.venue === 'GATE') fMix.fill(o, '4', false); };
  fMix.flags.ackOnly = fMix.flags.iocUnknown = true;
  await fMix.start({ mode: 'maker', qty: '10', slice: '10' });
  await fMix.tick();
  fMix.service.close();
  const dbMix = new DatabaseSync(join(fMix.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(dbMix.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.iocEvidence = {
      pendingId: 'bn-mix', pendingFill: '4', pendingUpdate: fMix.flags.now,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    dbMix.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { dbMix.close(); }
  fMix.restart();
  fMix.flags.now += 200_000;
  fMix.a.positions = flat();
  const mixState = await fMix.state();
  assert.equal(mixState.conflictHandoffAfter, null);
  await assert.rejects(fMix.control('handoff-conflict', {
    uid: '42', revision: mixState.revision, pendingText: mixState.job!.pending!.text, iocText: mixState.job!.ioc!.text,
  }), /全部未决委托均处于冲突态/);
});

test('resolve-conflict 平仓双槽/全成结清、并发 revision 漂移、settle 读数过期与 handoff-conflict 间隔不足及 cmd.hash 重放防篡改', async t => {
  // 1. action: 'close' dual-slot sequential resolve (verifies close makerGap sign & BUY short leg range [projected, projected + qty])
  const fClose = await fixture(t);
  fClose.flags.supportRpi = false;
  fClose.flags.placing = o => { if (o.venue === 'GATE') fClose.fill(o, '10', true); };
  await fClose.start({ mode: 'maker', action: 'open', qty: '10', slice: '10' });
  assert.equal((await fClose.tick()).job!.status, 'completed');
  assert.deepEqual(fClose.a.positions, { GATE: '10', BINANCE: '-10', OKX: '0' });

  fClose.flags.placing = o => { if (o.venue === 'GATE') fClose.fill(o, '4', false); };
  fClose.flags.ackOnly = fClose.flags.iocUnknown = true;
  await fClose.start({ mode: 'maker', action: 'close', qty: '10', slice: '10' });
  const closeStuck = await fClose.tick();
  assert.ok(closeStuck.job!.pending && closeStuck.job!.ioc);
  const closeGate = fClose.orders.filter(o => o.venue === 'GATE').at(-1)!;
  const closeBn = fClose.orders.filter(o => o.venue === 'BINANCE').at(-1)!;
  // Gate SELL finishes at 10 (real GATE becomes 0), Binance BUY filled 4 (real BINANCE is -6, within [-10, -6])
  fClose.fill(closeGate, '10', true);
  assert.deepEqual(fClose.a.positions, { GATE: '0', BINANCE: '-6', OKX: '0' });
  fClose.service.close();
  const dbClose = new DatabaseSync(join(fClose.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(dbClose.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.pendingId = closeGate.id;
    raw.pendingFill = '4';
    raw.pendingPositive = true;
    raw.pendingConflict = true;
    raw.pendingIdentityConflict = true;
    raw.iocEvidence = {
      pendingId: closeBn.id, pendingFill: '4', pendingUpdate: closeBn.at,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    dbClose.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { dbClose.close(); }
  fClose.flags.ackOnly = fClose.flags.iocUnknown = false;
  fClose.restart();

  const sClose = await fClose.state();
  await fClose.control('resolve-conflict', {
    slot: 'pending', pendingText: closeGate.text, uid: '42', revision: sClose.revision,
    positionVersion: sClose.account!.positionVersion,
    expectedGate: '0', expectedBinance: '-6', expectedOkx: '0',
  });
  const afterCloseGate = await fClose.state();
  assert.equal(afterCloseGate.job!.pending, null);
  assert.ok(afterCloseGate.job!.ioc);
  assert.deepEqual(afterCloseGate.owned, { GATE: '0', BINANCE: '-10', OKX: '0' });

  await fClose.control('resolve-conflict', {
    slot: 'ioc', pendingText: closeBn.text, uid: '42', revision: afterCloseGate.revision,
    positionVersion: afterCloseGate.account!.positionVersion,
    expectedGate: '0', expectedBinance: '-6', expectedOkx: '0',
  });
  const afterCloseBoth = await fClose.state();
  assert.equal(afterCloseBoth.job!.ioc, null);
  assert.equal(afterCloseBoth.job!.status, 'review');
  assert.equal(afterCloseBoth.job!.done, '4');
  assert.deepEqual(afterCloseBoth.owned, { GATE: '0', BINANCE: '-6', OKX: '0' });
  assert.equal(afterCloseBoth.job!.pendingHedge?.gateFilled, '6');

  // 2. action: 'close' full match settles cleanly to completed (owned = flat)
  const fCloseFull = await fixture(t);
  fCloseFull.flags.supportRpi = false;
  fCloseFull.flags.placing = o => { if (o.venue === 'GATE') fCloseFull.fill(o, '10', true); };
  await fCloseFull.start({ mode: 'maker', action: 'open', qty: '10', slice: '10' });
  assert.equal((await fCloseFull.tick()).job!.status, 'completed');
  fCloseFull.flags.iocUnknown = true;
  await fCloseFull.start({ mode: 'maker', action: 'close', qty: '10', slice: '10' });
  const cfStuck = await fCloseFull.tick();
  const cfBn = fCloseFull.orders.filter(o => o.venue === 'BINANCE').at(-1)!;
  fCloseFull.service.close();
  const dbCf = new DatabaseSync(join(fCloseFull.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(dbCf.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.iocEvidence = {
      pendingId: cfBn.id, pendingFill: '10', pendingUpdate: cfBn.at,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    dbCf.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { dbCf.close(); }
  fCloseFull.flags.iocUnknown = false;
  fCloseFull.restart();
  const cfState = await fCloseFull.state();
  await fCloseFull.control('resolve-conflict', {
    slot: 'ioc', pendingText: cfBn.text, uid: '42', revision: cfState.revision,
    expectedGate: '0', expectedBinance: '0', expectedOkx: '0',
  });
  const cfDone = await fCloseFull.state();
  assert.equal(cfDone.job!.status, 'completed');
  assert.equal(cfDone.job!.done, '10');
  assert.deepEqual(cfDone.owned, flat());

  // 3. Mid-3s concurrent book.revision drift & reads.settle stale expiry (at - second >= 6000) on resolve-conflict
  const fRace = await fixture(t);
  fRace.flags.supportRpi = false;
  fRace.flags.placing = o => { if (o.venue === 'GATE') fRace.fill(o, '10', true); };
  fRace.flags.iocUnknown = true;
  await fRace.start({ mode: 'maker', qty: '10', slice: '10' });
  const raceInit = await fRace.tick();
  const raceBn = fRace.orders.find(o => o.venue === 'BINANCE')!;
  fRace.service.close();
  const dbRace = new DatabaseSync(join(fRace.dir, 'crossex-koru.sqlite'));
  try {
    const raw = JSON.parse(String(dbRace.prepare('SELECT payload FROM ledger').get()!.payload));
    raw.iocEvidence = {
      pendingId: raceBn.id, pendingFill: '10', pendingUpdate: raceBn.at,
      pendingPositive: true, pendingConflict: true, pendingIdentityConflict: true,
      pendingTrades: {}, pendingAliases: [], orderEvidence: true, pendingReads: 0,
    };
    dbRace.prepare('UPDATE ledger SET payload=?').run(JSON.stringify(raw));
  } finally { dbRace.close(); }
  fRace.flags.iocUnknown = false;
  fRace.restart();

  // 3a. Concurrent revision bump during 3s wait -> rejects /委托或账本已变化/
  const raceState1 = await fRace.state();
  let acctCalls = 0;
  fRace.flags.onAccount = async () => {
    acctCalls++;
    if (acctCalls === 2) {
      fRace.flags.page = {
        orders: [{ ...raceBn, at: raceBn.at + 500 }],
        trades: [],
      };
      // Trigger a state read that records newer evidence timestamp, bumping book.revision
      fRace.flags.onAccount = () => {};
      await fRace.state();
      fRace.flags.page = null;
    }
  };
  await assert.rejects(fRace.control('resolve-conflict', {
    slot: 'ioc', pendingText: raceInit.job!.ioc!.text, uid: '42', revision: raceState1.revision,
    positionVersion: raceState1.account!.positionVersion,
    expectedGate: '10', expectedBinance: '-10', expectedOkx: '0',
  }), /委托或账本已变化/);

  // 3b. Stalled in-flight private read delays reads.settle beyond 6000ms -> rejects /第二次实仓读数已过期/
  const raceState2 = await fRace.state();
  raceBn.at = raceBn.at + 500;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>(r => { resolve = r; });
    return { promise, resolve };
  };
  const histEntered = deferred();
  const histRelease = deferred();
  let holdHistory = true;
  fRace.flags.onHistory = async () => {
    if (!holdHistory) return;
    holdHistory = false;
    histEntered.resolve();
    await histRelease.promise;
  };
  const stalledRead = fRace.state();
  await histEntered.promise;
  acctCalls = 0;
  fRace.flags.onAccount = () => {
    acctCalls++;
    if (acctCalls === 2) {
      // Once 2nd verifyAccount finishes, advance clock > 6000ms and release stalled state() so reads.settle runs stale check
      setImmediate(() => {
        fRace.flags.now += 6500;
        histRelease.resolve();
      });
    }
  };
  await assert.rejects(fRace.control('resolve-conflict', {
    slot: 'ioc', pendingText: raceInit.job!.ioc!.text, uid: '42', revision: raceState2.revision,
    positionVersion: raceState2.account!.positionVersion,
    expectedGate: '10', expectedBinance: '-10', expectedOkx: '0',
  }), /第二次实仓读数已过期/);
  await stalledRead;
  fRace.flags.onAccount = () => {};
  fRace.flags.onHistory = async () => {};

  // 4. handoff-conflict: <3000ms interval, concurrent revision bump, reads.settleJob expiry, plus cmd.hash replay & tampering
  fRace.a.positions = flat();
  const handoffState = await fRace.state();
  fRace.flags.now = handoffState.conflictHandoffAfter! + 1000;
  const iocText = raceInit.job!.ioc!.text;

  // 4a. second - first < 3000 -> rejects /间隔不足/
  acctCalls = 0;
  fRace.flags.onAccount = () => {
    acctCalls++;
    if (acctCalls === 2) fRace.flags.now -= 1000;
  };
  await assert.rejects(
    fRace.control('handoff-conflict', { uid: '42', revision: handoffState.revision, iocText }),
    /间隔不足/,
  );
  fRace.flags.onAccount = () => {};
  fRace.flags.now += 1000;

  // 4b. Concurrent revision bump mid-3s -> rejects /委托或账本已变化/
  acctCalls = 0;
  fRace.flags.onAccount = async () => {
    acctCalls++;
    if (acctCalls === 2) {
      fRace.flags.page = { orders: [{ ...raceBn, at: raceBn.at + 500 }], trades: [] };
      fRace.flags.onAccount = () => {};
      await fRace.state();
      fRace.flags.page = null;
    }
  };
  await assert.rejects(
    fRace.control('handoff-conflict', { uid: '42', revision: handoffState.revision, iocText }),
    /委托或账本已变化/,
  );

  // 4c. Stalled in-flight private read delays reads.settleJob beyond 6000ms -> rejects /第二次空仓读数已过期/
  const handoffState2 = await fRace.state();
  const hEntered = deferred();
  const hRelease = deferred();
  let holdH = true;
  fRace.flags.onHistory = async () => {
    if (!holdH) return;
    holdH = false;
    hEntered.resolve();
    await hRelease.promise;
  };
  const stalledHandoffRead = fRace.state();
  await hEntered.promise;
  acctCalls = 0;
  fRace.flags.onAccount = () => {
    acctCalls++;
    if (acctCalls === 2) {
      setImmediate(() => {
        fRace.flags.now += 6500;
        hRelease.resolve();
      });
    }
  };
  await assert.rejects(
    fRace.control('handoff-conflict', { uid: '42', revision: handoffState2.revision, iocText }),
    /第二次空仓读数已过期/,
  );
  await stalledHandoffRead;
  fRace.flags.onAccount = () => {};
  fRace.flags.onHistory = async () => {};

  // 4d. Valid handoff-conflict + cmd.hash exact replay + tampered request_reused (409)
  const handoffState3 = await fRace.state();
  const handoffReqId = randomUUID();
  const handoffBody = {
    requestId: handoffReqId, confirm: true, jobId: handoffState3.job!.id,
    action: 'handoff-conflict', uid: '42', revision: handoffState3.revision, iocText,
  };
  const handoffReceipt = await fRace.service.command('control', handoffBody, 'session');
  assert.match(handoffReceipt.message, /外部全平并交接/);
  assert.deepEqual(await fRace.service.command('control', handoffBody, 'session'), handoffReceipt);
  await assert.rejects(
    fRace.service.command('control', { ...handoffBody, iocText: 'tampered-text' }, 'session'),
    (e: unknown) => e instanceof ContractError && e.status === 409 && e.code === 'request_reused',
  );
});

test('KORU 分批开仓批内追价旧盘伴随容量不足必须暂停，不能等容量回升后重挂', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', qty: '20' });
  f.flags.placing = o => {
    if (o.venue === 'GATE') f.fill(o, f.orders.length === 1 ? '2' : o.qty);
  };
  f.flags.onSleep = async () => { f.flags.bid = '9.98'; };
  let checks = 0;
  f.flags.onRead = async () => {
    if (!f.canceled.length) return;
    f.flags.stale = ++checks === 1;
    f.flags.shortCapacity = f.flags.stale ? '1' : null;
  };
  const s = await f.tick();
  assert.equal(s.job!.status, 'paused', s.job!.message);
  assert.match(s.job!.message, /容量/);
  assert.equal(s.job!.done, '2');
  assert.equal(f.orders.length, 2);
});

test('KORU 分批开仓批末核仓只补读两次，仍超时不重挂也不重复对冲', async t => {
  for (const failed of [1, 3]) {
    const f = await fixture(t);
    await f.start({ mode: 'maker', qty: '20' });
    let attempts = 0;
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, o.qty); };
    f.flags.onAccount = async () => {
      if (f.orders.length === 2 && ++attempts <= failed) throw new ReadFailure('offline', false, true);
    };
    await f.service.tick();
    f.flags.onAccount = async () => {};
    const s = await f.state();
    assert.equal(attempts, Math.min(failed + 1, 3));
    assert.equal(s.job!.status, failed === 1 ? 'running' : 'review', s.job!.message);
    assert.equal(s.job!.done, '10');
    assert.equal(f.orders.length, 2);
  }
});

test('KORU 分批开仓第 20 和 40 张同步触价拒单仍计入窗口与批内发送上限', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', qty: '20', slice: '10' });
  const dispatched: number[] = [];
  f.flags.beforeMaker = () => {
    dispatched.push(f.flags.now);
    if ([20, 40].includes(dispatched.length)) throw new OrderRejected(POST_ONLY_REJECTION, true, true);
  };
  let accepted = 0, last = 0;
  f.flags.placing = o => {
    if (o.venue === 'GATE' && ++accepted === 1) f.fill(o, '2');
  };
  f.flags.onSleep = async () => {
    if (last === accepted) return;
    last = accepted;
    f.flags.bid = last % 2 === 1 ? '9.98' : '10.01';
  };
  const s = await f.tick();
  assert.equal(s.job!.done, '2', s.job!.message);
  assert.equal(dispatched.length, 40, s.job!.message);
  assert.equal(accepted, 38);
  for (const start of dispatched) assert.ok(dispatched.filter(at => at >= start && at < start + 10_000).length <= 20);
});

test('批内自动追价：超 20 次零成交追价保留先前成交记录，且受 40 单上限与 10s 限频窗口约束并短间隔续跑', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  let gateOrders = 0;
  const gatePlaceTimes: number[] = [];
  f.flags.placing = o => {
    if (o.venue !== 'GATE') return;
    gateOrders++;
    gatePlaceTimes.push(f.flags.now);
    if (gateOrders === 1) {
      // 第一笔部分成交 2 股，后续追价全部 0 成交撤单直到 40 单上限。
      f.fill(o, '2');
    }
  };
  let lastFlippedOrder = 0;
  f.flags.onSleep = async () => {
    if (lastFlippedOrder === gateOrders) return;
    lastFlippedOrder = gateOrders;
    f.flags.bid = gateOrders % 2 === 1 ? '9.98' : '10.01';
  };
  const s = await f.tick();
  assert.equal(gateOrders, 40);
  assert.equal(s.job!.status, 'running');
  assert.equal(s.job!.done, '2');
  assert.deepEqual(s.owned, { GATE: '2', BINANCE: '-2', OKX: '0' });
  // 任意 10s 窗口内 Gate 下单次数严格 ≤ 20
  for (let i = 0; i < gatePlaceTimes.length; i++) {
    const inWindow = gatePlaceTimes.filter(ts => ts >= gatePlaceTimes[i] && ts < gatePlaceTimes[i] + 10_000).length;
    assert.ok(inWindow <= 20, '10s 窗口内下单数 ' + inWindow + ' 超出 20 上限');
  }
  // 历经 39 次 0 成交追价撤单后，lastOrders（上限 20）仍完整保留首笔有成交均价的 Gate 订单与对应 Binance 对冲单
  assert.ok(s.job!.lastOrders.length <= 20);
  assert.ok(s.job!.lastOrders.some(o => o.venue === 'GATE' && o.filled === '2' && o.average));
  assert.ok(s.job!.lastOrders.some(o => o.venue === 'BINANCE' && o.filled === '2'));
});

test('批内 0 成交追价达 40 单上限后使用短 retryAfterMs（不等待 60s intervalSec）', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
  let gateOrders = 0;
  f.flags.placing = o => { if (o.venue === 'GATE') gateOrders++; };
  let lastFlippedOrder = 0;
  f.flags.onSleep = async () => {
    if (lastFlippedOrder === gateOrders) return;
    lastFlippedOrder = gateOrders;
    f.flags.bid = gateOrders % 2 === 1 ? '9.98' : '10.01';
  };
  const s = await f.tick();
  assert.equal(gateOrders, 40);
  assert.equal(s.job!.status, 'running');
  assert.equal(s.job!.done, '0');
  assert.ok(s.job!.nextAt! - f.flags.now <= 2000, '0 成交达上限应使用短重试间隔而非 60s intervalSec');
});

test('无私有 WS 下 REST 终态先清 pending 再对冲遇滞留挂单经重试收敛，不留残腿，且超 10s 窗口零重试阻断', async t => {
  // 1) REST 终态在 hedge() 前已清空 job.pending：readPositions 遇滞留 Gate 原单时正确识别为已结清并重试收敛完成对冲。
  {
    const f = await fixture(t);
    let staleReads = 0;
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, o.qty, true); };
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate && staleReads < 2) {
        staleReads++;
        return [...active, { ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    const s = await f.tick();
    assert.equal(s.job!.status, 'completed', s.job!.message);
    assert.equal(s.job!.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
    assert.equal(staleReads, 2);
  }

  // 2) 已结清时间距今超过 10s 窗口（now - settledAt > 10_000），不再视为滞留旧单，零重试直接进入待核对。
  {
    const f = await fixture(t);
    let postSettleAccountReads = 0;
    let advanced = false;
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, o.qty, true); };
    f.flags.onAccount = () => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      const bn = f.orders.find(o => o.venue === 'BINANCE' && o.terminal);
      if (gate && bn && !advanced) {
        advanced = true;
        f.flags.now += 10_001;
      }
    };
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      const bn = f.orders.find(o => o.venue === 'BINANCE' && o.terminal);
      if (gate && bn) {
        postSettleAccountReads++;
        return [...active, { ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    assert.equal(postSettleAccountReads, 1);
    const s = await f.state();
    assert.equal(s.job!.status, 'review');
    assert.match(s.job!.message, /存在本任务以外或身份不明的 KORU 挂单/);
  }
});

test('批内超 20 笔结清委托（超出 lastOrders 上限）仍在 10s 窗口内滞留 open_orders 时通过批级记录收敛', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker', qty: '11', slice: '11', intervalSec: 60 });
  let gateOrders = 0;
  let lastFlippedOrder = 0;
  let staleReads = 0;
  f.flags.placing = o => {
    if (o.venue !== 'GATE') return;
    gateOrders++;
    if (gateOrders < 11) f.fill(o, '1');
    else f.fill(o, o.qty, true);
  };
  f.flags.onSleep = async () => {
    if (lastFlippedOrder === gateOrders) return;
    lastFlippedOrder = gateOrders;
    f.flags.bid = '9.98';
  };
  f.flags.onCancel = () => {
    f.flags.bid = '10.01';
  };
  f.flags.onOpenOrders = active => {
    const gates = f.orders.filter(o => o.venue === 'GATE' && o.terminal);
    const bns = f.orders.filter(o => o.venue === 'BINANCE' && o.terminal);
    if (gates.length === 11 && bns.length === 11 && staleReads < 2) {
      staleReads++;
      // 11 笔 Gate + 11 笔 Binance 共 22 笔有成交委托，第 1 笔 Gate 已被 lastOrders(20) 淘汰但仍在 10s 窗口内。
      return [...active, { ...gates[0], terminal: false, status: 'OPEN', filled: '0', average: null }];
    }
    return active;
  };
  await f.service.tick();
  assert.equal(staleReads, 2);
  const s = await f.state();
  const firstGate = f.orders.find(o => o.venue === 'GATE')!;
  assert.equal(gateOrders, 11);
  assert.equal(s.job!.status, 'completed', s.job!.message);
  assert.equal(s.job!.done, '11');
  assert.equal(s.job!.lastOrders.length, 20);
  assert.equal(s.job!.lastOrders.some(o => o.id === firstGate.id), false);
});

test('核对订单与持仓在 recoverMaker 结清在途单后容忍已结清滞留并零重试阻断外部挂单与耗尽重试 fail-closed', async t => {
  async function enterReviewWithPending(tCtx: TestContext) {
    const f = await fixture(tCtx);
    f.flags.ackOnly = true;
    f.flags.onSleep = async () => { f.flags.bid = '9.98'; };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    const s = await f.tick();
    assert.equal(s.job!.status, 'review');
    assert.ok(s.job!.pending);
    f.flags.ackOnly = false;
    return f;
  }

  // 1) recoverMaker 撤清 pending 后，account() 连续 2 次滞留该单（先非终态、再终态），第 3 次清零后恢复 paused。
  {
    const f = await enterReviewWithPending(t);
    let postRecoverReads = 0;
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate) {
        postRecoverReads++;
        if (postRecoverReads === 1) return [{ ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
        if (postRecoverReads === 2) return [{ ...gate }];
      }
      return active;
    };
    await f.control('reconcile');
    assert.equal(postRecoverReads, 3);
    const s = await f.state();
    assert.equal(s.job!.status, 'paused');
    assert.equal(s.job!.pending, null);
  }

  // 2) recoverMaker 结清后出现外部挂单，零重试直接以原语义拒绝。
  {
    const f = await enterReviewWithPending(t);
    let postRecoverReads = 0;
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate) {
        postRecoverReads++;
        return [{ ...gate, id: 'foreign-999', text: 'manual-999', terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    await assert.rejects(f.control('reconcile'), /KORU 仍有挂单，请先核对/);
    assert.equal(postRecoverReads, 1);
    assert.equal((await f.state()).job!.status, 'review');
  }

  // 3) recoverMaker 结清后返回矛盾终态委托（已 CANCELLED 却报 FILLED），零重试直接抛出终态矛盾。
  {
    const f = await enterReviewWithPending(t);
    let postRecoverReads = 0;
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate) {
        postRecoverReads++;
        return [{ ...gate, status: 'FILLED', filled: gate.qty, average: gate.price }];
      }
      return active;
    };
    await assert.rejects(f.control('reconcile'), /CrossEx 挂单与终态矛盾/);
    assert.equal(postRecoverReads, 1);
    assert.equal((await f.state()).job!.status, 'review');
  }

  // 4) recoverMaker 结清后滞留单耗尽 5 次重试仍未消失，fail-closed 保持 review 并给出明确提示。
  {
    const f = await enterReviewWithPending(t);
    let postRecoverReads = 0;
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate) {
        postRecoverReads++;
        return [{ ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    await assert.rejects(f.control('reconcile'), /已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓/);
    assert.equal(postRecoverReads, 5);
    assert.equal((await f.state()).job!.status, 'review');
  }
});

test('批内间隙 readIdleAccount 遇滞留重读收敛、多活单共存零重试阻断、以及退避期间停服立即中止不再发二次请求', async t => {
  // 1) 部分成交撤单后进入批内重挂间隙，readIdleAccount 遇 maker1 滞留重读 2 次后清零并续挂 maker2 完成整批。
  {
    const f = await fixture(t);
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60 });
    let gateCount = 0;
    let idleStaleReads = 0;
    let flipped = false;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      gateCount++;
      if (gateCount === 1) f.fill(o, '3');
      else f.fill(o, o.qty, true);
    };
    f.flags.onSleep = async () => {
      if (gateCount === 1 && !flipped) {
        flipped = true;
        f.flags.bid = '9.98';
      }
    };
    f.flags.onCancel = () => { f.flags.bid = '10.01'; };
    f.flags.onOpenOrders = active => {
      const gates = f.orders.filter(o => o.venue === 'GATE' && o.terminal);
      const bns = f.orders.filter(o => o.venue === 'BINANCE' && o.terminal);
      if (gateCount === 1 && gates.length === 1 && bns.length === 1 && idleStaleReads < 2) {
        assert.equal(active.length, 0, 'readIdleAccount must run with zero active orders before maker2');
        idleStaleReads++;
        return [{ ...gates[0], terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    await f.service.tick();
    assert.equal(idleStaleReads, 2);
    assert.equal(gateCount, 2);
    const s = await f.state();
    assert.equal(s.job!.status, 'completed', s.job!.message);
    assert.equal(s.job!.done, '10');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  }

  // 2) classifyOpenOrders 多活单共存（activeCount > 1）：nextTrack 返回两笔相同活单时零重试立即进入待核对。
  {
    const f = await fixture(t);
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10', intervalSec: 60 });
    let dupReads = 0;
    f.flags.onOpenOrders = active => {
      const liveGate = f.orders.find(o => o.venue === 'GATE' && !o.terminal);
      if (liveGate && active.length === 1) {
        dupReads++;
        return [active[0], { ...active[0] }];
      }
      return active;
    };
    await f.service.tick();
    assert.equal(dupReads, 1);
    const s = await f.state();
    assert.equal(s.job!.status, 'review');
    assert.match(s.job!.message, /存在本任务以外或身份不明的 KORU 挂单/);
  }

  // 3) 停服中止：confirmedAccount 与 readAccountAfterSettled 在滞留退避 pause(150) 期间收到 beginStop()，
  //    唤醒后立即 fail-closed 退出，不再发起第二次 account() 请求。
  {
    const f = await fixture(t);
    let postSettleReads = 0;
    f.flags.placing = o => { if (o.venue === 'GATE') f.fill(o, o.qty, true); };
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      const bn = f.orders.find(o => o.venue === 'BINANCE' && o.terminal);
      if (gate && bn) {
        postSettleReads++;
        return [{ ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    f.flags.onPause = ms => {
      if (ms === 150 && postSettleReads === 1) f.service.beginStop();
    };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    await f.service.tick();
    assert.equal(postSettleReads, 1);
    const s = await f.state();
    assert.equal(s.job!.status, 'review');
    assert.match(s.job!.message, /已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓/);
  }

  {
    const f = await fixture(t);
    f.flags.ackOnly = true;
    f.flags.onSleep = async () => { f.flags.bid = '9.98'; };
    await f.start({ mode: 'maker', short: 'BINANCE', qty: '10', slice: '10' });
    const rev = await f.tick();
    assert.equal(rev.job!.status, 'review');
    f.flags.ackOnly = false;
    let postRecoverReads = 0;
    f.flags.onOpenOrders = active => {
      const gate = f.orders.find(o => o.venue === 'GATE' && o.terminal);
      if (gate) {
        postRecoverReads++;
        return [{ ...gate, terminal: false, status: 'OPEN', filled: '0', average: null }];
      }
      return active;
    };
    f.flags.onPause = ms => {
      if (ms === 150 && postRecoverReads === 1) f.service.beginStop();
    };
    await assert.rejects(f.control('reconcile'), /已结清委托仍滞留在 CrossEx 挂单列表，请核对挂单与持仓/);
    assert.equal(postRecoverReads, 1);
  }
});

function rejectPostOnly(o: Order) {
  Object.assign(o, { terminal: true, status: 'REJECT', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' });
}

for (const mode of ['maker', 'rpi'] as const) {
  test('#245 ' + mode + ' 首挂、节流、核仓和取价跨过 180 秒均不新增 Gate 委托', async t => {
    for (const stage of ['subscribe', 'pace', 'account', 'quote'] as const) {
      const f = await fixture(t);
      await f.start({ mode });
      const start = f.flags.now;
      let crossed = false;
      const cross = () => {
        crossed = true;
        f.flags.now = start + (stage === 'quote' ? 180_001 : 180_000);
      };
      if (stage === 'subscribe') f.flags.onSubscribe = cross;
      f.flags.placing = o => {
        if (f.orders.length === 1) f.fill(o, '0', true);
        else f.fill(o, o.qty);
      };
      f.flags.onPause = ms => {
        if (ms !== 250) return;
        if (stage === 'pace') return cross();
        f.flags.now = start + 179_999;
        if (stage === 'account') f.flags.onAccount = () => { f.flags.onAccount = () => {}; cross(); };
        if (stage === 'quote') f.flags.onRead = async () => { f.flags.onRead = async () => {}; cross(); };
      };
      const s = await f.tick();
      assert.ok(crossed, stage + ' ' + s.job?.message);
      assert.equal(f.orders.length, stage === 'subscribe' ? 0 : 1, stage);
      assert.equal(s.job?.pending, null, stage);
      assert.equal(s.job?.done, '0', stage);
    }
  });

  test('#245 ' + mode + ' 普通续挂 179.9 秒发出，180 秒撤余，按原号核实末笔成交或保留未决', async t => {
    for (const fill of ['0', '2', 'unknown']) {
      const f = await fixture(t);
      await f.start({ mode });
      const start = f.flags.now;
      const sent: number[] = [];
      f.flags.placing = o => {
        if (o.venue === 'GATE') sent.push(o.at - start);
        if (f.orders.length === 1) f.fill(o, '0', true);
      };
      f.flags.onPause = ms => { if (ms === 250) f.flags.now = start + 179_900; };
      const cancels: number[] = [], checked: string[] = [];
      f.flags.onCancel = () => {
        cancels.push(f.flags.now - start);
        f.flags.report = o => { if (o.venue === 'GATE') checked.push(o.text); return o; };
        if (fill === 'unknown') f.flags.noDetail = true;
        else f.fill(f.maker(), fill);
      };
      const s = await f.tick();
      const last = f.orders[1];
      assert.deepEqual(sent, [0, 179_900], s.job?.message);
      assert.deepEqual(cancels, [180_000]);
      assert.deepEqual(f.orders.filter(o => o.venue === 'BINANCE').map(o => o.qty), fill === '2' ? ['2'] : []);
      if (fill === 'unknown') {
        assert.equal(s.job?.status, 'review');
        assert.equal(s.job.pending?.text, last.text);
        assert.equal(s.pendingId, last.id);
        f.restart();
        await f.tick(5000);
        assert.equal(f.orders.length, 2);
        assert.equal(f.service.readonlyState().job?.pending?.text, last.text);
      } else {
        assert.ok(checked.includes(last.text));
        assert.equal(s.job?.pending, null);
        assert.equal(s.job?.done, fill);
      }
    }
  });
}

test('Post-Only 连续触价等待 5 秒，按原号复查后刷新实仓和报价，仅重挂本批剩余量', async t => {
  const f = await fixture(t);
  const events: string[] = [];
  let attempts = 0;
  f.flags.placing = o => {
    if (o.venue !== 'GATE') return;
    attempts++;
    if (attempts === 1) f.fill(o, '2');
    else if (attempts <= 5) rejectPostOnly(o);
    else {
      events.push('send');
      f.fill(o, o.qty);
    }
  };
  f.flags.onSleep = async () => { if (attempts === 1) f.flags.bid = '9.98'; };
  f.flags.onPause = async ms => {
    if (ms !== 5000) return;
    events.push('wait');
    const s = await f.state();
    assert.match(s.job!.message, /5 秒.*1\/2/);
    assert.equal(s.job!.status, 'running');
    assert.equal(s.job!.pending, null);
    assert.equal(s.job!.done, '2');
    const original = f.maker();
    f.flags.bid = '9.96';
    f.flags.report = o => { events.push(o.id === original.id && o.text === original.text ? 'original' : 'other'); return o; };
    f.flags.onAccount = () => { events.push('account'); };
    f.flags.onRead = async () => { events.push('market'); };
  };
  await f.start({ mode: 'maker', qty: '15', slice: '10', intervalSec: 60 });
  const s = await f.tick();
  assert.equal(s.job!.status, 'running', s.job!.message);
  assert.deepEqual(events.slice(0, 5), ['wait', 'original', 'account', 'market', 'send']);
  assert.equal(s.job!.done, '10');
  assert.equal(s.job!.batches, 2);
  assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10', OKX: '0' });
  const makers = f.orders.filter(o => o.venue === 'GATE');
  assert.deepEqual(makers.map(o => o.qty), ['10', '8', '8', '8', '8', '8']);
  assert.ok(Number(makers[5].price) < Number(makers[4].price));
  assert.ok(makers.every(o => o.tif === 'POC'));
  assert.equal(new Set(makers.map(o => o.text)).size, 6);
  assert.deepEqual(f.orders.filter(o => o.venue === 'BINANCE').map(o => o.qty), ['2', '8']);
});

test('Post-Only 临近批次上限恢复，180 秒即撤余，末笔成交仍只对冲一次', async t => {
  const f = await fixture(t);
  await f.start({ mode: 'maker' });
  const start = f.flags.now;
  let count = 0, cancelledAt = 0;
  f.flags.placing = o => { if (o.venue === 'GATE' && ++count <= 4) rejectPostOnly(o); };
  f.flags.onPause = ms => { if (ms === 5000) f.flags.now = start + 179_250; };
  f.flags.onCancel = () => {
    cancelledAt = f.flags.now - start;
    f.fill(f.maker(), '2');
  };
  const s = await f.tick();
  assert.equal(cancelledAt, 180_000);
  assert.equal(s.job?.status, 'paused', s.job?.message);
  assert.equal(s.job.done, '2');
  assert.equal(count, 5);
  assert.deepEqual(f.orders.filter(o => o.venue === 'BINANCE').map(o => o.qty), ['2']);
});

test('Post-Only 等待中人工控制、失联、超时、原单或账户异常均不再发单', async t => {
  for (const cause of ['pause', 'stop', 'disconnect', 'deadline', 'late', 'missing', 'changed', 'fill', 'risk', 'external', 'position', 'margin', 'spread']) {
    const f = await fixture(t);
    f.flags.placing = rejectPostOnly;
    let waits = 0;
    f.flags.onPause = async ms => {
      if (ms !== 5000) return;
      waits++;
      switch (cause) {
        case 'pause': case 'stop': await f.control(cause); break;
        case 'disconnect': f.flags.lost(); break;
        case 'deadline': f.flags.now += 180_000; break;
        case 'late': f.flags.onRead = async () => { f.flags.now += 180_000; }; break;
        case 'missing': f.flags.noDetail = true; break;
        case 'changed': f.flags.report = o => ({ ...o, text: 'other' }); break;
        case 'fill': f.flags.report = o => ({ ...o, filled: '1', average: o.price, status: 'CANCELLED' }); break;
        case 'risk': f.flags.report = o => ({ ...o, rejection: '风控拒单' }); break;
        case 'external': f.a.openOrders = [{ ...f.maker(), terminal: false, status: 'OPEN', id: '900' }]; break;
        case 'position': f.a.positions.GATE = '1'; break;
        case 'margin': f.a.available = '0'; break;
        case 'spread': f.flags.bid = '0.01'; break;
      }
    };
    await f.start({ mode: 'maker' });
    const s = await f.tick();
    const review = ['missing', 'changed', 'fill', 'risk', 'external', 'position'].includes(cause);
    assert.equal(s.job!.status, review ? 'review' : cause === 'stop' ? 'stopped' : 'paused', cause + ' ' + s.job!.message);
    assert.equal(waits, 1, cause);
    assert.equal(s.job!.done, '0', cause);
    await f.tick(60_000);
    assert.equal(f.orders.length, 4, cause);
  }
});

test('Post-Only 每轮快速重挂 3 次，FAIL/未知拒单/超时拒单/致命拒单立即暂停且透出安全代码', async t => {
  // 1) POC 连续 3 次明确 Post-Only REJECT 后第 4 次成交，全程保持 POC 不切换模式
  {
    const f = await fixture(t);
    f.flags.supportRpi = false;
    let attempts = 0;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      if (attempts <= 3) {
        Object.assign(o, { terminal: true, status: 'REJECT', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' });
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'completed', s.job!.message);
    assert.equal(attempts, 4);
    assert.deepEqual(f.orders.filter(o => o.venue === 'GATE').map(o => o.tif), ['POC', 'POC', 'POC', 'POC']);
  }

  // 2) 仅等股 Gate 普通 Maker 买入 + Binance 市价空有两次额外等待。
  for (const patch of [{ mode: 'maker' }, { mode: 'rpi' }, { mode: 'maker', short: 'OKX' }] as const) {
    const f = await fixture(t);
    const extend = patch.mode === 'maker' && !('short' in patch);
    const waits: number[] = [];
    let attempts = 0;
    f.flags.onPause = ms => { if (ms === 5000) waits.push(attempts); };
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      rejectPostOnly(o);
    };
    await f.start({ ...patch, qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.match(s.job!.message, /连续触价拒单（代码：ORDER_POC_IMMEDIATE）/);
    assert.deepEqual(waits, extend ? [4, 8] : []);
    assert.equal(attempts, extend ? 12 : 4);
    assert.equal(f.orders.length, attempts);
    assert.equal(s.job!.done, '0');
  }

  // 3) RPI 明确 Post-Only REJECT 同样复用有界入场重挂
  {
    const f = await fixture(t);
    let attempts = 0;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      if (attempts === 1) {
        Object.assign(o, { terminal: true, status: 'REJECT', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_WOULD_TAKE' });
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'rpi', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'completed', s.job!.message);
    assert.equal(attempts, 2);
  }

  // 4) 超过 2 秒反弹窗口的 Post-Only REJECT 立即暂停，给出明确原因与代码
  {
    const f = await fixture(t);
    f.flags.supportRpi = false;
    let attempts = 0;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      f.flags.now += 2500;
      Object.assign(o, { terminal: true, status: 'REJECT', at: f.flags.now, rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' });
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.equal(s.job!.message, POST_ONLY_REJECTION + '（代码：ORDER_POC_IMMEDIATE）');
    assert.equal(attempts, 1);
  }

  // 5) FAIL（即使附带 Post-Only 标签）、未知 REJECT（仅安全代码）、致命 REJECT 均 0 重试立即暂停
  for (const [patch, expected] of [
    [{ status: 'FAIL', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' }, /^触及盘口对侧，Post-Only 挂单未挂出（代码：ORDER_POC_IMMEDIATE）$/],
    [{ status: 'REJECT', rejection: undefined, rejectionCode: 'TRADE_TEMP_DENY' }, /普通 Maker 挂单（代码：TRADE_TEMP_DENY）.*未切换/],
    [{ status: 'REJECT', rejection: '可用保证金不足，委托已拒绝', rejectionCode: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR' }, /可用保证金不足.*TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR/],
  ] as const) {
    const f = await fixture(t);
    f.flags.supportRpi = false;
    let attempts = 0;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      Object.assign(o, { terminal: true, ...patch });
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.match(s.job!.message, expected);
    assert.equal(attempts, 1);
  }

  // 6) CANCELLED 与 Post-Only REJECT 混合反弹共享 3 次上限：2 次 CANCELLED + 1 次 REJECT 后第 4 次成交；
  //    2 次 CANCELLED + 2 次 REJECT 则在第 4 次触发连续触价拒单暂停。
  for (const fillFourth of [true, false]) {
    const f = await fixture(t);
    f.flags.supportRpi = false;
    let attempts = 0;
    f.flags.placing = o => {
      if (o.venue !== 'GATE') return;
      attempts++;
      if (attempts <= 2) Object.assign(o, { terminal: true, status: 'CANCELLED' });
      else if (attempts === 3 || !fillFourth) {
        Object.assign(o, { terminal: true, status: 'REJECT', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' });
      } else {
        f.fill(o, o.qty);
      }
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(attempts, 4);
    assert.equal(s.job!.status, fillFourth ? 'completed' : 'paused', s.job!.message);
    if (!fillFourth) assert.match(s.job!.message, /连续触价拒单（代码：ORDER_POC_IMMEDIATE）/);
  }

  // 7) withdrawing 期间收到 Post-Only REJECT 必须 0 重试立即暂停。
  {
    const f = await fixture(t);
    f.flags.supportRpi = false;
    f.flags.ackOnly = true;
    let attempts = 0;
    f.flags.placing = o => { if (o.venue === 'GATE') attempts++; };
    f.flags.onSleep = async () => { f.flags.bid = '9.98'; };
    f.flags.onCancel = () => {
      const o = f.maker();
      Object.assign(o, { terminal: true, status: 'REJECT', rejection: POST_ONLY_REJECTION, rejectionCode: 'ORDER_POC_IMMEDIATE' });
    };
    await f.start({ mode: 'maker', qty: '10', slice: '10', intervalSec: 60 });
    const s = await f.tick();
    assert.equal(s.job!.status, 'paused', s.job!.message);
    assert.equal(s.job!.message, POST_ONLY_REJECTION + '（代码：ORDER_POC_IMMEDIATE）');
    assert.equal(attempts, 1);
  }
});
