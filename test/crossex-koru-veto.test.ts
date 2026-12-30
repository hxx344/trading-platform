import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { autoResumeAt, grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { createClient } from '../src/crossex/client.ts';
import { capturePush, checkLateRouterEvidence, privateReads } from '../src/crossex/evidence.ts';
import { executeBatch, executeHedgeTick, markRestart, type Runtime } from '../src/crossex/execution.ts';
import { MAX_KORU_REFUSALS } from '../src/crossex/koru-hedge-veto.ts';
import { ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';

type Route = 'koru-h-' | 'koru-bh-';
const uid = '42', gate = 'GATE_FUTURE_KORU_USDT', short = 'BINANCE_FUTURE_KORU_USDT';

// 真实的 FOK 临发检查、HTTP 400 分类和原号核对，仅替换传输。交易所读数故意不反映被拒单的成交。
function fixture(t: TestContext, route: Route) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-koru-veto-'));
  let at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => t.mock.timers.reset());
  const now = () => at;
  let store = ledgerStore(), book = openLedger(dir, () => {}, undefined, now, undefined, store);
  book.update(s => {
    s.binding = { uid, fingerprint: 'fixture' };
    s.job = {
      id: 'koru', status: 'running', message: '', done: '0', batches: 0, nextAt: at, createdAt: at,
      updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
      plan: { action: 'open', mode: 'fok', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 5,
        spreadBps: '-10', slippageBps: '10', capital: '100000', gateLeverage: '10', shortLeverage: '10',
        feeBps: '5', dividend: '0' },
    };
    grantAutoResume(s.job);
  });
  let reads = privateReads(book, now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const sends: string[] = [], orders = new Map<string, Record<string, unknown>>();
  const hooks = {
    reject: true,
    lost: false,
    beforeGuard() {},
    afterSend() {},
    readingPositions() {},
  };
  const fake: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.split('/crossex/')[1];
    if (path === 'accounts') return Response.json({
      user_id: uid, account_mode: 'CROSS_EXCHANGE', position_mode: 'SINGLE', exchange_type: 'CROSSEX',
      margin_balance: '100000', available_margin: '100000', initial_margin: '0', maintenance_margin: '0',
      initial_margin_rate: '0', maintenance_margin_rate: '0',
    });
    if (path === 'positions/leverage') return Response.json({
      [gate]: '10', [short]: '10', OKX_FUTURE_KORU_USDT: '10',
    });
    if (path === 'positions') hooks.readingPositions();
    if (path === 'positions') return Response.json([...orders.values()].map(o => ({
      user_id: uid, symbol: o.symbol, position_side: 'NONE', margin_mode: 'CROSS', leverage: '10',
      position_qty: o.side === 'BUY' ? '10' : '-10', position_id: o.order_id,
      create_time: o.update_time, update_time: o.update_time,
    })));
    if (['open_orders', 'history_orders', 'history_trades'].includes(path)) return Response.json([]);
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sends.push(body.text);
      const id = String(sends.length);
      if (body.side === 'SELL') {
        hooks.afterSend();
        if (hooks.lost) throw new Error('断线');
        if (hooks.reject) return Response.json({ label: 'TRADE_ORDER_FOK_FAILED' }, { status: 400 });
      }
      orders.set(id, { ...body, user_id: uid, order_id: id, state: 'FILLED', executed_qty: body.qty,
        executed_avg_price: body.price, update_time: String(at) });
      return Response.json({ text: body.text, order_id: id });
    }
    const order = orders.get(path.slice('orders/'.length));
    return order ? Response.json(order) : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
  };
  let wait = route === 'koru-bh-';
  function quote(venue: 'GATE' | 'BINANCE'): Quote {
    const bid = venue === 'GATE' ? '9.99' : wait && sends.length ? '9' : '10.01';
    const ask = venue === 'GATE' ? '10' : '10.02';
    return {
      venue, at, bid, ask, bids: [[bid, '1000']], asks: [[ask, '1000']], mark: '10', markAt: at,
      capacity: null, capacityAt: at, capacityError: null, funding: '0', nextFunding: at + 90000, ruleAt: at, error: null,
      rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
        defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
    };
  }
  const runtime = (): Runtime => ({
    book, now, reads, stopping: () => false, async pause(ms) { at += ms; }, async cancelMaker() { assert.fail(); },
    market: { async read() { return { gate: quote('GATE'), short: quote('BINANCE') }; } },
    client: guard => createClient({ key: 'fictional-key', secret: 'fictional-secret' }, fake, () => {
      if (book.state.job?.pending?.side === 'SELL') hooks.beforeGuard();
      guard!();
    }, uid),
  });
  function restart() {
    book.close();
    store = ledgerStore();
    book = openLedger(dir, () => {}, undefined, now, undefined, store);
    reads = privateReads(book, now);
    markRestart(book, at);
  }
  const resume = () => runAutoResume({ runtime: runtime(), lock: async () => {}, checkLock() {}, guardL205() {} });
  async function first() {
    await executeBatch(runtime());
    assert.equal(book.state.owned.GATE, '10', book.state.job?.message);
    if (wait) {
      wait = false;
      assert.equal(sends.length, 1);
      restart();
      await resume();
    }
    assert.equal(sends.length, 2, book.state.job?.message);
    assert.ok(sends[1].startsWith(route));
  }
  function advance(ms: number) {
    t.mock.timers.tick(ms);
    at += ms;
  }
  async function retry(delay = route === 'koru-h-' ? 2000 : 100) {
    advance(delay);
    if (book.state.job?.status === 'running') await executeHedgeTick(runtime());
    else if ((autoResumeAt(book.state) ?? Infinity) <= at) await resume();
  }
  const trade = (text = sends[1]) => ({
    user_id: uid, symbol: short, side: 'SELL', order_id: '22', transaction_id: '333',
    qty: '10', price: '10.01', create_time: String(at), text,
  });
  function recent(row: unknown) {
    const r = reads.begin()!;
    try { r.watch.capture(row, true); } finally { r.finish(); }
  }
  function held() {
    const { job, owned } = book.state;
    assert.equal(sends.length, 2, job?.message);
    assert.equal(job?.pending?.text, sends[1]);
    assert.equal(job?.status, 'review');
    assert.equal(job.autoResume, undefined);
    assert.equal(book.state.pendingConflict, true);
    assert.equal(job.done, '0');
    assert.deepEqual(owned, { GATE: '10', BINANCE: '0', OKX: '0' });
    assert.deepEqual(book.currentExecutions(10).map(o => o.text), [sends[0]]);
  }
  function peer() {
    const group = openLedger(dir, () => {}, undefined, now, undefined, store, 'peer');
    t.after(() => group.close());
    return privateReads(group, now, undefined, () => [book]);
  }
  return { first, retry, restart, now, sends, hooks, recent, trade, held, peer, dir, advance,
    get book() { return book; }, get reads() { return reads; } };
}

test('CX-HEDGE-VETO KORU 同步拒单前的无客户号逐笔阻止换号再次开空', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    f.hooks.afterSend = () => f.recent(f.trade(''));
    await f.first();
    f.advance(100);
    f.recent(f.trade());
    await f.retry(route === 'koru-h-' ? 1900 : 0);
    f.held();
    f.restart();
    f.held();
  });
});

test('CX-HEDGE-VETO KORU 无早到候选时拒后迟到原号成交跨重启阻止补发', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) {
    for (const restart of [false, true]) await t.test(route + (restart ? ' 重启' : ' 不重启'), async t => {
      const f = fixture(t, route);
      await f.first();
      assert.equal(f.book.state.job!.pending, null);
      if (restart) f.restart();
      f.advance(100);
      f.recent(f.trade());
      await f.retry(route === 'koru-h-' ? 1900 : 0);
      f.held();
    });
  }
});

test('KORU 两类同步拒单没有反证时按原退避换号一次并核实十股', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    await f.first();
    f.hooks.reject = false;
    await f.retry();
    assert.equal(f.sends.length, 3, f.book.state.job?.message);
    assert.notEqual(f.sends[1], f.sends[2]);
    assert.equal(f.book.state.job?.done, '10');
    assert.equal(f.book.state.owned.BINANCE, '-10');
    assert.equal(f.book.state.koruRefusals, undefined);
  });
});

test('KORU 同户分页、跨组近期和推送只否决，不认领受理号或成交', async t => {
  for (const source of ['页面', '跨组', '推送', '双客户号冲突', '错向', '无效户号']) await t.test(source, async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    const row = f.trade();
    if (source === '页面') f.reads.routerVeto([row], true, true);
    else if (source === '跨组') {
      const read = f.peer().begin()!;
      read.watch.capture([row], true);
      read.finish();
    } else if (source === '推送') checkLateRouterEvidence(f.book, row, true, f.now());
    else if (source === '双客户号冲突') capturePush(f.book, { ...row, text: 'other', client_order_id: row.text }, true);
    else if (source === '错向') f.recent({ ...row, side: 'BUY' });
    else f.recent({ ...row, user_id: ' ' });
    await f.retry();
    f.held();
    assert.equal(f.book.state.pendingId, null);
    if (['页面', '跨组', '推送'].includes(source)) assert.equal(f.book.state.pendingPositive, true);
  });
});

test('KORU 异户同客户号、异合约同受理号和过早的无号记录不否决正常补齐', async t => {
  const f = fixture(t, 'koru-bh-');
  f.hooks.afterSend = () => f.recent([
    { ...f.trade(), user_id: '41' },
    { ...f.trade(''), symbol: 'BINANCE_FUTURE_ETH_USDT' },
    { ...f.trade(''), create_time: String(f.now() - 120_001) },
  ]);
  await f.first();
  f.hooks.afterSend = () => {};
  f.reads.routerVeto([{ ...f.trade(), user_id: '41' }, { ...f.trade(''), symbol: gate }], true, true);
  f.hooks.reject = false;
  await f.retry();
  assert.equal(f.sends.length, 3);
  assert.equal(f.book.state.job!.done, '10');
});

test('KORU 拒单前跨组无号委托和在途分页返回的候选均交人工', async t => {
  for (const source of ['同户委托', '分页逐笔']) await t.test(source, async t => {
    const f = fixture(t, 'koru-bh-');
    const peer = f.peer();
    f.hooks.afterSend = () => {
      if (source === '同户委托') {
        peer.routerVeto({ user_id: uid, order_id: '11', symbol: short, side: 'SELL', state: 'OPEN',
          update_time: String(f.now()), qty: '10' }, false);
      } else {
        const pages = f.book.historyPages;
        const wait = new Promise<void>(resolve => setImmediate(() => {
          peer.routerVeto([f.trade('')], true, true);
          pages.pending.delete(wait);
          resolve();
        }));
        pages.pending.add(wait);
      }
    };
    await f.first();
    assert.equal(f.book.state.pendingAliases?.length, 1);
    f.held();
    f.restart();
    f.held();
  });
});

test('KORU 已拒原号反证恰在下一单临发到达，明确未发的临时原号不进入反证窗口', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    await f.first();
    let local = '';
    f.hooks.beforeGuard = () => {
      local = f.book.state.job!.pending!.text;
      checkLateRouterEvidence(f.book, f.trade(), true, f.now());
    };
    await f.retry();
    assert.ok(local && local !== f.sends[1]);
    f.held();
    assert.deepEqual(f.book.state.koruRefusals?.map(r => r.intent.text), [f.sends[1]]);
  });
});

test('KORU 已拒原号的反证不覆盖另一笔在途，后者核清后恢复原争议', async t => {
  for (const lost of [true, false]) await t.test(lost ? '后单断线' : '后单已成', async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    f.hooks.reject = false;
    f.hooks.lost = lost;
    let active = '';
    f.hooks.afterSend = () => {
      f.reads.routerVeto(f.trade(), true, true);
      active = f.book.state.job!.pending!.text;
    };
    await f.retry();
    assert.equal(f.sends.length, 3);
    assert.equal(active, f.sends[2]);
    f.restart();
    await f.retry();
    const { job, owned } = f.book.state;
    assert.equal(job?.pending?.text, lost ? f.sends[2] : f.sends[1]);
    assert.equal(job?.status, 'review');
    assert.equal(job.autoResume, undefined);
    assert.equal(job.done, lost ? '0' : '10');
    assert.equal(owned.BINANCE, lost ? '0' : '-10');
    assert.equal(f.sends.length, 3);
  });
});

test('KORU 旧拒单的反证写盘失败仍冻结本批，重启保留争议原号', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    assert.throws(() => f.recent(f.trade()));
    assert.equal(f.book.blocked, true);
  } finally {
    db.close();
  }
  f.restart();
  await f.retry();
  f.held();
});

test('KORU 在途同户读取未返回前不补发，空读重验后可以继续', async t => {
  for (const hit of [true, false]) await t.test(hit ? '出现反证' : '无反证', async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    const read = f.peer().begin()!;
    f.hooks.reject = false;
    const tick = f.retry();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sends.length, 2);
    if (hit) read.watch.capture(f.trade(), true);
    read.finish();
    await tick;
    if (hit) f.held();
    else {
      assert.equal(f.sends.length, 3);
      assert.equal(f.book.state.job?.done, '10');
    }
  });
});

test('KORU 同一批达到拒单原号上限时停发，最早原号仍可否决', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  f.book.update(s => {
    const first = s.koruRefusals![0];
    for (let i = 1; i < MAX_KORU_REFUSALS; i++) {
      s.koruRefusals!.push({ ...first, intent: { ...first.intent, text: first.intent.text + i } });
    }
  });
  await f.retry();
  assert.equal(f.sends.length, 2);
  assert.equal(f.book.state.koruRefusals?.length, MAX_KORU_REFUSALS);
  assert.equal(f.book.state.job?.autoResume, undefined);
  f.recent(f.trade());
  f.held();
});

test('KORU 补齐已成交但核仓期间又有在途同户读取，不能提前结束拒单核对', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    await f.first();
    const peer = f.peer();
    let during: ReturnType<typeof peer.begin>;
    f.hooks.reject = false;
    f.hooks.readingPositions = () => {
      if (f.sends.length === 3) during ??= peer.begin();
    };
    await f.retry();
    assert.ok(during);
    assert.ok(f.book.state.inBatch);
    during.watch.capture(f.trade(), true);
    during.finish();
    assert.equal(f.book.state.job?.pending?.text, f.sends[1]);
    assert.equal(f.book.state.job?.status, 'review');
    assert.equal(f.book.state.job?.autoResume, undefined);
    assert.equal(f.book.state.job?.done, '10');
    assert.equal(f.book.state.owned.BINANCE, '-10');
  });
});
