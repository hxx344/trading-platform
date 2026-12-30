import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createClient, positionVetoes, ReadFailure } from '../src/crossex/client.ts';
import { digest, flat, ledgerStore, openLedger, type Book, type Ledger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair, legacyKoruSymbol, pairKey } from '../src/crossex/pair.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import { watchManualBalance } from '../src/crossex/service-balance-position.ts';
import type { Account, BalanceStrategy, LegacyVenue, Order, Venue } from '../src/crossex/types.ts';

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
    live: false, openRows: undefined as object[] | undefined,
    leverage: '20', available: '9000', truncated: '', loseRead: false, hideOrder: false, max: '50000',
    reads: 0, lookups: [] as string[], reserved: 0, update: undefined as number | undefined,
    rejectBefore: false, rejectPost: false, refusals: 0, zero: false, onLookup: async () => {},
    beforeGuard: undefined as (() => Promise<void>) | undefined, accountUid: uid,
    extraRows: [] as Record<string, unknown>[],
  };
  const http: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split('crossex/')[1];
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (flags.rejectPost) {
        flags.refusals++;
        return Response.json({ label: 'TRADE_INSUFFICIENT_AVAILABLE_MARGIN_ERROR' }, { status: 422 });
      }
      const venue = body.symbol === gate ? 'GATE' : 'BINANCE';
      if (!flags.zero) {
        if (positions[venue] === '0') created[venue] = String(Date.now());
        positions[venue] = String(Number(positions[venue]) + (body.side === 'SELL' ? -1 : 1) * Number(body.qty));
      }
      const order: Order = { venue, side: body.side, qty: body.qty, price: body.price, text: body.text,
        tif: body.time_in_force, reduceOnly: body.reduce_only === 'true', id: String(orders.length + 1),
        at: Date.now(), terminal: true, status: flags.zero ? 'CANCELLED' : 'FILLED',
        filled: flags.zero ? '0' : body.qty, average: flags.zero ? null : body.price };
      orders.push(order);
      flags.afterOrder();
      return Response.json({ order_id: order.id, text: order.text });
    }
    if (path === 'accounts') return Response.json({ user_id: flags.accountUid, account_mode: 'CROSS_EXCHANGE',
      position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
      maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: flags.available, margin_balance: '10000' });
    if (path === 'positions/leverage') return Response.json({ [gate]: '25', [short]: flags.leverage, OKX_FUTURE_KORU_USDT: '12' });
    const rows = (body: unknown[]) => Response.json(body, {
      headers: { 'x-pagination-total': String(body.length + Number(flags.truncated === path)) },
    });
    if (path === 'open_orders' && flags.openRows) return rows(flags.openRows);
    if (path === 'open_orders') return rows(flags.live ? [{ user_id: uid, order_id: '22', text: 'other',
      symbol: short, type: 'LIMIT', time_in_force: 'FOK', reduce_only: 'false', position_side: 'NONE', side: 'SELL',
      qty: '2', price: '10', executed_qty: '0', executed_avg_price: '0', state: 'OPEN', update_time: String(Date.now()) }] : []);
    if (path === 'positions') {
      flags.reads++;
      if (flags.loseRead) throw new Error('核仓断线');
      const snapshot = flags.snapshot ?? positions;
      const reply = rows([...(['GATE', 'BINANCE'] as const).filter(v => snapshot[v] !== '0').map(v => ({
        symbol: legacyKoruSymbol(v), position_qty: snapshot[v], user_id: flags.accountUid, position_side: 'NONE', margin_mode: 'CROSS',
        position_id: ids[v], create_time: created[v], update_time: String(flags.update ?? Date.now()),
      })), ...flags.extraRows]);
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
      const api = createClient(key, http, () => {
        if (flags.rejectBefore) throw new Error('请求未发出');
        guard?.();
      }, expected, socket, tracked);
      const place = api.place.bind(api);
      api.place = async (...args) => {
        if (flags.beforeGuard) await flags.beforeGuard();
        return place(...args);
      };
      api.lookup = async intent => {
        flags.lookups.push(intent.text);
        await flags.onLookup();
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
  const restart = async (legacy = false, edit?: (s: Ledger) => void, editPeer?: (s: Ledger) => void) => {
    service.close();
    if (legacy || edit || editPeer) {
      const store = ledgerStore();
      const previous = openLedger(dir, () => {}, undefined, Date.now, undefined, store);
      try {
        if (legacy) previous.update(s => { delete s.job!.manualBalance; });
        if (edit) previous.update(edit);
        if (editPeer) {
          const pair = legacyKoruPair('OKX');
          const peer = openLedger(dir, () => {}, undefined, Date.now, undefined, store, digest(pairKey(pair)), pair);
          try { peer.update(editPeer); } finally { peer.close(); }
        }
      } finally { previous.close(); }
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
  const inspect = async (check: (book: Book, raw: Account) => void) => {
    service.close();
    const current = openLedger(dir, () => {});
    try { check(current, await createClient(credentials, http).account(undefined, undefined, { requireComplete: true })); }
    finally { current.close(); }
  };
  const audit = () => createClient(credentials, http, undefined, uid).account(undefined, {
    plan: { ...state().job!.plan, mode: 'maker', slice: '2' }, owned: state().owned,
  }, { requireComplete: true });
  return { flags, orders, ids, created, preview, send, reconcile, state, observe, restart, reopen, before, positions, notSent, pending, inspect, audit,
    get service() { return service; }, dir };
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

test('旧手动只减缺少持仓依据，原号已核且实际全平也不能按自动只减结清', async t => {
  const f = await fixture(t, true);
  f.flags.hideOrder = true;
  await f.send((await f.preview('reduce')).previewId);
  const order = f.orders[0];
  assert.equal(f.state().job!.pending?.text, order.text);
  assert.deepEqual([order.venue, order.side, order.reduceOnly, order.filled], ['GATE', 'SELL', true, '5']);
  f.flags.hideOrder = false;
  await f.restart(true);
  f.pending();
  assert.deepEqual(f.state().owned, flat());
  assert.equal(f.state().job!.autoResume, undefined);
  await assert.rejects(f.reconcile('no-manual-proof'), /持仓身份/);
  f.pending();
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

test('CX-BALANCE-AFTER-OPEN 分次补齐首次建仓后固定仓号，重启仅能补原仓剩余量', async t => {
  for (const mode of ['同仓', '换号', '换创建时间', '首报缺证', '历史原号重开后换号', '历史原号正常重开']) {
    await t.test(mode, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      if (mode.startsWith('历史')) {
        f.created.BINANCE = String(Date.now());
        f.flags.snapshot = { ...f.before, BINANCE: '-3' };
        await f.observe();
        f.flags.snapshot = undefined;
        await f.observe();
      }
      if (mode === '首报缺证' || mode === '历史原号重开后换号') {
        f.flags.onLookup = async () => {
          f.flags.onLookup = async () => {};
          if (mode === '首报缺证') f.ids.BINANCE = '';
          await f.observe();
          f.ids.BINANCE = '99';
        };
      }
      const first = await f.preview('hedge');
      assert.equal(first.qty, '3');
      await f.send(first.previewId);
      f.pending();
      t.mock.timers.tick(100);
      if (mode === '换号') f.ids.BINANCE = '99';
      if (mode === '换创建时间') f.created.BINANCE = String(Date.now());
      await f.restart();
      const next = async () => {
        const second = await f.preview('hedge');
        assert.equal(second.qty, '2');
        await f.send(second.previewId, 'second');
      };
      if (mode === '同仓' || mode === '历史原号正常重开') {
        await next();
        assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.qty]), [['BINANCE', 'SELL', '3'], ['BINANCE', 'SELL', '2']]);
        assert.equal(f.state().inBatch, false);
        assert.equal(f.state().job!.done, '5');
      } else {
        await assert.rejects(next(), /持仓身份/);
        f.pending();
        const current = f.state().job!;
        const proof = mode === '换号' || mode === '换创建时间' ? current.manualResidual : current.manualBalance;
        assert.equal(proof?.text, f.orders[0].text);
        assert.equal(proof?.conflict, true);
        assert.equal(f.positions.BINANCE, '-3');
        assert.equal(f.flags.reserved, 0);
      }
    });
  }
});

test('CX-BALANCE-AFTER-PERSIST 挂单或数量滞后不能掩盖换仓反证，重启回流原号仍待核', async t => {
  for (const mode of ['首次挂单', '首次旧量', '人工挂单', '人工旧量', '首次仅旧量', '人工仅旧量']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      const manual = mode.startsWith('人工'), replaced = !mode.includes('仅');
      const evidence = () => {
        if (replaced) f.ids.GATE = '99';
        if (mode.endsWith('挂单')) f.flags.live = true;
        else f.flags.snapshot = f.before;
      };
      f.flags.afterOrder = () => {
        if (manual) f.flags.loseRead = true;
        else evidence();
      };
      const view = await f.preview('hedge');
      await f.send(view.previewId);
      if (manual) {
        f.flags.loseRead = false;
        evidence();
        await assert.rejects(f.reconcile('conflicting-read'), /挂单|持仓/);
      }
      f.pending();
      const conflict = f.state().job!.manualBalance?.conflict;
      f.ids.GATE = '1';
      f.flags.live = false;
      f.flags.snapshot = undefined;
      await f.restart();
      if (replaced) {
        f.pending();
        assert.equal(conflict, true);
        await assert.rejects(f.reconcile('stale-read'), /持仓身份/);
      } else {
        assert.equal(conflict, undefined);
        assert.equal(f.state().inBatch, false);
        assert.equal(f.state().job!.status, 'completed');
      }
      assert.equal(f.orders.length, 1);
    });
  }
});

test('CX-BALANCE-REJECT-REPREVIEW 分次只减临发未发后恢复上次观察起点，只允许原仓重试', async t => {
  for (const mode of ['先见空仓', '首次见仓', '拒后换号', '交易所拒绝']) {
    await t.test(mode, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      if (mode !== '首次见仓') {
        f.flags.snapshot = flat();
        await f.observe();
        f.flags.snapshot = undefined;
        await f.observe();
      }
      await f.send((await f.preview('reduce')).previewId);
      f.pending();
      const prior = structuredClone(f.state().job!.manualResidual);
      assert.equal(prior?.text, f.orders[0].text);
      f.flags.rejectPost = mode === '交易所拒绝';
      f.flags.rejectBefore = !f.flags.rejectPost;
      await assert.rejects(f.send((await f.preview('reduce')).previewId, 'not-sent'),
        f.flags.rejectPost ? /可用保证金不足，委托已拒绝/ : /请求未发出/);
      assert.equal(f.flags.refusals, f.flags.rejectPost ? 1 : 0);
      f.pending();
      assert.deepEqual(f.state().job!.manualResidual, prior);
      assert.equal(f.state().job!.manualBalance, undefined);
      f.flags.rejectBefore = f.flags.rejectPost = false;
      if (mode === '拒后换号') {
        f.ids.GATE = '99';
        await f.observe();
        f.ids.GATE = '1';
        await f.observe();
        await assert.rejects(f.preview('reduce'), /持仓身份/);
        f.pending();
      } else {
        await f.send((await f.preview('reduce')).previewId, 'retry');
        assert.deepEqual(f.orders.map(o => [o.reduceOnly, o.qty]), [[true, '3'], [true, '2']]);
        assert.deepEqual(f.state().owned, flat());
        assert.equal(f.state().inBatch, false);
      }
    });
  }
});

test('CX-BALANCE-AFTER-ZERO 后续平衡单核零保留已证余仓，重启后不能沿用换仓前的归属', async t => {
  for (const scenario of ['同仓', '换仓', '重启换仓', '原号迟到重启换仓']) {
    await t.test(scenario, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      await f.send((await f.preview('reduce')).previewId);
      f.pending();
      f.flags.zero = true;
      f.flags.hideOrder = scenario.startsWith('原号迟到');
      const result = await f.send((await f.preview('reduce')).previewId, 'zero');
      if (!f.flags.hideOrder) assert.match(result.message, /FOK 未成交/);
      f.flags.zero = f.flags.hideOrder = false;
      assert.equal(f.positions.GATE, '2');
      if (scenario !== '同仓') f.ids.GATE = '99';
      if (scenario.includes('重启')) await f.restart();
      assert.equal(f.state().job!.lastOrders[0].text, f.orders[1].text);
      assert.equal(f.state().job!.lastOrders[0].filled, '0');
      assert.equal(f.state().job!.manualResidual!.text, f.orders[0].text);
      const retry = async () => f.send((await f.preview('reduce')).previewId, 'retry');
      if (scenario === '同仓') {
        await retry();
        assert.deepEqual(f.orders.map(o => o.filled), ['3', '0', '2']);
        assert.equal(f.state().job!.manualResidual, undefined);
        assert.deepEqual(f.state().owned, flat());
        assert.equal(f.state().inBatch, false);
      } else {
        await assert.rejects(retry(), /持仓身份/);
        assert.deepEqual(f.orders.map(o => o.filled), ['3', '0']);
        assert.equal(f.state().owned.GATE, '2');
        assert.equal(f.state().inBatch, true);
      }
    });
  }
});

test('CX-BALANCE-EARLY 查原号期间已观察到首仓，核仓断线重启不得认领同量新仓', async t => {
  for (const mode of ['查单换号', '原号迟到换号', '另页先读换号', '首报缺证', '数量滞后换号', '归零后换号',
    '同仓', '仅数量滞后', '尚未入仓', '异户']) {
    await t.test(mode, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      const observe = async () => {
        if (mode === '尚未入仓') f.flags.snapshot = f.before;
        if (mode.includes('数量滞后')) f.flags.snapshot = { ...f.before, BINANCE: '-1' };
        if (mode === '首报缺证') f.ids.BINANCE = '';
        if (mode === '异户') {
          f.ids.BINANCE = '77';
          f.flags.accountUid = '43';
          await assert.rejects(f.observe());
          f.flags.accountUid = uid;
        } else {
          assert.equal((await f.observe()).positions.BINANCE, f.flags.snapshot?.BINANCE ?? '-3');
          if (mode === '归零后换号') {
            f.flags.snapshot = f.before;
            assert.equal((await f.observe()).positions.BINANCE, '0');
          }
        }
        f.ids.BINANCE = '2';
        f.flags.snapshot = undefined;
      };
      f.flags.onLookup = async () => {
        f.flags.onLookup = async () => {};
        if (mode !== '另页先读换号') await observe();
        f.flags.hideOrder = mode === '原号迟到换号';
        f.flags.loseRead = true;
      };
      await f.send((await f.preview('hedge')).previewId);
      assert.deepEqual(f.orders.map(o => o.qty), ['3']);
      assert.equal(f.state().inBatch, true);
      if (mode === '原号迟到换号') {
        assert.equal(f.state().job!.pending?.text, f.orders[0].text);
        assert.deepEqual(f.state().owned, f.before);
        assert.equal(f.state().job!.done, '0');
      } else f.pending();
      f.flags.hideOrder = f.flags.loseRead = false;
      if (mode === '另页先读换号') await observe();
      t.mock.timers.tick(100);
      const deny = mode.endsWith('换号') || mode === '首报缺证';
      if (deny) f.ids.BINANCE = '99';
      t.mock.timers.tick(30000);
      await f.restart();
      const next = async () => f.send((await f.preview('hedge')).previewId, 'remaining');
      if (deny) {
        await assert.rejects(next(), /持仓身份/);
        f.pending();
        assert.equal(f.state().job!.manualBalance?.conflict, true);
        assert.equal(f.positions.BINANCE, '-3');
        assert.deepEqual([...new Set(f.flags.lookups)], [f.orders[0].text]);
      } else {
        await next();
        assert.deepEqual(f.orders.map(o => o.qty), ['3', '2']);
        assert.equal(f.state().inBatch, false);
        assert.equal(f.state().job!.done, '5');
      }
    });
  }
});

test('CX-BALANCE-CONFIRM-PERSIST 确认及临发换仓反证先落盘，拒绝重启后旧号回流仍停发', async t => {
  for (const phase of ['确认', '临发', '临发迟到', '另页', '核零', '截断异号', '临发归零', '核零归零', '同仓重启']) {
    await t.test(phase, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      await f.send((await f.preview('reduce')).previewId);
      f.pending();
      const view = await f.preview('reduce');
      const change = async () => {
        if (phase.endsWith('归零')) {
          f.flags.snapshot = flat();
          assert.equal((await f.observe()).positions.GATE, '0');
          f.flags.snapshot = undefined;
          return;
        }
        f.ids.GATE = '99';
        assert.equal((await f.observe()).positions.GATE, '2');
        f.ids.GATE = '1';
      };
      if (phase === '确认') f.ids.GATE = '99';
      if (phase.startsWith('临发')) f.flags.beforeGuard = change;
      if (phase === '临发迟到') {
        let begin!: () => void, release!: () => void;
        const entered = new Promise<void>(resolve => { begin = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        f.flags.delay = async () => { f.flags.delay = async () => {}; begin(); await held; };
        f.ids.GATE = '99';
        const earlier = f.observe();
        await entered;
        f.ids.GATE = '1';
        f.flags.beforeGuard = async () => { release(); await earlier; };
      }
      if (phase === '另页') await change();
      if (phase === '截断异号') {
        f.flags.truncated = 'positions';
        await change();
        f.flags.truncated = '';
      }
      if (phase.startsWith('核零')) {
        f.flags.zero = true;
        f.flags.onLookup = change;
        await f.send(view.previewId, 'zero');
        f.flags.onLookup = async () => {};
        f.flags.zero = false;
        assert.deepEqual(f.orders.map(o => o.filled), ['3', '0']);
      }
      if (phase === '确认' || phase.startsWith('临发')) {
        await assert.rejects(f.send(view.previewId, 'second'), /持仓身份|请求未发出|账户或任务已变化|一键平衡状态已变化/);
      }
      f.flags.beforeGuard = undefined;
      f.ids.GATE = '1';
      if (!phase.startsWith('核零')) f.pending();
      await f.restart();
      const again = async () => f.send((await f.preview('reduce')).previewId, 'again');
      if (phase === '同仓重启') {
        await again();
        assert.deepEqual(f.orders.map(o => o.qty), ['3', '2']);
        assert.deepEqual(f.state().owned, flat());
        assert.equal(f.state().inBatch, false);
      } else {
        await assert.rejects(again(), /持仓身份/);
        assert.deepEqual(f.orders.map(o => o.filled), phase.startsWith('核零') ? ['3', '0'] : ['3']);
        assert.equal(f.state().inBatch, true);
        assert.equal(f.state().job!.pending, null);
        assert.equal(f.state().job!.manualResidual?.conflict, true);
        assert.equal(f.state().owned.GATE, '2');
        assert.equal(f.flags.reserved, 0);
      }
    });
  }
});

test('手动平衡余仓遇截断缺行不视作归零，完整重读仍为原仓才可继续', async t => {
  const f = await fixture(t, true);
  f.flags.max = '3';
  await f.send((await f.preview('reduce')).previewId);
  f.flags.snapshot = flat();
  f.flags.truncated = 'positions';
  await f.observe();
  await assert.rejects(f.preview('reduce'), { detail: /持仓列表不完整/ });
  f.pending();
  f.flags.snapshot = undefined;
  f.flags.truncated = '';
  await f.send((await f.preview('reduce')).previewId, 'remaining');
  assert.deepEqual(f.orders.map(o => o.filled), ['3', '2']);
  assert.equal(f.state().inBatch, false);
});

test('一键平衡迟到读数只否决发起时的任务、原号与绑定', async t => {
  const f = await fixture(t, true);
  f.flags.max = '3';
  await f.send((await f.preview('reduce')).previewId);
  f.pending();
  f.ids.GATE = '99';
  await f.inspect((book, raw) => {
    const capture = () => watchManualBalance(book, Date.now, account => account)!;
    for (const field of ['任务', '原号', '绑定']) {
      const observe = capture();
      book.update(s => {
        if (field === '任务') s.job!.id += '-next';
        if (field === '原号') s.job!.manualResidual!.text += '-next';
        if (field === '绑定') s.bindingVersion += '-next';
      });
      const revision = book.revision;
      observe(raw);
      assert.equal(book.revision, revision);
      assert.equal(book.state.job!.manualResidual!.conflict, undefined);
    }
    const current = capture();
    current(raw);
    assert.equal(book.state.job!.manualResidual!.conflict, true);
    const revision = book.revision;
    current(raw);
    assert.equal(book.revision, revision);
  });
});

test('手动补齐查单期间其他组合已有相同数量空仓，不得用全户总量认领本单首仓', async t => {
  const f = await fixture(t, true);
  f.flags.max = '3';
  f.flags.hideOrder = true;
  await f.send((await f.preview('hedge')).previewId);
  await f.inspect((book, raw) => {
    const peer = { ...book.state, job: null, inBatch: false, owned: { ...flat(), BINANCE: '-3' } };
    const project = (account: Account) => projectAccount(account, {
      self: () => book.state, peers: () => [peer], observe() {}, availableDebit: () => '0',
    });
    assert.equal(project(raw).positions.BINANCE, '0');
    const observe = watchManualBalance(book, Date.now, project)!;
    observe(raw);
    assert.equal(book.state.job!.manualBalance!.firstSeen, undefined);
    assert.equal(book.state.job!.manualBalance!.conflict, true);
    assert.equal(book.state.job!.pending?.text, f.orders[0].text);
    assert.deepEqual(book.state.owned, f.before);
  });
});

async function flatBalance(t: TestContext, legacy: boolean) {
  const f = await fixture(t, true);
  const view = () => f.service.state('BINANCE', subject);
  const request = async () => {
    const s = await view();
    return { action: 'handoff', confirm: true, jobId: s.job!.id, revision: s.revision, bindingVersion: s.bindingVersion,
      portfolioKey: pairKey(s.activePair!), version: s.portfolio!.handoffVersion! };
  };
  const handoff = async (requestId: string, body: object) => f.service.command('control', { ...body, requestId }, subject);
  if (legacy) {
    f.flags.hideOrder = true;
    await f.send((await f.preview('reduce')).previewId);
    assert.equal(f.state().job!.pending?.text, f.orders[0].text);
    assert.equal((await view()).flatKoruHandoff, undefined);
    t.mock.timers.tick(10000);
    await assert.rejects(handoff('original-pending', await request()));
    f.flags.hideOrder = false;
    await f.restart(true);
    assert.equal(f.state().job!.manualBalance, undefined);
  } else {
    f.flags.max = '3';
    await f.send((await f.preview('reduce')).previewId);
    assert.equal(f.state().job!.manualResidual!.text, f.orders[0].text);
    f.flags.afterOrder = () => {
      f.flags.snapshot = { ...flat(), GATE: '2' };
      f.ids.GATE = '99';
    };
    await f.send((await f.preview('reduce')).previewId, 'reduce-two');
    assert.equal(f.state().job!.manualBalance!.text, f.orders[1].text);
    assert.equal(f.state().job!.manualBalance!.conflict, true);
    assert.equal(f.state().job!.manualResidual!.text, f.orders[0].text);
    f.flags.snapshot = undefined;
  }
  assert.deepEqual(f.orders.map(o => o.filled), legacy ? ['5'] : ['3', '2']);
  assert.deepEqual(f.positions, flat());
  assert.deepEqual(f.state().owned, flat());
  assert.equal(f.state().job!.pending, null);
  assert.equal(f.state().job!.status, 'review');
  assert.equal(f.state().inBatch, true);
  await assert.rejects(f.reconcile('ordinary-check'), /持仓身份/);
  return { f, view, request, handoff };
}

test('CX-FLAT-BALANCE 手动只减核平后缺旧仓依据或已见换仓，只能按本组版本双读交接并保留原号', async t => {
  for (const legacy of [true, false]) await t.test(legacy ? '原号迟到且旧库缺依据' : '第二次只减见异号后全平', async t => {
    const { f, view, request, handoff } = await flatBalance(t, legacy);
    await f.restart();
    t.mock.timers.tick(10000);
    const s = await view();
    assert.equal(s.job!.status, 'review');
    assert.equal(s.job!.autoResume, undefined);
    await assert.rejects(handoff('no-version', { action: 'handoff', confirm: true, jobId: s.job!.id }));
    const body = await request(), before = Date.now(), reads = f.flags.reads;
    const receipt = await handoff('confirmed', body);
    assert.equal(s.flatKoruHandoff, true);
    assert.equal(s.flatKoruBalance, true);
    assert.equal(f.flags.reads - reads, 2);
    assert.equal(Date.now() - before, 3000);
    assert.deepEqual(await handoff('confirmed', body), receipt);
    assert.equal(f.flags.reads - reads, 2);
    const closed = f.state();
    assert.equal(closed.inBatch, false);
    assert.equal(closed.job!.status, 'stopped');
    assert.equal(closed.job!.stopRequested, true);
    assert.deepEqual(closed.job!.lastOrders, s.job!.lastOrders);
    assert.deepEqual(closed.job!.manualBalance, s.job!.manualBalance);
    assert.deepEqual(closed.job!.manualResidual, s.job!.manualResidual);
    assert.doesNotMatch(closed.job!.message, /拒单原号记录缺失/);
    assert.match(closed.job!.message, new RegExp('人工.*全平.*' + before + ' / ' + (before + 3000)));
    await f.restart();
    t.mock.timers.tick(90000);
    await f.service.tick();
    assert.equal((await view()).flatKoruHandoff, undefined);
    assert.equal(f.state().job!.status, 'stopped');
    assert.deepEqual(f.orders.map(o => o.filled), legacy ? ['5'] : ['3', '2']);
  });
});

test('CX-FLAT-BALANCE 旧账分批无直接依据、异任务回执、末笔不符、原号缺失或有成交反证均不能交接', async t => {
  const { f, view, request, handoff } = await flatBalance(t, true);
  let index = 0;
  const denied = async () => {
    t.mock.timers.tick(10000);
    assert.equal((await view()).flatKoruHandoff, undefined);
    await assert.rejects(handoff('evidence-' + index++, await request()));
    assert.equal(f.state().job!.status, 'review');
    assert.equal(f.state().inBatch, true);
    assert.deepEqual(f.orders.map(o => o.filled), ['5']);
  };
  await f.restart(false, s => { s.job!.plan.qty = '10'; });
  await denied();
  await f.restart(false, s => { s.job!.plan.qty = '5'; });
  assert.equal((await view()).flatKoruBalance, true);
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const change = (sql: string) => assert.equal(db.prepare(sql).run().changes, 1);
    change("UPDATE commands SET receipt=json_set(receipt, '$.jobId', 'other') WHERE operation='balance'");
    await denied();
    change("UPDATE commands SET receipt=json_set(receipt, '$.jobId', 'residual') WHERE operation='balance'");
    assert.equal((await view()).flatKoruBalance, true);
    change("INSERT INTO executions SELECT 'other', jobId, json_set(payload, '$.text', 'other') FROM executions");
    await denied();
    change("DELETE FROM executions WHERE text='other'");
    change("UPDATE executions SET payload=json_set(payload, '$._hedgeConflict', 1)");
    await denied();
    change("UPDATE executions SET payload=json_remove(payload, '$._hedgeConflict')");
    assert.equal((await view()).flatKoruBalance, true);
    change("UPDATE executions SET payload=json_set(payload, '$._scope', 'other')");
    await denied();
    change("DELETE FROM executions");
    await denied();
  } finally { db.close(); }
});

test('CX-FLAT-BALANCE 分次只减的本次原号、意图及上次余仓原号须对应执行账，缺仓号只准人工交接', async t => {
  const { f, view, request, handoff } = await flatBalance(t, false);
  const original = structuredClone(f.state().job!);
  let index = 0;
  for (const edit of [
    (s: Ledger) => { s.job!.manualBalance!.text = f.orders[0].text; },
    (s: Ledger) => { s.job!.manualBalance!.intent = 'other'; },
    (s: Ledger) => { s.job!.manualResidual!.text = 'other'; },
    (s: Ledger) => { delete s.job!.manualBalance; },
    (s: Ledger) => { s.job!.lastOrders[0].id = 'other'; },
    (s: Ledger) => { s.pendingPositive = true; },
  ]) {
    await f.restart(false, s => { s.job = structuredClone(original); edit(s); });
    t.mock.timers.tick(10000);
    assert.equal((await view()).flatKoruHandoff, undefined);
    await assert.rejects(handoff('proof-' + index++, await request()));
    assert.equal(f.state().inBatch, true, '原号或成交争议 ' + index);
  }
  await f.restart(false, s => {
    s.pendingPositive = false;
    s.job = structuredClone(original);
    // 缺少本笔原仓摘要的旧库尚未同时在上笔余仓记录这次异号。
    delete s.job.manualResidual!.conflict;
    delete s.job.manualBalance!.conflict;
    delete s.job.manualBalance!.identities;
  });
  await assert.rejects(f.reconcile('identity-missing'), /持仓身份/);
  t.mock.timers.tick(10000);
  assert.equal((await view()).flatKoruBalance, true);
  await handoff('manual-only', await request());
  assert.equal(f.state().job!.status, 'stopped');
  assert.equal(f.state().job!.manualBalance!.identities, undefined);
  assert.deepEqual(f.orders.map(o => o.filled), ['3', '2']);
});

test('CX-FLAT-INTEGRATED 同一原仓异号双记后只准人工终止，仅上笔冲突或摘要不符仍待核', async t => {
  const { f, view, request, handoff } = await flatBalance(t, false);
  await f.restart();
  const job = structuredClone(f.state().job!);
  assert.equal(job.manualBalance!.conflict, true);
  assert.equal(job.manualResidual!.conflict, true);
  for (const phase of ['prior-only', 'different-position', 'missing-proof']) {
    await f.restart(false, s => {
      s.job = structuredClone(job);
      if (phase === 'different-position') s.job.manualResidual!.identities!.GATE![0] = 'a'.repeat(64);
      else {
        delete s.job.manualBalance!.conflict;
        if (phase === 'missing-proof') delete s.job.manualBalance!.identities;
      }
    });
    t.mock.timers.tick(10000);
    assert.equal((await view()).flatKoruHandoff, undefined);
    await assert.rejects(handoff(phase, await request()));
    assert.equal(f.state().inBatch, true);
  }
  await f.restart(false, s => { s.job = job; });
  await assert.rejects(f.reconcile('ordinary-retry'), /持仓身份/);
  t.mock.timers.tick(10000);
  assert.equal((await view()).flatKoruBalance, true);
  await handoff('manual-confirm', await request());
  await f.restart();
  const stopped = f.state().job!;
  assert.equal(stopped.status, 'stopped');
  assert.deepEqual(stopped.manualResidual, job.manualResidual);
  assert.deepEqual(stopped.manualBalance, job.manualBalance);
  assert.deepEqual(f.orders.map(o => o.filled), ['3', '2']);
});

test('CX-FLAT-BALANCE 单组确认须等满、验证版本和同户范围，二读异户、挂单、截断或有仓均保持待核', async t => {
  const { f, view, request, handoff } = await flatBalance(t, false);
  const body = await request();
  t.mock.timers.tick(9999);
  await assert.rejects(handoff('too-soon', body), /10 秒/);
  t.mock.timers.tick(1);
  let index = 0;
  for (const patch of [{ version: body.version + 1 }, { revision: body.revision - 1 }, { confirm: false },
    { bindingVersion: 'other' }, { portfolioKey: 'other' }, { jobId: 'other' }, { flatKoruBalance: true }]) {
    await assert.rejects(handoff('changed-' + index++, { ...body, ...patch }));
  }
  await assert.rejects(f.service.command('portfolio', { action: 'handoff-flat', confirm: true, requestId: 'all-groups',
    version: body.version, bindingVersion: body.bindingVersion }, subject));
  const clean = { accountUid: uid, live: false, truncated: '', snapshot: undefined };
  for (const patch of [{ live: true }, { truncated: 'positions' }, { truncated: 'open_orders' },
    { snapshot: { ...flat(), GATE: '1' } }, { accountUid: '99' }]) {
    const reads = f.flags.reads;
    f.flags.delay = async () => { Object.assign(f.flags, patch); };
    await assert.rejects(handoff('read-' + index++, body));
    Object.assign(f.flags, clean);
    f.flags.delay = async () => {};
    assert.equal(f.flags.reads - reads, 2);
    assert.equal(f.state().inBatch, true);
    assert.equal(f.state().job!.manualBalance!.conflict, true);
  }
  const job = f.state().job!;
  await f.restart(false, undefined, s => {
    s.job = { ...job, id: 'peer', plan: { ...job.plan, short: 'OKX' }, status: 'stopped', stopRequested: true,
      manualBalance: undefined, manualResidual: undefined, lastOrders: [] };
    s.owned = { ...flat(), GATE: '1', OKX: '-1' };
  });
  t.mock.timers.tick(10000);
  const held = await request();
  assert.notEqual(held.version, body.version);
  await assert.rejects(handoff('stale-groups', body));
  await assert.rejects(handoff('peer-held', held), /全户实仓/);
  await f.restart(false, undefined, s => { s.owned = flat(); s.ownedBySymbol = {}; });
  t.mock.timers.tick(10000);
  const peer = async () => (await view()).portfolio!.pairs.find(row => row.job?.id === 'peer')!;
  const current = await request(), before = await peer();
  assert.ok(before.job?.stopRequested);
  assert.notEqual(current.version, held.version);
  await assert.rejects(handoff('stale-peer', held));
  await handoff('peer-flat', current);
  const after = await peer();
  assert.deepEqual(after.job, before.job);
  assert.equal(after.revision, before.revision);
  assert.equal(f.state().job!.status, 'stopped');
  assert.deepEqual(f.orders.map(o => o.filled), ['3', '2']);
});

test('CX-MANUAL-TRUNCATED 截断回包保留手动平衡原仓反证，缺行和同仓均须完整重读', async t => {
  for (const list of ['positions', 'open_orders']) {
    for (const phase of ['确认换号', '预览换创建时间', '仅仓号', '首次核仓换号', '首仓随后换号', '首仓同号', '同仓', '异户']) {
      await t.test(list + ' ' + phase, async t => {
        const initial = phase === '首次核仓换号', opening = phase.startsWith('首仓');
        const f = await fixture(t, !initial);
        f.flags.max = '3';
        const strategy = initial || opening ? 'hedge' : 'reduce';
        const first = await f.preview(strategy);
        if (initial || opening) f.flags.afterOrder = () => {
          f.flags.truncated = list;
          if (initial) f.ids.GATE = '99';
        };
        await f.send(first.previewId);
        f.pending();
        if (!initial && !opening) {
          const next = await f.preview('reduce');
          f.flags.truncated = list;
          if (phase !== '同仓') f.ids.GATE = '99';
          if (phase === '仅仓号') f.created.GATE = '';
          if (phase === '异户') f.flags.accountUid = '43';
          if (phase === '预览换创建时间') {
            f.ids.GATE = '1';
            f.created.GATE = '1700000000100';
            await assert.rejects(f.preview('reduce'), { detail: /列表不完整/ });
          } else {
            await assert.rejects(f.send(next.previewId, 'incomplete'), phase === '异户' ? /账户/ : /缺失或异常/);
          }
          f.pending();
        }
        const proof = initial || opening ? f.state().job!.manualBalance : f.state().job!.manualResidual;
        if (opening) assert.ok(proof?.firstSeen);
        f.flags.accountUid = uid;
        f.flags.truncated = '';
        f.flags.afterOrder = () => {};
        f.ids.GATE = '1';
        f.created.GATE = '1700000000000';
        t.mock.timers.tick(100);
        if (phase === '首仓随后换号') f.ids.BINANCE = '99';
        await f.restart();
        const retry = async () => f.send((await f.preview(strategy)).previewId, 'retry');
        if (phase === '同仓' || phase === '首仓同号' || phase === '异户') {
          assert.equal(proof?.conflict, undefined);
          await retry();
          assert.deepEqual(f.orders.map(o => o.filled), ['3', '2']);
          assert.equal(f.state().inBatch, false);
        } else {
          if (initial) await assert.rejects(f.reconcile('recheck'), /持仓身份/);
          else await assert.rejects(retry(), /持仓身份/);
          if (!opening) assert.equal(proof?.conflict, true);
          f.pending();
          assert.equal(f.flags.reserved, 0);
        }
      });
    }
  }
});

test('审计提前拒绝截断回包时仅保留同户有效非零持仓字段，不能认领未知归属', async t => {
  const f = await fixture(t, true);
  f.flags.snapshot = flat();
  f.flags.truncated = 'positions';
  const row = { user_id: uid, symbol: gate, position_qty: '2', position_side: 'NONE', position_id: '99',
    create_time: '1700000000000', margin_mode: 'CROSS' };
  f.flags.extraRows = [
    { ...row, user_id: '43' }, { ...row, user_id: undefined }, { ...row, symbol: 'GATE_FUTURE_BTC_USDT' },
    { ...row, exchange_type: 'BINANCE' }, { ...row, margin_mode: 'ISOLATED' }, { ...row, position_qty: '0' },
    { ...row, position_qty: '?' }, { ...row, error: 'bad' }, row,
    { ...row, symbol: short, position_id: 'bad' }, { ...row, create_time: String(Date.now() + 1001) },
  ];
  for (const owner of [uid, '43']) {
    f.flags.accountUid = owner;
    await assert.rejects(f.audit(), error => {
      assert.ok(error instanceof ReadFailure);
      assert.equal(error.reason, 'pagination');
      assert.equal(error.source, 'positions');
      const expected = { at: Date.now(), symbol: gate, uid, identity: ['99', row.create_time] };
      assert.deepEqual(positionVetoes(error), owner === uid ? [
        expected, { ...expected, symbol: short, identity: ['', row.create_time] }, { ...expected, identity: ['99', ''] },
      ] : undefined);
      return true;
    });
  }
  assert.equal(positionVetoes(new ReadFailure('同文案')), undefined);
  assert.equal(f.orders.length, 0);
});

test('CX-MANUAL-INHERIT 上一笔余仓的迟到换仓反证不能被下一笔核仓或重启覆盖', async t => {
  for (const mode of ['断线后重启', '旧账仅余仓冲突', '不断线', '同仓续减', '末笔正常全平', '末笔正常补齐']) {
    await t.test(mode, async t => {
      const f = await fixture(t, true);
      const last = mode.startsWith('末笔'), deny = !last && mode !== '同仓续减';
      f.flags.max = last ? '3' : '2';
      await f.send((await f.preview('reduce')).previewId);
      f.pending();
      const next = await f.preview(mode === '末笔正常补齐' ? 'hedge' : 'reduce');
      let read = f.observe;
      if (!last) {
        let begin!: () => void, release!: () => void;
        const entered = new Promise<void>(resolve => { begin = resolve; });
        const held = new Promise<void>(resolve => { release = resolve; });
        f.flags.delay = async () => { f.flags.delay = async () => {}; begin(); await held; };
        if (deny) f.ids.GATE = '99';
        const earlier = f.observe();
        await entered;
        f.ids.GATE = '1';
        read = async () => { release(); return earlier; };
      }
      let observed = false;
      f.flags.onLookup = async () => {
        f.flags.onLookup = async () => {};
        await read();
        observed = true;
        f.flags.loseRead = mode !== '不断线';
      };
      await f.send(next.previewId, 'second');
      assert.equal(observed, true);
      const filled = last ? ['3', '2'] : ['2', '2'];
      assert.deepEqual(f.orders.map(o => o.filled), filled);
      assert.equal(f.state().job!.pending, null);
      assert.deepEqual(f.state().owned, f.positions);
      if (deny) assert.equal(f.state().job!.manualResidual?.conflict, true);
      f.flags.loseRead = false;
      if (mode === '旧账仅余仓冲突') {
        await f.inspect(book => book.update(s => { delete s.job!.manualBalance!.conflict; }));
      }
      if (mode !== '不断线') await f.restart();
      const retry = async () => f.send((await f.preview('reduce')).previewId, 'third');
      if (deny) {
        await assert.rejects(retry(), /持仓身份/);
        await assert.rejects(f.reconcile('recheck'), /持仓身份/);
        assert.deepEqual(f.orders.map(o => o.filled), filled);
        assert.equal(f.state().job!.manualResidual?.conflict, true);
        if (mode !== '旧账仅余仓冲突') assert.equal(f.state().job!.manualBalance?.conflict, true);
        assert.equal(f.state().job!.manualBalance?.text, f.orders[1].text);
        assert.equal(f.state().owned.GATE, '1');
        assert.equal(f.state().inBatch, true);
      } else {
        if (!last) await retry();
        assert.deepEqual(f.orders.map(o => o.filled), last ? filled : ['2', '2', '1']);
        assert.deepEqual(f.state().owned, f.positions);
        assert.equal(f.state().inBatch, false);
        assert.equal(f.state().job!.manualBalance, undefined);
        assert.equal(f.state().job!.manualResidual, undefined);
      }
      assert.equal(f.flags.reserved, 0);
    });
  }
});

test('手动平衡查原号已见首仓或归零后核零，重启不得恢复上一笔余仓授权', async t => {
  for (const strategy of ['hedge', 'reduce'] as const) {
    await t.test(strategy, async t => {
      const f = await fixture(t, true);
      f.flags.max = '3';
      await f.send((await f.preview('reduce')).previewId);
      f.flags.zero = true;
      f.flags.onLookup = async () => {
        f.flags.onLookup = async () => {};
        f.flags.snapshot = strategy === 'hedge' ? { ...f.positions, BINANCE: '-2' } : flat();
        await f.observe();
        f.flags.snapshot = undefined;
      };
      await f.send((await f.preview(strategy)).previewId, 'second');
      assert.equal(f.state().job!.manualBalance, undefined);
      assert.equal(f.state().job!.manualResidual?.conflict, true);
      f.flags.zero = false;
      await f.restart();
      await assert.rejects(f.preview('reduce'), /持仓身份/);
      assert.deepEqual(f.orders.map(o => o.filled), ['3', '0']);
      assert.equal(f.state().owned.GATE, '2');
      assert.equal(f.state().inBatch, true);
    });
  }
});

// 从预览、启动和首腿成交进入真实残腿，次腿核仓超时。B 腿挂单沿用已有待核任务，平衡仍发送 KORU FOK。
async function manualFlat(t: TestContext, scenario: 'zero' | 'close' | 'makerB', secondary = false, zeroCount = 1) {
  const f = await fixture(t, true, scenario === 'makerB');
  const pair = legacyKoruPair('BINANCE'), portfolioKey = pairKey(pair);
  const view = () => f.service.state('BINANCE', subject, { pair });
  const close = scenario === 'close', zero = scenario === 'zero';
  if (scenario !== 'makerB') {
    const plan = f.state().job!.plan;
    Object.assign(f.positions, flat());
    await f.restart(false, s => {
      s.owned = flat();
      s.inBatch = false;
      s.job = secondary ? { ...s.job!, plan: { ...plan, short: 'OKX' }, status: 'stopped', stopRequested: true } : null;
      if (secondary) s.activePair = legacyKoruPair('OKX');
    });
    const start = async (action: 'open' | 'close') => {
      const { previewId } = await f.service.preview({ ...plan, pair, action }, subject);
      await f.service.command('start', { confirm: true, requestId: action, previewId }, subject);
      await f.service.tick();
    };
    if (close) {
      await start('open');
      assert.equal((await view()).job!.status, 'completed');
    }
    f.flags.afterOrder = () => { f.flags.loseRead = true; };
    await start(close ? 'close' : 'open');
    f.flags.loseRead = false;
    f.flags.afterOrder = () => {};
    assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.filled]), close
      ? [['GATE', 'BUY', '5'], ['BINANCE', 'SELL', '5'], ['GATE', 'SELL', '5']] : [['GATE', 'BUY', '5']]);
    assert.equal((await view()).job!.status, 'review');
  }
  const reduce = async (requestId: string) => {
    const { previewId } = await f.service.balancePreview({ strategy: 'reduce', slippageBps: '10', portfolioKey }, subject);
    await f.send(previewId, requestId);
  };
  f.flags.max = '3';
  const first = f.orders.length;
  await reduce('first-reduce');
  if (zero) {
    f.flags.zero = true;
    for (let i = 0; i < zeroCount; i++) await reduce('zero-reduce-' + i);
    f.flags.zero = false;
  }
  const venue = close ? 'BINANCE' : 'GATE';
  f.flags.afterOrder = () => {
    f.ids[venue] = '99';
    f.flags.snapshot = { ...flat(), [venue]: close ? '-2' : '2' };
    // 真实查单解析在限价 FOK 上省略默认时效。
    if (scenario === 'makerB') delete f.orders.at(-1)!.tif;
  };
  await reduce('last-reduce');
  f.flags.snapshot = undefined;
  const sent = f.orders.slice(first);
  assert.deepEqual(sent.map(o => o.filled), zero ? ['3', ...Array(zeroCount).fill('0'), '2'] : ['3', '2']);
  assert.ok(sent.every(o => o.venue === venue && o.side === (close ? 'BUY' : 'SELL') && o.reduceOnly));
  assert.deepEqual(f.positions, flat());
  assert.deepEqual(f.state().owned, flat());
  const original = (await view()).job!;
  assert.equal(original.manualBalance?.conflict, true);
  assert.equal(original.manualResidual?.text, sent[0].text);
  await assert.rejects(f.service.command('control', { requestId: 'check', action: 'reconcile', confirm: true,
    jobId: original.id }, subject), /持仓身份/);
  await f.restart();
  t.mock.timers.tick(10000);
  const handoff = async (requestId: string, current?: Awaited<ReturnType<typeof view>>) => {
    const s = current ?? await view();
    return f.service.command('control', { requestId, action: 'handoff', confirm: true, jobId: s.job!.id, portfolioKey,
      version: s.portfolio!.handoffVersion!, revision: s.revision, bindingVersion: s.bindingVersion }, subject);
  };
  const finish = async () => {
    const s = await view(), count = f.orders.length;
    assert.equal(s.job!.status, 'review');
    assert.equal(s.job!.autoResume, undefined);
    assert.equal(s.flatKoruBalance, true);
    const reads = f.flags.reads, at = Date.now();
    await handoff('manual-finish', s);
    assert.equal(f.flags.reads - reads, 2);
    assert.equal(Date.now() - at, 3000);
    await f.restart();
    t.mock.timers.tick(90000);
    await f.service.tick();
    const job = (await view()).job!;
    assert.equal(job.status, 'stopped');
    assert.equal(job.stopRequested, true);
    assert.deepEqual(job.lastOrders, original.lastOrders);
    assert.deepEqual(job.manualBalance, original.manualBalance);
    assert.equal(job.done, original.done);
    assert.equal(f.orders.length, count);
  };
  return { f, view, handoff, finish, sent };
}

test('CX-FLAT-ZERO 分次手动只减夹一笔已核零，须逐笔核对原意图、受理号和执行账才能交接', async t => {
  const { f, view, handoff, finish, sent } = await manualFlat(t, 'zero');
  let saved!: Ledger['koruRefusals'];
  let index = 0;
  for (const edit of [
    (s: Ledger) => { delete s.koruRefusals![0].id; },
    (s: Ledger) => { s.koruRefusals![0].id = '99'; },
    (s: Ledger) => { s.koruRefusals![0].intent.qty = '1'; },
    (s: Ledger) => { s.koruRefusals![0].intent.side = 'BUY'; },
    (s: Ledger) => { s.koruRefusals![0].intent.price = '1'; },
    (s: Ledger) => { s.koruRefusals![0].intent.venue = 'OKX'; },
    (s: Ledger) => { s.koruRefusals![0].intent.text = sent[0].text; },
    (s: Ledger) => { s.koruRefusals![0].status = 'REJECT'; },
    (s: Ledger) => { s.koruRefusals!.push(s.koruRefusals![0]); },
    (s: Ledger) => { s.koruRefusals = []; },
    (s: Ledger) => { delete s.koruRefusals; },
  ]) {
    await f.restart(false, s => {
      saved ??= structuredClone(s.koruRefusals);
      assert.equal(saved![0].intent.text, sent[1].text);
      s.koruRefusals = structuredClone(saved);
      edit(s);
    });
    t.mock.timers.tick(10000);
    assert.equal((await view()).flatKoruHandoff, undefined);
    await assert.rejects(handoff('denied-' + index++));
    assert.equal(f.state().inBatch, true);
  }
  await f.restart(false, s => {
    delete s.koruHistoryMissing;
    s.koruRefusals = saved;
  });
  t.mock.timers.tick(10000);
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const swap = db.prepare('UPDATE executions SET jobId=? WHERE text=?');
    const jobId = f.state().job!.id;
    assert.equal(swap.run('other', sent[1].text).changes, 1);
    await assert.rejects(handoff('missing-zero'));
    swap.run(jobId, sent[1].text);
    const current = await view();
    assert.equal(current.flatKoruBalance, true);
    f.flags.delay = async () => {
      db.prepare("UPDATE executions SET payload=json_set(payload,'$._hedgeConflict',1) WHERE text=?").run(sent[1].text);
    };
    await assert.rejects(handoff('late-conflict', current));
    assert.equal(f.state().inBatch, true);
    f.flags.delay = async () => {};
    assert.equal((await view()).flatKoruHandoff, undefined);
    db.prepare("UPDATE executions SET payload=json_remove(payload,'$._hedgeConflict') WHERE text=?").run(sent[1].text);
    await finish();
    assert.equal(db.prepare('SELECT count(*) AS n FROM executions WHERE jobId=?').get(jobId)!.n, 4);
  } finally { db.close(); }
});

test('CX-FLAT-ZERO 超过最近二十笔的核零和余仓原号仍须逐笔匹配，漏掉首个索引时不得交接', async t => {
  const { f, view, handoff, finish } = await manualFlat(t, 'zero', false, 21);
  assert.equal((await view()).job!.lastOrders.length, 20);
  let saved!: Ledger['koruRefusals'];
  await f.restart(false, s => {
    saved = structuredClone(s.koruRefusals);
    s.koruRefusals!.shift();
  });
  t.mock.timers.tick(10000);
  assert.equal((await view()).flatKoruHandoff, undefined);
  await assert.rejects(handoff('incomplete-index'));
  await f.restart(false, s => { s.koruRefusals = saved; });
  t.mock.timers.tick(10000);
  await finish();
});

test('CX-FLAT-ZERO 副组交接二读的原始挂单页出现同号成交，后续空页与重启不能消除反证', async t => {
  for (const other of [false, true]) await t.test(other ? '异户不认领' : '同户原号冲突', async t => {
    const { f, view, sent, handoff, finish } = await manualFlat(t, 'zero', true);
    const zero = sent[1], s = await view();
    assert.equal(s.flatKoruBalance, true);
    const reads = f.flags.reads;
    f.flags.delay = async () => {
      f.flags.openRows = [{ user_id: other ? '98' : uid, order_id: zero.id, text: zero.text, symbol: gate,
        type: 'LIMIT', time_in_force: 'FOK', position_side: 'NONE', side: zero.side, reduce_only: 'true',
        price: zero.price, qty: zero.qty, executed_qty: zero.qty, executed_avg_price: zero.price,
        state: 'FILLED', update_time: String(Date.now()) }];
    };
    await assert.rejects(handoff('contradiction', s));
    assert.equal(f.flags.reads - reads, 2);
    f.flags.delay = async () => {};
    f.flags.openRows = undefined;
    if (other) return finish();
    for (const phase of ['clean', 'restart']) {
      if (phase === 'restart') await f.restart();
      t.mock.timers.tick(10000);
      const current = await view();
      assert.equal(current.flatKoruHandoff, undefined);
      assert.equal(current.job!.pending?.text, zero.text);
      await assert.rejects(handoff(phase, current));
      assert.equal(f.state().inBatch, true);
      assert.deepEqual(f.orders.map(o => o.filled), ['5', '3', '0', '2']);
    }
  });
});

test('CX-FLAT-CLOSE 平仓首腿已卖出，手动买回全部空腿后只终止对应组合并保留换仓反证', async t => {
  for (const secondary of [false, true]) await t.test(secondary ? '副组交接' : '主组交接', async t => {
    const { f, view, handoff, finish } = await manualFlat(t, 'close', secondary);
    const current = await view();
    assert.equal(current.job!.done, '5');
    const main = () => f.service.state('OKX', subject, { pair: legacyKoruPair('OKX') });
    const before = secondary && await main();
    const reads = f.flags.reads;
    f.flags.delay = async () => { f.flags.live = true; };
    await assert.rejects(handoff('second-read-order', current), /挂单/);
    assert.equal(f.flags.reads - reads, 2);
    f.flags.delay = async () => {};
    f.flags.live = false;
    assert.equal((await view()).job!.status, 'review');
    await finish();
    if (before) {
      const after = await main();
      assert.deepEqual(after.job, before.job);
      assert.deepEqual(after.owned, before.owned);
    }
  });
  await t.test('B 腿挂单任务中的手动 FOK 省略默认时效', async t => {
    const { finish } = await manualFlat(t, 'makerB');
    await finish();
  });
});

test('CX-FLAT-PRUNE 未结任务保留已受理的手动平衡回执，已丢失且无直接依据的旧账拒绝交接', async t => {
  const { f, view, request, handoff } = await flatBalance(t, true);
  const status = () => f.service.status('balance', 'balance', subject).state;
  assert.equal(status(), 'accepted');
  const save = async (i: number) => {
    const s = f.state();
    await f.service.command('portfolio', { confirm: true, action: 'save', requestId: 'save-' + i,
      bindingVersion: s.bindingVersion, version: s.portfolio!.version, pair: legacyKoruPair('BINANCE') }, subject);
  };
  for (let i = 0; i < 565; i++) await save(i);
  await f.restart();
  t.mock.timers.tick(10000);
  assert.equal(f.service.status('portfolio', 'save-0', subject).state, 'unknown');
  assert.equal(status(), 'accepted');
  assert.equal((await view()).flatKoruBalance, true);
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    const prior = db.prepare("SELECT receipt FROM commands WHERE requestId='balance'").get()!.receipt;
    db.exec("UPDATE commands SET receipt=NULL WHERE requestId='balance'");
    assert.equal((await view()).flatKoruHandoff, undefined);
    await assert.rejects(handoff('missing-receipt', await request()));
    db.prepare("UPDATE commands SET receipt=? WHERE requestId='balance'").run(prior);
    await handoff('preserved', await request());
    assert.equal(f.state().job!.status, 'stopped');
    assert.deepEqual(f.orders.map(o => o.filled), ['5']);
    for (let i = 565; i < 629; i++) await save(i);
    assert.equal(status(), 'unknown');
  } finally { db.close(); }
});

test('CX-MANUAL-LATE 下一笔核仓后才返回的异号仍否决同批余仓，重启不能续减', async t => {
  for (const mode of ['迟到异号', '迟到异时', '跨两笔异号', '补齐时原腿换号', '原仓续减', '补齐时新腿正常', '全平后新任务']) {
    await t.test(mode, async t => {
      const f = await fixture(t, true);
      const reopen = mode === '全平后新任务', multi = mode === '跨两笔异号';
      const opening = mode.startsWith('补齐');
      f.flags.max = reopen ? '3' : multi ? '1' : '2';
      await f.send((await f.preview('reduce')).previewId);
      f.pending();
      let begin!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { begin = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      f.flags.delay = async () => { f.flags.delay = async () => {}; begin(); await held; };
      if (mode === '迟到异时') f.created.GATE = '1700000000100';
      else if (mode !== '原仓续减' && mode !== '补齐时新腿正常') f.ids.GATE = '99';
      const earlier = f.observe();
      await entered;
      f.ids.GATE = '1';
      f.created.GATE = '1700000000000';
      await f.send((await f.preview(opening ? 'hedge' : 'reduce')).previewId, 'second');
      if (multi) await f.send((await f.preview('reduce')).previewId, 'third');
      assert.equal(f.state().job!.pending, null);
      assert.equal(f.state().job!.manualBalance, undefined);
      if (reopen) {
        assert.equal(f.state().inBatch, false);
        assert.deepEqual(f.state().owned, flat());
        f.flags.max = '50000';
        f.ids.GATE = '77';
        await f.reopen();
        release();
        await earlier;
        assert.equal(f.state().job!.status, 'completed');
        assert.deepEqual(f.orders.map(o => o.filled), ['3', '2', '5', '5']);
        assert.deepEqual(f.state().owned, { ...flat(), GATE: '5', BINANCE: '-5' });
        return;
      }
      const residual = f.state().job!.manualResidual!;
      assert.equal(residual.text, f.orders.at(-1)!.text);
      assert.equal(residual.conflict, undefined);
      release();
      await earlier;
      await f.restart();
      const retry = async () => f.send((await f.preview(opening ? 'hedge' : 'reduce')).previewId, 'retry');
      if (mode === '原仓续减' || mode === '补齐时新腿正常') {
        await retry();
        assert.deepEqual(f.orders.map(o => o.filled), ['2', '2', '1']);
        assert.deepEqual(f.state().owned, opening ? { ...flat(), GATE: '3', BINANCE: '-3' } : flat());
        assert.equal(f.state().inBatch, false);
      } else {
        await assert.rejects(retry(), /持仓身份/);
        await assert.rejects(f.reconcile('recheck'), /持仓身份/);
        assert.deepEqual(f.orders.map(o => o.filled), multi ? ['1', '1', '1'] : ['2', '2']);
        assert.equal(f.state().job!.manualResidual!.conflict, true);
        assert.equal(f.state().owned.GATE, opening ? '3' : multi ? '2' : '1');
        assert.equal(f.state().inBatch, true);
      }
      assert.equal(f.flags.reserved, 0);
    });
  }
});
