import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { autoResumeAt, grantAutoResume, runAutoResume } from '../src/crossex/auto-resume.ts';
import { candidateAliases, classify, createClient } from '../src/crossex/client.ts';
import { capturePush, checkLateRouterEvidence, privateReads } from '../src/crossex/evidence.ts';
import { executeBatch, executeHedgeTick, markRestart, verifyResolveConflict, type Runtime } from '../src/crossex/execution.ts';
import { MAX_KORU_REFUSALS } from '../src/crossex/koru-hedge-veto.ts';
import { ledgerStore, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { projectAccount } from '../src/crossex/portfolio-account.ts';
import { executionConfirmation } from '../src/crossex/service-command.ts';
import { resumeHedge } from '../src/crossex/service-control.ts';
import { resumePolicy } from '../src/crossex/service-start.ts';
import { exchange, type Row } from './crossex-ws-fixture.ts';

type Route = 'koru-h-' | 'koru-bh-';
const uid = '42', gate = 'GATE_FUTURE_KORU_USDT', short = 'BINANCE_FUTURE_KORU_USDT';

// 真实的 FOK 临发检查、HTTP 400 分类和原号核对，仅替换传输。交易所读数故意不反映被拒单的成交。
function fixture(t: TestContext, route: Route, closing = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cx-koru-veto-'));
  let at = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: at });
  t.after(() => t.mock.timers.reset());
  const now = () => at;
  let failedWrites = 0;
  const assertWriter = () => {
    if (failedWrites > 0) { failedWrites--; throw new Error('模拟写入失败'); }
  };
  let store = ledgerStore(), book = openLedger(dir, assertWriter, undefined, now, undefined, store);
  book.update(s => {
    s.binding = { uid, fingerprint: 'fixture' };
    s.job = {
      id: 'koru', status: 'running', message: '', done: '0', batches: 0, nextAt: at, createdAt: at,
      updatedAt: at, validUntil: at + 86_400_000, pending: null, lastOrders: [],
      plan: { action: 'open', mode: 'fok', short: 'BINANCE', qty: '20', slice: '10', intervalSec: 5,
        spreadBps: '-10', slippageBps: '10', capital: '100000', gateLeverage: '10', shortLeverage: '10',
        feeBps: '5', dividend: '0' },
    };
    if (closing) {
      s.activePair = legacyKoruPair('BINANCE');
      s.owned = { GATE: '10', BINANCE: '-10', OKX: '0' };
      Object.assign(s.job.plan, { action: 'close', qty: '10', spreadBps: '-100' });
    }
    grantAutoResume(s.job);
  });
  let reads = privateReads(book, now);
  t.after(() => { book.close(); rmSync(dir, { recursive: true, force: true }); });
  const sends: string[] = [], orders = new Map<string, Record<string, unknown>>();
  const hooks = {
    reject: true,
    zero: false,
    executedZero: '0',
    history: [] as Record<string, unknown>[],
    trades: [] as Record<string, unknown>[],
    tradePage: undefined as ((url: URL) => Response) | undefined,
    positionLag: 0,
    position(_order: Record<string, unknown>): Record<string, unknown> { return {}; },
    latest: {} as Record<string, unknown>,
    open: [] as Record<string, unknown>[],
    lost: false,
    beforeGuard() {},
    afterSend(): void | Promise<void> {},
    readingPositions() {},
    beforeLookup(): void | Promise<void> {},
    directed(_source: 'POST' | '详情' | '历史', _original: Record<string, unknown>): Response | undefined { return; },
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
    if (path === 'positions' && closing) {
      const closed = [...orders.values()].filter(o => o.executed_qty === '10').map(o => o.symbol);
      return Response.json([gate, short].filter(symbol => !closed.includes(symbol)).map(symbol => ({
        user_id: uid, symbol, position_side: 'NONE', margin_mode: 'CROSS', leverage: '10',
        position_qty: symbol === gate ? '10' : '-10', position_id: symbol === gate ? '41' : '42',
        create_time: String(book.state.job!.createdAt - 1000), update_time: String(at),
      })));
    }
    if (path === 'positions') return Response.json([...orders.values()].filter(o => o.executed_qty !== '0' && (o.state === 'FILLED' || o.state === 'CANCELLED')).map(o => ({
      user_id: uid, symbol: o.symbol, position_side: 'NONE', margin_mode: 'CROSS', leverage: '10',
      position_qty: o.side === 'BUY' ? o.executed_qty : '-' + o.executed_qty, position_id: o.order_id,
      create_time: o.update_time, update_time: String(Number(o.update_time) - (o.side === 'SELL' ? hooks.positionLag : 0)),
      ...hooks.position(o),
    })));
    if (path === 'open_orders') return Response.json(hooks.open);
    if (path === 'history_orders') {
      const text = new URL(String(url)).searchParams.get('text');
      const original = text && [...orders.values()].find(o => o.text === text);
      if (original) return hooks.directed('历史', original) ?? Response.json(hooks.history);
      return Response.json(hooks.history);
    }
    if (path === 'history_trades') return hooks.tradePage?.(new URL(String(url))) ?? Response.json(hooks.trades);
    if (path === 'orders' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      sends.push(body.text);
      const id = String(sends.length);
      if (closing ? body.symbol === short : body.side === 'SELL') {
        hooks.latest = { ...body, user_id: uid, order_id: '22', state: 'FILLED', executed_qty: '10',
          executed_avg_price: '10.01', update_time: String(at) };
        await hooks.afterSend();
        if (hooks.lost) throw new Error('断线');
        if (hooks.zero) {
          orders.set(id, { ...body, user_id: uid, order_id: id, state: 'REJECT', reason: 'TRADE_ORDER_FOK_FAILED',
            executed_qty: hooks.executedZero, executed_avg_price: '', update_time: String(at) });
          return hooks.directed('POST', orders.get(id)!) ?? Response.json({ text: body.text, order_id: id });
        }
        if (hooks.reject) return Response.json({ label: 'TRADE_ORDER_FOK_FAILED' }, { status: 400 });
      }
      orders.set(id, { ...body, user_id: uid, order_id: id, state: 'FILLED', executed_qty: body.qty,
        executed_avg_price: body.price, update_time: String(at) });
      return Response.json({ text: body.text, order_id: id });
    }
    if (path.startsWith('orders/') && sends.length > 1) await hooks.beforeLookup();
    const key = path.slice('orders/'.length);
    const order = orders.get(key) ?? [...orders.values()].find(o => o.text === key);
    return order ? hooks.directed('详情', order) ?? Response.json(order)
      : Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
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
    book = openLedger(dir, assertWriter, undefined, now, undefined, store);
    reads = privateReads(book, now);
    markRestart(book, at);
  }
  const resume = () => runAutoResume({ runtime: runtime(), lock: async () => {}, checkLock() {}, guardL205() {} });
  async function start() {
    await executeBatch(runtime());
    assert.equal(book.state.owned.GATE, closing ? '0' : '10', book.state.job?.message);
  }
  async function first() {
    await start();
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
  async function history() {
    const read = reads.begin()!;
    try { return await runtime().client().history(read.watch); } finally { read.finish(); }
  }
  return { start, first, retry, restart, now, sends, hooks, recent, trade, held, peer, dir, advance, orders, history, runtime,
    failWrites(n: number) { failedWrites = n; }, get failedWrites() { return failedWrites; },
    waitSpread(value: boolean) { wait = value; },
    get book() { return book; }, get reads() { return reads; }, get store() { return store; } };
}

test('CX-VETO-BEFOREID 回号前同户同合约错客户号成交须在受理号一致时拦截核零', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) for (const kind of ['冲突', '冲突且错向', '异号', '异户', '异合约']) {
    await t.test(route + kind, async t => {
      const f = fixture(t, route);
      f.hooks.zero = true;
      f.hooks.afterSend = () => {
        const row = { ...f.trade('other'), order_id: kind === '异号' ? '8' : '2', side: kind === '冲突且错向' ? 'BUY' : 'SELL',
          user_id: kind === '异户' ? '99' : uid, symbol: kind === '异合约' ? gate : short };
        if (route === 'koru-h-') f.recent(row);
        else f.reads.routerVeto(row, true, true);
        assert.equal(f.book.state.pendingId, null);
        assert.equal(f.book.state.pendingFill, '0');
      };
      await f.first();
      f.hooks.afterSend = () => {};
      f.hooks.zero = f.hooks.reject = false;
      await f.retry();
      if (!kind.startsWith('冲突')) {
        assert.equal(f.sends.length, 3, f.book.state.job!.message);
        assert.equal(f.book.state.job?.done, '10');
        return;
      }
      assert.equal(f.sends.length, 2);
      f.restart();
      await f.retry(4000);
      f.held();
      assert.equal(f.book.state.pendingId, '2');
      assert.equal(f.book.state.pendingIdentityConflict, true);
      assert.equal(f.book.state.pendingFill, '0');
    });
  }
});

const executionFields = ['last_executed_qty', 'executed_amount', 'executed_avg_price',
  'last_executed_amount', 'last_executed_price', 'fee'];

test('CX-VETO-DIRECTED 定向回执和原号查单的身份冲突只作反证，重启也不能核零补发', async t => {
  for (const source of ['POST', '详情', '历史'] as const) {
    const kinds = ['错客户号', '缺户', '坏户', '错户', '错客户号带量价', source === 'POST' ? '回号同时报错' : '错客户号未回号', '干净'];
    for (const [i, kind] of kinds.entries()) {
      await t.test(source + kind, async t => {
        const f = fixture(t, 'koru-h-');
        f.hooks.zero = true;
        const lost = source !== 'POST' && kind.endsWith('未回号');
        let reached = false;
        f.hooks.directed = (step, original) => {
          if (original.order_id !== '2') return;
          if (step === 'POST' && lost) throw Error('受理回执丢失');
          if (step === '详情' && source === '历史') {
            return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
          }
          if (step !== source) return;
          reached = true;
          if (kind === '干净') return step === '历史' ? Response.json([original]) : undefined;
          if (kind === '回号同时报错') return Response.json({
            user_id: uid, text: original.text, order_id: '2', executed_amount: '100.10', label: 'TRADE_ORDER_FOK_FAILED',
          });
          const raw = kind === '错客户号带量价' ? {
            ...original, text: 'other', state: 'FILLED', executed_qty: '10', executed_avg_price: original.price,
            reason: undefined,
          } : {
            text: kind.startsWith('错客户号') ? 'other' : original.text, order_id: '2', symbol: short, side: 'SELL',
            user_id: kind === '缺户' ? undefined : kind === '坏户' ? ' ' : kind === '错户' ? '99' : uid,
            last_executed_qty: '1e0', executed_amount: '100.10',
          };
          return Response.json(step === '历史' ? [raw] : raw);
        };
        await f.first();
        assert.equal(reached, true, f.book.state.job?.message);
        f.hooks.directed = () => undefined;
        f.hooks.zero = f.hooks.reject = false;
        if (kind === '干净') {
          await f.retry();
          assert.equal(f.sends.length, 3);
          assert.equal(f.book.state.job?.done, '10');
          return;
        }
        if (i % 2) f.restart();
        await f.retry(8000);
        assert.equal(f.sends.length, 2, f.book.state.job?.message);
        assert.equal(f.book.state.pendingId, source === 'POST' || lost ? null : '2');
        assert.equal(f.book.state.pendingPositive, true);
        assert.equal(f.book.state.pendingConflict, true);
        assert.equal(f.book.state.pendingIdentityConflict, true);
        assert.equal(f.book.state.pendingFill, '0');
        assert.equal(f.book.state.pendingOrderAvg, null);
        assert.equal(f.book.state.pendingHedgeTerminal, undefined);
        assert.equal(f.book.state.pendingVetoId, undefined);
        f.restart();
        await f.retry(8000);
        f.held();
      });
    }
  }
});

test('CX-VETO-POST-UID 定向回执含执行事实须核户，缺户裸回号仍可按原号查单', async t => {
  for (const user_id of [undefined, null, uid]) for (const kind of ['满成', '核零', '裸回号']) {
    await t.test(String(user_id) + kind, async t => {
      const f = fixture(t, 'koru-h-');
      f.hooks.zero = true;
      f.hooks.directed = (step, original) => {
        if (step !== 'POST' || original.order_id !== '2') return;
        if (kind === '裸回号') return Response.json({ text: original.text, order_id: '2', user_id });
        const row = kind === '满成' ? { ...original, state: 'FILLED', executed_qty: '10',
          executed_avg_price: original.price, reason: undefined } : original;
        if (user_id === uid) f.orders.set('2', row);
        return Response.json({ ...row, user_id });
      };
      await f.first();
      f.hooks.zero = f.hooks.reject = false;
      if (user_id === uid || kind === '裸回号') {
        if (kind !== '满成') await f.retry();
        assert.equal(f.sends.length, kind === '满成' ? 2 : 3);
        assert.equal(f.book.state.job?.done, '10');
        assert.equal(f.book.state.owned.BINANCE, '-10');
        return;
      }
      f.restart();
      await f.retry(8000);
      assert.equal(f.sends.length, 2);
      assert.equal(f.book.state.pendingId, null);
      assert.equal(f.book.state.pendingFill, '0');
      assert.equal(f.book.state.pendingOrderAvg, null);
      assert.equal(f.book.state.pendingPositive, kind === '满成');
      assert.equal(f.book.state.pendingIdentityConflict, true);
      f.held();
    });
  }
});

test('CX-VETO-FIELDS 缺状态和累计量的非法执行字段在回号前后均阻止核零补发', async t => {
  for (const kind of ['回号后', '回号前', '未知状态', '无时间', '异户', '异号', '裸回号', '部分成交']) await t.test(kind, async t => {
    const f = fixture(t, 'koru-h-');
    const partial = kind === '部分成交';
    f.hooks.zero = !partial;
    f.hooks.reject = false;
    const inject = () => {
      const row: Record<string, unknown> = { text: f.sends[1], order_id: '2', user_id: uid, symbol: short,
        side: 'SELL', last_executed_qty: '1e0', update_time: String(f.now()) };
      if (kind === '回号前') row.text = '';
      if (kind === '未知状态') row.state = 'OTHER';
      if (kind === '无时间') delete row.update_time;
      if (kind === '异户') row.user_id = '99';
      if (kind === '异号') { row.text = ''; row.order_id = '9'; }
      if (kind === '裸回号') delete row.last_executed_qty;
      if (partial) Object.assign(row, { state: 'PARTIALLY_FILLED', executed_qty: '2', last_executed_qty: '2',
        executed_avg_price: f.hooks.latest.price, update_time: String(f.now() - 1) });
      capturePush(f.book, row, false);
    };
    if (kind === '回号前') f.hooks.afterSend = inject;
    else f.hooks.beforeLookup = inject;
    await f.first();
    f.hooks.beforeLookup = f.hooks.afterSend = () => {};
    f.hooks.zero = false;
    await f.retry();
    if (['异户', '异号', '裸回号', '部分成交'].includes(kind)) {
      assert.equal(f.sends.length, partial ? 2 : 3, f.book.state.job?.message);
      assert.equal(f.book.state.job?.done, '10');
      assert.equal(f.book.state.owned.BINANCE, '-10');
      return;
    }
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.pendingConflict, true);
    f.restart();
    await f.retry(4000);
    f.held();
    assert.equal(f.book.state.pendingId, '2');
    assert.equal(f.book.state.pendingFill, '0');
  });
});

test('KORU 六项执行字段按同一标准核验缺省、零值、非法数字和单独正成交线索', () => {
  const now = Date.now();
  const intent = { venue: 'BINANCE', side: 'SELL', tif: 'FOK', qty: '10', price: '1', reduceOnly: false,
    text: 'koru-bh-test' } as const;
  for (const state of [undefined, 'OTHER', 'OPEN', 'REJECT']) for (const qty of [undefined, '0.0000']) {
    for (const field of executionFields) for (const value of [undefined, '0.00', '1e0', '2']) {
      for (const orderId of [null, '2']) for (const time of [undefined, String(now)]) {
        const watch = { uid, intent, orderId, rebalanceSentAt: now, record() {} };
        const row = { user_id: uid, symbol: short, side: 'SELL', order_id: '2', state, executed_qty: qty,
          [field]: value, update_time: time };
        const lines = [{ row, trade: false }];
        const facts = orderId ? classify(watch, lines).seen : candidateAliases(watch, lines);
        const label = JSON.stringify({ state, qty, field, value, orderId, time });
        const conflict = value === '1e0' || (state === 'REJECT' && !qty) ||
          (value === '2' && (qty !== undefined || state === 'OPEN'));
        assert.equal(facts.some(o => o.conflict), conflict, label);
        assert.equal(facts.some(o => o.positive), value === '2', label);
      }
    }
  }
});

test('CX-VETO-RAW 回号前错客户号委托的原始成交线索按受理号否决核零', async t => {
  for (const field of executionFields) await t.test(field, async t => {
    const f = fixture(t, field === 'last_executed_qty' ? 'koru-h-' : 'koru-bh-');
    f.hooks.zero = true;
    let bound: string | null | undefined, fill: string | undefined;
    f.hooks.afterSend = () => {
      const row = { user_id: uid, order_id: '2', symbol: short, text: 'other', side: 'SELL', state: 'REJECT',
        [field]: field === 'fee' ? '-0.01' : '2' };
      f.reads.routerVeto(row, false, true);
      bound = f.book.state.pendingId;
      fill = f.book.state.pendingFill;
    };
    await f.first();
    assert.equal(bound, null);
    assert.equal(fill, '0');
    f.hooks.afterSend = () => {};
    f.hooks.zero = f.hooks.reject = false;
    await f.retry();
    assert.equal(f.sends.length, 2);
    f.restart();
    await f.retry(4000);
    f.held();
    assert.equal(f.book.state.pendingId, '2');
    assert.equal(f.book.state.pendingIdentityConflict, true);
    assert.equal(f.book.state.pendingPositive, true);
    assert.equal(f.book.state.pendingFill, '0');
  });
});

test('KORU 错客户号原始委托隔离异号和过早历史，已知同号仍记录正成交', async t => {
  for (const kind of ['异号', '过早历史', '已回号', '同号近期', '无客户号同步拒绝']) await t.test(kind, async t => {
    const f = fixture(t, 'koru-h-');
    const row = { user_id: uid, order_id: kind === '异号' ? '8' : '2', symbol: short, side: 'SELL',
      text: kind === '无客户号同步拒绝' ? '' : 'other', state: 'REJECT', last_executed_qty: '2',
      update_time: kind === '过早历史' ? String(f.now() - 600_000) : kind === '同号近期' ? String(f.now() + 5) : undefined };
    f.hooks.zero = kind !== '无客户号同步拒绝';
    const inject = () => {
      const read = f.reads.begin()!;
      try { read.watch.capture([row], false); } finally { read.finish(); }
    };
    if (kind === '已回号') f.hooks.beforeLookup = inject;
    else f.hooks.afterSend = inject;
    await f.first();
    f.hooks.beforeLookup = f.hooks.afterSend = () => {};
    f.hooks.zero = f.hooks.reject = false;
    await f.retry();
    if (kind === '异号' || kind === '过早历史') {
      assert.equal(f.sends.length, 3, f.book.state.job?.message);
      assert.equal(f.book.state.job?.done, '10');
    } else {
      assert.equal(f.sends.length, 2);
      assert.equal(f.book.state.pendingConflict, true);
      f.restart();
      await f.retry(4000);
      f.held();
      if (kind === '无客户号同步拒绝') assert.equal(f.book.state.pendingId, null);
      else {
        assert.equal(f.book.state.pendingPositive, true);
        assert.equal(f.book.state.pendingFill, '0');
        if (kind === '同号近期') assert.equal(f.book.state.pendingUpdate, Number(row.update_time));
      }
    }
  });
});

test('KORU 同户异客户号未获受理号印证时不阻止同步拒绝后的合法重试', async t => {
  const f = fixture(t, 'koru-h-');
  f.hooks.afterSend = () => f.recent(f.trade('other'));
  await f.first();
  assert.equal(f.book.state.job?.pending, null);
  assert.equal(f.book.state.koruRefusals?.length, 1);
  f.hooks.afterSend = () => {};
  f.hooks.reject = false;
  await f.retry();
  assert.equal(f.sends.length, 3);
  assert.equal(f.book.state.job?.done, '10');
});

test('CX-VETO-DECIMAL 查单与历史的等值小数零回声不阻止合法补齐', async t => {
  for (const qty of ['0', '0.0000']) await t.test(qty, async t => {
    const f = fixture(t, 'koru-h-');
    f.hooks.zero = true;
    f.hooks.executedZero = qty;
    await f.first();
    assert.equal(f.book.state.job!.lastOrders[0].filled, '0');
    f.hooks.history = [f.orders.get('2')!];
    assert.equal((await f.history()).orders[0].filled, '0');
    f.hooks.zero = f.hooks.reject = false;
    await f.retry();
    assert.equal(f.sends.length, 3, f.book.state.job!.message);
    assert.equal(f.book.state.job?.done, '10');
    assert.equal(f.book.state.koruRefusals, undefined);
  });
});

test('CX-VETO-DECIMAL-INVALID 小数零与无效执行字段并存时历史解析失败仍须停止补发', async t => {
  for (const field of [...executionFields, '全零']) await t.test(field, async t => {
    const f = fixture(t, 'koru-h-');
    f.hooks.zero = true;
    await f.first();
    const fields = field === '全零' ? Object.fromEntries(executionFields.map(k => [k, '0.00'])) : { [field]: '1e0' };
    f.hooks.history = [{ ...f.orders.get('2'), executed_qty: '0.0000', ...fields }];
    f.hooks.zero = f.hooks.reject = false;
    if (field === '全零') {
      assert.equal((await f.history()).orders[0].filled, '0');
      await f.retry();
      assert.equal(f.sends.length, 3);
      assert.equal(f.book.state.job?.done, '10');
      return;
    }
    await assert.rejects(f.history(), /金额、价格或数量无效/);
    await f.retry();
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.pendingConflict, true);
    f.restart();
    await f.retry(4000);
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.job?.pending?.text, f.sends[1]);
    assert.equal(f.book.state.job?.status, 'review');
    assert.equal(f.book.state.job?.done, '0');
    assert.equal(f.book.state.owned.BINANCE, '0');
    assert.deepEqual(f.book.currentExecutions(10).map(o => [o.id, o.filled]).sort(), [['1', '10'], ['2', '0']]);
  });
});

test('CX-VETO-DECIMAL-INVALID 回号前及核零前后同原号的非法执行字段均阻止换号补发', async t => {
  for (const stage of ['查单前', '回号前', '核零后']) for (const valid of [false, true]) {
    await t.test(stage + (valid ? '合法零' : '无效末笔'), async t => {
      const f = fixture(t, stage === '回号前' ? 'koru-bh-' : 'koru-h-');
      f.hooks.zero = true;
      let outcome = '';
      const report = async () => {
        const row = f.orders.get('2') ?? { ...f.hooks.latest, order_id: '2', state: 'REJECT',
          executed_avg_price: '', reason: 'TRADE_ORDER_FOK_FAILED' };
        f.hooks.history = [{ ...row, executed_qty: '0.0000', last_executed_qty: valid ? '0.00' : '1e0' }];
        outcome = await f.history().then(h => h.orders[0].filled, (e: Error) => e.message);
      };
      if (stage === '回号前') f.hooks.afterSend = report;
      if (stage === '查单前') f.hooks.beforeLookup = report;
      await f.first();
      if (stage === '核零后') await report();
      f.hooks.beforeLookup = f.hooks.afterSend = () => {};
      f.hooks.zero = f.hooks.reject = false;
      if (valid) assert.equal(outcome, '0');
      else assert.match(outcome, /金额、价格或数量无效/);
      await f.retry();
      if (valid) {
        assert.equal(f.sends.length, 3, f.book.state.job?.message);
        assert.equal(f.book.state.job?.done, '10');
        return;
      }
      assert.equal(f.sends.length, 2);
      assert.equal(f.book.state.pendingConflict, true);
      f.restart();
      await f.retry(4000);
      assert.equal(f.sends.length, 2);
      assert.equal(f.book.state.job?.status, 'review');
      assert.equal(f.book.state.job?.pending?.text, f.sends[1]);
      assert.equal(f.book.state.pendingId, '2');
      assert.equal(f.book.state.job?.done, '0');
      assert.equal(f.book.state.owned.BINANCE, '0');
      assert.equal(f.book.currentExecutions(10).length, stage === '核零后' ? 2 : 1);
    });
  }
});

test('KORU 核零前同号早到或缺时间的异常委托只作反证，异号和正常有成交委托隔离', async t => {
  for (const kind of ['同号早到', '无时间', '缺累计量', '坏累计量', '异号', '合法成交', '仅回号']) await t.test(kind, async t => {
    const f = fixture(t, 'koru-h-');
    const filled = kind === '合法成交' || kind === '仅回号';
    f.hooks.zero = !filled;
    f.hooks.reject = false;
    f.hooks.afterSend = () => {
      const row = kind === '仅回号' ? { text: f.sends[1], order_id: '2' }
        : filled ? { ...f.hooks.latest, order_id: '2', executed_avg_price: f.hooks.latest.price, fee: '1e0' }
        : { ...f.hooks.latest, text: '', order_id: kind === '异号' ? '8' : '2', state: 'REJECT',
          executed_avg_price: '', executed_qty: kind === '缺累计量' ? undefined : kind === '坏累计量' ? '0e0' : '0.000',
          last_executed_qty: kind.endsWith('累计量') ? '0' : '1e0',
          update_time: kind === '无时间' ? undefined : String(f.now() - 500) };
      capturePush(f.book, row, false);
    };
    await f.first();
    f.hooks.afterSend = () => {};
    f.hooks.zero = false;
    await f.retry();
    if (filled || kind === '异号') {
      assert.equal(f.sends.length, filled ? 2 : 3);
      assert.equal(f.book.state.job?.done, '10', f.book.state.job?.message);
      assert.equal(f.book.state.owned.BINANCE, '-10');
      return;
    }
    assert.equal(f.sends.length, 2);
    f.restart();
    await f.retry(4000);
    f.held();
    assert.equal(f.book.state.pendingFill, '0');
  });
});

test('KORU 缺失或无效累计量和非零末笔均不能伪装成核零回声', async t => {
  for (const qty of [undefined, '0e0', '0.0001', '0.0000']) await t.test(String(qty), async t => {
    const f = fixture(t, 'koru-bh-');
    f.hooks.zero = true;
    await f.first();
    f.reads.routerVeto({ ...f.orders.get('2'), executed_qty: qty, last_executed_qty: qty === '0.0000' ? '1' : '0' }, false, true);
    await f.retry();
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.pendingConflict, true);
    assert.equal(f.book.state.job?.done, '0');
  });
});

test('CX-VETO-READ 对冲与补齐重读挂单列表时保留仅出现一次的原号成交反证', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) for (const state of ['OPEN', 'FILLED']) await t.test(route + state, async t => {
    const f = fixture(t, route);
    await f.first();
    f.hooks.open = [state === 'OPEN' ? { ...f.hooks.latest, state, executed_qty: '0', executed_avg_price: '' } : f.hooks.latest];
    await f.retry();
    f.hooks.open = [];
    await f.retry(4000);
    f.held();
    f.restart();
    f.held();
  });
});

test('KORU 平仓只减和买开回补在 HTTP 422 前收到无客户号成交，重启不再自动发单', async t => {
  for (const prefix of ['koru-br-', 'koru-bh-']) await t.test(prefix, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => {} });
    await f.start({ qty: '20', slice: '20' });
    await f.service.tick();
    f.flags.gateMinNotional = '1';
    await f.start({ action: 'close', qty: '20', slice: '10' }, true);
    f.flags.onIoc = o => { f.fill(o, '9.8'); f.cancel(o); f.flags.denied = 'IOC'; };
    await f.service.tick();
    f.flags.denied = '';
    f.flags.onIoc = o => f.fill(o, o.qty);
    const attempts: Row[] = [];
    f.hooks.restPlace = o => {
      attempts.push(o);
      if (o.text.startsWith(prefix)) f.push('usertrades', { user_id: uid, symbol: o.symbol, side: o.side,
        order_id: '987654', transaction_id: '6789', price: o.price, qty: o.qty, create_time: String(Date.now()) });
      return Response.json({ label: 'TRADE_ORDER_AMOUNT_MIN_ERROR' }, { status: 422 });
    };
    await f.service.tick();
    const original = attempts.find(o => o.text.startsWith(prefix))!;
    assert.ok(original, f.ledger().job!.message);
    f.restart();
    t.mock.timers.tick(4000);
    await f.service.tick();
    const s = f.ledger();
    assert.equal(attempts.length, prefix === 'koru-br-' ? 1 : 2, s.job!.message);
    assert.equal(s.job?.pending?.text, original.text);
    assert.equal(s.pendingConflict, true);
    assert.equal(s.job?.autoResume, undefined);
    assert.equal(s.job?.done, '9.8');
    assert.deepEqual(s.owned, { GATE: '10', BINANCE: '-10.2', OKX: '0' });
  });
});

test('KORU 开仓补齐连续失败转自动只减，拒前候选和拒后迟到均阻止再次卖出 Gate', async t => {
  for (const early of [true, false]) await t.test(early ? '早到' : '迟到', async t => {
    const f = fixture(t, 'koru-h-');
    f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
    await f.first();
    f.restart();
    const reducing = () => f.sends.at(-1)?.startsWith('koru-br-');
    const report = () => f.recent({ ...f.trade(early ? '' : f.sends.at(-1)), symbol: gate, price: '10' });
    f.hooks.afterSend = () => { if (early && reducing()) report(); };
    for (let i = 0; i < 8 && !reducing(); i++) await f.retry(4000);
    assert.ok(reducing(), f.book.state.job!.message);
    const count = f.sends.length;
    assert.ok(f.sends.filter(text => text.startsWith('koru-bh-')).length >= 3);
    if (!early) report();
    f.restart();
    await f.retry(4000);
    assert.equal(f.sends.length, count);
    assert.equal(f.book.state.job?.pending?.text, f.sends.at(-1));
    assert.equal(f.book.state.pendingConflict, true);
    assert.equal(f.book.state.job?.autoResume, undefined);
    assert.equal(f.book.state.job?.done, '0');
    assert.equal(f.book.state.owned.GATE, '10');
    assert.equal(f.book.currentExecutions(10).length, 1);
  });
});

test('CX-VETO-ZERO 回号后已核零的拒单收到迟到成交不得换号补发或重复入账', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) {
    for (const restart of [false, true]) await t.test(route + (restart ? ' 重启' : ' 不重启'), async t => {
      const f = fixture(t, route);
      f.hooks.zero = true;
      await f.first();
      assert.equal(f.book.state.job?.lastOrders[0].status, 'REJECT');
      assert.equal(f.book.state.job?.lastOrders[0].filled, '0');
      if (restart) f.restart();
      f.advance(25);
      f.reads.routerVeto({ ...f.trade(), order_id: '2' }, true, true);
      await f.retry();
      assert.equal(f.sends.length, 2);
      f.restart();
      await f.retry(4000);
      assert.equal(f.sends.length, 2);
      assert.equal(f.book.state.job?.status, 'review');
      assert.equal(f.book.state.job?.autoResume, undefined);
      assert.equal(f.book.state.job?.done, '0');
      assert.equal(f.book.state.owned.BINANCE, '0');
      assert.equal(f.book.currentExecutions(10).length, 2);
      assert.ok(f.book.state.job?.message.includes(f.sends[1]));
    });
  }
});

test('CX-VETO-LOCAL 临发已明确拦截的新号不能因无客户号候选遮住旧拒单争议', async t => {
  const f = fixture(t, 'koru-bh-');
  await f.first();
  const read = f.peer().begin()!;
  const tick = f.retry();
  await new Promise(resolve => setImmediate(resolve));
  read.watch.capture([f.trade('')], true);
  read.watch.capture([f.hooks.latest], false);
  read.finish();
  await tick;
  f.held();
  f.restart();
  f.held();
});

test('KORU 本地未发仅消耗一次补齐检查，重启不误判为遗失交易所拒单', async t => {
  const f = fixture(t, 'koru-bh-');
  await f.start();
  f.waitSpread(false);
  f.hooks.beforeGuard = () => { throw new Error('本地临发拦截'); };
  f.restart();
  await f.retry();
  assert.equal(f.sends.length, 1);
  assert.equal(f.book.state.job?.pending, null);
  assert.equal(f.book.state.job?.autoResume?.tries, 1);
  f.hooks.beforeGuard = () => {};
  f.hooks.reject = false;
  f.restart();
  await f.retry(4000);
  assert.equal(f.sends.length, 2, f.book.state.job!.message);
  assert.equal(f.book.state.job?.done, '10');
});

test('KORU 用户选择继续等价差后重启，恢复读取一次原号挂单仍须停发', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  f.book.update(s => { s.job!.pendingHedge!.manual = true; });
  f.restart();
  f.hooks.open = [{ ...f.hooks.latest, state: 'OPEN', executed_qty: '0', executed_avg_price: '' }];
  await f.retry();
  f.hooks.open = [];
  await f.retry(4000);
  await f.retry(4000);
  f.held();
});

test('KORU 已核零的原样回声和其他合约同号成交不妨碍正常补齐', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    f.hooks.zero = true;
    await f.first();
    f.reads.routerVeto(f.orders.get('2'), false, true);
    f.reads.routerVeto({ ...f.trade(''), order_id: '2', symbol: gate }, true, true);
    f.hooks.zero = f.hooks.reject = false;
    await f.retry();
    assert.equal(f.sends.length, 3, f.book.state.job?.message);
    assert.equal(f.book.state.job?.done, '10');
    assert.equal(f.book.state.koruRefusals, undefined);
  });
});

test('CX-VETO-LEGACY-H 旧库对冲核零后尚未记次且查单省略 FOK 时重启停止补发', async t => {
  const missing = ['缺索引', '首腿已移出显示记录', '仅有首腿批号'];
  for (const kind of [...missing, '完整索引', '异批', '异合约', '非 FOK', '上批记录']) await t.test(kind, async t => {
    const f = fixture(t, 'koru-h-');
    f.hooks.zero = true;
    // 在真实查单终态写账的边界截取任务。下一事务才会登记拒绝原因及次数。
    const settled: (typeof f.book.state.job)[] = [];
    const update = f.book.update;
    f.book.update = (change, result, order) => {
      update(change, result, order);
      if (order?.text.startsWith('koru-h-')) settled.push(structuredClone(f.book.state.job));
    };
    await f.first();
    f.book.update = update;
    const job = settled[0]!;
    const zero = job.lastOrders[0];
    assert.equal(zero.text, f.sends[1]);
    assert.equal(zero.tif, undefined);
    assert.equal(zero.terminal, true);
    assert.equal(zero.filled, '0');
    assert.equal(job.pendingHedge?.attempts, 0);
    assert.equal(job.pendingHedge?.consecutiveRejects, 0);
    if (kind === '首腿已移出显示记录') job.lastOrders = [zero];
    if (kind === '仅有首腿批号') job.pendingHedge = null;
    if (kind === '异批') zero.text = zero.text.replace(job.pendingHedge!.batchId, '00000000-0000-4000-8000-000000000001');
    if (kind === '异合约') zero.symbol = 'BINANCE_FUTURE_BTC_USDT';
    if (kind === '非 FOK') zero.tif = 'IOC';
    if (kind === '上批记录') job.lastOrders.reverse();
    f.book.update(s => {
      s.job = job;
      if (kind !== '完整索引') delete s.koruRefusals;
    });
    f.restart();
    f.hooks.zero = f.hooks.reject = false;
    if (missing.includes(kind)) f.recent({ ...f.trade(), order_id: '2' });
    await f.retry(4000);
    if (!missing.includes(kind)) {
      assert.equal(f.book.state.koruHistoryMissing, undefined);
      assert.equal(f.sends.length, 3, f.book.state.job?.message);
      assert.equal(f.book.state.job?.done, '10');
      return;
    }
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.koruHistoryMissing, true);
    assert.equal(f.book.state.job?.status, 'review');
    assert.equal(f.book.state.job?.autoResume, undefined);
    assert.equal(f.book.state.job?.done, '0');
    assert.equal(f.book.state.owned.BINANCE, '0');
    assert.match(f.book.state.job!.message, /原号记录缺失/);
  });
});

test('KORU 旧账本仅有拒单或补齐次数，丢失原号索引时重启不得按旧仓恢复', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    await f.first();
    f.book.update(s => { delete s.koruRefusals; });
    f.restart();
    f.recent(f.trade());
    await f.retry();
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.job?.status, 'review');
    assert.equal(f.book.state.job?.autoResume, undefined);
    assert.equal(f.book.state.job?.done, '0');
    assert.match(f.book.state.job!.message, /缺失|不完整/);
  });
});

test('KORU 旧拒单已转等待价差，最近原因被覆盖仍须按连续拒单次数停发', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  f.book.update(s => { delete s.koruRefusals; });
  f.waitSpread(true);
  await f.retry(2000);
  const pending = f.book.state.job!.pendingHedge!;
  assert.equal(pending.lastKind, 'spread');
  assert.equal(pending.consecutiveRejects, 1);
  assert.equal(pending.attempts, 1);
  f.waitSpread(false);
  f.restart();
  await f.retry(4000);
  assert.equal(f.sends.length, 2);
  assert.equal(f.book.state.job!.autoResume, undefined);
  assert.equal(f.book.state.koruHistoryMissing, true);
  assert.equal(f.book.state.job!.status, 'review');
  assert.match(f.book.state.job!.message, /缺失/);
});

test('KORU 同户换凭据不能抹去另一张在途单遮住的旧拒单争议', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  f.hooks.zero = true;
  f.hooks.afterSend = () => {
    f.recent(f.trade());
    assert.equal(f.book.state.job?.pending?.text, f.sends[2]);
    f.book.update(s => {
      s.binding!.fingerprint = 'next';
      s.bindingVersion = 'next';
    });
  };
  await f.retry();
  f.restart();
  assert.equal(f.book.state.job?.pending?.text, f.sends[1]);
  assert.equal(f.book.state.job?.autoResume, undefined);
  assert.equal(f.book.state.pendingConflict, true);
});

test('KORU 已知受理号的同合约错客户号逐笔在核零前后均拦截', async t => {
  for (const before of [true, false]) await t.test(before ? '核零前' : '核零后', async t => {
    const f = fixture(t, 'koru-h-');
    f.hooks.zero = true;
    const evidence = () => f.recent({ ...f.trade('other'), order_id: '2' });
    if (before) f.hooks.beforeLookup = evidence;
    await f.first();
    if (!before) evidence();
    await f.retry();
    assert.equal(f.sends.length, 2);
    assert.equal(f.book.state.job?.status, 'review');
    assert.equal(f.book.state.pendingConflict, true);
  });
});

test('KORU 同合约无客户号候选的空白 UID 不能证明属于别户', async t => {
  for (const route of ['koru-h-', 'koru-bh-'] as const) await t.test(route, async t => {
    const f = fixture(t, route);
    f.hooks.afterSend = () => f.recent({ ...f.trade(''), user_id: '   ' });
    await f.first();
    await f.retry();
    f.held();
  });
});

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

test('CX-VETO-BOUND-ECHO 已绑定补单的无客户号回声只核对本单且不能掩盖歧义或重复成交', async t => {
  const clean = ['委托', '重复逐笔', '异户', '异合约', '另有客户号'];
  const ambiguous = ['待回号', '另一受理号', '缺户', '缺合约', '缺时间', '同号字段冲突'];
  for (const kind of [...clean, ...ambiguous, '额外逐笔']) await t.test(kind, async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    assert.equal(f.book.state.koruRefusals?.[0].id, undefined);
    f.hooks.reject = false;
    let bound: string | null | undefined, disputed: boolean | undefined;
    const inject = () => {
      bound = f.book.state.pendingId;
      const current = f.orders.get('3') ?? { ...f.hooks.latest, order_id: '3', executed_avg_price: f.hooks.latest.price };
      const row: Record<string, unknown> = { ...current, text: '' };
      if (kind === '异户') row.user_id = '99';
      if (kind === '异合约') row.symbol = gate;
      if (kind === '另一受理号' || kind === '另有客户号') row.order_id = '22';
      if (kind === '另有客户号') row.client_order_id = 'unrelated';
      if (kind === '缺户') delete row.user_id;
      if (kind === '缺合约') delete row.symbol;
      if (kind === '缺时间') delete row.update_time;
      if (kind === '同号字段冲突') row.last_executed_qty = '1e0';
      if (kind.endsWith('逐笔')) {
        const trade = { ...f.trade(''), order_id: '3', price: current.price };
        capturePush(f.book, [trade, { ...trade, transaction_id: kind === '重复逐笔' ? '333' : '444' }], true);
      } else capturePush(f.book, row, false);
      disputed = !!f.book.state.koruRefusals?.[0].disputed;
    };
    if (kind === '待回号') f.hooks.afterSend = inject;
    else f.hooks.beforeLookup = inject;
    await f.retry();
    assert.equal(bound, kind === '待回号' ? null : '3');
    assert.equal(f.sends.length, 3);
    if (clean.includes(kind)) {
      assert.equal(disputed, false, f.book.state.job?.message);
      assert.equal(f.book.state.koruRefusals, undefined);
      assert.equal(f.book.state.job?.pending, null);
      assert.equal(f.book.state.job?.status, 'running');
      assert.equal(f.book.state.inBatch, false);
      assert.equal(f.book.state.job?.done, '10');
      assert.equal(f.book.state.owned.BINANCE, '-10');
      assert.equal(f.book.currentExecutions(10).length, 2);
      return;
    }
    if (ambiguous.includes(kind)) assert.equal(disputed, true);
    if (kind === '同号字段冲突' || kind === '额外逐笔') {
      assert.equal(f.book.state.pendingConflict, true);
      assert.equal(f.book.state.job?.pending?.text, f.sends[2]);
      assert.equal(f.book.state.job?.done, '0');
    }
    f.restart();
    await f.retry(4000);
    assert.equal(f.sends.length, 3);
    assert.equal(f.book.state.job?.status, 'review');
  });
});

test('KORU 补单核零前后已绑定的无客户号回声不误伤旧拒单，迟到成交仍须停发', async t => {
  for (const stage of ['查单前', '核零后', '重启后', '迟到成交']) await t.test(stage, async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    f.hooks.zero = true;
    const echo = () => capturePush(f.book, { ...f.orders.get('3'), text: '' }, false);
    if (stage === '查单前') f.hooks.beforeLookup = echo;
    await f.retry();
    assert.equal(f.sends.length, 3);
    if (stage === '重启后') f.restart();
    if (stage === '迟到成交') capturePush(f.book, { ...f.trade(''), order_id: '3' }, true);
    else if (stage !== '查单前') echo();
    f.hooks.beforeLookup = () => {};
    f.hooks.zero = f.hooks.reject = false;
    if (stage === '迟到成交') {
      assert.ok(f.book.state.koruRefusals?.find(r => r.id === '3')?.disputed);
      await f.retry(4000);
      assert.equal(f.sends.length, 3);
      assert.equal(f.book.state.job?.status, 'review');
      return;
    }
    assert.equal(f.book.state.koruRefusals?.some(r => r.disputed), false);
    await f.retry(4000);
    assert.equal(f.sends.length, 4, f.book.state.job?.message);
    assert.equal(f.book.state.job?.done, '10');
  });
});

test('KORU 拒后重启收到无客户号候选只作反证，已知受理号不接收异号', async t => {
  for (const source of ['近期逐笔', '跨组委托', '推送逐笔', '已核零异号']) await t.test(source, async t => {
    const f = fixture(t, source === '跨组委托' ? 'koru-bh-' : 'koru-h-');
    f.hooks.zero = source === '已核零异号';
    await f.first();
    f.restart();
    if (source === '跨组委托') f.peer().routerVeto({ ...f.hooks.latest, text: '' }, false);
    else if (source === '推送逐笔') capturePush(f.book, f.trade(''), true);
    else f.recent(f.trade(''));
    f.hooks.zero = f.hooks.reject = false;
    await f.retry(4000);
    if (source === '已核零异号') {
      assert.equal(f.sends.length, 3, f.book.state.job?.message);
      assert.equal(f.book.state.job?.done, '10');
      return;
    }
    f.held();
    assert.equal(f.book.state.pendingId, null);
    assert.equal(f.book.state.pendingFill, '0');
    assert.equal(f.book.state.pendingPositive, true);
    assert.deepEqual(f.book.state.pendingTrades, {});
  });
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

test('CX-VETO-RESTART 迟到成交与备用标记均写失败，重启遇空历史及旧仓不得换号补齐', async t => {
  for (const zero of [false, true]) for (const route of ['koru-h-', 'koru-bh-'] as const) {
    await t.test(route + (zero ? '核零' : '拒绝'), async t => {
      const f = fixture(t, route);
      f.hooks.zero = zero;
      await f.first();
      if (route === 'koru-bh-') f.restart(); // 正常停机的记录仅能消费一次
      const before = f.book.state;
      assert.equal(before.job?.pending, null);
      const text = f.sends[1];
      f.hooks.zero = f.hooks.reject = false;
      f.failWrites(2);
      assert.throws(() => f.recent({ ...f.trade(), order_id: zero ? '2' : '22' }), /模拟写入失败/);
      assert.equal(f.failedWrites, 0);
      assert.ok(f.book.blocked);
      f.restart();
      await f.history();
      await f.retry(4000);
      assert.equal(f.sends.length, 2, f.book.state.job?.message);
      assert.equal(f.book.state.job?.pending?.text, text);
      assert.equal(f.book.state.job?.status, 'review');
      assert.equal(f.book.state.job?.autoResume, undefined);
      assert.equal(f.book.state.pendingConflict, true);
      assert.equal(f.book.state.owned.BINANCE, '0');
      assert.equal(f.book.state.job?.done, '0');
      assert.equal(f.book.currentExecutions(10).length, zero ? 2 : 1);
    });
  }
});

async function settleConflict(f: ReturnType<typeof fixture>, qty: string, runtime = f.runtime()) {
  runtime.pause = async ms => f.advance(ms);
  const { positionVersion } = await runtime.client().account();
  const text = f.sends[1];
  const receipt = await verifyResolveConflict(runtime, { slot: 'pending', pendingText: text, uid,
    expectedGate: f.book.state.owned.GATE, expectedBinance: qty === '0' ? '0' : '-' + qty,
    expectedOkx: '0', positionVersion, revision: f.book.revision });
  await runtime.reads.settle(text, () => f.book.update(receipt.change, undefined, receipt.order));
}

test('CX-VETO-FLAT 最后一笔只减回补成交后双读全平，缺少持仓版本仍可一次结清', async t => {
  const f = fixture(t, 'koru-h-', true);
  await f.first();
  const price = String(f.hooks.latest.price);
  const trade = { ...f.trade(), side: 'BUY', price };
  f.failWrites(2);
  assert.throws(() => f.recent(trade), /模拟写入失败/);
  f.restart();
  f.orders.set('22', { ...f.hooks.latest, executed_avg_price: price });
  f.hooks.trades = [trade];
  let checks = 0;
  f.hooks.readingPositions = () => { checks++; };
  await settleConflict(f, '0');
  assert.equal(checks, 3);
  assert.deepEqual(f.book.state.owned, { GATE: '0', BINANCE: '0', OKX: '0' });
  assert.equal(f.book.state.job?.done, '10');
  assert.equal(f.book.state.job?.pending, null);
  assert.equal(f.sends.length, 2);
  f.restart();
  await assert.rejects(settleConflict(f, '0'), /冲突委托|原号/);
  assert.equal(f.book.currentExecutions(10).length, 2);
});

test('CX-VETO-ZERO 同步拒单后核零仍须保留已见的身份反证', async t => {
  for (const abnormal of [false, true]) await t.test(abnormal ? '异常后省略属性' : '普通原号', async t => {
    const f = fixture(t, 'koru-h-');
    await f.first();
    const open = { ...f.hooks.latest, state: 'OPEN', executed_qty: '0', executed_avg_price: '' };
    const read = f.reads.begin()!;
    try { read.watch.capture(open, false); } finally { read.finish(); }
    assert.equal(f.book.state.pendingConflict, true);
    const zero = { ...open, state: 'REJECT', reason: 'TRADE_ORDER_FOK_FAILED' };
    if (abnormal) {
      f.orders.set('22', { ...zero, attribute: 'ADL' });
      await assert.rejects(settleConflict(f, '0'));
      f.restart();
    }
    f.orders.set('22', zero);
    if (abnormal) {
      await assert.rejects(settleConflict(f, '0'));
      assert.equal(f.book.state.pendingIdentityConflict, true);
      assert.equal(f.book.currentExecutions(10).length, 1);
    } else {
      await settleConflict(f, '0');
      assert.equal(f.book.currentMakerExecution('text', f.sends[1])?.filled, '0');
    }
    assert.equal(f.sends.length, 2);
  });
});

test('CX-VETO-PROTOCOL 原号或逐笔的异常模式在重启后仍否决省略字段的回报', async t => {
  for (const source of ['详情', '逐笔']) for (const fields of [{ attribute: 'ADL' }, { position_mode: 'DUAL' }]) {
    await t.test(source + JSON.stringify(fields), async t => {
      const f = fixture(t, 'koru-h-');
      f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
      f.hooks.zero = true;
      await f.first();
      const trade = { ...f.trade(), order_id: '2' };
      const order = { ...f.hooks.latest, order_id: '2' };
      f.recent(trade);
      f.hooks.trades = [source === '逐笔' ? { ...trade, ...fields } : trade];
      f.orders.set('2', source === '详情' ? { ...order, ...fields } : order);
      await assert.rejects(settleConflict(f, '10'));
      f.restart();
      f.orders.set('2', order);
      f.hooks.trades = [trade];
      await assert.rejects(settleConflict(f, '10'));
      assert.equal(f.book.state.pendingIdentityConflict, true);
      assert.equal(f.book.currentMakerExecution('text', f.sends[1])?.filled, '0');
      assert.equal(f.book.state.owned.BINANCE, '0');
    });
  }
});

test('CX-VETO-IDENTITY 核零补记拒绝同量换仓、原仓否决及异常终态', async t => {
  for (const reason of ['首空换仓', 'Gate 换仓', '原仓撤权', '空腿反证', 'ADL', 'DUAL']) await t.test(reason, async t => {
    const f = fixture(t, 'koru-h-');
    f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
    f.hooks.zero = true;
    await f.first();
    const trade = { ...f.trade(), order_id: '2' };
    f.recent(trade);
    f.restart();
    f.hooks.trades = [trade];
    f.orders.set('2', { ...f.hooks.latest, order_id: '2',
      ...(reason === 'ADL' ? { attribute: 'ADL' } : reason === 'DUAL' ? { position_mode: 'DUAL' } : {}) });
    f.advance(1);
    const changedAt = String(f.now());
    f.hooks.position = o => reason === (o.side === 'SELL' ? '首空换仓' : 'Gate 换仓')
      ? { position_id: '555', create_time: changedAt, update_time: changedAt } : {};
    if (reason === '原仓撤权') f.book.update(s => { s.job!.koruPlanBasis!.gateRevoked = true; });
    if (reason === '空腿反证') f.book.update(s => { s.job!.koruPlanBasis!.positionVeto = { BINANCE: null }; });
    await assert.rejects(settleConflict(f, '10'));
    assert.equal(f.book.state.pendingConflict, true);
    assert.equal(f.book.state.owned.BINANCE, '0');
    assert.equal(f.book.currentMakerExecution('text', f.sends[1])?.filled, '0');
  });
});

test('CX-VETO-PAGE 人工更正逐笔整页保留同批与同户其他组合的拒后反证', async t => {
  for (const cross of [false, true]) await t.test(cross ? '跨组' : '同批', async t => {
    const f = fixture(t, 'koru-h-');
    f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
    f.hooks.zero = true;
    await f.first();
    const first = { ...f.trade(), order_id: '2' };
    await f.retry(4000);
    assert.equal(f.sends.length, 3);
    const second = { ...f.trade(f.sends[2]), order_id: '3', transaction_id: '334' };
    f.recent(first);
    const runtime = f.runtime();
    const peer = cross ? openLedger(f.dir, () => {}, undefined, f.now, undefined, f.store, 'peer') : undefined;
    if (peer) {
      t.after(() => peer.close());
      peer.update(s => {
        s.binding = f.book.state.binding;
        s.job = { ...f.book.state.job!, pending: null };
        s.inBatch = true;
      });
      peer.update(s => { s.koruRefusals = f.book.state.koruRefusals!.slice(1); });
      assert.equal(peer.state.koruRefusals?.[0].intent.text, second.text);
      f.book.update(s => { s.koruRefusals = s.koruRefusals!.slice(0, 1); });
      privateReads(peer, f.now);
      runtime.reads = privateReads(f.book, f.now, undefined, () => [peer]);
    }
    f.hooks.trades = [first, second];
    f.orders.set('2', { ...f.orders.get('2'), reason: undefined, state: 'FILLED', executed_qty: '10', executed_avg_price: '10.01' });
    await settleConflict(f, '10', runtime);
    const held = peer ?? f.book;
    assert.equal(held.state.job?.pending?.text, second.text);
    assert.equal(held.state.pendingConflict, true);
    assert.equal(held.state.job?.autoResume, undefined);
    if (peer) {
      const raw = await runtime.client().account();
      assert.throws(() => projectAccount(raw, {
        self: () => f.book.state, peers: () => [peer.state], availableDebit: () => '0', observe() {},
      }), /委托身份或成交证据冲突/);
    }
    assert.equal(f.sends.length, 3);
  });
});

test('CX-KORU-PAGES 拒单原号第二页补记一次，重叠或缺页不得认领仓位', async t => {
  const f = fixture(t, 'koru-h-');
  f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
  await f.first();
  const trade = { ...f.trade(), qty: '4' };
  f.failWrites(2);
  assert.throws(() => f.recent(trade), /模拟写入失败/);
  f.restart();
  f.orders.set('22', { ...f.hooks.latest, executed_qty: '4', state: 'CANCELLED' });
  const unrelated = Array.from({ length: 100 }, (_, i) => ({
    ...trade, order_id: '9999', text: 'other', transaction_id: String(1000 + i),
  }));
  for (const mode of ['重叠', '缺页', '完整']) {
    const pages: number[] = [];
    let end: string | null = null;
    f.hooks.tradePage = url => {
      const page = Number(url.searchParams.get('page'));
      pages.push(page);
      if (page === 1) {
        end = url.searchParams.get('to');
        f.advance(1);
        return Response.json(unrelated);
      }
      assert.equal(url.searchParams.get('to'), end);
      if (mode === '缺页') return Response.json([trade], { headers: { 'x-pagination-total': '102' } });
      return Response.json(mode === '重叠' ? [trade, unrelated[0]] : [trade]);
    };
    if (mode === '完整') await settleConflict(f, '4');
    else {
      await assert.rejects(settleConflict(f, '4'));
      assert.equal(f.book.state.owned.BINANCE, '0');
      assert.equal(f.book.state.job!.done, '0');
    }
    assert.deepEqual(pages, [1, 2]);
  }
  f.restart();
  await assert.rejects(settleConflict(f, '4'));
  assert.equal(f.book.state.owned.BINANCE, '-4');
  assert.equal(f.book.state.job!.done, '4');
  assert.equal(f.sends.length, 2);
});

test('CX-VETO-BOOK 原号正成交须逐笔齐全且仓位追上，核零更正与拒单补记均只结算一次', async t => {
  for (const zero of [false, true]) await t.test(zero ? '核零更正' : '拒单补记', async t => {
    const f = fixture(t, 'koru-h-');
    f.book.update(s => { s.activePair = legacyKoruPair('BINANCE'); });
    f.hooks.zero = zero;
    await f.first();
    const id = zero ? '2' : '22', text = f.sends[1];
    const trade = { ...f.trade(), order_id: id, qty: '4' };
    f.failWrites(2);
    assert.throws(() => f.recent(trade), /模拟写入失败/);
    f.restart();
    f.orders.set(id, { ...f.hooks.latest, order_id: id, executed_qty: '4', state: 'CANCELLED' });
    const resolve = () => settleConflict(f, '4');
    await assert.rejects(resolve(), /逐笔/);
    f.hooks.trades = [{ ...trade, user_id: '99' }];
    await assert.rejects(resolve());
    f.hooks.trades = [trade, trade];
    await assert.rejects(resolve());
    f.hooks.trades = [trade];
    f.hooks.positionLag = 1;
    await assert.rejects(resolve(), /持仓|实仓/);
    assert.equal(f.book.state.job?.done, '0');
    assert.equal(f.book.state.owned.BINANCE, '0');
    f.hooks.positionLag = 0;
    await resolve();
    f.restart();
    await assert.rejects(resolve(), /冲突委托|原号/);
    assert.equal(f.book.state.job?.done, '4');
    assert.equal(f.book.state.owned.BINANCE, '-4');
    const hedge = f.book.state.job!.pendingHedge!;
    assert.equal(hedge.gateFilled, '10');
    assert.equal(hedge.hedgedQty, '4');
    assert.equal(f.book.state.job?.autoResume, undefined);
    assert.deepEqual(f.book.currentExecutions(10).filter(o => o.text === text).map(o => o.filled), ['4']);
    assert.deepEqual(f.book.state.job?.lastOrders.filter(o => o.text === text).map(o => o.filled), ['4']);
    assert.equal(f.sends.length, 2);
    const { book, now } = f;
    const body = { mode: 'fok', uid, residualQty: '6', revision: book.revision };
    const authorize = resumeHedge({
      book, now, body, s: book.state, job: book.state.job!, working: false, confirmation: executionConfirmation(body),
      guardL205Open() {}, assertNotPreempted() {},
      accept(receipt, change) { book.update(s => change(s, now())); return receipt; },
    }, resumePolicy(false), () => {});
    authorize(await f.runtime().client().account());
    f.hooks.zero = f.hooks.reject = false;
    await f.retry();
    assert.equal(f.sends.length, 3, book.state.job?.message);
    assert.equal(f.orders.get('3')?.qty, '6');
    assert.equal(book.state.owned.BINANCE, '-10');
    assert.equal(book.state.job?.done, '10');
  });
});

test('KORU 干净关闭后异户同号不阻止正常补齐', async t => {
  const f = fixture(t, 'koru-h-');
  await f.first();
  f.recent({ ...f.trade(), user_id: '99' });
  f.restart();
  f.hooks.reject = false;
  await f.retry(4000);
  assert.equal(f.sends.length, 3);
  assert.equal(f.book.state.job?.done, '10');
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

test('CX-VETO-SETTLED-ECHO 补单入账至关账前只排除已核实的无客户号回声', async t => {
  const clean = ['核仓', '核仓补齐', '尚未关账', '重启', '展示尾部截断', '已见逐笔', '异户', '异合约'];
  const uncertain = ['仅有展示记录', '未记录逐笔', '额外逐笔', '同逐笔改价', '同量不同均价', '缺均价', '缺户', '缺合约', '不同受理号'];
  for (const kind of [...clean, ...uncertain]) await t.test(kind, async t => {
    const f = fixture(t, kind === '核仓补齐' ? 'koru-bh-' : 'koru-h-');
    await f.first();
    f.hooks.reject = false;
    const peer = f.peer();
    let waiting: ReturnType<typeof peer.begin>, entered = false;
    const trade = () => ({ ...f.trade(''), order_id: '3', price: String(f.orders.get('3')!.price) });
    const order = (): Row => ({ ...f.orders.get('3'), text: '' });
    if (['已见逐笔', '额外逐笔', '同逐笔改价'].includes(kind)) f.hooks.beforeLookup = () => f.recent(trade());
    f.hooks.readingPositions = () => {
      if (entered || f.sends.length !== 3 || f.book.state.job?.pending || f.book.state.job?.lastOrders[0]?.id !== '3') return;
      entered = true;
      if (kind.startsWith('核仓')) capturePush(f.book, order(), false);
      else waiting = peer.begin();
    };
    await f.retry();
    assert.ok(entered);
    if (kind.startsWith('核仓')) {
      assert.equal(f.book.state.inBatch, false, f.book.state.job?.message);
      assert.equal(f.book.state.koruRefusals, undefined);
      assert.equal(f.book.state.koruSettled, undefined);
      assert.equal(f.book.state.job?.pending, null);
    } else {
      assert.ok(waiting);
      waiting.finish();
      assert.equal(f.book.state.inBatch, true);
      if (kind === '展示尾部截断') f.book.update(s => { s.job!.lastOrders = []; });
      if (kind === '仅有展示记录') {
        const db = new DatabaseSync(join(f.dir, 'crossex-koru.sqlite'));
        try {
          db.prepare("UPDATE executions SET payload=json_set(payload,'$._scope','other') WHERE text=?").run(f.sends[2]);
        } finally { db.close(); }
      }
      if (kind !== '尚未关账') f.restart();
      const tick = kind.includes('逐笔');
      const row: Row = tick ? trade() : order();
      if (kind === '额外逐笔') row.transaction_id = '444';
      if (kind === '同逐笔改价') row.price = '10.02';
      if (kind === '异户') row.user_id = '99';
      if (kind === '异合约') row.symbol = gate;
      if (kind === '同量不同均价') row.executed_avg_price = '10.02';
      if (kind === '缺均价') delete row.executed_avg_price;
      if (kind === '缺户') delete row.user_id;
      if (kind === '缺合约') delete row.symbol;
      if (kind === '不同受理号') row.order_id = '8';
      capturePush(f.book, row, tick);
      if (clean.includes(kind)) {
        assert.equal(f.book.state.koruRefusals?.some(r => r.disputed), false);
        assert.equal(f.book.state.job?.pending, null);
      } else {
        assert.equal(f.book.state.job?.pending?.text, f.sends[1]);
        f.restart();
        await f.retry(4000);
        assert.equal(f.book.state.job?.status, 'review');
        assert.equal(f.book.state.pendingConflict, true);
      }
    }
    assert.equal(f.sends.length, 3);
    assert.equal(f.book.state.job?.done, '10');
    assert.equal(f.book.state.owned.BINANCE, '-10');
    assert.equal(f.book.currentExecutions(10).length, 2);
  });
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
