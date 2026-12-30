import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createClient } from '../src/crossex/client.ts';
import { flat, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair, legacyKoruSymbol } from '../src/crossex/pair.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { BalanceStrategy, LegacyVenue, Order, Venue } from '../src/crossex/types.ts';

const subject = 'manual';
const uid = '42';
const credentials = { key: 'test-key', secret: 'test-secret' };
const gate = legacyKoruSymbol('GATE'), short = legacyKoruSymbol('BINANCE');

// 真实账户解析、落盘、发送前守卫和 POST。只替换 HTTP、行情和按原号查询。
async function fixture(t: TestContext, empty = false, makerB = false) {
  t.mock.timers.enable({ apis: ['Date'], now: 1800000000000 });
  const dir = mkdtempSync(join(tmpdir(), 'tp-cx-balance-recovery-'));
  const orders: Order[] = [];
  const positions = flat();
  const before = { ...flat(), GATE: '5', BINANCE: empty ? '0' : '-3' };
  const ids = { GATE: '1', BINANCE: '2' };
  const created = { GATE: '1700000000000', BINANCE: '1700000000000' };
  const flags = {
    snapshot: undefined as typeof positions | undefined, delay: async () => {}, afterOrder: () => {},
    live: false, leverage: '20', available: '9000', truncated: '', loseRead: false, hideOrder: false, max: '50000',
    reads: 0, lookups: [] as string[], reserved: 0, update: undefined as number | undefined,
  };
  const http: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const venue = body.symbol === gate ? 'GATE' : 'BINANCE';
      if (positions[venue] === '0') created[venue] = String(Date.now());
      positions[venue] = String(Number(positions[venue]) + (body.side === 'SELL' ? -1 : 1) * Number(body.qty));
      const order: Order = { venue, side: body.side, qty: body.qty, price: body.price, text: body.text,
        tif: body.time_in_force, reduceOnly: body.reduce_only === 'true', id: String(orders.length + 1),
        at: Date.now(), terminal: true, status: 'FILLED', filled: body.qty, average: body.price };
      orders.push(order);
      flags.afterOrder();
      return Response.json({ order_id: order.id, text: order.text });
    }
    if (path === 'accounts') return Response.json({ user_id: uid, account_mode: 'CROSS_EXCHANGE',
      position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
      maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: flags.available, margin_balance: '10000' });
    if (path === 'positions/leverage') return Response.json({ [gate]: '25', [short]: flags.leverage, OKX_FUTURE_KORU_USDT: '12' });
    const rows = (body: unknown[]) => Response.json(body, {
      headers: { 'x-pagination-total': String(body.length + Number(flags.truncated === path)) },
    });
    if (path === 'open_orders') return rows(flags.live ? [{ user_id: uid, order_id: '22', text: 'other',
      symbol: short, type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'SELL',
      qty: '2', price: '10', executed_qty: '0', executed_avg_price: '0', state: 'OPEN', update_time: String(Date.now()) }] : []);
    if (path === 'positions') {
      flags.reads++;
      if (flags.loseRead) throw new Error('核仓断线');
      const snapshot = flags.snapshot ?? positions;
      const reply = rows((['GATE', 'BINANCE'] as const).filter(v => snapshot[v] !== '0').map(v => ({
        symbol: legacyKoruSymbol(v), position_qty: snapshot[v], user_id: uid, position_side: 'NONE', margin_mode: 'CROSS',
        position_id: ids[v], create_time: created[v], update_time: String(flags.update ?? Date.now()),
      })));
      await flags.delay();
      return reply;
    }
    return Response.json([]);
  };
  const quote = (venue: Venue): Quote => ({
    venue, at: Date.now(), bid: '10', ask: '10.01', bids: [['10', '100']], asks: [['10.01', '100']],
    mark: '10', markAt: Date.now(), capacity: null, capacityAt: Date.now(), capacityError: null, error: null,
    funding: '0', nextFunding: Date.now() + 90000, ruleAt: Date.now(),
    rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: flags.max, maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
  });
  const opts: ServiceOptions = {
    dir, assertWriter() {}, now: () => Date.now(), holdLocks: async () => ({ release() {} }),
    async pause(ms) { t.mock.timers.tick(ms); },
    checkL205(input) {
      if (!input.reserve) return;
      flags.reserved++;
      return () => { flags.reserved--; };
    },
    market: { async read(venue) { return { gate: quote('GATE'), short: quote(venue) }; } },
    clientFactory(key, _fetch, guard, expected, socket, tracked) {
      const api = createClient(key, http, guard, expected, socket, tracked);
      api.lookup = async intent => {
        flags.lookups.push(intent.text);
        return flags.hideOrder ? null : orders.find(o => o.text === intent.text) ?? null;
      };
      return api;
    },
  };
  let service = openCrossEx(opts);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  await service.command('setup', { confirm: true, requestId: 'connect',
    bindingVersion: service.readonlyState().bindingVersion, credentials }, subject);
  service.close();
  Object.assign(positions, before);
  const book = openLedger(dir, () => {});
  try {
    book.update(s => {
      s.activePair = legacyKoruPair('BINANCE');
      s.owned = { ...before };
      s.inBatch = true;
      s.job = {
        id: 'residual', status: 'review', done: empty ? '0' : '3', startOwned: '0', batches: 1, pending: null, nextAt: null,
        message: '核对残腿', createdAt: Date.now(), updatedAt: Date.now(), validUntil: Date.now() + 86_400_000, lastOrders: [],
        plan: { action: 'open', short: 'BINANCE', qty: '5', slice: '5', intervalSec: 15, spreadBps: '-50',
          ...(makerB && { mode: 'maker', makerLeg: 'B' }),
          slippageBps: '10', capital: '10000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0' },
      };
    });
  } finally { book.close(); }
  service = openCrossEx(opts);
  const preview = (strategy: BalanceStrategy) => service.balancePreview({ strategy, slippageBps: '10' }, subject);
  const send = (previewId: string, requestId = 'balance') =>
    service.command('balance', { requestId, confirm: true, previewId }, subject);
  const reconcile = (requestId: string) => service.command('control',
    { confirm: true, requestId, action: 'reconcile', jobId: 'residual' }, subject);
  const state = () => service.readonlyState();
  const observe = async () => {
    const reply = await service.state('BINANCE', 'other-session');
    assert.ok(reply.account, reply.accountError ?? '其他会话读账失败');
    return reply.account;
  };
  const restart = async (legacy = false) => {
    service.close();
    if (legacy) {
      const previous = openLedger(dir, () => {});
      try { previous.update(s => { delete s.job!.manualBalance; }); }
      finally { previous.close(); }
    }
    service = openCrossEx(opts);
    await service.tick();
  };
  const reopen = async () => {
    await service.command('control', { confirm: true, requestId: 'stop', action: 'stop', jobId: 'residual' }, subject);
    const view = await service.preview({ ...state().job!.plan }, subject);
    await service.command('start', { confirm: true, requestId: 'next-plan', previewId: view.previewId }, subject);
    await service.tick();
  };
  const notSent = () => {
    assert.equal(orders.length, 0);
    assert.equal(flags.reserved, 0);
    assert.deepEqual(state().owned, before);
    assert.equal(state().job!.pending, null);
    assert.equal(service.status('balance', 'balance', subject).state, 'rejected');
  };
  const pending = () => {
    assert.equal(orders.length, 1);
    assert.equal(state().inBatch, true);
    assert.equal(state().job!.status, 'review');
    assert.equal(state().job!.lastOrders[0].text, orders[0].text);
    assert.deepEqual(state().owned, positions);
  };
  return { flags, orders, ids, created, preview, send, reconcile, state, observe, restart, reopen, before, positions, notSent, pending };
}

test('CX-BALANCE-FLAT 空腿曾建仓或原仓曾归零，迟到旧读数不能恢复补齐和只减授权', async t => {
  for (const strategy of ['hedge', 'reduce'] as const) {
    for (const empty of [true, false]) {
      await t.test(strategy + (empty ? '空腿出现' : '原腿归零'), async t => {
        const f = await fixture(t, empty);
        const view = await f.preview(strategy);
        t.mock.timers.tick(10);
        f.positions.BINANCE = empty ? '-5' : '0';
        assert.equal((await f.observe()).positions.BINANCE, f.positions.BINANCE);
        t.mock.timers.tick(10);
        f.flags.snapshot = f.before;
        await assert.rejects(f.send(view.previewId), /持仓身份|请求未发出/);
        f.notSent();
        assert.equal(f.positions.BINANCE, empty ? '-5' : '0');
      });
    }
  }
  await t.test('历史首次读到过仓号，本次从空腿正常补齐', async t => {
    const f = await fixture(t, true);
    f.flags.snapshot = { ...f.before, BINANCE: '-5' };
    await f.observe();
    f.flags.snapshot = undefined;
    await f.observe();
    const view = await f.preview('hedge');
    await f.send(view.previewId);
    assert.deepEqual(f.orders.map(o => [o.venue, o.qty]), [['BINANCE', '5']]);
    assert.equal(f.state().inBatch, false);
  });
});

test('CX-BALANCE-SAME-TIME 同毫秒旧请求晚到不能覆盖较新挂单、杠杆、保证金和归零证据', async t => {
  for (const risk of ['挂单', '杠杆', '保证金', '归零', '晚一毫秒', '正常']) {
    await t.test(risk, async t => {
      const f = await fixture(t);
      const view = await f.preview('hedge');
      let begin!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { begin = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      f.flags.delay = async () => {
        f.flags.delay = async () => {};
        begin();
        await wait;
      };
      const sending = f.send(view.previewId);
      await entered;
      if (risk === '晚一毫秒') t.mock.timers.tick(1);
      if (risk === '挂单') f.flags.live = true;
      if (risk === '杠杆' || risk === '晚一毫秒') f.flags.leverage = '5';
      if (risk === '保证金') f.flags.available = '0';
      if (risk === '归零') f.positions.GATE = '0';
      const current = await f.observe();
      if (risk === '挂单') assert.equal(current.openOrders.length, 1);
      if (risk === '杠杆') assert.equal(current.leverage.BINANCE, '5');
      if (risk === '保证金') assert.equal(current.available, '0');
      release();
      if (risk === '正常') {
        await sending;
        assert.deepEqual(f.orders.map(o => o.qty), ['2']);
        assert.equal(f.state().inBatch, false);
      } else {
        await assert.rejects(sending, /请求未发出|持仓身份/);
        f.notSent();
      }
    });
  }
});

test('CX-BALANCE-LEGACY-COMPLETE B 腿挂单任务的旧式平衡人工和重启核仓均拒绝截断列表', async t => {
  for (const list of ['positions', 'open_orders']) {
    for (const restart of [false, true]) {
      await t.test(list + (restart ? '重启' : '人工'), async t => {
        const f = await fixture(t, false, true);
        const view = await f.preview(list === 'positions' ? 'reduce' : 'hedge');
        f.flags.afterOrder = () => { f.flags.truncated = list; };
        await f.send(view.previewId);
        f.pending();
        if (restart) {
          const reads = f.flags.reads;
          await f.restart();
          assert.ok(f.flags.reads > reads);
          f.pending();
        }
        await assert.rejects(f.reconcile('incomplete'), /数据缺失|不完整/);
        f.pending();
        f.flags.truncated = '';
        await f.reconcile('complete');
        assert.equal(f.state().inBatch, false);
        assert.equal(f.orders.length, 1);
        assert.deepEqual(f.state().owned, f.positions);
      });
    }
  }
});

test('CX-BALANCE-AFTER 手动平衡成交后原仓换号或丢失身份，首次、人工和重启核仓均保留原号', async t => {
  for (const strategy of ['hedge', 'reduce'] as const) {
    for (const phase of ['首次', '人工', '重启', '交易腿换号', '缺证', '原号迟到']) {
      await t.test(strategy + phase, async t => {
        const f = await fixture(t, false, phase === '原号迟到');
        const view = await f.preview(strategy);
        const changed: Exclude<LegacyVenue, 'OKX'> = (strategy === 'hedge') !== (phase === '交易腿换号') ? 'GATE' : 'BINANCE';
        f.flags.afterOrder = () => {
          f.flags.loseRead = phase === '人工' || phase === '重启';
          f.flags.hideOrder = phase === '原号迟到';
          f.ids[changed] = phase === '缺证' ? '' : '99';
          f.created[changed] = phase === '缺证' ? '' : String(Date.now());
        };
        await f.send(view.previewId);
        f.flags.loseRead = false;
        f.flags.hideOrder = false;
        if (phase === '原号迟到') assert.equal(f.state().job!.pending?.text, f.orders[0].text);
        if (phase === '重启' || phase === '原号迟到') await f.restart();
        f.pending();
        await assert.rejects(f.reconcile('again'), /持仓身份/);
        f.pending();
        if (phase === '首次') {
          f.ids[changed] = changed === 'GATE' ? '1' : '2';
          f.created[changed] = '1700000000000';
          await f.restart();
          f.pending();
          await assert.rejects(f.reconcile('old-read'), /持仓身份/);
        }
        assert.ok(f.flags.lookups.every(text => text === f.orders[0].text));
      });
    }
  }
});

test('旧账缺失手动平衡依据保留待核，B 腿原号迟到且证据完整则正常结清', async t => {
  for (const legacy of [true, false]) {
    await t.test(legacy ? '旧账无依据' : '原号迟到', async t => {
      const f = await fixture(t, false, true);
      const view = await f.preview('hedge');
      f.flags.afterOrder = () => { f.flags.hideOrder = true; };
      await f.send(view.previewId);
      assert.equal(f.state().job!.pending?.text, f.orders[0].text);
      f.flags.hideOrder = false;
      await f.restart(legacy);
      if (legacy) {
        f.pending();
        await assert.rejects(f.reconcile('no-evidence'), /持仓身份/);
      } else {
        assert.equal(f.state().inBatch, false);
        assert.equal(f.state().job!.status, 'completed');
        assert.equal(f.state().job!.manualBalance, undefined);
      }
      assert.equal(f.orders.length, 1);
      assert.deepEqual(f.state().owned, f.positions);
      assert.equal(f.state().job!.done, '5');
    });
  }
});

test('只减按上限分次核仓，全户核平后允许新计划正常开仓', async t => {
  const f = await fixture(t, true);
  f.flags.max = '3';
  for (const qty of ['3', '2']) {
    const view = await f.preview('reduce');
    assert.equal(view.qty, qty);
    await f.send(view.previewId, 'reduce-' + qty);
  }
  assert.deepEqual(f.state().owned, flat());
  assert.equal(f.state().inBatch, false);
  assert.equal(f.state().job!.manualBalance, undefined);
  f.flags.max = '50000';
  await f.reopen();
  assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.qty]), [
    ['GATE', 'SELL', '3'], ['GATE', 'SELL', '2'], ['GATE', 'BUY', '5'], ['BINANCE', 'SELL', '5'],
  ]);
  assert.equal(f.state().job!.status, 'completed');
  assert.deepEqual(f.state().owned, { ...flat(), GATE: '5', BINANCE: '-5' });
});

test('空腿补齐后旧仓号重用仍须有本笔成交时间附近的建仓或更新证据', async t => {
  const f = await fixture(t, true);
  const view = await f.preview('hedge');
  f.flags.afterOrder = () => {
    f.created.BINANCE = '1700000000000';
    f.flags.update = Date.now() - 60000;
  };
  await f.send(view.previewId);
  f.pending();
  await assert.rejects(f.reconcile('stale-position'), /持仓身份/);
  f.flags.update = Date.now();
  await f.reconcile('current-position');
  assert.equal(f.state().inBatch, false);
  assert.equal(f.orders.length, 1);
});
